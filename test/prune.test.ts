import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import type { Run } from "./lib.ts";
import {
  PRUNE_EXIT,
  formatPruneReportMarkdown,
  formatPruneReportText,
  isStrictlyConfinedPath,
  parsePruneRunsCliArgs,
  pruneSavedRuns,
  runPruneRunsCli,
  type PruneRunsReport,
} from "./prune.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeRunFile(filePath: string, overrides: Partial<Run> = {}): void {
  const answer = {
    pick: "LUM-12",
    skipped: [],
    questions: [],
    next_steps: [],
    last_message: "Pick LUM-12.",
  };
  const run: Run = {
    schemaVersion: 2,
    fixture: "default",
    model: "mock/owner",
    condition: "small-you",
    run: 1,
    ms: 10,
    ok: true,
    answer,
    raw: JSON.stringify(answer),
    ...overrides,
  };
  writeFileSync(filePath, JSON.stringify(run) + "\n", "utf8");
}

describe("safe saved-run retention pruner (prune-runs)", () => {
  test("enforces --keep-latest, --keep-days, built-in baselines, explicit baselines, keep manifests, and --keep-tagged", () => {
    const dir = makeTempDir("small-you-prune-policy-");
    try {
      // Create 6 runs with distinct recordedAt dates
      writeRunFile(join(dir, "run-01-old.jsonl"), { recordedAt: "2026-10-01T00:00:00.000Z" });
      writeRunFile(join(dir, "run-02-old-baseline.jsonl"), { recordedAt: "2026-10-02T00:00:00.000Z" });
      writeRunFile(join(dir, "run-03-tagged.jsonl"), {
        recordedAt: "2026-10-03T00:00:00.000Z",
        variant: "canary-v3",
      });
      writeRunFile(join(dir, "run-04-manifest.jsonl"), { recordedAt: "2026-10-04T00:00:00.000Z" });
      writeRunFile(join(dir, "run-05-recent.jsonl"), { recordedAt: "2026-10-20T00:00:00.000Z" });
      writeRunFile(join(dir, "run-06-newest.jsonl"), { recordedAt: "2026-10-25T00:00:00.000Z" });

      // Non-run files and hidden files must never be pruned
      writeFileSync(join(dir, "README.md"), "# Keep me\n", "utf8");
      writeFileSync(join(dir, "not-a-run.jsonl"), '{"hello":"world"}\n', "utf8");
      writeFileSync(join(dir, ".small-you-keep"), "run-04-manifest.jsonl\n", "utf8");

      // Dry-run first: keep-latest=1, keep-days=7 (relative to 2026-10-26 -> keeps Oct 20 & Oct 25),
      // keep-tagged=canary, keep-baselines=true
      const dry = pruneSavedRuns({
        dir,
        keepLatest: 1,
        keepDays: 7,
        keepTagged: ["canary"],
        keepBaselines: true,
        dryRun: true,
        now: "2026-10-26T00:00:00.000Z",
      });

      expect(dry.dryRun).toBe(true);
      expect(dry.summary.candidateRunFiles).toBe(6);
      expect(dry.summary.keptCount).toBe(5);
      expect(dry.summary.wouldPruneCount).toBe(1);
      expect(dry.summary.prunedCount).toBe(0);
      expect(dry.pruned.map((p) => p.relativePath)).toEqual(["run-01-old.jsonl"]);
      // Dry-run must NOT delete the file
      expect(existsSync(join(dir, "run-01-old.jsonl"))).toBe(true);

      // Apply real prune
      const applied = pruneSavedRuns({
        dir,
        keepLatest: 1,
        keepDays: 7,
        keepTagged: ["canary"],
        keepBaselines: true,
        dryRun: false,
        now: "2026-10-26T00:00:00.000Z",
      });

      expect(applied.summary.prunedCount).toBe(1);
      expect(applied.summary.bytesFreed).toBeGreaterThan(0);
      expect(existsSync(join(dir, "run-01-old.jsonl"))).toBe(false);
      // All protected runs & non-run files remain intact
      expect(existsSync(join(dir, "run-02-old-baseline.jsonl"))).toBe(true);
      expect(existsSync(join(dir, "run-03-tagged.jsonl"))).toBe(true);
      expect(existsSync(join(dir, "run-04-manifest.jsonl"))).toBe(true);
      expect(existsSync(join(dir, "run-05-recent.jsonl"))).toBe(true);
      expect(existsSync(join(dir, "run-06-newest.jsonl"))).toBe(true);
      expect(existsSync(join(dir, "README.md"))).toBe(true);
      expect(existsSync(join(dir, "not-a-run.jsonl"))).toBe(true);

      expect(formatPruneReportText(applied)).toContain("prune-runs [APPLIED]");
      expect(formatPruneReportMarkdown(applied)).toContain("# Saved-Run Retention Prune Report");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("strictly blocks file symlinks, directory symlinks, and symlinked root directories", () => {
    const parent = makeTempDir("small-you-prune-symlink-");
    try {
      const targetDir = join(parent, "runs");
      const outsideDir = join(parent, "outside");
      mkdirSync(targetDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      const outsideSecret = join(outsideDir, "important-2020-01-01.jsonl");
      writeRunFile(outsideSecret, { recordedAt: "2020-01-01T00:00:00.000Z" });
      const insideOld = join(targetDir, "old-2021-01-01.jsonl");
      writeRunFile(insideOld, { recordedAt: "2021-01-01T00:00:00.000Z" });
      const insideNew = join(targetDir, "new-2026-12-01.jsonl");
      writeRunFile(insideNew, { recordedAt: "2026-12-01T00:00:00.000Z" });

      // Plant both a file symlink and a directory symlink escaping outside targetDir
      const fileLink = join(targetDir, "escape-link.jsonl");
      const dirLink = join(targetDir, "escape-dir");
      symlinkSync(outsideSecret, fileLink);
      symlinkSync(outsideDir, dirLink);

      // Symlinked root itself must be rejected immediately
      const rootLink = join(parent, "root-link");
      symlinkSync(targetDir, rootLink);
      expect(() => pruneSavedRuns({ dir: rootLink, keepLatest: 0 })).toThrow(/symlinked root directory/i);

      // Run pruner with recursive=true and keepLatest=1
      const report = pruneSavedRuns({
        dir: targetDir,
        keepLatest: 1,
        recursive: true,
        dryRun: false,
      });

      expect(report.summary.prunedCount).toBe(1);
      expect(report.pruned.map((p) => p.relativePath)).toEqual(["old-2021-01-01.jsonl"]);
      expect(report.summary.symlinkGuardCount).toBe(2);
      expect(report.guardEvents.filter((g) => g.kind === "symlink_rejected")).toHaveLength(2);

      // Neither the external target nor the symlinks were followed or deleted!
      expect(existsSync(outsideSecret)).toBe(true);
      expect(existsSync(fileLink)).toBe(true);
      expect(existsSync(dirLink)).toBe(true);
      expect(existsSync(insideNew)).toBe(true);
      expect(existsSync(insideOld)).toBe(false);

      // Verify path confinement helper rejects traversal and self-root
      expect(isStrictlyConfinedPath(targetDir, targetDir)).toBe(false);
      expect(isStrictlyConfinedPath(outsideSecret, targetDir)).toBe(false);
      expect(isStrictlyConfinedPath(join(targetDir, "sub", "a.jsonl"), targetDir)).toBe(true);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("enforces --max-delete circuit breaker without deleting any files", () => {
    const dir = makeTempDir("small-you-prune-breaker-");
    try {
      writeRunFile(join(dir, "r1.jsonl"), { recordedAt: "2026-01-01T00:00:00.000Z" });
      writeRunFile(join(dir, "r2.jsonl"), { recordedAt: "2026-01-02T00:00:00.000Z" });
      writeRunFile(join(dir, "r3.jsonl"), { recordedAt: "2026-01-03T00:00:00.000Z" });
      writeRunFile(join(dir, "r4.jsonl"), { recordedAt: "2026-01-04T00:00:00.000Z" });

      const report = pruneSavedRuns({
        dir,
        keepLatest: 1,
        maxDelete: 2, // 3 would be deleted -> trips circuit breaker
        dryRun: false,
      });

      expect(report.abortedByCircuitBreaker).toBe(true);
      expect(report.summary.prunedCount).toBe(0);
      expect(report.summary.wouldPruneCount).toBe(3);
      expect(report.guardEvents.some((g) => g.kind === "max_delete_exceeded")).toBe(true);
      // Every file must still exist on disk
      expect(existsSync(join(dir, "r1.jsonl"))).toBe(true);
      expect(existsSync(join(dir, "r2.jsonl"))).toBe(true);
      expect(existsSync(join(dir, "r3.jsonl"))).toBe(true);
      expect(existsSync(join(dir, "r4.jsonl"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("prune-runs CLI and unified CLI integration", () => {
  test("parses flags and rejects invalid numbers or formats", () => {
    const parsed = parsePruneRunsCliArgs([
      "test/results",
      "--keep-latest",
      "3",
      "--keep-days",
      "14",
      "--keep-tagged",
      "release,gold",
      "--baseline",
      "combined-fixture-v2.jsonl",
      "--max-delete",
      "5",
      "--dry-run",
      "--fail-on-guard",
      "--format",
      "json",
    ]);
    expect(parsed.mode).toBe("run");
    if (parsed.mode === "run") {
      expect(parsed.dir).toBe("test/results");
      expect(parsed.keepLatest).toBe(3);
      expect(parsed.keepDays).toBe(14);
      expect(parsed.keepTagged).toEqual(["release", "gold"]);
      expect(parsed.baselines).toEqual(["combined-fixture-v2.jsonl"]);
      expect(parsed.maxDelete).toBe(5);
      expect(parsed.dryRun).toBe(true);
      expect(parsed.failOnGuard).toBe(true);
      expect(parsed.format).toBe("json");
    }

    expect(parsePruneRunsCliArgs(["--help"]).mode).toBe("help");
    expect(() => parsePruneRunsCliArgs(["--keep-latest", "-1"])).toThrow(/--keep-latest/i);
    expect(() => parsePruneRunsCliArgs(["--keep-days", "abc"])).toThrow(/--keep-days/i);
    expect(() => parsePruneRunsCliArgs(["--format", "yaml"])).toThrow(/invalid --format/i);
  });

  test("runs dry-run on repository test/results and enforces --fail-on-guard exit code via unified CLI", async () => {
    const dir = makeTempDir("small-you-prune-cli-");
    try {
      const dryOut = join(dir, "dry.json");
      const code = await runCli([
        "prune-runs",
        "test/results",
        "--keep-latest",
        "5",
        "--dry-run",
        "--format",
        "json",
        "--out",
        dryOut,
      ]);
      expect(code).toBe(PRUNE_EXIT.OK);
      const report = JSON.parse(readFileSync(dryOut, "utf8")) as PruneRunsReport;
      expect(report.dryRun).toBe(true);
      expect(report.summary.candidateRunFiles).toBe(3);
      expect(report.summary.keptCount).toBe(3);
      expect(report.summary.wouldPruneCount).toBe(0);

      // Plant a symlink in a temp dir and check --fail-on-guard returns exit 1
      const guardedDir = join(dir, "guarded");
      mkdirSync(guardedDir, { recursive: true });
      const realRun = join(guardedDir, "r1.jsonl");
      writeRunFile(realRun, { recordedAt: "2026-10-01T00:00:00.000Z" });
      symlinkSync(realRun, join(guardedDir, "sneaky-link.jsonl"));

      const guardCode = await runPruneRunsCli([
        guardedDir,
        "--dry-run",
        "--fail-on-guard",
        "--out",
        join(dir, "guard.txt"),
      ]);
      expect(guardCode).toBe(PRUNE_EXIT.GUARD_VIOLATION);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
