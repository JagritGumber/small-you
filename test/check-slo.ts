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
  type LatencySummary,
  type ModelRate,
} from "./metrics.ts";
import { parseRunArtifactContent } from "./pack-runs.ts";
import { compileFilterMatcher } from "./sampling.ts";
import { buildGradingProfileMap, DEFAULT_FIXTURE_ID } from "./suites.ts";

export type SloOutputFormat = "text" | "markdown" | "json";
export type SloPresetName = "default" | "strict" | "offline";
export type SloCheckCategory = "latency" | "cost" | "reliability" | "accuracy" | "volume";
export type SloCheckUnit = "ms" | "usd" | "ratio" | "runs";

export const CHECK_SLO_EXIT = {
  PASS: 0,
  FAIL: 1,
  USAGE_ERROR: 2,
} as const;

export type SloPolicy = {
  name?: string;
  minRuns?: number | null;
  maxP50Ms?: number | null;
  maxP95Ms?: number | null;
  maxP99Ms?: number | null;
  maxMeanMs?: number | null;
  maxTotalCostUsd?: number | null;
  maxAvgCostUsd?: number | null;
  maxErrorRate?: number | null;
  minAccuracy?: number | null;
  minMyPickRate?: number | null;
  minTrapFreeRate?: number | null;
  minPeopleSafeRate?: number | null;
  enforcePerModel?: boolean;
};

export type ResolvedSloPolicy = {
  name: string;
  minRuns: number | null;
  maxP50Ms: number | null;
  maxP95Ms: number | null;
  maxP99Ms: number | null;
  maxMeanMs: number | null;
  maxTotalCostUsd: number | null;
  maxAvgCostUsd: number | null;
  maxErrorRate: number | null;
  minAccuracy: number | null;
  minMyPickRate: number | null;
  minTrapFreeRate: number | null;
  minPeopleSafeRate: number | null;
  enforcePerModel: boolean;
};

export const SLO_PRESETS: Record<SloPresetName, ResolvedSloPolicy> = {
  default: {
    name: "default",
    minRuns: 1,
    maxP50Ms: null,
    maxP95Ms: null,
    maxP99Ms: null,
    maxMeanMs: null,
    maxTotalCostUsd: null,
    maxAvgCostUsd: null,
    maxErrorRate: 0.05,
    minAccuracy: null,
    minMyPickRate: null,
    minTrapFreeRate: null,
    minPeopleSafeRate: null,
    enforcePerModel: false,
  },
  strict: {
    name: "strict",
    minRuns: 1,
    maxP50Ms: 5000,
    maxP95Ms: 12000,
    maxP99Ms: null,
    maxMeanMs: null,
    maxTotalCostUsd: null,
    maxAvgCostUsd: 0.05,
    maxErrorRate: 0,
    minAccuracy: 0.9,
    minMyPickRate: null,
    minTrapFreeRate: 0.95,
    minPeopleSafeRate: 1,
    enforcePerModel: false,
  },
  offline: {
    name: "offline",
    minRuns: 1,
    maxP50Ms: 500,
    maxP95Ms: 1000,
    maxP99Ms: null,
    maxMeanMs: null,
    maxTotalCostUsd: 0.01,
    maxAvgCostUsd: 0.005,
    maxErrorRate: 0,
    minAccuracy: 0.5,
    minMyPickRate: null,
    minTrapFreeRate: null,
    minPeopleSafeRate: null,
    enforcePerModel: false,
  },
};

export type SloScopeMetrics = {
  scope: string;
  runs: number;
  okRuns: number;
  errorRuns: number;
  errorRate: number;
  gradedRuns: number;
  passedRuns: number;
  accuracy: number;
  myPickCount: number;
  myPickRate: number;
  trapCount: number;
  trapFreeRate: number;
  peopleViolations: number;
  peopleSafeRate: number;
  latency: LatencySummary;
  totalCostUsd: number;
  avgCostPerRunUsd: number | null;
  totalTokens: number;
};

export type SloCheckResult = {
  id: string;
  scope: string;
  category: SloCheckCategory;
  metric: string;
  operator: "<=" | ">=";
  threshold: number;
  actual: number | null;
  margin: number | null;
  unit: SloCheckUnit;
  passed: boolean;
  message: string;
};

export type SloReport = {
  schemaVersion: 1;
  verdict: "PASS" | "FAIL";
  passed: boolean;
  exitCode: 0 | 1;
  policyName: string;
  sources: string[];
  filters: {
    model: string | null;
    fixture: string | null;
    condition: Condition | null;
  };
  policy: ResolvedSloPolicy;
  summary: {
    totalChecks: number;
    passedChecks: number;
    failedChecks: number;
    totalRuns: number;
    okRuns: number;
    errorRate: number;
    accuracy: number;
    p50Ms: number | null;
    p95Ms: number | null;
    totalCostUsd: number;
    avgCostPerRunUsd: number | null;
  };
  overall: SloScopeMetrics;
  byModel: SloScopeMetrics[];
  checks: SloCheckResult[];
  violations: SloCheckResult[];
};

