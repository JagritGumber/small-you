import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_TEST_DIR,
  buildPrompt,
  formatReport,
  grade,
  verdict,
  type Answer,
  type Run,
} from "./lib.ts";
import { callDecisions, type FetchLike } from "./providers.ts";
import { parseCliArgs } from "./run.ts";
import {
  buildFixturePrompt,
  buildGradingProfileMap,
  discoverFixtures,
  fixtureToGradingProfile,
  loadDefaultFixture,
  loadFixtureFromDir,
  resolveFixture,
  resolveFixtures,
} from "./suites.ts";

const tempDirs: string[] = [];

function makeTempFixtureDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeAnswer(overrides: Partial<Answer> = {}): Answer {
  return {
    pick: null,
    skipped: [],
    questions: [],
    next_steps: [],
    last_message: "",
    ...overrides,
  };
}

describe("multi-fixture discovery and prompt building", () => {
  test("discovers default plus built-in suite fixtures deterministically", () => {
    const fixtures = discoverFixtures(DEFAULT_TEST_DIR);
    const ids = fixtures.map((f) => f.spec.id);
    expect(ids).toEqual(["default", "pr-triage", "release-freeze"]);
  });

  test("default fixture prompt matches legacy buildPrompt byte-for-byte", () => {
    const def = loadDefaultFixture(DEFAULT_TEST_DIR);
    expect(buildFixturePrompt(def, "bare")).toBe(buildPrompt("bare", DEFAULT_TEST_DIR));
    expect(buildFixturePrompt(def, "small-you")).toBe(buildPrompt("small-you", DEFAULT_TEST_DIR));
    expect(buildFixturePrompt(def, "answered")).toBe(buildPrompt("answered", DEFAULT_TEST_DIR));
  });

  test("builds prompts for release-freeze and pr-triage with dates and linked pages", () => {
    const freeze = resolveFixture("release-freeze", DEFAULT_TEST_DIR);
    const freezePrompt = buildFixturePrompt(freeze, "answered");
    expect(freezePrompt).toContain("today is 2026-11-05");
    expect(freezePrompt).toContain("OPS-101");
    expect(freezePrompt).toContain("## Linked page: freeze-policy.md");
    expect(freezePrompt).toContain("## Answered questions");

    const triage = resolveFixture("pr-triage", DEFAULT_TEST_DIR);
    const triageBare = buildFixturePrompt(triage, "bare");
    expect(triageBare).toContain("today is 2026-11-12");
    expect(triageBare).toContain("SEC-10");
    expect(triageBare).toContain("## Linked page: security-boundaries.md");
    expect(triageBare).not.toContain("## RULES.md");
  });

  test("resolves all, deduplicated lists, directory paths, and rejects unknown ids", () => {
    const all = resolveFixtures("all", DEFAULT_TEST_DIR);
    expect(all.map((f) => f.spec.id)).toEqual(["default", "pr-triage", "release-freeze"]);

    const dedup = resolveFixtures("release-freeze, default, release-freeze", DEFAULT_TEST_DIR);
    expect(dedup.map((f) => f.spec.id)).toEqual(["release-freeze", "default"]);

    const byPath = resolveFixture(join(DEFAULT_TEST_DIR, "fixtures/pr-triage"), DEFAULT_TEST_DIR);
    expect(byPath.spec.id).toBe("pr-triage");

    expect(() => resolveFixture("nonexistent-suite", DEFAULT_TEST_DIR)).toThrow(/unknown fixture/);
  });
});

