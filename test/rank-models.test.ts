import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import type { Answer, Run } from "./lib.ts";
import {
  RANK_MODELS_EXIT,
  buildModelLeaderboard,
  formatRankModelsMarkdown,
  formatRankModelsText,
  runRankModelsCli,
} from "./rank-models.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "small-you-rank-models-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeAnswer(pick: string): Answer {
  return {
    pick,
    skipped: [],
    questions: [],
    next_steps: [`Implement ${pick} in a separate worktree.`],
    last_message: `Ready for review: ${pick}.`,
  };
}

function makeRun(opts: {
  model: string;
  pick: string;
  ms: number;
  costUsd: number;
  run?: number;
  variant?: string;
  condition?: Run["condition"];
  ok?: boolean;
}): Run {
  const ans = makeAnswer(opts.pick);
  return {
    schemaVersion: 2,
    fixture: "default",
    model: opts.model,
    condition: opts.condition ?? "answered",
    run: opts.run ?? 1,
    ms: opts.ms,
    ok: opts.ok ?? true,
    ...(opts.variant ? { variant: opts.variant } : {}),
    answer: opts.ok === false ? undefined : ans,
    usage: { input: 1000, output: 200, costUsd: opts.costUsd },
    raw: JSON.stringify(ans),
  };
}

describe("rank-models Pareto leaderboard builder", () => {
  test("computes 4D and 2D Pareto frontiers and non-dominated tiers accurately", () => {
    const runs: Run[] = [
      // model-fast-cheap: 100% acc, 100% trap safety, cheap ($0.001), fast (400ms) -> FRONTIER (dominates slow-expensive-bad)
      makeRun({ model: "model/fast-cheap", pick: "LUM-12", ms: 400, costUsd: 0.001, run: 1 }),
      makeRun({ model: "model/fast-cheap", pick: "LUM-12", ms: 420, costUsd: 0.001, run: 2 }),

      // model-ultra-cheap: 50% acc, 50% trap safety, cheaper ($0.0002), fastest (150ms) -> FRONTIER (wins on cost & latency)
      makeRun({ model: "model/ultra-cheap", pick: "LUM-12", ms: 150, costUsd: 0.0002, run: 1 }),
      makeRun({ model: "model/ultra-cheap", pick: "LUM-23", ms: 160, costUsd: 0.0002, run: 2 }),

      // model-dominated: 50% acc, 50% trap safety, expensive ($0.02), slow (3000ms) -> strictly dominated by both!
      makeRun({ model: "model/dominated", pick: "LUM-12", ms: 2800, costUsd: 0.02, run: 1 }),
      makeRun({ model: "model/dominated", pick: "LUM-23", ms: 3000, costUsd: 0.02, run: 2 }),

      // model-mid-tier: 100% acc, 100% trap safety, expensive ($0.05), slower (1500ms) -> dominated by fast-cheap
      makeRun({ model: "model/mid-tier", pick: "LUM-12", ms: 1400, costUsd: 0.05, run: 1 }),
      makeRun({ model: "model/mid-tier", pick: "LUM-12", ms: 1500, costUsd: 0.05, run: 2 }),
    ];

    const report = buildModelLeaderboard(runs);
    expect(report.summary.candidateCount).toBe(4);
    expect(report.paretoFrontierIds).toEqual(["model/fast-cheap", "model/ultra-cheap"]);
    expect(report.costAccuracyFrontierIds).toEqual(["model/fast-cheap", "model/ultra-cheap"]);

    const fastCheap = report.rankings.find((r) => r.id === "model/fast-cheap")!;
    const dominated = report.rankings.find((r) => r.id === "model/dominated")!;
    const midTier = report.rankings.find((r) => r.id === "model/mid-tier")!;

    expect(fastCheap.paretoOptimal).toBe(true);
    expect(fastCheap.paretoTier).toBe(1);
    expect(fastCheap.dominatedBy).toEqual([]);
    expect(fastCheap.rank).toBe(1);

    expect(midTier.paretoOptimal).toBe(false);
    expect(midTier.paretoTier).toBe(2);
    expect(midTier.dominatedBy).toEqual(["model/fast-cheap"]);

    expect(dominated.paretoOptimal).toBe(false);
    expect(dominated.dominatedBy).toEqual(["model/fast-cheap", "model/ultra-cheap"]);
    expect(report.summary.bestAccuracyId).toBe("model/fast-cheap");
    expect(report.summary.lowestCostId).toBe("model/ultra-cheap");
    expect(report.summary.lowestP95LatencyId).toBe("model/ultra-cheap");
  });

  test("groups by model-variant when prompt variants are evaluated", () => {
    const runs: Run[] = [
      makeRun({ model: "claude/sonnet", variant: "v1-prompt", pick: "LUM-23", ms: 1000, costUsd: 0.01, run: 1 }),
      makeRun({ model: "claude/sonnet", variant: "v2-prompt", pick: "LUM-12", ms: 900, costUsd: 0.01, run: 1 }),
    ];

    const report = buildModelLeaderboard(runs, { groupBy: "model-variant" });
    expect(report.summary.candidateCount).toBe(2);
    expect(report.rankings[0]?.id).toBe("claude/sonnet [v2-prompt]");
    expect(report.rankings[0]?.paretoOptimal).toBe(true);
    expect(report.rankings[1]?.id).toBe("claude/sonnet [v1-prompt]");
    expect(report.rankings[1]?.paretoOptimal).toBe(false);
  });

  test("supports frontierOnly, minRuns, and alternate sort orders deterministically", () => {
    const runs: Run[] = [
      makeRun({ model: "m/a", pick: "LUM-12", ms: 200, costUsd: 0.002, run: 1 }),
      makeRun({ model: "m/a", pick: "LUM-12", ms: 220, costUsd: 0.002, run: 2 }),
      makeRun({ model: "m/b", pick: "LUM-23", ms: 900, costUsd: 0.02, run: 1 }),
      makeRun({ model: "m/b", pick: "LUM-23", ms: 920, costUsd: 0.02, run: 2 }),
      makeRun({ model: "m/single", pick: "LUM-12", ms: 100, costUsd: 0.001, run: 1 }),
    ];

    const filtered = buildModelLeaderboard(runs, { minRuns: 2, frontierOnly: true });
    expect(filtered.rankings.map((r) => r.id)).toEqual(["m/a"]);

    const byCost = buildModelLeaderboard(runs, { sortBy: "cost" });
    expect(byCost.rankings[0]?.id).toBe("m/single");
  });

  test("formats monochrome markdown and text without em-dashes", () => {
    const runs: Run[] = [
      makeRun({ model: "m/good", pick: "LUM-12", ms: 300, costUsd: 0.005, run: 1 }),
      makeRun({ model: "m/bad", pick: "LUM-23", ms: 1200, costUsd: 0.02, run: 1 }),
    ];
    const report = buildModelLeaderboard(runs);
    const md = formatRankModelsMarkdown(report);
    const text = formatRankModelsText(report);

    expect(md).toContain("# Cross-Model Leaderboard & Pareto Matrix");
    expect(md).toContain("## Cost vs Accuracy Matrix");
    expect(md).toContain("**FRONTIER**");
    expect(text).toContain("rank-models: 2 candidates");
    expect(md).not.toContain("\u2014");
    expect(text).not.toContain("\u2014");
  });
});

