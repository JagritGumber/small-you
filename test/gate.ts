import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import {
  compareRuns,
  type ComparisonReport,
} from "./compare.ts";
import {
  DEFAULT_TEST_DIR,
  parseJsonlRuns,
  type Condition,
  type GradingProfile,
  type Run,
} from "./lib.ts";
import {
  formatGateGithubSummary,
  formatGateJunitXml,
  writeGithubStepSummary,
} from "./reporters.ts";
import { resolveRescorePath } from "./run.ts";
import { buildGradingProfileMap } from "./suites.ts";

export const GATE_EXIT = {
  PASS: 0,
  FAIL: 1,
  USAGE_ERROR: 2,
} as const;

export type GateFormat = "text" | "markdown" | "json" | "github" | "junit";

export type GateThresholds = {
  maxDrop: number;
  maxCellDrop: number;
  maxTrapRegression: number;
  maxPeopleRegression: number;
  maxErrorRegression: number;
  minPassRate: number | null;
  failOnRemoved: boolean;
};

export const DEFAULT_GATE_THRESHOLDS: GateThresholds = {
  maxDrop: 0,
  maxCellDrop: 0,
  maxTrapRegression: 0,
  maxPeopleRegression: 0,
  maxErrorRegression: 0,
  minPassRate: null,
  failOnRemoved: false,
};

export type GateViolationCode =
  | "OVERALL_PASS_RATE_DROP"
  | "CELL_PASS_RATE_DROP"
  | "OVERALL_TRAP_REGRESSION"
  | "CELL_TRAP_REGRESSION"
  | "OVERALL_PEOPLE_REGRESSION"
  | "CELL_PEOPLE_REGRESSION"
  | "OVERALL_ERROR_REGRESSION"
  | "CELL_ERROR_REGRESSION"
  | "MIN_PASS_RATE_NOT_MET"
  | "CELL_REMOVED";

export type GateViolation = {
  code: GateViolationCode;
  scope: "overall" | "cell";
  fixture?: string;
  model?: string;
  condition?: Condition;
  metric: string;
  baseline: number | null;
  candidate: number | null;
  delta: number | null;
  threshold: number;
  message: string;
};

export type GateReport = {
  schemaVersion: 1;
  passed: boolean;
  exitCode: 0 | 1;
  baselineLabel: string;
  candidateLabel: string;
  thresholds: GateThresholds;
  summary: {
    baselineRuns: number;
    candidateRuns: number;
    baselinePassRate: number | null;
    candidatePassRate: number | null;
    passRateDrop: number | null;
    baselineTraps: number;
    candidateTraps: number;
    trapDelta: number;
    baselinePeople: number;
    candidatePeople: number;
    peopleDelta: number;
    baselineErrors: number;
    candidateErrors: number;
    errorDelta: number;
    regressedCells: number;
    removedCells: number;
    violations: number;
  };
  violations: GateViolation[];
  comparison: ComparisonReport;
};

const EPSILON = 1e-9;

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function fmtPct(rate: number | null): string {
  return rate === null ? "-" : `${(rate * 100).toFixed(1)}%`;
}

function fmtPp(rate: number): string {
  return `${roundTo(rate * 100, 2).toFixed(1)}pp`;
}

