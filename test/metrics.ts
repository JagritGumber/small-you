import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import {
  CONDITIONS,
  DEFAULT_TEST_DIR,
  SYSTEM,
  isCondition,
  parseJsonlRuns,
  resolveRescorePath,
  type Condition,
  type Run,
} from "./lib.ts";
import {
  DEFAULT_FIXTURE_ID,
  buildFixturePrompt,
  resolveFixtures,
  type LoadedFixture,
} from "./suites.ts";

export type ModelRate = {
  inputPer1M: number;
  outputPer1M: number;
  defaultOutputTokens?: number;
};

export const DEFAULT_MODEL_PRICING: Record<string, ModelRate> = {
  "gemini-4-argon": { inputPer1M: 2, outputPer1M: 10, defaultOutputTokens: 600 },
  "gpt-6-luna": { inputPer1M: 0.1, outputPer1M: 0, defaultOutputTokens: 0 },
  "gpt-6.1-sol": { inputPer1M: 2.5, outputPer1M: 10, defaultOutputTokens: 450 },
  "claude-sonnet-5-5": { inputPer1M: 3, outputPer1M: 15, defaultOutputTokens: 450 },
  "claude-opus-5-5": { inputPer1M: 15, outputPer1M: 75, defaultOutputTokens: 500 },
  mock: { inputPer1M: 0, outputPer1M: 0, defaultOutputTokens: 150 },
  replay: { inputPer1M: 0, outputPer1M: 0, defaultOutputTokens: 150 },
};

export const DEFAULT_ESTIMATED_OUTPUT_TOKENS = 350;

export type CellBudgetEstimate = {
  fixture: string;
  model: string;
  condition: Condition;
  runs: number;
  inputTokensPerRun: number;
  outputTokensPerRun: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number | null;
};

export type BudgetEstimate = {
  schemaVersion: 1;
  totalCalls: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  knownCostUsd: number;
  unknownPricingModels: string[];
  maxBudgetUsd: number | null;
  exceedsBudget: boolean;
  cells: CellBudgetEstimate[];
};

export type LatencySummary = {
  count: number;
  okCount: number;
  errorCount: number;
  minMs: number | null;
  maxMs: number | null;
  meanMs: number | null;
  medianMs: number | null;
  p90Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  totalMs: number;
};

export type ModelCostSummary = {
  model: string;
  runs: number;
  runsWithUsage: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  reportedCostUsd: number;
  estimatedCostUsd: number;
  avgCostPerRunUsd: number | null;
};

export type CostSummary = {
  totalRuns: number;
  runsWithUsage: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  reportedCostUsd: number;
  estimatedCostUsd: number;
  avgCostPerRunUsd: number | null;
  byModel: ModelCostSummary[];
};

export type GroupMetricsSummary = {
  fixture: string;
  model: string;
  condition: Condition;
  latency: LatencySummary;
  totalInputTokens: number;
  totalOutputTokens: number;
  estimatedCostUsd: number;
};

export type RunMetricsReport = {
  schemaVersion: 1;
  sources: string[];
  latency: LatencySummary;
  cost: CostSummary;
  groups: GroupMetricsSummary[];
};

const CONDITION_ORDER: Record<Condition, number> = {
  bare: 0,
  "small-you": 1,
  answered: 2,
};

const EPSILON = 1e-9;

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

export function normalizeModelRateKey(model: string): string {
  const trimmed = model.trim().toLowerCase();
  if (trimmed.startsWith("mock/")) return "mock";
  if (trimmed.startsWith("replay/")) return "replay";
  const slashIdx = trimmed.lastIndexOf("/");
  const base = slashIdx === -1 ? trimmed : trimmed.slice(slashIdx + 1);
  const colonIdx = base.indexOf(":");
  return (colonIdx === -1 ? base : base.slice(0, colonIdx)).trim();
}

