import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  CONDITIONS,
  DEFAULT_TEST_DIR,
  SYSTEM,
  isCondition,
  type Condition,
} from "./lib.ts";
import { DEFAULT_ESTIMATED_OUTPUT_TOKENS, estimateTokens } from "./metrics.ts";
import { normalizeTags, selectFixtures } from "./sampling.ts";
import {
  buildFixturePrompt,
  resolveFixtures,
  type LoadedFixture,
} from "./suites.ts";

export type AuditBudgetOutputFormat = "text" | "markdown" | "json";

export const AUDIT_BUDGET_EXIT = {
  OK: 0,
  OVER_BUDGET: 1,
  USAGE_ERROR: 2,
} as const;

export type BudgetLimits = {
  contextWindow: number;
  maxPromptTokens: number;
  maxFileTokens: number;
  maxRulesTokens: number;
  reserveOutputTokens: number;
  warnUtilizationPct: number;
};

export const DEFAULT_BUDGET_LIMITS: BudgetLimits = {
  contextWindow: 8192,
  maxPromptTokens: 4096,
  maxFileTokens: 1500,
  maxRulesTokens: 350,
  reserveOutputTokens: DEFAULT_ESTIMATED_OUTPUT_TOKENS,
  warnUtilizationPct: 75,
};

export type BudgetFileCategory = "prompt" | "tickets" | "page" | "template";

export type FileTokenBudget = {
  fixture: string;
  file: string;
  category: BudgetFileCategory;
  bytes: number;
  chars: number;
  lines: number;
  words: number;
  tokens: number;
  limitTokens: number;
  overBudget: boolean;
  overflowTokens: number;
};

export type CellTokenBudget = {
  fixture: string;
  condition: Condition;
  systemTokens: number;
  promptFilesTokens: number;
  ticketsTokens: number;
  pagesTokens: number;
  overheadTokens: number;
  userPromptTokens: number;
  totalInputTokens: number;
  reserveOutputTokens: number;
  projectedTotalTokens: number;
  contextWindow: number;
  maxPromptTokens: number;
  headroomTokens: number;
  utilizationPct: number;
  overPromptBudget: boolean;
  overContextWindow: boolean;
  highUtilization: boolean;
  status: "ok" | "warn" | "over_budget";
  filesIncluded: string[];
};

export type BudgetFindingCode =
  | "PROMPT_OVER_BUDGET"
  | "CONTEXT_OVERFLOW"
  | "FILE_OVER_BUDGET"
  | "RULES_OVER_BUDGET"
  | "HIGH_UTILIZATION";

export type BudgetFinding = {
  severity: "error" | "warn";
  code: BudgetFindingCode;
  fixture: string;
  condition?: Condition;
  file?: string;
  actualTokens: number;
  limitTokens: number;
  overflowTokens: number;
  message: string;
};

export type FixtureBudgetSummary = {
  fixture: string;
  name: string;
  tags: string[];
  fileCount: number;
  maxInputTokens: number;
  maxProjectedTokens: number;
  maxUtilizationPct: number;
  worstCondition: Condition;
  overBudgetCells: number;
  overBudgetFiles: number;
  warningCount: number;
  status: "ok" | "warn" | "over_budget";
};

export type AuditBudgetReport = {
  schemaVersion: 1;
  limits: BudgetLimits;
  systemPromptTokens: number;
  summary: {
    fixtureCount: number;
    conditionCount: number;
    auditedCells: number;
    auditedFiles: number;
    totalInputTokensAcrossCells: number;
    maxCellInputTokens: number;
    maxCellProjectedTokens: number;
    maxUtilizationPct: number;
    overBudgetFixtures: number;
    overBudgetCells: number;
    overBudgetFiles: number;
    warningCount: number;
    passed: boolean;
    status: "pass" | "warn" | "fail";
  };
  fixtures: FixtureBudgetSummary[];
  cells: CellTokenBudget[];
  files: FileTokenBudget[];
  findings: BudgetFinding[];
};