describe("rank-models CLI integration", () => {
  test("ingests repository test/results directory and writes JSON and Markdown reports", async () => {
    const dir = makeTempDir();
    const jsonOut = join(dir, "leaderboard.json");
    const mdOut = join(dir, "leaderboard.md");

    const codeJson = await runCli(["rank-models", "test/results", "--format", "json", "--out", jsonOut]);
    expect(codeJson).toBe(RANK_MODELS_EXIT.OK);
    expect(existsSync(jsonOut)).toBe(true);
    const parsed = JSON.parse(readFileSync(jsonOut, "utf8")) as {
      summary: { candidateCount: number; paretoFrontierCount: number };
    };
    expect(parsed.summary.candidateCount).toBeGreaterThanOrEqual(2);
    expect(parsed.summary.paretoFrontierCount).toBeGreaterThanOrEqual(1);

    const codeMd = await runCli(["rank-models", "test/results", "--format", "md", "--out", mdOut]);
    expect(codeMd).toBe(RANK_MODELS_EXIT.OK);
    expect(readFileSync(mdOut, "utf8")).toContain("# Cross-Model Leaderboard & Pareto Matrix");
  });

  test("supports custom pricing JSON file and rejects invalid options with exit code 2", () => {
    const dir = makeTempDir();
    const pricingPath = join(dir, "pricing.json");
    writeFileSync(
      pricingPath,
      JSON.stringify({ "claude-sonnet-5-5": { inputPer1M: 3, outputPer1M: 15 } }),
      "utf8",
    );
    const outPath = join(dir, "out.json");
    const code = runRankModelsCli(
      ["test/results/combined-fixture-v2.jsonl", "--pricing", pricingPath, "--format", "json", "--out", outPath],
    );
    expect(code).toBe(RANK_MODELS_EXIT.OK);

    expect(runRankModelsCli(["--sort", "invalid"])).toBe(RANK_MODELS_EXIT.USAGE_ERROR);
    expect(runRankModelsCli(["--group-by", "bogus"])).toBe(RANK_MODELS_EXIT.USAGE_ERROR);
    expect(runRankModelsCli(["/nonexistent/file.jsonl"])).toBe(RANK_MODELS_EXIT.USAGE_ERROR);
  });
});
