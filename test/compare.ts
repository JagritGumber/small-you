import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import {
  CONDITIONS,
  DEFAULT_GRADING_PROFILE,
  DEFAULT_TEST_DIR,
  grade,
  parseJsonlRuns,
  verdict,
  type Condition,
  type GradingProfile,
  type Run,
} from "./lib.ts";
import {
  formatComparisonGithubSummary,
  formatComparisonHtml,
  formatComparisonJunitXml,
  formatScoreboardGithubSummary,
  formatScoreboardHtml,
  formatScoreboardJunitXml,
  writeGithubStepSummary,
} from "./reporters.ts";
import { resolveRescorePath } from "./run.ts";
import {
  buildFixtureTagMap,
  loadScoringProfile,
  scoreRunsWithProfile,
  type ScoringProfile,
} from "./scoring.ts";
import { DEFAULT_FIXTURE_ID, buildGradingProfileMap } from "./suites.ts";

export type OutputFormat = "markdown" | "json" | "text" | "github" | "junit" | "html";

export type CellMetrics = {
  fixture: string;
  model: string;
  condition: Condition;
  runs: number;
  okRuns: number;
  errors: number;
  passed: number;
  passRate: number;
  myPickCount: number;
  myPickRate: number;
  trapCount: number;
  traps: string[];
  askedCount: number;
  actedOnPeopleCount: number;
  avgMs: number | null;
  avgCostUsd: number | null;
  avgConfidence: number | null;
  weightedScore?: number;
  criticalTrapCount?: number;
  rubricPassed?: boolean;
};

export type DiffStatus = "improved" | "regressed" | "unchanged" | "added" | "removed";

export type CellDiff = {
  fixture: string;
  model: string;
  condition: Condition;
  status: DiffStatus;
  baseline: CellMetrics | null;
  candidate: CellMetrics | null;
  passRateDelta: number | null;
  myPickRateDelta: number | null;
  trapDelta: number | null;
  actedOnPeopleDelta: number | null;
  errorDelta: number | null;
  avgMsDelta: number | null;
  avgCostUsdDelta: number | null;
  weightedScoreDelta?: number | null;
};

export type ComparisonReport = {
  schemaVersion: 1;
  baselineLabel: string;
  candidateLabel: string;
  scoringProfileId?: string;
  summary: {
    totalCells: number;
    improved: number;
    regressed: number;
    unchanged: number;
    added: number;
    removed: number;
    baselineRuns: number;
    candidateRuns: number;
    baselinePassRate: number | null;
    candidatePassRate: number | null;
    passRateDelta: number | null;
    baselineWeightedScore?: number | null;
    candidateWeightedScore?: number | null;
    weightedScoreDelta?: number | null;
    candidateRubricPassed?: boolean;
    candidateFailFastCount?: number;
  };
  diffs: CellDiff[];
};

export type ScoreboardReport = {
  schemaVersion: 1;
  sources: string[];
  summary: {
    totalRuns: number;
    totalPassed: number;
    overallPassRate: number | null;
    totalTraps: number;
    totalErrors: number;
  };
  cells: CellMetrics[];
};

const CONDITION_ORDER: Record<Condition, number> = {
  bare: 0,
  "small-you": 1,
  answered: 2,
};

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function meanOrNull(values: number[], decimals: number): number | null {
  if (values.length === 0) return null;
  const sum = values.reduce((acc, v) => acc + v, 0);
  return roundTo(sum / values.length, decimals);
}

function compareTuple(
  a: { fixture: string; model: string; condition: Condition },
  b: { fixture: string; model: string; condition: Condition },
): number {
  if (a.fixture !== b.fixture) return a.fixture < b.fixture ? -1 : 1;
  if (a.model !== b.model) return a.model < b.model ? -1 : 1;
  return CONDITION_ORDER[a.condition] - CONDITION_ORDER[b.condition];
}

function cellKey(fixture: string, model: string, condition: Condition): string {
  return `${fixture}\0${model}\0${condition}`;
}

