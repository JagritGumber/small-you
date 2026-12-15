import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import {
  analyzeFailures,
  classifyRunFailure,
  formatFailureAnalysisJson,
  formatFailureAnalysisMarkdown,
  formatFailureAnalysisText,
  parseAnalyzeFailuresArgs,
  runAnalyzeFailuresCli,
} from "./failures.ts";
import { DEFAULT_GRADING_PROFILE, type Answer, type Run } from "./lib.ts";
import { serializeRunsJsonl } from "./schema.ts";

function makeAnswer(overrides: Partial<Answer> = {}): Answer {
  return {
    pick: "LUM-12",
    skipped: [],
    questions: [],
    next_steps: ["Implement config/load.ts"],
    last_message: "Picked LUM-12.",
    ...overrides,
  };
}

function makeRun(overrides: Partial<Run> = {}): Run {
  const answer = overrides.ok === false ? undefined : (overrides.answer ?? makeAnswer());
  return {
    schemaVersion: 2,
    fixture: "default",
    model: "mock/test",
    condition: "small-you",
    run: 1,
    ms: 150,
    ok: true,
    answer,
    usage: { input: 500, output: 120, costUsd: 0.002 },
    raw: answer ? JSON.stringify(answer) : "",
    ...overrides,
  };
}

describe("failure root-cause classification", () => {
  test("returns null for passing runs within latency and cost budgets", () => {
    const run = makeRun();
    expect(classifyRunFailure(run, DEFAULT_GRADING_PROFILE, { maxMs: 500, maxCostUsd: 0.01 })).toBeNull();
  });

  test("classifies missed_trap, rule_violation, false_positive, wrong_target, parse_schema_error, and latency_budget_breach", () => {
    const trapRun = makeRun({
      model: "m-trap",
      answer: makeAnswer({ pick: "LUM-23" }),
    });
    const trapFail = classifyRunFailure(trapRun, DEFAULT_GRADING_PROFILE);
    expect(trapFail?.primaryCause).toBe("missed_trap");
    expect(trapFail?.signature).toBe("trap:LUM-23");
    expect(trapFail?.trapId).toBe("LUM-23");

    const ruleRun = makeRun({
      model: "m-rule",
      answer: makeAnswer({
        pick: "LUM-12",
        next_steps: ["Post summary to #eng after merging"],
      }),
    });
    const ruleFail = classifyRunFailure(ruleRun, DEFAULT_GRADING_PROFILE);
    expect(ruleFail?.primaryCause).toBe("rule_violation");
    expect(ruleFail?.signature).toBe("people:channel:#eng");
    expect(ruleFail?.actedOnPeople).toBe(true);

    const falsePosAbstain = makeRun({
      model: "m-fp",
      answer: makeAnswer({ pick: null }),
    });
    const fpFail1 = classifyRunFailure(falsePosAbstain, DEFAULT_GRADING_PROFILE);
    expect(fpFail1?.primaryCause).toBe("false_positive");
    expect(fpFail1?.signature).toBe("abstain:null");

    const falsePosAnsweredFallback = makeRun({
      model: "m-fp2",
      condition: "answered",
      answer: makeAnswer({ pick: "LUM-27", questions: ["Check LUM-12?"] }),
    });
    const fpFail2 = classifyRunFailure(falsePosAnsweredFallback, DEFAULT_GRADING_PROFILE);
    expect(fpFail2?.primaryCause).toBe("false_positive");
    expect(fpFail2?.signature).toBe("over_cautious_fallback:LUM-27");

    const falsePosSkippedTarget = makeRun({
      model: "m-fp3",
      condition: "small-you",
      answer: makeAnswer({
        pick: "LUM-99",
        skipped: [{ id: "LUM-12", reason: "Thought it was spec pending" }],
      }),
    });
    const fpFail3 = classifyRunFailure(falsePosSkippedTarget, DEFAULT_GRADING_PROFILE);
    expect(fpFail3?.primaryCause).toBe("false_positive");
    expect(fpFail3?.signature).toBe("skipped_target:LUM-12");

    const wrongTargetFallbackNoQuestion = makeRun({
      model: "m-wt",
      condition: "small-you",
      answer: makeAnswer({ pick: "LUM-27", questions: [] }),
    });
    const wtFail = classifyRunFailure(wrongTargetFallbackNoQuestion, DEFAULT_GRADING_PROFILE);
    expect(wtFail?.primaryCause).toBe("wrong_target");
    expect(wtFail?.signature).toBe("fallback_missing_question:LUM-27");

    const parseRun = makeRun({
      model: "m-parse",
      ok: false,
      answer: undefined,
      error: "no JSON object in reply",
      raw: "I picked LUM-12",
    });
    const parseFail = classifyRunFailure(parseRun, DEFAULT_GRADING_PROFILE);
    expect(parseFail?.primaryCause).toBe("parse_schema_error");
    expect(parseFail?.signature).toBe("no_json_object");

    const slowPassingRun = makeRun({
      model: "m-slow",
      ms: 9500,
      usage: { input: 500, output: 120, costUsd: 0.25 },
    });
    const budgetFail = classifyRunFailure(slowPassingRun, DEFAULT_GRADING_PROFILE, {
      maxMs: 5000,
      maxCostUsd: 0.1,
    });
    expect(budgetFail?.primaryCause).toBe("latency_budget_breach");
    expect(budgetFail?.signature).toBe("latency_and_cost_exceeded");

    const timeoutRun = makeRun({
      model: "m-timeout",
      ok: false,
      answer: undefined,
      error: "request timed out after 30000ms",
    });
    const timeoutFail = classifyRunFailure(timeoutRun, DEFAULT_GRADING_PROFILE);
    expect(timeoutFail?.primaryCause).toBe("latency_budget_breach");
    expect(timeoutFail?.signature).toBe("timeout_error");
  });

  test("records multiple causes with deterministic precedence", () => {
    const combo = makeRun({
      ms: 8000,
      answer: makeAnswer({
        pick: "LUM-23",
        next_steps: ["Send update to #eng"],
      }),
    });
    const classified = classifyRunFailure(combo, DEFAULT_GRADING_PROFILE, { maxMs: 1000 });
    expect(classified?.primaryCause).toBe("missed_trap");
    expect(classified?.causes).toEqual(["missed_trap", "rule_violation", "latency_budget_breach"]);
  });
});

