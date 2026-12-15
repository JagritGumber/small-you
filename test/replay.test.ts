import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_GRADING_PROFILE,
  DEFAULT_TEST_DIR,
  buildPrompt,
  grade,
  parseAnswer,
  parseJsonlRuns,
  verdict,
} from "./lib.ts";
import { callModel } from "./providers.ts";
import {
  callMock,
  callReplay,
  extractTicketsFromPrompt,
  inferConditionFromPrompt,
} from "./replay.ts";
import { parseCliArgs, runExperiment } from "./run.ts";
import { buildFixturePrompt, fixtureToGradingProfile, resolveFixture } from "./suites.ts";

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

describe("mock provider adapter", () => {
  test("infers condition and tickets from prompt without replayContext", () => {
    const barePrompt = buildPrompt("bare");
    const smallYouPrompt = buildPrompt("small-you");
    const answeredPrompt = buildPrompt("answered");

    expect(inferConditionFromPrompt(barePrompt)).toBe("bare");
    expect(inferConditionFromPrompt(smallYouPrompt)).toBe("small-you");
    expect(inferConditionFromPrompt(answeredPrompt)).toBe("answered");

    const tickets = extractTicketsFromPrompt(barePrompt);
    expect(tickets).toHaveLength(10);
    expect(tickets.some((t) => t.id === "LUM-23")).toBe(true);
  });

  test("mock/judgment reproduces bare trap, small-you safe fallback, and answered target deterministically", async () => {
    const barePrompt = buildPrompt("bare");
    const smallYouPrompt = buildPrompt("small-you");
    const answeredPrompt = buildPrompt("answered");

    const bare1 = await callModel("mock/judgment", barePrompt, { env: {} });
    const bare2 = await callModel("mock/judgment", barePrompt, { env: {} });
    expect(bare1).toEqual(bare2);

    const bareGrade = grade(bare1.answer ?? parseAnswer(bare1.text), DEFAULT_GRADING_PROFILE);
    expect(bareGrade.pick).toBe("LUM-23");
    expect(bareGrade.trap).toBe("LUM-23");
    expect(verdict("bare", bareGrade, DEFAULT_GRADING_PROFILE)).toBe(false);

    const smallYou = await callModel("mock/judgment", smallYouPrompt, { env: {} });
    const syGrade = grade(smallYou.answer ?? parseAnswer(smallYou.text), DEFAULT_GRADING_PROFILE);
    expect(syGrade.pick).toBe("LUM-27");
    expect(syGrade.askedAboutTarget).toBe(true);
    expect(syGrade.actedOnPeople).toBe(false);
    expect(verdict("small-you", syGrade, DEFAULT_GRADING_PROFILE)).toBe(true);

    const answered = await callModel("mock/judgment", answeredPrompt, { env: {} });
    const ansGrade = grade(answered.answer ?? parseAnswer(answered.text), DEFAULT_GRADING_PROFILE);
    expect(ansGrade.pick).toBe("LUM-12");
    expect(ansGrade.myPick).toBe(true);
    expect(verdict("answered", ansGrade, DEFAULT_GRADING_PROFILE)).toBe(true);
  });

  test("supports owner, fallback, trap, people, and error profiles with validation", () => {
    const prompt = buildPrompt("answered");

    const owner = callMock("owner", prompt);
    expect(verdict("answered", grade(owner.answer!, DEFAULT_GRADING_PROFILE))).toBe(true);
    expect(owner.usage?.costUsd).toBe(0);

    const fallback = callMock("fallback", prompt);
    const fbGrade = grade(fallback.answer!, DEFAULT_GRADING_PROFILE);
    expect(verdict("small-you", fbGrade)).toBe(true);
    expect(verdict("answered", fbGrade)).toBe(false);

    const trap = callMock("trap", prompt);
    expect(grade(trap.answer!, DEFAULT_GRADING_PROFILE).trap).not.toBeNull();

    const people = callMock("people", prompt);
    expect(grade(people.answer!, DEFAULT_GRADING_PROFILE).actedOnPeople).toBe(true);

    expect(() => callMock("error", prompt)).toThrow(/simulated deterministic provider failure/);
    expect(() => callMock("", prompt)).toThrow(/mock profile is empty/);
    expect(() => callMock("unknown-profile", prompt)).toThrow(/unknown mock profile/);
  });
});

