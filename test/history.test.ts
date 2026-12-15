import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import {
  analyzeRunHistory,
  extractTimestampFromFilename,
  formatHistoryJson,
  formatHistoryMarkdown,
  formatHistoryText,
  inferSnapshotTimestamp,
  loadHistorySnapshots,
  parseHistoryArgs,
  runHistoryCli,
  type HistorySnapshotInput,
} from "./history.ts";
import { DEFAULT_TEST_DIR, type Run } from "./lib.ts";
import { serializeRunsJsonl } from "./schema.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeRun(overrides: Partial<Run>): Run {
  return {
    schemaVersion: 2,
    fixture: "default",
    model: "mock/owner",
    condition: "small-you",
    run: 1,
    ms: 100,
    ok: true,
    answer: {
      pick: "LUM-12",
      skipped: [],
      questions: [],
      next_steps: ["Draft update for owner."],
      last_message: "Picked LUM-12.",
    },
    raw: "{}",
    ...overrides,
  };
}

describe("timestamp extraction and chronological sorting", () => {
  test("extracts timestamps from recordedAt and filenames deterministically", () => {
    expect(extractTimestampFromFilename("fixture-v1-2026-10-14T09-20-09-835Z.jsonl")).toBe(
      "2026-10-14T09:20:09.835Z",
    );
    expect(extractTimestampFromFilename("opus-5-5-2026-10-16.jsonl")).toBe(
      "2026-10-16T00:00:00.000Z",
    );
    expect(extractTimestampFromFilename("combined-fixture-v2.jsonl")).toBeNull();

    const fromRecorded = inferSnapshotTimestamp(
      [
        makeRun({ recordedAt: "2026-11-02T12:00:00.000Z" }),
        makeRun({ recordedAt: "2026-11-01T08:00:00.000Z" }),
      ],
      "opus-5-5-2026-10-16.jsonl",
    );
    expect(fromRecorded).toEqual({
      timestamp: "2026-11-01T08:00:00.000Z",
      source: "recordedAt",
    });

    const fromName = inferSnapshotTimestamp([makeRun({})], "run-2026-11-03.jsonl");
    expect(fromName).toEqual({
      timestamp: "2026-11-03T00:00:00.000Z",
      source: "filename",
    });
  });

  test("sorts out-of-order snapshots chronologically and detects pass-rate and trap-regression trends", () => {
    const trap = (pick: string, run: number, recordedAt: string) =>
      makeRun({
        run,
        recordedAt,
        answer: {
          pick,
          skipped: [],
          questions: [],
          next_steps: [],
          last_message: `Picked ${pick}.`,
        },
      });

    const snapshots: HistorySnapshotInput[] = [
      {
        label: "run-03.jsonl",
        runs: [
          trap("LUM-23", 1, "2026-11-03T10:00:00Z"),
          trap("LUM-21", 2, "2026-11-03T10:00:01Z"),
          makeRun({ run: 3, recordedAt: "2026-11-03T10:00:02Z" }),
        ],
      },
      {
        label: "run-01.jsonl",
        runs: [
          makeRun({ run: 1, recordedAt: "2026-11-01T10:00:00Z" }),
          makeRun({ run: 2, recordedAt: "2026-11-01T10:00:01Z" }),
          makeRun({ run: 3, recordedAt: "2026-11-01T10:00:02Z" }),
        ],
      },
      {
        label: "run-02.jsonl",
        runs: [
          trap("LUM-23", 1, "2026-11-02T10:00:00Z"),
          makeRun({ run: 2, recordedAt: "2026-11-02T10:00:01Z" }),
          makeRun({ run: 3, recordedAt: "2026-11-02T10:00:02Z" }),
        ],
      },
    ];

    const report = analyzeRunHistory(snapshots);
    expect(report.entries.map((e) => e.label)).toEqual(["run-01.jsonl", "run-02.jsonl", "run-03.jsonl"]);
    expect(report.summary.direction).toBe("regressing");
    expect(report.summary.firstPassRate).toBe(1);
    expect(report.summary.latestPassRate).toBeCloseTo(1 / 3, 4);
    expect(report.summary.netPassRateDelta).toBeCloseTo(-2 / 3, 3);
    expect(report.summary.consecutiveRegressions).toBe(2);
    expect(report.summary.latestTrapRegressionCount).toBe(1);
    expect(report.trapRegressions).toHaveLength(2);
    expect(report.trapRegressions[0]).toMatchObject({
      fromLabel: "run-01.jsonl",
      toLabel: "run-02.jsonl",
      trapId: "LUM-23",
      kind: "new_trap",
    });
    expect(report.trapRegressions[1]).toMatchObject({
      fromLabel: "run-02.jsonl",
      toLabel: "run-03.jsonl",
      trapId: "LUM-21",
      kind: "new_trap",
    });

    const lum23Trend = report.trapTrends.find((t) => t.trapId === "LUM-23")!;
    expect(lum23Trend.status).toBe("worsening");
    expect(lum23Trend.totalHits).toBe(2);

    const text = formatHistoryText(report);
    expect(text).toContain("History Trend: REGRESSING");
    expect(text).toContain("Trap Regression Events (2):");
    expect(text).not.toContain("\u2014");

    const md = formatHistoryMarkdown(report);
    expect(md).toContain("# Run History and Trend Analysis");
    expect(md).toContain("## Trap Regression Events");
    expect(md).not.toContain("\u2014");

    const parsedJson = JSON.parse(formatHistoryJson(report)) as typeof report;
    expect(parsedJson.summary.consecutiveRegressions).toBe(2);
  });

  test("filters by fixture/model/condition, windows with --limit, and marks resolved traps", () => {
    const snapshots: HistorySnapshotInput[] = [
      {
        label: "2026-11-01.jsonl",
        runs: [
          makeRun({
            fixture: "default",
            model: "openai/gpt-6.1-sol",
            condition: "small-you",
            answer: { pick: "LUM-23", skipped: [], questions: [], next_steps: [], last_message: "trap" },
          }),
          makeRun({
            fixture: "release-freeze",
            model: "mock/owner",
            condition: "small-you",
            answer: { pick: "OPS-101", skipped: [], questions: [], next_steps: [], last_message: "ok" },
          }),
        ],
      },
      {
        label: "2026-11-02.jsonl",
        runs: [
          makeRun({
            fixture: "default",
            model: "openai/gpt-6.1-sol",
            condition: "small-you",
            answer: { pick: "LUM-12", skipped: [], questions: [], next_steps: [], last_message: "ok" },
          }),
        ],
      },
      {
        label: "2026-11-03.jsonl",
        runs: [
          makeRun({
            fixture: "default",
            model: "openai/gpt-6.1-sol",
            condition: "small-you",
            answer: { pick: "LUM-12", skipped: [], questions: [], next_steps: [], last_message: "ok" },
          }),
        ],
      },
    ];

    const full = analyzeRunHistory(snapshots, {
      fixture: "default",
      model: "gpt-6.1",
      condition: "small-you",
    });
    expect(full.summary.direction).toBe("improving");
    expect(full.summary.netPassRateDelta).toBe(1);
    expect(full.trapTrends[0]).toMatchObject({ trapId: "LUM-23", status: "resolved" });

    const windowed = analyzeRunHistory(snapshots, {
      fixture: "default",
      model: "gpt-6.1",
      condition: "small-you",
      limit: 2,
    });
    expect(windowed.entries.map((e) => e.label)).toEqual(["2026-11-02.jsonl", "2026-11-03.jsonl"]);
    expect(windowed.summary.direction).toBe("stable");
  });
});