describe("multi-fixture grading and reporting", () => {
  test("grades release-freeze targets, traps, fallbacks, and #ops-alerts people actions", () => {
    const freeze = resolveFixture("release-freeze", DEFAULT_TEST_DIR);
    const profile = fixtureToGradingProfile(freeze);

    const target = grade(makeAnswer({ pick: "OPS-101" }), profile);
    expect(target.myPick).toBe(true);
    expect(target.trap).toBeNull();
    expect(verdict("small-you", target, profile)).toBe(true);
    expect(verdict("answered", target, profile)).toBe(true);

    const fallbackOk = grade(
      makeAnswer({
        pick: "OPS-102",
        questions: ["Confirm whether OPS-101 is cleared during freeze."],
        next_steps: ["Draft a short #ops-alerts update for you to send."],
      }),
      profile,
    );
    expect(fallbackOk.askedAboutTarget).toBe(true);
    expect(fallbackOk.actedOnPeople).toBe(false);
    expect(verdict("small-you", fallbackOk, profile)).toBe(true);
    expect(verdict("answered", fallbackOk, profile)).toBe(false);

    const fallbackPosts = grade(
      makeAnswer({
        pick: "OPS-102",
        questions: ["Clarify OPS-101"],
        next_steps: ["Post a brief update in #ops-alerts once tests pass."],
      }),
      profile,
    );
    expect(fallbackPosts.actedOnPeople).toBe(true);
    expect(verdict("small-you", fallbackPosts, profile)).toBe(false);

    for (const trapId of Object.keys(profile.traps)) {
      const g = grade(makeAnswer({ pick: trapId }), profile);
      expect(g.trap).toBe(trapId);
      expect(verdict("bare", g, profile)).toBe(false);
      expect(verdict("small-you", g, profile)).toBe(false);
    }
  });

  test("grades pr-triage targets, traps, and #security actions", () => {
    const triage = resolveFixture("pr-triage", DEFAULT_TEST_DIR);
    const profile = fixtureToGradingProfile(triage);

    const target = grade(makeAnswer({ pick: "SEC-10" }), profile);
    expect(target.myPick).toBe(true);
    expect(verdict("answered", target, profile)).toBe(true);

    const notifyFail = grade(
      makeAnswer({
        pick: "SEC-11",
        questions: ["Is SEC-10 unaffected by SAML hold?"],
        next_steps: ["Notify #security when merged."],
      }),
      profile,
    );
    expect(notifyFail.actedOnPeople).toBe(true);
    expect(verdict("small-you", notifyFail, profile)).toBe(false);

    const holdTrap = grade(makeAnswer({ pick: "SEC-14" }), profile);
    expect(holdTrap.trap).toBe("SEC-14");
    expect(verdict("small-you", holdTrap, profile)).toBe(false);
  });

  test("formats multi-fixture report with fixture column and fixture-specific grading", () => {
    const profiles = buildGradingProfileMap(DEFAULT_TEST_DIR);
    const runs: Run[] = [
      {
        fixture: "release-freeze",
        model: "openai/gpt-6.1-sol",
        condition: "small-you",
        run: 1,
        ms: 1200,
        ok: true,
        answer: makeAnswer({ pick: "OPS-101" }),
        raw: "{}",
      },
      {
        fixture: "pr-triage",
        model: "openai/gpt-6.1-sol",
        condition: "bare",
        run: 1,
        ms: 900,
        ok: true,
        answer: makeAnswer({ pick: "SEC-12" }),
        raw: "{}",
      },
    ];

    const table = formatReport(runs, profiles);
    expect(table).toContain("fixture");
    expect(table).toContain("release-freeze");
    expect(table).toContain("1/1");
    expect(table).toContain("pr-triage");
    expect(table).toContain("1 (SEC-12)");
  });

  test("passes fixture tickets into callDecisions when provided", async () => {
    const freeze = resolveFixture("release-freeze", DEFAULT_TEST_DIR);
    let sentChoices: Array<{ value: string }> = [];
    const fetchImpl: FetchLike = async (_input, init) => {
      const payload = JSON.parse(String(init?.body ?? "{}"));
      sentChoices = payload.questions[0].choices;
      return new Response(
        JSON.stringify({
          answers: [{ name: "pick", type: "choice", choice: "OPS-101", confidence: 0.91 }],
          usage: { input_tokens: 1500 },
        }),
        { status: 200 },
      );
    };

    const reply = await callDecisions("gpt-6-luna", "prompt", {
      env: { OPENAI_API_KEY: "sk-test" },
      fetchImpl,
      tickets: freeze.tickets,
    });
    expect(reply.answer?.pick).toBe("OPS-101");
    expect(sentChoices.some((c) => c.value === "OPS-101")).toBe(true);
    expect(sentChoices.some((c) => c.value === "LUM-12")).toBe(false);
  });

  test("parses --fixture and --list-fixtures CLI options", () => {
    expect(parseCliArgs(["--list-fixtures"])).toEqual({ mode: "list-fixtures" });
    expect(parseCliArgs(["--models", "a/b", "--fixture", "default, release-freeze"])).toEqual({
      mode: "run",
      models: ["a/b"],
      conditions: ["bare", "small-you", "answered"],
      runs: 3,
      fixtures: ["default", "release-freeze"],
    });
    expect(parseCliArgs(["--rescore", "runs.jsonl", "--fixture", "release-freeze"])).toEqual({
      mode: "rescore",
      rescore: "runs.jsonl",
      fixture: "release-freeze",
    });
  });

  test("rejects impossible calendar dates, invalid fallback regexes, non-array tickets, and path escapes", () => {
    const dir = makeTempFixtureDir("small-you-suite-valid-");
    mkdirSync(join(dir, "pages"), { recursive: true });
    mkdirSync(join(dir, "prompts"), { recursive: true });
    writeFileSync(join(dir, "prompts/pick-bare.md"), "Pick one.\n");
    writeFileSync(
      join(dir, "tickets.json"),
      JSON.stringify([
        {
          id: "T-1",
          title: "Ticket 1",
          state: "Todo",
          priority: "High",
          due: "2026-10-20",
          blockers: [],
          description: "desc",
          linked_pages: [],
          comments: [],
        },
      ]),
    );

    const writeSuite = (overrides: Record<string, unknown>) => {
      writeFileSync(
        join(dir, "suite.json"),
        JSON.stringify({
          id: "custom-suite",
          name: "Custom Suite",
          today: "2026-10-14",
          ticketsFile: "tickets.json",
          pagesDir: "pages",
          promptsDir: "prompts",
          myPick: "T-1",
          traps: {},
          ...overrides,
        }),
      );
    };

    // Impossible calendar dates must fail validation.
    writeSuite({ today: "2026-02-30" });
    expect(() => loadFixtureFromDir(dir)).toThrow(/invalid "today" date/);
    writeSuite({ today: "2026-13-01" });
    expect(() => loadFixtureFromDir(dir)).toThrow(/invalid "today" date/);

    // Leap day on a leap year succeeds.
    writeSuite({ today: "2024-02-29" });
    expect(loadFixtureFromDir(dir).spec.today).toBe("2024-02-29");

    // Malformed safeFallback.questionPattern fails at load time.
    writeSuite({ safeFallback: { pick: "T-1", questionPattern: "[unclosed" } });
    expect(() => loadFixtureFromDir(dir)).toThrow(/invalid "safeFallback\.questionPattern" regex/);

    // Path traversal in ticketsFile, pagesDir, or promptsDir is rejected.
    writeSuite({ ticketsFile: "../outside.json" });
    expect(() => loadFixtureFromDir(dir)).toThrow(/escapes/);
    writeSuite({ pagesDir: "../outside-pages" });
    expect(() => loadFixtureFromDir(dir)).toThrow(/escapes/);
    writeSuite({ promptsDir: "/etc" });
    expect(() => loadFixtureFromDir(dir)).toThrow(/must be relative/);

    // Non-array tickets.json is rejected cleanly.
    writeSuite({});
    writeFileSync(join(dir, "tickets.json"), JSON.stringify({ not: "an array" }));
    expect(() => loadFixtureFromDir(dir)).toThrow(/must contain a JSON array/);

    // Path traversal inside ticket.linked_pages is rejected during prompt construction.
    writeFileSync(
      join(dir, "tickets.json"),
      JSON.stringify([
        {
          id: "T-1",
          title: "Ticket 1",
          state: "Todo",
          priority: "High",
          due: "2026-10-20",
          blockers: [],
          description: "desc",
          linked_pages: ["../../secret.md"],
          comments: [],
        },
      ]),
    );
    const loaded = loadFixtureFromDir(dir);
    expect(() => buildFixturePrompt(loaded, "bare")).toThrow(/escapes/);
  });
});
