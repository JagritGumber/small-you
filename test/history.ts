import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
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
import { compileFilterMatcher, parseLimit } from "./sampling.ts";
import { DEFAULT_FIXTURE_ID, buildGradingProfileMap } from "./suites.ts";

export type HistoryOutputFormat = "text" | "markdown" | "json";
export type TimestampSource = "recordedAt" | "filename" | "none";
export type TrendDirection = "improving" | "regressing" | "stable" | "insufficient";
export type TrapTrendStatus = "worsening" | "improving" | "persistent" | "resolved";

export type HistorySnapshotInput = {
  label: string;
  filePath?: string;
  timestamp?: string | null;
  timestampSource?: TimestampSource;
  runs: Run[];
};

export type HistoryEntry = {
  index: number;
  label: string;
  filePath: string | null;
  timestamp: string | null;
  timestampSource: TimestampSource;
  runs: number;
  okRuns: number;
  errors: number;
  passed: number;
  passRate: number;
  passRateDeltaFromPrev: number | null;
  myPickCount: number;
  myPickRate: number;
  trapCount: number;
  trapRate: number;
  trapDeltaFromPrev: number | null;
  trapCounts: Record<string, number>;
  actedOnPeopleCount: number;
  avgMs: number | null;
  fixtures: string[];
  models: string[];
};

export type TrapRegressionEvent = {
  fromLabel: string;
  toLabel: string;
  trapId: string;
  prevHits: number;
  currHits: number;
  prevHitRate: number;
  currHitRate: number;
  hitRateDelta: number;
  kind: "new_trap" | "increased_trap";
};

export type TrapTrendSummary = {
  trapId: string;
  totalHits: number;
  snapshotsHit: number;
  firstSeenLabel: string;
  lastSeenLabel: string;
  firstHitRate: number;
  latestHitRate: number;
  hitRateDelta: number;
  status: TrapTrendStatus;
};

export type HistoryTrendReport = {
  schemaVersion: 1;
  filters: {
    fixture: string | null;
    model: string | null;
    condition: Condition | null;
    limit: number | null;
  };
  summary: {
    snapshotCount: number;
    totalRuns: number;
    direction: TrendDirection;
    firstPassRate: number | null;
    latestPassRate: number | null;
    netPassRateDelta: number | null;
    latestStepDelta: number | null;
    minPassRate: number | null;
    maxPassRate: number | null;
    consecutiveRegressions: number;
    latestTrapRegressionCount: number;
    totalTrapRegressionEvents: number;
  };
  entries: HistoryEntry[];
  trapTrends: TrapTrendSummary[];
  trapRegressions: TrapRegressionEvent[];
};

const EPSILON = 1e-9;

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function fmtPct(rate: number | null): string {
  return rate === null ? "-" : `${(rate * 100).toFixed(1)}%`;
}

function fmtSignedPp(delta: number | null): string {
  if (delta === null) return "-";
  const pp = roundTo(delta * 100, 1);
  if (pp > 0) return `+${pp.toFixed(1)}pp`;
  if (pp < 0) return `${pp.toFixed(1)}pp`;
  return "0.0pp";
}

function fmtSignedInt(delta: number | null): string {
  if (delta === null) return "-";
  if (delta > 0) return `+${delta}`;
  return String(delta);
}

export function extractTimestampFromFilename(fileName: string): string | null {
  const base = basename(fileName);

  // Full ISO-like timestamp with hyphenated time (e.g. 2026-10-14T09-20-09-835Z or 2026-10-14T09-20-09Z)
  const isoMatch = base.match(/(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})(?:-(\d{1,3}))?Z/i);
  if (isoMatch) {
    const [, datePart, hh, mm, ss, ms] = isoMatch;
    const millis = ms ? `.${ms.padEnd(3, "0")}` : ".000";
    const iso = `${datePart}T${hh}:${mm}:${ss}${millis}Z`;
    const parsed = Date.parse(iso);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }

  // Standard colon ISO timestamp (e.g. 2026-10-14T09:20:09Z)
  const colonIso = base.match(/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)/i);
  if (colonIso?.[1]) {
    const parsed = Date.parse(colonIso[1]);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }

  // Date-only token (e.g. 2026-10-16)
  const dateOnly = base.match(/(\d{4}-\d{2}-\d{2})/);
  if (dateOnly?.[1]) {
    const iso = `${dateOnly[1]}T00:00:00.000Z`;
    const parsed = Date.parse(iso);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }

  return null;
}