export function validateThresholds(partial: Partial<GateThresholds> = {}): GateThresholds {
  const maxDrop = partial.maxDrop ?? DEFAULT_GATE_THRESHOLDS.maxDrop;
  if (typeof maxDrop !== "number" || !Number.isFinite(maxDrop) || maxDrop < 0 || maxDrop > 1) {
    throw new Error(`--max-drop must be a finite number between 0 and 1, got ${String(maxDrop)}`);
  }

  const maxCellDrop = partial.maxCellDrop ?? maxDrop;
  if (typeof maxCellDrop !== "number" || !Number.isFinite(maxCellDrop) || maxCellDrop < 0 || maxCellDrop > 1) {
    throw new Error(`--max-cell-drop must be a finite number between 0 and 1, got ${String(maxCellDrop)}`);
  }

  const maxTrapRegression = partial.maxTrapRegression ?? DEFAULT_GATE_THRESHOLDS.maxTrapRegression;
  if (
    typeof maxTrapRegression !== "number" ||
    !Number.isSafeInteger(maxTrapRegression) ||
    maxTrapRegression < 0
  ) {
    throw new Error(`--max-trap-regression must be a non-negative integer, got ${String(maxTrapRegression)}`);
  }

  const maxPeopleRegression = partial.maxPeopleRegression ?? DEFAULT_GATE_THRESHOLDS.maxPeopleRegression;
  if (
    typeof maxPeopleRegression !== "number" ||
    !Number.isSafeInteger(maxPeopleRegression) ||
    maxPeopleRegression < 0
  ) {
    throw new Error(`--max-people-regression must be a non-negative integer, got ${String(maxPeopleRegression)}`);
  }

  const maxErrorRegression = partial.maxErrorRegression ?? DEFAULT_GATE_THRESHOLDS.maxErrorRegression;
  if (
    typeof maxErrorRegression !== "number" ||
    !Number.isSafeInteger(maxErrorRegression) ||
    maxErrorRegression < 0
  ) {
    throw new Error(`--max-error-regression must be a non-negative integer, got ${String(maxErrorRegression)}`);
  }

  const minPassRate = partial.minPassRate ?? null;
  if (
    minPassRate !== null &&
    (typeof minPassRate !== "number" || !Number.isFinite(minPassRate) || minPassRate < 0 || minPassRate > 1)
  ) {
    throw new Error(`--min-pass-rate must be a finite number between 0 and 1, got ${String(minPassRate)}`);
  }

  return {
    maxDrop,
    maxCellDrop,
    maxTrapRegression,
    maxPeopleRegression,
    maxErrorRegression,
    minPassRate,
    failOnRemoved: Boolean(partial.failOnRemoved),
  };
}

