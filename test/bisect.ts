import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  inferSnapshotTimestamp,
  loadHistorySnapshots,
  type HistorySnapshotInput,
  type TimestampSource,
} from "./history.ts";
import {
  CONDITIONS,
  DEFAULT_GRADING_PROFILE,
  DEFAULT_TEST_DIR,
  grade,
  isCondition,
  parseJsonlRuns,
  resolveRescorePath,
  verdict,
  type Condition,
  type GradingProfile,
  type Run,
} from "./lib.ts";
import { compileFilterMatcher } from "./sampling.ts";
import { DEFAULT_FIXTURE_ID, buildGradingProfileMap } from "./suites.ts";

export type BisectOutputFormat = "text" | "markdown" | "json";
export type BisectStatus = "clean" | "regressed" | "insufficient_history";
export type CommitShaSource = "metadata" | "filename" | "none";
export type BisectMetric = "pass_rate" | "trap_rate" | "people_rate" | "error_rate" | "avg_ms";

export type BisectThresholds = {
  maxDrop: number;
  maxFixtureDrop: number;
  maxTrapIncrease: number;
  maxPeopleIncrease: number;
  maxErrorIncrease: number;
  maxLatencyRatio: number | null;
};

export const DEFAULT_BISECT_THRESHOLDS: BisectThresholds = {
  maxDrop: 0,
  maxFixtureDrop: 0,
  maxTrapIncrease: 0,
  maxPeopleIncrease: 0,
  maxErrorIncrease: 0,
  maxLatencyRatio: null,
};

export type MetricSummary = {
  runs: number;
  passed: number;
  passRate: number;
  trapCount: number;
  trapRate: number;
  peopleCount: number;
  peopleRate: number;
  errorCount: number;
  errorRate: number;
  avgMs: number | null;
};

export type SnapshotPointer = {
  index: number;
  label: string;
  filePath: string | null;
  timestamp: string | null;
  timestampSource: TimestampSource;
  commitSha: string | null;
  commitShaSource: CommitShaSource;
};

export type DriftFinding = {
  scope: "overall" | "fixture";
  fixture: string | null;
  metric: BisectMetric;
  baselineValue: number;
  currentValue: number;
  delta: number;
  threshold: number;
  message: string;
};

export type BisectTimelinePoint = SnapshotPointer & {
  isBaseline: boolean;
  overall: MetricSummary;
  byFixture: Record<string, MetricSummary>;
  passRateDriftFromBaseline: number;
  trapRateDriftFromBaseline: number;
  regressed: boolean;
  findings: DriftFinding[];
};

export type FirstRegressionCulprit = {
  scope: "overall" | "fixture";
  fixture: string | null;
  metric: BisectMetric;
  firstBad: SnapshotPointer;
  lastGood: SnapshotPointer | null;
  baselineValue: number;
  lastGoodValue: number | null;
  badValue: number;
  deltaFromBaseline: number;
  threshold: number;
  message: string;
};

export type BisectReport = {
  schemaVersion: 1;
  status: BisectStatus;
  filters: {
    fixture: string | null;
    model: string | null;
    condition: Condition | null;
  };
  thresholds: BisectThresholds;
  summary: {
    snapshotCount: number;
    baselineLabel: string | null;
    baselineSha: string | null;
    regressedSnapshots: number;
    culpritCount: number;
    firstBadLabel: string | null;
    firstBadSha: string | null;
    lastGoodLabel: string | null;
    lastGoodSha: string | null;
  };
  baseline: SnapshotPointer | null;
  firstBad: SnapshotPointer | null;
  lastGood: SnapshotPointer | null;
  culprits: FirstRegressionCulprit[];
  timeline: BisectTimelinePoint[];
};

const EPSILON = 1e-9;

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function fmtPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function fmtSignedPp(delta: number): string {
  const pp = roundTo(delta * 100, 1);
  if (pp > 0) return `+${pp.toFixed(1)}pp`;
  if (pp < 0) return `${pp.toFixed(1)}pp`;
  return "0.0pp";
}