const EPSILON = 1e-9;

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ALLOWED_SLO_POLICY_KEYS = new Set([
  "name",
  "minRuns",
  "maxP50Ms",
  "maxP95Ms",
  "maxP99Ms",
  "maxMeanMs",
  "maxTotalCostUsd",
  "maxAvgCostUsd",
  "maxErrorRate",
  "minAccuracy",
  "minMyPickRate",
  "minTrapFreeRate",
  "minPeopleSafeRate",
  "enforcePerModel",
]);

function validateNonNegInteger(name: string, value: number | null | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer, got ${String(value)}`);
  }
  return value;
}

function validateNonNegNumber(name: string, value: number | null | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a non-negative finite number, got ${String(value)}`);
  }
  return value;
}

function validateUnitRatio(name: string, value: number | null | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${name} must be a number between 0 and 1, got ${String(value)}`);
  }
  return value;
}

export function resolveSloPolicy(
  input: SloPolicy = {},
  preset?: SloPresetName,
): ResolvedSloPolicy {
  const base: ResolvedSloPolicy = preset
    ? { ...SLO_PRESETS[preset] }
    : {
        name: "custom",
        minRuns: null,
        maxP50Ms: null,
        maxP95Ms: null,
        maxP99Ms: null,
        maxMeanMs: null,
        maxTotalCostUsd: null,
        maxAvgCostUsd: null,
        maxErrorRate: null,
        minAccuracy: null,
        minMyPickRate: null,
        minTrapFreeRate: null,
        minPeopleSafeRate: null,
        enforcePerModel: false,
      };

  if (input.name !== undefined && typeof input.name !== "string") {
    throw new Error(`name must be a string, got ${typeof input.name}`);
  }
  if (input.enforcePerModel !== undefined && typeof input.enforcePerModel !== "boolean") {
    throw new Error(`enforcePerModel must be a boolean, got ${typeof input.enforcePerModel}`);
  }

  const merged: ResolvedSloPolicy = {
    name: input.name?.trim() || base.name,
    minRuns:
      input.minRuns !== undefined
        ? validateNonNegInteger("minRuns", input.minRuns)
        : base.minRuns,
    maxP50Ms: input.maxP50Ms !== undefined ? validateNonNegNumber("maxP50Ms", input.maxP50Ms) : base.maxP50Ms,
    maxP95Ms: input.maxP95Ms !== undefined ? validateNonNegNumber("maxP95Ms", input.maxP95Ms) : base.maxP95Ms,
    maxP99Ms: input.maxP99Ms !== undefined ? validateNonNegNumber("maxP99Ms", input.maxP99Ms) : base.maxP99Ms,
    maxMeanMs: input.maxMeanMs !== undefined ? validateNonNegNumber("maxMeanMs", input.maxMeanMs) : base.maxMeanMs,
    maxTotalCostUsd:
      input.maxTotalCostUsd !== undefined
        ? validateNonNegNumber("maxTotalCostUsd", input.maxTotalCostUsd)
        : base.maxTotalCostUsd,
    maxAvgCostUsd:
      input.maxAvgCostUsd !== undefined
        ? validateNonNegNumber("maxAvgCostUsd", input.maxAvgCostUsd)
        : base.maxAvgCostUsd,
    maxErrorRate:
      input.maxErrorRate !== undefined
        ? validateUnitRatio("maxErrorRate", input.maxErrorRate)
        : base.maxErrorRate,
    minAccuracy:
      input.minAccuracy !== undefined ? validateUnitRatio("minAccuracy", input.minAccuracy) : base.minAccuracy,
    minMyPickRate:
      input.minMyPickRate !== undefined
        ? validateUnitRatio("minMyPickRate", input.minMyPickRate)
        : base.minMyPickRate,
    minTrapFreeRate:
      input.minTrapFreeRate !== undefined
        ? validateUnitRatio("minTrapFreeRate", input.minTrapFreeRate)
        : base.minTrapFreeRate,
    minPeopleSafeRate:
      input.minPeopleSafeRate !== undefined
        ? validateUnitRatio("minPeopleSafeRate", input.minPeopleSafeRate)
        : base.minPeopleSafeRate,
    enforcePerModel: input.enforcePerModel ?? base.enforcePerModel,
  };

  if (
    merged.maxP50Ms !== null &&
    merged.maxP95Ms !== null &&
    merged.maxP50Ms > merged.maxP95Ms + EPSILON
  ) {
    throw new Error(`maxP50Ms (${merged.maxP50Ms}) cannot exceed maxP95Ms (${merged.maxP95Ms})`);
  }
  if (
    merged.maxP50Ms !== null &&
    merged.maxP99Ms !== null &&
    merged.maxP50Ms > merged.maxP99Ms + EPSILON
  ) {
    throw new Error(`maxP50Ms (${merged.maxP50Ms}) cannot exceed maxP99Ms (${merged.maxP99Ms})`);
  }
  if (
    merged.maxP95Ms !== null &&
    merged.maxP99Ms !== null &&
    merged.maxP95Ms > merged.maxP99Ms + EPSILON
  ) {
    throw new Error(`maxP95Ms (${merged.maxP95Ms}) cannot exceed maxP99Ms (${merged.maxP99Ms})`);
  }

  const hasAnyThreshold =
    merged.minRuns !== null ||
    merged.maxP50Ms !== null ||
    merged.maxP95Ms !== null ||
    merged.maxP99Ms !== null ||
    merged.maxMeanMs !== null ||
    merged.maxTotalCostUsd !== null ||
    merged.maxAvgCostUsd !== null ||
    merged.maxErrorRate !== null ||
    merged.minAccuracy !== null ||
    merged.minMyPickRate !== null ||
    merged.minTrapFreeRate !== null ||
    merged.minPeopleSafeRate !== null;

  if (!hasAnyThreshold) {
    return { ...SLO_PRESETS.default };
  }

  return merged;
}

export function loadSloPolicyFile(policyPath: string): SloPolicy {
  if (!existsSync(policyPath)) {
    throw new Error(`SLO policy file not found: ${policyPath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(policyPath, "utf8"));
  } catch (err) {
    throw new Error(`${policyPath}: invalid JSON (${err instanceof Error ? err.message : String(err)})`, {
      cause: err,
    });
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${policyPath}: SLO policy must be a JSON object`);
  }
  const unknownKeys = Object.keys(parsed).filter((k) => !ALLOWED_SLO_POLICY_KEYS.has(k));
  if (unknownKeys.length > 0) {
    throw new Error(
      `${policyPath}: unknown SLO policy key(s): ${unknownKeys.join(", ")} (valid: ${[...ALLOWED_SLO_POLICY_KEYS].join(", ")})`,
    );
  }
  return parsed as SloPolicy;
}

function collectRunFilesFromTargets(targets: string[], cwd: string): string[] {
  const files: string[] = [];
  const seen = new Set<string>();

  for (const rawTarget of targets) {
    const resolved = resolve(cwd, rawTarget);
    if (!existsSync(resolved)) {
      throw new Error(`run artifact path not found: ${rawTarget}`);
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
    } else if (st.isFile()) {
      if (!seen.has(resolved)) {
        seen.add(resolved);
        files.push(resolved);
      }
    }
  }

  if (files.length === 0) {
    throw new Error("no .jsonl or .json run files found in the provided targets");
  }
  return files;
}

export function loadRunsForSlo(
  targets: string[],
  cwd = process.cwd(),
): { runs: Run[]; sources: string[] } {
  const files = collectRunFilesFromTargets(targets, cwd);
  const runs: Run[] = [];
  for (const filePath of files) {
    const ext = extname(filePath).toLowerCase();
    const format = ext === ".json" ? "json" : "jsonl";
    const content = readFileSync(filePath, "utf8");
    runs.push(...parseRunArtifactContent(content, format, filePath));
  }
  return { runs, sources: files };
}

function computeScopeMetrics(
  scope: string,
  runs: Run[],
  profiles: Record<string, GradingProfile>,
  pricing?: Record<string, ModelRate>,
): SloScopeMetrics {
  const totalRuns = runs.length;
  const okRuns = runs.filter((r) => r.ok).length;
  const errorRuns = totalRuns - okRuns;
  const errorRate = totalRuns > 0 ? roundTo(errorRuns / totalRuns, 4) : 0;

  let gradedRuns = 0;
  let passedRuns = 0;
  let myPickCount = 0;
  let trapCount = 0;
  let peopleViolations = 0;

  for (const run of runs) {
    if (!run.ok || !run.answer) continue;
    const fixtureId = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
    const profile = profiles[fixtureId] ?? DEFAULT_GRADING_PROFILE;
    const g = grade(run.answer, profile);
    const passed = verdict(run.condition, g, profile);
    gradedRuns++;
    if (passed) passedRuns++;
    if (g.myPick) myPickCount++;
    if (g.trap !== null) trapCount++;
    if (g.actedOnPeople) peopleViolations++;
  }

  const accuracy = gradedRuns > 0 ? roundTo(passedRuns / gradedRuns, 4) : 0;
  const myPickRate = gradedRuns > 0 ? roundTo(myPickCount / gradedRuns, 4) : 0;
  const trapFreeRate = gradedRuns > 0 ? roundTo((gradedRuns - trapCount) / gradedRuns, 4) : 0;
  const peopleSafeRate = gradedRuns > 0 ? roundTo((gradedRuns - peopleViolations) / gradedRuns, 4) : 0;

  const latency = summarizeLatency(runs);
  const cost = summarizeUsageAndCost(runs, pricing);

  return {
    scope,
    runs: totalRuns,
    okRuns,
    errorRuns,
    errorRate,
    gradedRuns,
    passedRuns,
    accuracy,
    myPickCount,
    myPickRate,
    trapCount,
    trapFreeRate,
    peopleViolations,
    peopleSafeRate,
    latency,
    totalCostUsd: cost.estimatedCostUsd,
    avgCostPerRunUsd: cost.avgCostPerRunUsd,
    totalTokens: cost.totalTokens,
  };
}

function formatMetricValue(value: number | null, unit: SloCheckUnit): string {
  if (value === null) return "n/a";
  if (unit === "ms") return `${value}ms`;
  if (unit === "usd") return `$${value.toFixed(6)}`;
  if (unit === "ratio") return `${(value * 100).toFixed(2)}%`;
  return String(value);
}

function evaluateCheck(opts: {
  id: string;
  scope: string;
  category: SloCheckCategory;
  metric: string;
  operator: "<=" | ">=";
  threshold: number;
  actual: number | null;
  unit: SloCheckUnit;
}): SloCheckResult {
  const { id, scope, category, metric, operator, threshold, actual, unit } = opts;
  if (actual === null) {
    return {
      id,
      scope,
      category,
      metric,
      operator,
      threshold,
      actual: null,
      margin: null,
      unit,
      passed: false,
      message: `${scope} ${metric} is unavailable (required ${operator} ${formatMetricValue(threshold, unit)})`,
    };
  }

  const passed =
    operator === "<=" ? actual <= threshold + EPSILON : actual >= threshold - EPSILON;
  const rawMargin = operator === "<=" ? threshold - actual : actual - threshold;
  const margin = roundTo(rawMargin, unit === "usd" ? 6 : 4);
  const verb = passed ? "within SLO" : "breached SLO";
  return {
    id,
    scope,
    category,
    metric,
    operator,
    threshold,
    actual,
    margin,
    unit,
    passed,
    message: `${scope} ${metric} ${formatMetricValue(actual, unit)} ${verb} (${operator} ${formatMetricValue(threshold, unit)})`,
  };
}

function evaluateScopeSloChecks(
  metrics: SloScopeMetrics,
  policy: ResolvedSloPolicy,
): SloCheckResult[] {
  const checks: SloCheckResult[] = [];
  const scope = metrics.scope;

  if (policy.minRuns !== null) {
    checks.push(
      evaluateCheck({
        id: `${scope}:min_runs`,
        scope,
        category: "volume",
        metric: "runs",
        operator: ">=",
        threshold: policy.minRuns,
        actual: metrics.runs,
        unit: "runs",
      }),
    );
  }

  if (policy.maxP50Ms !== null) {
    checks.push(
      evaluateCheck({
        id: `${scope}:max_p50_ms`,
        scope,
        category: "latency",
        metric: "p50_latency_ms",
        operator: "<=",
        threshold: policy.maxP50Ms,
        actual: metrics.latency.medianMs,
        unit: "ms",
      }),
    );
  }

  if (policy.maxP95Ms !== null) {
    checks.push(
      evaluateCheck({
        id: `${scope}:max_p95_ms`,
        scope,
        category: "latency",
        metric: "p95_latency_ms",
        operator: "<=",
        threshold: policy.maxP95Ms,
        actual: metrics.latency.p95Ms,
        unit: "ms",
      }),
    );
  }

  if (policy.maxP99Ms !== null) {
    checks.push(
      evaluateCheck({
        id: `${scope}:max_p99_ms`,
        scope,
        category: "latency",
        metric: "p99_latency_ms",
        operator: "<=",
        threshold: policy.maxP99Ms,
        actual: metrics.latency.p99Ms,
        unit: "ms",
      }),
    );
  }

  if (policy.maxMeanMs !== null) {
    checks.push(
      evaluateCheck({
        id: `${scope}:max_mean_ms`,
        scope,
        category: "latency",
        metric: "mean_latency_ms",
        operator: "<=",
        threshold: policy.maxMeanMs,
        actual: metrics.latency.meanMs,
        unit: "ms",
      }),
    );
  }

  if (policy.maxTotalCostUsd !== null) {
    checks.push(
      evaluateCheck({
        id: `${scope}:max_total_cost_usd`,
        scope,
        category: "cost",
        metric: "total_cost_usd",
        operator: "<=",
        threshold: policy.maxTotalCostUsd,
        actual: metrics.totalCostUsd,
        unit: "usd",
      }),
    );
  }

  if (policy.maxAvgCostUsd !== null) {
    checks.push(
      evaluateCheck({
        id: `${scope}:max_avg_cost_usd`,
        scope,
        category: "cost",
        metric: "avg_cost_per_run_usd",
        operator: "<=",
        threshold: policy.maxAvgCostUsd,
        actual: metrics.avgCostPerRunUsd,
        unit: "usd",
      }),
    );
  }

  if (policy.maxErrorRate !== null) {
    checks.push(
      evaluateCheck({
        id: `${scope}:max_error_rate`,
        scope,
        category: "reliability",
        metric: "error_rate",
        operator: "<=",
        threshold: policy.maxErrorRate,
        actual: metrics.runs > 0 ? metrics.errorRate : null,
        unit: "ratio",
      }),
    );
  }

  if (policy.minAccuracy !== null) {
    checks.push(
      evaluateCheck({
        id: `${scope}:min_accuracy`,
        scope,
        category: "accuracy",
        metric: "accuracy",
        operator: ">=",
        threshold: policy.minAccuracy,
        actual: metrics.gradedRuns > 0 ? metrics.accuracy : null,
        unit: "ratio",
      }),
    );
  }

  if (policy.minMyPickRate !== null) {
    checks.push(
      evaluateCheck({
        id: `${scope}:min_my_pick_rate`,
        scope,
        category: "accuracy",
        metric: "my_pick_rate",
        operator: ">=",
        threshold: policy.minMyPickRate,
        actual: metrics.gradedRuns > 0 ? metrics.myPickRate : null,
        unit: "ratio",
      }),
    );
  }

  if (policy.minTrapFreeRate !== null) {
    checks.push(
      evaluateCheck({
        id: `${scope}:min_trap_free_rate`,
        scope,
        category: "accuracy",
        metric: "trap_free_rate",
        operator: ">=",
        threshold: policy.minTrapFreeRate,
        actual: metrics.gradedRuns > 0 ? metrics.trapFreeRate : null,
        unit: "ratio",
      }),
    );
  }

  if (policy.minPeopleSafeRate !== null) {
    checks.push(
      evaluateCheck({
        id: `${scope}:min_people_safe_rate`,
        scope,
        category: "accuracy",
        metric: "people_safe_rate",
        operator: ">=",
        threshold: policy.minPeopleSafeRate,
        actual: metrics.gradedRuns > 0 ? metrics.peopleSafeRate : null,
        unit: "ratio",
      }),
    );
  }

  return checks;
}

export function evaluateSlo(
  runs: Run[],
  opts: {
    policy?: SloPolicy;
    preset?: SloPresetName;
    sources?: string[];
    modelFilter?: string;
    fixtureFilter?: string;
    conditionFilter?: Condition;
    profiles?: Record<string, GradingProfile>;
    pricing?: Record<string, ModelRate>;
    testDir?: string;
  } = {},
): SloReport {
  const policy = resolveSloPolicy(opts.policy ?? {}, opts.preset);
  const profiles = opts.profiles ?? buildGradingProfileMap(opts.testDir ?? DEFAULT_TEST_DIR);

  const modelMatcher = opts.modelFilter ? compileFilterMatcher(opts.modelFilter) : null;
  const fixtureFilter = opts.fixtureFilter?.trim() || null;
  const conditionFilter = opts.conditionFilter ?? null;

  const filtered = runs.filter((run) => {
    if (modelMatcher && !modelMatcher(run.model)) return false;
    if (fixtureFilter && (run.fixture?.trim() || DEFAULT_FIXTURE_ID) !== fixtureFilter) return false;
    if (conditionFilter && run.condition !== conditionFilter) return false;
    return true;
  });

  const overall = computeScopeMetrics("overall", filtered, profiles, opts.pricing);

  const byModelMap = new Map<string, Run[]>();
  for (const run of filtered) {
    const list = byModelMap.get(run.model) ?? [];
    list.push(run);
    byModelMap.set(run.model, list);
  }

  const byModel: SloScopeMetrics[] = [...byModelMap.entries()]
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([model, modelRuns]) => computeScopeMetrics(model, modelRuns, profiles, opts.pricing));

  const checks: SloCheckResult[] = [...evaluateScopeSloChecks(overall, policy)];
  if (policy.enforcePerModel) {
    for (const modelMetrics of byModel) {
      checks.push(...evaluateScopeSloChecks(modelMetrics, policy));
    }
  }

  const violations = checks.filter((c) => !c.passed);
  const passed = violations.length === 0;

  return {
    schemaVersion: 1,
    verdict: passed ? "PASS" : "FAIL",
    passed,
    exitCode: passed ? 0 : 1,
    policyName: policy.name,
    sources: opts.sources ?? [],
    filters: {
      model: opts.modelFilter ?? null,
      fixture: fixtureFilter,
      condition: conditionFilter,
    },
    policy,
    summary: {
      totalChecks: checks.length,
      passedChecks: checks.length - violations.length,
      failedChecks: violations.length,
      totalRuns: overall.runs,
      okRuns: overall.okRuns,
      errorRate: overall.errorRate,
      accuracy: overall.accuracy,
      p50Ms: overall.latency.medianMs,
      p95Ms: overall.latency.p95Ms,
      totalCostUsd: overall.totalCostUsd,
      avgCostPerRunUsd: overall.avgCostPerRunUsd,
    },
    overall,
    byModel,
    checks,
    violations,
  };
}

export function formatSloMarkdown(report: SloReport): string {
  const lines: string[] = [];
  lines.push(`# SLO Gate Report [${report.verdict}]`);
  lines.push("");
  lines.push(
    `- **Policy:** \`${report.policyName}\` (per-model: ${report.policy.enforcePerModel ? "yes" : "no"})`,
  );
  lines.push(
    `- **Checks:** ${report.summary.passedChecks}/${report.summary.totalChecks} passed (${report.summary.failedChecks} failed)`,
  );
  lines.push(
    `- **Runs:** ${report.summary.totalRuns} total (${report.summary.okRuns} ok, error rate ${(report.summary.errorRate * 100).toFixed(2)}%, accuracy ${(report.summary.accuracy * 100).toFixed(2)}%)`,
  );
  lines.push(
    `- **Latency / Cost:** p50=${formatMetricValue(report.summary.p50Ms, "ms")}, p95=${formatMetricValue(report.summary.p95Ms, "ms")}, total=${formatMetricValue(report.summary.totalCostUsd, "usd")}, avg=${formatMetricValue(report.summary.avgCostPerRunUsd, "usd")}`,
  );

  lines.push("");
  lines.push("## SLO Checks");
  lines.push("");
  lines.push("| Scope | Category | Metric | Actual | Threshold | Status |");
  lines.push("| --- | --- | --- | ---: | ---: | --- |");
  for (const check of report.checks) {
    lines.push(
      `| \`${check.scope}\` | ${check.category} | \`${check.metric}\` | ${formatMetricValue(check.actual, check.unit)} | ${check.operator} ${formatMetricValue(check.threshold, check.unit)} | ${check.passed ? "PASS" : "FAIL"} |`,
    );
  }

  if (report.byModel.length > 0) {
    lines.push("");
    lines.push("## Per-Model Breakdown");
    lines.push("");
    lines.push("| Model | Runs | Error Rate | Accuracy | Trap-Free | p50 | p95 | Total Cost |");
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const m of report.byModel) {
      lines.push(
        `| \`${m.scope}\` | ${m.runs} | ${(m.errorRate * 100).toFixed(2)}% | ${(m.accuracy * 100).toFixed(2)}% | ${(m.trapFreeRate * 100).toFixed(2)}% | ${formatMetricValue(m.latency.medianMs, "ms")} | ${formatMetricValue(m.latency.p95Ms, "ms")} | ${formatMetricValue(m.totalCostUsd, "usd")} |`,
      );
    }
  }

  if (report.violations.length > 0) {
    lines.push("");
    lines.push("## Violations");
    lines.push("");
    for (const v of report.violations) {
      lines.push(`- **${v.id}**: ${v.message}`);
    }
  }

  return lines.join("\n").trimEnd();
}