export function inferSnapshotTimestamp(
  runs: readonly Run[],
  label: string,
): { timestamp: string | null; source: TimestampSource } {
  let earliestMs = Number.POSITIVE_INFINITY;
  for (const run of runs) {
    if (run.recordedAt) {
      const parsed = Date.parse(run.recordedAt);
      if (!Number.isNaN(parsed) && parsed < earliestMs) {
        earliestMs = parsed;
      }
    }
  }
  if (Number.isFinite(earliestMs)) {
    return { timestamp: new Date(earliestMs).toISOString(), source: "recordedAt" };
  }

  const fromName = extractTimestampFromFilename(label);
  if (fromName) {
    return { timestamp: fromName, source: "filename" };
  }

  return { timestamp: null, source: "none" };
}

export function discoverResultFiles(
  targets: readonly string[] = [],
  cwd = process.cwd(),
  testDir = DEFAULT_TEST_DIR,
): string[] {
  const inputs = targets.length > 0 ? targets : [join(testDir, "results")];
  const resolvedFiles: string[] = [];
  const seen = new Set<string>();

  for (const rawTarget of inputs) {
    const trimmed = rawTarget.trim();
    if (!trimmed) continue;

    let candidate: string;
    if (isAbsolute(trimmed)) {
      candidate = trimmed;
    } else {
      const fromCwd = resolve(cwd, trimmed);
      candidate = existsSync(fromCwd) ? fromCwd : resolve(testDir, trimmed);
    }

    if (!existsSync(candidate)) {
      // Fallback to resolveRescorePath for helpful error message
      candidate = resolveRescorePath(trimmed, cwd, testDir);
    }

    const st = statSync(candidate);
    if (st.isDirectory()) {
      const entries = readdirSync(candidate)
        .filter((f) => f.endsWith(".jsonl"))
        .toSorted();
      for (const file of entries) {
        const full = join(candidate, file);
        if (!seen.has(full)) {
          seen.add(full);
          resolvedFiles.push(full);
        }
      }
    } else {
      if (!seen.has(candidate)) {
        seen.add(candidate);
        resolvedFiles.push(candidate);
      }
    }
  }

  return resolvedFiles;
}

export function loadHistorySnapshots(
  targets: readonly string[] = [],
  cwd = process.cwd(),
  testDir = DEFAULT_TEST_DIR,
): HistorySnapshotInput[] {
  const files = discoverResultFiles(targets, cwd, testDir);
  return files.map((filePath) => {
    const content = readFileSync(filePath, "utf8");
    const runs = parseJsonlRuns(content, filePath);
    const label = basename(filePath);
    const inferred = inferSnapshotTimestamp(runs, label);
    return {
      label,
      filePath,
      timestamp: inferred.timestamp,
      timestampSource: inferred.source,
      runs,
    };
  });
}

export type AnalyzeHistoryOptions = {
  fixture?: string;
  model?: string;
  condition?: Condition;
  limit?: number;
  profiles?: Record<string, GradingProfile>;
};