export type AuditBudgetOptions = {
  fixtures: LoadedFixture[];
  conditions?: readonly Condition[];
  limits?: Partial<BudgetLimits>;
  includeTemplates?: boolean;
  repoRoot?: string;
};

const PROMPT_FILES_ORDER = ["RULES.md", "scope.md", "pick.md", "pick-bare.md", "answered.md"] as const;

const CONDITION_PROMPT_FILES: Record<Condition, readonly string[]> = {
  bare: ["pick-bare.md"],
  "small-you": ["RULES.md", "scope.md", "pick.md"],
  answered: ["RULES.md", "scope.md", "pick.md", "answered.md"],
};

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function countLines(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\r?\n/).length;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).filter(Boolean).length;
}

export function resolveBudgetLimits(overrides: Partial<BudgetLimits> = {}): BudgetLimits {
  const limits: BudgetLimits = {
    contextWindow: overrides.contextWindow ?? DEFAULT_BUDGET_LIMITS.contextWindow,
    maxPromptTokens: overrides.maxPromptTokens ?? DEFAULT_BUDGET_LIMITS.maxPromptTokens,
    maxFileTokens: overrides.maxFileTokens ?? DEFAULT_BUDGET_LIMITS.maxFileTokens,
    maxRulesTokens: overrides.maxRulesTokens ?? DEFAULT_BUDGET_LIMITS.maxRulesTokens,
    reserveOutputTokens: overrides.reserveOutputTokens ?? DEFAULT_BUDGET_LIMITS.reserveOutputTokens,
    warnUtilizationPct: overrides.warnUtilizationPct ?? DEFAULT_BUDGET_LIMITS.warnUtilizationPct,
  };

  if (!Number.isInteger(limits.contextWindow) || limits.contextWindow <= 0) {
    throw new Error(`contextWindow must be a positive integer, got ${String(limits.contextWindow)}`);
  }
  if (!Number.isInteger(limits.maxPromptTokens) || limits.maxPromptTokens <= 0) {
    throw new Error(`maxPromptTokens must be a positive integer, got ${String(limits.maxPromptTokens)}`);
  }
  if (!Number.isInteger(limits.maxFileTokens) || limits.maxFileTokens <= 0) {
    throw new Error(`maxFileTokens must be a positive integer, got ${String(limits.maxFileTokens)}`);
  }
  if (!Number.isInteger(limits.maxRulesTokens) || limits.maxRulesTokens <= 0) {
    throw new Error(`maxRulesTokens must be a positive integer, got ${String(limits.maxRulesTokens)}`);
  }
  if (!Number.isInteger(limits.reserveOutputTokens) || limits.reserveOutputTokens < 0) {
    throw new Error(`reserveOutputTokens must be a non-negative integer, got ${String(limits.reserveOutputTokens)}`);
  }
  if (!Number.isFinite(limits.warnUtilizationPct) || limits.warnUtilizationPct <= 0 || limits.warnUtilizationPct > 100) {
    throw new Error(`warnUtilizationPct must be in (0, 100], got ${String(limits.warnUtilizationPct)}`);
  }

  return limits;
}

function measureFile(
  fixtureId: string,
  displayFile: string,
  category: BudgetFileCategory,
  content: string,
  limitTokens: number,
): FileTokenBudget {
  const tokens = estimateTokens(content);
  const overflowTokens = Math.max(0, tokens - limitTokens);
  return {
    fixture: fixtureId,
    file: displayFile,
    category,
    bytes: Buffer.byteLength(content, "utf8"),
    chars: content.length,
    lines: countLines(content),
    words: countWords(content),
    tokens,
    limitTokens,
    overBudget: tokens > limitTokens,
    overflowTokens,
  };
}

function collectLinkedPages(fixture: LoadedFixture): string[] {
  const pages: string[] = [];
  for (const ticket of fixture.tickets) {
    for (const page of ticket.linked_pages) {
      if (!pages.includes(page)) pages.push(page);
    }
  }
  return pages;
}

