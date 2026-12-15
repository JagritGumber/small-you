import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import { DEFAULT_TEST_DIR, parseJsonlRuns, type Condition, type Run } from "./lib.ts";
import {
  computePercentile,
  estimateExperimentBudget,
  estimateTokenCostUsd,
  estimateTokens,
  formatBudgetEstimateJson,
  formatBudgetEstimateText,
  formatRunMetricsJson,
  formatRunMetricsText,
  normalizeModelRateKey,
  parseMetricsArgs,
  resolveModelPricing,
  runMetricsCli,
  summarizeLatency,
  summarizeRunMetrics,
  summarizeUsageAndCost,
} from "./metrics.ts";
import { parseCliArgs } from "./run.ts";
import { discoverFixtures, resolveFixtures } from "./suites.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRun(opts: {
  fixture?: string;
  model: string;
  condition: Condition;
  ms: number;
  ok?: boolean;
  usage?: { input: number; output: number; costUsd: number | null };
  raw?: string;
}): Run {
  return {
    ...(opts.fixture ? { fixture: opts.fixture } : {}),
    model: opts.model,
    condition: opts.condition,
    run: 1,
    ms: opts.ms,
    ok: opts.ok ?? true,
    usage: opts.usage,
    raw: opts.raw ?? '{"pick":"LUM-12"}',
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("token and cost-budget estimator", () => {
  test("estimates tokens and resolves provider-prefixed and custom pricing deterministically", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("   ")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcdefgh")).toBe(2);

    expect(normalizeModelRateKey("gemini-api/gemini-4-argon:high")).toBe("gemini-4-argon");
    expect(normalizeModelRateKey("openai-decisions/gpt-6-luna")).toBe("gpt-6-luna");
    expect(normalizeModelRateKey("claude-bridge/claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
    expect(normalizeModelRateKey("mock/judgment")).toBe("mock");
    expect(normalizeModelRateKey("replay/results/a.jsonl#m")).toBe("replay");

    const geminiRate = resolveModelPricing("gemini-api/gemini-4-argon:high");
    expect(geminiRate).toEqual({ inputPer1M: 2, outputPer1M: 10, defaultOutputTokens: 600 });
    expect(estimateTokenCostUsd(1000, 500, geminiRate!)).toBeCloseTo(0.007, 6);

    const mockRate = resolveModelPricing("mock/owner");
    expect(mockRate?.inputPer1M).toBe(0);
    expect(mockRate?.outputPer1M).toBe(0);

    expect(resolveModelPricing("unknown/custom-model")).toBeNull();
    expect(
      resolveModelPricing("unknown/custom-model", {
        "custom-model": { inputPer1M: 1, outputPer1M: 4 },
      }),
    ).toEqual({ inputPer1M: 1, outputPer1M: 4 });
  });

  test("estimates multi-fixture experiment budget, flags unknown models, and enforces maxBudgetUsd", () => {
    const fixtures = discoverFixtures(DEFAULT_TEST_DIR);
    const est1 = estimateExperimentBudget({
      fixtures,
      models: ["gemini-api/gemini-4-argon:high", "openai-decisions/gpt-6-luna", "mock/judgment", "custom/mystery"],
      conditions: ["bare", "small-you", "answered"],
      runsPerCell: 2,
      maxBudgetUsd: 10,
    });
    const est2 = estimateExperimentBudget({
      fixtures,
      models: ["gemini-api/gemini-4-argon:high", "openai-decisions/gpt-6-luna", "mock/judgment", "custom/mystery"],
      conditions: ["bare", "small-you", "answered"],
      runsPerCell: 2,
      maxBudgetUsd: 10,
    });

    // Purely deterministic across invocations.
    expect(formatBudgetEstimateJson(est1)).toBe(formatBudgetEstimateJson(est2));
    // 3 fixtures * 4 models * 3 conditions * 2 runs = 72 calls.
    expect(est1.totalCalls).toBe(72);
    expect(est1.cells).toHaveLength(36);
    expect(est1.unknownPricingModels).toEqual(["custom/mystery"]);
    expect(est1.knownCostUsd).toBeGreaterThan(0);
    expect(est1.exceedsBudget).toBe(false);

    // Decisions API cells estimate 0 output tokens.
    const decCells = est1.cells.filter((c) => c.model === "openai-decisions/gpt-6-luna");
    expect(decCells.every((c) => c.outputTokensPerRun === 0)).toBe(true);

    // Mock cells cost $0.
    const mockCells = est1.cells.filter((c) => c.model === "mock/judgment");
    expect(mockCells.every((c) => c.estimatedCostUsd === 0)).toBe(true);

    // Tight maxBudgetUsd triggers exceedsBudget cleanly.
    const tight = estimateExperimentBudget({
      fixtures: resolveFixtures("default"),
      models: ["claude-bridge/claude-opus-5-5"],
      conditions: ["small-you"],
      runsPerCell: 3,
      maxBudgetUsd: 0.001,
    });
    expect(tight.exceedsBudget).toBe(true);

    const text = formatBudgetEstimateText(tight);
    expect(text).toContain("small-you budget [OVER_BUDGET]");
    expect(text).not.toContain("\u2014");
  });
});

describe("latency and cost summary helpers", () => {
  test("computes exact percentiles and handles empty and single-element inputs", () => {
    expect(computePercentile([], 50)).toBeNull();
    expect(computePercentile([420], 95)).toBe(420);
    // Linear interpolation on [100, 200, 300, 400, 500]
    expect(computePercentile([500, 100, 400, 200, 300], 50)).toBe(300);
    expect(computePercentile([500, 100, 400, 200, 300], 90)).toBe(460);
    expect(computePercentile([500, 100, 400, 200, 300], 95)).toBe(480);
    expect(computePercentile([500, 100, 400, 200, 300], 99)).toBe(496);
    expect(() => computePercentile([10], 101)).toThrow(/percentile/);
  });

  test("summarizes latency and usage/cost across synthetic runs and real saved JSONL logs", () => {
    const synthetic: Run[] = [
      makeRun({ model: "gemini-api/gemini-4-argon:high", condition: "bare", ms: 1000, usage: { input: 2000, output: 500, costUsd: 0.009 } }),
      makeRun({ model: "gemini-api/gemini-4-argon:high", condition: "small-you", ms: 2000, usage: { input: 3000, output: 400, costUsd: null } }),
      makeRun({ model: "mock/owner", condition: "answered", ms: 150, ok: false }),
    ];

    const lat = summarizeLatency(synthetic);
    expect(lat.count).toBe(3);
    expect(lat.okCount).toBe(2);
    expect(lat.errorCount).toBe(1);
    expect(lat.minMs).toBe(150);
    expect(lat.medianMs).toBe(1000);
    expect(lat.maxMs).toBe(2000);

    const cost = summarizeUsageAndCost(synthetic);
    expect(cost.totalRuns).toBe(3);
    expect(cost.runsWithUsage).toBe(2);
    expect(cost.reportedCostUsd).toBeCloseTo(0.009, 6);
    // Run 2 estimated from gemini-4-argon rate: (3000*2 + 400*10)/1e6 = 0.010; total = 0.019.
    expect(cost.estimatedCostUsd).toBeCloseTo(0.019, 6);
    expect(cost.byModel).toHaveLength(2);

    const v2 = parseJsonlRuns(
      readFileSync(join(DEFAULT_TEST_DIR, "results/combined-fixture-v2.jsonl"), "utf8"),
      "combined-fixture-v2.jsonl",
    );
    const summary = summarizeRunMetrics(v2, ["combined-fixture-v2.jsonl"]);
    expect(summary.latency.count).toBe(18);
    expect(summary.latency.minMs).toBeGreaterThan(0);
    expect(summary.latency.p95Ms).toBeGreaterThanOrEqual(summary.latency.medianMs!);
    expect(summary.groups).toHaveLength(6);

    const text = formatRunMetricsText(summary);
    expect(text).toContain("small-you metrics runs=18");
    expect(text).toContain("p50=");
    expect(text).toContain("p95=");
    expect(text).not.toContain("\u2014");
    expect(formatRunMetricsJson(summary)).not.toContain("\u2014");
  });
});

describe("metrics CLI and run.ts --estimate integration", () => {
  test("parses metrics and run --estimate/--max-budget arguments cleanly", () => {
    expect(parseMetricsArgs(["--help"])).toEqual({ mode: "help" });
    expect(
      parseMetricsArgs([
        "--estimate",
        "--models",
        "mock/owner,gemini-api/gemini-4-argon:high",
        "--runs",
        "2",
        "--max-budget",
        "0.5",
        "--format",
        "json",
      ]),
    ).toEqual({
      mode: "estimate",
      models: ["mock/owner", "gemini-api/gemini-4-argon:high"],
      conditions: ["bare", "small-you", "answered"],
      runs: 2,
      maxBudgetUsd: 0.5,
      format: "json",
    });

    expect(
      parseCliArgs(["--models", "mock/owner", "--runs", "2", "--estimate", "--max-budget", "0.25"]),
    ).toEqual({
      mode: "run",
      models: ["mock/owner"],
      conditions: ["bare", "small-you", "answered"],
      runs: 2,
      estimate: true,
      maxBudgetUsd: 0.25,
    });

    expect(() => parseMetricsArgs([])).toThrow(/pass at least one .jsonl file/);
    expect(() => parseMetricsArgs(["--estimate"])).toThrow(/--models/);
    expect(() => parseCliArgs(["--models", "mock/owner", "--max-budget=-1"])).toThrow(/non-negative/);
    expect(() => parseCliArgs(["--models", "mock/owner", "--max-budget", "abc"])).toThrow(/non-negative/);
  });

  test("executes metrics summary and budget estimation via standalone and unified CLI", async () => {
    const dir = makeTempDir("small-you-metrics-cli-");
    const outSummary = join(dir, "summary.json");
    const outBudget = join(dir, "budget.json");

    expect(
      runMetricsCli(["test/results/combined-fixture-v2.jsonl", "--format", "json", "--out", outSummary]),
    ).toBe(0);
    const parsedSummary = JSON.parse(readFileSync(outSummary, "utf8"));
    expect(parsedSummary.latency.count).toBe(18);

    // Budget within cap -> exit 0.
    expect(
      await runCli([
        "metrics",
        "--estimate",
        "--models",
        "mock/owner,gemini-api/gemini-4-argon:high",
        "--fixture",
        "all",
        "--runs",
        "1",
        "--max-budget",
        "5",
        "--format",
        "json",
        "--out",
        outBudget,
      ]),
    ).toBe(0);
    const parsedBudget = JSON.parse(readFileSync(outBudget, "utf8"));
    expect(parsedBudget.exceedsBudget).toBe(false);
    expect(parsedBudget.totalCalls).toBe(18);

    // Budget exceeded -> exit 1.
    expect(
      runMetricsCli([
        "--estimate",
        "--models",
        "claude-bridge/claude-opus-5-5",
        "--runs",
        "3",
        "--max-budget",
        "0.0001",
        "--out",
        outBudget,
      ]),
    ).toBe(1);

    // Missing file -> exit 2.
    expect(runMetricsCli([join(dir, "does-not-exist.jsonl")])).toBe(2);
  });
});
