import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUDIT_BUDGET_EXIT,
  auditTokenBudgets,
  formatAuditBudgetJson,
  formatAuditBudgetMarkdown,
  formatAuditBudgetText,
  parseAuditBudgetCliArgs,
  resolveBudgetLimits,
  runAuditBudgetCli,
} from "./audit-budget.ts";
import { runCli } from "./cli.ts";
import { discoverFixtures } from "./suites.ts";

describe("context-window and token-budget auditor (audit-budget)", () => {
  test("computes deterministic token budgets across all repo fixtures and templates", () => {
    const fixtures = discoverFixtures();
    const first = auditTokenBudgets({ fixtures, includeTemplates: true });
    const second = auditTokenBudgets({ fixtures, includeTemplates: true });

    expect(first).toEqual(second);
    expect(first.schemaVersion).toBe(1);
    expect(first.summary.fixtureCount).toBe(fixtures.length);
    expect(first.summary.conditionCount).toBe(3);
    expect(first.summary.auditedCells).toBe(fixtures.length * 3);
    expect(first.summary.passed).toBe(true);
    expect(first.summary.status).toBe("pass");
    expect(first.summary.overBudgetCells).toBe(0);
    expect(first.summary.overBudgetFiles).toBe(0);
    expect(first.findings).toHaveLength(0);

    // Every fixture should grow in tokens from bare -> small-you -> answered.
    for (const f of fixtures) {
      const bare = first.cells.find((c) => c.fixture === f.spec.id && c.condition === "bare");
      const smallYou = first.cells.find((c) => c.fixture === f.spec.id && c.condition === "small-you");
      const answered = first.cells.find((c) => c.fixture === f.spec.id && c.condition === "answered");
      expect(bare).toBeDefined();
      expect(smallYou).toBeDefined();
      expect(answered).toBeDefined();
      expect(bare!.totalInputTokens).toBeLessThan(smallYou!.totalInputTokens);
      expect(smallYou!.totalInputTokens).toBeLessThan(answered!.totalInputTokens);
      expect(answered!.projectedTotalTokens).toBe(
        answered!.totalInputTokens + first.limits.reserveOutputTokens,
      );
      expect(answered!.headroomTokens).toBe(
        first.limits.contextWindow - answered!.projectedTotalTokens,
      );
    }

    // Templates should be included when requested.
    expect(first.files.some((file) => file.category === "template" && file.file === "templates/RULES.md")).toBe(true);
  });

  test("flags prompt over-budget, context overflow, file limits, RULES.md limit, and high utilization", () => {
    const fixtures = discoverFixtures();
    const report = auditTokenBudgets({
      fixtures,
      limits: {
        contextWindow: 1700,
        maxPromptTokens: 1300,
        maxFileTokens: 600,
        maxRulesTokens: 160,
        reserveOutputTokens: 200,
        warnUtilizationPct: 70,
      },
    });

    expect(report.summary.passed).toBe(false);
    expect(report.summary.status).toBe("fail");
    expect(report.summary.overBudgetCells).toBeGreaterThan(0);
    expect(report.summary.overBudgetFiles).toBeGreaterThan(0);

    const codes = new Set(report.findings.map((f) => f.code));
    expect(codes.has("PROMPT_OVER_BUDGET")).toBe(true);
    expect(codes.has("CONTEXT_OVERFLOW")).toBe(true);
    expect(codes.has("FILE_OVER_BUDGET")).toBe(true);
    expect(codes.has("RULES_OVER_BUDGET")).toBe(true);
    expect(codes.has("HIGH_UTILIZATION")).toBe(true);

    const defaultSummary = report.fixtures.find((f) => f.fixture === "default");
    expect(defaultSummary?.status).toBe("over_budget");
    expect(defaultSummary?.worstCondition).toBe("answered");
  });

  test("reports warn status cleanly when utilization crosses warn threshold without hard overflow", () => {
    const fixtures = discoverFixtures().filter((f) => f.spec.id === "pr-triage");
    const report = auditTokenBudgets({
      fixtures,
      conditions: ["answered"],
      limits: {
        contextWindow: 2000,
        maxPromptTokens: 2000,
        maxFileTokens: 1500,
        maxRulesTokens: 350,
        reserveOutputTokens: 350,
        warnUtilizationPct: 70,
      },
    });

    expect(report.summary.passed).toBe(true);
    expect(report.summary.status).toBe("warn");
    expect(report.summary.warningCount).toBe(1);
    expect(report.findings[0]?.code).toBe("HIGH_UTILIZATION");
    expect(report.cells[0]?.status).toBe("warn");
  });

  test("rejects invalid budget limits deterministically", () => {
    expect(() => resolveBudgetLimits({ contextWindow: 0 })).toThrow(/contextWindow/);
    expect(() => resolveBudgetLimits({ maxPromptTokens: -10 })).toThrow(/maxPromptTokens/);
    expect(() => resolveBudgetLimits({ maxFileTokens: 1.5 })).toThrow(/maxFileTokens/);
    expect(() => resolveBudgetLimits({ maxRulesTokens: 0 })).toThrow(/maxRulesTokens/);
    expect(() => resolveBudgetLimits({ reserveOutputTokens: -1 })).toThrow(/reserveOutputTokens/);
    expect(() => resolveBudgetLimits({ warnUtilizationPct: 0 })).toThrow(/warnUtilizationPct/);
    expect(() => resolveBudgetLimits({ warnUtilizationPct: 101 })).toThrow(/warnUtilizationPct/);
  });

  test("formats deterministic JSON, Markdown, and text reports with zero em-dashes", () => {
    const fixtures = discoverFixtures();
    const report = auditTokenBudgets({ fixtures });

    const jsonText = formatAuditBudgetJson(report);
    const mdText = formatAuditBudgetMarkdown(report);
    const plainText = formatAuditBudgetText(report);

    expect(JSON.parse(jsonText)).toEqual(report);
    expect(mdText).toContain("# Context Window and Token Budget Audit [PASS]");
    expect(mdText).toContain("## Fixture Condition Budgets");
    expect(mdText).toContain("## File Token Breakdown");
    expect(mdText).toContain("No budget violations or warnings detected.");
    expect(plainText).toContain("audit-budget [PASS]");
    expect(mdText).not.toContain("\u2014");
    expect(plainText).not.toContain("\u2014");
  });
});