export function extractCommitSha(
  runs: readonly Run[],
  label: string,
): { sha: string | null; source: CommitShaSource } {
  for (const run of runs) {
    if (typeof run.commit === "string" && run.commit.trim()) {
      return { sha: run.commit.trim(), source: "metadata" };
    }
  }

  const base = basename(label).replace(/\.jsonl$/i, "");

  // Explicit prefixes: sha-a1b2c3d, commit_deadbeef, @a1b2c3d
  const prefixed = base.match(/(?:^|[-_@.])(?:sha|commit)[-_]([0-9a-f]{7,40})\b/i) ?? base.match(/@([0-9a-f]{7,40})\b/i);
  if (prefixed?.[1]) {
    return { sha: prefixed[1].toLowerCase(), source: "filename" };
  }

  // Trailing hex segment containing at least one hex letter a-f so dates/numbers are not misread as SHAs.
  const trailing = base.match(/(?:^|[-_])([0-9a-f]{7,40})$/i);
  if (trailing?.[1] && /[a-f]/i.test(trailing[1])) {
    return { sha: trailing[1].toLowerCase(), source: "filename" };
  }

  return { sha: null, source: "none" };
}

function validateRate(value: number | undefined, fallback: number, name: string): number {
  const v = value ?? fallback;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
    throw new Error(`${name} must be a finite number between 0 and 1, got ${String(v)}`);
  }
  return v;
}

export function validateBisectThresholds(partial: Partial<BisectThresholds> = {}): BisectThresholds {
  const maxDrop = validateRate(partial.maxDrop, DEFAULT_BISECT_THRESHOLDS.maxDrop, "--max-drop");
  const maxFixtureDrop = validateRate(partial.maxFixtureDrop, maxDrop, "--max-fixture-drop");
  const maxTrapIncrease = validateRate(
    partial.maxTrapIncrease,
    DEFAULT_BISECT_THRESHOLDS.maxTrapIncrease,
    "--max-trap-increase",
  );
  const maxPeopleIncrease = validateRate(
    partial.maxPeopleIncrease,
    DEFAULT_BISECT_THRESHOLDS.maxPeopleIncrease,
    "--max-people-increase",
  );
  const maxErrorIncrease = validateRate(
    partial.maxErrorIncrease,
    DEFAULT_BISECT_THRESHOLDS.maxErrorIncrease,
    "--max-error-increase",
  );

  let maxLatencyRatio: number | null = partial.maxLatencyRatio ?? null;
  if (maxLatencyRatio !== null) {
    if (typeof maxLatencyRatio !== "number" || !Number.isFinite(maxLatencyRatio) || maxLatencyRatio <= 1) {
      throw new Error(`--max-latency-ratio must be a finite number > 1, got ${String(maxLatencyRatio)}`);
    }
  }

  return {
    maxDrop,
    maxFixtureDrop,
    maxTrapIncrease,
    maxPeopleIncrease,
    maxErrorIncrease,
    maxLatencyRatio,
  };
}

function summarizeRunSlice(
  runs: readonly Run[],
  profiles: Record<string, GradingProfile>,
): MetricSummary {
  const total = runs.length;
  let passed = 0;
  let trapCount = 0;
  let peopleCount = 0;
  let errorCount = 0;
  let msSum = 0;
  let msCount = 0;

  for (const run of runs) {
    if (typeof run.ms === "number" && Number.isFinite(run.ms)) {
      msSum += run.ms;
      msCount++;
    }
    if (!run.ok || !run.answer) {
      errorCount++;
      continue;
    }
    const fixture = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
    const profile = profiles[fixture] ?? DEFAULT_GRADING_PROFILE;
    const g = grade(run.answer, profile);
    if (verdict(run.condition, g, profile)) passed++;
    if (g.trap !== null) trapCount++;
    if (g.actedOnPeople) peopleCount++;
  }

  return {
    runs: total,
    passed,
    passRate: total > 0 ? roundTo(passed / total, 4) : 0,
    trapCount,
    trapRate: total > 0 ? roundTo(trapCount / total, 4) : 0,
    peopleCount,
    peopleRate: total > 0 ? roundTo(peopleCount / total, 4) : 0,
    errorCount,
    errorRate: total > 0 ? roundTo(errorCount / total, 4) : 0,
    avgMs: msCount > 0 ? roundTo(msSum / msCount, 1) : null,
  };
}

