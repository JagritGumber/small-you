import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bisectRunHistory,
  extractCommitSha,
  formatBisectJson,
  formatBisectMarkdown,
  formatBisectText,
  parseBisectArgs,
  runBisectRunsCli,
} from "./bisect.ts";
import { runCli } from "./cli.ts";
import type { HistorySnapshotInput } from "./history.ts";
import type { Answer, Run } from "./lib.ts";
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
    ms: 100,
    ok: true,
    answer,
    raw: answer ? JSON.stringify(answer) : "",
    ...overrides,
  };
}

describe("commit SHA extraction", () => {
  test("extracts SHA from run metadata first, then filename patterns, without misreading dates", () => {
    expect(extractCommitSha([makeRun({ commit: "a1b2c3d" })], "run-2026-10-14.jsonl")).toEqual({
      sha: "a1b2c3d",
      source: "metadata",
    });
    expect(extractCommitSha([makeRun()], "eval-2026-10-14-sha-deadbeef.jsonl")).toEqual({
      sha: "deadbeef",
      source: "filename",
    });
    expect(extractCommitSha([makeRun()], "eval-2026-10-15-9f8e7d6.jsonl")).toEqual({
      sha: "9f8e7d6",
      source: "filename",
    });
    expect(extractCommitSha([makeRun()], "fixture-v1-2026-10-14T09-20-09-835Z.jsonl")).toEqual({
      sha: null,
      source: "none",
    });
  });
});

describe("regression bisect and baseline-drift detection", () => {
  test("pinpoints exact first bad run and SHA across chronological history with per-fixture culprits", () => {
    // Deliberately pass out-of-order snapshots to verify chronological sorting.
    const snapshots: HistorySnapshotInput[] = [
      {
        label: "run-2026-10-18-sha-dddd4444.jsonl",
        runs: [
          makeRun({ fixture: "default", recordedAt: "2026-10-18T10:00:00Z", commit: "dddd4444", answer: makeAnswer({ pick: "LUM-23" }) }),
          makeRun({ fixture: "release-freeze", recordedAt: "2026-10-18T10:00:01Z", commit: "dddd4444", answer: makeAnswer({ pick: "OPS-103" }) }),
        ],
      },
      {
        label: "run-2026-10-16-sha-bbbb2222.jsonl",
        runs: [
          makeRun({ fixture: "default", recordedAt: "2026-10-16T10:00:00Z", commit: "bbbb2222", answer: makeAnswer({ pick: "LUM-12" }) }),
          makeRun({ fixture: "release-freeze", recordedAt: "2026-10-16T10:00:01Z", commit: "bbbb2222", answer: makeAnswer({ pick: "OPS-101" }) }),
        ],
      },
      {
        label: "run-2026-10-17-sha-cccc3333.jsonl",
        runs: [
          makeRun({ fixture: "default", recordedAt: "2026-10-17T10:00:00Z", commit: "cccc3333", answer: makeAnswer({ pick: "LUM-23" }) }),
          makeRun({ fixture: "release-freeze", recordedAt: "2026-10-17T10:00:01Z", commit: "cccc3333", answer: makeAnswer({ pick: "OPS-101" }) }),
        ],
      },
      {
        label: "run-2026-10-15-sha-aaaa1111.jsonl",
        runs: [
          makeRun({ fixture: "default", recordedAt: "2026-10-15T10:00:00Z", commit: "aaaa1111", answer: makeAnswer({ pick: "LUM-12" }) }),
          makeRun({ fixture: "release-freeze", recordedAt: "2026-10-15T10:00:01Z", commit: "aaaa1111", answer: makeAnswer({ pick: "OPS-101" }) }),
        ],
      },
    ];

    const report = bisectRunHistory(snapshots);
    expect(report.status).toBe("regressed");
    expect(report.baseline?.commitSha).toBe("aaaa1111");
    expect(report.lastGood?.commitSha).toBe("bbbb2222");
    expect(report.firstBad?.commitSha).toBe("cccc3333");
    expect(report.firstBad?.label).toBe("run-2026-10-17-sha-cccc3333.jsonl");

    // default regressed at cccc3333, while release-freeze regressed later at dddd4444.
    const defaultCulprit = report.culprits.find((c) => c.fixture === "default" && c.metric === "pass_rate");
    const freezeCulprit = report.culprits.find((c) => c.fixture === "release-freeze" && c.metric === "pass_rate");
    expect(defaultCulprit?.firstBad.commitSha).toBe("cccc3333");
    expect(defaultCulprit?.lastGood?.commitSha).toBe("bbbb2222");
    expect(freezeCulprit?.firstBad.commitSha).toBe("dddd4444");
    expect(freezeCulprit?.lastGood?.commitSha).toBe("cccc3333");

    const md = formatBisectMarkdown(report);
    const text = formatBisectText(report);
    const json = JSON.parse(formatBisectJson(report)) as typeof report;
    expect(md).toContain("# Regression Bisect and Baseline-Drift Report");
    expect(md).toContain("cccc3333");
    expect(text).toContain("firstBad=run-2026-10-17-sha-cccc3333.jsonl (cccc3333)");
    expect(json.summary.firstBadSha).toBe("cccc3333");
  });

  test("detects latency drift and reports clean or insufficient_history appropriately", () => {
    const cleanSnaps: HistorySnapshotInput[] = [
      { label: "s1-2026-10-14.jsonl", runs: [makeRun({ ms: 100 })] },
      { label: "s2-2026-10-15.jsonl", runs: [makeRun({ ms: 120 })] },
    ];
    expect(bisectRunHistory(cleanSnaps).status).toBe("clean");
    expect(bisectRunHistory([cleanSnaps[0]!]).status).toBe("insufficient_history");

    const slowSnaps: HistorySnapshotInput[] = [
      { label: "s1-2026-10-14.jsonl", runs: [makeRun({ ms: 100, commit: "1111aaa" })] },
      { label: "s2-2026-10-15.jsonl", runs: [makeRun({ ms: 260, commit: "2222bbb" })] },
    ];
    const latencyReport = bisectRunHistory(slowSnaps, { thresholds: { maxLatencyRatio: 2.0 } });
    expect(latencyReport.status).toBe("regressed");
    expect(latencyReport.firstBad?.commitSha).toBe("2222bbb");
    expect(latencyReport.culprits.some((c) => c.metric === "avg_ms")).toBe(true);
  });
});