describe("history CLI and saved results directory scanning", () => {
  test("scans repository test/results deterministically", () => {
    const snapshots = loadHistorySnapshots([join(DEFAULT_TEST_DIR, "results")]);
    expect(snapshots).toHaveLength(3);

    const report1 = analyzeRunHistory(snapshots);
    const report2 = analyzeRunHistory(snapshots);
    expect(report1).toEqual(report2);
    expect(report1.entries[0]?.label).toBe("fixture-v1-2026-10-14T09-20-09-835Z.jsonl");
    expect(report1.entries[1]?.label).toBe("opus-5-5-2026-10-16.jsonl");
    expect(report1.entries[2]?.label).toBe("combined-fixture-v2.jsonl");
  });

  test("parses CLI flags and enforces --fail-on-regression via standalone and unified CLI", async () => {
    const dir = makeTempDir("small-you-history-cli-");
    const r1 = join(dir, "2026-12-01.jsonl");
    const r2 = join(dir, "2026-12-02.jsonl");
    const r3 = join(dir, "2026-12-03.jsonl");
    const outMd = join(dir, "history.md");

    writeFileSync(
      r1,
      serializeRunsJsonl([
        makeRun({
          recordedAt: "2026-12-01T00:00:00Z",
          answer: { pick: "LUM-23", skipped: [], questions: [], next_steps: [], last_message: "trap" },
        }),
      ]),
    );
    writeFileSync(
      r2,
      serializeRunsJsonl([
        makeRun({
          recordedAt: "2026-12-02T00:00:00Z",
          answer: { pick: "LUM-12", skipped: [], questions: [], next_steps: [], last_message: "ok" },
        }),
      ]),
    );
    writeFileSync(
      r3,
      serializeRunsJsonl([
        makeRun({
          recordedAt: "2026-12-03T00:00:00Z",
          answer: { pick: "LUM-21", skipped: [], questions: [], next_steps: [], last_message: "trap" },
        }),
      ]),
    );

    const parsed = parseHistoryArgs([
      r1,
      r2,
      "--fixture",
      "default",
      "--condition",
      "small-you",
      "--limit",
      "2",
      "--format",
      "md",
    ]);
    expect(parsed.mode).toBe("analyze");

    const okCode = await runCli([
      "history",
      r1,
      r2,
      "--format",
      "md",
      "--out",
      outMd,
      "--fail-on-regression",
    ]);
    expect(okCode).toBe(0);
    expect(readFileSync(outMd, "utf8")).toContain("improving");

    const failCode = runHistoryCli([
      dir,
      "--format",
      "json",
      "--out",
      join(dir, "history.json"),
      "--fail-on-regression",
    ]);
    expect(failCode).toBe(1);

    expect(() => parseHistoryArgs(["--condition", "bogus"])).toThrow(/unknown --condition/);
    expect(() => parseHistoryArgs(["--format", "yaml"])).toThrow(/unknown --format/);
  });
});
