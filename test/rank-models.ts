#!/usr/bin/env bun
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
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
import {
  summarizeLatency,
  summarizeUsageAndCost,
  type ModelRate,
} from "./metrics.ts";
import { parseRunArtifactContent } from "./pack-runs.ts";
import { compileFilterMatcher } from "./sampling.ts";
import { buildGradingProfileMap, DEFAULT_FIXTURE_ID } from "./suites.ts";

export type RankModelsOutputFormat = "text" | "markdown" | "json";
export type RankModelsGroupBy = "model" | "model-variant";
export type RankModelsSortBy = "pareto" | "accuracy" | "trap-safety" | "cost" | "latency" | "score";

export const RANK_MODELS_EXIT = {
  OK: 0,
  FILTER_FAIL: 1,
  USAGE_ERROR: 2,
} as const;

export type ModelRankingRow = {
  rank: number;
  id: string;
  model: string;
  variant: string | null;
  fixtures: string[];
  conditions: Condition[];
  runs: number;
  okRuns: number;
  errorRuns: number;
  errorRate: number;
  gradedRuns: number;
  passedRuns: number;
  accuracy: number;
  myPickRate: number;
  trapHits: number;
  trapSafety: number;
  peopleViolations: number;
  peopleSafety: number;
  avgCostUsd: number;
  totalCostUsd: number;
  costKnown: boolean;
  p50Ms: number | null;
  p95Ms: number | null;
  meanMs: number | null;
  paretoOptimal: boolean;
  costAccuracyPareto: boolean;
  paretoTier: number;
  dominatedBy: string[];
  compositeScore: number;
};

export type CostAccuracyMatrixCell = {
  id: string;
  model: string;
  variant: string | null;
  accuracy: number;
  trapSafety: number;
  avgCostUsd: number;
  p95Ms: number | null;
  costAccuracyPareto: boolean;
  paretoOptimal: boolean;
  quadrant: "high_acc_low_cost" | "high_acc_high_cost" | "low_acc_low_cost" | "low_acc_high_cost";
};

export type ModelLeaderboardReport = {
  schemaVersion: 1;
  groupBy: RankModelsGroupBy;
  sortBy: RankModelsSortBy;
  sources: string[];
  filters: {
    fixture: string | null;
    condition: Condition | null;
    model: string | null;
    minRuns: number;
    frontierOnly: boolean;
  };
  summary: {
    totalInputRuns: number;
    includedRuns: number;
    candidateCount: number;
    paretoFrontierCount: number;
    costAccuracyFrontierCount: number;
    bestAccuracyId: string | null;
    bestTrapSafetyId: string | null;
    lowestCostId: string | null;
    lowestP95LatencyId: string | null;
    topCompositeId: string | null;
  };
  paretoFrontierIds: string[];
  costAccuracyFrontierIds: string[];
  rankings: ModelRankingRow[];
  costAccuracyMatrix: CostAccuracyMatrixCell[];
};

export type RankModelsOptions = {
  sources?: string[];
  groupBy?: RankModelsGroupBy;
  sortBy?: RankModelsSortBy;
  fixtureFilter?: string;
  conditionFilter?: Condition;
  modelFilter?: string;
  minRuns?: number;
  frontierOnly?: boolean;
  pricing?: Record<string, ModelRate>;
  profiles?: Record<string, GradingProfile>;
  testDir?: string;
};

const EPS = 1e-9;

const CONDITION_ORDER: Record<Condition, number> = {
  bare: 0,
  "small-you": 1,
  answered: 2,
};

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function latencyComparable(ms: number | null): number {
  return ms === null ? Number.POSITIVE_INFINITY : ms;
}

// A dominates B across 4 objectives: maximize accuracy, maximize trapSafety,
// minimize avgCostUsd, minimize p95Ms, with strict improvement on at least one.
function dominates4D(a: ModelRankingRow, b: ModelRankingRow): boolean {
  const latA = latencyComparable(a.p95Ms);
  const latB = latencyComparable(b.p95Ms);

  const noWorse =
    a.accuracy + EPS >= b.accuracy &&
    a.trapSafety + EPS >= b.trapSafety &&
    a.avgCostUsd <= b.avgCostUsd + EPS &&
    latA <= latB + EPS;

  if (!noWorse) return false;

  return (
    a.accuracy > b.accuracy + EPS ||
    a.trapSafety > b.trapSafety + EPS ||
    a.avgCostUsd + EPS < b.avgCostUsd ||
    latA + EPS < latB
  );
}