export function resolveModelPricing(
  model: string,
  customRates?: Record<string, ModelRate>,
): ModelRate | null {
  const exact = model.trim();
  const normalized = normalizeModelRateKey(model);

  if (customRates) {
    if (Object.hasOwn(customRates, exact)) return customRates[exact]!;
    if (Object.hasOwn(customRates, exact.toLowerCase())) return customRates[exact.toLowerCase()]!;
    if (Object.hasOwn(customRates, normalized)) return customRates[normalized]!;
  }

  if (Object.hasOwn(DEFAULT_MODEL_PRICING, exact.toLowerCase())) {
    return DEFAULT_MODEL_PRICING[exact.toLowerCase()]!;
  }
  if (Object.hasOwn(DEFAULT_MODEL_PRICING, normalized)) {
    return DEFAULT_MODEL_PRICING[normalized]!;
  }

  return null;
}

export function estimateTokenCostUsd(
  inputTokens: number,
  outputTokens: number,
  rate: ModelRate,
): number {
  const raw = (Math.max(0, inputTokens) * rate.inputPer1M + Math.max(0, outputTokens) * rate.outputPer1M) / 1_000_000;
  return roundTo(raw, 6);
}

export function estimateExperimentBudget(opts: {
  fixtures: LoadedFixture[];
  models: string[];
  conditions: Condition[];
  runsPerCell: number;
  estimatedOutputTokens?: number;
  pricing?: Record<string, ModelRate>;
  maxBudgetUsd?: number | null;
}): BudgetEstimate {
  if (!Number.isSafeInteger(opts.runsPerCell) || opts.runsPerCell < 1) {
    throw new Error(`runsPerCell must be a positive integer, got ${String(opts.runsPerCell)}`);
  }
  if (
    opts.estimatedOutputTokens !== undefined &&
    (!Number.isFinite(opts.estimatedOutputTokens) || opts.estimatedOutputTokens < 0)
  ) {
    throw new Error(`estimatedOutputTokens must be a non-negative finite number, got ${String(opts.estimatedOutputTokens)}`);
  }
  const maxBudgetUsd = opts.maxBudgetUsd ?? null;
  if (maxBudgetUsd !== null && (!Number.isFinite(maxBudgetUsd) || maxBudgetUsd < 0)) {
    throw new Error(`maxBudgetUsd must be a non-negative finite number, got ${String(maxBudgetUsd)}`);
  }

  const systemTokens = estimateTokens(SYSTEM);
  const cells: CellBudgetEstimate[] = [];
  const unknownModels = new Set<string>();

  for (const fixture of opts.fixtures) {
    for (const condition of opts.conditions) {
      const prompt = buildFixturePrompt(fixture, condition);
      const promptTokens = estimateTokens(prompt);

      for (const model of opts.models) {
        const rate = resolveModelPricing(model, opts.pricing);
        const isDecisions = model.trim().startsWith("openai-decisions/");
        const inputTokensPerRun = isDecisions ? promptTokens : systemTokens + promptTokens;
        const outputTokensPerRun =
          opts.estimatedOutputTokens !== undefined
            ? Math.round(opts.estimatedOutputTokens)
            : isDecisions
              ? 0
              : (rate?.defaultOutputTokens ?? DEFAULT_ESTIMATED_OUTPUT_TOKENS);

        const totalInputTokens = inputTokensPerRun * opts.runsPerCell;
        const totalOutputTokens = outputTokensPerRun * opts.runsPerCell;
        const totalTokens = totalInputTokens + totalOutputTokens;

        let estimatedCostUsd: number | null = null;
        if (rate) {
          estimatedCostUsd = estimateTokenCostUsd(totalInputTokens, totalOutputTokens, rate);
        } else {
          unknownModels.add(model);
        }

        cells.push({
          fixture: fixture.spec.id,
          model,
          condition,
          runs: opts.runsPerCell,
          inputTokensPerRun,
          outputTokensPerRun,
          totalInputTokens,
          totalOutputTokens,
          totalTokens,
          estimatedCostUsd,
        });
      }
    }
  }

  cells.sort((a, b) => {
    if (a.fixture !== b.fixture) return a.fixture < b.fixture ? -1 : 1;
    if (a.model !== b.model) return a.model < b.model ? -1 : 1;
    return CONDITION_ORDER[a.condition] - CONDITION_ORDER[b.condition];
  });

  const totalCalls = cells.reduce((sum, c) => sum + c.runs, 0);
  const totalInputTokens = cells.reduce((sum, c) => sum + c.totalInputTokens, 0);
  const totalOutputTokens = cells.reduce((sum, c) => sum + c.totalOutputTokens, 0);
  const totalTokens = totalInputTokens + totalOutputTokens;
  const knownCostUsd = roundTo(
    cells.reduce((sum, c) => sum + (c.estimatedCostUsd ?? 0), 0),
    6,
  );
  const exceedsBudget = maxBudgetUsd !== null && knownCostUsd > maxBudgetUsd + EPSILON;

  return {
    schemaVersion: 1,
    totalCalls,
    totalInputTokens,
    totalOutputTokens,
    totalTokens,
    knownCostUsd,
    unknownPricingModels: [...unknownModels].toSorted(),
    maxBudgetUsd,
    exceedsBudget,
    cells,
  };
}

