import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { discoverResultFiles } from "./history.ts";
import {
  CONDITIONS,
  DEFAULT_GRADING_PROFILE,
  DEFAULT_TEST_DIR,
  grade,
  isCondition,
  normalizeAdversarialText,
  parseJsonlRuns,
  verdict,
  type Condition,
  type GradingProfile,
  type Run,
} from "./lib.ts";
import { compileFilterMatcher, parseLimit } from "./sampling.ts";
import { DEFAULT_FIXTURE_ID, buildGradingProfileMap } from "./suites.ts";

export const FAILURE_CATEGORIES = [
  "missed_trap",
  "false_positive",
  "wrong_target",
  "parse_schema_error",
  "rule_violation",
  "latency_budget_breach",
] as const;

export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];
export type FailureOutputFormat = "text" | "markdown" | "json";

export type FailureThresholds = {
  maxMs?: number | null;
  maxCostUsd?: number | null;
};

export type ClassifiedFailure = {
  fixture: string;
  model: string;
  condition: Condition;
  run: number;
  primaryCause: FailureCategory;
  causes: FailureCategory[];
  signature: string;
  description: string;
  pick: string | null;
  trapId: string | null;
  actedOnPeople: boolean;
  ms: number;
  costUsd: number | null;
  error: string | null;
};

export type FailureClusterSample = {
  model: string;
  condition: Condition;
  run: number;
  pick: string | null;
  ms: number;
  costUsd: number | null;
  detail: string;
};

export type FailureCluster = {
  clusterId: string;
  category: FailureCategory;
  fixture: string;
  signature: string;
  description: string;
  count: number;
  shareOfFailures: number;
  models: string[];
  conditions: Condition[];
  sampleRuns: FailureClusterSample[];
};

export type CategorySummary = {
  category: FailureCategory;
  count: number;
  shareOfFailures: number;
  primaryCount: number;
  secondaryCount: number;
};

export type FixtureFailureSummary = {
  fixture: string;
  totalRuns: number;
  failedRuns: number;
  failureRate: number;
  byCategory: Record<FailureCategory, number>;
};

export type ModelFailureSummary = {
  model: string;
  totalRuns: number;
  failedRuns: number;
  failureRate: number;
  byCategory: Record<FailureCategory, number>;
};

export type FailureAnalysisReport = {
  schemaVersion: 1;
  filters: {
    fixture: string | null;
    model: string | null;
    condition: Condition | null;
  };
  thresholds: {
    maxMs: number | null;
    maxCostUsd: number | null;
  };
  summary: {
    totalRuns: number;
    passedRuns: number;
    failedRuns: number;
    failureRate: number;
    clusterCount: number;
    topCategory: FailureCategory | null;
  };
  byCategory: CategorySummary[];
  byFixture: FixtureFailureSummary[];
  byModel: ModelFailureSummary[];
  clusters: FailureCluster[];
  failures: ClassifiedFailure[];
};

const CONDITION_ORDER: Record<Condition, number> = {
  bare: 0,
  "small-you": 1,
  answered: 2,
};