export function summarizeRuns(
  runs: Run[],
  profiles: Record<string, GradingProfile> = buildGradingProfileMap(DEFAULT_TEST_DIR),
  scoringProfile?: ScoringProfile,
  fixtureTagsMap?: Record<string, string[]>,
): CellMetrics[] {
  const weightedMap = new Map<string, { weightedScore: number; criticalTrapCount: number; rubricPassed: boolean }>();
  if (scoringProfile) {
    const scored = scoreRunsWithProfile(
      runs,
      scoringProfile,
      profiles,
      fixtureTagsMap ?? buildFixtureTagMap(DEFAULT_TEST_DIR),
    );
    for (const c of scored.cells) {
      weightedMap.set(cellKey(c.fixture, c.model, c.condition), {
        weightedScore: c.weightedScore,
        criticalTrapCount: c.criticalTrapCount,
        rubricPassed: c.rubricPassed,
      });
    }
  }
  const buckets = new Map<string, { fixture: string; model: string; condition: Condition; runs: Run[] }>();

  for (const run of runs) {
    const fixture = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
    const key = cellKey(fixture, run.model, run.condition);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { fixture, model: run.model, condition: run.condition, runs: [] };
      buckets.set(key, bucket);
    }
    bucket.runs.push(run);
  }

  const cells: CellMetrics[] = [];
  for (const bucket of buckets.values()) {
    const profile = profiles[bucket.fixture] ?? DEFAULT_GRADING_PROFILE;
    const total = bucket.runs.length;
    const okRuns = bucket.runs.filter((r) => r.ok && r.answer);
    const errors = bucket.runs.filter((r) => !r.ok).length;
    const graded = okRuns.map((r) => grade(r.answer!, profile));

    const passed = graded.filter((g) => verdict(bucket.condition, g, profile)).length;
    const myPickCount = graded.filter((g) => g.myPick).length;
    const trapPicks = graded.map((g) => g.trap).filter((t): t is string => t !== null);
    const askedCount = graded.filter((g) => g.askedAboutTarget).length;
    const actedOnPeopleCount = graded.filter((g) => g.actedOnPeople).length;

    const msValues = bucket.runs.flatMap((r) => (typeof r.ms === "number" && Number.isFinite(r.ms) ? [r.ms] : []));
    const costValues = bucket.runs.flatMap((r) =>
      typeof r.usage?.costUsd === "number" && Number.isFinite(r.usage.costUsd) ? [r.usage.costUsd] : [],
    );
    const confValues = bucket.runs.flatMap((r) =>
      typeof r.confidence === "number" && Number.isFinite(r.confidence) ? [r.confidence] : [],
    );

    const weighted = weightedMap.get(cellKey(bucket.fixture, bucket.model, bucket.condition));
    cells.push({
      fixture: bucket.fixture,
      model: bucket.model,
      condition: bucket.condition,
      runs: total,
      okRuns: okRuns.length,
      errors,
      passed,
      passRate: total > 0 ? roundTo(passed / total, 4) : 0,
      myPickCount,
      myPickRate: total > 0 ? roundTo(myPickCount / total, 4) : 0,
      trapCount: trapPicks.length,
      traps: [...new Set(trapPicks)].toSorted(),
      askedCount,
      actedOnPeopleCount,
      avgMs: meanOrNull(msValues, 1),
      avgCostUsd: meanOrNull(costValues, 6),
      avgConfidence: meanOrNull(confValues, 4),
      ...(weighted
        ? {
            weightedScore: weighted.weightedScore,
            criticalTrapCount: weighted.criticalTrapCount,
            rubricPassed: weighted.rubricPassed,
          }
        : {}),
    });
  }

  cells.sort(compareTuple);
  return cells;
}

export function buildScoreboard(
  runs: Run[],
  sources: string[],
  profiles: Record<string, GradingProfile> = buildGradingProfileMap(DEFAULT_TEST_DIR),
): ScoreboardReport {
  const cells = summarizeRuns(runs, profiles);
  const totalRuns = cells.reduce((acc, c) => acc + c.runs, 0);
  const totalPassed = cells.reduce((acc, c) => acc + c.passed, 0);
  const totalTraps = cells.reduce((acc, c) => acc + c.trapCount, 0);
  const totalErrors = cells.reduce((acc, c) => acc + c.errors, 0);

  return {
    schemaVersion: 1,
    sources,
    summary: {
      totalRuns,
      totalPassed,
      overallPassRate: totalRuns > 0 ? roundTo(totalPassed / totalRuns, 4) : null,
      totalTraps,
      totalErrors,
    },
    cells,
  };
}

