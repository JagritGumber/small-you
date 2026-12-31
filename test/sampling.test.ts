import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_TEST_DIR, buildPrompt, parseJsonlRuns, type Run } from "./lib.ts";
import { callModel } from "./providers.ts";
import { callReplay, filterReplayRuns, selectJsonlReplayRun, selectScriptReplayEntry } from "./replay.ts";
import { parseCliArgs, resolveSelectedFixtures, runExperiment } from "./run.ts";
import {
  compileFilterMatcher,
  deterministicShuffle,
  normalizeSeed,
  normalizeTags,
  parseLimit,
  selectFixtures,
} from "./sampling.ts";
import { discoverFixtures } from "./suites.ts";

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

describe("seeded PRNG, tag parsing, and filter matchers", () => {
  test("normalizes integer and string seeds deterministically and rejects invalid values", () => {
    expect(normalizeSeed(42)).toBe(42);
    expect(normalizeSeed("42")).toBe(42);
    expect(normalizeSeed("-7")).toBe(-7);
    expect(normalizeSeed("wave4-smoke")).toBe(normalizeSeed("wave4-smoke"));
    expect(normalizeSeed("wave4-smoke")).not.toBe(normalizeSeed("wave4-other"));

    expect(() => normalizeSeed("")).toThrow(/--seed cannot be empty/);
    expect(() => normalizeSeed(3.14)).toThrow(/--seed must be a safe integer/);
  });

  test("shuffles deterministically without mutating input array", () => {
    const items = ["a", "b", "c", "d", "e", "f"];
    const first = deterministicShuffle(items, 12345);
    const second = deterministicShuffle(items, 12345);
    const other = deterministicShuffle(items, 99999);

    expect(items).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(first).toEqual(second);
    expect([...first].toSorted()).toEqual(items);
    expect(first).not.toEqual(other);
  });

  test("parses tags, limits, and substring/glob/regex filters", () => {
    expect(normalizeTags(["Security, OPS", "ops", "  "])).toEqual(["security", "ops"]);
    expect(parseLimit("2")).toBe(2);
    expect(() => parseLimit("0")).toThrow(/positive integer/);
    expect(() => parseLimit("-3")).toThrow(/positive integer/);

    const sub = compileFilterMatcher("freeze");
    expect(sub("release-freeze")).toBe(true);
    expect(sub("pr-triage")).toBe(false);

    const glob = compileFilterMatcher("SEC-*");
    expect(glob("SEC-10")).toBe(true);
    expect(glob("OPS-101")).toBe(false);

    const regex = compileFilterMatcher("/^(pr|release)-/i");
    expect(regex("PR-triage")).toBe(true);
    expect(regex("default")).toBe(false);

    // Stateful g/y flags must not drift lastIndex across repeated calls.
    const globalRegex = compileFilterMatcher("/lum-\\d+/gi");
    expect(globalRegex("LUM-12")).toBe(true);
    expect(globalRegex("LUM-12")).toBe(true);
    expect(globalRegex("LUM-27")).toBe(true);

    const stickyRegex = compileFilterMatcher("/sec/yi");
    expect(stickyRegex("SEC-10")).toBe(true);
    expect(stickyRegex("SEC-10")).toBe(true);

    // Glob wildcards should match across multiline descriptions.
    const multilineGlob = compileFilterMatcher("line1*line2");
    expect(multilineGlob("line1\nmiddle\nline2")).toBe(true);

    expect(() => compileFilterMatcher("")).toThrow(/cannot be empty/);
    expect(() => compileFilterMatcher("/[unclosed/")).toThrow(/invalid --filter regex/);
    expect(() => compileFilterMatcher("/abc/z")).toThrow(/invalid --filter regex/);
  });
});

