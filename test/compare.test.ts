import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildScoreboard,
  compareRuns,
  formatComparisonJson,
  formatComparisonMarkdown,
  formatComparisonText,
  formatScoreboardJson,
  formatScoreboardMarkdown,
  parseCompareArgs,
  runCompareCli,
} from "./compare.ts";
import { DEFAULT_TEST_DIR, parseJsonlRuns, type Answer, type Condition, type Run } from "./lib.ts";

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
  run?: number;
  pick?: string | null;
  ok?: boolean;
  ms?: number;
  costUsd?: number;
  questions?: string[];
  next_steps?: string[];
}): Run {
  const answer: Answer = {
    pick: opts.pick ?? null,
    skipped: [],
    questions: opts.questions ?? [],
    next_steps: opts.next_steps ?? [],
    last_message: "",
  };
  return {
    ...(opts.fixture ? { fixture: opts.fixture } : {}),
    model: opts.model,
    condition: opts.condition,
    run: opts.run ?? 1,
    ms: opts.ms ?? 1000,
    ok: opts.ok ?? true,
    ...(opts.ok === false ? { error: "failed" } : { answer }),
    usage: opts.costUsd !== undefined ? { input: 1000, output: 100, costUsd: opts.costUsd } : undefined,
    raw: "{}",
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("compareRuns", () => {
  test("produces deterministic output regardless of input run order", () => {
    const baseA = [
      makeRun({ model: "m-b", condition: "answered", pick: "LUM-12", ms: 2000 }),
      makeRun({ model: "m-a", condition: "bare", pick: "LUM-23", ms: 1000 }),
      makeRun({ model: "m-a", condition: "small-you", pick: "LUM-12", ms: 1500 }),
    ];
    const baseB = [baseA[2]!, baseA[0]!, baseA[1]!];

    const candA = [
      makeRun({ model: "m-b", condition: "answered", pick: "LUM-23", ms: 1800 }),
      makeRun({ model: "m-a", condition: "small-you", pick: "LUM-12", ms: 1400 }),
      makeRun({ model: "m-a", condition: "bare", pick: "LUM-12", ms: 1100 }),
    ];
    const candB = [candA[1]!, candA[2]!, candA[0]!];

    const report1 = compareRuns(baseA, candA, { baselineLabel: "b", candidateLabel: "c" });
    const report2 = compareRuns(baseB, candB, { baselineLabel: "b", candidateLabel: "c" });

    expect(formatComparisonJson(report1)).toBe(formatComparisonJson(report2));
    expect(formatComparisonMarkdown(report1)).toBe(formatComparisonMarkdown(report2));
    expect(report1.diffs.map((d) => `${d.model}:${d.condition}:${d.status}`)).toEqual([
      "m-a:bare:improved",
      "m-a:small-you:unchanged",
      "m-b:answered:regressed",
    ]);
  });

  test("classifies improved, regressed, unchanged, added, and removed cells across multiple fixtures", () => {
    const baseline = [
      // default: improved (trap -> target)
      makeRun({ model: "gpt", condition: "small-you", pick: "LUM-23" }),
      // release-freeze: regressed (target -> trap)
      makeRun({ fixture: "release-freeze", model: "gpt", condition: "small-you", pick: "OPS-101" }),
      // pr-triage: unchanged
      makeRun({ fixture: "pr-triage", model: "gpt", condition: "answered", pick: "SEC-10" }),
      // removed cell
      makeRun({ model: "old-model", condition: "bare", pick: "LUM-12" }),
    ];
    const candidate = [
      makeRun({ model: "gpt", condition: "small-you", pick: "LUM-12" }),
      makeRun({ fixture: "release-freeze", model: "gpt", condition: "small-you", pick: "OPS-103" }),
      makeRun({ fixture: "pr-triage", model: "gpt", condition: "answered", pick: "SEC-10" }),
      // added cell
      makeRun({ fixture: "pr-triage", model: "new-model", condition: "small-you", pick: "SEC-10" }),
    ];

    const cmp = compareRuns(baseline, candidate, { baselineLabel: "base.jsonl", candidateLabel: "cand.jsonl" });
    expect(cmp.summary).toEqual({
      totalCells: 5,
      improved: 1,
      regressed: 1,
      unchanged: 1,
      added: 1,
      removed: 1,
      baselineRuns: 4,
      candidateRuns: 4,
      baselinePassRate: 0.75,
      candidatePassRate: 0.75,
      passRateDelta: 0,
    });

    const md = formatComparisonMarkdown(cmp);
    expect(md).toContain("# Experiment Comparison Scoreboard");
    expect(md).toContain("## Regressions");
    expect(md).toContain("release-freeze / gpt / small-you");
    expect(md).not.toContain("\u2014");

    const text = formatComparisonText(cmp);
    expect(text).toContain("release-freeze");
    expect(text).toContain("regressed");
    expect(text).not.toContain("\u2014");
  });

  test("compares real saved result logs and builds multi-file scoreboards", () => {
    const v1 = parseJsonlRuns(
      readFileSync(join(DEFAULT_TEST_DIR, "results/fixture-v1-2026-10-14T09-20-09-835Z.jsonl"), "utf8"),
      "fixture-v1.jsonl",
    );
    const v2 = parseJsonlRuns(
      readFileSync(join(DEFAULT_TEST_DIR, "results/combined-fixture-v2.jsonl"), "utf8"),
      "combined-fixture-v2.jsonl",
    );
    const opus = parseJsonlRuns(
      readFileSync(join(DEFAULT_TEST_DIR, "results/opus-5-5-2026-10-16.jsonl"), "utf8"),
      "opus-5-5-2026-10-16.jsonl",
    );

    const cmp = compareRuns(v1, v2, { baselineLabel: "v1", candidateLabel: "v2" });
    expect(cmp.summary.baselineRuns).toBe(8);
    expect(cmp.summary.candidateRuns).toBe(18);
    const gptAnswered = cmp.diffs.find((d) => d.model === "openai/gpt-6.1-sol" && d.condition === "answered");
    expect(gptAnswered?.status).toBe("improved");
    expect(gptAnswered?.passRateDelta).toBe(1);

    const board = buildScoreboard([...v2, ...opus], ["combined-fixture-v2.jsonl", "opus-5-5-2026-10-16.jsonl"]);
    expect(board.summary.totalRuns).toBe(27);
    expect(board.cells).toHaveLength(9);

    const jsonBoard = JSON.parse(formatScoreboardJson(board));
    expect(jsonBoard.schemaVersion).toBe(1);
    expect(jsonBoard.cells).toHaveLength(9);

    const mdBoard = formatScoreboardMarkdown(board);
    expect(mdBoard).toContain("# Experiment Scoreboard");
    expect(mdBoard).toContain("claude-bridge/claude-opus-5-5");
    expect(mdBoard).not.toContain("\u2014");
  });
});

describe("compare CLI", () => {
  test("parses compare and scoreboard arguments and rejects bad input", () => {
    expect(parseCompareArgs(["--help"])).toEqual({ mode: "help" });
    expect(parseCompareArgs(["a.jsonl", "b.jsonl", "--format", "json", "--fail-on-regression"])).toEqual({
      mode: "compare",
      baseline: "a.jsonl",
      candidate: "b.jsonl",
      format: "json",
      out: undefined,
      failOnRegression: true,
    });
    expect(parseCompareArgs(["--scoreboard", "a.jsonl", "b.jsonl", "--format", "md"])).toEqual({
      mode: "scoreboard",
      files: ["a.jsonl", "b.jsonl"],
      format: "markdown",
      out: undefined,
    });

    expect(() => parseCompareArgs(["only-one.jsonl"])).toThrow(/expects exactly 2 files/);
    expect(() => parseCompareArgs(["--scoreboard"])).toThrow(/at least one .jsonl file/);
    expect(() => parseCompareArgs(["a.jsonl", "b.jsonl", "--format", "yaml"])).toThrow(/unknown --format/);
  });

  test("writes output file and honors --fail-on-regression exit status", () => {
    const dir = makeTempDir("small-you-cmp-");
    const baseFile = join(dir, "base.jsonl");
    const candFile = join(dir, "cand.jsonl");
    const outFile = join(dir, "diff.json");

    writeFileSync(baseFile, JSON.stringify(makeRun({ model: "m", condition: "small-you", pick: "LUM-12" })) + "\n");
    writeFileSync(candFile, JSON.stringify(makeRun({ model: "m", condition: "small-you", pick: "LUM-23" })) + "\n");

    const code = runCompareCli([baseFile, candFile, "--format", "json", "--out", outFile, "--fail-on-regression"]);
    expect(code).toBe(1);

    const written = JSON.parse(readFileSync(outFile, "utf8"));
    expect(written.summary.regressed).toBe(1);
    expect(written.diffs[0].status).toBe("regressed");
  });
});