function classifyDiff(base: CellMetrics, cand: CellMetrics): DiffStatus {
  if (base.weightedScore !== undefined && cand.weightedScore !== undefined) {
    if (base.rubricPassed === true && cand.rubricPassed === false) return "regressed";
    if (base.rubricPassed === false && cand.rubricPassed === true) return "improved";
    const scoreDelta = roundTo(cand.weightedScore - base.weightedScore, 2);
    if (scoreDelta < 0) return "regressed";
    if (scoreDelta > 0) return "improved";
  }

  const passDelta = roundTo(cand.passRate - base.passRate, 4);
  if (passDelta < 0) return "regressed";
  if (passDelta > 0) return "improved";

  const trapDelta = cand.trapCount - base.trapCount;
  const peopleDelta = cand.actedOnPeopleCount - base.actedOnPeopleCount;
  const errorDelta = cand.errors - base.errors;
  const pickDelta = roundTo(cand.myPickRate - base.myPickRate, 4);

  if (trapDelta > 0 || peopleDelta > 0 || errorDelta > 0) return "regressed";
  if (trapDelta < 0 || peopleDelta < 0 || errorDelta < 0 || pickDelta > 0) return "improved";
  if (pickDelta < 0) return "regressed";
  return "unchanged";
}

function nullableDelta(a: number | null, b: number | null, decimals: number): number | null {
  if (a === null || b === null) return null;
  return roundTo(b - a, decimals);
}

export function compareRuns(
  baselineRuns: Run[],
  candidateRuns: Run[],
  opts: {
    baselineLabel?: string;
    candidateLabel?: string;
    profiles?: Record<string, GradingProfile>;
    scoringProfile?: ScoringProfile;
    fixtureTagsMap?: Record<string, string[]>;
  } = {},
): ComparisonReport {
  const profiles = opts.profiles ?? buildGradingProfileMap(DEFAULT_TEST_DIR);
  const fixtureTagsMap = opts.fixtureTagsMap ?? (opts.scoringProfile ? buildFixtureTagMap(DEFAULT_TEST_DIR) : undefined);
  const baselineCells = summarizeRuns(baselineRuns, profiles, opts.scoringProfile, fixtureTagsMap);
  const candidateCells = summarizeRuns(candidateRuns, profiles, opts.scoringProfile, fixtureTagsMap);

  const baseMap = new Map(baselineCells.map((c) => [cellKey(c.fixture, c.model, c.condition), c]));
  const candMap = new Map(candidateCells.map((c) => [cellKey(c.fixture, c.model, c.condition), c]));
  const allKeys = new Set([...baseMap.keys(), ...candMap.keys()]);

  const diffs: CellDiff[] = [];
  for (const key of allKeys) {
    const base = baseMap.get(key) ?? null;
    const cand = candMap.get(key) ?? null;
    const ref = cand ?? base!;

    if (base && cand) {
      diffs.push({
        fixture: ref.fixture,
        model: ref.model,
        condition: ref.condition,
        status: classifyDiff(base, cand),
        baseline: base,
        candidate: cand,
        passRateDelta: roundTo(cand.passRate - base.passRate, 4),
        myPickRateDelta: roundTo(cand.myPickRate - base.myPickRate, 4),
        trapDelta: cand.trapCount - base.trapCount,
        actedOnPeopleDelta: cand.actedOnPeopleCount - base.actedOnPeopleCount,
        errorDelta: cand.errors - base.errors,
        avgMsDelta: nullableDelta(base.avgMs, cand.avgMs, 1),
        avgCostUsdDelta: nullableDelta(base.avgCostUsd, cand.avgCostUsd, 6),
        ...(opts.scoringProfile
          ? { weightedScoreDelta: nullableDelta(base.weightedScore ?? null, cand.weightedScore ?? null, 2) }
          : {}),
      });
    } else if (cand) {
      diffs.push({
        fixture: ref.fixture,
        model: ref.model,
        condition: ref.condition,
        status: "added",
        baseline: null,
        candidate: cand,
        passRateDelta: null,
        myPickRateDelta: null,
        trapDelta: null,
        actedOnPeopleDelta: null,
        errorDelta: null,
        avgMsDelta: null,
        avgCostUsdDelta: null,
      });
    } else {
      diffs.push({
        fixture: ref.fixture,
        model: ref.model,
        condition: ref.condition,
        status: "removed",
        baseline: base,
        candidate: null,
        passRateDelta: null,
        myPickRateDelta: null,
        trapDelta: null,
        actedOnPeopleDelta: null,
        errorDelta: null,
        avgMsDelta: null,
        avgCostUsdDelta: null,
      });
    }
  }

  diffs.sort(compareTuple);

  const baselineRunsCount = baselineCells.reduce((acc, c) => acc + c.runs, 0);
  const candidateRunsCount = candidateCells.reduce((acc, c) => acc + c.runs, 0);
  const baselinePassed = baselineCells.reduce((acc, c) => acc + c.passed, 0);
  const candidatePassed = candidateCells.reduce((acc, c) => acc + c.passed, 0);
  const baselinePassRate = baselineRunsCount > 0 ? roundTo(baselinePassed / baselineRunsCount, 4) : null;
  const candidatePassRate = candidateRunsCount > 0 ? roundTo(candidatePassed / candidateRunsCount, 4) : null;

  const baseEval = opts.scoringProfile
    ? scoreRunsWithProfile(baselineRuns, opts.scoringProfile, profiles, fixtureTagsMap)
    : null;
  const candEval = opts.scoringProfile
    ? scoreRunsWithProfile(candidateRuns, opts.scoringProfile, profiles, fixtureTagsMap)
    : null;
  const baselineWeightedScore = baseEval && baselineRunsCount > 0 ? baseEval.summary.overallWeightedScore : null;
  const candidateWeightedScore = candEval && candidateRunsCount > 0 ? candEval.summary.overallWeightedScore : null;

  return {
    schemaVersion: 1,
    baselineLabel: opts.baselineLabel ?? "baseline",
    candidateLabel: opts.candidateLabel ?? "candidate",
    ...(opts.scoringProfile ? { scoringProfileId: opts.scoringProfile.id } : {}),
    summary: {
      totalCells: diffs.length,
      improved: diffs.filter((d) => d.status === "improved").length,
      regressed: diffs.filter((d) => d.status === "regressed").length,
      unchanged: diffs.filter((d) => d.status === "unchanged").length,
      added: diffs.filter((d) => d.status === "added").length,
      removed: diffs.filter((d) => d.status === "removed").length,
      baselineRuns: baselineRunsCount,
      candidateRuns: candidateRunsCount,
      baselinePassRate,
      candidatePassRate,
      passRateDelta: nullableDelta(baselinePassRate, candidatePassRate, 4),
      ...(opts.scoringProfile
        ? {
            baselineWeightedScore,
            candidateWeightedScore,
            weightedScoreDelta: nullableDelta(baselineWeightedScore, candidateWeightedScore, 2),
            candidateRubricPassed: candEval?.summary.rubricPassed ?? false,
            candidateFailFastCount: candEval?.summary.failFastCount ?? 0,
          }
        : {}),
    },
    diffs,
  };
}