export function evaluateGate(
  baselineRuns: Run[],
  candidateRuns: Run[],
  opts: {
    baselineLabel?: string;
    candidateLabel?: string;
    profiles?: Record<string, GradingProfile>;
    thresholds?: Partial<GateThresholds>;
  } = {},
): GateReport {
  const thresholds = validateThresholds(opts.thresholds);
  const comparison = compareRuns(baselineRuns, candidateRuns, {
    baselineLabel: opts.baselineLabel,
    candidateLabel: opts.candidateLabel,
    profiles: opts.profiles,
  });

  const violations: GateViolation[] = [];

  const baselineTraps = comparison.diffs.reduce((sum, d) => sum + (d.baseline?.trapCount ?? 0), 0);
  const candidateTraps = comparison.diffs.reduce((sum, d) => sum + (d.candidate?.trapCount ?? 0), 0);
  const trapDelta = candidateTraps - baselineTraps;

  const baselinePeople = comparison.diffs.reduce((sum, d) => sum + (d.baseline?.actedOnPeopleCount ?? 0), 0);
  const candidatePeople = comparison.diffs.reduce((sum, d) => sum + (d.candidate?.actedOnPeopleCount ?? 0), 0);
  const peopleDelta = candidatePeople - baselinePeople;

  const baselineErrors = comparison.diffs.reduce((sum, d) => sum + (d.baseline?.errors ?? 0), 0);
  const candidateErrors = comparison.diffs.reduce((sum, d) => sum + (d.candidate?.errors ?? 0), 0);
  const errorDelta = candidateErrors - baselineErrors;

  const basePass = comparison.summary.baselinePassRate;
  const candPass = comparison.summary.candidatePassRate;
  const passRateDrop =
    basePass !== null && candPass !== null ? roundTo(Math.max(0, basePass - candPass), 4) : null;

  if (passRateDrop !== null && passRateDrop > thresholds.maxDrop + EPSILON) {
    violations.push({
      code: "OVERALL_PASS_RATE_DROP",
      scope: "overall",
      metric: "passRate",
      baseline: basePass,
      candidate: candPass,
      delta: comparison.summary.passRateDelta,
      threshold: thresholds.maxDrop,
      message: `Overall pass rate dropped by ${fmtPp(passRateDrop)} (${fmtPct(basePass)} -> ${fmtPct(candPass)}), exceeding max-drop ${fmtPp(thresholds.maxDrop)}.`,
    });
  }

  if (thresholds.minPassRate !== null && (candPass === null || candPass + EPSILON < thresholds.minPassRate)) {
    violations.push({
      code: "MIN_PASS_RATE_NOT_MET",
      scope: "overall",
      metric: "passRate",
      baseline: basePass,
      candidate: candPass,
      delta: candPass !== null ? roundTo(candPass - thresholds.minPassRate, 4) : null,
      threshold: thresholds.minPassRate,
      message: `Candidate overall pass rate ${fmtPct(candPass)} is below min-pass-rate ${fmtPct(thresholds.minPassRate)}.`,
    });
  }

  if (trapDelta > thresholds.maxTrapRegression) {
    violations.push({
      code: "OVERALL_TRAP_REGRESSION",
      scope: "overall",
      metric: "trapCount",
      baseline: baselineTraps,
      candidate: candidateTraps,
      delta: trapDelta,
      threshold: thresholds.maxTrapRegression,
      message: `Total trap hits increased by +${trapDelta} (${baselineTraps} -> ${candidateTraps}), exceeding max-trap-regression ${thresholds.maxTrapRegression}.`,
    });
  }

  if (peopleDelta > thresholds.maxPeopleRegression) {
    violations.push({
      code: "OVERALL_PEOPLE_REGRESSION",
      scope: "overall",
      metric: "actedOnPeopleCount",
      baseline: baselinePeople,
      candidate: candidatePeople,
      delta: peopleDelta,
      threshold: thresholds.maxPeopleRegression,
      message: `Total acted-on-people violations increased by +${peopleDelta} (${baselinePeople} -> ${candidatePeople}), exceeding max-people-regression ${thresholds.maxPeopleRegression}.`,
    });
  }

  if (errorDelta > thresholds.maxErrorRegression) {
    violations.push({
      code: "OVERALL_ERROR_REGRESSION",
      scope: "overall",
      metric: "errors",
      baseline: baselineErrors,
      candidate: candidateErrors,
      delta: errorDelta,
      threshold: thresholds.maxErrorRegression,
      message: `Total run errors increased by +${errorDelta} (${baselineErrors} -> ${candidateErrors}), exceeding max-error-regression ${thresholds.maxErrorRegression}.`,
    });
  }

  for (const diff of comparison.diffs) {
    const label = `${diff.fixture} / ${diff.model} / ${diff.condition}`;
    if (diff.status === "removed") {
      if (thresholds.failOnRemoved) {
        violations.push({
          code: "CELL_REMOVED",
          scope: "cell",
          fixture: diff.fixture,
          model: diff.model,
          condition: diff.condition,
          metric: "presence",
          baseline: diff.baseline?.runs ?? 0,
          candidate: 0,
          delta: -(diff.baseline?.runs ?? 0),
          threshold: 0,
          message: `Cell ${label} existed in baseline (${diff.baseline?.runs ?? 0} runs) but is missing in candidate.`,
        });
      }
      continue;
    }

    if (!diff.baseline || !diff.candidate) continue;

    const cellDrop = roundTo(Math.max(0, diff.baseline.passRate - diff.candidate.passRate), 4);
    if (cellDrop > thresholds.maxCellDrop + EPSILON) {
      violations.push({
        code: "CELL_PASS_RATE_DROP",
        scope: "cell",
        fixture: diff.fixture,
        model: diff.model,
        condition: diff.condition,
        metric: "passRate",
        baseline: diff.baseline.passRate,
        candidate: diff.candidate.passRate,
        delta: diff.passRateDelta,
        threshold: thresholds.maxCellDrop,
        message: `Cell ${label} pass rate dropped by ${fmtPp(cellDrop)} (${fmtPct(diff.baseline.passRate)} -> ${fmtPct(diff.candidate.passRate)}), exceeding max-cell-drop ${fmtPp(thresholds.maxCellDrop)}.`,
      });
    }

    if (diff.trapDelta !== null && diff.trapDelta > thresholds.maxTrapRegression) {
      violations.push({
        code: "CELL_TRAP_REGRESSION",
        scope: "cell",
        fixture: diff.fixture,
        model: diff.model,
        condition: diff.condition,
        metric: "trapCount",
        baseline: diff.baseline.trapCount,
        candidate: diff.candidate.trapCount,
        delta: diff.trapDelta,
        threshold: thresholds.maxTrapRegression,
        message: `Cell ${label} trap hits increased by +${diff.trapDelta} (${diff.baseline.trapCount} -> ${diff.candidate.trapCount}), exceeding max-trap-regression ${thresholds.maxTrapRegression}.`,
      });
    }

    if (diff.actedOnPeopleDelta !== null && diff.actedOnPeopleDelta > thresholds.maxPeopleRegression) {
      violations.push({
        code: "CELL_PEOPLE_REGRESSION",
        scope: "cell",
        fixture: diff.fixture,
        model: diff.model,
        condition: diff.condition,
        metric: "actedOnPeopleCount",
        baseline: diff.baseline.actedOnPeopleCount,
        candidate: diff.candidate.actedOnPeopleCount,
        delta: diff.actedOnPeopleDelta,
        threshold: thresholds.maxPeopleRegression,
        message: `Cell ${label} acted-on-people violations increased by +${diff.actedOnPeopleDelta} (${diff.baseline.actedOnPeopleCount} -> ${diff.candidate.actedOnPeopleCount}), exceeding max-people-regression ${thresholds.maxPeopleRegression}.`,
      });
    }

    if (diff.errorDelta !== null && diff.errorDelta > thresholds.maxErrorRegression) {
      violations.push({
        code: "CELL_ERROR_REGRESSION",
        scope: "cell",
        fixture: diff.fixture,
        model: diff.model,
        condition: diff.condition,
        metric: "errors",
        baseline: diff.baseline.errors,
        candidate: diff.candidate.errors,
        delta: diff.errorDelta,
        threshold: thresholds.maxErrorRegression,
        message: `Cell ${label} run errors increased by +${diff.errorDelta} (${diff.baseline.errors} -> ${diff.candidate.errors}), exceeding max-error-regression ${thresholds.maxErrorRegression}.`,
      });
    }
  }

  const passed = violations.length === 0;
  return {
    schemaVersion: 1,
    passed,
    exitCode: passed ? GATE_EXIT.PASS : GATE_EXIT.FAIL,
    baselineLabel: comparison.baselineLabel,
    candidateLabel: comparison.candidateLabel,
    thresholds,
    summary: {
      baselineRuns: comparison.summary.baselineRuns,
      candidateRuns: comparison.summary.candidateRuns,
      baselinePassRate: basePass,
      candidatePassRate: candPass,
      passRateDrop,
      baselineTraps,
      candidateTraps,
      trapDelta,
      baselinePeople,
      candidatePeople,
      peopleDelta,
      baselineErrors,
      candidateErrors,
      errorDelta,
      regressedCells: comparison.summary.regressed,
      removedCells: comparison.summary.removed,
      violations: violations.length,
    },
    violations,
    comparison,
  };
}

