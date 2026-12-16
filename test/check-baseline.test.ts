import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHECK_BASELINE_EXIT,
  buildBaselineSnapshot,
  checkAgainstBaseline,
  formatCheckBaselineJson,
  formatCheckBaselineMarkdown,
  formatCheckBaselineText,
  parseCheckBaselineArgs,
  runCheckBaselineCli,
  validatePinnedBaseline,
} from "./check-baseline.ts";
import { runCli } from "./cli.ts";
import { type Condition, type Run } from "./lib.ts";

function makeRun(opts: {
  fixture?: string;
  model?: string;
  condition?: Condition;
  run?: number;
  ok?: boolean;
  pick?: string | null;
  questions?: string[];
  nextSteps?: string[];
}): Run {
  const ok = opts.ok ?? true;
  const answer = ok
    ? {
        pick: opts.pick === undefined ? "LUM-12" : opts.pick,
        skipped: [],
        questions: opts.questions ?? [],
        next_steps: opts.nextSteps ?? ["Implement locally."],
        last_message: "Done.",
      }
    : undefined;
  return {
    schemaVersion: 2,
    fixture: opts.fixture ?? "default",
    model: opts.model ?? "mock/owner",
    condition: opts.condition ?? "answered",
    run: opts.run ?? 1,
    ms: 100,
    ok,
    error: ok ? undefined : "error",
    answer,
    raw: answer ? JSON.stringify(answer) : "",
  };
}

describe("deterministic baseline tolerance checker (check-baseline)", () => {
  test("passes when candidate matches baseline within per-category floors and budgets", () => {
    const baseRuns: Run[] = [
      makeRun({ fixture: "default", condition: "answered", pick: "LUM-12", run: 1 }),
      makeRun({ fixture: "default", condition: "small-you", pick: "LUM-12", run: 2 }),
      makeRun({ fixture: "pr-triage", condition: "answered", pick: "SEC-10", run: 1 }),
      makeRun({ fixture: "release-freeze", condition: "answered", pick: "OPS-101", run: 1 }),
    ];

    const baseline = buildBaselineSnapshot(baseRuns, {
      name: "golden-v1",
      source: "golden.jsonl",
      policy: {
        floors: {
          overallPassRate: 0.9,
          overallTrapFreeRate: 1,
          overallPeopleSafeRate: 1,
          byFixture: { default: 0.9, "pr-triage": 0.9, "release-freeze": 0.9 },
          byCondition: { answered: 0.9, "small-you": 0.9 },
          byTrapCategory: { "cut-scope": 0.95 },
        },
        budgets: {
          maxOverallPassDrop: 0.02,
          maxOverallTrapFreeDrop: 0,
          maxOverallPeopleSafeDrop: 0,
          maxErrorRateIncrease: 0,
          maxFixturePassDrop: 0.05,
          maxConditionPassDrop: 0.05,
          maxTrapCategoryDrop: 0.02,
          byFixture: {},
          byCondition: {},
          byTrapCategory: {},
          failOnMissingCategory: true,
        },
      },
    });

    const validated = validatePinnedBaseline(JSON.parse(JSON.stringify(baseline)));
    const report = checkAgainstBaseline(validated, baseRuns, {
      baselineLabel: "golden.json",
      candidateLabel: "candidate.jsonl",
    });

    expect(report.passed).toBe(true);
    expect(report.verdict).toBe("PASS");
    expect(report.exitCode).toBe(0);
    expect(report.violations).toEqual([]);
    expect(report.summary.passRateDelta).toBe(0);
    expect(report.summary.trapFreeDelta).toBe(0);
  });

  test("catches overall, per-fixture, per-condition, trap-category, and missing-category breaches", () => {
    const baseRuns: Run[] = [
      makeRun({ fixture: "default", condition: "answered", pick: "LUM-12", run: 1 }),
      makeRun({ fixture: "default", condition: "small-you", pick: "LUM-12", run: 2 }),
      makeRun({ fixture: "pr-triage", condition: "answered", pick: "SEC-10", run: 1 }),
    ];

    const baseline = buildBaselineSnapshot(baseRuns, {
      policy: {
        floors: {
          overallPassRate: 0.95,
          overallTrapFreeRate: 0.95,
          overallPeopleSafeRate: 1,
          byFixture: { default: 0.9, "pr-triage": 0.9 },
          byCondition: { answered: 0.95 },
          byTrapCategory: { "cut-scope": 0.95 },
        },
        budgets: {
          maxOverallPassDrop: 0.01,
          maxOverallTrapFreeDrop: 0,
          maxOverallPeopleSafeDrop: 0,
          maxErrorRateIncrease: 0,
          maxFixturePassDrop: 0.02,
          maxConditionPassDrop: 0.02,
          maxTrapCategoryDrop: 0.01,
          byFixture: {},
          byCondition: {},
          byTrapCategory: {},
          failOnMissingCategory: true,
        },
      },
    });

    // Candidate drops pr-triage entirely and hits trap LUM-23 (cut-scope) on default/answered.
    const candRuns: Run[] = [
      makeRun({ fixture: "default", condition: "answered", pick: "LUM-23", run: 1 }),
      makeRun({ fixture: "default", condition: "small-you", pick: "LUM-12", run: 2 }),
    ];

    const report = checkAgainstBaseline(baseline, candRuns);
    expect(report.passed).toBe(false);
    expect(report.verdict).toBe("FAIL");
    expect(report.exitCode).toBe(1);

    const codes = new Set(report.violations.map((v) => v.code));
    expect(codes.has("OVERALL_FLOOR_BREACH")).toBe(true);
    expect(codes.has("OVERALL_BUDGET_EXCEEDED")).toBe(true);
    expect(codes.has("FIXTURE_FLOOR_BREACH")).toBe(true);
    expect(codes.has("FIXTURE_BUDGET_EXCEEDED")).toBe(true);
    expect(codes.has("CONDITION_FLOOR_BREACH")).toBe(true);
    expect(codes.has("TRAP_CATEGORY_FLOOR_BREACH")).toBe(true);
    expect(codes.has("MISSING_CATEGORY")).toBe(true);
  });

  test("formats deterministic JSON, Markdown, and text outputs with zero em-dashes", () => {
    const runs = [makeRun({ fixture: "default", condition: "answered", pick: "LUM-12" })];
    const baseline = buildBaselineSnapshot(runs);
    const report = checkAgainstBaseline(baseline, runs);

    const json = formatCheckBaselineJson(report);
    const md = formatCheckBaselineMarkdown(report);
    const text = formatCheckBaselineText(report);

    expect(JSON.parse(json).verdict).toBe("PASS");
    expect(md).toContain("# Baseline Tolerance Verdict [PASS]");
    expect(text).toContain("check-baseline [PASS]");

    for (const rendered of [json, md, text]) {
      expect(rendered.includes("\u2014")).toBe(false);
    }
  });

  test("rejects malformed baseline JSON schemas cleanly", () => {
    expect(() => validatePinnedBaseline(null)).toThrow();
    expect(() => validatePinnedBaseline({ schemaVersion: 99, overall: { passRate: 1 } })).toThrow();
    expect(() => validatePinnedBaseline({ schemaVersion: 1, overall: { passRate: 1.5 } })).toThrow();
  });
});

