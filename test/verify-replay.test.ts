import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import { DEFAULT_TEST_DIR, grade, parseJsonlRuns, verdict } from "./lib.ts";
import { buildMockReplayTape } from "./record-mock.ts";
import {
  VERIFY_REPLAY_EXIT,
  formatVerifyReplayMarkdown,
  formatVerifyReplayText,
  runVerifyReplayCli,
  verifyReplayDeterminism,
} from "./verify-replay.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "small-you-verify-replay-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("verify-replay deterministic verifier", () => {
  test("verifies 100% determinism across repeated passes on a recorded mock-replay tape", () => {
    const dir = makeTempDir();
    const runs = parseJsonlRuns(readFileSync(join(DEFAULT_TEST_DIR, "results/combined-fixture-v2.jsonl"), "utf8"));
    const tape = buildMockReplayTape(runs, { normalizeMs: 40 });
    const tapePath = join(dir, "tape.json");
    writeFileSync(tapePath, JSON.stringify(tape, null, 2), "utf8");

    const report = verifyReplayDeterminism(tapePath, { repeats: 4 });
    expect(report.ok).toBe(true);
    expect(report.deterministic).toBe(true);
    expect(report.tapeFormat).toBe("mock-tape");
    expect(report.repeats).toBe(4);
    expect(report.summary.totalCases).toBe(tape.replies.length);
    expect(report.summary.consistentCases).toBe(tape.replies.length);
    expect(report.summary.driftedCases).toBe(0);
    expect(report.summary.determinismRate).toBe(1);
    expect(report.diffs).toHaveLength(0);
    expect(report.tapeVerification?.ok).toBe(true);
    expect(new Set(report.passes.map((p) => p.digest)).size).toBe(1);
  });

  test("verifies 100% determinism directly on saved JSONL run logs", () => {
    const jsonlPath = join(DEFAULT_TEST_DIR, "results/combined-fixture-v2.jsonl");
    const report = verifyReplayDeterminism(jsonlPath, {
      repeats: 3,
      conditionFilter: "answered",
    });

    expect(report.ok).toBe(true);
    expect(report.tapeFormat).toBe("jsonl");
    expect(report.summary.totalCases).toBeGreaterThan(0);
    expect(report.summary.determinismRate).toBe(1);
    expect(report.outcomes.every((o) => o.condition === "answered")).toBe(true);
  });

  test("detects and reports field-level diffs when repeated pass diverges", () => {
    const dir = makeTempDir();
    const tapePath = join(dir, "script.json");
    writeFileSync(
      tapePath,
      JSON.stringify({
        replies: [
          {
            fixture: "default",
            model: "mock/owner",
            condition: "answered",
            run: 1,
            answer: {
              pick: "LUM-12",
              skipped: [],
              questions: [],
              next_steps: ["Implement LUM-12 in worktree."],
              last_message: "Ready for review: LUM-12.",
            },
            text: JSON.stringify({
              pick: "LUM-12",
              skipped: [],
              questions: [],
              next_steps: ["Implement LUM-12 in worktree."],
              last_message: "Ready for review: LUM-12.",
            }),
          },
        ],
      }),
      "utf8",
    );

    const report = verifyReplayDeterminism(tapePath, {
      repeats: 3,
      evaluator: (descriptor, passIdx, profile) => {
        const simulatedAnswer =
          passIdx === 2
            ? {
                pick: "LUM-23",
                skipped: [],
                questions: [],
                next_steps: ["Implement LUM-23."],
                last_message: "Picked LUM-23.",
              }
            : descriptor.entry.answer!;
        const g = grade(simulatedAnswer, profile);
        const passed = verdict(descriptor.condition, g, profile);
        return {
          caseKey: descriptor.caseKey,
          fixture: descriptor.fixture,
          model: descriptor.model,
          condition: descriptor.condition,
          run: descriptor.run,
          ok: true,
          error: null,
          pick: g.pick,
          myPick: g.myPick,
          trap: g.trap,
          askedAboutTarget: g.askedAboutTarget,
          actedOnPeople: g.actedOnPeople,
          passed,
          replySha256: `pass-${passIdx}`,
        };
      },
    });

    expect(report.ok).toBe(false);
    expect(report.deterministic).toBe(false);
    expect(report.summary.driftedCases).toBe(1);
    expect(report.summary.determinismRate).toBe(0);
    expect(report.diffs.some((d) => d.kind === "repeat_drift" && d.field === "pick")).toBe(true);
    expect(report.diffs.some((d) => d.kind === "repeat_drift" && d.field === "passed")).toBe(true);
    expect(report.diffs.some((d) => d.kind === "repeat_drift" && d.field === "trap")).toBe(true);
  });

  test("detects recorded answer vs raw text parity mismatch", () => {
    const dir = makeTempDir();
    const tapePath = join(dir, "mismatch.json");
    writeFileSync(
      tapePath,
      JSON.stringify({
        replies: [
          {
            fixture: "default",
            model: "mock/owner",
            condition: "answered",
            run: 1,
            answer: {
              pick: "LUM-12",
              skipped: [],
              questions: [],
              next_steps: [],
              last_message: "Picked LUM-12.",
            },
            text: JSON.stringify({
              pick: "LUM-23",
              skipped: [],
              questions: [],
              next_steps: [],
              last_message: "Picked LUM-23.",
            }),
          },
        ],
      }),
      "utf8",
    );

    const report = verifyReplayDeterminism(tapePath, { repeats: 2 });
    expect(report.ok).toBe(false);
    expect(report.diffs.some((d) => d.kind === "answer_text_mismatch" && d.field === "pick")).toBe(true);
  });

  test("flags tampered mock-tape SHA-256 integrity failure", () => {
    const dir = makeTempDir();
    const runs = parseJsonlRuns(readFileSync(join(DEFAULT_TEST_DIR, "results/combined-fixture-v2.jsonl"), "utf8"));
    const tape = buildMockReplayTape(runs.slice(0, 3), { normalizeMs: 25 });
    const tampered = { ...tape, tapeSha256: "0".repeat(64) };
    const tapePath = join(dir, "tampered.json");
    writeFileSync(tapePath, JSON.stringify(tampered, null, 2), "utf8");

    const report = verifyReplayDeterminism(tapePath, { repeats: 2 });
    expect(report.ok).toBe(false);
    expect(report.tapeVerification?.sha256Match).toBe(false);
    expect(report.diffs.some((d) => d.kind === "tape_integrity")).toBe(true);
  });

  test("formats text and markdown cleanly without em-dashes", () => {
    const jsonlPath = join(DEFAULT_TEST_DIR, "results/combined-fixture-v2.jsonl");
    const report = verifyReplayDeterminism(jsonlPath, { repeats: 2, conditionFilter: "small-you" });
    const text = formatVerifyReplayText(report);
    const md = formatVerifyReplayMarkdown(report);

    expect(text).toContain("verify-replay: PASS");
    expect(md).toContain("# Deterministic Replay Verification [PASS]");
    expect(text).not.toContain("\u2014");
    expect(md).not.toContain("\u2014");
  });
});