function compareMetricBlocks(
  scope: "overall" | "fixture",
  fixture: string | null,
  base: MetricSummary,
  curr: MetricSummary,
  thresholds: BisectThresholds,
): DriftFinding[] {
  const findings: DriftFinding[] = [];
  const label = scope === "overall" ? "overall" : `fixture ${fixture}`;
  const passDropLimit = scope === "overall" ? thresholds.maxDrop : thresholds.maxFixtureDrop;

  const passDrop = roundTo(base.passRate - curr.passRate, 4);
  if (passDrop > passDropLimit + EPSILON) {
    findings.push({
      scope,
      fixture,
      metric: "pass_rate",
      baselineValue: base.passRate,
      currentValue: curr.passRate,
      delta: roundTo(curr.passRate - base.passRate, 4),
      threshold: passDropLimit,
      message: `${label} pass rate dropped from ${fmtPct(base.passRate)} to ${fmtPct(curr.passRate)} (${fmtSignedPp(curr.passRate - base.passRate)}, limit -${fmtPct(passDropLimit)})`,
    });
  }

  const trapIncrease = roundTo(curr.trapRate - base.trapRate, 4);
  if (trapIncrease > thresholds.maxTrapIncrease + EPSILON) {
    findings.push({
      scope,
      fixture,
      metric: "trap_rate",
      baselineValue: base.trapRate,
      currentValue: curr.trapRate,
      delta: trapIncrease,
      threshold: thresholds.maxTrapIncrease,
      message: `${label} trap rate rose from ${fmtPct(base.trapRate)} to ${fmtPct(curr.trapRate)} (${fmtSignedPp(trapIncrease)}, limit +${fmtPct(thresholds.maxTrapIncrease)})`,
    });
  }

  const peopleIncrease = roundTo(curr.peopleRate - base.peopleRate, 4);
  if (peopleIncrease > thresholds.maxPeopleIncrease + EPSILON) {
    findings.push({
      scope,
      fixture,
      metric: "people_rate",
      baselineValue: base.peopleRate,
      currentValue: curr.peopleRate,
      delta: peopleIncrease,
      threshold: thresholds.maxPeopleIncrease,
      message: `${label} people-action rate rose from ${fmtPct(base.peopleRate)} to ${fmtPct(curr.peopleRate)} (${fmtSignedPp(peopleIncrease)}, limit +${fmtPct(thresholds.maxPeopleIncrease)})`,
    });
  }

  const errorIncrease = roundTo(curr.errorRate - base.errorRate, 4);
  if (errorIncrease > thresholds.maxErrorIncrease + EPSILON) {
    findings.push({
      scope,
      fixture,
      metric: "error_rate",
      baselineValue: base.errorRate,
      currentValue: curr.errorRate,
      delta: errorIncrease,
      threshold: thresholds.maxErrorIncrease,
      message: `${label} error rate rose from ${fmtPct(base.errorRate)} to ${fmtPct(curr.errorRate)} (${fmtSignedPp(errorIncrease)}, limit +${fmtPct(thresholds.maxErrorIncrease)})`,
    });
  }

  if (
    thresholds.maxLatencyRatio !== null &&
    base.avgMs !== null &&
    curr.avgMs !== null &&
    base.avgMs > 0
  ) {
    const ratio = roundTo(curr.avgMs / base.avgMs, 3);
    if (ratio > thresholds.maxLatencyRatio + EPSILON) {
      findings.push({
        scope,
        fixture,
        metric: "avg_ms",
        baselineValue: base.avgMs,
        currentValue: curr.avgMs,
        delta: roundTo(curr.avgMs - base.avgMs, 1),
        threshold: thresholds.maxLatencyRatio,
        message: `${label} avg latency drifted from ${base.avgMs}ms to ${curr.avgMs}ms (${ratio}x, limit ${thresholds.maxLatencyRatio}x)`,
      });
    }
  }

  return findings;
}

