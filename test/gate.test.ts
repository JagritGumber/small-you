import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import {
  GATE_EXIT,
  evaluateGate,
  formatGateJson,
  formatGateMarkdown,
  formatGateText,
  parseGateArgs,
  runGateCli,
  validateThresholds,
} from "./gate.ts";
import { type Answer, type Condition, type Run } from "./lib.ts";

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
    ...(opts.ok === false ? { error: "provider error" } : { answer }),
    raw: "{}",
  };
}

function writeJsonl(path: string, runs: Run[]): void {
  writeFileSync(path, runs.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("evaluateGate", () => {
  test("passes with exitCode 0 when candidate matches or improves on baseline", () => {
    const baseline = [
      makeRun({ model: "m", condition: "bare", pick: "LUM-23" }),
      makeRun({ model: "m", condition: "small-you", pick: "LUM-12" }),
      makeRun({ model: "m", condition: "answered", pick: "LUM-12" }),
    ];
    const candidate = [
      makeRun({ model: "m", condition: "bare", pick: "LUM-12" }),
      makeRun({ model: "m", condition: "small-you", pick: "LUM-12" }),
      makeRun({ model: "m", condition: "answered", pick: "LUM-12" }),
    ];

    const report = evaluateGate(baseline, candidate, { baselineLabel: "base", candidateLabel: "cand" });
    expect(report.passed).toBe(true);
    expect(report.exitCode).toBe(GATE_EXIT.PASS);
    expect(report.violations).toEqual([]);
    expect(report.summary.trapDelta).toBe(-1);

    const text = formatGateText(report);
    expect(text).toContain("small-you gate [PASS]");
    expect(text).not.toContain("\u2014");

    const md = formatGateMarkdown(report);
    expect(md).toContain("# Regression Gate [PASS]");
    expect(md).not.toContain("\u2014");
  });

  test("enforces max-drop and max-cell-drop thresholds accurately", () => {
    const baseline = [
      makeRun({ model: "m", condition: "small-you", run: 1, pick: "LUM-12" }),
      makeRun({ model: "m", condition: "small-you", run: 2, pick: "LUM-12" }),
      makeRun({ model: "m", condition: "answered", run: 1, pick: "LUM-12" }),
      makeRun({ model: "m", condition: "answered", run: 2, pick: "LUM-12" }),
    ];
    // 1 of 4 fails (overall drop = 0.25, small-you cell drop = 0.50; non-trap wrong pick: null)
    const candidate = [
      makeRun({ model: "m", condition: "small-you", run: 1, pick: "LUM-12" }),
      makeRun({ model: "m", condition: "small-you", run: 2, pick: null }),
      makeRun({ model: "m", condition: "answered", run: 1, pick: "LUM-12" }),
      makeRun({ model: "m", condition: "answered", run: 2, pick: "LUM-12" }),
    ];

    const strict = evaluateGate(baseline, candidate, { thresholds: { maxDrop: 0.1 } });
    expect(strict.passed).toBe(false);
    expect(strict.exitCode).toBe(GATE_EXIT.FAIL);
    expect(strict.violations.map((v) => v.code)).toEqual(["OVERALL_PASS_RATE_DROP", "CELL_PASS_RATE_DROP"]);

    // Tolerate 25pp overall drop and 50pp cell drop -> passes right on the boundary.
    const relaxed = evaluateGate(baseline, candidate, {
      thresholds: { maxDrop: 0.25, maxCellDrop: 0.5 },
    });
    expect(relaxed.passed).toBe(true);
    expect(relaxed.exitCode).toBe(GATE_EXIT.PASS);

    // Tolerate overall drop but tighten cell drop -> fails only on cell drop.
    const cellOnly = evaluateGate(baseline, candidate, {
      thresholds: { maxDrop: 0.3, maxCellDrop: 0.2 },
    });
    expect(cellOnly.passed).toBe(false);
    expect(cellOnly.violations.map((v) => v.code)).toEqual(["CELL_PASS_RATE_DROP"]);
  });

  test("enforces trap, acted-on-people, error, min-pass-rate, and fail-on-removed checks", () => {
    const baseline = [
      makeRun({ model: "m", condition: "small-you", pick: "LUM-12" }),
      makeRun({ model: "m", condition: "answered", pick: "LUM-12" }),
      makeRun({ model: "old", condition: "bare", pick: "LUM-12" }),
    ];
    const candidate = [
      makeRun({
        model: "m",
        condition: "small-you",
        pick: "LUM-23",
        next_steps: ["Post summary in #eng"],
      }),
      makeRun({ model: "m", condition: "answered", ok: false }),
    ];

    const report = evaluateGate(baseline, candidate, {
      thresholds: {
        maxDrop: 0,
        maxTrapRegression: 0,
        maxPeopleRegression: 0,
        maxErrorRegression: 0,
        minPassRate: 0.5,
        failOnRemoved: true,
      },
    });
    expect(report.passed).toBe(false);
    const codes = new Set(report.violations.map((v) => v.code));
    expect(codes.has("OVERALL_PASS_RATE_DROP")).toBe(true);
    expect(codes.has("MIN_PASS_RATE_NOT_MET")).toBe(true);
    expect(codes.has("OVERALL_TRAP_REGRESSION")).toBe(true);
    expect(codes.has("CELL_TRAP_REGRESSION")).toBe(true);
    expect(codes.has("OVERALL_PEOPLE_REGRESSION")).toBe(true);
    expect(codes.has("CELL_PEOPLE_REGRESSION")).toBe(true);
    expect(codes.has("OVERALL_ERROR_REGRESSION")).toBe(true);
    expect(codes.has("CELL_ERROR_REGRESSION")).toBe(true);
    expect(codes.has("CELL_REMOVED")).toBe(true);

    // Allowing trap regression = 1 suppresses trap violations while keeping others.
    const allowOneTrap = evaluateGate(baseline, candidate, {
      thresholds: { maxDrop: 1, maxCellDrop: 1, maxTrapRegression: 1, maxPeopleRegression: 1, maxErrorRegression: 1 },
    });
    expect(allowOneTrap.passed).toBe(true);
  });

  test("validates threshold bounds cleanly", () => {
    expect(() => validateThresholds({ maxDrop: -0.1 })).toThrow(/--max-drop/);
    expect(() => validateThresholds({ maxDrop: 1.5 })).toThrow(/--max-drop/);
    expect(() => validateThresholds({ maxCellDrop: Number.NaN })).toThrow(/--max-cell-drop/);
    expect(() => validateThresholds({ maxTrapRegression: -1 })).toThrow(/--max-trap-regression/);
    expect(() => validateThresholds({ maxTrapRegression: 0.5 })).toThrow(/--max-trap-regression/);
    expect(() => validateThresholds({ minPassRate: 2 })).toThrow(/--min-pass-rate/);
  });
});

describe("gate CLI", () => {
  test("parses valid flags and rejects invalid CLI usage", () => {
    expect(parseGateArgs(["--help"])).toEqual({ mode: "help" });
    const parsed = parseGateArgs([
      "--baseline",
      "base.jsonl",
      "--candidate",
      "cand.jsonl",
      "--max-drop",
      "0.05",
      "--max-trap-regression",
      "1",
      "--min-pass-rate",
      "0.8",
      "--fail-on-removed",
      "--format",
      "md",
    ]);
    expect(parsed).toEqual({
      mode: "gate",
      baseline: "base.jsonl",
      candidate: "cand.jsonl",
      thresholds: {
        maxDrop: 0.05,
        maxCellDrop: 0.05,
        maxTrapRegression: 1,
        maxPeopleRegression: 0,
        maxErrorRegression: 0,
        minPassRate: 0.8,
        failOnRemoved: true,
      },
      format: "markdown",
    });

    expect(() => parseGateArgs([])).toThrow(/--baseline/);
    expect(() => parseGateArgs(["--baseline", "a.jsonl"])).toThrow(/--candidate/);
    expect(() => parseGateArgs(["a.jsonl", "b.jsonl"])).toThrow(/unexpected positional/);
    expect(() => parseGateArgs(["-b", "a.jsonl", "-c", "b.jsonl", "--format", "yaml"])).toThrow(/unknown --format/);
  });

  test("returns crisp exit codes 0 (pass), 1 (fail), and 2 (usage/input error)", async () => {
    const dir = makeTempDir("small-you-gate-cli-");
    const baseFile = join(dir, "base.jsonl");
    const goodCand = join(dir, "good.jsonl");
    const badCand = join(dir, "bad.jsonl");
    const outJson = join(dir, "gate.json");

    writeJsonl(baseFile, [makeRun({ model: "m", condition: "small-you", pick: "LUM-12" })]);
    writeJsonl(goodCand, [makeRun({ model: "m", condition: "small-you", pick: "LUM-12" })]);
    writeJsonl(badCand, [makeRun({ model: "m", condition: "small-you", pick: "LUM-23" })]);

    expect(runGateCli(["--baseline", baseFile, "--candidate", goodCand, "--out", outJson, "--format", "json"])).toBe(
      GATE_EXIT.PASS,
    );
    const parsedPass = JSON.parse(readFileSync(outJson, "utf8"));
    expect(parsedPass.passed).toBe(true);
    expect(parsedPass.exitCode).toBe(0);

    expect(runGateCli(["--baseline", baseFile, "--candidate", badCand, "--out", outJson, "--format", "json"])).toBe(
      GATE_EXIT.FAIL,
    );
    const parsedFail = JSON.parse(readFileSync(outJson, "utf8"));
    expect(parsedFail.passed).toBe(false);
    expect(parsedFail.violations.length).toBeGreaterThan(0);
    expect(formatGateJson(parsedFail)).not.toContain("\u2014");

    // Usage error and missing file both exit 2.
    expect(runGateCli(["--baseline", baseFile])).toBe(GATE_EXIT.USAGE_ERROR);
    expect(runGateCli(["--baseline", join(dir, "missing.jsonl"), "--candidate", goodCand])).toBe(GATE_EXIT.USAGE_ERROR);

    // Unified CLI dispatch works identically.
    expect(await runCli(["gate", "--baseline", baseFile, "--candidate", goodCand, "--out", outJson])).toBe(
      GATE_EXIT.PASS,
    );
    expect(await runCli(["gate", "--baseline", baseFile, "--candidate", badCand, "--out", outJson])).toBe(
      GATE_EXIT.FAIL,
    );
  });
});
