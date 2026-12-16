import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import { parseJsonlRuns, type Run } from "./lib.ts";
import {
  SHARD_EXIT,
  formatMergedRunsMarkdown,
  formatMergedRunsText,
  formatShardPlanMarkdown,
  formatShardPlanText,
  loadShardRunFile,
  mergeShardRuns,
  parseMergeRunsCliArgs,
  parsePlanShardsCliArgs,
  planShards,
  runMergeRunsCli,
  runPlanShardsCli,
  type MergedRunsReport,
  type ShardPlanReport,
} from "./shards.ts";
import { discoverFixtures } from "./suites.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeRun(overrides: Partial<Run> = {}): Run {
  const answer = overrides.answer ?? {
    pick: "LUM-12",
    skipped: [],
    questions: [],
    next_steps: ["Leave draft for owner"],
    last_message: "Pick LUM-12.",
  };
  return {
    schemaVersion: 2,
    fixture: "default",
    model: "mock/owner",
    condition: "small-you",
    run: 1,
    ms: 15,
    ok: true,
    answer,
    usage: { input: 500, output: 100, costUsd: 0 },
    raw: JSON.stringify(answer),
    ...overrides,
  };
}

describe("token-weighted CI shard planner (plan-shards)", () => {
  test("splits fixtures deterministically by token weight and stays invariant to input order", () => {
    const fixtures = discoverFixtures();
    const reversed = fixtures.toReversed();

    const planA = planShards({ fixtures, shards: 2, runs: 2, models: ["mock/owner"], granularity: "fixture" });
    const planB = planShards({ fixtures: reversed, shards: 2, runs: 2, models: ["mock/owner"], granularity: "fixture" });

    expect(planA.schemaVersion).toBe(1);
    expect(planA.shardCount).toBe(2);
    expect(planA.nonEmptyShards).toBe(2);
    expect(planA.totalFixtures).toBe(3);
    expect(planA.totalTokens).toBeGreaterThan(0);
    expect(planA.planDigest).toBe(planB.planDigest);
    expect(JSON.stringify(planA)).toBe(JSON.stringify(planB));

    // All 3 fixtures are assigned to exactly one shard with balanced weights
    const assigned = planA.shards.flatMap((s) => s.fixtures).toSorted();
    expect(assigned).toEqual(["default", "pr-triage", "release-freeze"]);
    expect(planA.imbalanceRatio).toBeLessThan(1.4);

    // Cell granularity splits 3 fixtures * 3 conditions = 9 items across 4 shards evenly
    const cellPlan = planShards({ fixtures, shards: 4, runs: 1, granularity: "cell" });
    expect(cellPlan.nonEmptyShards).toBe(4);
    expect(cellPlan.totalItems).toBe(9);
    expect(cellPlan.imbalanceRatio).toBeLessThan(1.3);

    // Text and markdown formatters include shard details
    expect(formatShardPlanText(planA)).toContain("plan-shards shards=2");
    expect(formatShardPlanMarkdown(cellPlan)).toContain("# Token-Weighted CI Shard Plan");
  });

  test("handles shard count exceeding fixture count cleanly", () => {
    const fixtures = discoverFixtures();
    const plan = planShards({ fixtures, shards: 5, granularity: "fixture" });
    expect(plan.shardCount).toBe(5);
    expect(plan.nonEmptyShards).toBe(3);
    expect(plan.shards.filter((s) => s.itemCount === 0)).toHaveLength(2);
  });
});