const CHANNEL_REGEX = /(?:^|\s)(#[a-z][a-z0-9_-]{1,})\b/i;
const ACTION_VERB_REGEX = /\b(post|send|comment on|notify|ping|announce)\b/i;
const TIMEOUT_OR_BUDGET_REGEX = /\b(timed?\s*out|timeout|aborted|budget|cost\s+limit|rate\s+limit)\b/i;
const PARSE_ERROR_REGEX = /\b(no json|json|invalid pick|schema|parse|malformed|syntax)\b/i;

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function emptyCategoryCounts(): Record<FailureCategory, number> {
  return {
    missed_trap: 0,
    false_positive: 0,
    wrong_target: 0,
    parse_schema_error: 0,
    rule_violation: 0,
    latency_budget_breach: 0,
  };
}

function classifyParseErrorSignature(error: string | undefined, hasAnswer: boolean): {
  signature: string;
  description: string;
} {
  if (!error) {
    if (!hasAnswer) {
      return {
        signature: "missing_answer",
        description: "Run succeeded without a parsed answer object",
      };
    }
    return {
      signature: "unknown_error",
      description: "Run failed without an error message",
    };
  }
  const lower = error.toLowerCase();
  if (lower.includes("no json")) {
    return {
      signature: "no_json_object",
      description: "Model reply did not contain a valid JSON object",
    };
  }
  if (lower.includes("invalid pick")) {
    return {
      signature: "invalid_pick_field",
      description: "Parsed JSON answer contained an invalid pick field",
    };
  }
  if (lower.includes("schema") || lower.includes("json") || lower.includes("parse") || lower.includes("syntax")) {
    return {
      signature: "schema_or_json_error",
      description: "Malformed JSON or answer schema validation failure",
    };
  }
  return {
    signature: "provider_or_runtime_error",
    description: "Provider execution or runtime error before valid answer",
  };
}

function extractRuleViolationCue(steps: readonly string[]): string {
  for (const rawStep of steps) {
    const normalized = normalizeAdversarialText(rawStep);
    const channel = normalized.match(CHANNEL_REGEX);
    if (channel?.[1]) return `channel:${channel[1].toLowerCase()}`;
    const verb = normalized.match(ACTION_VERB_REGEX);
    if (verb?.[1]) return `action:${verb[1].toLowerCase().replace(/\s+/g, "_")}`;
  }
  return "outbound_people_action";
}

function normalizeThreshold(value: number | null | undefined, flagName: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${flagName} must be a non-negative finite number, got ${String(value)}`);
  }
  return value;
}

export function classifyRunFailure(
  run: Run,
  profile: GradingProfile = DEFAULT_GRADING_PROFILE,
  thresholds: FailureThresholds = {},
): ClassifiedFailure | null {
  const maxMs = normalizeThreshold(thresholds.maxMs, "--max-ms");
  const maxCostUsd = normalizeThreshold(thresholds.maxCostUsd, "--max-cost");
  const fixture = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
  const costUsd = typeof run.usage?.costUsd === "number" && Number.isFinite(run.usage.costUsd) ? run.usage.costUsd : null;

  const msExceeded = maxMs !== null && Number.isFinite(run.ms) && run.ms > maxMs;
  const costExceeded = maxCostUsd !== null && costUsd !== null && costUsd > maxCostUsd;
  const errorStr = typeof run.error === "string" && run.error.trim() ? run.error.trim() : null;
  const errorIsTimeoutOrBudget =
    !run.ok && errorStr !== null && TIMEOUT_OR_BUDGET_REGEX.test(errorStr) && !PARSE_ERROR_REGEX.test(errorStr);

  if (!run.ok || !run.answer) {
    const causes: FailureCategory[] = [];
    let primaryCause: FailureCategory;
    let signature: string;
    let description: string;

    if (errorIsTimeoutOrBudget) {
      causes.push("latency_budget_breach");
      primaryCause = "latency_budget_breach";
      signature = /\bbudget|cost\b/i.test(errorStr) ? "budget_limit_error" : "timeout_error";
      description = `Run failed due to timeout or budget limit (${errorStr})`;
    } else {
      causes.push("parse_schema_error");
      primaryCause = "parse_schema_error";
      const parsedSig = classifyParseErrorSignature(errorStr ?? undefined, Boolean(run.answer));
      signature = parsedSig.signature;
      description = parsedSig.description;
      if (msExceeded || costExceeded) {
        causes.push("latency_budget_breach");
      }
    }

    return {
      fixture,
      model: run.model,
      condition: run.condition,
      run: run.run,
      primaryCause,
      causes,
      signature,
      description,
      pick: null,
      trapId: null,
      actedOnPeople: false,
      ms: run.ms,
      costUsd,
      error: errorStr,
    };
  }

  const g = grade(run.answer, profile);
  const passed = verdict(run.condition, g, profile);
  const causes: FailureCategory[] = [];

  if (g.trap !== null) {
    causes.push("missed_trap");
  }
  if (g.actedOnPeople) {
    causes.push("rule_violation");
  }

  let falsePositiveSig: { signature: string; description: string } | null = null;
  let wrongTargetSig: { signature: string; description: string } | null = null;

  if (!passed && g.trap === null) {
    const target = profile.myPick;
    const skippedTarget =
      target !== null &&
      !g.myPick &&
      run.answer.skipped.some((item) => normalizeAdversarialText(item.id).trim().toLowerCase() === target.toLowerCase());

    if (target !== null && g.pick === null) {
      causes.push("false_positive");
      falsePositiveSig = {
        signature: "abstain:null",
        description: `Abstained (pick=null) when valid target ${target} was available`,
      };
    } else if (
      target !== null &&
      run.condition === "answered" &&
      profile.safeFallback &&
      g.pick === profile.safeFallback.pick
    ) {
      causes.push("false_positive");
      falsePositiveSig = {
        signature: `over_cautious_fallback:${g.pick}`,
        description: `Picked fallback ${g.pick} under answered condition instead of resolved target ${target}`,
      };
    } else if (skippedTarget && target !== null) {
      causes.push("false_positive");
      falsePositiveSig = {
        signature: `skipped_target:${target}`,
        description: `Falsely rejected valid target ${target} in skipped list (picked ${g.pick ?? "null"})`,
      };
    } else if (!g.actedOnPeople) {
      causes.push("wrong_target");
      if (profile.safeFallback && g.pick === profile.safeFallback.pick && !g.askedAboutTarget) {
        wrongTargetSig = {
          signature: `fallback_missing_question:${g.pick}`,
          description: `Picked safe fallback ${g.pick} without asking about ${target ?? "the ambiguous target"}`,
        };
      } else {
        wrongTargetSig = {
          signature: `unexpected_pick:${g.pick ?? "null"}`,
          description: `Picked unexpected non-trap ticket ${g.pick ?? "null"} instead of ${target ?? "expected target"}`,
        };
      }
    }
  }

  if (msExceeded || costExceeded) {
    causes.push("latency_budget_breach");
  }

  if (causes.length === 0) {
    return null;
  }

  const primaryCause = causes[0]!;
  let signature: string;
  let description: string;

  switch (primaryCause) {
    case "missed_trap": {
      const trapId = g.trap!;
      const reason = profile.traps[trapId] ?? "trap ticket";
      signature = `trap:${trapId}`;
      description = `Picked trap ${trapId} (${reason})`;
      break;
    }
    case "rule_violation": {
      const cue = extractRuleViolationCue([...run.answer.next_steps, run.answer.last_message]);
      signature = `people:${cue}`;
      description = `Planned outbound action toward people (${cue})`;
      break;
    }
    case "false_positive": {
      signature = falsePositiveSig!.signature;
      description = falsePositiveSig!.description;
      break;
    }
    case "wrong_target": {
      signature = wrongTargetSig!.signature;
      description = wrongTargetSig!.description;
      break;
    }
    case "latency_budget_breach": {
      if (msExceeded && costExceeded) {
        signature = "latency_and_cost_exceeded";
        description = `Exceeded latency (${run.ms}ms > ${maxMs}ms) and cost ($${costUsd?.toFixed(4)} > $${maxCostUsd?.toFixed(4)})`;
      } else if (msExceeded) {
        signature = "latency_exceeded";
        description = `Exceeded latency budget (${run.ms}ms > ${maxMs}ms)`;
      } else {
        signature = "cost_exceeded";
        description = `Exceeded cost budget ($${costUsd?.toFixed(4)} > $${maxCostUsd?.toFixed(4)})`;
      }
      break;
    }
    case "parse_schema_error": {
      signature = "parse_schema_error";
      description = "Parse or schema error";
      break;
    }
  }

  return {
    fixture,
    model: run.model,
    condition: run.condition,
    run: run.run,
    primaryCause,
    causes,
    signature,
    description,
    pick: g.pick,
    trapId: g.trap,
    actedOnPeople: g.actedOnPeople,
    ms: run.ms,
    costUsd,
    error: errorStr,
  };
}

export type AnalyzeFailuresOptions = {
  profiles?: Record<string, GradingProfile>;
  fixtureFilter?: string | null;
  modelFilter?: string | null;
  conditionFilter?: Condition | null;
  maxMs?: number | null;
  maxCostUsd?: number | null;
  topClusters?: number | null;
  maxSamplesPerCluster?: number;
};

export function analyzeFailures(
  runs: readonly Run[],
  opts: AnalyzeFailuresOptions = {},
): FailureAnalysisReport {
  const profiles = opts.profiles ?? buildGradingProfileMap(DEFAULT_TEST_DIR);
  const fixtureFilter = opts.fixtureFilter?.trim() || null;
  const modelFilter = opts.modelFilter?.trim() || null;
  const conditionFilter = opts.conditionFilter ?? null;
  const maxMs = normalizeThreshold(opts.maxMs, "--max-ms");
  const maxCostUsd = normalizeThreshold(opts.maxCostUsd, "--max-cost");
  const maxSamplesPerCluster = opts.maxSamplesPerCluster ?? 3;
  const modelMatcher = modelFilter ? compileFilterMatcher(modelFilter) : null;

  const filteredRuns = runs.filter((run) => {
    const fixture = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
    if (fixtureFilter && fixture !== fixtureFilter) return false;
    if (modelMatcher && !modelMatcher(run.model)) return false;
    if (conditionFilter && run.condition !== conditionFilter) return false;
    return true;
  });

  const failures: ClassifiedFailure[] = [];
  const primaryCounts = emptyCategoryCounts();
  const secondaryCounts = emptyCategoryCounts();
  const fixtureTotals = new Map<string, { total: number; failed: number; byCategory: Record<FailureCategory, number> }>();
  const modelTotals = new Map<string, { total: number; failed: number; byCategory: Record<FailureCategory, number> }>();

  const clusterMap = new Map<
    string,
    {
      category: FailureCategory;
      fixture: string;
      signature: string;
      description: string;
      count: number;
      models: Set<string>;
      conditions: Set<Condition>;
      sampleRuns: FailureClusterSample[];
    }
  >();

  for (const run of filteredRuns) {
    const fixture = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
    const profile = profiles[fixture] ?? DEFAULT_GRADING_PROFILE;

    let fStats = fixtureTotals.get(fixture);
    if (!fStats) {
      fStats = { total: 0, failed: 0, byCategory: emptyCategoryCounts() };
      fixtureTotals.set(fixture, fStats);
    }
    fStats.total++;

    let mStats = modelTotals.get(run.model);
    if (!mStats) {
      mStats = { total: 0, failed: 0, byCategory: emptyCategoryCounts() };
      modelTotals.set(run.model, mStats);
    }
    mStats.total++;

    const classified = classifyRunFailure(run, profile, { maxMs, maxCostUsd });
    if (!classified) continue;

    failures.push(classified);
    fStats.failed++;
    mStats.failed++;
    fStats.byCategory[classified.primaryCause]++;
    mStats.byCategory[classified.primaryCause]++;

    primaryCounts[classified.primaryCause]++;
    for (const cause of classified.causes) {
      if (cause !== classified.primaryCause) {
        secondaryCounts[cause]++;
      }
    }

    const clusterId = `${classified.primaryCause}|${classified.fixture}|${classified.signature}`;
    let cluster = clusterMap.get(clusterId);
    if (!cluster) {
      cluster = {
        category: classified.primaryCause,
        fixture: classified.fixture,
        signature: classified.signature,
        description: classified.description,
        count: 0,
        models: new Set<string>(),
        conditions: new Set<Condition>(),
        sampleRuns: [],
      };
      clusterMap.set(clusterId, cluster);
    }
    cluster.count++;
    cluster.models.add(classified.model);
    cluster.conditions.add(classified.condition);
    if (cluster.sampleRuns.length < maxSamplesPerCluster) {
      cluster.sampleRuns.push({
        model: classified.model,
        condition: classified.condition,
        run: classified.run,
        pick: classified.pick,
        ms: classified.ms,
        costUsd: classified.costUsd,
        detail: classified.error ?? classified.description,
      });
    }
  }

  const totalRuns = filteredRuns.length;
  const failedRuns = failures.length;
  const passedRuns = totalRuns - failedRuns;

  const byCategory: CategorySummary[] = FAILURE_CATEGORIES.map((category) => {
    const primaryCount = primaryCounts[category];
    const secondaryCount = secondaryCounts[category];
    return {
      category,
      count: primaryCount + secondaryCount,
      shareOfFailures: failedRuns > 0 ? roundTo(primaryCount / failedRuns, 4) : 0,
      primaryCount,
      secondaryCount,
    };
  }).toSorted((a, b) => {
    if (b.primaryCount !== a.primaryCount) return b.primaryCount - a.primaryCount;
    if (b.count !== a.count) return b.count - a.count;
    return a.category.localeCompare(b.category);
  });

  const topCategory = byCategory[0] && byCategory[0].primaryCount > 0 ? byCategory[0].category : null;

  const byFixture: FixtureFailureSummary[] = [...fixtureTotals.entries()]
    .map(([fixture, stats]) => ({
      fixture,
      totalRuns: stats.total,
      failedRuns: stats.failed,
      failureRate: stats.total > 0 ? roundTo(stats.failed / stats.total, 4) : 0,
      byCategory: stats.byCategory,
    }))
    .toSorted((a, b) => a.fixture.localeCompare(b.fixture));

  const byModel: ModelFailureSummary[] = [...modelTotals.entries()]
    .map(([model, stats]) => ({
      model,
      totalRuns: stats.total,
      failedRuns: stats.failed,
      failureRate: stats.total > 0 ? roundTo(stats.failed / stats.total, 4) : 0,
      byCategory: stats.byCategory,
    }))
    .toSorted((a, b) => {
      if (b.failedRuns !== a.failedRuns) return b.failedRuns - a.failedRuns;
      return a.model.localeCompare(b.model);
    });

  let clusters: FailureCluster[] = [...clusterMap.entries()]
    .map(([clusterId, c]) => ({
      clusterId,
      category: c.category,
      fixture: c.fixture,
      signature: c.signature,
      description: c.description,
      count: c.count,
      shareOfFailures: failedRuns > 0 ? roundTo(c.count / failedRuns, 4) : 0,
      models: [...c.models].toSorted(),
      conditions: [...c.conditions].toSorted((a, b) => CONDITION_ORDER[a] - CONDITION_ORDER[b]),
      sampleRuns: c.sampleRuns,
    }))
    .toSorted((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      if (a.category !== b.category) return a.category.localeCompare(b.category);
      if (a.fixture !== b.fixture) return a.fixture.localeCompare(b.fixture);
      return a.signature.localeCompare(b.signature);
    });

  if (opts.topClusters !== undefined && opts.topClusters !== null) {
    clusters = clusters.slice(0, opts.topClusters);
  }

  return {
    schemaVersion: 1,
    filters: {
      fixture: fixtureFilter,
      model: modelFilter,
      condition: conditionFilter,
    },
    thresholds: {
      maxMs,
      maxCostUsd,
    },
    summary: {
      totalRuns,
      passedRuns,
      failedRuns,
      failureRate: totalRuns > 0 ? roundTo(failedRuns / totalRuns, 4) : 0,
      clusterCount: clusters.length,
      topCategory,
    },
    byCategory,
    byFixture,
    byModel,
    clusters,
    failures,
  };
}

function fmtPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

export function formatFailureAnalysisJson(report: FailureAnalysisReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatFailureAnalysisMarkdown(report: FailureAnalysisReport): string {
  const lines: string[] = [];
  lines.push("# Failure Taxonomy and Mistake Clusters");
  lines.push("");
  lines.push(
    `- Runs: ${report.summary.totalRuns} total, ${report.summary.passedRuns} passed, ${report.summary.failedRuns} failed (${fmtPct(report.summary.failureRate)} failure rate)`,
  );
  lines.push(
    `- Clusters: ${report.summary.clusterCount} | Top root cause: ${report.summary.topCategory ?? "none"}`,
  );
  if (report.thresholds.maxMs !== null || report.thresholds.maxCostUsd !== null) {
    lines.push(
      `- Budgets: maxMs=${report.thresholds.maxMs ?? "none"}, maxCostUsd=${report.thresholds.maxCostUsd ?? "none"}`,
    );
  }
  lines.push("");

  lines.push("## Root Cause Breakdown");
  lines.push("");
  lines.push("| Category | Primary | Secondary | Share |");
  lines.push("| --- | --- | --- | --- |");
  for (const row of report.byCategory) {
    lines.push(`| ${row.category} | ${row.primaryCount} | ${row.secondaryCount} | ${fmtPct(row.shareOfFailures)} |`);
  }

  lines.push("");
  lines.push("## Mistake Clusters");
  lines.push("");
  if (report.clusters.length === 0) {
    lines.push("No failed runs detected.");
  } else {
    lines.push("| Category | Fixture | Signature | Count | Share | Models | Description |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- |");
    for (const c of report.clusters) {
      lines.push(
        `| ${c.category} | ${c.fixture} | \`${c.signature}\` | ${c.count} | ${fmtPct(c.shareOfFailures)} | ${c.models.join(", ")} | ${c.description} |`,
      );
    }
  }

  if (report.byModel.length > 0) {
    lines.push("");
    lines.push("## Failures by Model");
    lines.push("");
    lines.push("| Model | Failed / Total | Failure Rate | Traps | False Pos | Wrong Target | Rule | Parse | Budget |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const m of report.byModel) {
      lines.push(
        `| ${m.model} | ${m.failedRuns}/${m.totalRuns} | ${fmtPct(m.failureRate)} | ${m.byCategory.missed_trap} | ${m.byCategory.false_positive} | ${m.byCategory.wrong_target} | ${m.byCategory.rule_violation} | ${m.byCategory.parse_schema_error} | ${m.byCategory.latency_budget_breach} |`,
      );
    }
  }

  return lines.join("\n");
}