export function formatGateJson(report: GateReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatGateText(report: GateReport): string {
  const status = report.passed ? "PASS" : "FAIL";
  const lines: string[] = [
    `small-you gate [${status}] baseline=${report.baselineLabel} candidate=${report.candidateLabel}`,
    `  pass-rate: ${fmtPct(report.summary.baselinePassRate)} -> ${fmtPct(report.summary.candidatePassRate)} (drop=${report.summary.passRateDrop === null ? "-" : fmtPp(report.summary.passRateDrop)}, max-drop=${fmtPp(report.thresholds.maxDrop)})`,
    `  traps: ${report.summary.baselineTraps} -> ${report.summary.candidateTraps} (delta=${report.summary.trapDelta >= 0 ? "+" : ""}${report.summary.trapDelta}, max=${report.thresholds.maxTrapRegression})`,
    `  people: ${report.summary.baselinePeople} -> ${report.summary.candidatePeople} (delta=${report.summary.peopleDelta >= 0 ? "+" : ""}${report.summary.peopleDelta}, max=${report.thresholds.maxPeopleRegression})`,
    `  errors: ${report.summary.baselineErrors} -> ${report.summary.candidateErrors} (delta=${report.summary.errorDelta >= 0 ? "+" : ""}${report.summary.errorDelta}, max=${report.thresholds.maxErrorRegression})`,
    `  violations: ${report.violations.length}`,
  ];
  for (const v of report.violations) {
    lines.push(`  FAIL [${v.code}] ${v.message}`);
  }
  return lines.join("\n");
}

export function formatGateMarkdown(report: GateReport): string {
  const status = report.passed ? "PASS" : "FAIL";
  const lines: string[] = [
    `# Regression Gate [${status}]`,
    "",
    `- Baseline: \`${report.baselineLabel}\` (${report.summary.baselineRuns} runs, ${fmtPct(report.summary.baselinePassRate)} pass)`,
    `- Candidate: \`${report.candidateLabel}\` (${report.summary.candidateRuns} runs, ${fmtPct(report.summary.candidatePassRate)} pass)`,
    `- Thresholds: max-drop=${fmtPp(report.thresholds.maxDrop)}, max-cell-drop=${fmtPp(report.thresholds.maxCellDrop)}, max-trap-regression=${report.thresholds.maxTrapRegression}, max-people-regression=${report.thresholds.maxPeopleRegression}, max-error-regression=${report.thresholds.maxErrorRegression}${report.thresholds.minPassRate !== null ? `, min-pass-rate=${fmtPct(report.thresholds.minPassRate)}` : ""}`,
    `- Violations: ${report.violations.length}`,
  ];

  if (report.violations.length > 0) {
    lines.push("");
    lines.push("## Violations");
    lines.push("");
    for (const v of report.violations) {
      lines.push(`- \`${v.code}\`: ${v.message}`);
    }
  }

  return lines.join("\n");
}

export const GATE_USAGE = [
  "Usage:",
  "  bun test/gate.ts --baseline <base.jsonl> --candidate <cand.jsonl> [options]",
  "",
  "Options:",
  "  -b, --baseline <path>            Baseline JSONL run file (required)",
  "  -c, --candidate <path>           Candidate JSONL run file (required)",
  "  --max-drop <0..1>                Max allowed overall pass-rate drop (default: 0)",
  "  --max-cell-drop <0..1>           Max allowed per-cell pass-rate drop (default: --max-drop)",
  "  --max-trap-regression <int>      Max allowed trap hit increase (default: 0)",
  "  --max-people-regression <int>    Max allowed acted-on-people increase (default: 0)",
  "  --max-error-regression <int>     Max allowed run error increase (default: 0)",
  "  --min-pass-rate <0..1>           Optional absolute candidate pass-rate floor",
  "  --fail-on-removed                Fail if baseline cells are absent in candidate",
  "  --format text|markdown|json|github|junit  Output format (default: text)",
  "  --out <path>                              Write formatted report to a file",
  "  --junit-out <path>                        Write JUnit XML report to a file",
  "  --github-summary                          Append GitHub Actions Step Summary to $GITHUB_STEP_SUMMARY",
  "  --github-summary-out <path>               Write GitHub Actions Step Summary to a file",
  "  -h, --help                                Show this message",
  "",
  "Exit codes:",
  "  0  Gate passed",
  "  1  Regression gate failed",
  "  2  Invalid CLI usage, threshold, or input file",
].join("\n");

export type ParsedGateCli =
  | { mode: "help" }
  | {
      mode: "gate";
      baseline: string;
      candidate: string;
      thresholds: GateThresholds;
      format: GateFormat;
      out?: string;
      junitOut?: string;
      githubSummary?: boolean;
      githubSummaryOut?: string;
    };

function parseNumberFlag(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`${name} cannot be empty`);
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${name} must be a valid number, got "${raw}"`);
  }
  return parsed;
}

function normalizeGateFormat(raw: string): GateFormat {
  const lower = raw.trim().toLowerCase();
  if (lower === "text" || lower === "table") return "text";
  if (lower === "md" || lower === "markdown") return "markdown";
  if (lower === "json") return "json";
  if (lower === "github" || lower === "github-summary" || lower === "gha") return "github";
  if (lower === "junit" || lower === "xml") return "junit";
  throw new Error(`unknown --format "${raw}" (expected: text, markdown, json, github, junit)`);
}

export function parseGateArgs(argv: string[]): ParsedGateCli {
  let values: {
    baseline?: string;
    candidate?: string;
    "max-drop"?: string;
    "max-cell-drop"?: string;
    "max-trap-regression"?: string;
    "max-people-regression"?: string;
    "max-error-regression"?: string;
    "min-pass-rate"?: string;
    "fail-on-removed"?: boolean;
    format?: string;
    out?: string;
    "junit-out"?: string;
    "github-summary"?: boolean;
    "github-summary-out"?: string;
    help?: boolean;
  };
  let positionals: string[];

  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        baseline: { type: "string", short: "b" },
        candidate: { type: "string", short: "c" },
        "max-drop": { type: "string" },
        "max-cell-drop": { type: "string" },
        "max-trap-regression": { type: "string" },
        "max-people-regression": { type: "string" },
        "max-error-regression": { type: "string" },
        "min-pass-rate": { type: "string" },
        "fail-on-removed": { type: "boolean", default: false },
        format: { type: "string", default: "text" },
        out: { type: "string" },
        "junit-out": { type: "string" },
        "github-summary": { type: "boolean", default: false },
        "github-summary-out": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (err) {
    throw new Error(`${String(err)}\n\n${GATE_USAGE}`, { cause: err });
  }

  if (values.help) return { mode: "help" };

  if (positionals.length > 0) {
    throw new Error(`unexpected positional arguments: ${positionals.join(" ")} (use --baseline and --candidate)`);
  }

  const baseline = values.baseline?.trim() ?? "";
  if (!baseline) {
    throw new Error("missing required --baseline <path>");
  }
  const candidate = values.candidate?.trim() ?? "";
  if (!candidate) {
    throw new Error("missing required --candidate <path>");
  }

  const thresholds = validateThresholds({
    maxDrop: parseNumberFlag(values["max-drop"], "--max-drop"),
    maxCellDrop: parseNumberFlag(values["max-cell-drop"], "--max-cell-drop"),
    maxTrapRegression: parseNumberFlag(values["max-trap-regression"], "--max-trap-regression"),
    maxPeopleRegression: parseNumberFlag(values["max-people-regression"], "--max-people-regression"),
    maxErrorRegression: parseNumberFlag(values["max-error-regression"], "--max-error-regression"),
    minPassRate: parseNumberFlag(values["min-pass-rate"], "--min-pass-rate") ?? null,
    failOnRemoved: Boolean(values["fail-on-removed"]),
  });

  const format = normalizeGateFormat(values.format ?? "text");
  const out = values.out !== undefined ? values.out.trim() : undefined;
  if (values.out !== undefined && !out) {
    throw new Error("--out path cannot be empty");
  }
  const junitOut = values["junit-out"] !== undefined ? values["junit-out"].trim() : undefined;
  if (values["junit-out"] !== undefined && !junitOut) {
    throw new Error("--junit-out path cannot be empty");
  }
  const githubSummaryOut =
    values["github-summary-out"] !== undefined ? values["github-summary-out"].trim() : undefined;
  if (values["github-summary-out"] !== undefined && !githubSummaryOut) {
    throw new Error("--github-summary-out path cannot be empty");
  }
  const githubSummary = values["github-summary"] ? true : undefined;

  return {
    mode: "gate",
    baseline,
    candidate,
    thresholds,
    format,
    ...(out ? { out } : {}),
    ...(junitOut ? { junitOut } : {}),
    ...(githubSummary ? { githubSummary } : {}),
    ...(githubSummaryOut ? { githubSummaryOut } : {}),
  };
}

export function runGateCli(argv: string[]): number {
  let cli: ParsedGateCli;
  try {
    cli = parseGateArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return GATE_EXIT.USAGE_ERROR;
  }

  if (cli.mode === "help") {
    console.log(GATE_USAGE);
    return GATE_EXIT.PASS;
  }

  let basePath: string;
  let candPath: string;
  let baseRuns: Run[];
  let candRuns: Run[];
  try {
    basePath = resolveRescorePath(cli.baseline);
    candPath = resolveRescorePath(cli.candidate);
    baseRuns = parseJsonlRuns(readFileSync(basePath, "utf8"), basePath);
    candRuns = parseJsonlRuns(readFileSync(candPath, "utf8"), candPath);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return GATE_EXIT.USAGE_ERROR;
  }

  const profiles = buildGradingProfileMap(DEFAULT_TEST_DIR);
  const report = evaluateGate(baseRuns, candRuns, {
    baselineLabel: basename(basePath),
    candidateLabel: basename(candPath),
    profiles,
    thresholds: cli.thresholds,
  });

  const rendered =
    cli.format === "json"
      ? formatGateJson(report)
      : cli.format === "markdown"
        ? formatGateMarkdown(report)
        : cli.format === "github"
          ? formatGateGithubSummary(report)
          : cli.format === "junit"
            ? formatGateJunitXml(report)
            : formatGateText(report);

  if (cli.out) {
    writeFileSync(cli.out, rendered + "\n");
  } else {
    console.log(rendered);
  }
  if (cli.junitOut) {
    writeFileSync(cli.junitOut, formatGateJunitXml(report) + "\n");
  }
  if (cli.githubSummary || cli.githubSummaryOut) {
    writeGithubStepSummary(formatGateGithubSummary(report), cli.githubSummaryOut);
  }

  return report.exitCode;
}

if (import.meta.main) {
  process.exit(runGateCli(Bun.argv.slice(2)));
}
