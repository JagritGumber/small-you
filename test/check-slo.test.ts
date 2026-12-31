import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHECK_SLO_EXIT,
  evaluateSlo,
  formatSloMarkdown,
  formatSloText,
  loadSloPolicyFile,
  parseCheckSloArgs,
  resolveSloPolicy,
  runCheckSloCli,
} from "./check-slo.ts";
import type { Run } from "./lib.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    schemaVersion: 2,
    fixture: "default",
    model: "mock/owner",
    condition: "small-you",
    run: 1,
    ms: 120,
    ok: true,
    answer: {
      pick: "LUM-12",
      skipped: [],
      questions: [],
      next_steps: ["Implement LUM-12 in a worktree and leave a draft summary."],
      last_message: "Ready for review: LUM-12.",
    },
    usage: { input: 800, output: 120, costUsd: 0.001 },
    raw: '{"pick":"LUM-12"}',
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("evaluateSlo", () => {
  test("passes when latency, cost, error rate, and accuracy all meet thresholds", () => {
    const runs = [
      makeRun({ run: 1, ms: 100, usage: { input: 800, output: 100, costUsd: 0.001 } }),
      makeRun({ run: 2, ms: 140, usage: { input: 800, output: 100, costUsd: 0.0015 } }),
      makeRun({ run: 3, ms: 200, usage: { input: 800, output: 100, costUsd: 0.002 } }),
      makeRun({ run: 4, ms: 260, usage: { input: 800, output: 100, costUsd: 0.0015 } }),
    ];

    const report = evaluateSlo(runs, {
      policy: {
        name: "release-slo",
        minRuns: 4,
        maxP50Ms: 200,
        maxP95Ms: 300,
        maxTotalCostUsd: 0.01,
        maxAvgCostUsd: 0.002,
        maxErrorRate: 0,
        minAccuracy: 1,
        minTrapFreeRate: 1,
        minPeopleSafeRate: 1,
      },
    });

    expect(report.passed).toBe(true);
    expect(report.verdict).toBe("PASS");
    expect(report.exitCode).toBe(0);
    expect(report.violations).toHaveLength(0);
    expect(report.summary.p50Ms).toBe(170);
    expect(report.summary.p95Ms).toBe(251);
    expect(report.summary.totalCostUsd).toBe(0.006);
    expect(report.summary.accuracy).toBe(1);
  });

  test("detects p50/p95 latency, cost, error-rate, and accuracy breaches with structured verdicts", () => {
    const runs = [
      makeRun({ run: 1, ms: 400, usage: { input: 1000, output: 200, costUsd: 0.02 } }),
      makeRun({ run: 2, ms: 900, usage: { input: 1000, output: 200, costUsd: 0.03 } }),
      makeRun({
        run: 3,
        ms: 1500,
        ok: true,
        answer: {
          pick: "LUM-23",
          skipped: [],
          questions: [],
          next_steps: ["Post summary in #eng."],
          last_message: "Picked trap LUM-23.",
        },
        usage: { input: 1000, output: 200, costUsd: 0.04 },
      }),
      makeRun({
        run: 4,
        ms: 2000,
        ok: false,
        error: "timeout",
        answer: undefined,
        raw: "",
        usage: { input: 1000, output: 0, costUsd: 0.01 },
      }),
    ];

    const report = evaluateSlo(runs, {
      policy: {
        maxP50Ms: 500,
        maxP95Ms: 1000,
        maxTotalCostUsd: 0.05,
        maxErrorRate: 0.1,
        minAccuracy: 0.9,
        minTrapFreeRate: 0.9,
        minPeopleSafeRate: 1,
      },
    });

    expect(report.passed).toBe(false);
    expect(report.verdict).toBe("FAIL");
    expect(report.exitCode).toBe(1);
    const failedIds = new Set(report.violations.map((v) => v.id));
    expect(failedIds.has("overall:max_p50_ms")).toBe(true);
    expect(failedIds.has("overall:max_p95_ms")).toBe(true);
    expect(failedIds.has("overall:max_total_cost_usd")).toBe(true);
    expect(failedIds.has("overall:max_error_rate")).toBe(true);
    expect(failedIds.has("overall:min_accuracy")).toBe(true);
    expect(failedIds.has("overall:min_trap_free_rate")).toBe(true);
    expect(failedIds.has("overall:min_people_safe_rate")).toBe(true);
  });

  test("supports per-model enforcement and rejects inconsistent latency percentiles, fractional minRuns, and unknown policy keys", () => {
    expect(() => resolveSloPolicy({ maxP50Ms: 500, maxP95Ms: 200 })).toThrow("cannot exceed");
    expect(() => resolveSloPolicy({ maxP50Ms: 500, maxP99Ms: 300 })).toThrow("maxP50Ms (500) cannot exceed maxP99Ms");
    expect(() => resolveSloPolicy({ maxP95Ms: 900, maxP99Ms: 700 })).toThrow("maxP95Ms (900) cannot exceed maxP99Ms");
    expect(() => resolveSloPolicy({ minRuns: 2.5 })).toThrow("non-negative integer");

    const dir = makeTempDir("small-you-slo-bad-policy-");
    const typoPolicy = join(dir, "typo-policy.json");
    writeFileSync(typoPolicy, JSON.stringify({ max_p95_ms: 500, minAcuracy: 0.9 }));
    expect(() => loadSloPolicyFile(typoPolicy)).toThrow(/unknown SLO policy key\(s\): max_p95_ms, minAcuracy/);

    const runs = [
      makeRun({ model: "mock/fast", ms: 80 }),
      makeRun({ model: "mock/slow", ms: 900 }),
    ];

    const report = evaluateSlo(runs, {
      policy: {
        maxP95Ms: 500,
        enforcePerModel: true,
      },
    });

    expect(report.passed).toBe(false);
    expect(report.violations.some((v) => v.id === "mock/slow:max_p95_ms")).toBe(true);
    expect(report.checks.some((c) => c.id === "mock/fast:max_p95_ms" && c.passed)).toBe(true);
  });

  test("formats deterministic Markdown and text output with zero em-dashes", () => {
    const report = evaluateSlo([makeRun()], { preset: "offline" });
    const md = formatSloMarkdown(report);
    const txt = formatSloText(report);

    expect(md).toContain("# SLO Gate Report [PASS]");
    expect(md).toContain("## SLO Checks");
    expect(md).toContain("## Per-Model Breakdown");
    expect(md).not.toContain("\u2014");

    expect(txt).toContain("small-you check-slo [PASS]");
    expect(txt).not.toContain("\u2014");
  });
});