describe("fixture filtering and deterministic seeded sampling", () => {
  test("filters built-in fixtures by tag, pattern, limit, and deterministic seed", () => {
    const all = discoverFixtures(DEFAULT_TEST_DIR);
    expect(all.map((f) => f.spec.id)).toEqual(["default", "pr-triage", "release-freeze"]);

    expect(selectFixtures(all, { tags: ["security"] }).map((f) => f.spec.id)).toEqual(["pr-triage"]);
    expect(selectFixtures(all, { tags: ["ops", "core"] }).map((f) => f.spec.id)).toEqual([
      "default",
      "release-freeze",
    ]);
    expect(selectFixtures(all, { filter: "OPS-101" }).map((f) => f.spec.id)).toEqual(["release-freeze"]);
    expect(selectFixtures(all, { filter: "SEC-*" }).map((f) => f.spec.id)).toEqual(["pr-triage"]);

    const sampleA1 = selectFixtures(all, { seed: 2026, limit: 2 }).map((f) => f.spec.id);
    const sampleA2 = selectFixtures(all, { seed: 2026, limit: 2 }).map((f) => f.spec.id);
    expect(sampleA1).toEqual(sampleA2);
    expect(sampleA1).toHaveLength(2);

    const seenFirst = new Set<string>();
    for (let s = 1; s <= 20; s++) {
      const picked = selectFixtures(all, { seed: s, limit: 1 })[0]!.spec.id;
      seenFirst.add(picked);
    }
    expect(seenFirst.size).toBe(3);
  });

  test("parses --tag, --filter, --limit, --seed in run CLI and runs seeded offline experiments", async () => {
    const parsed = parseCliArgs([
      "--models",
      "mock/judgment",
      "--tag",
      "ops,security",
      "--filter",
      "/freeze|triage/i",
      "--limit",
      "1",
      "--seed",
      "wave4",
      "--runs",
      "1",
    ]);
    expect(parsed.mode).toBe("run");
    if (parsed.mode === "run") {
      expect(parsed.tags).toEqual(["ops", "security"]);
      expect(parsed.filter).toBe("/freeze|triage/i");
      expect(parsed.limit).toBe(1);
      expect(parsed.seed).toBe(normalizeSeed("wave4"));
    }

    const listParsed = parseCliArgs(["--list-fixtures", "--tag", "ops", "--limit", "1", "--seed", "7"]);
    expect(listParsed).toEqual({
      mode: "list-fixtures",
      tags: ["ops"],
      limit: 1,
      seed: 7,
    });

    expect(() => parseCliArgs(["--models", "mock/owner", "--limit", "0"])).toThrow(/--limit/);
    expect(() => parseCliArgs(["--models", "mock/owner", "--seed", ""])).toThrow(/--seed/);
    expect(() =>
      resolveSelectedFixtures({ tags: ["does-not-exist"], testDir: DEFAULT_TEST_DIR }),
    ).toThrow(/no fixtures matched/);

    const dir = makeTempDir("small-you-sample-run-");
    const out1 = join(dir, "run1.jsonl");
    const out2 = join(dir, "run2.jsonl");

    const r1 = await runExperiment({
      models: ["mock/judgment"],
      conditions: ["small-you"],
      runs: 1,
      tags: ["ops", "security", "core"],
      limit: 2,
      seed: 77,
      out: out1,
      quiet: true,
    });
    const r2 = await runExperiment({
      models: ["mock/judgment"],
      conditions: ["small-you"],
      runs: 1,
      tags: ["ops", "security", "core"],
      limit: 2,
      seed: 77,
      out: out2,
      quiet: true,
    });

    expect(r1.selectedFixtureIds).toEqual(r2.selectedFixtureIds);
    expect(r1.selectedFixtureIds).toHaveLength(2);
    expect(r1.runs).toEqual(r2.runs);
    expect(r1.runs.every((r) => r.seed === 77)).toBe(true);

    const diskRuns = parseJsonlRuns(readFileSync(out1, "utf8"), out1);
    expect(diskRuns).toHaveLength(2);
    expect(diskRuns.every((r) => r.seed === 77)).toBe(true);
  });
});

