import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_TEST_DIR, MY_PICK, parseJsonlRuns, type Run } from "./lib.ts";
import {
  CURRENT_RUN_SCHEMA_VERSION,
  normalizeRunRecord,
  parseAndMigrateJsonl,
  serializeRunsJsonl,
  validateSavedRunsJsonl,
} from "./schema.ts";

describe("saved-run schema validation and migration", () => {
  test("round-trips current v2 runs with zero migration warnings", () => {
    const runs: Run[] = [
      {
        schemaVersion: CURRENT_RUN_SCHEMA_VERSION,
        fixture: "default",
        model: "mock/owner",
        condition: "small-you",
        run: 1,
        ms: 142,
        ok: true,
        usage: { input: 512, output: 128, costUsd: 0 },
        confidence: 0.94,
        recordedAt: "2026-10-16T08:30:00.000Z",
        variant: "baseline-v1",
        seed: 42,
        answer: {
          pick: MY_PICK,
          skipped: [{ id: "LUM-23", reason: "cut from v1" }],
          questions: [],
          next_steps: ["Start LUM-12 in a separate worktree."],
          last_message: "Picked LUM-12.",
        },
        raw: JSON.stringify({ pick: MY_PICK }),
      },
    ];

    const serialized = serializeRunsJsonl(runs);
    const parsed = parseAndMigrateJsonl(serialized, { sourceLabel: "v2.jsonl" });

    expect(parsed.errors).toEqual([]);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.migratedCount).toBe(0);
    expect(parsed.detectedVersions).toEqual([CURRENT_RUN_SCHEMA_VERSION]);
    expect(parsed.runs).toEqual(runs);
  });

  test("migrates legacy v0/v1 aliases, partial answers, and recovers answer from raw", () => {
    const legacyLines = [
      JSON.stringify({
        fixtureId: "release-freeze",
        model: "  mock/judgment  ",
        condition: "small_you",
        runIndex: 2,
        latencyMs: 225,
        ok: true,
        costUsd: 0.0025,
        timestamp: "2026-11-05T10:00:00Z",
        answer: { pick: " none " },
        raw: '{"pick": null}',
      }),
      JSON.stringify({
        schema_version: "1",
        model: "mock/owner",
        condition: "ANSWERED",
        durationMs: 110,
        ok: true,
        usage: { input_tokens: 400, output_tokens: 90, cost_usd: 0.001 },
        raw: JSON.stringify({
          pick: MY_PICK,
          skipped: [],
          questions: [],
          next_steps: ["Draft update for owner."],
          last_message: "Ready.",
        }),
      }),
    ].join("\n");

    const parsed = parseAndMigrateJsonl(legacyLines, { sourceLabel: "legacy.jsonl" });
    expect(parsed.errors).toEqual([]);
    expect(parsed.migratedCount).toBe(2);
    expect(parsed.detectedVersions).toEqual([0, 1]);
    expect(parsed.warnings.length).toBeGreaterThanOrEqual(4);

    const first = parsed.runs[0]!;
    expect(first.schemaVersion).toBe(CURRENT_RUN_SCHEMA_VERSION);
    expect(first.fixture).toBe("release-freeze");
    expect(first.model).toBe("mock/judgment");
    expect(first.condition).toBe("small-you");
    expect(first.run).toBe(2);
    expect(first.ms).toBe(225);
    expect(first.usage).toEqual({ input: 0, output: 0, costUsd: 0.0025 });
    expect(first.recordedAt).toBe("2026-11-05T10:00:00.000Z");
    expect(first.answer).toEqual({
      pick: null,
      skipped: [],
      questions: [],
      next_steps: [],
      last_message: "",
    });

    const second = parsed.runs[1]!;
    expect(second.schemaVersion).toBe(CURRENT_RUN_SCHEMA_VERSION);
    expect(second.condition).toBe("answered");
    expect(second.run).toBe(1);
    expect(second.ms).toBe(110);
    expect(second.usage).toEqual({ input: 400, output: 90, costUsd: 0.001 });
    expect(second.answer?.pick).toBe(MY_PICK);
    expect(parsed.warnings.some((w) => w.code === "RECOVERED_ANSWER")).toBe(true);
  });

  test("normalizes adversarial Unicode hyphens and invisible chars in saved answer.pick and skipped IDs", () => {
    const res = normalizeRunRecord(
      {
        schemaVersion: 2,
        model: "mock/owner",
        condition: "small-you",
        run: 1,
        ms: 40,
        ok: true,
        answer: {
          pick: "LUM\u200B\u201312",
          skipped: [{ id: "LUM\u201023\uFEFF", reason: "cut" }],
          questions: [],
          next_steps: [],
          last_message: "ok",
        },
        raw: "{}",
      },
      { line: 1, sourceLabel: "adversarial.jsonl" },
    );
    expect(res.migrated).toBe(true);
    expect(res.run.answer?.pick).toBe("LUM-12");
    expect(res.run.answer?.skipped).toEqual([{ id: "LUM-23", reason: "cut" }]);
    expect(res.warnings.some((w) => w.code === "NORMALIZED_ANSWER")).toBe(true);
  });

  test("rejects unsupported schema versions and corrupt field types cleanly", () => {
    const cases: Array<{ label: string; record: unknown; pattern: RegExp }> = [
      { label: "non-object", record: [1, 2, 3], pattern: /expected JSON object/ },
      {
        label: "future schema",
        record: { schemaVersion: 99, model: "m", condition: "bare", run: 1, ms: 10, ok: true, raw: "" },
        pattern: /unsupported schemaVersion 99/,
      },
      {
        label: "bad schema type",
        record: { schemaVersion: "v99", model: "m", condition: "bare", run: 1, ms: 10, ok: true, raw: "" },
        pattern: /invalid schemaVersion/,
      },
      {
        label: "empty model",
        record: { schemaVersion: 2, model: "  ", condition: "bare", run: 1, ms: 10, ok: true, raw: "" },
        pattern: /missing string "model"/,
      },
      {
        label: "bad condition",
        record: { schemaVersion: 2, model: "m", condition: "unknown", run: 1, ms: 10, ok: true, raw: "" },
        pattern: /invalid condition/,
      },
      {
        label: "non-boolean ok",
        record: { schemaVersion: 2, model: "m", condition: "bare", run: 1, ms: 10, ok: "yes", raw: "" },
        pattern: /missing boolean "ok"/,
      },
      {
        label: "zero run index",
        record: { schemaVersion: 2, model: "m", condition: "bare", run: 0, ms: 10, ok: true, raw: "" },
        pattern: /invalid "run"/,
      },
      {
        label: "negative latency",
        record: { schemaVersion: 2, model: "m", condition: "bare", run: 1, ms: -5, ok: true, raw: "" },
        pattern: /invalid "ms"/,
      },
      {
        label: "confidence out of bounds",
        record: { schemaVersion: 2, model: "m", condition: "bare", run: 1, ms: 10, ok: true, confidence: 1.5, raw: "" },
        pattern: /invalid "confidence"/,
      },
      {
        label: "negative usage tokens",
        record: {
          schemaVersion: 2,
          model: "m",
          condition: "bare",
          run: 1,
          ms: 10,
          ok: true,
          usage: { input: -1, output: 10, costUsd: 0 },
          raw: "",
        },
        pattern: /invalid usage\.input/,
      },
      {
        label: "non-object answer",
        record: { schemaVersion: 2, model: "m", condition: "bare", run: 1, ms: 10, ok: true, answer: "bad", raw: "" },
        pattern: /invalid "answer"/,
      },
      {
        label: "numeric answer pick",
        record: {
          schemaVersion: 2,
          model: "m",
          condition: "bare",
          run: 1,
          ms: 10,
          ok: true,
          answer: { pick: 42 },
          raw: "",
        },
        pattern: /invalid answer\.pick/,
      },
      {
        label: "bad timestamp",
        record: {
          schemaVersion: 2,
          model: "m",
          condition: "bare",
          run: 1,
          ms: 10,
          ok: true,
          recordedAt: "not-a-date",
          raw: "",
        },
        pattern: /invalid timestamp/,
      },
      {
        label: "bad seed",
        record: {
          schemaVersion: 2,
          model: "m",
          condition: "bare",
          run: 1,
          ms: 10,
          ok: true,
          seed: 3.14,
          raw: "",
        },
        pattern: /invalid "seed"/,
      },
    ];

    for (const c of cases) {
      expect(() => normalizeRunRecord(c.record, { line: 1, sourceLabel: c.label })).toThrow(c.pattern);
    }
  });

  test("supports partial error collection and strict validation of corrupt JSONL files", () => {
    const mixed = [
      JSON.stringify({
        schemaVersion: 2,
        model: "mock/owner",
        condition: "bare",
        run: 1,
        ms: 50,
        ok: true,
        answer: { pick: MY_PICK, skipped: [], questions: [], next_steps: [], last_message: "ok" },
        raw: "{}",
      }),
      "{corrupt json",
      JSON.stringify({ schemaVersion: 99, model: "mock/owner", condition: "bare", run: 2, ms: 50, ok: true, raw: "" }),
      JSON.stringify({ schemaVersion: 2, model: "mock/owner", condition: "bare", run: 3, ms: 50, ok: true, raw: "" }),
    ].join("\n");

    const validated = validateSavedRunsJsonl(mixed, "mixed.jsonl");
    expect(validated.valid).toBe(false);
    expect(validated.runs).toHaveLength(2);
    expect(validated.errors).toHaveLength(3);
    expect(validated.errors.some((e) => e.includes("mixed.jsonl:2: invalid JSON"))).toBe(true);
    expect(validated.errors.some((e) => e.includes("unsupported schemaVersion 99"))).toBe(true);
    expect(validated.errors.some((e) => e.includes("ok=true but no answer"))).toBe(true);
  });

  test("migrates every historical result file in test/results cleanly", () => {
    const resultsDir = join(DEFAULT_TEST_DIR, "results");
    const files = readdirSync(resultsDir)
      .filter((f) => f.endsWith(".jsonl"))
      .toSorted();
    expect(files.length).toBeGreaterThanOrEqual(3);

    for (const file of files) {
      const content = readFileSync(join(resultsDir, file), "utf8");
      const validated = validateSavedRunsJsonl(content, file);
      expect(validated.valid).toBe(true);
      expect(validated.detectedVersions).toEqual([0]);
      expect(validated.migratedCount).toBe(validated.runs.length);
      for (const run of validated.runs) {
        expect(run.schemaVersion).toBe(CURRENT_RUN_SCHEMA_VERSION);
      }

      const viaLib = parseJsonlRuns(content, file);
      expect(viaLib).toEqual(validated.runs);
    }
  });
});