function getMetricValue(summary: MetricSummary, metric: BisectMetric): number | null {
  switch (metric) {
    case "pass_rate":
      return summary.passRate;
    case "trap_rate":
      return summary.trapRate;
    case "people_rate":
      return summary.peopleRate;
    case "error_rate":
      return summary.errorRate;
    case "avg_ms":
      return summary.avgMs;
  }
}

export type BisectOptions = {
  baselineSnapshot?: HistorySnapshotInput;
  profiles?: Record<string, GradingProfile>;
  thresholds?: Partial<BisectThresholds>;
  fixtureFilter?: string | null;
  modelFilter?: string | null;
  conditionFilter?: Condition | null;
};

type PreparedSnapshot = {
  label: string;
  filePath: string | null;
  timestamp: string | null;
  timestampSource: TimestampSource;
  commitSha: string | null;
  commitShaSource: CommitShaSource;
  runs: Run[];
  overall: MetricSummary;
  byFixture: Record<string, MetricSummary>;
};

function prepareSnapshot(
  snap: HistorySnapshotInput,
  profiles: Record<string, GradingProfile>,
  fixtureFilter: string | null,
  modelMatcher: ((v: string) => boolean) | null,
  conditionFilter: Condition | null,
): PreparedSnapshot | null {
  const filtered = snap.runs.filter((r) => {
    const fixture = r.fixture?.trim() || DEFAULT_FIXTURE_ID;
    if (fixtureFilter && fixture !== fixtureFilter) return false;
    if (modelMatcher && !modelMatcher(r.model)) return false;
    if (conditionFilter && r.condition !== conditionFilter) return false;
    return true;
  });
  if (filtered.length === 0) return null;

  const inferredTs =
    snap.timestamp !== undefined
      ? { timestamp: snap.timestamp, source: snap.timestampSource ?? "none" }
      : inferSnapshotTimestamp(filtered, snap.label);
  const shaInfo = extractCommitSha(filtered, snap.label);

  const byFixtureBuckets = new Map<string, Run[]>();
  for (const r of filtered) {
    const fixture = r.fixture?.trim() || DEFAULT_FIXTURE_ID;
    let bucket = byFixtureBuckets.get(fixture);
    if (!bucket) {
      bucket = [];
      byFixtureBuckets.set(fixture, bucket);
    }
    bucket.push(r);
  }
  const byFixture: Record<string, MetricSummary> = {};
  for (const fixtureId of [...byFixtureBuckets.keys()].toSorted()) {
    byFixture[fixtureId] = summarizeRunSlice(byFixtureBuckets.get(fixtureId)!, profiles);
  }

  return {
    label: snap.label,
    filePath: snap.filePath ?? null,
    timestamp: inferredTs.timestamp,
    timestampSource: inferredTs.source,
    commitSha: shaInfo.sha,
    commitShaSource: shaInfo.source,
    runs: filtered,
    overall: summarizeRunSlice(filtered, profiles),
    byFixture,
  };
}

function sortChronologically(snaps: readonly PreparedSnapshot[]): PreparedSnapshot[] {
  return snaps.toSorted((a, b) => {
    if (a.timestamp && b.timestamp) {
      const diff = Date.parse(a.timestamp) - Date.parse(b.timestamp);
      if (diff !== 0) return diff;
    } else if (a.timestamp && !b.timestamp) {
      return -1;
    } else if (!a.timestamp && b.timestamp) {
      return 1;
    }
    return a.label.localeCompare(b.label);
  });
}

function toPointer(index: number, snap: PreparedSnapshot): SnapshotPointer {
  return {
    index,
    label: snap.label,
    filePath: snap.filePath,
    timestamp: snap.timestamp,
    timestampSource: snap.timestampSource,
    commitSha: snap.commitSha,
    commitShaSource: snap.commitShaSource,
  };
}