export function auditTokenBudgets(opts: AuditBudgetOptions): AuditBudgetReport {
  const limits = resolveBudgetLimits(opts.limits);
  const conditions: Condition[] = opts.conditions?.length ? [...opts.conditions] : [...CONDITIONS];
  for (const c of conditions) {
    if (!isCondition(c)) {
      throw new Error(`unknown condition: "${String(c)}" (expected one of: ${CONDITIONS.join(", ")})`);
    }
  }

  const systemPromptTokens = estimateTokens(SYSTEM);
  const files: FileTokenBudget[] = [];
  const cells: CellTokenBudget[] = [];
  const findings: BudgetFinding[] = [];
  const fixturesSummary: FixtureBudgetSummary[] = [];

  for (const fixture of opts.fixtures) {
    const fixtureFiles: FileTokenBudget[] = [];
    const fileTokenMap = new Map<string, number>();

    for (const promptFile of PROMPT_FILES_ORDER) {
      const fullPath = join(fixture.promptsDir, promptFile);
      if (!existsSync(fullPath)) continue;
      const content = readFileSync(fullPath, "utf8");
      const limit = promptFile === "RULES.md" ? limits.maxRulesTokens : limits.maxFileTokens;
      const measured = measureFile(fixture.spec.id, `prompts/${promptFile}`, "prompt", content, limit);
      fixtureFiles.push(measured);
      fileTokenMap.set(promptFile, measured.tokens);
      if (measured.overBudget) {
        findings.push({
          severity: "error",
          code: promptFile === "RULES.md" ? "RULES_OVER_BUDGET" : "FILE_OVER_BUDGET",
          fixture: fixture.spec.id,
          file: measured.file,
          actualTokens: measured.tokens,
          limitTokens: measured.limitTokens,
          overflowTokens: measured.overflowTokens,
          message: `${fixture.spec.id}/${measured.file} uses ${measured.tokens} tokens (limit ${measured.limitTokens}, +${measured.overflowTokens}).`,
        });
      }
    }

    const ticketsRaw = readFileSync(fixture.ticketsPath, "utf8");
    const ticketsBudget = measureFile(
      fixture.spec.id,
      fixture.spec.ticketsFile,
      "tickets",
      ticketsRaw,
      limits.maxFileTokens,
    );
    fixtureFiles.push(ticketsBudget);
    if (ticketsBudget.overBudget) {
      findings.push({
        severity: "error",
        code: "FILE_OVER_BUDGET",
        fixture: fixture.spec.id,
        file: ticketsBudget.file,
        actualTokens: ticketsBudget.tokens,
        limitTokens: ticketsBudget.limitTokens,
        overflowTokens: ticketsBudget.overflowTokens,
        message: `${fixture.spec.id}/${ticketsBudget.file} uses ${ticketsBudget.tokens} tokens (limit ${ticketsBudget.limitTokens}, +${ticketsBudget.overflowTokens}).`,
      });
    }

    const linkedPages = collectLinkedPages(fixture);
    const pageTokenMap = new Map<string, number>();
    for (const page of linkedPages) {
      const pagePath = join(fixture.pagesDir, page);
      if (!existsSync(pagePath)) continue;
      const pageContent = readFileSync(pagePath, "utf8");
      const measured = measureFile(fixture.spec.id, `pages/${page}`, "page", pageContent, limits.maxFileTokens);
      fixtureFiles.push(measured);
      pageTokenMap.set(page, measured.tokens);
      if (measured.overBudget) {
        findings.push({
          severity: "error",
          code: "FILE_OVER_BUDGET",
          fixture: fixture.spec.id,
          file: measured.file,
          actualTokens: measured.tokens,
          limitTokens: measured.limitTokens,
          overflowTokens: measured.overflowTokens,
          message: `${fixture.spec.id}/${measured.file} uses ${measured.tokens} tokens (limit ${measured.limitTokens}, +${measured.overflowTokens}).`,
        });
      }
    }

    files.push(...fixtureFiles);

    const fixtureCells: CellTokenBudget[] = [];
    for (const condition of conditions) {
      const renderedPrompt = buildFixturePrompt(fixture, condition);
      const userPromptTokens = estimateTokens(renderedPrompt);
      const totalInputTokens = systemPromptTokens + userPromptTokens;
      const projectedTotalTokens = totalInputTokens + limits.reserveOutputTokens;
      const headroomTokens = limits.contextWindow - projectedTotalTokens;
      const utilizationPct = roundTo((projectedTotalTokens / limits.contextWindow) * 100, 2);

      const promptNames = CONDITION_PROMPT_FILES[condition];
      const promptFilesTokens = promptNames.reduce((sum, name) => sum + (fileTokenMap.get(name) ?? 0), 0);
      const pagesTokens = linkedPages.reduce((sum, page) => sum + (pageTokenMap.get(page) ?? 0), 0);
      const ticketsTokens = ticketsBudget.tokens;
      const overheadTokens = Math.max(0, userPromptTokens - (promptFilesTokens + ticketsTokens + pagesTokens));

      const overPromptBudget = totalInputTokens > limits.maxPromptTokens;
      const overContextWindow = projectedTotalTokens > limits.contextWindow;
      const highUtilization = !overContextWindow && utilizationPct >= limits.warnUtilizationPct;

      const status: CellTokenBudget["status"] =
        overPromptBudget || overContextWindow ? "over_budget" : highUtilization ? "warn" : "ok";

      const filesIncluded = [
        ...promptNames.map((n) => `prompts/${n}`),
        fixture.spec.ticketsFile,
        ...linkedPages.map((p) => `pages/${p}`),
      ];

      const cell: CellTokenBudget = {
        fixture: fixture.spec.id,
        condition,
        systemTokens: systemPromptTokens,
        promptFilesTokens,
        ticketsTokens,
        pagesTokens,
        overheadTokens,
        userPromptTokens,
        totalInputTokens,
        reserveOutputTokens: limits.reserveOutputTokens,
        projectedTotalTokens,
        contextWindow: limits.contextWindow,
        maxPromptTokens: limits.maxPromptTokens,
        headroomTokens,
        utilizationPct,
        overPromptBudget,
        overContextWindow,
        highUtilization,
        status,
        filesIncluded,
      };
      fixtureCells.push(cell);
      cells.push(cell);

      if (overPromptBudget) {
        const overflow = totalInputTokens - limits.maxPromptTokens;
        findings.push({
          severity: "error",
          code: "PROMPT_OVER_BUDGET",
          fixture: fixture.spec.id,
          condition,
          actualTokens: totalInputTokens,
          limitTokens: limits.maxPromptTokens,
          overflowTokens: overflow,
          message: `${fixture.spec.id} (${condition}) input prompt uses ${totalInputTokens} tokens (limit ${limits.maxPromptTokens}, +${overflow}).`,
        });
      }
      if (overContextWindow) {
        const overflow = projectedTotalTokens - limits.contextWindow;
        findings.push({
          severity: "error",
          code: "CONTEXT_OVERFLOW",
          fixture: fixture.spec.id,
          condition,
          actualTokens: projectedTotalTokens,
          limitTokens: limits.contextWindow,
          overflowTokens: overflow,
          message: `${fixture.spec.id} (${condition}) projected total uses ${projectedTotalTokens} tokens (context window ${limits.contextWindow}, +${overflow}).`,
        });
      } else if (highUtilization) {
        findings.push({
          severity: "warn",
          code: "HIGH_UTILIZATION",
          fixture: fixture.spec.id,
          condition,
          actualTokens: projectedTotalTokens,
          limitTokens: limits.contextWindow,
          overflowTokens: 0,
          message: `${fixture.spec.id} (${condition}) reaches ${utilizationPct.toFixed(1)}% of ${limits.contextWindow}-token context window (warn threshold ${limits.warnUtilizationPct}%).`,
        });
      }
    }

    const worstCell = fixtureCells.reduce((best, curr) =>
      curr.projectedTotalTokens > best.projectedTotalTokens ? curr : best,
    );
    const overBudgetCells = fixtureCells.filter((c) => c.status === "over_budget").length;
    const overBudgetFiles = fixtureFiles.filter((f) => f.overBudget).length;
    const warningCount = fixtureCells.filter((c) => c.status === "warn").length;
    const fixtureStatus: FixtureBudgetSummary["status"] =
      overBudgetCells > 0 || overBudgetFiles > 0 ? "over_budget" : warningCount > 0 ? "warn" : "ok";

    fixturesSummary.push({
      fixture: fixture.spec.id,
      name: fixture.spec.name,
      tags: [...fixture.spec.tags],
      fileCount: fixtureFiles.length,
      maxInputTokens: Math.max(...fixtureCells.map((c) => c.totalInputTokens)),
      maxProjectedTokens: worstCell.projectedTotalTokens,
      maxUtilizationPct: worstCell.utilizationPct,
      worstCondition: worstCell.condition,
      overBudgetCells,
      overBudgetFiles,
      warningCount,
      status: fixtureStatus,
    });
  }

  if (opts.includeTemplates) {
    const repoRoot = resolve(opts.repoRoot ?? resolve(DEFAULT_TEST_DIR, ".."));
    const templatesDir = join(repoRoot, "templates");
    if (existsSync(templatesDir)) {
      const mdFiles = readdirSync(templatesDir)
        .filter((f) => f.endsWith(".md"))
        .toSorted();
      for (const file of mdFiles) {
        const content = readFileSync(join(templatesDir, file), "utf8");
        const limit = file === "RULES.md" ? limits.maxRulesTokens : limits.maxFileTokens;
        const measured = measureFile("templates", `templates/${file}`, "template", content, limit);
        files.push(measured);
        if (measured.overBudget) {
          findings.push({
            severity: "error",
            code: file === "RULES.md" ? "RULES_OVER_BUDGET" : "FILE_OVER_BUDGET",
            fixture: "templates",
            file: measured.file,
            actualTokens: measured.tokens,
            limitTokens: measured.limitTokens,
            overflowTokens: measured.overflowTokens,
            message: `${measured.file} uses ${measured.tokens} tokens (limit ${measured.limitTokens}, +${measured.overflowTokens}).`,
          });
        }
      }
    }
  }

  const totalInputTokensAcrossCells = cells.reduce((sum, c) => sum + c.totalInputTokens, 0);
  const maxCellInputTokens = cells.length > 0 ? Math.max(...cells.map((c) => c.totalInputTokens)) : 0;
  const maxCellProjectedTokens = cells.length > 0 ? Math.max(...cells.map((c) => c.projectedTotalTokens)) : 0;
  const maxUtilizationPct = cells.length > 0 ? Math.max(...cells.map((c) => c.utilizationPct)) : 0;
  const overBudgetCells = cells.filter((c) => c.status === "over_budget").length;
  const overBudgetFiles = files.filter((f) => f.overBudget).length;
  const overBudgetFixtures = fixturesSummary.filter((f) => f.status === "over_budget").length;
  const warningCount = findings.filter((f) => f.severity === "warn").length;
  const errorCount = findings.filter((f) => f.severity === "error").length;
  const passed = errorCount === 0;
  const status: AuditBudgetReport["summary"]["status"] =
    errorCount > 0 ? "fail" : warningCount > 0 ? "warn" : "pass";

  return {
    schemaVersion: 1,
    limits,
    systemPromptTokens,
    summary: {
      fixtureCount: fixturesSummary.length,
      conditionCount: conditions.length,
      auditedCells: cells.length,
      auditedFiles: files.length,
      totalInputTokensAcrossCells,
      maxCellInputTokens,
      maxCellProjectedTokens,
      maxUtilizationPct: roundTo(maxUtilizationPct, 2),
      overBudgetFixtures,
      overBudgetCells,
      overBudgetFiles,
      warningCount,
      passed,
      status,
    },
    fixtures: fixturesSummary,
    cells,
    files,
    findings,
  };
}