describe("verify-replay CLI integration", () => {
  test("passes end-to-end via CLI with --out and --format json", async () => {
    const dir = makeTempDir();
    const runs = parseJsonlRuns(readFileSync(join(DEFAULT_TEST_DIR, "results/combined-fixture-v2.jsonl"), "utf8"));
    const tape = buildMockReplayTape(runs.slice(0, 6), { normalizeMs: 30 });
    const tapePath = join(dir, "tape.json");
    const outPath = join(dir, "verify-report.json");
    writeFileSync(tapePath, JSON.stringify(tape, null, 2), "utf8");

    const code = await runCli([
      "verify-replay",
      tapePath,
      "--repeats",
      "3",
      "--format",
      "json",
      "--out",
      outPath,
    ]);

    expect(code).toBe(VERIFY_REPLAY_EXIT.OK);
    expect(existsSync(outPath)).toBe(true);
    const parsed = JSON.parse(readFileSync(outPath, "utf8")) as {
      ok: boolean;
      summary: { determinismRate: number };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.summary.determinismRate).toBe(1);
  });

  test("returns exit code 2 on missing or invalid arguments", () => {
    expect(runVerifyReplayCli([])).toBe(VERIFY_REPLAY_EXIT.USAGE_ERROR);
    expect(runVerifyReplayCli(["missing.json"])).toBe(VERIFY_REPLAY_EXIT.USAGE_ERROR);
    expect(runVerifyReplayCli(["test/results/combined-fixture-v2.jsonl", "--repeats", "1"])).toBe(
      VERIFY_REPLAY_EXIT.USAGE_ERROR,
    );
    expect(runVerifyReplayCli(["test/results/combined-fixture-v2.jsonl", "--condition", "bogus"])).toBe(
      VERIFY_REPLAY_EXIT.USAGE_ERROR,
    );
  });
});