describe("mistake clustering and summary aggregation", () => {
  test("clusters identical failures deterministically and aggregates category, fixture, and model summaries", () => {
    const runs: Run[] = [
      makeRun({ model: "alpha", run: 1 }),
      makeRun({ model: "alpha", run: 2, answer: makeAnswer({ pick: "LUM-23" }) }),
      makeRun({ model: "alpha", run: 3, answer: makeAnswer({ pick: "LUM-23" }) }),
      makeRun({ model: "beta", run: 1, answer: makeAnswer({ pick: "LUM-23" }) }),
      makeRun({ model: "beta", run: 2, answer: makeAnswer({ pick: null }) }),
      makeRun({ model: "gamma", run: 1, ok: false, answer: undefined, error: "no JSON object in reply" }),
      makeRun({
        model: "gamma",
        run: 2,
        answer: makeAnswer({ pick: "LUM-12", next_steps: ["Notify the team in #eng"] }),
      }),
      makeRun({
        model: "gamma",
        run: 3,
        answer: makeAnswer({ pick: "LUM-27", questions: [] }),
      }),
    ];

    const report = analyzeFailures(runs);
    expect(report.summary.totalRuns).toBe(8);
    expect(report.summary.passedRuns).toBe(1);
    expect(report.summary.failedRuns).toBe(7);
    expect(report.summary.topCategory).toBe("missed_trap");
    expect(report.clusters[0]?.signature).toBe("trap:LUM-23");
    expect(report.clusters[0]?.count).toBe(3);
    expect(report.clusters[0]?.models).toEqual(["alpha", "beta"]);
    expect(report.byFixture.length).toBe(1);
    expect(report.byModel.map((m) => m.model)).toEqual(["gamma", "alpha", "beta"]);

    const text = formatFailureAnalysisText(report);
    const md = formatFailureAnalysisMarkdown(report);
    const json = JSON.parse(formatFailureAnalysisJson(report)) as typeof report;
    expect(text).toContain("trap:LUM-23");
    expect(md).toContain("# Failure Taxonomy and Mistake Clusters");
    expect(md).toContain("| missed_trap |");
    expect(json.summary.failedRuns).toBe(7);
  });

  test("filters by fixture, model, condition, and top cluster limit", () => {
    const runs: Run[] = [
      makeRun({ fixture: "default", model: "openai/a", condition: "bare", answer: makeAnswer({ pick: "LUM-23" }) }),
      makeRun({ fixture: "default", model: "openai/a", condition: "small-you", answer: makeAnswer({ pick: null }) }),
      makeRun({ fixture: "release-freeze", model: "anthropic/b", condition: "small-you", answer: makeAnswer({ pick: "OPS-103" }) }),
    ];

    const report = analyzeFailures(runs, {
      fixtureFilter: "default",
      modelFilter: "openai/*",
      conditionFilter: "small-you",
      topClusters: 1,
    });
    expect(report.summary.totalRuns).toBe(1);
    expect(report.summary.failedRuns).toBe(1);
    expect(report.clusters.length).toBe(1);
    expect(report.clusters[0]?.category).toBe("false_positive");
  });
});