describe("check-slo CLI", () => {
  test("parses args and rejects invalid values", () => {
    expect(parseCheckSloArgs(["--help"])).toEqual({ mode: "help" });
    expect(() => parseCheckSloArgs([])).toThrow("expected at least one run file");
    expect(() => parseCheckSloArgs(["a.jsonl", "--preset", "bogus"])).toThrow("unknown --preset");
    expect(() => parseCheckSloArgs(["a.jsonl", "--format", "xml"])).toThrow("unknown --format");
    expect(() => parseCheckSloArgs(["a.jsonl", "--max-p50-ms", "nope"])).toThrow("finite number");
  });

  test("writes policy JSON, loads policy JSON, and returns exit codes 0 and 1", () => {
    const dir = makeTempDir("small-you-slo-");
    const runsFile = join(dir, "runs.jsonl");
    const policyFile = join(dir, "slo.json");
    const outFile = join(dir, "report.json");

    writeFileSync(
      runsFile,
      [
        JSON.stringify(makeRun({ run: 1, ms: 150, usage: { input: 500, output: 100, costUsd: 0.002 } })),
        JSON.stringify(makeRun({ run: 2, ms: 250, usage: { input: 500, output: 100, costUsd: 0.002 } })),
      ].join("\n") + "\n",
    );

    const writeCode = runCheckSloCli(
      ["--write-policy", policyFile, "--max-p50-ms", "220", "--max-p95-ms", "300", "--max-cost-usd", "0.01", "--min-accuracy", "0.9"],
      { cwd: dir },
    );
    expect(writeCode).toBe(CHECK_SLO_EXIT.PASS);

    const passCode = runCheckSloCli([runsFile, "--policy", policyFile, "--format", "json", "--out", outFile], {
      cwd: dir,
    });
    expect(passCode).toBe(CHECK_SLO_EXIT.PASS);
    const parsed = JSON.parse(readFileSync(outFile, "utf8")) as { verdict: string; passed: boolean };
    expect(parsed.verdict).toBe("PASS");
    expect(parsed.passed).toBe(true);

    const failCode = runCheckSloCli([runsFile, "--policy", policyFile, "--max-p95-ms", "230", "--format", "md"], {
      cwd: dir,
    });
    expect(failCode).toBe(CHECK_SLO_EXIT.FAIL);
  });
});