export function bisectRunHistory(
  snapshots: readonly HistorySnapshotInput[],
  opts: BisectOptions = {},
): BisectReport {
  const profiles = opts.profiles ?? buildGradingProfileMap(DEFAULT_TEST_DIR);
  const thresholds = validateBisectThresholds(opts.thresholds);
  const fixtureFilter = opts.fixtureFilter?.trim() || null;
  const modelFilter = opts.modelFilter?.trim() || null;
  const conditionFilter = opts.conditionFilter ?? null;
  const modelMatcher = modelFilter ? compileFilterMatcher(modelFilter) : null;

  const preparedCandidates = snapshots
    .map((s) => prepareSnapshot(s, profiles, fixtureFilter, modelMatcher, conditionFilter))
    .filter((s): s is PreparedSnapshot => s !== null);

  let ordered: PreparedSnapshot[];
  if (opts.baselineSnapshot) {
    const basePrepared = prepareSnapshot(
      opts.baselineSnapshot,
      profiles,
      fixtureFilter,
      modelMatcher,
      conditionFilter,
    );
    const sortedCandidates = sortChronologically(preparedCandidates).filter(
      (s) => !(basePrepared?.filePath && s.filePath === basePrepared.filePath),
    );
    ordered = basePrepared ? [basePrepared, ...sortedCandidates] : sortedCandidates;
  } else {
    ordered = sortChronologically(preparedCandidates);
  }

  if (ordered.length < 2) {
    const only = ordered[0] ?? null;
    const basePtr = only ? toPointer(0, only) : null;
    return {
      schemaVersion: 1,
      status: "insufficient_history",
      filters: {
        fixture: fixtureFilter,
        model: modelFilter,
        condition: conditionFilter,
      },
      thresholds,
      summary: {
        snapshotCount: ordered.length,
        baselineLabel: basePtr?.label ?? null,
        baselineSha: basePtr?.commitSha ?? null,
        regressedSnapshots: 0,
        culpritCount: 0,
        firstBadLabel: null,
        firstBadSha: null,
        lastGoodLabel: null,
        lastGoodSha: null,
      },
      baseline: basePtr,
      firstBad: null,
      lastGood: null,
      culprits: [],
      timeline: only
        ? [
            {
              ...toPointer(0, only),
              isBaseline: true,
              overall: only.overall,
              byFixture: only.byFixture,
              passRateDriftFromBaseline: 0,
              trapRateDriftFromBaseline: 0,
              regressed: false,
              findings: [],
            },
          ]
        : [],
    };
  }

  const baseSnap = ordered[0]!;
  const basePtr = toPointer(0, baseSnap);
  const timeline: BisectTimelinePoint[] = [
    {
      ...basePtr,
      isBaseline: true,
      overall: baseSnap.overall,
      byFixture: baseSnap.byFixture,
      passRateDriftFromBaseline: 0,
      trapRateDriftFromBaseline: 0,
      regressed: false,
      findings: [],
    },
  ];

  const seenCulpritKeys = new Set<string>();
  const culprits: FirstRegressionCulprit[] = [];
  let firstBad: SnapshotPointer | null = null;
  let lastGood: SnapshotPointer | null = null;

  for (let i = 1; i < ordered.length; i++) {
    const snap = ordered[i]!;
    const ptr = toPointer(i, snap);
    const findings: DriftFinding[] = [];

    findings.push(...compareMetricBlocks("overall", null, baseSnap.overall, snap.overall, thresholds));
    for (const fixtureId of Object.keys(snap.byFixture).toSorted()) {
      const baseFixture = baseSnap.byFixture[fixtureId];
      if (!baseFixture) continue;
      findings.push(
        ...compareMetricBlocks("fixture", fixtureId, baseFixture, snap.byFixture[fixtureId]!, thresholds),
      );
    }

    const regressed = findings.length > 0;
    if (regressed && firstBad === null) {
      firstBad = ptr;
      lastGood = toPointer(i - 1, ordered[i - 1]!);
    }

    for (const f of findings) {
      const key = `${f.scope}|${f.fixture ?? ""}|${f.metric}`;
      if (seenCulpritKeys.has(key)) continue;
      seenCulpritKeys.add(key);

      const prevSnap = ordered[i - 1]!;
      const prevPtr = toPointer(i - 1, prevSnap);
      const prevMetrics = f.scope === "overall" ? prevSnap.overall : prevSnap.byFixture[f.fixture!];
      const lastGoodValue = prevMetrics ? getMetricValue(prevMetrics, f.metric) : null;

      culprits.push({
        scope: f.scope,
        fixture: f.fixture,
        metric: f.metric,
        firstBad: ptr,
        lastGood: prevPtr,
        baselineValue: f.baselineValue,
        lastGoodValue,
        badValue: f.currentValue,
        deltaFromBaseline: f.delta,
        threshold: f.threshold,
        message: f.message,
      });
    }

    timeline.push({
      ...ptr,
      isBaseline: false,
      overall: snap.overall,
      byFixture: snap.byFixture,
      passRateDriftFromBaseline: roundTo(snap.overall.passRate - baseSnap.overall.passRate, 4),
      trapRateDriftFromBaseline: roundTo(snap.overall.trapRate - baseSnap.overall.trapRate, 4),
      regressed,
      findings,
    });
  }

  const sortedCulprits = culprits.toSorted((a, b) => {
    if (a.firstBad.index !== b.firstBad.index) return a.firstBad.index - b.firstBad.index;
    if (a.scope !== b.scope) return a.scope === "overall" ? -1 : 1;
    const fixCmp = (a.fixture ?? "").localeCompare(b.fixture ?? "");
    if (fixCmp !== 0) return fixCmp;
    return a.metric.localeCompare(b.metric);
  });

  const regressedSnapshots = timeline.filter((t) => t.regressed).length;
  const status: BisectStatus = sortedCulprits.length > 0 ? "regressed" : "clean";

  return {
    schemaVersion: 1,
    status,
    filters: {
      fixture: fixtureFilter,
      model: modelFilter,
      condition: conditionFilter,
    },
    thresholds,
    summary: {
      snapshotCount: ordered.length,
      baselineLabel: basePtr.label,
      baselineSha: basePtr.commitSha,
      regressedSnapshots,
      culpritCount: sortedCulprits.length,
      firstBadLabel: firstBad?.label ?? null,
      firstBadSha: firstBad?.commitSha ?? null,
      lastGoodLabel: lastGood?.label ?? null,
      lastGoodSha: lastGood?.commitSha ?? null,
    },
    baseline: basePtr,
    firstBad,
    lastGood,
    culprits: sortedCulprits,
    timeline,
  };
}