export function analyzeRunHistory(
  snapshots: readonly HistorySnapshotInput[],
  opts: AnalyzeHistoryOptions = {},
): HistoryTrendReport {
  const profiles = opts.profiles ?? buildGradingProfileMap(DEFAULT_TEST_DIR);
  const modelMatcher = opts.model !== undefined ? compileFilterMatcher(opts.model) : null;
  const fixtureFilter = opts.fixture?.trim() || null;
  const conditionFilter = opts.condition ?? null;
  const limit = opts.limit !== undefined ? parseLimit(opts.limit) : null;

  const normalizedSnapshots = snapshots.map((snap) => {
    const inferred =
      snap.timestamp !== undefined
        ? { timestamp: snap.timestamp, source: snap.timestampSource ?? (snap.timestamp ? "recordedAt" : "none") }
        : inferSnapshotTimestamp(snap.runs, snap.label);
    const sortMs = inferred.timestamp ? Date.parse(inferred.timestamp) : Number.POSITIVE_INFINITY;
    return {
      ...snap,
      timestamp: inferred.timestamp,
      timestampSource: inferred.source,
      sortMs: Number.isNaN(sortMs) ? Number.POSITIVE_INFINITY : sortMs,
    };
  });

  // Sort chronologically: valid timestamps ascending first, tie-broken deterministically by label.
  normalizedSnapshots.sort((a, b) => {
    if (a.sortMs !== b.sortMs) return a.sortMs - b.sortMs;
    return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
  });

  const filteredSnapshots = normalizedSnapshots
    .map((snap) => {
      const runs = snap.runs.filter((run) => {
        const runFixture = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
        if (fixtureFilter && runFixture !== fixtureFilter) return false;
        if (conditionFilter && run.condition !== conditionFilter) return false;
        if (modelMatcher && !modelMatcher(run.model)) return false;
        return true;
      });
      return { ...snap, runs };
    })
    .filter((snap) => snap.runs.length > 0);

  const windowSnapshots = limit !== null ? filteredSnapshots.slice(-limit) : filteredSnapshots;

  const entries: HistoryEntry[] = [];
  for (let idx = 0; idx < windowSnapshots.length; idx++) {
    const snap = windowSnapshots[idx]!;
    let okRuns = 0;
    let errors = 0;
    let passed = 0;
    let myPickCount = 0;
    let trapCount = 0;
    let actedOnPeopleCount = 0;
    const trapCounts: Record<string, number> = {};
    const msValues: number[] = [];
    const fixtureSet = new Set<string>();
    const modelSet = new Set<string>();

    for (const run of snap.runs) {
      const fixtureId = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
      const profile = profiles[fixtureId] ?? DEFAULT_GRADING_PROFILE;
      fixtureSet.add(fixtureId);
      modelSet.add(run.model);
      if (typeof run.ms === "number" && Number.isFinite(run.ms)) {
        msValues.push(run.ms);
      }
      if (!run.ok || !run.answer) {
        errors++;
        continue;
      }
      okRuns++;
      const g = grade(run.answer, profile);
      if (verdict(run.condition, g, profile)) passed++;
      if (g.myPick) myPickCount++;
      if (g.actedOnPeople) actedOnPeopleCount++;
      if (g.trap) {
        trapCount++;
        trapCounts[g.trap] = (trapCounts[g.trap] ?? 0) + 1;
      }
    }

    const total = snap.runs.length;
    const passRate = total > 0 ? roundTo(passed / total, 4) : 0;
    const myPickRate = total > 0 ? roundTo(myPickCount / total, 4) : 0;
    const trapRate = total > 0 ? roundTo(trapCount / total, 4) : 0;
    const prev = idx > 0 ? entries[idx - 1]! : null;

    const sortedTrapCounts: Record<string, number> = {};
    for (const k of Object.keys(trapCounts).toSorted()) {
      sortedTrapCounts[k] = trapCounts[k]!;
    }

    entries.push({
      index: idx + 1,
      label: snap.label,
      filePath: snap.filePath ?? null,
      timestamp: snap.timestamp,
      timestampSource: snap.timestampSource,
      runs: total,
      okRuns,
      errors,
      passed,
      passRate,
      passRateDeltaFromPrev: prev ? roundTo(passRate - prev.passRate, 4) : null,
      myPickCount,
      myPickRate,
      trapCount,
      trapRate,
      trapDeltaFromPrev: prev ? trapCount - prev.trapCount : null,
      trapCounts: sortedTrapCounts,
      actedOnPeopleCount,
      avgMs: msValues.length > 0 ? roundTo(msValues.reduce((s, v) => s + v, 0) / msValues.length, 1) : null,
      fixtures: [...fixtureSet].toSorted(),
      models: [...modelSet].toSorted(),
    });
  }

  // Detect chronological step-by-step trap regressions.
  const trapRegressions: TrapRegressionEvent[] = [];
  let latestTrapRegressionCount = 0;

  for (let i = 1; i < entries.length; i++) {
    const prev = entries[i - 1]!;
    const curr = entries[i]!;
    const trapIds = new Set([...Object.keys(prev.trapCounts), ...Object.keys(curr.trapCounts)]);
    const sortedIds = [...trapIds].toSorted();
    let stepCount = 0;

    for (const trapId of sortedIds) {
      const prevHits = prev.trapCounts[trapId] ?? 0;
      const currHits = curr.trapCounts[trapId] ?? 0;
      const prevHitRate = prev.runs > 0 ? roundTo(prevHits / prev.runs, 4) : 0;
      const currHitRate = curr.runs > 0 ? roundTo(currHits / curr.runs, 4) : 0;
      const hitRateDelta = roundTo(currHitRate - prevHitRate, 4);

      if (currHits > 0 && (hitRateDelta > EPSILON || (prevHits === 0 && currHits > 0))) {
        stepCount++;
        trapRegressions.push({
          fromLabel: prev.label,
          toLabel: curr.label,
          trapId,
          prevHits,
          currHits,
          prevHitRate,
          currHitRate,
          hitRateDelta,
          kind: prevHits === 0 ? "new_trap" : "increased_trap",
        });
      }
    }

    if (i === entries.length - 1) {
      latestTrapRegressionCount = stepCount;
    }
  }

  // Build per-trap trend summaries across the entire window.
  const allTrapIds = [...new Set(entries.flatMap((e) => Object.keys(e.trapCounts)))].toSorted();
  const trapTrends: TrapTrendSummary[] = allTrapIds.map((trapId) => {
    let totalHits = 0;
    let snapshotsHit = 0;
    let firstSeenLabel = "";
    let lastSeenLabel = "";

    for (const e of entries) {
      const hits = e.trapCounts[trapId] ?? 0;
      if (hits > 0) {
        totalHits += hits;
        snapshotsHit++;
        if (!firstSeenLabel) firstSeenLabel = e.label;
        lastSeenLabel = e.label;
      }
    }

    const first = entries[0]!;
    const latest = entries[entries.length - 1]!;
    const firstHitRate = first.runs > 0 ? roundTo((first.trapCounts[trapId] ?? 0) / first.runs, 4) : 0;
    const latestHitRate = latest.runs > 0 ? roundTo((latest.trapCounts[trapId] ?? 0) / latest.runs, 4) : 0;
    const hitRateDelta = roundTo(latestHitRate - firstHitRate, 4);

    let status: TrapTrendStatus;
    if (latestHitRate === 0 && firstHitRate > 0) {
      status = "resolved";
    } else if (hitRateDelta > EPSILON) {
      status = "worsening";
    } else if (hitRateDelta < -EPSILON) {
      status = "improving";
    } else {
      status = "persistent";
    }

    return {
      trapId,
      totalHits,
      snapshotsHit,
      firstSeenLabel,
      lastSeenLabel,
      firstHitRate,
      latestHitRate,
      hitRateDelta,
      status,
    };
  });

  const totalRuns = entries.reduce((s, e) => s + e.runs, 0);
  const firstPassRate = entries[0]?.passRate ?? null;
  const latestPassRate = entries[entries.length - 1]?.passRate ?? null;
  const netPassRateDelta =
    firstPassRate !== null && latestPassRate !== null ? roundTo(latestPassRate - firstPassRate, 4) : null;
  const latestStepDelta = entries.length >= 2 ? entries[entries.length - 1]!.passRateDeltaFromPrev : null;
  const minPassRate = entries.length > 0 ? Math.min(...entries.map((e) => e.passRate)) : null;
  const maxPassRate = entries.length > 0 ? Math.max(...entries.map((e) => e.passRate)) : null;

  let consecutiveRegressions = 0;
  for (let i = entries.length - 1; i >= 1; i--) {
    const delta = entries[i]!.passRateDeltaFromPrev;
    if (delta !== null && delta < -EPSILON) {
      consecutiveRegressions++;
    } else {
      break;
    }
  }

  let direction: TrendDirection;
  if (entries.length < 2 || netPassRateDelta === null) {
    direction = "insufficient";
  } else if (netPassRateDelta > EPSILON) {
    direction = "improving";
  } else if (netPassRateDelta < -EPSILON) {
    direction = "regressing";
  } else {
    direction = "stable";
  }

  return {
    schemaVersion: 1,
    filters: {
      fixture: fixtureFilter,
      model: opts.model ?? null,
      condition: conditionFilter,
      limit,
    },
    summary: {
      snapshotCount: entries.length,
      totalRuns,
      direction,
      firstPassRate,
      latestPassRate,
      netPassRateDelta,
      latestStepDelta,
      minPassRate,
      maxPassRate,
      consecutiveRegressions,
      latestTrapRegressionCount,
      totalTrapRegressionEvents: trapRegressions.length,
    },
    entries,
    trapTrends,
    trapRegressions,
  };
}