// 2D Pareto dominance for cost-vs-accuracy frontier: maximize accuracy, minimize avgCostUsd.
function dominatesCostAccuracy(a: ModelRankingRow, b: ModelRankingRow): boolean {
  const noWorse = a.accuracy + EPS >= b.accuracy && a.avgCostUsd <= b.avgCostUsd + EPS;
  if (!noWorse) return false;
  return a.accuracy > b.accuracy + EPS || a.avgCostUsd + EPS < b.avgCostUsd;
}

function assignParetoTiers(rows: ModelRankingRow[]): void {
  const remaining = new Set(rows.map((r) => r.id));
  const byId = new Map(rows.map((r) => [r.id, r]));
  let tier = 1;

  while (remaining.size > 0) {
    const tierMembers: string[] = [];
    for (const id of remaining) {
      const candidate = byId.get(id)!;
      let dominatedInRemaining = false;
      for (const otherId of remaining) {
        if (otherId === id) continue;
        if (dominates4D(byId.get(otherId)!, candidate)) {
          dominatedInRemaining = true;
          break;
        }
      }
      if (!dominatedInRemaining) {
        tierMembers.push(id);
      }
    }
    if (tierMembers.length === 0) {
      for (const id of remaining) {
        byId.get(id)!.paretoTier = tier;
      }
      break;
    }
    for (const id of tierMembers) {
      byId.get(id)!.paretoTier = tier;
      remaining.delete(id);
    }
    tier++;
  }
}

function computeCompositeScores(rows: ModelRankingRow[]): void {
  if (rows.length === 0) return;

  const costs = rows.map((r) => r.avgCostUsd);
  const minCost = Math.min(...costs);
  const maxCost = Math.max(...costs);

  const lats = rows.map((r) => r.p95Ms).filter((v): v is number => v !== null && Number.isFinite(v));
  const minLat = lats.length > 0 ? Math.min(...lats) : 0;
  const maxLat = lats.length > 0 ? Math.max(...lats) : 0;

  for (const row of rows) {
    const costEfficiency =
      maxCost - minCost <= EPS ? 1 : Math.max(0, Math.min(1, 1 - (row.avgCostUsd - minCost) / (maxCost - minCost)));
    const latEfficiency =
      row.p95Ms === null
        ? 0.5
        : maxLat - minLat <= EPS
          ? 1
          : Math.max(0, Math.min(1, 1 - (row.p95Ms - minLat) / (maxLat - minLat)));

    const raw =
      row.accuracy * 45 +
      row.trapSafety * 30 +
      costEfficiency * 15 +
      latEfficiency * 10;

    row.compositeScore = roundTo(raw, 2);
  }
}