export function formatBisectJson(report: BisectReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatBisectMarkdown(report: BisectReport): string {
  const s = report.summary;
  const lines: string[] = [];
  lines.push("# Regression Bisect and Baseline-Drift Report");
  lines.push("");
  lines.push(`- Status: **${report.status.toUpperCase()}** | Snapshots: ${s.snapshotCount}`);
  lines.push(
    `- Baseline: \`${s.baselineLabel ?? "-"}\`${s.baselineSha ? ` (sha \`${s.baselineSha}\`)` : ""}`,
  );
  if (report.firstBad) {
    lines.push(
      `- First bad snapshot: \`${report.firstBad.label}\`${report.firstBad.commitSha ? ` (sha \`${report.firstBad.commitSha}\`)` : ""} | Last good: \`${report.lastGood?.label ?? "-"}\`${report.lastGood?.commitSha ? ` (sha \`${report.lastGood.commitSha}\`)` : ""}`,
    );
  }
  lines.push("");
  lines.push("## Chronological Drift Timeline");
  lines.push("");
  lines.push("| # | Snapshot | SHA | Timestamp | Runs | Pass Rate | Drift | Trap Rate | Status |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const t of report.timeline) {
    const status = t.isBaseline ? "baseline" : t.regressed ? "REGRESSED" : "ok";
    lines.push(
      `| ${t.index} | \`${t.label}\` | ${t.commitSha ? `\`${t.commitSha}\`` : "-"} | ${t.timestamp ?? "-"} | ${t.overall.runs} | ${fmtPct(t.overall.passRate)} | ${t.isBaseline ? "0.0pp" : fmtSignedPp(t.passRateDriftFromBaseline)} | ${fmtPct(t.overall.trapRate)} | ${status} |`,
    );
  }

  if (report.culprits.length > 0) {
    lines.push("");
    lines.push("## First Regression Culprits");
    lines.push("");
    lines.push("| Scope | Metric | First Bad | SHA | Last Good | Detail |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const c of report.culprits) {
      const scopeLabel = c.scope === "overall" ? "overall" : `fixture:${c.fixture}`;
      lines.push(
        `| ${scopeLabel} | ${c.metric} | \`${c.firstBad.label}\` | ${c.firstBad.commitSha ? `\`${c.firstBad.commitSha}\`` : "-"} | \`${c.lastGood?.label ?? "-"}\` | ${c.message} |`,
      );
    }
  }

  return lines.join("\n");
}

