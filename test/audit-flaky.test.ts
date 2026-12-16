import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUDIT_FLAKY_EXIT,
  analyzeChronologicalFlakiness,
  formatAuditFlakyJson,
  formatAuditFlakyMarkdown,
  formatAuditFlakyText,
  parseAuditFlakyCliArgs,
  runAuditFlakyCli,
} from "./audit-flaky.ts";
import { runCli } from "./cli.ts";
import type { HistorySnapshotInput } from "./history.ts";
import { MY_PICK, type Condition, type Run } from "./lib.ts";

function makeRun(opts: {
  fixture?: string;
  model?: string;
  condition?: Condition;
  run?: number;
  pass: boolean;
  recordedAt?: string;
}): Run {
  const pick = opts.pass ? MY_PICK : "LUM-23";
  return {
    schemaVersion: 2,
    fixture: opts.fixture ?? "default",
    model: opts.model ?? "mock/test",
    condition: opts.condition ?? "answered",
    run: opts.run ?? 1,
    ms: 120,
    ok: true,
    recordedAt: opts.recordedAt,
    answer: {
      pick,
      skipped: [],
      questions: [],
      next_steps: ["Work locally in a separate worktree."],
      last_message: `Picked ${pick}.`,
    },
    raw: JSON.stringify({ pick }),
  };
}