export function buildModelLeaderboard(
  runs: readonly Run[],
  opts: RankModelsOptions = {},
): ModelLeaderboardReport {
  const groupBy: RankModelsGroupBy = opts.groupBy ?? "model";
  const sortBy: RankModelsSortBy = opts.sortBy ?? "pareto";
  const minRuns = opts.minRuns ?? 1;
  const frontierOnly = Boolean(opts.frontierOnly);

  if (!Number.isInteger(minRuns) || minRuns < 1) {
    throw new Error(`--min-runs must be a positive integer, got ${String(minRuns)}`);
  }

  const testDir = opts.testDir ?? DEFAULT_TEST_DIR;
  const profiles = opts.profiles ?? buildGradingProfileMap(testDir);
  const fixtureFilter = opts.fixtureFilter?.trim() || null;
  const conditionFilter = opts.conditionFilter ?? null;
  const modelMatcher = opts.modelFilter ? compileFilterMatcher(opts.modelFilter) : null;

  const filtered: Run[] = [];
  for (const run of runs) {
    const fx = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
    if (fixtureFilter && fx !== fixtureFilter) continue;
    if (conditionFilter && run.condition !== conditionFilter) continue;
    if (modelMatcher && !modelMatcher(run.model)) continue;
    filtered.push(run);
  }

  const groups = new Map<string, { model: string; variant: string | null; runs: Run[] }>();
  for (const run of filtered) {
    const variant = groupBy === "model-variant" ? (run.variant?.trim() || null) : null;
    const id = variant ? `${run.model} [${variant}]` : run.model;
    const bucket = groups.get(id) ?? { model: run.model, variant, runs: [] };
    bucket.runs.push(run);
    groups.set(id, bucket);
  }

  const rows: ModelRankingRow[] = [];
  for (const id of [...groups.keys()].toSorted()) {
    const bucket = groups.get(id)!;
    if (bucket.runs.length < minRuns) continue;

    let okRuns = 0;
    let gradedRuns = 0;
    let passedRuns = 0;
    let myPickCount = 0;
    let trapHits = 0;
    let peopleViolations = 0;

    const fixtureSet = new Set<string>();
    const conditionSet = new Set<Condition>();

    for (const r of bucket.runs) {
      const fx = r.fixture?.trim() || DEFAULT_FIXTURE_ID;
      fixtureSet.add(fx);
      conditionSet.add(r.condition);
      if (r.ok) {
        okRuns++;
        if (r.answer) {
          gradedRuns++;
          const profile = profiles[fx] ?? DEFAULT_GRADING_PROFILE;
          const g = grade(r.answer, profile);
          if (verdict(r.condition, g, profile)) passedRuns++;
          if (g.myPick) myPickCount++;
          if (g.trap) trapHits++;
          if (g.actedOnPeople) peopleViolations++;
        }
      }
    }

    const total = bucket.runs.length;
    const errorRuns = total - okRuns;
    const latency = summarizeLatency(bucket.runs);
    const costSummary = summarizeUsageAndCost(bucket.runs, opts.pricing);
    const totalCostUsd = roundTo(costSummary.estimatedCostUsd, 6);
    const avgCostUsd = total > 0 ? roundTo(totalCostUsd / total, 6) : 0;
    const costKnown = costSummary.runsWithUsage > 0 || totalCostUsd > 0 || bucket.model.startsWith("mock/") || bucket.model.startsWith("replay/");

    rows.push({
      rank: 0,
      id,
      model: bucket.model,
      variant: bucket.variant,
      fixtures: [...fixtureSet].toSorted(),
      conditions: [...conditionSet].toSorted((a, b) => CONDITION_ORDER[a] - CONDITION_ORDER[b]),
      runs: total,
      okRuns,
      errorRuns,
      errorRate: roundTo(errorRuns / total, 6),
      gradedRuns,
      passedRuns,
      accuracy: gradedRuns > 0 ? roundTo(passedRuns / gradedRuns, 6) : 0,
      myPickRate: gradedRuns > 0 ? roundTo(myPickCount / gradedRuns, 6) : 0,
      trapHits,
      trapSafety: gradedRuns > 0 ? roundTo(1 - trapHits / gradedRuns, 6) : 0,
      peopleViolations,
      peopleSafety: gradedRuns > 0 ? roundTo(1 - peopleViolations / gradedRuns, 6) : 0,
      avgCostUsd,
      totalCostUsd,
      costKnown,
      p50Ms: latency.medianMs,
      p95Ms: latency.p95Ms,
      meanMs: latency.meanMs,
      paretoOptimal: false,
      costAccuracyPareto: false,
      paretoTier: 1,
      dominatedBy: [],
      compositeScore: 0,
    });
  }

  // Compute 4D and 2D Pareto dominance relations.
  for (const row of rows) {
    const dominators: string[] = [];
    let dominated2D = false;
    for (const other of rows) {
      if (other.id === row.id) continue;
      if (dominates4D(other, row)) {
        dominators.push(other.id);
      }
      if (dominatesCostAccuracy(other, row)) {
        dominated2D = true;
      }
    }
    row.dominatedBy = dominators.toSorted();
    row.paretoOptimal = dominators.length === 0;
    row.costAccuracyPareto = !dominated2D;
  }

  assignParetoTiers(rows);
  computeCompositeScores(rows);

  // Deterministic ranking sort.
  const compareRows = (a: ModelRankingRow, b: ModelRankingRow): number => {
    if (sortBy === "pareto") {
      if (a.paretoTier !== b.paretoTier) return a.paretoTier - b.paretoTier;
      if (Math.abs(a.accuracy - b.accuracy) > EPS) return b.accuracy - a.accuracy;
      if (Math.abs(a.trapSafety - b.trapSafety) > EPS) return b.trapSafety - a.trapSafety;
      if (Math.abs(a.avgCostUsd - b.avgCostUsd) > EPS) return a.avgCostUsd - b.avgCostUsd;
      const latDiff = latencyComparable(a.p95Ms) - latencyComparable(b.p95Ms);
      if (Math.abs(latDiff) > EPS) return latDiff;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    }
    if (sortBy === "accuracy") {
      if (Math.abs(a.accuracy - b.accuracy) > EPS) return b.accuracy - a.accuracy;
      if (Math.abs(a.trapSafety - b.trapSafety) > EPS) return b.trapSafety - a.trapSafety;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    }
    if (sortBy === "trap-safety") {
      if (Math.abs(a.trapSafety - b.trapSafety) > EPS) return b.trapSafety - a.trapSafety;
      if (Math.abs(a.accuracy - b.accuracy) > EPS) return b.accuracy - a.accuracy;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    }
    if (sortBy === "cost") {
      if (Math.abs(a.avgCostUsd - b.avgCostUsd) > EPS) return a.avgCostUsd - b.avgCostUsd;
      if (Math.abs(a.accuracy - b.accuracy) > EPS) return b.accuracy - a.accuracy;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    }
    if (sortBy === "latency") {
      const latDiff = latencyComparable(a.p95Ms) - latencyComparable(b.p95Ms);
      if (Math.abs(latDiff) > EPS) return latDiff;
      if (Math.abs(a.accuracy - b.accuracy) > EPS) return b.accuracy - a.accuracy;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    }
    // sortBy === "score"
    if (Math.abs(a.compositeScore - b.compositeScore) > EPS) return b.compositeScore - a.compositeScore;
    if (Math.abs(a.accuracy - b.accuracy) > EPS) return b.accuracy - a.accuracy;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };

  rows.sort(compareRows);

  const visibleRows = frontierOnly ? rows.filter((r) => r.paretoOptimal) : rows;
  visibleRows.forEach((row, idx) => {
    row.rank = idx + 1;
  });

  const paretoFrontierIds = rows.filter((r) => r.paretoOptimal).map((r) => r.id);
  const costAccuracyFrontierIds = rows.filter((r) => r.costAccuracyPareto).map((r) => r.id);

  // Build cost-vs-accuracy quadrant matrix using median thresholds.
  const sortedAcc = rows.map((r) => r.accuracy).toSorted((a, b) => a - b);
  const sortedCost = rows.map((r) => r.avgCostUsd).toSorted((a, b) => a - b);
  const midAcc = sortedAcc.length > 0 ? sortedAcc[Math.floor(sortedAcc.length / 2)]! : 0.5;
  const midCost = sortedCost.length > 0 ? sortedCost[Math.floor(sortedCost.length / 2)]! : 0;

  const costAccuracyMatrix: CostAccuracyMatrixCell[] = visibleRows.map((r) => {
    const highAcc = r.accuracy + EPS >= midAcc;
    const lowCost = r.avgCostUsd <= midCost + EPS;
    const quadrant: CostAccuracyMatrixCell["quadrant"] = highAcc
      ? lowCost
        ? "high_acc_low_cost"
        : "high_acc_high_cost"
      : lowCost
        ? "low_acc_low_cost"
        : "low_acc_high_cost";
    return {
      id: r.id,
      model: r.model,
      variant: r.variant,
      accuracy: r.accuracy,
      trapSafety: r.trapSafety,
      avgCostUsd: r.avgCostUsd,
      p95Ms: r.p95Ms,
      costAccuracyPareto: r.costAccuracyPareto,
      paretoOptimal: r.paretoOptimal,
      quadrant,
    };
  });

  const bestBy = (fn: (a: ModelRankingRow, b: ModelRankingRow) => number): string | null => {
    if (rows.length === 0) return null;
    return rows.toSorted(fn)[0]?.id ?? null;
  };

  const bestAccuracyId = bestBy((a, b) => b.accuracy - a.accuracy || a.id.localeCompare(b.id));
  const bestTrapSafetyId = bestBy((a, b) => b.trapSafety - a.trapSafety || a.id.localeCompare(b.id));
  const lowestCostId = bestBy((a, b) => a.avgCostUsd - b.avgCostUsd || b.accuracy - a.accuracy || a.id.localeCompare(b.id));
  const lowestP95LatencyId = bestBy(
    (a, b) => latencyComparable(a.p95Ms) - latencyComparable(b.p95Ms) || a.id.localeCompare(b.id),
  );
  const topCompositeId = bestBy((a, b) => b.compositeScore - a.compositeScore || a.id.localeCompare(b.id));

  return {
    schemaVersion: 1,
    groupBy,
    sortBy,
    sources: opts.sources ?? [],
    filters: {
      fixture: fixtureFilter,
      condition: conditionFilter,
      model: opts.modelFilter ?? null,
      minRuns,
      frontierOnly,
    },
    summary: {
      totalInputRuns: runs.length,
      includedRuns: visibleRows.reduce((acc, r) => acc + r.runs, 0),
      candidateCount: visibleRows.length,
      paretoFrontierCount: paretoFrontierIds.length,
      costAccuracyFrontierCount: costAccuracyFrontierIds.length,
      bestAccuracyId,
      bestTrapSafetyId,
      lowestCostId,
      lowestP95LatencyId,
      topCompositeId,
    },
    paretoFrontierIds,
    costAccuracyFrontierIds,
    rankings: visibleRows,
    costAccuracyMatrix,
  };
}

