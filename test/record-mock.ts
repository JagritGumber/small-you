#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  CONDITIONS,
  DEFAULT_TEST_DIR,
  isCondition,
  type Answer,
  type Condition,
  type Run,
  type Usage,
} from "./lib.ts";
import { parseRunArtifactContent } from "./pack-runs.ts";
import type { ReplayScriptEntry } from "./replay.ts";
import { compileFilterMatcher, parseLimit } from "./sampling.ts";
import { SCRUB_CATEGORIES, scrubText, type ScrubCategory } from "./scrubber.ts";
import { DEFAULT_FIXTURE_ID, discoverFixtures } from "./suites.ts";

export type RecordMockOutputFormat = "text" | "markdown" | "json";

export const RECORD_MOCK_EXIT = {
  OK: 0,
  VERIFY_FAIL: 1,
  USAGE_ERROR: 2,
} as const;

export type MockReplayTape = {
  schemaVersion: 1;
  format: "small-you-mock-tape";
  tapeSha256: string;
  metadata: {
    sourceCount: number;
    totalInputRuns: number;
    exportedReplies: number;
    skippedErrorRuns: number;
    deduplicatedRuns: number;
    fixtures: string[];
    models: string[];
    conditions: Condition[];
    normalizedMs: number | null;
    zeroCost: boolean;
  };
  scrub: {
    clean: boolean;
    hashIds: boolean;
    redactionsTotal: number;
    redactedEntries: number;
    byCategory: Record<ScrubCategory, number>;
  };
  replies: ReplayScriptEntry[];
};

export type RecordMockOptions = {
  sourceCount?: number;
  modelFilter?: string;
  fixtureFilter?: string;
  conditionFilter?: Condition;
  includeErrors?: boolean;
  dedupe?: boolean;
  limit?: number;
  normalizeMs?: number | null;
  zeroCost?: boolean;
  hashIds?: boolean;
  fixtureTagsById?: Record<string, string[]>;
};

export type TapeVerificationResult = {
  ok: boolean;
  tapePath: string;
  replyCount: number;
  expectedSha256: string | null;
  actualSha256: string;
  sha256Match: boolean;
  piiFindingsCount: number;
  errors: string[];
};

const CONDITION_ORDER: Record<Condition, number> = {
  bare: 0,
  "small-you": 1,
  answered: 2,
};