export function formatAuditBudgetJson(report: AuditBudgetReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatAuditBudgetMarkdown(report: AuditBudgetReport): string {
  const lines: string[] = [];
  const badge = report.summary.status.toUpperCase();
  lines.push(`# Context Window and Token Budget Audit [${badge}]`);
  lines.push("");
  lines.push(
    `- **Limits:** context window ${report.limits.contextWindow}, max prompt ${report.limits.maxPromptTokens}, max file ${report.limits.maxFileTokens}, max RULES.md ${report.limits.maxRulesTokens}, reserve output ${report.limits.reserveOutputTokens}, warn >= ${report.limits.warnUtilizationPct}%`,
  );
  lines.push(
    `- **Scope:** ${report.summary.fixtureCount} fixtures, ${report.summary.auditedCells} cells, ${report.summary.auditedFiles} files (system prompt: ${report.systemPromptTokens} tokens)`,
  );
  lines.push(
    `- **Peak Usage:** ${report.summary.maxCellInputTokens} input tokens, ${report.summary.maxCellProjectedTokens} projected total (${report.summary.maxUtilizationPct.toFixed(1)}% of context window)`,
  );
  lines.push(
    `- **Violations:** ${report.summary.overBudgetCells} over-budget cells, ${report.summary.overBudgetFiles} over-budget files, ${report.summary.warningCount} warnings`,
  );
  lines.push("");

  lines.push("## Fixture Condition Budgets");
  lines.push("");
  lines.push("| Fixture | Condition | System | Prompts | Tickets | Pages | Input Total | Projected | Headroom | Utilization | Status |");
  lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |");
  for (const c of report.cells) {
    lines.push(
      `| ${c.fixture} | ${c.condition} | ${c.systemTokens} | ${c.promptFilesTokens} | ${c.ticketsTokens} | ${c.pagesTokens} | ${c.totalInputTokens} | ${c.projectedTotalTokens} | ${c.headroomTokens} | ${c.utilizationPct.toFixed(1)}% | ${c.status} |`,
    );
  }
  lines.push("");

  lines.push("## File Token Breakdown");
  lines.push("");
  lines.push("| Fixture | File | Category | Lines | Words | Tokens | Limit | Status |");
  lines.push("| --- | --- | --- | ---: | ---: | ---: | ---: | --- |");
  for (const f of report.files) {
    const fileStatus = f.overBudget ? `OVER (+${f.overflowTokens})` : "ok";
    lines.push(
      `| ${f.fixture} | \`${f.file}\` | ${f.category} | ${f.lines} | ${f.words} | ${f.tokens} | ${f.limitTokens} | ${fileStatus} |`,
    );
  }
  lines.push("");

  lines.push("## Findings");
  lines.push("");
  if (report.findings.length === 0) {
    lines.push("No budget violations or warnings detected.");
  } else {
    for (const finding of report.findings) {
      lines.push(`- [${finding.severity.toUpperCase()}] \`${finding.code}\`: ${finding.message}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

export function formatAuditBudgetText(report: AuditBudgetReport): string {
  const lines: string[] = [];
  const badge = report.summary.status.toUpperCase();
  lines.push(
    `audit-budget [${badge}] fixtures=${report.summary.fixtureCount} cells=${report.summary.auditedCells} files=${report.summary.auditedFiles} maxInput=${report.summary.maxCellInputTokens} maxUtil=${report.summary.maxUtilizationPct.toFixed(1)}% overCells=${report.summary.overBudgetCells} overFiles=${report.summary.overBudgetFiles} warnings=${report.summary.warningCount}`,
  );
  lines.push(
    `Limits: contextWindow=${report.limits.contextWindow} maxPrompt=${report.limits.maxPromptTokens} maxFile=${report.limits.maxFileTokens} maxRules=${report.limits.maxRulesTokens} reserveOutput=${report.limits.reserveOutputTokens}`,
  );
  lines.push("");

  const header = ["fixture", "condition", "input", "projected", "headroom", "util%", "status"];
  const rows: string[][] = [header];
  for (const c of report.cells) {
    rows.push([
      c.fixture,
      c.condition,
      String(c.totalInputTokens),
      String(c.projectedTotalTokens),
      String(c.headroomTokens),
      `${c.utilizationPct.toFixed(1)}%`,
      c.status,
    ]);
  }
  const widths = header.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  for (const row of rows) {
    lines.push(row.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join("  "));
  }

  if (report.findings.length > 0) {
    lines.push("");
    lines.push("Findings:");
    for (const f of report.findings) {
      lines.push(`  - [${f.severity.toUpperCase()}] ${f.code}: ${f.message}`);
    }
  }

  return lines.join("\n");
}

export type AuditBudgetCliOptions = {
  fixture: string;
  conditions: Condition[];
  tags: string[];
  filter?: string;
  limits: Partial<BudgetLimits>;
  includeTemplates: boolean;
  failOnOverBudget: boolean;
  failOnWarn: boolean;
  format: AuditBudgetOutputFormat;
  outPath?: string;
  testDir: string;
  repoRoot?: string;
  help: boolean;
};

export const AUDIT_BUDGET_USAGE = [
  "Usage: small-you audit-budget [options]",
  "",
  "Compute deterministic token budgets across prompt files and fixtures and flag over-budget entries.",
  "",
  "Options:",
  "  --fixture <ids|all>          Fixture IDs, paths, or 'all' (default: all)",
  "  --conditions <list>          Comma-separated conditions: bare,small-you,answered",
  "  --tag <tags>                 Filter fixtures by comma-separated tags",
  "  --filter <pattern>           Filter fixtures by substring or /regex/flags",
  "  --context-window <n>         Context window size in tokens (default: 8192)",
  "  --max-prompt-tokens <n>      Max input tokens per fixture+condition (default: 4096)",
  "  --max-file-tokens <n>        Max tokens per individual file (default: 1500)",
  "  --max-rules-tokens <n>       Max tokens for RULES.md files (default: 350)",
  "  --reserve-output <n>         Reserved output tokens (default: 350)",
  "  --warn-utilization <pct>     Warning threshold % of context window (default: 75)",
  "  --include-templates          Also audit templates/*.md files",
  "  --fail-on-over-budget        Exit 1 if any cell or file exceeds configured limits",
  "  --fail-on-warn               Exit 1 if any over-budget error or utilization warning occurs",
  "  --format <text|md|json>      Output format (default: text)",
  "  --out <path>                 Write output to file instead of stdout",
  "  --test-dir <dir>             Override test directory",
  "  --repo-root <dir>            Override repository root (for --include-templates)",
  "  -h, --help                   Show this help",
].join("\n");

function parsePositiveIntOption(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${flag} must be a positive integer, got "${raw}"`);
  }
  return n;
}

function parseNonNegativeIntOption(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`${flag} must be a non-negative integer, got "${raw}"`);
  }
  return n;
}