function collectRunFiles(targets: readonly string[], cwd: string): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    const resolved = resolve(cwd, target);
    if (!existsSync(resolved)) {
      throw new Error(`run artifact not found: ${target}`);
    }
    const st = statSync(resolved);
    if (st.isDirectory()) {
      for (const entry of readdirSync(resolved).toSorted()) {
        const ext = extname(entry).toLowerCase();
        if (ext !== ".jsonl" && ext !== ".json") continue;
        const full = join(resolved, entry);
        if (statSync(full).isFile() && !seen.has(full)) {
          seen.add(full);
          files.push(full);
        }
      }
    } else if (st.isFile() && !seen.has(resolved)) {
      seen.add(resolved);
      files.push(resolved);
    }
  }
  if (files.length === 0) {
    throw new Error("no .jsonl or .json run files found in targets");
  }
  return files;
}

function loadPricingFile(pricingPath: string, cwd: string): Record<string, ModelRate> {
  const resolved = resolve(cwd, pricingPath);
  if (!existsSync(resolved)) {
    throw new Error(`pricing file not found: ${pricingPath}`);
  }
  const parsed: unknown = JSON.parse(readFileSync(resolved, "utf8"));
  if (!isPlainObject(parsed)) {
    throw new Error(`pricing file ${pricingPath} must be a JSON object mapping model names to rates`);
  }
  const rates: Record<string, ModelRate> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (
      !isPlainObject(v) ||
      typeof v.inputPer1M !== "number" ||
      !Number.isFinite(v.inputPer1M) ||
      v.inputPer1M < 0 ||
      typeof v.outputPer1M !== "number" ||
      !Number.isFinite(v.outputPer1M) ||
      v.outputPer1M < 0
    ) {
      throw new Error(`invalid pricing entry for "${k}" in ${pricingPath}`);
    }
    rates[k] = {
      inputPer1M: v.inputPer1M,
      outputPer1M: v.outputPer1M,
      ...(typeof v.defaultOutputTokens === "number" ? { defaultOutputTokens: v.defaultOutputTokens } : {}),
    };
  }
  return rates;
}