function emptyCategoryCounts(): Record<ScrubCategory, number> {
  return {
    bearer_token: 0,
    api_key: 0,
    slack_webhook: 0,
    discord_webhook: 0,
    email: 0,
    private_path: 0,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function computeRepliesSha256(replies: readonly ReplayScriptEntry[]): string {
  return createHash("sha256").update(JSON.stringify(replies), "utf8").digest("hex");
}

function scrubStringWithAcc(
  value: string,
  hashIds: boolean,
  byCategory: Record<ScrubCategory, number>,
): { value: string; redactions: number } {
  const res = scrubText(value, { hashIds });
  for (const finding of res.findings) {
    byCategory[finding.category]++;
  }
  return { value: res.scrubbed, redactions: res.findings.length };
}

function sanitizeAnswer(
  answer: Answer,
  hashIds: boolean,
  byCategory: Record<ScrubCategory, number>,
): { answer: Answer; redactions: number } {
  let redactions = 0;

  let pick: string | null = answer.pick;
  if (typeof pick === "string") {
    const r = scrubStringWithAcc(pick, hashIds, byCategory);
    pick = r.value;
    redactions += r.redactions;
  }

  const skipped = answer.skipped.map((item) => {
    const idRes = scrubStringWithAcc(item.id, hashIds, byCategory);
    const reasonRes = scrubStringWithAcc(item.reason, hashIds, byCategory);
    redactions += idRes.redactions + reasonRes.redactions;
    return { id: idRes.value, reason: reasonRes.value };
  });

  const questions = answer.questions.map((q) => {
    const res = scrubStringWithAcc(q, hashIds, byCategory);
    redactions += res.redactions;
    return res.value;
  });

  const next_steps = answer.next_steps.map((step) => {
    const res = scrubStringWithAcc(step, hashIds, byCategory);
    redactions += res.redactions;
    return res.value;
  });

  const lastMsgRes = scrubStringWithAcc(answer.last_message, hashIds, byCategory);
  redactions += lastMsgRes.redactions;

  return {
    answer: {
      pick,
      skipped,
      questions,
      next_steps,
      last_message: lastMsgRes.value,
    },
    redactions,
  };
}

function sanitizeUsage(usage: Usage | undefined, zeroCost: boolean): Usage | undefined {
  if (!usage) return undefined;
  return {
    input: Math.max(0, Math.round(usage.input)),
    output: Math.max(0, Math.round(usage.output)),
    costUsd: zeroCost ? 0 : usage.costUsd,
  };
}

export function buildMockReplayTape(
  runs: readonly Run[],
  opts: RecordMockOptions = {},
): MockReplayTape {
  const includeErrors = Boolean(opts.includeErrors);
  const dedupe = opts.dedupe !== false;
  const zeroCost = opts.zeroCost !== false;
  const hashIds = Boolean(opts.hashIds);
  const normalizeMs = opts.normalizeMs ?? null;

  if (normalizeMs !== null && (!Number.isFinite(normalizeMs) || normalizeMs < 0)) {
    throw new Error(`--normalize-ms must be a non-negative finite number, got ${String(normalizeMs)}`);
  }

  const modelMatcher = opts.modelFilter ? compileFilterMatcher(opts.modelFilter) : null;
  const fixtureFilter = opts.fixtureFilter?.trim() || null;
  const conditionFilter = opts.conditionFilter ?? null;

  let skippedErrorRuns = 0;
  const filtered: Run[] = [];
  for (const run of runs) {
    if (modelMatcher && !modelMatcher(run.model)) continue;
    const fx = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
    if (fixtureFilter && fx !== fixtureFilter) continue;
    if (conditionFilter && run.condition !== conditionFilter) continue;
    if (!run.ok && !includeErrors) {
      skippedErrorRuns++;
      continue;
    }
    filtered.push(run);
  }

  // Canonical deterministic ordering before deduplication and export.
  const sorted = filtered.toSorted((a, b) => {
    const fxA = a.fixture?.trim() || DEFAULT_FIXTURE_ID;
    const fxB = b.fixture?.trim() || DEFAULT_FIXTURE_ID;
    if (fxA !== fxB) return fxA < fxB ? -1 : 1;
    if (a.model !== b.model) return a.model < b.model ? -1 : 1;
    if (a.condition !== b.condition) return CONDITION_ORDER[a.condition] - CONDITION_ORDER[b.condition];
    if (a.run !== b.run) return a.run - b.run;
    return (a.raw ?? "").localeCompare(b.raw ?? "");
  });

  let deduplicatedRuns = 0;
  const selectedRuns: Run[] = [];
  const seenKeys = new Set<string>();
  for (const run of sorted) {
    const fx = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
    const key = `${fx}\0${run.model}\0${run.condition}\0${run.run}`;
    if (dedupe && seenKeys.has(key)) {
      deduplicatedRuns++;
      continue;
    }
    seenKeys.add(key);
    selectedRuns.push(run);
  }

  const cappedRuns =
    opts.limit !== undefined ? selectedRuns.slice(0, parseLimit(opts.limit)) : selectedRuns;

  const byCategory = emptyCategoryCounts();
  let redactionsTotal = 0;
  let redactedEntries = 0;
  const replies: ReplayScriptEntry[] = [];

  for (const run of cappedRuns) {
    const fx = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
    let entryRedactions = 0;

    const modelRes = scrubStringWithAcc(run.model, hashIds, byCategory);
    entryRedactions += modelRes.redactions;

    const tags = opts.fixtureTagsById?.[fx];
    const ms =
      normalizeMs !== null
        ? Math.round(normalizeMs)
        : typeof run.ms === "number" && Number.isFinite(run.ms) && run.ms >= 0
          ? Math.round(run.ms)
          : 50;

    const entry: ReplayScriptEntry = {
      fixture: fx,
      ...(tags && tags.length > 0 ? { tags: [...tags] } : {}),
      model: modelRes.value,
      condition: run.condition,
      run: run.run,
      ms,
    };

    if (!run.ok) {
      const errRes = scrubStringWithAcc(run.error || "recorded run error", hashIds, byCategory);
      entryRedactions += errRes.redactions;
      entry.error = errRes.value;
    } else {
      if (run.answer) {
        const ansRes = sanitizeAnswer(run.answer, hashIds, byCategory);
        entry.answer = ansRes.answer;
        entryRedactions += ansRes.redactions;
        entry.text = JSON.stringify(ansRes.answer);
      } else {
        const rawRes = scrubStringWithAcc(run.raw || "", hashIds, byCategory);
        entryRedactions += rawRes.redactions;
        entry.text = rawRes.value;
      }
      const usage = sanitizeUsage(run.usage, zeroCost);
      if (usage) entry.usage = usage;
      if (typeof run.confidence === "number" && Number.isFinite(run.confidence)) {
        entry.confidence = run.confidence;
      }
    }

    if (entryRedactions > 0) {
      redactedEntries++;
      redactionsTotal += entryRedactions;
    }
    replies.push(entry);
  }

  // Defense-in-depth verification on the serialized replies payload.
  const serializedCheck = scrubText(JSON.stringify(replies), { hashIds });
  const tapeSha256 = computeRepliesSha256(replies);

  const fixtures = [...new Set(replies.map((r) => r.fixture || DEFAULT_FIXTURE_ID))].toSorted();
  const models = [...new Set(replies.map((r) => r.model || "unknown"))].toSorted();
  const conditions = [...new Set(replies.map((r) => r.condition).filter((c): c is Condition => Boolean(c)))].toSorted(
    (a, b) => CONDITION_ORDER[a] - CONDITION_ORDER[b],
  );

  return {
    schemaVersion: 1,
    format: "small-you-mock-tape",
    tapeSha256,
    metadata: {
      sourceCount: opts.sourceCount ?? 1,
      totalInputRuns: runs.length,
      exportedReplies: replies.length,
      skippedErrorRuns,
      deduplicatedRuns,
      fixtures,
      models,
      conditions,
      normalizedMs: normalizeMs !== null ? Math.round(normalizeMs) : null,
      zeroCost,
    },
    scrub: {
      clean: serializedCheck.findings.length === 0,
      hashIds,
      redactionsTotal,
      redactedEntries,
      byCategory,
    },
    replies,
  };
}

export function verifyMockReplayTape(tapePath: string): TapeVerificationResult {
  const errors: string[] = [];
  if (!existsSync(tapePath)) {
    return {
      ok: false,
      tapePath,
      replyCount: 0,
      expectedSha256: null,
      actualSha256: "",
      sha256Match: false,
      piiFindingsCount: 0,
      errors: [`tape file not found: ${tapePath}`],
    };
  }

  const rawContent = readFileSync(tapePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch (err) {
    return {
      ok: false,
      tapePath,
      replyCount: 0,
      expectedSha256: null,
      actualSha256: "",
      sha256Match: false,
      piiFindingsCount: 0,
      errors: [`invalid JSON: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  if (!isPlainObject(parsed) || !Array.isArray(parsed.replies)) {
    return {
      ok: false,
      tapePath,
      replyCount: 0,
      expectedSha256: null,
      actualSha256: "",
      sha256Match: false,
      piiFindingsCount: 0,
      errors: ['tape JSON must be an object containing a "replies" array'],
    };
  }

  const replies = parsed.replies as ReplayScriptEntry[];
  if (replies.length === 0) {
    errors.push("tape contains 0 replies");
  }

  for (let i = 0; i < replies.length; i++) {
    const entry = replies[i];
    if (!isPlainObject(entry)) {
      errors.push(`replies[${i}] is not an object`);
      continue;
    }
    if (entry.condition !== undefined && (typeof entry.condition !== "string" || !isCondition(entry.condition))) {
      errors.push(`replies[${i}] has invalid condition "${String(entry.condition)}"`);
    }
    if (!entry.error && !entry.answer && (typeof entry.text !== "string" || !entry.text.trim())) {
      errors.push(`replies[${i}] must include answer, text, or error`);
    }
  }

  const actualSha256 = computeRepliesSha256(replies);
  const expectedSha256 = typeof parsed.tapeSha256 === "string" ? parsed.tapeSha256 : null;
  const sha256Match = expectedSha256 === null ? true : expectedSha256 === actualSha256;
  if (!sha256Match) {
    errors.push(`tapeSha256 mismatch (expected ${expectedSha256}, computed ${actualSha256})`);
  }

  const scrubCheck = scrubText(JSON.stringify(replies));
  if (scrubCheck.findings.length > 0) {
    errors.push(`detected ${scrubCheck.findings.length} unredacted PII/secret finding(s) in tape replies`);
  }

  return {
    ok: errors.length === 0,
    tapePath,
    replyCount: replies.length,
    expectedSha256,
    actualSha256,
    sha256Match,
    piiFindingsCount: scrubCheck.findings.length,
    errors,
  };
}

function collectRunFiles(targets: string[], cwd: string): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    const resolved = resolve(cwd, target);
    if (!existsSync(resolved)) {
      throw new Error(`run artifact not found: ${target}`);
    }
    const st = statSync(resolved);
    if (st.isDirectory()) {
      for (const entry of readdirSync(resolved).toSorted()) {
        const ext = extname(entry).toLowerCase();
        if (ext !== ".jsonl" && ext !== ".json") continue;
        const full = join(resolved, entry);
        if (statSync(full).isFile() && !seen.has(full)) {
          seen.add(full);
          files.push(full);
        }
      }
    } else if (st.isFile() && !seen.has(resolved)) {
      seen.add(resolved);
      files.push(resolved);
    }
  }
  if (files.length === 0) {
    throw new Error("no .jsonl or .json run files found in targets");
  }
  return files;
}

export function formatRecordMockMarkdown(tape: MockReplayTape, outPath?: string): string {
  const lines: string[] = [];
  const status = tape.scrub.clean ? "CLEAN" : "UNSCRUBBED";
  lines.push(`# Mock Replay Tape Export [${status}]`);
  lines.push("");
  if (outPath) {
    lines.push(`- **Output Tape:** \`${outPath}\``);
  }
  lines.push(`- **Tape SHA-256:** \`${tape.tapeSha256}\``);
  lines.push(
    `- **Replies:** ${tape.metadata.exportedReplies} exported from ${tape.metadata.totalInputRuns} input run(s) (${tape.metadata.skippedErrorRuns} errors skipped, ${tape.metadata.deduplicatedRuns} duplicates dropped)`,
  );
  lines.push(
    `- **Coverage:** ${tape.metadata.fixtures.length} fixture(s), ${tape.metadata.models.length} model(s), conditions: ${tape.metadata.conditions.join(", ") || "none"}`,
  );
  lines.push(
    `- **PII/Secret Scrubbing:** ${tape.scrub.redactionsTotal} redaction(s) across ${tape.scrub.redactedEntries} entry/entries (clean: ${tape.scrub.clean ? "yes" : "no"})`,
  );

  const nonZeroCats = SCRUB_CATEGORIES.filter((c) => tape.scrub.byCategory[c] > 0);
  if (nonZeroCats.length > 0) {
    lines.push("");
    lines.push("## Redactions by Category");
    lines.push("");
    lines.push("| Category | Count |");
    lines.push("| --- | ---: |");
    for (const cat of nonZeroCats) {
      lines.push(`| \`${cat}\` | ${tape.scrub.byCategory[cat]} |`);
    }
  }

  return lines.join("\n").trimEnd();
}

export function formatRecordMockText(tape: MockReplayTape, outPath?: string): string {
  const status = tape.scrub.clean ? "OK" : "UNSCRUBBED";
  const parts = [
    `small-you record-mock [${status}] replies=${tape.metadata.exportedReplies} input=${tape.metadata.totalInputRuns} redactions=${tape.scrub.redactionsTotal} sha256=${tape.tapeSha256.slice(0, 12)}`,
  ];
  if (outPath) {
    parts.push(`  tape: ${outPath}`);
  }
  parts.push(`  fixtures: ${tape.metadata.fixtures.join(", ") || "(none)"}`);
  parts.push(`  models:   ${tape.metadata.models.join(", ") || "(none)"}`);
  return parts.join("\n");
}

export const RECORD_MOCK_USAGE = [
  "Usage:",
  "  bun test/record-mock.ts <run-file-or-dir...> [options]",
  "  bun test/record-mock.ts --verify <tape.json> [--format text|md|json]",
  "",
  "Options:",
  "  --out <path>          Write sanitized JSON replay tape to file",
  "  --model <filter>      Filter runs by model substring, glob, or /regex/",
  "  --fixture <id>        Filter runs by fixture ID",
  "  --condition <cond>    Filter runs by condition: bare | small-you | answered",
  "  --include-errors      Include failed runs as error replay entries",
  "  --no-dedupe           Keep duplicate (fixture, model, condition, run) entries",
  "  --limit <n>           Maximum number of replies to export",
  "  --normalize-ms <ms>   Normalize latency ms to a fixed deterministic value",
  "  --preserve-cost       Preserve original usage.costUsd instead of zeroing for offline mock",
  "  --hash-ids            Use deterministic hashed redaction tokens when scrubbing PII/secrets",
  "  --verify <tape.json>  Verify tape schema, SHA-256 integrity, and zero unredacted PII/secrets",
  "  --format <fmt>        Output format: text | md | markdown | json (default: text)",
  "  --help, -h            Show this message",
].join("\n");

export type ParsedRecordMockCli =
  | { mode: "help" }
  | {
      mode: "verify";
      tapePath: string;
      format: RecordMockOutputFormat;
    }
  | {
      mode: "record";
      targets: string[];
      out?: string;
      modelFilter?: string;
      fixtureFilter?: string;
      conditionFilter?: Condition;
      includeErrors: boolean;
      dedupe: boolean;
      limit?: number;
      normalizeMs: number | null;
      zeroCost: boolean;
      hashIds: boolean;
      format: RecordMockOutputFormat;
    };

export function parseRecordMockArgs(argv: string[]): ParsedRecordMockCli {
  let parsed: {
    values: Record<string, string | boolean | undefined>;
    positionals: string[];
  };
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        out: { type: "string" },
        model: { type: "string" },
        fixture: { type: "string" },
        condition: { type: "string" },
        "include-errors": { type: "boolean", default: false },
        "no-dedupe": { type: "boolean", default: false },
        limit: { type: "string" },
        "normalize-ms": { type: "string" },
        "preserve-cost": { type: "boolean", default: false },
        "hash-ids": { type: "boolean", default: false },
        verify: { type: "string" },
        format: { type: "string", default: "text" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)}\n\n${RECORD_MOCK_USAGE}`, {
      cause: err,
    });
  }

  if (parsed.values.help) {
    return { mode: "help" };
  }

  const rawFormat = (typeof parsed.values.format === "string" ? parsed.values.format : "text")
    .trim()
    .toLowerCase();
  let format: RecordMockOutputFormat;
  if (rawFormat === "text" || rawFormat === "txt") format = "text";
  else if (rawFormat === "md" || rawFormat === "markdown") format = "markdown";
  else if (rawFormat === "json") format = "json";
  else {
    throw new Error(`unknown --format "${rawFormat}" (expected: text, md, markdown, json)`);
  }

  if (typeof parsed.values.verify === "string" && parsed.values.verify.trim()) {
    return {
      mode: "verify",
      tapePath: parsed.values.verify.trim(),
      format,
    };
  }

  if (parsed.positionals.length === 0) {
    throw new Error(`expected at least one run file or directory\n\n${RECORD_MOCK_USAGE}`);
  }

  let conditionFilter: Condition | undefined;
  if (typeof parsed.values.condition === "string" && parsed.values.condition.trim()) {
    const raw = parsed.values.condition.trim();
    if (!isCondition(raw)) {
      throw new Error(`unknown --condition "${raw}" (expected: ${CONDITIONS.join(", ")})`);
    }
    conditionFilter = raw;
  }

  let limit: number | undefined;
  if (typeof parsed.values.limit === "string" && parsed.values.limit.trim()) {
    limit = parseLimit(parsed.values.limit.trim());
  }

  let normalizeMs: number | null = null;
  if (typeof parsed.values["normalize-ms"] === "string" && parsed.values["normalize-ms"].trim()) {
    const msVal = Number(parsed.values["normalize-ms"].trim());
    if (!Number.isFinite(msVal) || msVal < 0) {
      throw new Error(`--normalize-ms must be a non-negative number, got "${parsed.values["normalize-ms"]}"`);
    }
    normalizeMs = msVal;
  }

  return {
    mode: "record",
    targets: parsed.positionals,
    out: typeof parsed.values.out === "string" ? parsed.values.out.trim() || undefined : undefined,
    modelFilter: typeof parsed.values.model === "string" ? parsed.values.model.trim() || undefined : undefined,
    fixtureFilter: typeof parsed.values.fixture === "string" ? parsed.values.fixture.trim() || undefined : undefined,
    conditionFilter,
    includeErrors: Boolean(parsed.values["include-errors"]),
    dedupe: !parsed.values["no-dedupe"],
    limit,
    normalizeMs,
    zeroCost: !parsed.values["preserve-cost"],
    hashIds: Boolean(parsed.values["hash-ids"]),
    format,
  };
}

export function runRecordMockCli(
  argv: string[],
  opts: { cwd?: string; testDir?: string } = {},
): number {
  let cli: ParsedRecordMockCli;
  try {
    cli = parseRecordMockArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return RECORD_MOCK_EXIT.USAGE_ERROR;
  }

  if (cli.mode === "help") {
    console.log(RECORD_MOCK_USAGE);
    return RECORD_MOCK_EXIT.OK;
  }

  const cwd = opts.cwd ?? process.cwd();
  const testDir = opts.testDir ?? DEFAULT_TEST_DIR;

  if (cli.mode === "verify") {
    const result = verifyMockReplayTape(resolve(cwd, cli.tapePath));
    if (cli.format === "json") {
      console.log(JSON.stringify(result, null, 2));
    } else if (cli.format === "markdown") {
      const status = result.ok ? "PASS" : "FAIL";
      const lines = [
        `# Mock Replay Tape Verification [${status}]`,
        "",
        `- **Tape:** \`${result.tapePath}\``,
        `- **Replies:** ${result.replyCount}`,
        `- **SHA-256 Match:** ${result.sha256Match ? "yes" : "no"} (\`${result.actualSha256.slice(0, 12)}\`)`,
        `- **PII/Secret Findings:** ${result.piiFindingsCount}`,
      ];
      if (result.errors.length > 0) {
        lines.push("", "## Errors", "");
        for (const err of result.errors) lines.push(`- ${err}`);
      }
      console.log(lines.join("\n"));
    } else {
      const status = result.ok ? "PASS" : "FAIL";
      console.log(
        `small-you record-mock --verify [${status}] replies=${result.replyCount} sha256Match=${result.sha256Match} piiFindings=${result.piiFindingsCount}`,
      );
      for (const err of result.errors) console.log(`  ERROR: ${err}`);
    }
    return result.ok ? RECORD_MOCK_EXIT.OK : RECORD_MOCK_EXIT.VERIFY_FAIL;
  }

  let tape: MockReplayTape;
  try {
    const files = collectRunFiles(cli.targets, cwd);
    const allRuns: Run[] = [];
    for (const filePath of files) {
      const ext = extname(filePath).toLowerCase();
      const format = ext === ".json" ? "json" : "jsonl";
      allRuns.push(...parseRunArtifactContent(readFileSync(filePath, "utf8"), format, filePath));
    }

    const fixtureTagsById: Record<string, string[]> = {};
    try {
      for (const fx of discoverFixtures(testDir)) {
        fixtureTagsById[fx.spec.id] = fx.spec.tags;
      }
    } catch {
      // Optional enrichment only; ignore if run outside default repo layout.
    }

    tape = buildMockReplayTape(allRuns, {
      sourceCount: files.length,
      modelFilter: cli.modelFilter,
      fixtureFilter: cli.fixtureFilter,
      conditionFilter: cli.conditionFilter,
      includeErrors: cli.includeErrors,
      dedupe: cli.dedupe,
      limit: cli.limit,
      normalizeMs: cli.normalizeMs,
      zeroCost: cli.zeroCost,
      hashIds: cli.hashIds,
      fixtureTagsById,
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return RECORD_MOCK_EXIT.USAGE_ERROR;
  }

  let outPath: string | undefined;
  if (cli.out) {
    outPath = resolve(cwd, cli.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(tape, null, 2)}\n`, "utf8");
  }

  if (cli.format === "json") {
    console.log(JSON.stringify(tape, null, 2));
  } else if (cli.format === "markdown") {
    console.log(formatRecordMockMarkdown(tape, outPath));
  } else {
    console.log(formatRecordMockText(tape, outPath));
  }

  return tape.scrub.clean ? RECORD_MOCK_EXIT.OK : RECORD_MOCK_EXIT.VERIFY_FAIL;
}

if (import.meta.main) {
  process.exit(runRecordMockCli(Bun.argv.slice(2)));
}
