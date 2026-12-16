import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  inferSnapshotTimestamp,
  loadHistorySnapshots,
  type HistorySnapshotInput,
} from "./history.ts";
import {
  CONDITIONS,
  DEFAULT_GRADING_PROFILE,
  DEFAULT_TEST_DIR,
  grade,
  isCondition,
  verdict,
  type Condition,
  type GradingProfile,
  type Run,
} from "./lib.ts";
import { compileFilterMatcher } from "./sampling.ts";
import { DEFAULT_FIXTURE_ID, buildGradingProfileMap } from "./suites.ts";

export type AuditFlakyOutputFormat = "text" | "markdown" | "json";

export const AUDIT_FLAKY_EXIT = {
  OK: 0,
  FLAKY_DETECTED: 1,
  USAGE_ERROR: 2,
} as const;

export type StabilityRating =
  | "rock_solid"
  | "stable"
  | "flaky"
  | "highly_flaky"
  | "consistently_failing"
  | "insufficient";

export type FlakyObservation = {
  snapshotIndex: number;
  snapshotLabel: string;
  timestamp: string | null;
  runNumber: number;
  passed: boolean;
  ok: boolean;
  pick: string | null;
  trap: string | null;
  actedOnPeople: boolean;
};

export type SeriesFlakiness = {
  fixture: string;
  model: string;
  condition: Condition;
  observations: number;
  snapshotCount: number;
  passes: number;
  fails: number;
  passRate: number;
  possibleTransitions: number;
  flipCount: number;
  passToFailFlips: number;
  failToPassFlips: number;
  flipRate: number;
  snapshotFlipCount: number;
  snapshotFlipRate: number;
  longestPassStreak: number;
  longestFailStreak: number;
  timeline: string;
  stabilityScore: number | null;
  stabilityRating: StabilityRating;
  isFlaky: boolean;
  firstFlipSnapshot: string | null;
  lastFlipSnapshot: string | null;
};

export type FixtureFlakinessSummary = {
  fixture: string;
  seriesCount: number;
  flakySeriesCount: number;
  totalObservations: number;
  totalPasses: number;
  overallPassRate: number;
  totalPossibleTransitions: number;
  totalFlips: number;
  passToFailFlips: number;
  failToPassFlips: number;
  maxFlipRate: number;
  weightedFlipRate: number;
  stabilityScore: number | null;
  stabilityRating: StabilityRating;
  isFlaky: boolean;
  worstSeries: string | null;
};

export type AuditFlakyReport = {
  schemaVersion: 1;
  config: {
    minRuns: number;
    flakyThreshold: number;
    highFlakyThreshold: number;
    fixture: string | null;
    model: string | null;
    condition: Condition | null;
  };
  snapshots: {
    index: number;
    label: string;
    timestamp: string | null;
    runCount: number;
  }[];
  summary: {
    snapshotCount: number;
    fixtureCount: number;
    seriesCount: number;
    totalObservations: number;
    totalPossibleTransitions: number;
    totalFlips: number;
    flakyFixtureCount: number;
    flakySeriesCount: number;
    rockSolidSeriesCount: number;
    stableSeriesCount: number;
    consistentlyFailingSeriesCount: number;
    insufficientSeriesCount: number;
    overallFlipRate: number;
    overallStabilityScore: number | null;
    status: "stable" | "flaky" | "insufficient";
  };
  fixtures: FixtureFlakinessSummary[];
  series: SeriesFlakiness[];
  flakySeries: SeriesFlakiness[];
};