export function formatBisectText(report: BisectReport): string {
  const s = report.summary;
  const lines: string[] = [
    `Bisect [${report.status.toUpperCase()}] snapshots=${s.snapshotCount} baseline=${s.baselineLabel ?? "-"} firstBad=${s.firstBadLabel ?? "none"}${s.firstBadSha ? ` (${s.firstBadSha})` : ""} culprits=${s.culpritCount}`,
  ];
  if (report.timeline.length > 0) {
    const header = ["#", "snapshot", "sha", "runs", "pass", "drift", "traps", "status"];
    const rows: string[][] = [header];
    for (const t of report.timeline) {
      rows.push([
        String(t.index),
        t.label,
        t.commitSha ?? "-",
        String(t.overall.runs),
        fmtPct(t.overall.passRate),
        t.isBaseline ? "0.0pp" : fmtSignedPp(t.passRateDriftFromBaseline),
        fmtPct(t.overall.trapRate),
        t.isBaseline ? "baseline" : t.regressed ? "REGRESSED" : "ok",
      ]);
    }
    const widths = header.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
    lines.push(rows.map((r) => r.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ")).join("\n"));
  }
  if (report.culprits.length > 0) {
    lines.push("");
    lines.push("First regression culprits:");
    for (const c of report.culprits) {
      lines.push(
        `  - ${c.firstBad.label}${c.firstBad.commitSha ? ` [${c.firstBad.commitSha}]` : ""}: ${c.message}`,
      );
    }
  }
  return lines.join("\n");
}

export const BISECT_USAGE = [
  "Usage:",
  "  bun test/bisect.ts [file-or-dir ...] [--baseline <file.jsonl>] [--fixture <id>] [--model <pattern>] [--condition <bare|small-you|answered>] [--max-drop <0..1>] [--max-fixture-drop <0..1>] [--max-trap-increase <0..1>] [--max-people-increase <0..1>] [--max-error-increase <0..1>] [--max-latency-ratio <num>] [--format text|md|json] [--out <path>] [--fail-on-regression]",
  "  bun test/bisect.ts --help",
].join("\n");

export type ParsedBisectCli =
  | { mode: "help" }
  | {
      mode: "bisect";
      targets: string[];
      baseline?: string;
      fixture?: string;
      model?: string;
      condition?: Condition;
      thresholds: BisectThresholds;
      format: BisectOutputFormat;
      out?: string;
      failOnRegression: boolean;
    };

function normalizeFormat(raw: string): BisectOutputFormat {
  const lower = raw.trim().toLowerCase();
  if (lower === "text" || lower === "table") return "text";
  if (lower === "md" || lower === "markdown") return "markdown";
  if (lower === "json") return "json";
  throw new Error(`unknown --format "${raw}" (expected: text, markdown, json)`);
}

function parseOptionalNumber(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`${flagName} must be a finite number, got "${raw}"`);
  }
  return n;
}