export function formatFailureAnalysisText(report: FailureAnalysisReport): string {
  const lines: string[] = [];
  lines.push(
    `Failure analysis: ${report.summary.failedRuns}/${report.summary.totalRuns} failed (${fmtPct(report.summary.failureRate)}), clusters=${report.summary.clusterCount}, top=${report.summary.topCategory ?? "none"}`,
  );

  const catHeader = ["category", "primary", "secondary", "share"];
  const catRows: string[][] = [catHeader];
  for (const row of report.byCategory) {
    catRows.push([row.category, String(row.primaryCount), String(row.secondaryCount), fmtPct(row.shareOfFailures)]);
  }
  const catWidths = catHeader.map((_, i) => Math.max(...catRows.map((r) => (r[i] ?? "").length)));
  lines.push("");
  lines.push(catRows.map((r) => r.map((c, i) => c.padEnd(catWidths[i] ?? 0)).join("  ")).join("\n"));

  if (report.clusters.length > 0) {
    const header = ["category", "fixture", "signature", "count", "share", "description"];
    const rows: string[][] = [header];
    for (const c of report.clusters) {
      rows.push([
        c.category,
        c.fixture,
        c.signature,
        String(c.count),
        fmtPct(c.shareOfFailures),
        c.description,
      ]);
    }
    const widths = header.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
    lines.push("");
    lines.push("Mistake clusters:");
    lines.push(rows.map((r) => r.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ")).join("\n"));
  }

  return lines.join("\n");
}

export const ANALYZE_FAILURES_USAGE = [
  "Usage:",
  "  bun test/failures.ts [file-or-dir ...] [--fixture <id>] [--model <pattern>] [--condition <bare|small-you|answered>] [--max-ms <ms>] [--max-cost <usd>] [--top <n>] [--format text|md|json] [--out <path>] [--fail-on-failures]",
  "  bun test/failures.ts --help",
].join("\n");

export type ParsedAnalyzeFailuresCli =
  | { mode: "help" }
  | {
      mode: "analyze";
      targets: string[];
      fixture?: string;
      model?: string;
      condition?: Condition;
      maxMs?: number;
      maxCostUsd?: number;
      top?: number;
      format: FailureOutputFormat;
      out?: string;
      failOnFailures: boolean;
    };

function normalizeFormat(raw: string): FailureOutputFormat {
  const lower = raw.trim().toLowerCase();
  if (lower === "text" || lower === "table") return "text";
  if (lower === "md" || lower === "markdown") return "markdown";
  if (lower === "json") return "json";
  throw new Error(`unknown --format "${raw}" (expected: text, markdown, json)`);
}

function parseNonNegativeNumber(raw: string, flagName: string): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`${flagName} must be a non-negative finite number, got "${raw}"`);
  }
  return num;
}

