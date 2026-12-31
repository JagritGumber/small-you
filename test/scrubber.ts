import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_TEST_DIR } from "./lib.ts";

export const SCRUB_CATEGORIES = [
  "bearer_token",
  "api_key",
  "slack_webhook",
  "discord_webhook",
  "email",
  "private_path",
] as const;

export type ScrubCategory = (typeof SCRUB_CATEGORIES)[number];
export type ScrubOutputFormat = "text" | "markdown" | "json";

export const SCRUB_EXIT = {
  CLEAN: 0,
  FINDINGS: 1,
  USAGE_ERROR: 2,
} as const;

export type ScrubFinding = {
  file: string | null;
  category: ScrubCategory;
  ruleId: string;
  line: number;
  column: number;
  start: number;
  end: number;
  maskedPreview: string;
  replacement: string;
};

export type ScrubTextResult = {
  scrubbed: string;
  changed: boolean;
  findings: ScrubFinding[];
};

export type ScrubOptions = {
  hashIds?: boolean;
  ignoreCategories?: readonly ScrubCategory[];
  allowlist?: readonly (string | RegExp)[];
};

export type ScrubFileReport = {
  file: string;
  findingsCount: number;
  changed: boolean;
  written: boolean;
  findings: ScrubFinding[];
};

export type ScrubScanReport = {
  schemaVersion: 1;
  mode: "check" | "scrub" | "dry-run";
  clean: boolean;
  summary: {
    filesScanned: number;
    filesWithFindings: number;
    filesModified: number;
    totalFindings: number;
    byCategory: Record<ScrubCategory, number>;
  };
  files: ScrubFileReport[];
};

type DetectionRule = {
  id: string;
  category: ScrubCategory;
  priority: number;
  regex: RegExp;
  // Optional capture group index to redact instead of the whole match (e.g. value of api_key=...)
  captureGroup?: number;
};

