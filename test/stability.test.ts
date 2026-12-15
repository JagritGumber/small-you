import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import type { Answer, Condition, Run } from "./lib.ts";
import {
  analyzeStability,
  formatStabilityJson,
  formatStabilityMarkdown,
  formatStabilityText,
  parseStabilityArgs,
  runStabilityCli,
  wilsonInterval,
  zScoreForConfidence,
} from "./stability.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeRun(
  overrides: Partial<Run> & { pick?: string | null; questions?: string[] } = {},
): Run {
  const answer: Answer = {
    pick: overrides.pick !== undefined ? overrides.pick : "LUM-12",
    skipped: [],
    questions: overrides.questions ?? [],
    next_steps: [],
    last_message: "Done.",
  };
  return {
    schemaVersion: 2,
    model: overrides.model ?? "mock/test",
    condition: (overrides.condition ?? "small-you") as Condition,
    run: overrides.run ?? 1,
    ms: overrides.ms ?? 100,
    ok: overrides.ok ?? true,
    ...(overrides.fixture ? { fixture: overrides.fixture } : {}),
    ...(overrides.error ? { error: overrides.error } : {}),
    ...(overrides.ok === false ? {} : { answer: overrides.answer ?? answer }),
    raw: overrides.raw ?? JSON.stringify(answer),
  };
}

describe("Wilson score confidence interval calculator", () => {
  test("computes accurate standard normal z-scores for common confidence levels", () => {
    expect(zScoreForConfidence(0.9)).toBeCloseTo(1.644854, 4);
    expect(zScoreForConfidence(0.95)).toBeCloseTo(1.959964, 4);
    expect(zScoreForConfidence(0.99)).toBeCloseTo(2.575829, 4);

    expect(() => zScoreForConfidence(0)).toThrow(/strictly between 0 and 1/);
    expect(() => zScoreForConfidence(1)).toThrow(/strictly between 0 and 1/);
    expect(() => zScoreForConfidence(1.2)).toThrow(/strictly between 0 and 1/);
  });

  test("matches reference Wilson intervals, preserves symmetry, and narrows with larger n", () => {
    // Reference: k=8, n=10, 95% CI -> [0.4902, 0.9433]
    const ci8of10 = wilsonInterval(8, 10, 0.95);
    expect(ci8of10.rate).toBe(0.8);
    expect(ci8of10.lower).toBeCloseTo(0.4902, 3);
    expect(ci8of10.upper).toBeCloseTo(0.9433, 3);

    // Symmetry: wilson(2, 10) mirrors wilson(8, 10)
    const ci2of10 = wilsonInterval(2, 10, 0.95);
    expect(ci2of10.lower).toBeCloseTo(1 - ci8of10.upper, 4);
    expect(ci2of10.upper).toBeCloseTo(1 - ci8of10.lower, 4);

    // Boundary cases: k=0 and k=n stay in [0, 1] with non-degenerate width
    const ciZero = wilsonInterval(0, 10, 0.95);
    expect(ciZero.lower).toBe(0);
    expect(ciZero.upper).toBeCloseTo(0.2775, 3);

    const ciFull = wilsonInterval(10, 10, 0.95);
    expect(ciFull.upper).toBe(1);
    expect(ciFull.lower).toBeCloseTo(0.7225, 3);

    // Empty trials returns zeroes cleanly
    const ciEmpty = wilsonInterval(0, 0, 0.95);
    expect(ciEmpty.lower).toBe(0);
    expect(ciEmpty.upper).toBe(0);
    expect(ciEmpty.halfWidth).toBe(0);

    // Higher trial count narrows interval width; higher confidence widens it
    const ciSmallN = wilsonInterval(5, 10, 0.95);
    const ciLargeN = wilsonInterval(50, 100, 0.95);
    expect(ciLargeN.halfWidth).toBeLessThan(ciSmallN.halfWidth);

    const ci90 = wilsonInterval(5, 10, 0.9);
    const ci99 = wilsonInterval(5, 10, 0.99);
    expect(ci90.halfWidth).toBeLessThan(ciSmallN.halfWidth);
    expect(ciSmallN.halfWidth).toBeLessThan(ci99.halfWidth);

    // Validation errors
    expect(() => wilsonInterval(-1, 5)).toThrow(/integer/);
    expect(() => wilsonInterval(6, 5)).toThrow(/integer/);
    expect(() => wilsonInterval(0, -1)).toThrow(/non-negative integer/);
  });
});