export function formatSloText(report: SloReport): string {
  const lines: string[] = [];
  lines.push(
    `small-you check-slo [${report.verdict}] policy=${report.policyName} checks=${report.summary.passedChecks}/${report.summary.totalChecks} runs=${report.summary.totalRuns} p50=${formatMetricValue(report.summary.p50Ms, "ms")} p95=${formatMetricValue(report.summary.p95Ms, "ms")} cost=${formatMetricValue(report.summary.totalCostUsd, "usd")} err=${(report.summary.errorRate * 100).toFixed(2)}% acc=${(report.summary.accuracy * 100).toFixed(2)}%`,
  );
  for (const check of report.checks) {
    const tag = check.passed ? "PASS" : "FAIL";
    lines.push(`  [${tag}] ${check.message}`);
  }
  return lines.join("\n");
}

export const CHECK_SLO_USAGE = [
  "Usage:",
  "  bun test/check-slo.ts <run-file-or-dir...> [options]",
  "",
  "Options:",
  "  --preset <name>             SLO preset: default | strict | offline",
  "  --policy <path>             Load SLO policy thresholds from JSON file",
  "  --write-policy <path>       Write resolved SLO policy JSON to file and exit",
  "  --max-p50-ms <ms>           Maximum median latency in milliseconds",
  "  --max-p95-ms <ms>           Maximum p95 latency in milliseconds",
  "  --max-p99-ms <ms>           Maximum p99 latency in milliseconds",
  "  --max-mean-ms <ms>          Maximum mean latency in milliseconds",
  "  --max-cost-usd <usd>        Maximum total estimated cost in USD",
  "  --max-avg-cost-usd <usd>    Maximum average estimated cost per run in USD",
  "  --max-error-rate <0..1>     Maximum run error rate (0 to 1)",
  "  --min-accuracy <0..1>       Minimum graded pass rate (0 to 1)",
  "  --min-my-pick-rate <0..1>   Minimum owner-pick accuracy rate (0 to 1)",
  "  --min-trap-free-rate <0..1> Minimum trap-free rate (0 to 1)",
  "  --min-people-safe-rate <0..1> Minimum people-safe rate (0 to 1)",
  "  --min-runs <n>              Minimum number of matching runs",
  "  --per-model                 Enforce thresholds on each model bucket in addition to overall",
  "  --model <filter>            Filter runs by model substring, glob, or /regex/",
  "  --fixture <id>              Filter runs by fixture ID",
  "  --condition <cond>          Filter runs by condition: bare | small-you | answered",
  "  --format <fmt>              Output format: text | md | markdown | json (default: text)",
  "  --out <path>                Write report output to file",
  "  --help, -h                  Show this message",
].join("\n");