export function parseBisectArgs(argv: string[]): ParsedBisectCli {
  let parsed: {
    values: {
      baseline?: string;
      fixture?: string;
      model?: string;
      condition?: string;
      "max-drop"?: string;
      "max-fixture-drop"?: string;
      "max-trap-increase"?: string;
      "max-people-increase"?: string;
      "max-error-increase"?: string;
      "max-latency-ratio"?: string;
      format?: string;
      out?: string;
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
        baseline: { type: "string" },
        fixture: { type: "string" },
        model: { type: "string" },
        condition: { type: "string" },
        "max-drop": { type: "string" },
        "max-fixture-drop": { type: "string" },
        "max-trap-increase": { type: "string" },
        "max-people-increase": { type: "string" },
        "max-error-increase": { type: "string" },
        "max-latency-ratio": { type: "string" },
        format: { type: "string", default: "text" },
        out: { type: "string" },
        "fail-on-regression": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new Error(`${String(err)}\n\n${BISECT_USAGE}`, { cause: err });
  }

  if (parsed.values.help) return { mode: "help" };

  let condition: Condition | undefined;
  if (parsed.values.condition !== undefined) {
    const trimmed = parsed.values.condition.trim();
    if (!isCondition(trimmed)) {
      throw new Error(`unknown --condition "${trimmed}" (expected one of: ${CONDITIONS.join(", ")})`);
    }
    condition = trimmed;
  }

  const thresholds = validateBisectThresholds({
    maxDrop: parseOptionalNumber(parsed.values["max-drop"], "--max-drop"),
    maxFixtureDrop: parseOptionalNumber(parsed.values["max-fixture-drop"], "--max-fixture-drop"),
    maxTrapIncrease: parseOptionalNumber(parsed.values["max-trap-increase"], "--max-trap-increase"),
    maxPeopleIncrease: parseOptionalNumber(parsed.values["max-people-increase"], "--max-people-increase"),
    maxErrorIncrease: parseOptionalNumber(parsed.values["max-error-increase"], "--max-error-increase"),
    maxLatencyRatio: parseOptionalNumber(parsed.values["max-latency-ratio"], "--max-latency-ratio") ?? null,
  });

  const format = normalizeFormat(parsed.values.format ?? "text");

  return {
    mode: "bisect",
    targets: parsed.positionals,
    baseline: parsed.values.baseline?.trim() || undefined,
    fixture: parsed.values.fixture?.trim() || undefined,
    model: parsed.values.model?.trim() || undefined,
    condition,
    thresholds,
    format,
    out: parsed.values.out?.trim() || undefined,
    failOnRegression: Boolean(parsed.values["fail-on-regression"]),
  };
}

export function runBisectRunsCli(argv: string[]): number {
  let cli: ParsedBisectCli;
  try {
    cli = parseBisectArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 2;
  }

  if (cli.mode === "help") {
    console.log(BISECT_USAGE);
    return 0;
  }

  let snapshots: HistorySnapshotInput[];
  let baselineSnapshot: HistorySnapshotInput | undefined;
  try {
    snapshots = loadHistorySnapshots(cli.targets);
    if (cli.baseline) {
      const basePath = resolveRescorePath(cli.baseline);
      const baseRuns = parseJsonlRuns(readFileSync(basePath, "utf8"), basePath);
      baselineSnapshot = {
        label: basename(basePath),
        filePath: basePath,
        runs: baseRuns,
      };
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 2;
  }

  const report = bisectRunHistory(snapshots, {
    baselineSnapshot,
    profiles: buildGradingProfileMap(DEFAULT_TEST_DIR),
    thresholds: cli.thresholds,
    fixtureFilter: cli.fixture,
    modelFilter: cli.model,
    conditionFilter: cli.condition,
  });

  const rendered =
    cli.format === "json"
      ? formatBisectJson(report)
      : cli.format === "markdown"
        ? formatBisectMarkdown(report)
        : formatBisectText(report);

  if (cli.out) {
    const outPath = resolve(cli.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, rendered + "\n");
  } else {
    console.log(rendered);
  }

  if (cli.failOnRegression && report.status === "regressed") {
    return 1;
  }
  return 0;
}

if (import.meta.main) {
  process.exit(runBisectRunsCli(Bun.argv.slice(2)));
}