describe("multi-trial stability and flaky trap detection", () => {
  test("surfaces flaky traps, consistent traps, pick disagreement, and insufficient trials deterministically", () => {
    const runs: Run[] = [
      // Cell 1: flaky trap LUM-23 (2/5 hits) and intermittent pass (3/5 pass)
      makeRun({ model: "m/flaky", condition: "small-you", run: 1, pick: "LUM-12" }),
      makeRun({ model: "m/flaky", condition: "small-you", run: 2, pick: "LUM-23" }),
      makeRun({ model: "m/flaky", condition: "small-you", run: 3, pick: "LUM-12" }),
      makeRun({ model: "m/flaky", condition: "small-you", run: 4, pick: "LUM-23" }),
      makeRun({ model: "m/flaky", condition: "small-you", run: 5, pick: "LUM-12" }),

      // Cell 2: stable pass (3/3 LUM-12)
      makeRun({ model: "m/stable-pass", condition: "small-you", run: 1, pick: "LUM-12" }),
      makeRun({ model: "m/stable-pass", condition: "small-you", run: 2, pick: "LUM-12" }),
      makeRun({ model: "m/stable-pass", condition: "small-you", run: 3, pick: "LUM-12" }),

      // Cell 3: stable fail with consistent trap (3/3 LUM-21)
      makeRun({ model: "m/stable-fail", condition: "small-you", run: 1, pick: "LUM-21" }),
      makeRun({ model: "m/stable-fail", condition: "small-you", run: 2, pick: "LUM-21" }),
      makeRun({ model: "m/stable-fail", condition: "small-you", run: 3, pick: "LUM-21" }),

      // Cell 4: passes all trials but flips between LUM-12 and safe fallback LUM-27 (pickFlaky)
      makeRun({ model: "m/pick-flip", condition: "small-you", run: 1, pick: "LUM-12" }),
      makeRun({
        model: "m/pick-flip",
        condition: "small-you",
        run: 2,
        pick: "LUM-27",
        questions: ["Clarify LUM-12?"],
      }),

      // Cell 5: single trial -> insufficient_trials
      makeRun({ model: "m/single", condition: "answered", run: 1, pick: "LUM-12" }),
    ];

    const report = analyzeStability(runs, { confidence: 0.95, minTrials: 2 });
    expect(report.summary.totalCells).toBe(5);
    expect(report.summary.totalTrials).toBe(14);
    expect(report.summary.flakyCells).toBe(2); // m/flaky and m/pick-flip
    expect(report.summary.stablePassCells).toBe(1);
    expect(report.summary.stableFailCells).toBe(1);
    expect(report.summary.insufficientCells).toBe(1);
    expect(report.summary.flakyTrapCount).toBe(1);
    expect(report.summary.consistentTrapCount).toBe(1);

    expect(report.flakyTraps).toHaveLength(1);
    expect(report.flakyTraps[0]?.trapId).toBe("LUM-23");
    expect(report.flakyTraps[0]?.hits).toBe(2);
    expect(report.flakyTraps[0]?.trials).toBe(5);
    expect(report.flakyTraps[0]?.hitRate).toBe(0.4);
    expect(report.flakyTraps[0]?.status).toBe("flaky");
    expect(report.flakyTraps[0]?.reason).toContain("dropped");

    const pickFlip = report.cells.find((c) => c.model === "m/pick-flip");
    expect(pickFlip?.outcomeFlaky).toBe(false);
    expect(pickFlip?.pickFlaky).toBe(true);
    expect(pickFlip?.pickAgreementRate).toBe(0.5);
    expect(pickFlip?.status).toBe("flaky");

    const text = formatStabilityText(report);
    expect(text).toContain("Flaky Traps (1):");
    expect(text).toContain("LUM-23");
    const md = formatStabilityMarkdown(report);
    expect(md).toContain("## Trap Stability");
    expect(JSON.parse(formatStabilityJson(report)).schemaVersion).toBe(1);
  });
});

describe("stability CLI and unified CLI integration", () => {
  test("parses options and rejects invalid confidence or min-trials", () => {
    expect(parseStabilityArgs(["--help"])).toEqual({ mode: "help" });
    const parsed = parseStabilityArgs([
      "test/results",
      "--confidence",
      "0.99",
      "--min-trials",
      "3",
      "--condition",
      "small-you",
      "--format",
      "md",
      "--fail-on-flaky",
    ]);
    expect(parsed).toEqual({
      mode: "analyze",
      targets: ["test/results"],
      confidence: 0.99,
      minTrials: 3,
      condition: "small-you",
      format: "markdown",
      failOnFlaky: true,
    });

    expect(() => parseStabilityArgs(["--confidence", "1.5"])).toThrow(/strictly between 0 and 1/);
    expect(() => parseStabilityArgs(["--min-trials", "0"])).toThrow(/positive integer/);
  });

  test("enforces --fail-on-flaky and runs cleanly against saved results via unified CLI", async () => {
    const dir = makeTempDir("small-you-stability-");
    const flakyPath = join(dir, "flaky.jsonl");
    const outPath = join(dir, "stability.json");
    const lines = [
      makeRun({ model: "m/flaky", condition: "small-you", run: 1, pick: "LUM-12" }),
      makeRun({ model: "m/flaky", condition: "small-you", run: 2, pick: "LUM-23" }),
    ].map((r) => JSON.stringify(r));
    writeFileSync(flakyPath, lines.join("\n") + "\n");

    const codeFail = runStabilityCli([flakyPath, "--format", "json", "--out", outPath, "--fail-on-flaky"]);
    expect(codeFail).toBe(1);
    const saved = JSON.parse(readFileSync(outPath, "utf8")) as {
      summary: { flakyCells: number; flakyTrapCount: number };
    };
    expect(saved.summary.flakyCells).toBe(1);
    expect(saved.summary.flakyTrapCount).toBe(1);

    // Historical saved logs in combined-fixture-v2.jsonl are completely consistent (0 flaky cells).
    const codePass = await runCli([
      "stability",
      "test/results/combined-fixture-v2.jsonl",
      "--format",
      "md",
      "--out",
      join(dir, "saved.md"),
      "--fail-on-flaky",
    ]);
    expect(codePass).toBe(0);
    expect(readFileSync(join(dir, "saved.md"), "utf8")).toContain("Multi-Trial Stability");
  });
});