function parseConditionsList(raw: string | undefined): Condition[] {
  if (!raw) return [...CONDITIONS];
  const tokens = raw
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new Error("--conditions must include at least one condition");
  }
  const out: Condition[] = [];
  for (const t of tokens) {
    if (!isCondition(t)) {
      throw new Error(`unknown condition "${t}" (expected one of: ${CONDITIONS.join(", ")})`);
    }
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

export function parseAuditBudgetCliArgs(argv: string[]): AuditBudgetCliOptions {
  const { values } = parseArgs({
    args: argv,
    options: {
      fixture: { type: "string", default: "all" },
      conditions: { type: "string" },
      tag: { type: "string" },
      filter: { type: "string" },
      "context-window": { type: "string" },
      "max-prompt-tokens": { type: "string" },
      "max-file-tokens": { type: "string" },
      "max-rules-tokens": { type: "string" },
      "reserve-output": { type: "string" },
      "warn-utilization": { type: "string" },
      "include-templates": { type: "boolean", default: false },
      "fail-on-over-budget": { type: "boolean", default: false },
      "fail-on-warn": { type: "boolean", default: false },
      format: { type: "string", default: "text" },
      out: { type: "string" },
      "test-dir": { type: "string" },
      "repo-root": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
    strict: true,
  });

  const rawFormat = values.format.trim().toLowerCase();
  let format: AuditBudgetOutputFormat;
  if (rawFormat === "text") format = "text";
  else if (rawFormat === "md" || rawFormat === "markdown") format = "markdown";
  else if (rawFormat === "json") format = "json";
  else throw new Error(`invalid --format "${values.format}" (expected text, md, markdown, or json)`);

  let warnUtilizationPct: number | undefined;
  if (values["warn-utilization"] !== undefined) {
    const parsed = Number(values["warn-utilization"]);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 100) {
      throw new Error(`--warn-utilization must be in (0, 100], got "${values["warn-utilization"]}"`);
    }
    warnUtilizationPct = parsed;
  }

  return {
    fixture: values.fixture,
    conditions: parseConditionsList(values.conditions),
    tags: values.tag ? normalizeTags(values.tag) : [],
    filter: values.filter,
    limits: {
      contextWindow: parsePositiveIntOption(values["context-window"], "--context-window"),
      maxPromptTokens: parsePositiveIntOption(values["max-prompt-tokens"], "--max-prompt-tokens"),
      maxFileTokens: parsePositiveIntOption(values["max-file-tokens"], "--max-file-tokens"),
      maxRulesTokens: parsePositiveIntOption(values["max-rules-tokens"], "--max-rules-tokens"),
      reserveOutputTokens: parseNonNegativeIntOption(values["reserve-output"], "--reserve-output"),
      warnUtilizationPct,
    },
    includeTemplates: values["include-templates"],
    failOnOverBudget: values["fail-on-over-budget"],
    failOnWarn: values["fail-on-warn"],
    format,
    outPath: values.out,
    testDir: values["test-dir"] ? resolve(values["test-dir"]) : DEFAULT_TEST_DIR,
    repoRoot: values["repo-root"] ? resolve(values["repo-root"]) : undefined,
    help: values.help,
  };
}

export async function runAuditBudgetCli(argv: string[]): Promise<number> {
  let opts: AuditBudgetCliOptions;
  try {
    opts = parseAuditBudgetCliArgs(argv);
  } catch (err) {
    console.error(`audit-budget error: ${err instanceof Error ? err.message : String(err)}`);
    console.error(`\n${AUDIT_BUDGET_USAGE}`);
    return AUDIT_BUDGET_EXIT.USAGE_ERROR;
  }

  if (opts.help) {
    console.log(AUDIT_BUDGET_USAGE);
    return AUDIT_BUDGET_EXIT.OK;
  }

  let report: AuditBudgetReport;
  try {
    const candidates = resolveFixtures(opts.fixture, opts.testDir);
    const selected = selectFixtures(candidates, {
      tags: opts.tags,
      filter: opts.filter,
    });
    if (selected.length === 0) {
      throw new Error("no fixtures matched the specified --fixture/--tag/--filter criteria");
    }
    report = auditTokenBudgets({
      fixtures: selected,
      conditions: opts.conditions,
      limits: opts.limits,
      includeTemplates: opts.includeTemplates,
      repoRoot: opts.repoRoot,
    });
  } catch (err) {
    console.error(`audit-budget error: ${err instanceof Error ? err.message : String(err)}`);
    return AUDIT_BUDGET_EXIT.USAGE_ERROR;
  }

  const output =
    opts.format === "json"
      ? formatAuditBudgetJson(report)
      : opts.format === "markdown"
        ? formatAuditBudgetMarkdown(report)
        : formatAuditBudgetText(report);

  if (opts.outPath) {
    const outResolved = resolve(opts.outPath);
    mkdirSync(dirname(outResolved), { recursive: true });
    writeFileSync(outResolved, `${output}\n`, "utf8");
  } else {
    console.log(output);
  }

  if (opts.failOnWarn && report.summary.status !== "pass") {
    return AUDIT_BUDGET_EXIT.OVER_BUDGET;
  }
  if (opts.failOnOverBudget && !report.summary.passed) {
    return AUDIT_BUDGET_EXIT.OVER_BUDGET;
  }
  return AUDIT_BUDGET_EXIT.OK;
}

if (import.meta.main) {
  process.exit(await runAuditBudgetCli(Bun.argv.slice(2)));
}