const DETECTION_RULES: readonly DetectionRule[] = [
  {
    id: "slack-webhook-url",
    category: "slack_webhook",
    priority: 100,
    regex: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/[A-Za-z0-9]{16,}/g,
  },
  {
    id: "discord-webhook-url",
    category: "discord_webhook",
    priority: 100,
    regex: /https:\/\/(?:discord|discordapp)\.com\/api\/webhooks\/\d{15,22}\/[A-Za-z0-9_-]{30,}/g,
  },
  {
    id: "authorization-bearer-header",
    category: "bearer_token",
    priority: 90,
    regex: /\bAuthorization\s*:\s*Bearer\s+([A-Za-z0-9._~+/=-]{12,})/gi,
    captureGroup: 1,
  },
  {
    id: "bearer-jwt-or-token",
    category: "bearer_token",
    priority: 85,
    regex: /\bBearer\s+(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|[A-Za-z0-9._~+/=-]{20,})/g,
    captureGroup: 1,
  },
  {
    id: "anthropic-api-key",
    category: "api_key",
    priority: 80,
    regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    id: "openai-api-key",
    category: "api_key",
    priority: 80,
    regex: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    id: "github-token",
    category: "api_key",
    priority: 80,
    regex: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
  },
  {
    id: "aws-access-key-id",
    category: "api_key",
    priority: 80,
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    id: "google-api-key",
    category: "api_key",
    priority: 80,
    regex: /\bAIza[0-9A-Za-z_-]{35,45}\b/g,
  },
  {
    id: "slack-api-token",
    category: "api_key",
    priority: 80,
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  },
  {
    id: "stripe-api-key",
    category: "api_key",
    priority: 80,
    regex: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g,
  },
  {
    id: "generic-secret-assignment",
    category: "api_key",
    priority: 70,
    regex: /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token)\s*[:=]\s*["']?([A-Za-z0-9._-]{20,})["']?/gi,
    captureGroup: 1,
  },
  {
    id: "email-address",
    category: "email",
    priority: 60,
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}\b/g,
  },
  {
    id: "unix-home-path",
    category: "private_path",
    priority: 50,
    regex: /(?<![A-Za-z0-9_.-])\/(?:Users|home)\/[A-Za-z0-9._-]+(?:\/[^\s"'`,;)}\]<>\\]+)*/g,
  },
  {
    id: "macos-private-var-path",
    category: "private_path",
    priority: 50,
    regex: /(?<![A-Za-z0-9_.-])\/private\/var\/(?:folders|db|root)\/[^\s"'`,;)}\]<>\\]+/g,
  },
  {
    id: "windows-user-path-escaped",
    category: "private_path",
    priority: 50,
    regex: /\b[A-Za-z]:\\\\Users\\\\[A-Za-z0-9._-]+(?:\\\\[^\s"'`,;)}\]<>]+)*/g,
  },
  {
    id: "windows-user-path",
    category: "private_path",
    priority: 49,
    regex: /\b[A-Za-z]:\\Users\\[A-Za-z0-9._-]+(?:\\[^\s"'`,;)}\]<>]+)*/g,
  },
];

const REDACTED_MARKER_REGEX = /\[REDACTED:[A-Z_]+(?::[0-9a-f]{8})?\]/g;
const SKIP_DIR_NAMES = new Set([".git", "node_modules", "dist"]);
const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".woff",
  ".woff2",
  ".ttf",
  ".exe",
  ".bin",
]);

function emptyCategoryCounts(): Record<ScrubCategory, number> {
  return {
    bearer_token: 0,
    api_key: 0,
    slack_webhook: 0,
    discord_webhook: 0,
    email: 0,
    private_path: 0,
  };
}

export function isScrubCategory(value: string): value is ScrubCategory {
  return (SCRUB_CATEGORIES as readonly string[]).includes(value);
}

export function maskSecretPreview(value: string): string {
  if (value.length < 10) return "***";
  return `${value.slice(0, 3)}***${value.slice(-2)}`;
}

export function buildRedactionPlaceholder(category: ScrubCategory, rawValue: string, hashIds = false): string {
  const tag = category.toUpperCase();
  if (!hashIds) return `[REDACTED:${tag}]`;
  const digest = createHash("sha256").update(rawValue, "utf8").digest("hex").slice(0, 8);
  return `[REDACTED:${tag}:${digest}]`;
}

function buildLineOffsets(text: string): number[] {
  const offsets = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") offsets.push(i + 1);
  }
  return offsets;
}

function offsetToLineCol(offsets: readonly number[], index: number): { line: number; column: number } {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid]! <= index) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const lineIdx = Math.max(0, hi);
  return {
    line: lineIdx + 1,
    column: index - offsets[lineIdx]! + 1,
  };
}

function compileAllowlist(allowlist: readonly (string | RegExp)[] | undefined): RegExp[] {
  if (!allowlist || allowlist.length === 0) return [];
  return allowlist.map((entry) => {
    if (entry instanceof RegExp) {
      const statelessFlags = entry.flags.replace(/[gy]/g, "");
      return new RegExp(entry.source, statelessFlags);
    }
    const trimmed = entry.trim();
    if (trimmed.startsWith("/") && trimmed.lastIndexOf("/") > 0) {
      const lastSlash = trimmed.lastIndexOf("/");
      const pattern = trimmed.slice(1, lastSlash);
      const rawFlags = trimmed.slice(lastSlash + 1);
      // Validate raw flags first, then strip stateful g/y flags so repeated .test() calls stay stateless.
      const validated = new RegExp(pattern, rawFlags);
      const statelessFlags = validated.flags.replace(/[gy]/g, "");
      return statelessFlags === validated.flags ? validated : new RegExp(validated.source, statelessFlags);
    }
    return new RegExp(trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  });
}

function isAllowed(value: string, allowlistRegexes: readonly RegExp[]): boolean {
  return allowlistRegexes.some((rx) => rx.test(value));
}

function findProtectedSpans(text: string): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  for (const m of text.matchAll(REDACTED_MARKER_REGEX)) {
    if (m.index !== undefined) {
      spans.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  return spans;
}

function overlapsProtected(start: number, end: number, spans: readonly { start: number; end: number }[]): boolean {
  return spans.some((s) => start < s.end && end > s.start);
}

type RawCandidate = {
  start: number;
  end: number;
  category: ScrubCategory;
  ruleId: string;
  priority: number;
  value: string;
};

export function scrubText(
  text: string,
  opts: ScrubOptions & { fileLabel?: string | null } = {},
): ScrubTextResult {
  const ignoreSet = new Set<ScrubCategory>(opts.ignoreCategories ?? []);
  const allowlistRegexes = compileAllowlist(opts.allowlist);
  const protectedSpans = findProtectedSpans(text);
  const candidates: RawCandidate[] = [];

  for (const rule of DETECTION_RULES) {
    if (ignoreSet.has(rule.category)) continue;
    const rx = new RegExp(rule.regex.source, rule.regex.flags);
    for (const match of text.matchAll(rx)) {
      if (match.index === undefined) continue;
      let start = match.index;
      let value = match[0];

      if (rule.captureGroup !== undefined) {
        const groupVal = match[rule.captureGroup];
        if (!groupVal) continue;
        const relOffset = match[0].lastIndexOf(groupVal);
        if (relOffset < 0) continue;
        start = match.index + relOffset;
        value = groupVal;
      }

      const end = start + value.length;
      if (overlapsProtected(start, end, protectedSpans)) continue;
      if (isAllowed(value, allowlistRegexes)) continue;

      candidates.push({
        start,
        end,
        category: rule.category,
        ruleId: rule.id,
        priority: rule.priority,
        value,
      });
    }
  }

  if (candidates.length === 0) {
    return { scrubbed: text, changed: false, findings: [] };
  }

  // Deterministic overlap resolution: higher priority first, then longer span, then earlier start.
  const ranked = candidates.toSorted((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    const lenDiff = b.end - b.start - (a.end - a.start);
    if (lenDiff !== 0) return lenDiff;
    return a.start - b.start;
  });

  const accepted: RawCandidate[] = [];
  for (const cand of ranked) {
    const overlaps = accepted.some((other) => cand.start < other.end && cand.end > other.start);
    if (!overlaps) {
      accepted.push(cand);
    }
  }

  const ordered = accepted.toSorted((a, b) => a.start - b.start);
  const lineOffsets = buildLineOffsets(text);
  const findings: ScrubFinding[] = [];
  const pieces: string[] = [];
  let cursor = 0;

  for (const span of ordered) {
    const replacement = buildRedactionPlaceholder(span.category, span.value, Boolean(opts.hashIds));
    const loc = offsetToLineCol(lineOffsets, span.start);
    findings.push({
      file: opts.fileLabel ?? null,
      category: span.category,
      ruleId: span.ruleId,
      line: loc.line,
      column: loc.column,
      start: span.start,
      end: span.end,
      maskedPreview: maskSecretPreview(span.value),
      replacement,
    });
    pieces.push(text.slice(cursor, span.start), replacement);
    cursor = span.end;
  }
  pieces.push(text.slice(cursor));

  const scrubbed = pieces.join("");
  return {
    scrubbed,
    changed: scrubbed !== text,
    findings,
  };
}

export function defaultScrubTargets(repoRoot = resolve(dirname(DEFAULT_TEST_DIR))): string[] {
  const candidates = [
    join(repoRoot, "templates"),
    join(repoRoot, "test/fixture"),
    join(repoRoot, "test/fixtures"),
    join(repoRoot, "test/small-you"),
    join(repoRoot, "test/results"),
  ];
  return candidates.filter((p) => existsSync(p));
}

function collectFilesRecursive(targetPath: string, out: string[], seen: Set<string>): void {
  const st = statSync(targetPath);
  if (st.isDirectory()) {
    for (const entry of readdirSync(targetPath).toSorted()) {
      if (SKIP_DIR_NAMES.has(entry)) continue;
      collectFilesRecursive(join(targetPath, entry), out, seen);
    }
    return;
  }
  if (!st.isFile()) return;
  if (BINARY_EXTENSIONS.has(extname(targetPath).toLowerCase())) return;
  if (!seen.has(targetPath)) {
    seen.add(targetPath);
    out.push(targetPath);
  }
}

export function discoverScrubFiles(
  targets: readonly string[] = [],
  cwd = process.cwd(),
  repoRoot = resolve(dirname(DEFAULT_TEST_DIR)),
): string[] {
  const inputs = targets.length > 0 ? targets : defaultScrubTargets(repoRoot);
  const out: string[] = [];
  const seen = new Set<string>();

  for (const rawTarget of inputs) {
    const trimmed = rawTarget.trim();
    if (!trimmed) continue;
    const candidate = isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
    if (!existsSync(candidate)) {
      throw new Error(`scrub target not found: ${trimmed}`);
    }
    collectFilesRecursive(candidate, out, seen);
  }

  return out.toSorted();
}

export function scanAndScrubFiles(
  filePaths: readonly string[],
  opts: ScrubOptions & {
    mode: "check" | "scrub" | "dry-run";
    baseDir?: string;
    singleFileOut?: string;
  },
): ScrubScanReport {
  const baseDir = opts.baseDir ?? process.cwd();
  const byCategory = emptyCategoryCounts();
  const files: ScrubFileReport[] = [];
  let filesWithFindings = 0;
  let filesModified = 0;
  let totalFindings = 0;

  for (const fullPath of filePaths) {
    const rel = relative(baseDir, fullPath).replaceAll("\\", "/") || fullPath;
    const content = readFileSync(fullPath, "utf8");
    const result = scrubText(content, {
      hashIds: opts.hashIds,
      ignoreCategories: opts.ignoreCategories,
      allowlist: opts.allowlist,
      fileLabel: rel,
    });

    for (const f of result.findings) {
      byCategory[f.category]++;
    }
    totalFindings += result.findings.length;
    if (result.findings.length > 0) filesWithFindings++;

    let written = false;
    if (opts.mode === "scrub") {
      if (opts.singleFileOut) {
        const outPath = resolve(opts.singleFileOut);
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, result.scrubbed);
        written = true;
        if (result.changed) filesModified++;
      } else if (result.changed) {
        writeFileSync(fullPath, result.scrubbed);
        written = true;
        filesModified++;
      }
    }

    files.push({
      file: rel,
      findingsCount: result.findings.length,
      changed: result.changed,
      written,
      findings: result.findings,
    });
  }

  return {
    schemaVersion: 1,
    mode: opts.mode,
    clean: totalFindings === 0,
    summary: {
      filesScanned: filePaths.length,
      filesWithFindings,
      filesModified,
      totalFindings,
      byCategory,
    },
    files,
  };
}

export function formatScrubJson(report: ScrubScanReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatScrubMarkdown(report: ScrubScanReport): string {
  const lines: string[] = [];
  lines.push("# PII and Secret Scrubber Report");
  lines.push("");
  lines.push(
    `- Mode: \`${report.mode}\` | Status: **${report.clean ? "CLEAN" : "FINDINGS DETECTED"}**`,
  );
  lines.push(
    `- Scanned: ${report.summary.filesScanned} files | Files with findings: ${report.summary.filesWithFindings} | Total findings: ${report.summary.totalFindings} | Modified: ${report.summary.filesModified}`,
  );
  lines.push("");
  lines.push("| Category | Findings |");
  lines.push("| --- | --- |");
  for (const cat of SCRUB_CATEGORIES) {
    lines.push(`| ${cat} | ${report.summary.byCategory[cat]} |`);
  }

  const flagged = report.files.filter((f) => f.findingsCount > 0);
  if (flagged.length > 0) {
    lines.push("");
    lines.push("## Findings");
    lines.push("");
    lines.push("| File | Line:Col | Category | Rule | Masked Preview | Replacement |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const file of flagged) {
      for (const f of file.findings) {
        lines.push(
          `| \`${file.file}\` | ${f.line}:${f.column} | ${f.category} | \`${f.ruleId}\` | \`${f.maskedPreview}\` | \`${f.replacement}\` |`,
        );
      }
    }
  }

  return lines.join("\n");
}

export function formatScrubText(report: ScrubScanReport): string {
  const status = report.clean ? "CLEAN" : "FINDINGS";
  const lines: string[] = [
    `small-you scrub [${status}] mode=${report.mode} files=${report.summary.filesScanned} flagged=${report.summary.filesWithFindings} findings=${report.summary.totalFindings} modified=${report.summary.filesModified}`,
  ];
  for (const file of report.files) {
    for (const f of file.findings) {
      lines.push(
        `  ${file.file}:${f.line}:${f.column} [${f.category}] (${f.ruleId}) ${f.maskedPreview} -> ${f.replacement}`,
      );
    }
  }
  return lines.join("\n");
}

export const SCRUB_USAGE = [
  "Usage:",
  "  bun test/scrubber.ts [file-or-dir ...] --check [--format text|md|json] [--report-out <path>] [--ignore <cat1,cat2>] [--allowlist <pattern>]",
  "  bun test/scrubber.ts [file-or-dir ...] --write [--dry-run] [--hash-ids] [--format text|md|json] [--report-out <path>]",
  "  bun test/scrubber.ts <single-file> --out <scrubbed-file> [--hash-ids] [--format text|md|json]",
  "  bun test/scrubber.ts --help",
].join("\n");

export type ParsedScrubCli =
  | { mode: "help" }
  | {
      mode: "run";
      targets: string[];
      check: boolean;
      write: boolean;
      dryRun: boolean;
      out?: string;
      reportOut?: string;
      hashIds: boolean;
      ignoreCategories: ScrubCategory[];
      allowlist: string[];
      format: ScrubOutputFormat;
    };

function normalizeFormat(raw: string): ScrubOutputFormat {
  const lower = raw.trim().toLowerCase();
  if (lower === "text" || lower === "table") return "text";
  if (lower === "md" || lower === "markdown") return "markdown";
  if (lower === "json") return "json";
  throw new Error(`unknown --format "${raw}" (expected: text, markdown, json)`);
}

export function parseScrubArgs(argv: string[]): ParsedScrubCli {
  let parsed: {
    values: {
      check?: boolean;
      write?: boolean;
      "dry-run"?: boolean;
      out?: string;
      "report-out"?: string;
      "hash-ids"?: boolean;
      ignore?: string[];
      allowlist?: string[];
      format?: string;
      help?: boolean;
    };
    positionals: string[];
  };

  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        check: { type: "boolean", default: false },
        write: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        out: { type: "string" },
        "report-out": { type: "string" },
        "hash-ids": { type: "boolean", default: false },
        ignore: { type: "string", multiple: true },
        allowlist: { type: "string", multiple: true },
        format: { type: "string", default: "text" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new Error(`${String(err)}\n\n${SCRUB_USAGE}`, { cause: err });
  }

  if (parsed.values.help) return { mode: "help" };

  const check = Boolean(parsed.values.check);
  const write = Boolean(parsed.values.write);
  const dryRun = Boolean(parsed.values["dry-run"]);
  const out = parsed.values.out?.trim() || undefined;
  const reportOut = parsed.values["report-out"]?.trim() || undefined;

  if (check && (write || out)) {
    throw new Error("--check cannot be combined with --write or --out");
  }
  if (write && out) {
    throw new Error("--write and --out are mutually exclusive");
  }
  if (out && parsed.positionals.length !== 1) {
    throw new Error("--out requires exactly one input file path");
  }

  const ignoreCategories: ScrubCategory[] = [];
  for (const raw of parsed.values.ignore ?? []) {
    for (const token of raw.split(",").map((t) => t.trim()).filter(Boolean)) {
      if (!isScrubCategory(token)) {
        throw new Error(`unknown --ignore category "${token}" (expected one of: ${SCRUB_CATEGORIES.join(", ")})`);
      }
      if (!ignoreCategories.includes(token)) ignoreCategories.push(token);
    }
  }

  const allowlist = (parsed.values.allowlist ?? []).map((s) => s.trim()).filter(Boolean);
  const format = normalizeFormat(parsed.values.format ?? "text");

  return {
    mode: "run",
    targets: parsed.positionals,
    check: check || (!write && !out && !dryRun),
    write,
    dryRun,
    out,
    reportOut,
    hashIds: Boolean(parsed.values["hash-ids"]),
    ignoreCategories,
    allowlist,
    format,
  };
}

export function runScrubCli(argv: string[]): number {
  let cli: ParsedScrubCli;
  try {
    cli = parseScrubArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return SCRUB_EXIT.USAGE_ERROR;
  }

  if (cli.mode === "help") {
    console.log(SCRUB_USAGE);
    return SCRUB_EXIT.CLEAN;
  }

  let files: string[];
  try {
    files = discoverScrubFiles(cli.targets);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return SCRUB_EXIT.USAGE_ERROR;
  }

  if (cli.out && files.length !== 1) {
    console.error("--out requires a single input file");
    return SCRUB_EXIT.USAGE_ERROR;
  }

  const effectiveMode: "check" | "scrub" | "dry-run" = cli.dryRun
    ? "dry-run"
    : cli.write || cli.out
      ? "scrub"
      : "check";

  const report = scanAndScrubFiles(files, {
    mode: effectiveMode,
    hashIds: cli.hashIds,
    ignoreCategories: cli.ignoreCategories,
    allowlist: cli.allowlist,
    singleFileOut: cli.out,
  });

  const rendered =
    cli.format === "json"
      ? formatScrubJson(report)
      : cli.format === "markdown"
        ? formatScrubMarkdown(report)
        : formatScrubText(report);

  if (cli.reportOut) {
    const outPath = resolve(cli.reportOut);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, rendered + "\n");
  } else {
    console.log(rendered);
  }

  if (cli.check && !report.clean) {
    return SCRUB_EXIT.FINDINGS;
  }
  return SCRUB_EXIT.CLEAN;
}

if (import.meta.main) {
  process.exit(runScrubCli(Bun.argv.slice(2)));
}