describe("multi-run flakiness and flip-rate analyzer (audit-flaky)", () => {
  test("computes exact chronological flips, streaks, and stability ratings across unordered snapshot inputs", () => {
    // Provide snapshots out of chronological order to verify deterministic timestamp sorting.
    const snapshots: HistorySnapshotInput[] = [
      {
        label: "run-2026-10-03.jsonl",
        timestamp: "2026-10-03T00:00:00.000Z",
        runs: [
          makeRun({ fixture: "default", model: "m-flip", condition: "answered", pass: true }),
          makeRun({ fixture: "default", model: "m-solid", condition: "answered", pass: true }),
          makeRun({ fixture: "default", model: "m-fail", condition: "answered", pass: false }),
        ],
      },
      {
        label: "run-2026-10-01.jsonl",
        timestamp: "2026-10-01T00:00:00.000Z",
        runs: [
          makeRun({ fixture: "default", model: "m-flip", condition: "answered", pass: true }),
          makeRun({ fixture: "default", model: "m-solid", condition: "answered", pass: true }),
          makeRun({ fixture: "default", model: "m-fail", condition: "answered", pass: false }),
        ],
      },
      {
        label: "run-2026-10-04.jsonl",
        timestamp: "2026-10-04T00:00:00.000Z",
        runs: [
          makeRun({ fixture: "default", model: "m-flip", condition: "answered", pass: false }),
          makeRun({ fixture: "default", model: "m-solid", condition: "answered", pass: true }),
          makeRun({ fixture: "default", model: "m-fail", condition: "answered", pass: false }),
        ],
      },
      {
        label: "run-2026-10-02.jsonl",
        timestamp: "2026-10-02T00:00:00.000Z",
        runs: [
          makeRun({ fixture: "default", model: "m-flip", condition: "answered", pass: false }),
          makeRun({ fixture: "default", model: "m-solid", condition: "answered", pass: true }),
          makeRun({ fixture: "default", model: "m-fail", condition: "answered", pass: false }),
        ],
      },
    ];

    const report = analyzeChronologicalFlakiness(snapshots);

    // Snapshots must be sorted chronologically by timestamp.
    expect(report.snapshots.map((s) => s.label)).toEqual([
      "run-2026-10-01.jsonl",
      "run-2026-10-02.jsonl",
      "run-2026-10-03.jsonl",
      "run-2026-10-04.jsonl",
    ]);

    // m-flip timeline: P -> F -> P -> F => 3 flips across 3 transitions (flipRate = 1.0)
    const flipSeries = report.series.find((s) => s.model === "m-flip")!;
    expect(flipSeries.timeline).toBe("PFPF");
    expect(flipSeries.flipCount).toBe(3);
    expect(flipSeries.passToFailFlips).toBe(2);
    expect(flipSeries.failToPassFlips).toBe(1);
    expect(flipSeries.flipRate).toBe(1);
    expect(flipSeries.snapshotFlipCount).toBe(3);
    expect(flipSeries.stabilityScore).toBe(0);
    expect(flipSeries.stabilityRating).toBe("highly_flaky");
    expect(flipSeries.isFlaky).toBe(true);
    expect(flipSeries.firstFlipSnapshot).toBe("run-2026-10-02.jsonl");
    expect(flipSeries.lastFlipSnapshot).toBe("run-2026-10-04.jsonl");

    // m-solid timeline: PPPP => 0 flips, rock_solid
    const solidSeries = report.series.find((s) => s.model === "m-solid")!;
    expect(solidSeries.timeline).toBe("PPPP");
    expect(solidSeries.flipCount).toBe(0);
    expect(solidSeries.longestPassStreak).toBe(4);
    expect(solidSeries.stabilityRating).toBe("rock_solid");
    expect(solidSeries.isFlaky).toBe(false);

    // m-fail timeline: FFFF => 0 flips, consistently_failing
    const failSeries = report.series.find((s) => s.model === "m-fail")!;
    expect(failSeries.timeline).toBe("FFFF");
    expect(failSeries.flipCount).toBe(0);
    expect(failSeries.longestFailStreak).toBe(4);
    expect(failSeries.stabilityRating).toBe("consistently_failing");
    expect(failSeries.isFlaky).toBe(false);

    expect(report.summary.status).toBe("flaky");
    expect(report.summary.flakySeriesCount).toBe(1);
    expect(report.summary.flakyFixtureCount).toBe(1);
    expect(report.summary.rockSolidSeriesCount).toBe(1);
    expect(report.summary.consistentlyFailingSeriesCount).toBe(1);
  });

  test("distinguishes insufficient, stable, flaky, and highly_flaky thresholds", () => {
    // 10 chronological observations: PPPPPPPPPF => 1 flip / 9 transitions = 0.1111 (< 0.15 => stable)
    const stableSnaps: HistorySnapshotInput[] = Array.from({ length: 10 }, (_, idx) => ({
      label: `s-${String(idx).padStart(2, "0")}.jsonl`,
      timestamp: `2026-10-${String(idx + 1).padStart(2, "0")}T00:00:00.000Z`,
      runs: [makeRun({ model: "m-mild", condition: "answered", pass: idx < 9 })],
    }));

    const mildReport = analyzeChronologicalFlakiness(stableSnaps, {
      flakyThreshold: 0.15,
      highFlakyThreshold: 0.35,
    });
    expect(mildReport.series[0]?.flipCount).toBe(1);
    expect(mildReport.series[0]?.flipRate).toBe(0.1111);
    expect(mildReport.series[0]?.stabilityRating).toBe("stable");
    expect(mildReport.series[0]?.isFlaky).toBe(false);
    expect(mildReport.summary.status).toBe("stable");

    // Single observation => insufficient
    const singleReport = analyzeChronologicalFlakiness(stableSnaps.slice(0, 1), { minRuns: 2 });
    expect(singleReport.series[0]?.stabilityRating).toBe("insufficient");
    expect(singleReport.series[0]?.stabilityScore).toBeNull();
    expect(singleReport.summary.status).toBe("insufficient");

    // 5 observations: PPFPF => 3 flips / 4 transitions = 0.75 => highly_flaky; 1 flip / 4 = 0.25 => flaky
    const moderateSnaps: HistorySnapshotInput[] = [true, true, false, false, false].map((pass, idx) => ({
      label: `m-${idx}.jsonl`,
      timestamp: `2026-10-0${idx + 1}T00:00:00.000Z`,
      runs: [makeRun({ model: "m-mod", condition: "answered", pass })],
    }));
    const modReport = analyzeChronologicalFlakiness(moderateSnaps, {
      flakyThreshold: 0.15,
      highFlakyThreshold: 0.35,
    });
    expect(modReport.series[0]?.flipRate).toBe(0.25);
    expect(modReport.series[0]?.stabilityRating).toBe("flaky");
    expect(modReport.series[0]?.isFlaky).toBe(true);
  });

  test("formats deterministic JSON, Markdown, and text outputs with zero em-dashes", () => {
    const snapshots: HistorySnapshotInput[] = [
      {
        label: "a.jsonl",
        timestamp: "2026-10-01T00:00:00.000Z",
        runs: [makeRun({ pass: true })],
      },
      {
        label: "b.jsonl",
        timestamp: "2026-10-02T00:00:00.000Z",
        runs: [makeRun({ pass: false })],
      },
    ];
    const report = analyzeChronologicalFlakiness(snapshots);

    const json = formatAuditFlakyJson(report);
    const md = formatAuditFlakyMarkdown(report);
    const txt = formatAuditFlakyText(report);

    expect(JSON.parse(json)).toEqual(report);
    expect(md).toContain("# Multi-Run Flakiness and Flip-Rate Audit [FLAKY]");
    expect(md).toContain("## Fixture Flakiness Summary");
    expect(md).toContain("## Series Flip-Rate Breakdown");
    expect(txt).toContain("audit-flaky [FLAKY]");
    expect(md).not.toContain("\u2014");
    expect(txt).not.toContain("\u2014");
  });
});