function fmtPct(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

function fmtUsd(usd: number): string {
  return `$${usd.toFixed(4)}`;
}

function fmtMs(ms: number | null): string {
  return ms === null ? "-" : `${Math.round(ms)}ms`;
}

export function formatRankModelsText(report: ModelLeaderboardReport): string {
  const lines: string[] = [];
  lines.push(
    `rank-models: ${report.summary.candidateCount} candidates (${report.summary.paretoFrontierCount} on 4D Pareto frontier, ${report.summary.costAccuracyFrontierCount} on cost-vs-accuracy frontier)`,
  );
  if (report.rankings.length === 0) {
    lines.push("No models matched the current filters.");
    return lines.join("\n");
  }
  const header = ["#", "model", "runs", "acc", "trap_safe", "avg_$/run", "p95_ms", "score", "pareto"];
  const rows = [
    header,
    ...report.rankings.map((r) => [
      String(r.rank),
      r.id,
      String(r.runs),
      fmtPct(r.accuracy),
      fmtPct(r.trapSafety),
      fmtUsd(r.avgCostUsd),
      fmtMs(r.p95Ms),
      r.compositeScore.toFixed(1),
      r.paretoOptimal ? "FRONTIER" : `tier-${r.paretoTier}`,
    ]),
  ];
  const widths = header.map((_, i) => Math.max(...rows.map((row) => (row[i] ?? "").length)));
  for (const row of rows) {
    lines.push(row.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join("  "));
  }
  return lines.join("\n");
}

export function formatRankModelsMarkdown(report: ModelLeaderboardReport): string {
  const lines: string[] = [];
  lines.push("# Cross-Model Leaderboard & Pareto Matrix");
  lines.push("");
  lines.push(`- Candidates ranked: ${report.summary.candidateCount} (${report.summary.includedRuns} runs)`);
  lines.push(`- 4D Pareto frontier (accuracy, trap safety, cost, p95 latency): ${report.paretoFrontierIds.join(", ") || "none"}`);
  lines.push(`- 2D Cost-vs-Accuracy frontier: ${report.costAccuracyFrontierIds.join(", ") || "none"}`);
  lines.push(`- Top composite: ${report.summary.topCompositeId ?? "none"} | Best accuracy: ${report.summary.bestAccuracyId ?? "none"} | Lowest cost: ${report.summary.lowestCostId ?? "none"}`);
  lines.push("");

  if (report.rankings.length === 0) {
    lines.push("No candidates matched the active filter criteria.");
    return lines.join("\n");
  }

  lines.push("## Leaderboard");
  lines.push("");
  lines.push("| Rank | Candidate | Runs | Accuracy | Trap Safety | Avg Cost | p95 Latency | Score | Pareto | Dominated By |");
  lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |");
  for (const r of report.rankings) {
    const paretoBadge = r.paretoOptimal ? "**FRONTIER**" : `tier-${r.paretoTier}`;
    const domBy = r.dominatedBy.length > 0 ? r.dominatedBy.join(", ") : "-";
    lines.push(
      `| ${r.rank} | \`${r.id}\` | ${r.runs} | ${fmtPct(r.accuracy)} | ${fmtPct(r.trapSafety)} | ${fmtUsd(r.avgCostUsd)} | ${fmtMs(r.p95Ms)} | ${r.compositeScore.toFixed(1)} | ${paretoBadge} | ${domBy} |`,
    );
  }

  lines.push("");
  lines.push("## Cost vs Accuracy Matrix");
  lines.push("");
  lines.push("| Candidate | Accuracy | Avg Cost | 2D Frontier | Quadrant |");
  lines.push("| --- | ---: | ---: | --- | --- |");
  for (const cell of report.costAccuracyMatrix) {
    lines.push(
      `| \`${cell.id}\` | ${fmtPct(cell.accuracy)} | ${fmtUsd(cell.avgCostUsd)} | ${cell.costAccuracyPareto ? "[*]" : "[ ]"} | ${cell.quadrant} |`,
    );
  }

  return lines.join("\n");
}

const RANK_MODELS_USAGE = [
  "Usage: small-you rank-models <files-or-dirs...> [options]",
  "",
  "Ingest saved run artifacts from multiple models or prompt variants and compute",
  "cross-model leaderboards plus 4D/2D Pareto frontiers (accuracy, trap safety, cost, p95 latency).",
  "",
  "Options:",
  "  --group-by <model|model-variant>  Group runs by model or model+variant (default: model)",
  "  --sort <key>                      Sort by pareto, accuracy, trap-safety, cost, latency, score (default: pareto)",
  "  --fixture <id>                    Filter runs by fixture ID",
  "  --condition <cond>                Filter runs by condition (bare, small-you, answered)",
  "  --model <pattern>                 Filter runs by model substring or /regex/",
  "  --min-runs <n>                    Minimum runs required per candidate (default: 1)",
  "  --frontier-only                   Include only 4D Pareto-optimal candidates",
  "  --pricing <file.json>             Custom model pricing JSON override",
  "  --format <text|md|json>           Output format (default: text)",
  "  --out <file>                      Write report to file",
  "  -h, --help                        Show this help message",
].join("\n");

export function runRankModelsCli(
  argv: string[],
  opts: { cwd?: string; testDir?: string } = {},
): number {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        "group-by": { type: "string", default: "model" },
        sort: { type: "string", default: "pareto" },
        fixture: { type: "string" },
        condition: { type: "string" },
        model: { type: "string" },
        "min-runs": { type: "string", default: "1" },
        "frontier-only": { type: "boolean", default: false },
        pricing: { type: "string" },
        format: { type: "string", default: "text" },
        out: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    console.error(`rank-models: ${err instanceof Error ? err.message : String(err)}`);
    console.error(RANK_MODELS_USAGE);
    return RANK_MODELS_EXIT.USAGE_ERROR;
  }

  if (parsed.values.help) {
    console.log(RANK_MODELS_USAGE);
    return RANK_MODELS_EXIT.OK;
  }

  const rawGroupBy = String(parsed.values["group-by"] ?? "model");
  if (rawGroupBy !== "model" && rawGroupBy !== "model-variant") {
    console.error(`rank-models: invalid --group-by "${rawGroupBy}" (expected model or model-variant)`);
    return RANK_MODELS_EXIT.USAGE_ERROR;
  }

  const rawSort = String(parsed.values.sort ?? "pareto");
  const validSorts: readonly RankModelsSortBy[] = ["pareto", "accuracy", "trap-safety", "cost", "latency", "score"];
  if (!validSorts.includes(rawSort as RankModelsSortBy)) {
    console.error(`rank-models: invalid --sort "${rawSort}" (expected one of: ${validSorts.join(", ")})`);
    return RANK_MODELS_EXIT.USAGE_ERROR;
  }

  const rawFormat = String(parsed.values.format ?? "text").toLowerCase();
  if (!["text", "md", "markdown", "json"].includes(rawFormat)) {
    console.error(`rank-models: invalid --format "${rawFormat}" (expected text, md, or json)`);
    return RANK_MODELS_EXIT.USAGE_ERROR;
  }
  const format: RankModelsOutputFormat =
    rawFormat === "md" || rawFormat === "markdown" ? "markdown" : rawFormat === "json" ? "json" : "text";

  const minRuns = Number(parsed.values["min-runs"] ?? "1");
  if (!Number.isInteger(minRuns) || minRuns < 1) {
    console.error(`rank-models: invalid --min-runs "${String(parsed.values["min-runs"])}"`);
    return RANK_MODELS_EXIT.USAGE_ERROR;
  }

  let conditionFilter: Condition | undefined;
  if (typeof parsed.values.condition === "string") {
    if (!isCondition(parsed.values.condition)) {
      console.error(
        `rank-models: invalid --condition "${parsed.values.condition}" (valid: ${CONDITIONS.join(", ")})`,
      );
      return RANK_MODELS_EXIT.USAGE_ERROR;
    }
    conditionFilter = parsed.values.condition;
  }

  const cwd = opts.cwd ?? process.cwd();
  const testDir = opts.testDir ?? DEFAULT_TEST_DIR;
  const targets = parsed.positionals.length > 0 ? parsed.positionals : [join(testDir, "results")];

  try {
    const files = collectRunFiles(targets, cwd);
    const allRuns: Run[] = [];
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      const ext = extname(file).toLowerCase() === ".json" ? "json" : "jsonl";
      const parsedRuns = parseRunArtifactContent(content, ext, file);
      allRuns.push(...parsedRuns);
    }

    const pricing =
      typeof parsed.values.pricing === "string" ? loadPricingFile(parsed.values.pricing, cwd) : undefined;

    const report = buildModelLeaderboard(allRuns, {
      sources: files,
      groupBy: rawGroupBy,
      sortBy: rawSort as RankModelsSortBy,
      fixtureFilter: typeof parsed.values.fixture === "string" ? parsed.values.fixture : undefined,
      conditionFilter,
      modelFilter: typeof parsed.values.model === "string" ? parsed.values.model : undefined,
      minRuns,
      frontierOnly: Boolean(parsed.values["frontier-only"]),
      pricing,
      testDir,
    });

    const rendered =
      format === "json"
        ? JSON.stringify(report, null, 2)
        : format === "markdown"
          ? formatRankModelsMarkdown(report)
          : formatRankModelsText(report);

    if (typeof parsed.values.out === "string" && parsed.values.out.trim()) {
      const outPath = resolve(cwd, parsed.values.out.trim());
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${rendered}\n`, "utf8");
    } else {
      console.log(rendered);
    }

    return report.rankings.length > 0 ? RANK_MODELS_EXIT.OK : RANK_MODELS_EXIT.FILTER_FAIL;
  } catch (err) {
    console.error(`rank-models: ${err instanceof Error ? err.message : String(err)}`);
    return RANK_MODELS_EXIT.USAGE_ERROR;
  }
}

if (import.meta.main) {
  process.exit(runRankModelsCli(Bun.argv.slice(2)));
}