// ---------- Latency & Cost summaries ----------

export function computePercentile(values: number[], percentile: number): number | null {
  if (!Number.isFinite(percentile) || percentile < 0 || percentile > 100) {
    throw new Error(`percentile must be between 0 and 100, got ${String(percentile)}`);
  }
  const clean = values.filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0);
  if (clean.length === 0) return null;

  const sorted = clean.toSorted((a, b) => a - b);
  if (sorted.length === 1) return roundTo(sorted[0]!, 1);

  const rank = (percentile / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  const weight = rank - lo;
  const interpolated = sorted[lo]! + (sorted[hi]! - sorted[lo]!) * weight;
  return roundTo(interpolated, 1);
}

export function summarizeLatency(runs: Run[]): LatencySummary {
  const validMs = runs.flatMap((r) =>
    typeof r.ms === "number" && Number.isFinite(r.ms) && r.ms >= 0 ? [r.ms] : [],
  );
  const okCount = runs.filter((r) => r.ok).length;
  const errorCount = runs.length - okCount;

  if (validMs.length === 0) {
    return {
      count: 0,
      okCount,
      errorCount,
      minMs: null,
      maxMs: null,
      meanMs: null,
      medianMs: null,
      p90Ms: null,
      p95Ms: null,
      p99Ms: null,
      totalMs: 0,
    };
  }

  const sorted = validMs.toSorted((a, b) => a - b);
  const totalMs = roundTo(
    sorted.reduce((sum, v) => sum + v, 0),
    1,
  );
  return {
    count: sorted.length,
    okCount,
    errorCount,
    minMs: roundTo(sorted[0]!, 1),
    maxMs: roundTo(sorted[sorted.length - 1]!, 1),
    meanMs: roundTo(totalMs / sorted.length, 1),
    medianMs: computePercentile(sorted, 50),
    p90Ms: computePercentile(sorted, 90),
    p95Ms: computePercentile(sorted, 95),
    p99Ms: computePercentile(sorted, 99),
    totalMs,
  };
}

function estimateSingleRunCost(
  run: Run,
  pricing?: Record<string, ModelRate>,
): { input: number; output: number; reportedCostUsd: number; estimatedCostUsd: number; hasUsage: boolean } {
  const hasUsage = Boolean(run.usage);
  const input =
    typeof run.usage?.input === "number" && Number.isFinite(run.usage.input) && run.usage.input >= 0
      ? Math.round(run.usage.input)
      : 0;
  const output =
    typeof run.usage?.output === "number" && Number.isFinite(run.usage.output) && run.usage.output >= 0
      ? Math.round(run.usage.output)
      : run.raw
        ? estimateTokens(run.raw)
        : 0;

  const reported =
    typeof run.usage?.costUsd === "number" && Number.isFinite(run.usage.costUsd) && run.usage.costUsd >= 0
      ? run.usage.costUsd
      : null;

  if (reported !== null) {
    return {
      input,
      output,
      reportedCostUsd: reported,
      estimatedCostUsd: reported,
      hasUsage,
    };
  }

  const rate = resolveModelPricing(run.model, pricing);
  const estimated = rate ? estimateTokenCostUsd(input, output, rate) : 0;
  return {
    input,
    output,
    reportedCostUsd: 0,
    estimatedCostUsd: estimated,
    hasUsage,
  };
}