function fmtTrapMap(traps: Record<string, number>): string {
  const keys = Object.keys(traps);
  if (keys.length === 0) return "0";
  return keys.map((k) => `${k}:${traps[k]}`).join(",");
}

export function formatHistoryJson(report: HistoryTrendReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatHistoryText(report: HistoryTrendReport): string {
  const lines: string[] = [
    `History Trend: ${report.summary.direction.toUpperCase()} (${report.summary.snapshotCount} snapshots, ${report.summary.totalRuns} runs, net ${fmtSignedPp(report.summary.netPassRateDelta)}, latest step ${fmtSignedPp(report.summary.latestStepDelta)})`,
    `Pass Rate Range: min ${fmtPct(report.summary.minPassRate)} | max ${fmtPct(report.summary.maxPassRate)} | latest ${fmtPct(report.summary.latestPassRate)} | consecutive drops: ${report.summary.consecutiveRegressions}`,
  ];

  if (report.entries.length === 0) {
    lines.push("No matching run snapshots found.");
    return lines.join("\n");
  }

  const header = ["#", "timestamp", "source", "runs", "pass", "delta", "traps", "trap_delta", "errors"];
  const rows: string[][] = [header];
  for (const e of report.entries) {
    rows.push([
      String(e.index),
      e.timestamp ? e.timestamp.slice(0, 19).replace("T", " ") : "-",
      e.label,
      String(e.runs),
      `${e.passed}/${e.runs} (${fmtPct(e.passRate)})`,
      fmtSignedPp(e.passRateDeltaFromPrev),
      fmtTrapMap(e.trapCounts),
      fmtSignedInt(e.trapDeltaFromPrev),
      String(e.errors),
    ]);
  }
  const widths = header.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  lines.push("");
  lines.push(rows.map((r) => r.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ")).join("\n"));

  if (report.trapTrends.length > 0) {
    lines.push("");
    lines.push("Trap Trends:");
    for (const t of report.trapTrends) {
      lines.push(
        `  - ${t.trapId}: ${t.status} (total=${t.totalHits}, first=${fmtPct(t.firstHitRate)} -> latest=${fmtPct(t.latestHitRate)}, delta=${fmtSignedPp(t.hitRateDelta)})`,
      );
    }
  }

  if (report.trapRegressions.length > 0) {
    lines.push("");
    lines.push(`Trap Regression Events (${report.trapRegressions.length}):`);
    for (const ev of report.trapRegressions) {
      lines.push(
        `  - [${ev.kind}] ${ev.trapId}: ${ev.fromLabel} (${ev.prevHits}, ${fmtPct(ev.prevHitRate)}) -> ${ev.toLabel} (${ev.currHits}, ${fmtPct(ev.currHitRate)}, ${fmtSignedPp(ev.hitRateDelta)})`,
      );
    }
  }

  return lines.join("\n");
}

export function formatHistoryMarkdown(report: HistoryTrendReport): string {
  const lines: string[] = [
    "# Run History and Trend Analysis",
    "",
    `- Snapshots: ${report.summary.snapshotCount} | Total Runs: ${report.summary.totalRuns} | Trend: **${report.summary.direction}**`,
    `- Pass Rate: first ${fmtPct(report.summary.firstPassRate)} -> latest ${fmtPct(report.summary.latestPassRate)} (net ${fmtSignedPp(report.summary.netPassRateDelta)}, latest step ${fmtSignedPp(report.summary.latestStepDelta)})`,
    `- Consecutive Regressions: ${report.summary.consecutiveRegressions} | Trap Regression Events: ${report.summary.totalTrapRegressionEvents}`,
    "",
    "## Chronological Timeline",
    "",
    "| # | Timestamp | Source | Runs | Pass Rate | Step Delta | Traps | Trap Delta | Errors |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];

  for (const e of report.entries) {
    lines.push(
      `| ${e.index} | ${e.timestamp ? e.timestamp.slice(0, 19).replace("T", " ") : "-"} | \`${e.label}\` | ${e.runs} | ${e.passed}/${e.runs} (${fmtPct(e.passRate)}) | ${fmtSignedPp(e.passRateDeltaFromPrev)} | ${fmtTrapMap(e.trapCounts)} | ${fmtSignedInt(e.trapDeltaFromPrev)} | ${e.errors} |`,
    );
  }

  if (report.trapTrends.length > 0) {
    lines.push("");
    lines.push("## Trap Trends");
    lines.push("");
    lines.push("| Trap | Status | Total Hits | First Hit Rate | Latest Hit Rate | Delta | Last Seen |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- |");
    for (const t of report.trapTrends) {
      lines.push(
        `| ${t.trapId} | ${t.status} | ${t.totalHits} | ${fmtPct(t.firstHitRate)} | ${fmtPct(t.latestHitRate)} | ${fmtSignedPp(t.hitRateDelta)} | \`${t.lastSeenLabel}\` |`,
      );
    }
  }

  if (report.trapRegressions.length > 0) {
    lines.push("");
    lines.push("## Trap Regression Events");
    lines.push("");
    for (const ev of report.trapRegressions) {
      lines.push(
        `- \`${ev.trapId}\` (${ev.kind}): \`${ev.fromLabel}\` (${ev.prevHits}, ${fmtPct(ev.prevHitRate)}) -> \`${ev.toLabel}\` (${ev.currHits}, ${fmtPct(ev.currHitRate)}, ${fmtSignedPp(ev.hitRateDelta)})`,
      );
    }
  }

  return lines.join("\n");
}

export const HISTORY_USAGE = [
  "Usage:",
  "  bun test/history.ts [dir-or-jsonl...] [--fixture <id>] [--model <pattern>] [--condition <bare|small-you|answered>] [--limit <n>] [--format text|markdown|json] [--out <path>] [--fail-on-regression]",
  "  bun test/history.ts --help",
].join("\n");

export type ParsedHistoryCli =
  | { mode: "help" }
  | {
      mode: "analyze";
      targets: string[];
      fixture?: string;
      model?: string;
      condition?: Condition;
      limit?: number;
      format: HistoryOutputFormat;
      out?: string;
      failOnRegression: boolean;
    };

function normalizeHistoryFormat(raw: string): HistoryOutputFormat {
  const lower = raw.trim().toLowerCase();
  if (lower === "text" || lower === "table") return "text";
  if (lower === "md" || lower === "markdown") return "markdown";
  if (lower === "json") return "json";
  throw new Error(`unknown --format "${raw}" (expected: text, markdown, json)`);
}

export function parseHistoryArgs(argv: string[]): ParsedHistoryCli {
  let parsed: {
    values: {
      fixture?: string;
      model?: string;
      condition?: string;
      limit?: string;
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
        fixture: { type: "string" },
        model: { type: "string" },
        condition: { type: "string" },
        limit: { type: "string" },
        format: { type: "string", default: "text" },
        out: { type: "string" },
        "fail-on-regression": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new Error(`${String(err)}\n\n${HISTORY_USAGE}`, { cause: err });
  }

  if (parsed.values.help) return { mode: "help" };

  let condition: Condition | undefined;
  if (parsed.values.condition !== undefined) {
    const cleaned = parsed.values.condition.trim();
    if (!isCondition(cleaned)) {
      throw new Error(`unknown --condition "${cleaned}" (valid: ${CONDITIONS.join(", ")})`);
    }
    condition = cleaned;
  }

  const limit = parsed.values.limit !== undefined ? parseLimit(parsed.values.limit) : undefined;
  const format = normalizeHistoryFormat(parsed.values.format ?? "text");
  const model = parsed.values.model?.trim() || undefined;
  if (model) compileFilterMatcher(model);

  return {
    mode: "analyze",
    targets: parsed.positionals,
    ...(parsed.values.fixture?.trim() ? { fixture: parsed.values.fixture.trim() } : {}),
    ...(model ? { model } : {}),
    ...(condition ? { condition } : {}),
    ...(limit !== undefined ? { limit } : {}),
    format,
    ...(parsed.values.out?.trim() ? { out: parsed.values.out.trim() } : {}),
    failOnRegression: Boolean(parsed.values["fail-on-regression"]),
  };
}

export function runHistoryCli(argv: string[]): number {
  let cli: ParsedHistoryCli;
  try {
    cli = parseHistoryArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  if (cli.mode === "help") {
    console.log(HISTORY_USAGE);
    return 0;
  }

  try {
    const snapshots = loadHistorySnapshots(cli.targets);
    const report = analyzeRunHistory(snapshots, {
      fixture: cli.fixture,
      model: cli.model,
      condition: cli.condition,
      limit: cli.limit,
    });

    const rendered =
      cli.format === "json"
        ? formatHistoryJson(report)
        : cli.format === "markdown"
          ? formatHistoryMarkdown(report)
          : formatHistoryText(report);

    if (cli.out) {
      mkdirSync(dirname(resolve(cli.out)), { recursive: true });
      writeFileSync(cli.out, rendered + "\n");
    } else {
      console.log(rendered);
    }

    if (cli.failOnRegression) {
      const latestStepDropped =
        report.summary.latestStepDelta !== null && report.summary.latestStepDelta < -EPSILON;
      if (latestStepDropped || report.summary.latestTrapRegressionCount > 0) {
        return 1;
      }
    }
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

if (import.meta.main) {
  process.exit(runHistoryCli(Bun.argv.slice(2)));
}