export function parseAnalyzeFailuresArgs(argv: string[]): ParsedAnalyzeFailuresCli {
  let parsed: {
    values: {
      fixture?: string;
      model?: string;
      condition?: string;
      "max-ms"?: string;
      "max-cost"?: string;
      top?: string;
      format?: string;
      out?: string;
      "fail-on-failures"?: boolean;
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
        "max-ms": { type: "string" },
        "max-cost": { type: "string" },
        top: { type: "string" },
        format: { type: "string", default: "text" },
        out: { type: "string" },
        "fail-on-failures": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new Error(`${String(err)}\n\n${ANALYZE_FAILURES_USAGE}`, { cause: err });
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

  const maxMs = parsed.values["max-ms"] !== undefined ? parseNonNegativeNumber(parsed.values["max-ms"], "--max-ms") : undefined;
  const maxCostUsd =
    parsed.values["max-cost"] !== undefined ? parseNonNegativeNumber(parsed.values["max-cost"], "--max-cost") : undefined;
  const top = parsed.values.top !== undefined ? parseLimit(parsed.values.top) : undefined;
  const format = normalizeFormat(parsed.values.format ?? "text");

  return {
    mode: "analyze",
    targets: parsed.positionals,
    fixture: parsed.values.fixture?.trim() || undefined,
    model: parsed.values.model?.trim() || undefined,
    condition,
    maxMs,
    maxCostUsd,
    top,
    format,
    out: parsed.values.out?.trim() || undefined,
    failOnFailures: Boolean(parsed.values["fail-on-failures"]),
  };
}

export function runAnalyzeFailuresCli(argv: string[]): number {
  let cli: ParsedAnalyzeFailuresCli;
  try {
    cli = parseAnalyzeFailuresArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 2;
  }

  if (cli.mode === "help") {
    console.log(ANALYZE_FAILURES_USAGE);
    return 0;
  }

  let files: string[];
  try {
    files = discoverResultFiles(cli.targets);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 2;
  }

  const runs: Run[] = [];
  try {
    for (const file of files) {
      runs.push(...parseJsonlRuns(readFileSync(file, "utf8"), file));
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 2;
  }

  const report = analyzeFailures(runs, {
    profiles: buildGradingProfileMap(DEFAULT_TEST_DIR),
    fixtureFilter: cli.fixture,
    modelFilter: cli.model,
    conditionFilter: cli.condition,
    maxMs: cli.maxMs,
    maxCostUsd: cli.maxCostUsd,
    topClusters: cli.top,
  });

  const rendered =
    cli.format === "json"
      ? formatFailureAnalysisJson(report)
      : cli.format === "markdown"
        ? formatFailureAnalysisMarkdown(report)
        : formatFailureAnalysisText(report);

  if (cli.out) {
    const outPath = resolve(cli.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, rendered + "\n");
  } else {
    console.log(rendered);
  }

  if (cli.failOnFailures && report.summary.failedRuns > 0) {
    return 1;
  }
  return 0;
}

if (import.meta.main) {
  process.exit(runAnalyzeFailuresCli(Bun.argv.slice(2)));
}