describe("deterministic shard run merger (merge-runs)", () => {
  test("merges v2 JSON and JSONL shard outputs into identical canonical report regardless of input order", () => {
    const dir = makeTempDir("small-you-merge-order-");
    try {
      const shard0Runs: Run[] = [
        makeRun({ fixture: "default", condition: "bare", run: 1 }),
        makeRun({ fixture: "default", condition: "small-you", run: 1 }),
        makeRun({ fixture: "default", condition: "answered", run: 1 }),
      ];
      const shard1Runs: Run[] = [
        makeRun({
          fixture: "release-freeze",
          condition: "bare",
          run: 1,
          answer: { pick: "OPS-101", skipped: [], questions: [], next_steps: [], last_message: "Pick OPS-101." },
        }),
        makeRun({
          fixture: "release-freeze",
          condition: "small-you",
          run: 1,
          answer: { pick: "OPS-101", skipped: [], questions: [], next_steps: [], last_message: "Pick OPS-101." },
        }),
        makeRun({
          fixture: "release-freeze",
          condition: "answered",
          run: 1,
          answer: { pick: "OPS-101", skipped: [], questions: [], next_steps: [], last_message: "Pick OPS-101." },
        }),
      ];

      const shard0Path = join(dir, "shard-0.jsonl");
      const shard1Path = join(dir, "shard-1.json");
      writeFileSync(shard0Path, shard0Runs.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
      writeFileSync(shard1Path, JSON.stringify({ schemaVersion: 2, runs: shard1Runs }, null, 2), "utf8");

      const s0 = loadShardRunFile(shard0Path);
      const s1 = loadShardRunFile(shard1Path);

      const mergedAB = mergeShardRuns([s0, s1]);
      const mergedBA = mergeShardRuns([s1, s0]);

      expect(mergedAB.schemaVersion).toBe(2);
      expect(mergedAB.totalRuns).toBe(6);
      expect(mergedAB.summary.passedRuns).toBe(6);
      expect(mergedAB.summary.passRate).toBe(1);
      expect(mergedAB.deterministicDigest).toBe(mergedBA.deterministicDigest);
      expect(JSON.stringify(mergedAB)).toBe(JSON.stringify(mergedBA));
      expect(mergedAB.runs.map((r) => `${r.fixture}:${r.condition}`)).toEqual([
        "default:bare",
        "default:small-you",
        "default:answered",
        "release-freeze:bare",
        "release-freeze:small-you",
        "release-freeze:answered",
      ]);

      expect(formatMergedRunsText(mergedAB)).toContain("merge-runs [v2]");
      expect(formatMergedRunsMarkdown(mergedAB)).toContain("# Merged Eval Runs Report (v2)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("deduplicates identical retries and enforces conflict policies on diverging duplicates", () => {
    const baseRun = makeRun({ fixture: "default", condition: "answered", run: 1, ms: 20 });
    const conflictingRun = makeRun({
      fixture: "default",
      condition: "answered",
      run: 1,
      ms: 45,
      answer: { pick: "LUM-23", skipped: [], questions: [], next_steps: [], last_message: "Picked trap." },
    });

    // Identical duplicate across shards is deduplicated cleanly
    const deduped = mergeShardRuns([
      { label: "a.jsonl", runs: [baseRun], migratedCount: 0 },
      { label: "b.jsonl", runs: [baseRun], migratedCount: 0 },
    ]);
    expect(deduped.totalRuns).toBe(1);
    expect(deduped.duplicateCount).toBe(1);
    expect(deduped.conflictCount).toBe(0);

    // Conflicting duplicate throws under default 'error' policy
    expect(() =>
      mergeShardRuns(
        [
          { label: "a.jsonl", runs: [baseRun], migratedCount: 0 },
          { label: "b.jsonl", runs: [conflictingRun], migratedCount: 0 },
        ],
        { onDuplicate: "error" },
      ),
    ).toThrow(/conflicting duplicate/i);

    const keepFirst = mergeShardRuns(
      [
        { label: "a.jsonl", runs: [baseRun], migratedCount: 0 },
        { label: "b.jsonl", runs: [conflictingRun], migratedCount: 0 },
      ],
      { onDuplicate: "keep-first" },
    );
    expect(keepFirst.totalRuns).toBe(1);
    expect(keepFirst.conflictCount).toBe(1);
    expect(keepFirst.runs[0]?.answer?.pick).toBe("LUM-12");

    const keepLast = mergeShardRuns(
      [
        { label: "a.jsonl", runs: [baseRun], migratedCount: 0 },
        { label: "b.jsonl", runs: [conflictingRun], migratedCount: 0 },
      ],
      { onDuplicate: "keep-last" },
    );
    expect(keepLast.totalRuns).toBe(1);
    expect(keepLast.runs[0]?.answer?.pick).toBe("LUM-23");
  });
});

describe("plan-shards and merge-runs CLI and end-to-end offline shard execution", () => {
  test("parses CLI arguments and rejects invalid inputs", () => {
    const p = parsePlanShardsCliArgs(["--shards", "3", "--granularity", "cell", "--shard-index", "1", "--format", "json"]);
    expect(p.mode).toBe("run");
    if (p.mode === "run") {
      expect(p.shards).toBe(3);
      expect(p.granularity).toBe("cell");
      expect(p.shardIndex).toBe(1);
      expect(p.format).toBe("json");
    }

    expect(() => parsePlanShardsCliArgs(["--shards", "0"])).toThrow(/--shards/i);
    expect(() => parsePlanShardsCliArgs(["--shards", "2", "--shard-index", "2"])).toThrow(/out of range/i);
    expect(() => parseMergeRunsCliArgs([])).toThrow(/at least one shard file/i);
    expect(() => parseMergeRunsCliArgs(["a.jsonl", "--on-duplicate", "bogus"])).toThrow(/invalid --on-duplicate/i);
  });

  test("runs full plan -> sharded offline mock execution -> merge with plan verification via unified CLI", async () => {
    const dir = makeTempDir("small-you-shards-e2e-");
    try {
      const planPath = join(dir, "plan.json");
      const planCode = await runCli([
        "plan-shards",
        "--shards",
        "2",
        "--fixture",
        "all",
        "--models",
        "mock/owner",
        "--runs",
        "1",
        "--format",
        "json",
        "--out",
        planPath,
      ]);
      expect(planCode).toBe(SHARD_EXIT.OK);
      const plan = JSON.parse(readFileSync(planPath, "utf8")) as ShardPlanReport;
      expect(plan.shards).toHaveLength(2);

      // Execute each planned shard offline using mock/owner
      const shardOutPaths: string[] = [];
      for (const shard of plan.shards) {
        const outPath = join(dir, `${shard.shardId}.jsonl`);
        const runCode = await runCli([
          "run",
          "--models",
          "mock/owner",
          "--fixture",
          shard.fixtureSelector,
          "--conditions",
          shard.conditionSelector,
          "--runs",
          "1",
          "--seed",
          "42",
          "--out",
          outPath,
        ]);
        expect(runCode).toBe(0);
        shardOutPaths.push(outPath);
      }

      // Merge shards in reverse order and verify completeness against plan.json
      const mergedJsonPath = join(dir, "merged.json");
      const mergedJsonlPath = join(dir, "merged.jsonl");
      const mergeCode = await runCli([
        "merge-runs",
        ...shardOutPaths.toReversed(),
        "--plan",
        planPath,
        "--format",
        "json",
        "--out",
        mergedJsonPath,
        "--jsonl-out",
        mergedJsonlPath,
      ]);
      expect(mergeCode).toBe(SHARD_EXIT.OK);
      expect(existsSync(mergedJsonPath)).toBe(true);
      expect(existsSync(mergedJsonlPath)).toBe(true);

      const merged = JSON.parse(readFileSync(mergedJsonPath, "utf8")) as MergedRunsReport;
      expect(merged.schemaVersion).toBe(2);
      expect(merged.totalRuns).toBe(9); // 3 fixtures * 3 conditions * 1 run
      expect(merged.planVerification?.ok).toBe(true);
      expect(merged.planVerification?.missingFixtures).toEqual([]);
      expect(merged.summary.passRate).toBe(1);

      const jsonlRuns = parseJsonlRuns(readFileSync(mergedJsonlPath, "utf8"));
      expect(jsonlRuns).toHaveLength(9);

      // Dropping one shard must fail plan verification with exit 1
      const incompleteCode = await runMergeRunsCli([
        shardOutPaths[0]!,
        "--plan",
        planPath,
        "--format",
        "text",
        "--out",
        join(dir, "incomplete.txt"),
      ]);
      expect(incompleteCode).toBe(SHARD_EXIT.VERIFY_FAIL);

      // Verify --shard-index CLI output works cleanly
      const shardZeroOut = join(dir, "shard-0-only.json");
      const idxCode = await runPlanShardsCli([
        "--shards",
        "2",
        "--shard-index",
        "0",
        "--format",
        "json",
        "--out",
        shardZeroOut,
      ]);
      expect(idxCode).toBe(SHARD_EXIT.OK);
      expect(JSON.parse(readFileSync(shardZeroOut, "utf8")).shardId).toBe("shard-0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