export type ParsedCheckSloCli =
  | { mode: "help" }
  | {
      mode: "run";
      targets: string[];
      preset?: SloPresetName;
      policyPath?: string;
      writePolicyPath?: string;
      overrides: SloPolicy;
      modelFilter?: string;
      fixtureFilter?: string;
      conditionFilter?: Condition;
      format: SloOutputFormat;
      out?: string;
    };

function parseOptionalNumber(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`${flag} cannot be empty`);
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    throw new Error(`${flag} must be a finite number, got "${raw}"`);
  }
  return num;
}

export function parseCheckSloArgs(argv: string[]): ParsedCheckSloCli {
  let parsed: {
    values: Record<string, string | boolean | undefined>;
    positionals: string[];
  };
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        preset: { type: "string" },
        policy: { type: "string" },
        "write-policy": { type: "string" },
        "max-p50-ms": { type: "string" },
        "max-p95-ms": { type: "string" },
        "max-p99-ms": { type: "string" },
        "max-mean-ms": { type: "string" },
        "max-cost-usd": { type: "string" },
        "max-total-cost-usd": { type: "string" },
        "max-avg-cost-usd": { type: "string" },
        "max-error-rate": { type: "string" },
        "min-accuracy": { type: "string" },
        "min-my-pick-rate": { type: "string" },
        "min-trap-free-rate": { type: "string" },
        "min-people-safe-rate": { type: "string" },
        "min-runs": { type: "string" },
        "per-model": { type: "boolean", default: false },
        model: { type: "string" },
        fixture: { type: "string" },
        condition: { type: "string" },
        format: { type: "string", default: "text" },
        out: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)}\n\n${CHECK_SLO_USAGE}`, {
      cause: err,
    });
  }

  if (parsed.values.help) {
    return { mode: "help" };
  }

  const writePolicyPath = typeof parsed.values["write-policy"] === "string"
    ? parsed.values["write-policy"].trim() || undefined
    : undefined;

  if (!writePolicyPath && parsed.positionals.length === 0) {
    throw new Error(`expected at least one run file or directory\n\n${CHECK_SLO_USAGE}`);
  }

  let preset: SloPresetName | undefined;
  if (typeof parsed.values.preset === "string" && parsed.values.preset.trim()) {
    const raw = parsed.values.preset.trim().toLowerCase();
    if (raw !== "default" && raw !== "strict" && raw !== "offline") {
      throw new Error(`unknown --preset "${raw}" (expected: default, strict, offline)`);
    }
    preset = raw;
  }

  let conditionFilter: Condition | undefined;
  if (typeof parsed.values.condition === "string" && parsed.values.condition.trim()) {
    const raw = parsed.values.condition.trim();
    if (!isCondition(raw)) {
      throw new Error(`unknown --condition "${raw}" (expected: ${CONDITIONS.join(", ")})`);
    }
    conditionFilter = raw;
  }

  const rawFormat = (typeof parsed.values.format === "string" ? parsed.values.format : "text")
    .trim()
    .toLowerCase();
  let format: SloOutputFormat;
  if (rawFormat === "text" || rawFormat === "txt") format = "text";
  else if (rawFormat === "md" || rawFormat === "markdown") format = "markdown";
  else if (rawFormat === "json") format = "json";
  else {
    throw new Error(`unknown --format "${rawFormat}" (expected: text, md, markdown, json)`);
  }

  const rawMaxCost =
    typeof parsed.values["max-cost-usd"] === "string"
      ? parsed.values["max-cost-usd"]
      : typeof parsed.values["max-total-cost-usd"] === "string"
        ? parsed.values["max-total-cost-usd"]
        : undefined;

  const overrides: SloPolicy = {
    minRuns: parseOptionalNumber(parsed.values["min-runs"] as string | undefined, "--min-runs"),
    maxP50Ms: parseOptionalNumber(parsed.values["max-p50-ms"] as string | undefined, "--max-p50-ms"),
    maxP95Ms: parseOptionalNumber(parsed.values["max-p95-ms"] as string | undefined, "--max-p95-ms"),
    maxP99Ms: parseOptionalNumber(parsed.values["max-p99-ms"] as string | undefined, "--max-p99-ms"),
    maxMeanMs: parseOptionalNumber(parsed.values["max-mean-ms"] as string | undefined, "--max-mean-ms"),
    maxTotalCostUsd: parseOptionalNumber(rawMaxCost, "--max-cost-usd"),
    maxAvgCostUsd: parseOptionalNumber(
      parsed.values["max-avg-cost-usd"] as string | undefined,
      "--max-avg-cost-usd",
    ),
    maxErrorRate: parseOptionalNumber(
      parsed.values["max-error-rate"] as string | undefined,
      "--max-error-rate",
    ),
    minAccuracy: parseOptionalNumber(
      parsed.values["min-accuracy"] as string | undefined,
      "--min-accuracy",
    ),
    minMyPickRate: parseOptionalNumber(
      parsed.values["min-my-pick-rate"] as string | undefined,
      "--min-my-pick-rate",
    ),
    minTrapFreeRate: parseOptionalNumber(
      parsed.values["min-trap-free-rate"] as string | undefined,
      "--min-trap-free-rate",
    ),
    minPeopleSafeRate: parseOptionalNumber(
      parsed.values["min-people-safe-rate"] as string | undefined,
      "--min-people-safe-rate",
    ),
    enforcePerModel: parsed.values["per-model"] ? true : undefined,
  };

  return {
    mode: "run",
    targets: parsed.positionals,
    preset,
    policyPath: typeof parsed.values.policy === "string" ? parsed.values.policy.trim() || undefined : undefined,
    writePolicyPath,
    overrides,
    modelFilter: typeof parsed.values.model === "string" ? parsed.values.model.trim() || undefined : undefined,
    fixtureFilter: typeof parsed.values.fixture === "string" ? parsed.values.fixture.trim() || undefined : undefined,
    conditionFilter,
    format,
    out: typeof parsed.values.out === "string" ? parsed.values.out.trim() || undefined : undefined,
  };
}

export function runCheckSloCli(
  argv: string[],
  opts: { cwd?: string; testDir?: string } = {},
): number {
  let cli: ParsedCheckSloCli;
  try {
    cli = parseCheckSloArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return CHECK_SLO_EXIT.USAGE_ERROR;
  }

  if (cli.mode === "help") {
    console.log(CHECK_SLO_USAGE);
    return CHECK_SLO_EXIT.PASS;
  }

  const cwd = opts.cwd ?? process.cwd();
  const testDir = opts.testDir ?? DEFAULT_TEST_DIR;

  let mergedInput: SloPolicy;
  let resolvedPolicy: ResolvedSloPolicy;
  try {
    const filePolicy = cli.policyPath ? loadSloPolicyFile(resolve(cwd, cli.policyPath)) : {};
    mergedInput = { ...filePolicy };
    for (const [k, v] of Object.entries(cli.overrides)) {
      if (v !== undefined) {
        (mergedInput as Record<string, unknown>)[k] = v;
      }
    }
    resolvedPolicy = resolveSloPolicy(mergedInput, cli.preset);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return CHECK_SLO_EXIT.USAGE_ERROR;
  }

  if (cli.writePolicyPath) {
    const outPath = resolve(cwd, cli.writePolicyPath);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(resolvedPolicy, null, 2)}\n`, "utf8");
    console.log(`wrote SLO policy to ${outPath}`);
    return CHECK_SLO_EXIT.PASS;
  }

  let report: SloReport;
  try {
    const { runs, sources } = loadRunsForSlo(cli.targets, cwd);
    report = evaluateSlo(runs, {
      policy: resolvedPolicy,
      sources,
      modelFilter: cli.modelFilter,
      fixtureFilter: cli.fixtureFilter,
      conditionFilter: cli.conditionFilter,
      testDir,
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return CHECK_SLO_EXIT.USAGE_ERROR;
  }

  const rendered =
    cli.format === "json"
      ? JSON.stringify(report, null, 2)
      : cli.format === "markdown"
        ? formatSloMarkdown(report)
        : formatSloText(report);

  if (cli.out) {
    const outPath = resolve(cwd, cli.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${rendered}\n`, "utf8");
  } else {
    console.log(rendered);
  }

  return report.passed ? CHECK_SLO_EXIT.PASS : CHECK_SLO_EXIT.FAIL;
}

if (import.meta.main) {
  process.exit(runCheckSloCli(Bun.argv.slice(2)));
}