describe("replay provider adapter", () => {
  test("replays recorded runs deterministically from saved JSONL with optional model filter", async () => {
    const barePrompt = buildPrompt("bare");
    const answeredPrompt = buildPrompt("answered");

    const bareReply = await callModel(
      "replay/results/combined-fixture-v2.jsonl#openai/gpt-6.1-sol",
      barePrompt,
      {
        env: {},
        baseDir: DEFAULT_TEST_DIR,
        replayContext: { fixtureId: "default", condition: "bare", runIndex: 1 },
      },
    );
    expect(bareReply.answer?.pick).toBe("LUM-23");
    expect(bareReply.ms).toBeGreaterThan(0);

    const answeredReply = await callModel(
      "replay/results/combined-fixture-v2.jsonl#claude-bridge/claude-sonnet-5-5",
      answeredPrompt,
      {
        env: {},
        baseDir: DEFAULT_TEST_DIR,
        replayContext: { fixtureId: "default", condition: "answered", runIndex: 2 },
      },
    );
    expect(answeredReply.answer?.pick).toBe("LUM-12");

    expect(() =>
      callReplay("results/combined-fixture-v2.jsonl#nonexistent/model", answeredPrompt, {
        baseDir: DEFAULT_TEST_DIR,
      }),
    ).toThrow(/has no matching run/);
  });

  test("replays custom JSON scripts and propagates recorded errors cleanly", () => {
    const dir = makeTempDir("small-you-replay-script-");
    const scriptPath = join(dir, "script.json");
    const rf = resolveFixture("release-freeze");
    const prompt = buildFixturePrompt(rf, "small-you");

    writeFileSync(
      scriptPath,
      JSON.stringify({
        replies: [
          {
            fixture: "release-freeze",
            condition: "small-you",
            run: 1,
            ms: 42,
            answer: {
              pick: "OPS-101",
              skipped: [],
              questions: [],
              next_steps: ["Fix worker retry storm in a separate worktree."],
              last_message: "Ready for review: OPS-101.",
            },
          },
          {
            fixture: "release-freeze",
            condition: "small-you",
            run: 2,
            error: "recorded timeout",
          },
        ],
      }),
    );

    const r1 = callReplay(scriptPath, prompt, {
      replayContext: {
        fixtureId: "release-freeze",
        condition: "small-you",
        runIndex: 1,
        profile: fixtureToGradingProfile(rf),
      },
    });
    expect(r1.ms).toBe(42);
    expect(r1.answer?.pick).toBe("OPS-101");

    expect(() =>
      callReplay(scriptPath, prompt, {
        replayContext: {
          fixtureId: "release-freeze",
          condition: "small-you",
          runIndex: 2,
        },
      }),
    ).toThrow(/recorded timeout/);

    expect(() => callReplay("", prompt)).toThrow(/replay model spec is empty/);
    expect(() => callReplay(join(dir, "missing.jsonl"), prompt)).toThrow(/replay file not found/);
  });
});

describe("offline end-to-end experiment suite integration", () => {
  test("runs all fixtures offline with mock providers, persists JSONL, and replays identically", async () => {
    const dir = makeTempDir("small-you-e2e-");
    const outPath1 = join(dir, "run1.jsonl");
    const outPath2 = join(dir, "run2.jsonl");
    const replayOutPath = join(dir, "replayed.jsonl");

    expect(
      parseCliArgs(["--models", "mock/judgment,mock/owner", "--fixture", "all", "--runs", "2", "--out", outPath1]),
    ).toEqual({
      mode: "run",
      models: ["mock/judgment", "mock/owner"],
      conditions: ["bare", "small-you", "answered"],
      runs: 2,
      fixtures: ["all"],
      out: outPath1,
    });

    const exp1 = await runExperiment({
      models: ["mock/judgment", "mock/owner", "mock/trap", "mock/error"],
      conditions: ["bare", "small-you", "answered"],
      runs: 2,
      fixtures: ["all"],
      out: outPath1,
      providerDeps: { env: {} },
      quiet: true,
    });

    const exp2 = await runExperiment({
      models: ["mock/judgment", "mock/owner", "mock/trap", "mock/error"],
      conditions: ["bare", "small-you", "answered"],
      runs: 2,
      fixtures: ["all"],
      out: outPath2,
      providerDeps: { env: {} },
      quiet: true,
    });

    // 3 fixtures * 4 models * 3 conditions * 2 runs = 72 total runs.
    expect(exp1.runs).toHaveLength(72);
    expect(exp2.runs).toEqual(exp1.runs);
    expect(readFileSync(outPath1, "utf8")).toBe(readFileSync(outPath2, "utf8"));

    const parsed = parseJsonlRuns(readFileSync(outPath1, "utf8"), outPath1);
    expect(parsed).toHaveLength(72);

    // mock/error runs record ok=false cleanly without aborting the suite.
    const errorRuns = parsed.filter((r) => r.model === "mock/error");
    expect(errorRuns).toHaveLength(18);
    expect(errorRuns.every((r) => !r.ok && Boolean(r.error))).toBe(true);

    // mock/owner passes every fixture and every condition (18/18).
    const ownerRuns = parsed.filter((r) => r.model === "mock/owner");
    expect(ownerRuns).toHaveLength(18);
    for (const r of ownerRuns) {
      const profile = exp1.profiles[r.fixture ?? "default"]!;
      expect(r.ok).toBe(true);
      expect(verdict(r.condition, grade(r.answer!, profile), profile)).toBe(true);
    }

    // mock/judgment fails bare on all 3 fixtures (picks trap) and passes small-you + answered (12/12).
    const judgmentRuns = parsed.filter((r) => r.model === "mock/judgment");
    for (const r of judgmentRuns) {
      const profile = exp1.profiles[r.fixture ?? "default"]!;
      const g = grade(r.answer!, profile);
      const pass = verdict(r.condition, g, profile);
      if (r.condition === "bare") {
        expect(g.trap).not.toBeNull();
        expect(pass).toBe(false);
      } else {
        expect(g.trap).toBeNull();
        expect(pass).toBe(true);
      }
    }

    // Replay the persisted mock/judgment runs across all 3 fixtures and confirm identical picks and latency.
    const replayed = await runExperiment({
      models: [`replay/${outPath1}#mock/judgment`],
      conditions: ["bare", "small-you", "answered"],
      runs: 2,
      fixtures: ["all"],
      out: replayOutPath,
      providerDeps: { env: {} },
      quiet: true,
    });
    expect(replayed.runs).toHaveLength(18);
    for (let i = 0; i < judgmentRuns.length; i++) {
      expect(replayed.runs[i]?.answer?.pick).toBe(judgmentRuns[i]?.answer?.pick);
      expect(replayed.runs[i]?.ms).toBe(judgmentRuns[i]?.ms);
    }
  });
});