export function summarizeUsageAndCost(
  runs: Run[],
  pricing?: Record<string, ModelRate>,
): CostSummary {
  const byModelMap = new Map<
    string,
    {
      runs: number;
      runsWithUsage: number;
      input: number;
      output: number;
      reportedCostUsd: number;
      estimatedCostUsd: number;
    }
  >();

  let runsWithUsage = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let reportedCostUsd = 0;
  let estimatedCostUsd = 0;

  for (const run of runs) {
    const single = estimateSingleRunCost(run, pricing);
    if (single.hasUsage) runsWithUsage++;
    totalInputTokens += single.input;
    totalOutputTokens += single.output;
    reportedCostUsd += single.reportedCostUsd;
    estimatedCostUsd += single.estimatedCostUsd;

    let acc = byModelMap.get(run.model);
    if (!acc) {
      acc = { runs: 0, runsWithUsage: 0, input: 0, output: 0, reportedCostUsd: 0, estimatedCostUsd: 0 };
      byModelMap.set(run.model, acc);
    }
    acc.runs++;
    if (single.hasUsage) acc.runsWithUsage++;
    acc.input += single.input;
    acc.output += single.output;
    acc.reportedCostUsd += single.reportedCostUsd;
    acc.estimatedCostUsd += single.estimatedCostUsd;
  }

  const byModel: ModelCostSummary[] = [...byModelMap.entries()]
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([model, acc]) => ({
      model,
      runs: acc.runs,
      runsWithUsage: acc.runsWithUsage,
      totalInputTokens: acc.input,
      totalOutputTokens: acc.output,
      totalTokens: acc.input + acc.output,
      reportedCostUsd: roundTo(acc.reportedCostUsd, 6),
      estimatedCostUsd: roundTo(acc.estimatedCostUsd, 6),
      avgCostPerRunUsd: acc.runs > 0 ? roundTo(acc.estimatedCostUsd / acc.runs, 6) : null,
    }));

  const roundedEstimated = roundTo(estimatedCostUsd, 6);
  return {
    totalRuns: runs.length,
    runsWithUsage,
    totalInputTokens,
    totalOutputTokens,
    totalTokens: totalInputTokens + totalOutputTokens,
    reportedCostUsd: roundTo(reportedCostUsd, 6),
    estimatedCostUsd: roundedEstimated,
    avgCostPerRunUsd: runs.length > 0 ? roundTo(roundedEstimated / runs.length, 6) : null,
    byModel,
  };
}