describe("audit-budget CLI and unified CLI integration", () => {
  test("parses CLI options and rejects invalid values", () => {
    const parsed = parseAuditBudgetCliArgs([
      "--fixture",
      "default,pr-triage",
      "--conditions",
      "bare,answered",
      "--context-window",
      "4096",
      "--max-prompt-tokens",
      "2000",
      "--max-file-tokens",
      "1000",
      "--max-rules-tokens",
      "300",
      "--reserve-output",
      "256",
      "--warn-utilization",
      "80",
      "--include-templates",
      "--fail-on-over-budget",
      "--format",
      "md",
    ]);

    expect(parsed.fixture).toBe("default,pr-triage");
    expect(parsed.conditions).toEqual(["bare", "answered"]);
    expect(parsed.limits.contextWindow).toBe(4096);
    expect(parsed.limits.maxPromptTokens).toBe(2000);
    expect(parsed.limits.maxFileTokens).toBe(1000);
    expect(parsed.limits.maxRulesTokens).toBe(300);
    expect(parsed.limits.reserveOutputTokens).toBe(256);
    expect(parsed.limits.warnUtilizationPct).toBe(80);
    expect(parsed.includeTemplates).toBe(true);
    expect(parsed.failOnOverBudget).toBe(true);
    expect(parsed.format).toBe("markdown");

    expect(() => parseAuditBudgetCliArgs(["--format", "yaml"])).toThrow(/invalid --format/);
    expect(() => parseAuditBudgetCliArgs(["--conditions", "bogus"])).toThrow(/unknown condition/);
    expect(() => parseAuditBudgetCliArgs(["--context-window", "0"])).toThrow(/--context-window/);
  });

  test("writes JSON and Markdown reports and enforces --fail-on-over-budget via unified CLI", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "small-you-audit-budget-"));
    try {
      const jsonOut = join(workDir, "budget.json");
      const mdOut = join(workDir, "budget.md");

      const okCode = await runCli([
        "audit-budget",
        "--fixture",
        "all",
        "--include-templates",
        "--fail-on-over-budget",
        "--format",
        "json",
        "--out",
        jsonOut,
      ]);
      expect(okCode).toBe(AUDIT_BUDGET_EXIT.OK);

      const parsed = JSON.parse(readFileSync(jsonOut, "utf8")) as {
        summary: { passed: boolean; fixtureCount: number };
      };
      expect(parsed.summary.passed).toBe(true);
      expect(parsed.summary.fixtureCount).toBe(3);

      const failCode = await runAuditBudgetCli([
        "--fixture",
        "default",
        "--max-prompt-tokens",
        "500",
        "--fail-on-over-budget",
        "--format",
        "md",
        "--out",
        mdOut,
      ]);
      expect(failCode).toBe(AUDIT_BUDGET_EXIT.OVER_BUDGET);

      const md = readFileSync(mdOut, "utf8");
      expect(md).toContain("[FAIL]");
      expect(md).toContain("PROMPT_OVER_BUDGET");
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