describe("replay provider seeded sampling and filtering", () => {
  test("supports deterministic seeded selection and filter/limit over JSONL logs", async () => {
    const dir = makeTempDir("small-you-replay-sample-");
    const logPath = join(dir, "pool.jsonl");
    const runs: Run[] = [1, 2, 3, 4].map((idx) => ({
      schemaVersion: 2,
      fixture: "default",
      model: "mock/pool",
      condition: "small-you",
      run: idx,
      ms: 100 + idx,
      ok: true,
      answer: {
        pick: idx % 2 === 0 ? "LUM-12" : "LUM-27",
        skipped: [],
        questions: ["Check LUM-12?"],
        next_steps: [],
        last_message: `run-${idx}`,
      },
      raw: JSON.stringify({ pick: idx % 2 === 0 ? "LUM-12" : "LUM-27", last_message: `run-${idx}` }),
    }));
    writeFileSync(logPath, runs.map((r) => JSON.stringify(r)).join("\n") + "\n");

    const filtered = filterReplayRuns(runs, { filter: "LUM-12", limit: 1, seed: 9 });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.answer?.pick).toBe("LUM-12");

    const s1 = [1, 2, 3, 4].map(
      (runIndex) =>
        selectJsonlReplayRun(runs, {
          fixtureId: "default",
          condition: "small-you",
          runIndex,
          seed: 555,
        })?.run,
    );
    const s2 = [1, 2, 3, 4].map(
      (runIndex) =>
        selectJsonlReplayRun(runs, {
          fixtureId: "default",
          condition: "small-you",
          runIndex,
          seed: 555,
        })?.run,
    );
    expect(s1).toEqual(s2);
    expect([...s1].toSorted()).toEqual([1, 2, 3, 4]);

    const prompt = buildPrompt("small-you");
    const viaSpecA = await callModel(`replay/${logPath}#mock/pool?seed=555&filter=LUM-12&limit=1`, prompt, {
      replayContext: { fixtureId: "default", condition: "small-you", runIndex: 1 },
    });
    const viaSpecB = await callModel(`replay/${logPath}#mock/pool?seed=555&filter=LUM-12&limit=1`, prompt, {
      replayContext: { fixtureId: "default", condition: "small-you", runIndex: 1 },
    });
    expect(viaSpecA).toEqual(viaSpecB);
    expect(viaSpecA.answer?.pick).toBe("LUM-12");
  });

  test("supports tag, filter, limit, and seeded tie-breaking on JSON replay scripts", () => {
    const dir = makeTempDir("small-you-replay-script-sample-");
    const scriptPath = join(dir, "script.json");
    const entries = [
      {
        fixture: "default",
        condition: "small-you" as const,
        tags: ["ops"],
        answer: { pick: "LUM-12", skipped: [], questions: [], next_steps: [], last_message: "ops-1" },
        ms: 10,
      },
      {
        fixture: "default",
        condition: "small-you" as const,
        tags: ["ops"],
        answer: { pick: "LUM-27", skipped: [], questions: ["Check LUM-12?"], next_steps: [], last_message: "ops-2" },
        ms: 20,
      },
      {
        fixture: "default",
        condition: "small-you" as const,
        tags: ["security"],
        answer: { pick: "LUM-23", skipped: [], questions: [], next_steps: [], last_message: "sec-1" },
        ms: 30,
      },
    ];
    writeFileSync(scriptPath, JSON.stringify({ replies: entries }));

    const match1 = selectScriptReplayEntry(entries, {
      fixtureId: "default",
      condition: "small-you",
      runIndex: 1,
      tags: ["ops"],
      seed: 123,
    });
    const match2 = selectScriptReplayEntry(entries, {
      fixtureId: "default",
      condition: "small-you",
      runIndex: 1,
      tags: ["ops"],
      seed: 123,
    });
    expect(match1).toEqual(match2);
    expect(match1?.tags).toEqual(["ops"]);

    const reply = callReplay(`${scriptPath}?tag=security&limit=1`, buildPrompt("small-you"), {
      replayContext: { fixtureId: "default", condition: "small-you", runIndex: 1 },
    });
    expect(reply.answer?.pick).toBe("LUM-23");
  });
});