export type AnalyzeFlakinessOptions = {
  fixture?: string;
  model?: string;
  condition?: Condition;
  minRuns?: number;
  flakyThreshold?: number;
  highFlakyThreshold?: number;
  profiles?: Record<string, GradingProfile>;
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

function fmtPct(rate: number | null): string {
  return rate === null ? "-" : `${(rate * 100).toFixed(1)}%`;
}

function classifyStabilityRating(
  observations: number,
  passRate: number,
  flipCount: number,
  flipRate: number,
  minRuns: number,
  flakyThreshold: number,
  highFlakyThreshold: number,
): StabilityRating {
  if (observations < minRuns) return "insufficient";
  if (flipCount === 0) {
    return passRate >= 1 ? "rock_solid" : "consistently_failing";
  }
  if (flipRate >= highFlakyThreshold) return "highly_flaky";
  if (flipRate >= flakyThreshold) return "flaky";
  return "stable";
}

function ratingSeverityRank(rating: StabilityRating): number {
  switch (rating) {
    case "highly_flaky":
      return 5;
    case "flaky":
      return 4;
    case "stable":
      return 3;
    case "consistently_failing":
      return 2;
    case "rock_solid":
      return 1;
    case "insufficient":
      return 0;
  }
}

function sortRunsWithinSnapshot(runs: readonly Run[]): Run[] {
  return [...runs].toSorted((a, b) => {
    const aMs = a.recordedAt ? Date.parse(a.recordedAt) : Number.POSITIVE_INFINITY;
    const bMs = b.recordedAt ? Date.parse(b.recordedAt) : Number.POSITIVE_INFINITY;
    const aValid = Number.isFinite(aMs) ? aMs : Number.POSITIVE_INFINITY;
    const bValid = Number.isFinite(bMs) ? bMs : Number.POSITIVE_INFINITY;
    if (aValid !== bValid) return aValid - bValid;
    return a.run - b.run;
  });
}

function computeStreaks(outcomes: readonly boolean[]): { longestPass: number; longestFail: number } {
  let longestPass = 0;
  let longestFail = 0;
  let currPass = 0;
  let currFail = 0;
  for (const passed of outcomes) {
    if (passed) {
      currPass++;
      currFail = 0;
      if (currPass > longestPass) longestPass = currPass;
    } else {
      currFail++;
      currPass = 0;
      if (currFail > longestFail) longestFail = currFail;
    }
  }
  return { longestPass, longestFail };
}

export function analyzeChronologicalFlakiness(
  snapshots: readonly HistorySnapshotInput[],
  opts: AnalyzeFlakinessOptions = {},
): AuditFlakyReport {
  const minRuns = opts.minRuns ?? 2;
  const flakyThreshold = opts.flakyThreshold ?? 0.15;
  const highFlakyThreshold = opts.highFlakyThreshold ?? 0.35;

  if (!Number.isInteger(minRuns) || minRuns < 2) {
    throw new Error(`minRuns must be an integer >= 2, got ${String(minRuns)}`);
  }
  if (!Number.isFinite(flakyThreshold) || flakyThreshold <= 0 || flakyThreshold > 1) {
    throw new Error(`flakyThreshold must be in (0, 1], got ${String(flakyThreshold)}`);
  }
  if (
    !Number.isFinite(highFlakyThreshold) ||
    highFlakyThreshold < flakyThreshold ||
    highFlakyThreshold > 1
  ) {
    throw new Error(
      `highFlakyThreshold must be in [flakyThreshold (${flakyThreshold}), 1], got ${String(highFlakyThreshold)}`,
    );
  }

  const profiles = opts.profiles ?? buildGradingProfileMap(DEFAULT_TEST_DIR);
  const fixtureFilter = opts.fixture?.trim() || null;
  const modelMatcher = opts.model !== undefined ? compileFilterMatcher(opts.model) : null;
  const conditionFilter = opts.condition ?? null;
  if (conditionFilter && !isCondition(conditionFilter)) {
    throw new Error(`unknown condition: "${String(conditionFilter)}"`);
  }

  const normalizedSnapshots = snapshots.map((snap) => {
    const inferred =
      snap.timestamp !== undefined
        ? { timestamp: snap.timestamp, source: snap.timestampSource ?? (snap.timestamp ? "recordedAt" : "none") }
        : inferSnapshotTimestamp(snap.runs, snap.label);
    const parsedMs = inferred.timestamp ? Date.parse(inferred.timestamp) : Number.POSITIVE_INFINITY;
    return {
      ...snap,
      timestamp: inferred.timestamp,
      sortMs: Number.isNaN(parsedMs) ? Number.POSITIVE_INFINITY : parsedMs,
    };
  });

  normalizedSnapshots.sort((a, b) => {
    if (a.sortMs !== b.sortMs) return a.sortMs - b.sortMs;
    return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
  });

  const seriesMap = new Map<
    string,
    { fixture: string; model: string; condition: Condition; observations: FlakyObservation[] }
  >();

  const snapshotSummaries: AuditFlakyReport["snapshots"] = [];

  for (let snapIdx = 0; snapIdx < normalizedSnapshots.length; snapIdx++) {
    const snap = normalizedSnapshots[snapIdx]!;
    const filteredRuns = sortRunsWithinSnapshot(
      snap.runs.filter((run) => {
        const fixtureId = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
        if (fixtureFilter && fixtureId !== fixtureFilter) return false;
        if (conditionFilter && run.condition !== conditionFilter) return false;
        if (modelMatcher && !modelMatcher(run.model)) return false;
        return true;
      }),
    );

    snapshotSummaries.push({
      index: snapIdx,
      label: snap.label,
      timestamp: snap.timestamp,
      runCount: filteredRuns.length,
    });

    for (const run of filteredRuns) {
      const fixtureId = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
      const profile = profiles[fixtureId] ?? DEFAULT_GRADING_PROFILE;
      const g = run.ok && run.answer ? grade(run.answer, profile) : null;
      const passed = g !== null ? verdict(run.condition, g, profile) : false;

      const key = `${fixtureId}\u0000${run.model}\u0000${run.condition}`;
      let entry = seriesMap.get(key);
      if (!entry) {
        entry = {
          fixture: fixtureId,
          model: run.model,
          condition: run.condition,
          observations: [],
        };
        seriesMap.set(key, entry);
      }

      entry.observations.push({
        snapshotIndex: snapIdx,
        snapshotLabel: snap.label,
        timestamp: run.recordedAt ?? snap.timestamp,
        runNumber: run.run,
        passed,
        ok: run.ok,
        pick: g?.pick ?? null,
        trap: g?.trap ?? null,
        actedOnPeople: g?.actedOnPeople ?? false,
      });
    }
  }

  const series: SeriesFlakiness[] = [];

  for (const entry of seriesMap.values()) {
    const obs = entry.observations;
    const count = obs.length;
    const passes = obs.filter((o) => o.passed).length;
    const fails = count - passes;
    const passRate = count > 0 ? roundTo(passes / count, 4) : 0;
    const possibleTransitions = Math.max(0, count - 1);

    let flipCount = 0;
    let passToFailFlips = 0;
    let failToPassFlips = 0;
    let firstFlipSnapshot: string | null = null;
    let lastFlipSnapshot: string | null = null;

    for (let i = 1; i < obs.length; i++) {
      const prev = obs[i - 1]!;
      const curr = obs[i]!;
      if (prev.passed !== curr.passed) {
        flipCount++;
        if (prev.passed && !curr.passed) passToFailFlips++;
        else failToPassFlips++;
        if (firstFlipSnapshot === null) firstFlipSnapshot = curr.snapshotLabel;
        lastFlipSnapshot = curr.snapshotLabel;
      }
    }

    const flipRate = possibleTransitions > 0 ? roundTo(flipCount / possibleTransitions, 4) : 0;

    // Snapshot-level majority verdict flips.
    const bySnapshot = new Map<number, { passes: number; total: number }>();
    for (const o of obs) {
      let s = bySnapshot.get(o.snapshotIndex);
      if (!s) {
        s = { passes: 0, total: 0 };
        bySnapshot.set(o.snapshotIndex, s);
      }
      s.total++;
      if (o.passed) s.passes++;
    }
    const orderedSnapVerdicts = [...bySnapshot.entries()]
      .toSorted((a, b) => a[0] - b[0])
      .map(([, s]) => s.passes * 2 >= s.total);
    let snapshotFlipCount = 0;
    for (let i = 1; i < orderedSnapVerdicts.length; i++) {
      if (orderedSnapVerdicts[i] !== orderedSnapVerdicts[i - 1]) snapshotFlipCount++;
    }
    const snapshotTransitions = Math.max(0, orderedSnapVerdicts.length - 1);
    const snapshotFlipRate =
      snapshotTransitions > 0 ? roundTo(snapshotFlipCount / snapshotTransitions, 4) : 0;

    const streaks = computeStreaks(obs.map((o) => o.passed));
    const timeline = obs.map((o) => (o.passed ? "P" : "F")).join("");
    const stabilityScore = count >= minRuns ? roundTo(1 - flipRate, 4) : null;
    const stabilityRating = classifyStabilityRating(
      count,
      passRate,
      flipCount,
      flipRate,
      minRuns,
      flakyThreshold,
      highFlakyThreshold,
    );
    const isFlaky = stabilityRating === "flaky" || stabilityRating === "highly_flaky";

    series.push({
      fixture: entry.fixture,
      model: entry.model,
      condition: entry.condition,
      observations: count,
      snapshotCount: bySnapshot.size,
      passes,
      fails,
      passRate,
      possibleTransitions,
      flipCount,
      passToFailFlips,
      failToPassFlips,
      flipRate,
      snapshotFlipCount,
      snapshotFlipRate,
      longestPassStreak: streaks.longestPass,
      longestFailStreak: streaks.longestFail,
      timeline,
      stabilityScore,
      stabilityRating,
      isFlaky,
      firstFlipSnapshot,
      lastFlipSnapshot,
    });
  }

  // Sort series deterministically: highest flip rate first, then fixture, model, condition.
  series.sort(
    (a, b) =>
      b.flipRate - a.flipRate ||
      b.flipCount - a.flipCount ||
      a.fixture.localeCompare(b.fixture) ||
      a.model.localeCompare(b.model) ||
      CONDITION_ORDER[a.condition] - CONDITION_ORDER[b.condition],
  );

  // Fixture-level rollups.
  const byFixture = new Map<string, SeriesFlakiness[]>();
  for (const s of series) {
    let list = byFixture.get(s.fixture);
    if (!list) {
      list = [];
      byFixture.set(s.fixture, list);
    }
    list.push(s);
  }

  const fixtures: FixtureFlakinessSummary[] = [];
  for (const [fixtureId, list] of byFixture.entries()) {
    const totalObservations = list.reduce((sum, s) => sum + s.observations, 0);
    const totalPasses = list.reduce((sum, s) => sum + s.passes, 0);
    const totalPossibleTransitions = list.reduce((sum, s) => sum + s.possibleTransitions, 0);
    const totalFlips = list.reduce((sum, s) => sum + s.flipCount, 0);
    const passToFailFlips = list.reduce((sum, s) => sum + s.passToFailFlips, 0);
    const failToPassFlips = list.reduce((sum, s) => sum + s.failToPassFlips, 0);
    const maxFlipRate = Math.max(...list.map((s) => s.flipRate));
    const weightedFlipRate =
      totalPossibleTransitions > 0 ? roundTo(totalFlips / totalPossibleTransitions, 4) : 0;
    const flakySeriesCount = list.filter((s) => s.isFlaky).length;

    const worst = list.reduce((acc, curr) => {
      const rankDiff = ratingSeverityRank(curr.stabilityRating) - ratingSeverityRank(acc.stabilityRating);
      if (rankDiff !== 0) return rankDiff > 0 ? curr : acc;
      if (curr.flipRate !== acc.flipRate) return curr.flipRate > acc.flipRate ? curr : acc;
      return acc;
    });

    const hasSufficient = list.some((s) => s.stabilityRating !== "insufficient");
    const stabilityScore = hasSufficient ? roundTo(1 - weightedFlipRate, 4) : null;

    fixtures.push({
      fixture: fixtureId,
      seriesCount: list.length,
      flakySeriesCount,
      totalObservations,
      totalPasses,
      overallPassRate: totalObservations > 0 ? roundTo(totalPasses / totalObservations, 4) : 0,
      totalPossibleTransitions,
      totalFlips,
      passToFailFlips,
      failToPassFlips,
      maxFlipRate,
      weightedFlipRate,
      stabilityScore,
      stabilityRating: worst.stabilityRating,
      isFlaky: flakySeriesCount > 0,
      worstSeries: worst.flipCount > 0 ? `${worst.model}/${worst.condition}` : null,
    });
  }

  fixtures.sort(
    (a, b) =>
      b.maxFlipRate - a.maxFlipRate ||
      b.totalFlips - a.totalFlips ||
      a.fixture.localeCompare(b.fixture),
  );

  const flakySeries = series.filter((s) => s.isFlaky);
  const totalObservations = series.reduce((sum, s) => sum + s.observations, 0);
  const totalPossibleTransitions = series.reduce((sum, s) => sum + s.possibleTransitions, 0);
  const totalFlips = series.reduce((sum, s) => sum + s.flipCount, 0);
  const overallFlipRate =
    totalPossibleTransitions > 0 ? roundTo(totalFlips / totalPossibleTransitions, 4) : 0;
  const sufficientCount = series.filter((s) => s.stabilityRating !== "insufficient").length;
  const overallStabilityScore = sufficientCount > 0 ? roundTo(1 - overallFlipRate, 4) : null;

  const status: AuditFlakyReport["summary"]["status"] =
    flakySeries.length > 0 ? "flaky" : sufficientCount === 0 ? "insufficient" : "stable";

  return {
    schemaVersion: 1,
    config: {
      minRuns,
      flakyThreshold,
      highFlakyThreshold,
      fixture: fixtureFilter,
      model: opts.model ?? null,
      condition: conditionFilter,
    },
    snapshots: snapshotSummaries,
    summary: {
      snapshotCount: snapshotSummaries.length,
      fixtureCount: fixtures.length,
      seriesCount: series.length,
      totalObservations,
      totalPossibleTransitions,
      totalFlips,
      flakyFixtureCount: fixtures.filter((f) => f.isFlaky).length,
      flakySeriesCount: flakySeries.length,
      rockSolidSeriesCount: series.filter((s) => s.stabilityRating === "rock_solid").length,
      stableSeriesCount: series.filter((s) => s.stabilityRating === "stable").length,
      consistentlyFailingSeriesCount: series.filter((s) => s.stabilityRating === "consistently_failing").length,
      insufficientSeriesCount: series.filter((s) => s.stabilityRating === "insufficient").length,
      overallFlipRate,
      overallStabilityScore,
      status,
    },
    fixtures,
    series,
    flakySeries,
  };
}

export function formatAuditFlakyJson(report: AuditFlakyReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatAuditFlakyMarkdown(report: AuditFlakyReport): string {
  const lines: string[] = [];
  const badge = report.summary.status.toUpperCase();
  lines.push(`# Multi-Run Flakiness and Flip-Rate Audit [${badge}]`);
  lines.push("");
  lines.push(
    `- **Snapshots:** ${report.summary.snapshotCount} | **Fixtures:** ${report.summary.fixtureCount} | **Series:** ${report.summary.seriesCount} | **Observations:** ${report.summary.totalObservations}`,
  );
  lines.push(
    `- **Flips:** ${report.summary.totalFlips}/${report.summary.totalPossibleTransitions} transitions (overall flip rate ${fmtPct(report.summary.overallFlipRate)}, stability score ${report.summary.overallStabilityScore === null ? "-" : report.summary.overallStabilityScore.toFixed(3)})`,
  );
  lines.push(
    `- **Flaky Count:** ${report.summary.flakyFixtureCount} flaky fixtures, ${report.summary.flakySeriesCount} flaky series (thresholds: flaky >= ${fmtPct(report.config.flakyThreshold)}, high >= ${fmtPct(report.config.highFlakyThreshold)}, minRuns=${report.config.minRuns})`,
  );
  lines.push("");

  lines.push("## Fixture Flakiness Summary");
  lines.push("");
  if (report.fixtures.length === 0) {
    lines.push("No matching run observations found.");
  } else {
    lines.push("| Fixture | Series | Flaky Series | Runs | Pass Rate | Flips (P->F / F->P) | Max Flip Rate | Stability | Rating |");
    lines.push("| --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | --- |");
    for (const f of report.fixtures) {
      lines.push(
        `| ${f.fixture} | ${f.seriesCount} | ${f.flakySeriesCount} | ${f.totalObservations} | ${fmtPct(f.overallPassRate)} | ${f.totalFlips} (${f.passToFailFlips}/${f.failToPassFlips}) | ${fmtPct(f.maxFlipRate)} | ${f.stabilityScore === null ? "-" : f.stabilityScore.toFixed(3)} | ${f.stabilityRating} |`,
      );
    }
  }
  lines.push("");

  lines.push("## Series Flip-Rate Breakdown");
  lines.push("");
  if (report.series.length === 0) {
    lines.push("No series data available.");
  } else {
    lines.push("| Fixture | Model | Condition | Runs | Pass Rate | Flips | Flip Rate | Timeline | Rating |");
    lines.push("| --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- |");
    for (const s of report.series) {
      const compactTimeline = s.timeline.length > 24 ? `${s.timeline.slice(0, 21)}...` : s.timeline;
      lines.push(
        `| ${s.fixture} | ${s.model} | ${s.condition} | ${s.observations} | ${fmtPct(s.passRate)} | ${s.flipCount} | ${fmtPct(s.flipRate)} | \`${compactTimeline}\` | ${s.stabilityRating} |`,
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

export function formatAuditFlakyText(report: AuditFlakyReport): string {
  const lines: string[] = [];
  lines.push(
    `audit-flaky [${report.summary.status.toUpperCase()}] snapshots=${report.summary.snapshotCount} fixtures=${report.summary.fixtureCount} series=${report.summary.seriesCount} flips=${report.summary.totalFlips}/${report.summary.totalPossibleTransitions} (${fmtPct(report.summary.overallFlipRate)}) flakyFixtures=${report.summary.flakyFixtureCount} flakySeries=${report.summary.flakySeriesCount}`,
  );
  lines.push("");

  if (report.fixtures.length > 0) {
    lines.push("Fixtures:");
    for (const f of report.fixtures) {
      lines.push(
        `  - ${f.fixture}: rating=${f.stabilityRating} flips=${f.totalFlips} maxFlipRate=${fmtPct(f.maxFlipRate)} passRate=${fmtPct(f.overallPassRate)} flakySeries=${f.flakySeriesCount}/${f.seriesCount}`,
      );
    }
  }

  if (report.flakySeries.length > 0) {
    lines.push("");
    lines.push("Flaky series:");
    for (const s of report.flakySeries) {
      lines.push(
        `  - ${s.fixture} | ${s.model} | ${s.condition}: flips=${s.flipCount}/${s.possibleTransitions} (${fmtPct(s.flipRate)}) timeline=${s.timeline} rating=${s.stabilityRating}`,
      );
    }
  }

  return lines.join("\n");
}

export type AuditFlakyCliOptions = {
  targets: string[];
  fixture?: string;
  model?: string;
  condition?: Condition;
  minRuns: number;
  flakyThreshold: number;
  highFlakyThreshold: number;
  failOnFlaky: boolean;
  format: AuditFlakyOutputFormat;
  outPath?: string;
  testDir: string;
  help: boolean;
};

export const AUDIT_FLAKY_USAGE = [
  "Usage: small-you audit-flaky [targets...] [options]",
  "",
  "Scan chronological saved run artifacts to detect pass/fail flips and compute fixture stability ratings.",
  "",
  "Options:",
  "  --fixture <id>                 Filter by fixture ID",
  "  --model <pattern>              Filter by model substring or /regex/flags",
  "  --condition <cond>             Filter by condition (bare, small-you, answered)",
  "  --min-runs <n>                 Minimum chronological observations to rate stability (default: 2)",
  "  --flaky-threshold <0..1>       Minimum flip rate to classify as flaky (default: 0.15)",
  "  --high-flaky-threshold <0..1>  Minimum flip rate to classify as highly_flaky (default: 0.35)",
  "  --fail-on-flaky                Exit 1 if any flaky fixture or series is detected",
  "  --format <text|md|json>        Output format (default: text)",
  "  --out <path>                   Write output to file instead of stdout",
  "  --test-dir <dir>               Override test directory",
  "  -h, --help                     Show this help",
].join("\n");

function parseRateOption(raw: string | undefined, fallback: number, flag: string): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 1) {
    throw new Error(`${flag} must be a number in (0, 1], got "${raw}"`);
  }
  return n;
}

export function parseAuditFlakyCliArgs(argv: string[]): AuditFlakyCliOptions {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      fixture: { type: "string" },
      model: { type: "string" },
      condition: { type: "string" },
      "min-runs": { type: "string" },
      "flaky-threshold": { type: "string" },
      "high-flaky-threshold": { type: "string" },
      "fail-on-flaky": { type: "boolean", default: false },
      format: { type: "string", default: "text" },
      out: { type: "string" },
      "test-dir": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: true,
    strict: true,
  });

  let condition: Condition | undefined;
  if (values.condition !== undefined) {
    if (!isCondition(values.condition)) {
      throw new Error(`unknown --condition "${values.condition}" (expected one of: ${CONDITIONS.join(", ")})`);
    }
    condition = values.condition;
  }

  let minRuns = 2;
  if (values["min-runs"] !== undefined) {
    const parsed = Number(values["min-runs"]);
    if (!Number.isInteger(parsed) || parsed < 2) {
      throw new Error(`--min-runs must be an integer >= 2, got "${values["min-runs"]}"`);
    }
    minRuns = parsed;
  }

  const flakyThreshold = parseRateOption(values["flaky-threshold"], 0.15, "--flaky-threshold");
  const highFlakyThreshold = parseRateOption(
    values["high-flaky-threshold"],
    0.35,
    "--high-flaky-threshold",
  );
  if (highFlakyThreshold < flakyThreshold) {
    throw new Error(
      `--high-flaky-threshold (${highFlakyThreshold}) cannot be below --flaky-threshold (${flakyThreshold})`,
    );
  }

  const rawFormat = values.format.trim().toLowerCase();
  let format: AuditFlakyOutputFormat;
  if (rawFormat === "text") format = "text";
  else if (rawFormat === "md" || rawFormat === "markdown") format = "markdown";
  else if (rawFormat === "json") format = "json";
  else throw new Error(`invalid --format "${values.format}" (expected text, md, markdown, or json)`);

  return {
    targets: positionals,
    fixture: values.fixture,
    model: values.model,
    condition,
    minRuns,
    flakyThreshold,
    highFlakyThreshold,
    failOnFlaky: values["fail-on-flaky"],
    format,
    outPath: values.out,
    testDir: values["test-dir"] ? resolve(values["test-dir"]) : DEFAULT_TEST_DIR,
    help: values.help,
  };
}

export async function runAuditFlakyCli(argv: string[]): Promise<number> {
  let opts: AuditFlakyCliOptions;
  try {
    opts = parseAuditFlakyCliArgs(argv);
  } catch (err) {
    console.error(`audit-flaky error: ${err instanceof Error ? err.message : String(err)}`);
    console.error(`\n${AUDIT_FLAKY_USAGE}`);
    return AUDIT_FLAKY_EXIT.USAGE_ERROR;
  }

  if (opts.help) {
    console.log(AUDIT_FLAKY_USAGE);
    return AUDIT_FLAKY_EXIT.OK;
  }

  let report: AuditFlakyReport;
  try {
    const snapshots = loadHistorySnapshots(opts.targets, process.cwd(), opts.testDir);
    if (snapshots.length === 0) {
      throw new Error("no saved JSONL run artifacts found in the specified target(s)");
    }
    const profiles = buildGradingProfileMap(opts.testDir);
    report = analyzeChronologicalFlakiness(snapshots, {
      fixture: opts.fixture,
      model: opts.model,
      condition: opts.condition,
      minRuns: opts.minRuns,
      flakyThreshold: opts.flakyThreshold,
      highFlakyThreshold: opts.highFlakyThreshold,
      profiles,
    });
  } catch (err) {
    console.error(`audit-flaky error: ${err instanceof Error ? err.message : String(err)}`);
    return AUDIT_FLAKY_EXIT.USAGE_ERROR;
  }

  const output =
    opts.format === "json"
      ? formatAuditFlakyJson(report)
      : opts.format === "markdown"
        ? formatAuditFlakyMarkdown(report)
        : formatAuditFlakyText(report);

  if (opts.outPath) {
    const outResolved = resolve(opts.outPath);
    mkdirSync(dirname(outResolved), { recursive: true });
    writeFileSync(outResolved, `${output}\n`, "utf8");
  } else {
    console.log(output);
  }

  if (opts.failOnFlaky && report.summary.flakySeriesCount > 0) {
    return AUDIT_FLAKY_EXIT.FLAKY_DETECTED;
  }
  return AUDIT_FLAKY_EXIT.OK;
}

if (import.meta.main) {
  process.exit(await runAuditFlakyCli(Bun.argv.slice(2)));
}