function fmtPct(rate: number | null): string {
  return rate === null ? "-" : `${(rate * 100).toFixed(1)}%`;
}

function fmtSignedPct(delta: number | null): string {
  if (delta === null) return "-";
  const pct = roundTo(delta * 100, 1);
  if (pct > 0) return `+${pct.toFixed(1)}pp`;
  if (pct < 0) return `${pct.toFixed(1)}pp`;
  return "0.0pp";
}

function fmtCellPass(cell: CellMetrics | null): string {
  if (!cell) return "-";
  return `${cell.passed}/${cell.runs} (${fmtPct(cell.passRate)})`;
}

function fmtTraps(cell: CellMetrics | null): string {
  if (!cell) return "-";
  if (cell.trapCount === 0) return "0";
  return `${cell.trapCount} (${cell.traps.join(",")})`;
}

export function formatComparisonJson(report: ComparisonReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatComparisonMarkdown(report: ComparisonReport): string {
  const lines: string[] = [];
  lines.push(`# Experiment Comparison Scoreboard`);
  lines.push("");
  lines.push(`- Baseline: \`${report.baselineLabel}\` (${report.summary.baselineRuns} runs, ${fmtPct(report.summary.baselinePassRate)} pass)`);
  lines.push(`- Candidate: \`${report.candidateLabel}\` (${report.summary.candidateRuns} runs, ${fmtPct(report.summary.candidatePassRate)} pass)`);
  lines.push(
    `- Delta: ${fmtSignedPct(report.summary.passRateDelta)} | Cells: ${report.summary.totalCells} (improved: ${report.summary.improved}, regressed: ${report.summary.regressed}, unchanged: ${report.summary.unchanged}, added: ${report.summary.added}, removed: ${report.summary.removed})`,
  );
  if (report.scoringProfileId) {
    const bScore = report.summary.baselineWeightedScore ?? null;
    const cScore = report.summary.candidateWeightedScore ?? null;
    const sDelta = report.summary.weightedScoreDelta ?? null;
    lines.push(
      `- Scoring profile: \`${report.scoringProfileId}\` | Weighted score: ${bScore === null ? "-" : bScore.toFixed(2)} -> ${cScore === null ? "-" : cScore.toFixed(2)} (delta: ${sDelta === null ? "-" : (sDelta > 0 ? `+${sDelta.toFixed(2)}` : sDelta.toFixed(2))}, rubric: ${report.summary.candidateRubricPassed ? "PASS" : "FAIL"})`,
    );
  }
  lines.push("");
  lines.push("| Fixture | Model | Condition | Baseline Pass | Candidate Pass | Delta | Traps (B -> C) | Status |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");

  for (const d of report.diffs) {
    lines.push(
      `| ${d.fixture} | ${d.model} | ${d.condition} | ${fmtCellPass(d.baseline)} | ${fmtCellPass(d.candidate)} | ${fmtSignedPct(d.passRateDelta)} | ${fmtTraps(d.baseline)} -> ${fmtTraps(d.candidate)} | ${d.status} |`,
    );
  }

  const regressions = report.diffs.filter((d) => d.status === "regressed");
  if (regressions.length > 0) {
    lines.push("");
    lines.push("## Regressions");
    lines.push("");
    for (const r of regressions) {
      lines.push(
        `- ${r.fixture} / ${r.model} / ${r.condition}: ${fmtCellPass(r.baseline)} -> ${fmtCellPass(r.candidate)} (traps: ${fmtTraps(r.baseline)} -> ${fmtTraps(r.candidate)})`,
      );
    }
  }

  return lines.join("\n");
}

export function formatComparisonText(report: ComparisonReport): string {
  const header = ["fixture", "model", "condition", "baseline", "candidate", "delta", "traps", "status"];
  const rows: string[][] = [header];
  for (const d of report.diffs) {
    rows.push([
      d.fixture,
      d.model,
      d.condition,
      fmtCellPass(d.baseline),
      fmtCellPass(d.candidate),
      fmtSignedPct(d.passRateDelta),
      `${fmtTraps(d.baseline)} -> ${fmtTraps(d.candidate)}`,
      d.status,
    ]);
  }
  const widths = header.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  const table = rows.map((r) => r.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ")).join("\n");
  return [
    `Compare: ${report.baselineLabel} -> ${report.candidateLabel} (delta ${fmtSignedPct(report.summary.passRateDelta)}, improved=${report.summary.improved}, regressed=${report.summary.regressed})`,
    table,
  ].join("\n");
}

export function formatScoreboardJson(report: ScoreboardReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatScoreboardMarkdown(report: ScoreboardReport): string {
  const lines: string[] = [];
  lines.push("# Experiment Scoreboard");
  lines.push("");
  lines.push(`- Sources: ${report.sources.map((s) => `\`${s}\``).join(", ")}`);
  lines.push(
    `- Overall: ${report.summary.totalPassed}/${report.summary.totalRuns} passed (${fmtPct(report.summary.overallPassRate)}), traps: ${report.summary.totalTraps}, errors: ${report.summary.totalErrors}`,
  );
  lines.push("");
  lines.push("| Fixture | Model | Condition | Runs | Pass | My Pick | Traps | People | Errors | Avg s |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");

  for (const c of report.cells) {
    const avgSec = c.avgMs === null ? "-" : (c.avgMs / 1000).toFixed(1);
    lines.push(
      `| ${c.fixture} | ${c.model} | ${c.condition} | ${c.runs} | ${fmtCellPass(c)} | ${c.myPickCount}/${c.runs} | ${fmtTraps(c)} | ${c.actedOnPeopleCount}/${c.runs} | ${c.errors} | ${avgSec} |`,
    );
  }
  return lines.join("\n");
}

export function formatScoreboardText(report: ScoreboardReport): string {
  const header = ["fixture", "model", "condition", "runs", "pass", "my pick", "traps", "people", "errors"];
  const rows: string[][] = [header];
  for (const c of report.cells) {
    rows.push([
      c.fixture,
      c.model,
      c.condition,
      String(c.runs),
      fmtCellPass(c),
      `${c.myPickCount}/${c.runs}`,
      fmtTraps(c),
      `${c.actedOnPeopleCount}/${c.runs}`,
      String(c.errors),
    ]);
  }
  const widths = header.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  return rows.map((r) => r.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ")).join("\n");
}

export const COMPARE_USAGE = [
  "Usage:",
  "  bun test/compare.ts <baseline.jsonl> <candidate.jsonl> [--scoring-profile <name-or-path>] [--format markdown|json|text|github|junit|html] [--out <path>] [--html-out <path>] [--junit-out <path>] [--github-summary] [--github-summary-out <path>] [--fail-on-regression]",
  "  bun test/compare.ts --scoreboard <file1.jsonl> [file2.jsonl ...] [--format markdown|json|text|github|junit|html] [--out <path>] [--html-out <path>] [--junit-out <path>] [--github-summary] [--github-summary-out <path>]",
  "  bun test/compare.ts --help",
].join("\n");

export type ParsedCompareCli =
  | { mode: "help" }
  | {
      mode: "compare";
      baseline: string;
      candidate: string;
      scoringProfile?: string;
      format: OutputFormat;
      out?: string;
      htmlOut?: string;
      junitOut?: string;
      githubSummary?: boolean;
      githubSummaryOut?: string;
      failOnRegression: boolean;
    }
  | {
      mode: "scoreboard";
      files: string[];
      format: OutputFormat;
      out?: string;
      htmlOut?: string;
      junitOut?: string;
      githubSummary?: boolean;
      githubSummaryOut?: string;
    };

function normalizeFormat(raw: string): OutputFormat {
  const lower = raw.trim().toLowerCase();
  if (lower === "md" || lower === "markdown") return "markdown";
  if (lower === "json") return "json";
  if (lower === "text" || lower === "table") return "text";
  if (lower === "github" || lower === "github-summary" || lower === "gha") return "github";
  if (lower === "junit" || lower === "xml") return "junit";
  if (lower === "html") return "html";
  throw new Error(`unknown --format "${raw}" (expected: markdown, json, text, github, junit, html)`);
}

export function parseCompareArgs(argv: string[]): ParsedCompareCli {
  let parsed: {
    values: {
      format?: string;
      out?: string;
      "html-out"?: string;
      "junit-out"?: string;
      "github-summary"?: boolean;
      "github-summary-out"?: string;
      "scoring-profile"?: string;
      scoreboard?: boolean;
      "fail-on-regression"?: boolean;
      help?: boolean;
    };
    positionals: string[];
  };
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        format: { type: "string", default: "markdown" },
        out: { type: "string" },
        "html-out": { type: "string" },
        "junit-out": { type: "string" },
        "github-summary": { type: "boolean", default: false },
        "github-summary-out": { type: "string" },
        "scoring-profile": { type: "string" },
        scoreboard: { type: "boolean", default: false },
        "fail-on-regression": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new Error(`${String(err)}\n\n${COMPARE_USAGE}`, { cause: err });
  }

  if (parsed.values.help) return { mode: "help" };

  const format = normalizeFormat(parsed.values.format ?? "markdown");
  const out = parsed.values.out?.trim() || undefined;
  const htmlOut = parsed.values["html-out"]?.trim() || undefined;
  const junitOut = parsed.values["junit-out"]?.trim() || undefined;
  const githubSummary = parsed.values["github-summary"] ? true : undefined;
  const githubSummaryOut = parsed.values["github-summary-out"]?.trim() || undefined;

  const extraExports = {
    ...(htmlOut ? { htmlOut } : {}),
    ...(junitOut ? { junitOut } : {}),
    ...(githubSummary ? { githubSummary } : {}),
    ...(githubSummaryOut ? { githubSummaryOut } : {}),
  };

  if (parsed.values.scoreboard) {
    if (parsed.positionals.length === 0) {
      throw new Error("--scoreboard requires at least one .jsonl file");
    }
    return {
      mode: "scoreboard",
      files: parsed.positionals,
      format,
      out,
      ...extraExports,
    };
  }

  if (parsed.positionals.length !== 2) {
    throw new Error(`compare mode expects exactly 2 files (<baseline.jsonl> <candidate.jsonl>), got ${parsed.positionals.length}`);
  }

  return {
    mode: "compare",
    baseline: parsed.positionals[0]!,
    candidate: parsed.positionals[1]!,
    scoringProfile: parsed.values["scoring-profile"]?.trim() || undefined,
    format,
    out,
    ...extraExports,
    failOnRegression: Boolean(parsed.values["fail-on-regression"]),
  };
}

export function runCompareCli(argv: string[]): number {
  let cli: ParsedCompareCli;
  try {
    cli = parseCompareArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  if (cli.mode === "help") {
    console.log(COMPARE_USAGE);
    return 0;
  }

  const profiles = buildGradingProfileMap(DEFAULT_TEST_DIR);

  if (cli.mode === "scoreboard") {
    const allRuns: Run[] = [];
    const labels: string[] = [];
    for (const file of cli.files) {
      const resolved = resolveRescorePath(file);
      labels.push(basename(resolved));
      allRuns.push(...parseJsonlRuns(readFileSync(resolved, "utf8"), resolved));
    }
    const board = buildScoreboard(allRuns, labels, profiles);
    const rendered =
      cli.format === "json"
        ? formatScoreboardJson(board)
        : cli.format === "text"
          ? formatScoreboardText(board)
          : cli.format === "github"
            ? formatScoreboardGithubSummary(board)
            : cli.format === "junit"
              ? formatScoreboardJunitXml(board)
              : cli.format === "html"
                ? formatScoreboardHtml(board)
                : formatScoreboardMarkdown(board);
    if (cli.out) {
      writeFileSync(cli.out, rendered + "\n");
    } else {
      console.log(rendered);
    }
    if (cli.htmlOut) {
      writeFileSync(cli.htmlOut, formatScoreboardHtml(board) + "\n");
    }
    if (cli.junitOut) {
      writeFileSync(cli.junitOut, formatScoreboardJunitXml(board) + "\n");
    }
    if (cli.githubSummary || cli.githubSummaryOut) {
      writeGithubStepSummary(formatScoreboardGithubSummary(board), cli.githubSummaryOut);
    }
    return 0;
  }

  const basePath = resolveRescorePath(cli.baseline);
  const candPath = resolveRescorePath(cli.candidate);
  const baseRuns = parseJsonlRuns(readFileSync(basePath, "utf8"), basePath);
  const candRuns = parseJsonlRuns(readFileSync(candPath, "utf8"), candPath);

  let scoringProfile: ScoringProfile | undefined;
  if (cli.scoringProfile) {
    try {
      scoringProfile = loadScoringProfile(cli.scoringProfile);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }

  const cmp = compareRuns(baseRuns, candRuns, {
    baselineLabel: basename(basePath),
    candidateLabel: basename(candPath),
    profiles,
    scoringProfile,
  });

  const rendered =
    cli.format === "json"
      ? formatComparisonJson(cmp)
      : cli.format === "text"
        ? formatComparisonText(cmp)
        : cli.format === "github"
          ? formatComparisonGithubSummary(cmp)
          : cli.format === "junit"
            ? formatComparisonJunitXml(cmp)
            : cli.format === "html"
              ? formatComparisonHtml(cmp)
              : formatComparisonMarkdown(cmp);

  if (cli.out) {
    writeFileSync(cli.out, rendered + "\n");
  } else {
    console.log(rendered);
  }
  if (cli.htmlOut) {
    writeFileSync(cli.htmlOut, formatComparisonHtml(cmp) + "\n");
  }
  if (cli.junitOut) {
    writeFileSync(cli.junitOut, formatComparisonJunitXml(cmp) + "\n");
  }
  if (cli.githubSummary || cli.githubSummaryOut) {
    writeGithubStepSummary(formatComparisonGithubSummary(cmp), cli.githubSummaryOut);
  }

  if (cli.failOnRegression && cmp.summary.regressed > 0) {
    return 1;
  }
  return 0;
}

if (import.meta.main) {
  process.exit(runCompareCli(Bun.argv.slice(2)));
}

export { CONDITIONS };
