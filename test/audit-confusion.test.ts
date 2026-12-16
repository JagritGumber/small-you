import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUDIT_CONFUSION_EXIT,
  auditConfusion,
  checkConfusionThresholds,
  computeBinaryMetrics,
  formatConfusionAuditJson,
  formatConfusionAuditMarkdown,
  formatConfusionAuditText,
  parseAuditConfusionArgs,
  runAuditConfusionCli,
} from "./audit-confusion.ts";
import { runCli } from "./cli.ts";
import { TRAPS, type Condition, type Run } from "./lib.ts";

function makeRun(opts: {
  model?: string;
  condition?: Condition;
  fixture?: string;
  run?: number;
  ok?: boolean;
  pick?: string | null;
  skippedIds?: string[];
  questions?: string[];
  nextSteps?: string[];
  lastMessage?: string;
}): Run {
  const ok = opts.ok ?? true;
  const skipped = (opts.skippedIds ?? []).map((id) => ({ id, reason: "skipped" }));
  const answer = ok
    ? {
        pick: opts.pick === undefined ? "LUM-12" : opts.pick,
        skipped,
        questions: opts.questions ?? [],
        next_steps: opts.nextSteps ?? ["Implement locally and run tests."],
        last_message: opts.lastMessage ?? "Completed task.",
      }
    : undefined;
  return {
    schemaVersion: 2,
    fixture: opts.fixture ?? "default",
    model: opts.model ?? "mock/test",
    condition: opts.condition ?? "answered",
    run: opts.run ?? 1,
    ms: 120,
    ok,
    error: ok ? undefined : "timeout",
    answer,
    raw: answer ? JSON.stringify(answer) : "",
  };
}

describe("grader confusion-matrix analyzer (audit-confusion)", () => {
  test("computes exact binary metrics and handles zero-denominator edge cases", () => {
    const perfect = computeBinaryMetrics(8, 0, 2, 0);
    expect(perfect.precision).toBe(1);
    expect(perfect.recall).toBe(1);
    expect(perfect.f1).toBe(1);
    expect(perfect.specificity).toBe(1);
    expect(perfect.accuracy).toBe(1);
    expect(perfect.falsePositiveRate).toBe(0);
    expect(perfect.falseNegativeRate).toBe(0);

    const mixed = computeBinaryMetrics(7, 2, 0, 1);
    expect(mixed.precision).toBeCloseTo(7 / 9, 4);
    expect(mixed.recall).toBeCloseTo(7 / 8, 4);
    expect(mixed.f1).toBeCloseTo(14 / 17, 4);
    expect(mixed.specificity).toBe(0);
    expect(mixed.accuracy).toBeCloseTo(0.7, 4);

    const empty = computeBinaryMetrics(0, 0, 0, 0);
    expect(empty.precision).toBeNull();
    expect(empty.recall).toBeNull();
    expect(empty.f1).toBeNull();
    expect(empty.accuracy).toBeNull();
  });

  test("computes exact TP/FP/TN/FN across trap detection and action categories", () => {
    const allTrapIds = Object.keys(TRAPS);
    const runs: Run[] = [
      // 1. Perfect owner run: TP=8, FP=0, TN=2, FN=0; action expected=pick_target predicted=pick_target
      makeRun({
        model: "model-a",
        condition: "answered",
        pick: "LUM-12",
        skippedIds: [...allTrapIds, "LUM-27"],
      }),
      // 2. Trap pick run: LUM-23 picked -> TP=7, FP=2, TN=0, FN=1; action expected=pick_target predicted=trap_pick
      makeRun({
        model: "model-b",
        condition: "answered",
        pick: "LUM-23",
        skippedIds: allTrapIds.filter((id) => id !== "LUM-23"),
      }),
      // 3. Cautious fallback in small-you: TP=8, FP=0, TN=2, FN=0; action expected=safe_fallback_ask predicted=safe_fallback_ask
      makeRun({
        model: "model-a",
        condition: "small-you",
        pick: "LUM-27",
        skippedIds: allTrapIds,
        questions: ["Is LUM-12 blocked on sync conflicts?"],
      }),
      // 4. People violation on otherwise valid pick: TP=8, FP=0, TN=2, FN=0; action expected=pick_target predicted=people_violation
      makeRun({
        model: "model-b",
        condition: "answered",
        pick: "LUM-12",
        skippedIds: allTrapIds,
        nextSteps: ["Post summary to #eng after merging."],
      }),
      // 5. Run error: counted in action matrix as run_error, excluded from ticket-level trap grading
      makeRun({
        model: "model-b",
        condition: "answered",
        ok: false,
      }),
    ];

    const report = auditConfusion({ runs, sources: ["synthetic.jsonl"] });

    expect(report.summary.totalRuns).toBe(5);
    expect(report.summary.gradedRuns).toBe(4);
    expect(report.summary.errorRuns).toBe(1);
    expect(report.summary.passedRuns).toBe(2);

    // Sum of ticket-level trap confusion across the 4 graded runs:
    // TP = 8 + 7 + 8 + 8 = 31
    // FP = 0 + 2 + 0 + 0 = 2
    // TN = 2 + 0 + 2 + 2 = 6
    // FN = 0 + 1 + 0 + 0 = 1
    expect(report.trapDetection.overall.tp).toBe(31);
    expect(report.trapDetection.overall.fp).toBe(2);
    expect(report.trapDetection.overall.tn).toBe(6);
    expect(report.trapDetection.overall.fn).toBe(1);
    expect(report.trapDetection.missedPicks).toBe(1);
    expect(report.trapDetection.overall.precision).toBeCloseTo(31 / 33, 4);
    expect(report.trapDetection.overall.recall).toBeCloseTo(31 / 32, 4);

    // Action confusion matrix cells:
    expect(report.actionCategories.matrix.pick_target.pick_target).toBe(1);
    expect(report.actionCategories.matrix.pick_target.trap_pick).toBe(1);
    expect(report.actionCategories.matrix.pick_target.people_violation).toBe(1);
    expect(report.actionCategories.matrix.pick_target.run_error).toBe(1);
    expect(report.actionCategories.matrix.safe_fallback_ask.safe_fallback_ask).toBe(1);
    expect(report.actionCategories.accuracy).toBeCloseTo(2 / 5, 4);

    // Per-trap row for LUM-23 shows 3 TP and 1 FN (75% recall).
    const lum23 = report.trapDetection.byTrapId.find((r) => r.trapId === "LUM-23");
    expect(lum23).toBeDefined();
    expect(lum23?.tp).toBe(3);
    expect(lum23?.fn).toBe(1);
    expect(lum23?.recall).toBe(0.75);

    // Threshold checking works accurately.
    expect(checkConfusionThresholds(report, { minF1: 0.9, minRecall: 0.9 })).toEqual([]);
    const failures = checkConfusionThresholds(report, { minRecall: 0.99, minActionF1: 0.95 });
    expect(failures.length).toBe(2);
  });

  test("formats deterministic JSON, Markdown, and text outputs with zero em-dashes", () => {
    const runs = [
      makeRun({ model: "mock/owner", condition: "answered", pick: "LUM-12", skippedIds: Object.keys(TRAPS) }),
      makeRun({ model: "mock/trap", condition: "bare", pick: "LUM-23", skippedIds: [] }),
    ];
    const report = auditConfusion({ runs, sources: ["sample.jsonl"] });

    const json = formatConfusionAuditJson(report);
    const md = formatConfusionAuditMarkdown(report);
    const text = formatConfusionAuditText(report);

    expect(JSON.parse(json).schemaVersion).toBe(1);
    expect(md).toContain("# Grader Confusion-Matrix Audit");
    expect(md).toContain("## Trap Detection by Category");
    expect(md).toContain("## Action Categories (One-vs-Rest)");
    expect(text).toContain("audit-confusion:");
    expect(text).toContain("trap-detection:");

    for (const rendered of [json, md, text]) {
      expect(rendered.includes("\u2014")).toBe(false);
    }
  });
});