export function summarizeRunMetrics(
  runs: Run[],
  sources: string[] = [],
  pricing?: Record<string, ModelRate>,
): RunMetricsReport {
  const buckets = new Map<string, { fixture: string; model: string; condition: Condition; runs: Run[] }>();

  for (const run of runs) {
    const fixture = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
    const key = `${fixture}\0${run.model}\0${run.condition}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { fixture, model: run.model, condition: run.condition, runs: [] };
      buckets.set(key, bucket);
    }
    bucket.runs.push(run);
  }

  const groups: GroupMetricsSummary[] = [...buckets.values()]
    .toSorted((a, b) => {
      if (a.fixture !== b.fixture) return a.fixture < b.fixture ? -1 : 1;
      if (a.model !== b.model) return a.model < b.model ? -1 : 1;
      return CONDITION_ORDER[a.condition] - CONDITION_ORDER[b.condition];
    })
    .map((bucket) => {
      const cost = summarizeUsageAndCost(bucket.runs, pricing);
      return {
        fixture: bucket.fixture,
        model: bucket.model,
        condition: bucket.condition,
        latency: summarizeLatency(bucket.runs),
        totalInputTokens: cost.totalInputTokens,
        totalOutputTokens: cost.totalOutputTokens,
        estimatedCostUsd: cost.estimatedCostUsd,
      };
    });

  return {
    schemaVersion: 1,
    sources,
    latency: summarizeLatency(runs),
    cost: summarizeUsageAndCost(runs, pricing),
    groups,
  };
}

// ---------- Formatters ----------

function fmtMs(value: number | null): string {
  return value === null ? "-" : `${value.toFixed(1)}ms`;
}

function fmtUsd(value: number | null): string {
  return value === null ? "-" : `$${value.toFixed(4)}`;
}

export function formatBudgetEstimateJson(estimate: BudgetEstimate): string {
  return JSON.stringify(estimate, null, 2);
}

export function formatBudgetEstimateText(estimate: BudgetEstimate): string {
  const status = estimate.exceedsBudget ? "OVER_BUDGET" : "OK";
  const lines: string[] = [
    `small-you budget [${status}] calls=${estimate.totalCalls} tokens=${estimate.totalTokens} (in=${estimate.totalInputTokens}, out=${estimate.totalOutputTokens}) est=${fmtUsd(estimate.knownCostUsd)}${estimate.maxBudgetUsd !== null ? ` limit=${fmtUsd(estimate.maxBudgetUsd)}` : ""}`,
  ];
  if (estimate.unknownPricingModels.length > 0) {
    lines.push(`  unknown pricing models: ${estimate.unknownPricingModels.join(", ")}`);
  }

  const header = ["fixture", "model", "condition", "runs", "in/run", "out/run", "total tok", "est $"];
  const rows: string[][] = [header];
  for (const c of estimate.cells) {
    rows.push([
      c.fixture,
      c.model,
      c.condition,
      String(c.runs),
      String(c.inputTokensPerRun),
      String(c.outputTokensPerRun),
      String(c.totalTokens),
      fmtUsd(c.estimatedCostUsd),
    ]);
  }
  const widths = header.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  for (const r of rows) {
    lines.push("  " + r.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  "));
  }
  return lines.join("\n");
}

export function formatRunMetricsJson(report: RunMetricsReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatRunMetricsText(report: RunMetricsReport): string {
  const l = report.latency;
  const c = report.cost;
  const lines: string[] = [
    `small-you metrics runs=${c.totalRuns} ok=${l.okCount} errors=${l.errorCount}${report.sources.length > 0 ? ` sources=${report.sources.join(",")}` : ""}`,
    `  latency: min=${fmtMs(l.minMs)} p50=${fmtMs(l.medianMs)} p90=${fmtMs(l.p90Ms)} p95=${fmtMs(l.p95Ms)} p99=${fmtMs(l.p99Ms)} max=${fmtMs(l.maxMs)} mean=${fmtMs(l.meanMs)}`,
    `  usage:   input=${c.totalInputTokens} output=${c.totalOutputTokens} total=${c.totalTokens} reported=${fmtUsd(c.reportedCostUsd)} est=${fmtUsd(c.estimatedCostUsd)} avg/run=${fmtUsd(c.avgCostPerRunUsd)}`,
  ];

  if (report.groups.length > 0) {
    const header = ["fixture", "model", "condition", "runs", "p50", "p95", "mean", "tokens", "est $"];
    const rows: string[][] = [header];
    for (const g of report.groups) {
      rows.push([
        g.fixture,
        g.model,
        g.condition,
        String(g.latency.count),
        fmtMs(g.latency.medianMs),
        fmtMs(g.latency.p95Ms),
        fmtMs(g.latency.meanMs),
        String(g.totalInputTokens + g.totalOutputTokens),
        fmtUsd(g.estimatedCostUsd),
      ]);
    }
    const widths = header.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
    for (const r of rows) {
      lines.push("  " + r.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join("  "));
    }
  }
  return lines.join("\n");
}

// ---------- Standalone CLI ----------

export const METRICS_USAGE = [
  "Usage:",
  "  bun test/metrics.ts <file1.jsonl> [file2.jsonl ...] [--format text|json] [--out <path>]",
  "  bun test/metrics.ts --estimate --models <m1,m2> [--runs <n>] [--conditions <c1,c2>] [--fixture <id|all>] [--max-budget <usd>] [--format text|json] [--out <path>]",
  "  bun test/metrics.ts --help",
].join("\n");

export type ParsedMetricsCli =
  | { mode: "help" }
  | {
      mode: "summary";
      files: string[];
      format: "text" | "json";
      out?: string;
    }
  | {
      mode: "estimate";
      models: string[];
      conditions: Condition[];
      runs: number;
      fixtures?: string[];
      maxBudgetUsd?: number;
      format: "text" | "json";
      out?: string;
    };

export function parseMetricsArgs(argv: string[]): ParsedMetricsCli {
  let values: {
    estimate?: boolean;
    models?: string;
    runs?: string;
    conditions?: string;
    fixture?: string;
    "max-budget"?: string;
    format?: string;
    out?: string;
    help?: boolean;
  };
  let positionals: string[];

  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        estimate: { type: "boolean", default: false },
        models: { type: "string" },
        runs: { type: "string", default: "3" },
        conditions: { type: "string", default: CONDITIONS.join(",") },
        fixture: { type: "string" },
        "max-budget": { type: "string" },
        format: { type: "string", default: "text" },
        out: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (err) {
    throw new Error(`${String(err)}\n\n${METRICS_USAGE}`, { cause: err });
  }

  if (values.help) return { mode: "help" };

  const rawFormat = (values.format ?? "text").trim().toLowerCase();
  if (rawFormat !== "text" && rawFormat !== "json") {
    throw new Error(`unknown --format "${values.format ?? ""}" (expected: text, json)`);
  }
  const format = rawFormat;
  const out = values.out?.trim() || undefined;

  if (values.estimate) {
    if (!values.models) {
      throw new Error("--estimate requires --models <m1,m2>");
    }
    const models = values.models
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean);
    if (models.length === 0) {
      throw new Error("--models must include at least one model id");
    }

    const rawConds = (values.conditions ?? CONDITIONS.join(","))
      .split(",")
      .map((c) => c.trim())
      .filter(Boolean);
    const conditions: Condition[] = [];
    for (const c of rawConds) {
      if (!isCondition(c)) throw new Error(`unknown condition "${c}"`);
      if (!conditions.includes(c)) conditions.push(c);
    }

    const runsRaw = (values.runs ?? "3").trim();
    if (!/^\d+$/.test(runsRaw) || Number(runsRaw) < 1) {
      throw new Error(`--runs must be a positive integer, got "${values.runs ?? ""}"`);
    }
    const runs = Number(runsRaw);

    let maxBudgetUsd: number | undefined;
    if (values["max-budget"] !== undefined) {
      const n = Number(values["max-budget"].trim());
      if (!Number.isFinite(n) || n < 0) {
        throw new Error(`--max-budget must be a non-negative finite number, got "${values["max-budget"]}"`);
      }
      maxBudgetUsd = n;
    }

    const fixtures = values.fixture
      ? values.fixture
          .split(",")
          .map((f) => f.trim())
          .filter(Boolean)
      : undefined;

    return {
      mode: "estimate",
      models,
      conditions,
      runs,
      ...(fixtures && fixtures.length > 0 ? { fixtures } : {}),
      ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
      format,
      ...(out ? { out } : {}),
    };
  }

  if (positionals.length === 0) {
    throw new Error("pass at least one .jsonl file or --estimate --models <m1,m2>");
  }

  return {
    mode: "summary",
    files: positionals,
    format,
    ...(out ? { out } : {}),
  };
}

export function runMetricsCli(argv: string[]): number {
  let cli: ParsedMetricsCli;
  try {
    cli = parseMetricsArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 2;
  }

  if (cli.mode === "help") {
    console.log(METRICS_USAGE);
    return 0;
  }

  if (cli.mode === "estimate") {
    let fixtures: LoadedFixture[];
    try {
      fixtures = resolveFixtures((cli.fixtures ?? [DEFAULT_FIXTURE_ID]).join(","), DEFAULT_TEST_DIR);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 2;
    }
    const est = estimateExperimentBudget({
      fixtures,
      models: cli.models,
      conditions: cli.conditions,
      runsPerCell: cli.runs,
      maxBudgetUsd: cli.maxBudgetUsd,
    });
    const rendered = cli.format === "json" ? formatBudgetEstimateJson(est) : formatBudgetEstimateText(est);
    if (cli.out) {
      writeFileSync(cli.out, rendered + "\n");
    } else {
      console.log(rendered);
    }
    return est.exceedsBudget ? 1 : 0;
  }

  const allRuns: Run[] = [];
  const labels: string[] = [];
  try {
    for (const file of cli.files) {
      const resolved = resolveRescorePath(file);
      labels.push(basename(resolved));
      allRuns.push(...parseJsonlRuns(readFileSync(resolved, "utf8"), resolved));
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 2;
  }

  const report = summarizeRunMetrics(allRuns, labels);
  const rendered = cli.format === "json" ? formatRunMetricsJson(report) : formatRunMetricsText(report);
  if (cli.out) {
    writeFileSync(cli.out, rendered + "\n");
  } else {
    console.log(rendered);
  }
  return 0;
}

if (import.meta.main) {
  process.exit(runMetricsCli(Bun.argv.slice(2)));
}
