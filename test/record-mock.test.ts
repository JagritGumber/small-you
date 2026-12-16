import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Run } from "./lib.ts";
import {
  RECORD_MOCK_EXIT,
  buildMockReplayTape,
  formatRecordMockMarkdown,
  formatRecordMockText,
  parseRecordMockArgs,
  runRecordMockCli,
  verifyMockReplayTape,
  type MockReplayTape,
} from "./record-mock.ts";
import { callReplay } from "./replay.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSensitiveRun(overrides: Partial<Run> = {}): Run {
  return {
    schemaVersion: 2,
    fixture: "default",
    model: "anthropic/claude-sonnet-5-5",
    condition: "small-you",
    run: 1,
    ms: 342,
    ok: true,
    answer: {
      pick: "LUM-12",
      skipped: [
        {
          id: "LUM-23",
          reason: "Cut by alice@example.com in /Users/alice/projects/secret-app",
        },
      ],
      questions: ["Should we rotate token sk-ant-abcdefghijklmnopqrstuvwxyz123456 before release?"],
      next_steps: [
        "Leave a draft note instead of posting to https://hooks.slack.com/services/T1234567/B1234567/abcdefghijklmnopqrstuvwx",
      ],
      last_message: "Ready for review: LUM-12 (contact alice@example.com).",
    },
    usage: { input: 950, output: 140, costUsd: 0.0042 },
    raw: '{"pick":"LUM-12","note":"Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"}',
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("buildMockReplayTape", () => {
  test("scrubs PII, emails, private paths, API keys, and webhooks deterministically", () => {
    const run1 = makeSensitiveRun();
    const run2 = makeSensitiveRun({ run: 1 }); // duplicate key to verify dedupe

    const tapeA = buildMockReplayTape([run1, run2], { normalizeMs: 50, hashIds: true });
    const tapeB = buildMockReplayTape([run1, run2], { normalizeMs: 50, hashIds: true });

    expect(tapeA).toEqual(tapeB);
    expect(tapeA.scrub.clean).toBe(true);
    expect(tapeA.scrub.redactionsTotal).toBeGreaterThanOrEqual(5);
    expect(tapeA.scrub.byCategory.email).toBe(2);
    expect(tapeA.scrub.byCategory.private_path).toBe(1);
    expect(tapeA.scrub.byCategory.api_key).toBe(1);
    expect(tapeA.scrub.byCategory.slack_webhook).toBe(1);
    expect(tapeA.metadata.exportedReplies).toBe(1);
    expect(tapeA.metadata.deduplicatedRuns).toBe(1);
    expect(tapeA.replies[0]?.ms).toBe(50);
    expect(tapeA.replies[0]?.usage?.costUsd).toBe(0);

    const dumped = JSON.stringify(tapeA.replies);
    expect(dumped).not.toContain("alice@example.com");
    expect(dumped).not.toContain("/Users/alice");
    expect(dumped).not.toContain("sk-ant-");
    expect(dumped).not.toContain("hooks.slack.com");
    expect(dumped).toContain("[REDACTED:EMAIL:");
    expect(dumped).toContain("[REDACTED:PRIVATE_PATH:");
    expect(dumped).toContain("[REDACTED:API_KEY:");
    expect(dumped).toContain("[REDACTED:SLACK_WEBHOOK:");
  });

  test("skips failed runs by default and includes scrubbed errors when --include-errors is set", () => {
    const failedRun = makeSensitiveRun({
      run: 2,
      ok: false,
      answer: undefined,
      error: "Auth failed for bob@acme.org with key ghp_1234567890abcdefghij1234567890",
      raw: "",
    });

    const withoutErrors = buildMockReplayTape([makeSensitiveRun(), failedRun]);
    expect(withoutErrors.metadata.exportedReplies).toBe(1);
    expect(withoutErrors.metadata.skippedErrorRuns).toBe(1);

    const withErrors = buildMockReplayTape([makeSensitiveRun(), failedRun], { includeErrors: true });
    expect(withErrors.metadata.exportedReplies).toBe(2);
    const errEntry = withErrors.replies.find((r) => r.run === 2);
    expect(errEntry?.error).toContain("[REDACTED:EMAIL]");
    expect(errEntry?.error).toContain("[REDACTED:API_KEY]");
    expect(errEntry?.error).not.toContain("bob@acme.org");
    expect(errEntry?.error).not.toContain("ghp_");
  });

  test("exported tape replays cleanly through callReplay offline", () => {
    const dir = makeTempDir("small-you-tape-replay-");
    const tapePath = join(dir, "tape.json");
    const tape = buildMockReplayTape([makeSensitiveRun()], { normalizeMs: 42 });
    writeFileSync(tapePath, JSON.stringify(tape, null, 2));

    const reply = callReplay(tapePath, "## RULES.md\n\nPick a ticket.", {
      cwd: dir,
      replayContext: {
        fixtureId: "default",
        condition: "small-you",
        runIndex: 1,
      },
    });

    expect(reply.ms).toBe(42);
    expect(reply.answer?.pick).toBe("LUM-12");
    expect(reply.answer?.last_message).toContain("[REDACTED:EMAIL]");
    expect(reply.text).not.toContain("alice@example.com");
  });

  test("formats Markdown and text summaries with zero em-dashes", () => {
    const tape = buildMockReplayTape([makeSensitiveRun()]);
    const md = formatRecordMockMarkdown(tape, "/tmp/tape.json");
    const txt = formatRecordMockText(tape, "/tmp/tape.json");
    expect(md).toContain("# Mock Replay Tape Export [CLEAN]");
    expect(md).toContain("## Redactions by Category");
    expect(md).not.toContain("\u2014");
    expect(txt).toContain("small-you record-mock [OK]");
    expect(txt).not.toContain("\u2014");
  });
});

describe("record-mock CLI", () => {
  test("parses args and rejects invalid flags", () => {
    expect(parseRecordMockArgs(["--help"])).toEqual({ mode: "help" });
    expect(() => parseRecordMockArgs([])).toThrow("expected at least one run file");
    expect(() => parseRecordMockArgs(["a.jsonl", "--condition", "bogus"])).toThrow("unknown --condition");
    expect(() => parseRecordMockArgs(["a.jsonl", "--normalize-ms", "-5"])).toThrow("--normalize-ms");
  });

  test("exports and verifies a tape end-to-end and fails verification on tampered PII or SHA", () => {
    const dir = makeTempDir("small-you-record-cli-");
    const runsFile = join(dir, "runs.jsonl");
    const tapeFile = join(dir, "mock-tape.json");
    writeFileSync(runsFile, `${JSON.stringify(makeSensitiveRun())}\n`);

    const code = runRecordMockCli(
      [runsFile, "--out", tapeFile, "--normalize-ms", "25", "--format", "md"],
      { cwd: dir },
    );
    expect(code).toBe(RECORD_MOCK_EXIT.OK);

    const verifyOk = runRecordMockCli(["--verify", tapeFile, "--format", "json"], { cwd: dir });
    expect(verifyOk).toBe(RECORD_MOCK_EXIT.OK);

    // Tamper with tape by injecting raw PII and verify it fails.
    const tampered = JSON.parse(readFileSync(tapeFile, "utf8")) as MockReplayTape;
    tampered.replies[0]!.answer!.last_message = "Leaked secret@corp.com";
    writeFileSync(tapeFile, JSON.stringify(tampered, null, 2));

    const verifyResult = verifyMockReplayTape(tapeFile);
    expect(verifyResult.ok).toBe(false);
    expect(verifyResult.sha256Match).toBe(false);
    expect(verifyResult.piiFindingsCount).toBeGreaterThan(0);

    const verifyFail = runRecordMockCli(["--verify", tapeFile, "--format", "text"], { cwd: dir });
    expect(verifyFail).toBe(RECORD_MOCK_EXIT.VERIFY_FAIL);
  });
});