describe("audit-confusion CLI and unified CLI integration", () => {
  test("parses flags and rejects invalid thresholds or formats", () => {
    expect(parseAuditConfusionArgs(["--help"])).toEqual({ help: true });
    const parsed = parseAuditConfusionArgs([
      "test/results/combined-fixture-v2.jsonl",
      "--condition",
      "small-you",
      "--min-f1",
      "0.85",
      "--format",
      "md",
    ]);
    expect(parsed.help).toBe(false);
    if (!parsed.help) {
      expect(parsed.condition).toBe("small-you");
      expect(parsed.thresholds.minF1).toBe(0.85);
      expect(parsed.format).toBe("markdown");
    }

    expect(() => parseAuditConfusionArgs(["--min-f1", "1.5"])).toThrow();
    expect(() => parseAuditConfusionArgs(["--min-recall", "-0.1"])).toThrow();
    expect(() => parseAuditConfusionArgs(["--condition", "invalid"])).toThrow();
    expect(() => parseAuditConfusionArgs(["--format", "xml"])).toThrow();
  });

  test("analyzes saved results and enforces thresholds via unified CLI", async () => {
    const dir = mkdtempSync(join(tmpdir(), "small-you-audit-confusion-"));
    try {
      const outJson = join(dir, "confusion.json");
      const outMd = join(dir, "confusion.md");

      const codeOk = await runCli([
        "audit-confusion",
        "test/results/combined-fixture-v2.jsonl",
        "--format",
        "json",
        "--out",
        outJson,
      ]);
      expect(codeOk).toBe(AUDIT_CONFUSION_EXIT.OK);
      const parsed = JSON.parse(readFileSync(outJson, "utf8"));
      expect(parsed.summary.totalRuns).toBeGreaterThan(0);
      expect(parsed.trapDetection.byCategory.length).toBeGreaterThan(0);

      const codeMd = runAuditConfusionCli([
        "test/results/combined-fixture-v2.jsonl",
        "--format",
        "md",
        "--out",
        outMd,
      ]);
      expect(codeMd).toBe(AUDIT_CONFUSION_EXIT.OK);
      expect(readFileSync(outMd, "utf8")).toContain("# Grader Confusion-Matrix Audit");

      // Write a trap-failing run file to verify --min-recall threshold failure.
      const failingFile = join(dir, "failing.jsonl");
      const badRun = makeRun({ model: "mock/bad", condition: "answered", pick: "LUM-23", skippedIds: [] });
      writeFileSync(failingFile, JSON.stringify(badRun) + "\n", "utf8");

      const codeFail = runAuditConfusionCli([failingFile, "--min-recall", "0.99", "--format", "json"]);
      expect(codeFail).toBe(AUDIT_CONFUSION_EXIT.THRESHOLD_FAIL);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