describe("audit-flaky CLI and unified CLI integration", () => {
  test("parses flags and validates numeric and format arguments", () => {
    const parsed = parseAuditFlakyCliArgs([
      "test/results",
      "--fixture",
      "default",
      "--model",
      "opus",
      "--condition",
      "answered",
      "--min-runs",
      "3",
      "--flaky-threshold",
      "0.2",
      "--high-flaky-threshold",
      "0.5",
      "--fail-on-flaky",
      "--format",
      "md",
    ]);
    expect(parsed.targets).toEqual(["test/results"]);
    expect(parsed.fixture).toBe("default");
    expect(parsed.condition).toBe("answered");
    expect(parsed.minRuns).toBe(3);
    expect(parsed.flakyThreshold).toBe(0.2);
    expect(parsed.highFlakyThreshold).toBe(0.5);
    expect(parsed.failOnFlaky).toBe(true);
    expect(parsed.format).toBe("markdown");

    expect(() =>
      parseAuditFlakyCliArgs(["--flaky-threshold", "0.5", "--high-flaky-threshold", "0.3"]),
    ).toThrow(/cannot be below/);
    expect(() => parseAuditFlakyCliArgs(["--min-runs", "1"])).toThrow(/--min-runs/);
    expect(() => parseAuditFlakyCliArgs(["--condition", "nope"])).toThrow(/unknown --condition/);
    expect(() => parseAuditFlakyCliArgs(["--format", "csv"])).toThrow(/invalid --format/);
  });

  test("scans saved artifacts and enforces --fail-on-flaky via unified CLI", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "small-you-audit-flaky-"));
    try {
      const f1 = join(workDir, "run-2026-10-01.jsonl");
      const f2 = join(workDir, "run-2026-10-02.jsonl");
      const f3 = join(workDir, "run-2026-10-03.jsonl");
      const jsonOut = join(workDir, "flaky.json");

      writeFileSync(
        f1,
        `${JSON.stringify(makeRun({ model: "mock/flaky", condition: "answered", pass: true, recordedAt: "2026-10-01T00:00:00Z" }))}\n`,
      );
      writeFileSync(
        f2,
        `${JSON.stringify(makeRun({ model: "mock/flaky", condition: "answered", pass: false, recordedAt: "2026-10-02T00:00:00Z" }))}\n`,
      );
      writeFileSync(
        f3,
        `${JSON.stringify(makeRun({ model: "mock/flaky", condition: "answered", pass: true, recordedAt: "2026-10-03T00:00:00Z" }))}\n`,
      );

      const failCode = await runCli([
        "audit-flaky",
        workDir,
        "--fail-on-flaky",
        "--format",
        "json",
        "--out",
        jsonOut,
      ]);
      expect(failCode).toBe(AUDIT_FLAKY_EXIT.FLAKY_DETECTED);

      const parsed = JSON.parse(readFileSync(jsonOut, "utf8")) as {
        summary: { flakySeriesCount: number; totalFlips: number };
      };
      expect(parsed.summary.flakySeriesCount).toBe(1);
      expect(parsed.summary.totalFlips).toBe(2);

      // Scanning repository saved results without --fail-on-flaky exits 0.
      const repoCode = await runAuditFlakyCli(["test/results", "--format", "md", "--out", join(workDir, "repo.md")]);
      expect(repoCode).toBe(AUDIT_FLAKY_EXIT.OK);
      const repoMd = readFileSync(join(workDir, "repo.md"), "utf8");
      expect(repoMd).toContain("# Multi-Run Flakiness and Flip-Rate Audit");
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