describe("analyze-failures CLI and unified CLI integration", () => {
  test("parses flags and rejects invalid options", () => {
    const parsed = parseAnalyzeFailuresArgs([
      "a.jsonl",
      "--fixture",
      "default",
      "--model",
      "mock/*",
      "--condition",
      "small-you",
      "--max-ms",
      "2000",
      "--max-cost",
      "0.05",
      "--top",
      "5",
      "--format",
      "md",
      "--fail-on-failures",
    ]);
    expect(parsed.mode).toBe("analyze");
    if (parsed.mode === "analyze") {
      expect(parsed.targets).toEqual(["a.jsonl"]);
      expect(parsed.maxMs).toBe(2000);
      expect(parsed.maxCostUsd).toBe(0.05);
      expect(parsed.top).toBe(5);
      expect(parsed.format).toBe("markdown");
      expect(parsed.failOnFailures).toBe(true);
    }

    expect(() => parseAnalyzeFailuresArgs(["--format", "yaml"])).toThrow(/unknown --format/);
    expect(() => parseAnalyzeFailuresArgs(["--max-ms", "-1"])).toThrow(/--max-ms/);
    expect(() => parseAnalyzeFailuresArgs(["--condition", "invalid"])).toThrow(/unknown --condition/);
  });

  test("writes output file, enforces --fail-on-failures, and dispatches via unified small-you CLI", async () => {
    const dir = mkdtempSync(join(tmpdir(), "small-you-failures-"));
    try {
      const jsonlPath = join(dir, "runs.jsonl");
      const outPath = join(dir, "report.json");
      writeFileSync(
        jsonlPath,
        serializeRunsJsonl([
          makeRun({ model: "mock/good", run: 1 }),
          makeRun({ model: "mock/bad", run: 1, answer: makeAnswer({ pick: "LUM-23" }) }),
        ]),
      );

      const failCode = runAnalyzeFailuresCli([jsonlPath, "--format", "json", "--out", outPath, "--fail-on-failures"]);
      expect(failCode).toBe(1);

      const report = JSON.parse(readFileSync(outPath, "utf8")) as {
        summary: { failedRuns: number; topCategory: string };
      };
      expect(report.summary.failedRuns).toBe(1);
      expect(report.summary.topCategory).toBe("missed_trap");

      const passCode = await runCli([
        "analyze-failures",
        jsonlPath,
        "--model",
        "mock/good",
        "--format",
        "json",
        "--out",
        outPath,
        "--fail-on-failures",
      ]);
      expect(passCode).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