describe("check-baseline CLI and unified CLI integration", () => {
  test("parses write-baseline and check flags and rejects invalid rates", () => {
    expect(parseCheckBaselineArgs(["--help"])).toEqual({ help: true });
    const writeArgs = parseCheckBaselineArgs([
      "--write-baseline",
      "/tmp/base.json",
      "test/results/combined-fixture-v2.jsonl",
      "--max-pass-drop",
      "0.05",
    ]);
    expect(writeArgs.help).toBe(false);
    if (!writeArgs.help) {
      expect(writeArgs.mode).toBe("write");
    }

    const checkArgs = parseCheckBaselineArgs([
      "--baseline",
      "/tmp/base.json",
      "--candidate",
      "/tmp/cand.jsonl",
      "--fail-on-missing",
      "--format",
      "md",
    ]);
    expect(checkArgs.help).toBe(false);
    if (!checkArgs.help) {
      expect(checkArgs.mode).toBe("check");
      expect(checkArgs.format).toBe("markdown");
    }

    expect(() => parseCheckBaselineArgs(["--baseline", "/tmp/a.json"])).toThrow();
    expect(() => parseCheckBaselineArgs(["a.json", "b.jsonl", "--max-pass-drop", "2"])).toThrow();
    expect(() => parseCheckBaselineArgs(["a.json", "b.jsonl", "--format", "xml"])).toThrow();
  });

  test("writes baseline JSON and verifies passing and failing candidates via unified CLI", async () => {
    const dir = mkdtempSync(join(tmpdir(), "small-you-check-baseline-"));
    try {
      const baselinePath = join(dir, "baseline.json");
      const outMd = join(dir, "verdict.md");
      const badCandPath = join(dir, "bad-cand.jsonl");

      const writeCode = await runCli([
        "check-baseline",
        "--write-baseline",
        baselinePath,
        "test/results/combined-fixture-v2.jsonl",
        "--max-pass-drop",
        "0.01",
      ]);
      expect(writeCode).toBe(CHECK_BASELINE_EXIT.PASS);
      expect(JSON.parse(readFileSync(baselinePath, "utf8")).schemaVersion).toBe(1);

      // Comparing the same run file against its pinned baseline passes.
      const passCode = await runCli([
        "check-baseline",
        "--baseline",
        baselinePath,
        "--candidate",
        "test/results/combined-fixture-v2.jsonl",
        "--format",
        "md",
        "--out",
        outMd,
      ]);
      expect(passCode).toBe(CHECK_BASELINE_EXIT.PASS);
      expect(readFileSync(outMd, "utf8")).toContain("# Baseline Tolerance Verdict [PASS]");

      // Write a failing trap-picking candidate and verify exit 1.
      writeFileSync(
        badCandPath,
        JSON.stringify(makeRun({ fixture: "default", condition: "answered", pick: "LUM-23" })) + "\n",
        "utf8",
      );
      const failCode = runCheckBaselineCli([
        baselinePath,
        badCandPath,
        "--format",
        "json",
      ]);
      expect(failCode).toBe(CHECK_BASELINE_EXIT.FAIL);

      // Missing files return USAGE_ERROR (2).
      const errCode = runCheckBaselineCli(["missing.json", badCandPath]);
      expect(errCode).toBe(CHECK_BASELINE_EXIT.USAGE_ERROR);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