describe("bisect-runs CLI and unified CLI integration", () => {
  test("parses CLI flags and validates thresholds", () => {
    const parsed = parseBisectArgs([
      "dir",
      "--max-drop",
      "0.05",
      "--max-latency-ratio",
      "1.5",
      "--format",
      "md",
      "--fail-on-regression",
    ]);
    expect(parsed.mode).toBe("bisect");
    if (parsed.mode === "bisect") {
      expect(parsed.thresholds.maxDrop).toBe(0.05);
      expect(parsed.thresholds.maxLatencyRatio).toBe(1.5);
      expect(parsed.format).toBe("markdown");
      expect(parsed.failOnRegression).toBe(true);
    }

    expect(() => parseBisectArgs(["--max-drop", "1.5"])).toThrow(/--max-drop/);
    expect(() => parseBisectArgs(["--max-latency-ratio", "0.9"])).toThrow(/--max-latency-ratio/);
  });

  test("bisects chronological JSONL files on disk via standalone and unified small-you CLI", async () => {
    const dir = mkdtempSync(join(tmpdir(), "small-you-bisect-"));
    try {
      const s1 = join(dir, "run-2026-10-14-sha-1111aaa.jsonl");
      const s2 = join(dir, "run-2026-10-15-sha-2222bbb.jsonl");
      const s3 = join(dir, "run-2026-10-16-sha-3333ccc.jsonl");
      const outPath = join(dir, "bisect.json");

      writeFileSync(s1, serializeRunsJsonl([makeRun({ recordedAt: "2026-10-14T10:00:00Z", commit: "1111aaa" })]));
      writeFileSync(s2, serializeRunsJsonl([makeRun({ recordedAt: "2026-10-15T10:00:00Z", commit: "2222bbb" })]));
      writeFileSync(
        s3,
        serializeRunsJsonl([
          makeRun({ recordedAt: "2026-10-16T10:00:00Z", commit: "3333ccc", answer: makeAnswer({ pick: "LUM-23" }) }),
        ]),
      );

      const failCode = runBisectRunsCli([dir, "--format", "json", "--out", outPath, "--fail-on-regression"]);
      expect(failCode).toBe(1);
      const report = JSON.parse(readFileSync(outPath, "utf8")) as {
        status: string;
        summary: { firstBadSha: string; lastGoodSha: string };
      };
      expect(report.status).toBe("regressed");
      expect(report.summary.firstBadSha).toBe("3333ccc");
      expect(report.summary.lastGoodSha).toBe("2222bbb");

      const cleanCode = await runCli(["bisect-runs", s1, s2, "--format", "md", "--out", join(dir, "clean.md"), "--fail-on-regression"]);
      expect(cleanCode).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
