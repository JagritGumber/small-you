import {
  CONDITIONS,
  isCondition,
  normalizeAdversarialText,
  parseAnswer,
  type Answer,
  type Condition,
  type Run,
  type SkippedItem,
  type Usage,
} from "./lib.ts";

export const CURRENT_RUN_SCHEMA_VERSION = 2 as const;
export const SUPPORTED_RUN_SCHEMA_VERSIONS = [0, 1, 2] as const;

export type RunSchemaVersion = (typeof SUPPORTED_RUN_SCHEMA_VERSIONS)[number];

export type MigrationWarning = {
  line: number;
  code:
    | "LEGACY_UNVERSIONED"
    | "LEGACY_SCHEMA_MIGRATED"
    | "LEGACY_FIELD_ALIAS"
    | "NORMALIZED_CONDITION"
    | "DEFAULTED_FIELD"
    | "RECOVERED_ANSWER"
    | "NORMALIZED_ANSWER";
  message: string;
};

export type NormalizedRunResult = {
  run: Run;
  sourceVersion: RunSchemaVersion;
  migrated: boolean;
  warnings: MigrationWarning[];
};

export type ParseJsonlOptions = {
  sourceLabel?: string;
  strict?: boolean;
  allowPartial?: boolean;
};

export type ParsedJsonlResult = {
  runs: Run[];
  detectedVersions: number[];
  migratedCount: number;
  warnings: MigrationWarning[];
  errors: string[];
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSchemaVersion(
  record: Record<string, unknown>,
  prefix: string,
  line: number,
  warnings: MigrationWarning[],
): { version: RunSchemaVersion; migrated: boolean } {
  const rawVersion =
    record.schemaVersion !== undefined
      ? record.schemaVersion
      : record.schema_version !== undefined
        ? record.schema_version
        : record.version;

  if (rawVersion === undefined) {
    warnings.push({
      line,
      code: "LEGACY_UNVERSIONED",
      message: `${prefix}: legacy record without schemaVersion, migrated to v${CURRENT_RUN_SCHEMA_VERSION}`,
    });
    return { version: 0, migrated: true };
  }

  let numeric: number;
  if (typeof rawVersion === "number") {
    numeric = rawVersion;
  } else if (typeof rawVersion === "string" && /^\d+$/.test(rawVersion.trim())) {
    numeric = Number(rawVersion.trim());
    warnings.push({
      line,
      code: "LEGACY_FIELD_ALIAS",
      message: `${prefix}: coerced string schemaVersion "${rawVersion}" to integer ${numeric}`,
    });
  } else {
    throw new Error(`${prefix}: invalid schemaVersion "${String(rawVersion)}"`);
  }

  if (!Number.isSafeInteger(numeric) || !(SUPPORTED_RUN_SCHEMA_VERSIONS as readonly number[]).includes(numeric)) {
    throw new Error(
      `${prefix}: unsupported schemaVersion ${String(rawVersion)} (supported: ${SUPPORTED_RUN_SCHEMA_VERSIONS.join(", ")})`,
    );
  }

  const version = numeric as RunSchemaVersion;
  if (record.schemaVersion === undefined) {
    warnings.push({
      line,
      code: "LEGACY_FIELD_ALIAS",
      message: `${prefix}: migrated legacy schema version key to schemaVersion=${CURRENT_RUN_SCHEMA_VERSION}`,
    });
  }
  if (version < CURRENT_RUN_SCHEMA_VERSION) {
    warnings.push({
      line,
      code: "LEGACY_SCHEMA_MIGRATED",
      message: `${prefix}: migrated schemaVersion v${version} to v${CURRENT_RUN_SCHEMA_VERSION}`,
    });
    return { version, migrated: true };
  }
  return { version, migrated: record.schemaVersion === undefined || typeof rawVersion === "string" };
}

function normalizeCondition(
  rawCondition: unknown,
  prefix: string,
  line: number,
  warnings: MigrationWarning[],
): { condition: Condition; migrated: boolean } {
  if (typeof rawCondition !== "string") {
    throw new Error(`${prefix}: invalid condition "${String(rawCondition)}"`);
  }
  if (isCondition(rawCondition)) {
    return { condition: rawCondition, migrated: false };
  }
  const canonical = rawCondition.trim().toLowerCase().replace(/_/g, "-");
  if (isCondition(canonical)) {
    warnings.push({
      line,
      code: "NORMALIZED_CONDITION",
      message: `${prefix}: normalized legacy condition "${rawCondition}" to "${canonical}"`,
    });
    return { condition: canonical, migrated: true };
  }
  throw new Error(
    `${prefix}: invalid condition "${rawCondition}" (expected one of: ${CONDITIONS.join(", ")})`,
  );
}

function normalizeSkippedArray(value: unknown, prefix: string): { items: SkippedItem[]; changed: boolean } {
  if (value === undefined || value === null) return { items: [], changed: false };
  if (!Array.isArray(value)) {
    throw new Error(`${prefix}: answer.skipped must be an array`);
  }
  const out: SkippedItem[] = [];
  let changed = false;
  for (const item of value) {
    if (!isPlainObject(item)) {
      changed = true;
      continue;
    }
    const rawId = typeof item.id === "string" ? item.id : item.id != null ? String(item.id) : "";
    const id = normalizeAdversarialText(rawId).trim();
    if (typeof item.id !== "string" || id !== item.id) changed = true;
    const reason =
      typeof item.reason === "string" ? item.reason : item.reason != null ? String(item.reason) : "";
    if (id) out.push({ id, reason });
    else changed = true;
  }
  return { items: out, changed };
}

function normalizeTextList(value: unknown, field: string, prefix: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error(`${prefix}: answer.${field} must be an array`);
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      if (item.trim()) out.push(item);
    } else if (typeof item === "number" || typeof item === "boolean") {
      out.push(String(item));
    } else if (isPlainObject(item)) {
      const candidate =
        typeof item.text === "string"
          ? item.text
          : typeof item.question === "string"
            ? item.question
            : typeof item.step === "string"
              ? item.step
              : typeof item.summary === "string"
                ? item.summary
                : JSON.stringify(item);
      if (candidate.trim()) out.push(candidate);
    }
  }
  return out;
}

function normalizeAnswerRecord(
  rawAnswer: unknown,
  prefix: string,
  line: number,
  warnings: MigrationWarning[],
): { answer: Answer; migrated: boolean } {
  if (!isPlainObject(rawAnswer)) {
    throw new Error(`${prefix}: invalid "answer" (expected object)`);
  }

  let migrated = false;
  let pick: string | null;
  if (rawAnswer.pick === null || rawAnswer.pick === undefined) {
    pick = null;
  } else if (typeof rawAnswer.pick === "string") {
    const cleaned = normalizeAdversarialText(rawAnswer.pick).trim();
    const normalized = !cleaned || /^(none|null)$/i.test(cleaned) ? null : cleaned;
    if (normalized !== rawAnswer.pick) migrated = true;
    pick = normalized;
  } else {
    throw new Error(`${prefix}: invalid answer.pick (expected string or null, got ${typeof rawAnswer.pick})`);
  }

  const skippedInfo = normalizeSkippedArray(rawAnswer.skipped, prefix);
  if (skippedInfo.changed) migrated = true;

  if (
    !Array.isArray(rawAnswer.skipped) ||
    !Array.isArray(rawAnswer.questions) ||
    !Array.isArray(rawAnswer.next_steps) ||
    typeof rawAnswer.last_message !== "string"
  ) {
    migrated = true;
  }

  const answer: Answer = {
    pick,
    skipped: skippedInfo.items,
    questions: normalizeTextList(rawAnswer.questions, "questions", prefix),
    next_steps: normalizeTextList(rawAnswer.next_steps, "next_steps", prefix),
    last_message:
      typeof rawAnswer.last_message === "string"
        ? rawAnswer.last_message
        : rawAnswer.last_message == null
          ? ""
          : String(rawAnswer.last_message),
  };

  if (migrated) {
    warnings.push({
      line,
      code: "NORMALIZED_ANSWER",
      message: `${prefix}: normalized legacy or partial answer fields`,
    });
  }

  return { answer, migrated };
}

function normalizeUsageRecord(
  record: Record<string, unknown>,
  prefix: string,
  line: number,
  warnings: MigrationWarning[],
): { usage: Usage | undefined; migrated: boolean } {
  const rawUsage = record.usage;
  const legacyCost = record.costUsd ?? record.cost_usd;

  if (rawUsage === undefined || rawUsage === null) {
    if (legacyCost === undefined || legacyCost === null) {
      return { usage: undefined, migrated: false };
    }
    if (typeof legacyCost !== "number" || !Number.isFinite(legacyCost) || legacyCost < 0) {
      throw new Error(`${prefix}: invalid legacy costUsd "${String(legacyCost)}"`);
    }
    warnings.push({
      line,
      code: "LEGACY_FIELD_ALIAS",
      message: `${prefix}: migrated top-level costUsd into usage.costUsd`,
    });
    return {
      usage: { input: 0, output: 0, costUsd: legacyCost },
      migrated: true,
    };
  }

  if (!isPlainObject(rawUsage)) {
    throw new Error(`${prefix}: invalid "usage" (expected object)`);
  }

  let migrated = false;
  const rawInput = rawUsage.input ?? rawUsage.input_tokens ?? rawUsage.promptTokens;
  const rawOutput = rawUsage.output ?? rawUsage.output_tokens ?? rawUsage.completionTokens;
  const rawCost = rawUsage.costUsd ?? rawUsage.cost_usd ?? legacyCost;

  if (
    rawUsage.input === undefined &&
    (rawUsage.input_tokens !== undefined || rawUsage.promptTokens !== undefined)
  ) {
    migrated = true;
  }
  if (
    rawUsage.output === undefined &&
    (rawUsage.output_tokens !== undefined || rawUsage.completionTokens !== undefined)
  ) {
    migrated = true;
  }
  if (rawUsage.costUsd === undefined && (rawUsage.cost_usd !== undefined || legacyCost !== undefined)) {
    migrated = true;
  }

  const input = rawInput === undefined ? 0 : rawInput;
  const output = rawOutput === undefined ? 0 : rawOutput;

  if (typeof input !== "number" || !Number.isFinite(input) || input < 0) {
    throw new Error(`${prefix}: invalid usage.input "${String(input)}"`);
  }
  if (typeof output !== "number" || !Number.isFinite(output) || output < 0) {
    throw new Error(`${prefix}: invalid usage.output "${String(output)}"`);
  }

  let costUsd: number | null;
  if (rawCost === undefined || rawCost === null) {
    costUsd = null;
  } else if (typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0) {
    costUsd = rawCost;
  } else {
    throw new Error(`${prefix}: invalid usage.costUsd "${String(rawCost)}"`);
  }

  if (migrated) {
    warnings.push({
      line,
      code: "LEGACY_FIELD_ALIAS",
      message: `${prefix}: normalized legacy usage field aliases`,
    });
  }

  return {
    usage: { input, output, costUsd },
    migrated,
  };
}

export function normalizeRunRecord(
  raw: unknown,
  opts: { line?: number; sourceLabel?: string; strict?: boolean } = {},
): NormalizedRunResult {
  const line = opts.line ?? 1;
  const sourceLabel = opts.sourceLabel ?? "jsonl";
  const prefix = `${sourceLabel}:${line}`;
  const warnings: MigrationWarning[] = [];

  if (!isPlainObject(raw)) {
    throw new Error(`${prefix}: expected JSON object`);
  }

  const versionInfo = parseSchemaVersion(raw, prefix, line, warnings);
  let migrated = versionInfo.migrated;

  if (typeof raw.model !== "string" || !raw.model.trim()) {
    throw new Error(`${prefix}: missing string "model"`);
  }
  const model = raw.model.trim();
  if (model !== raw.model) migrated = true;

  const condInfo = normalizeCondition(raw.condition, prefix, line, warnings);
  if (condInfo.migrated) migrated = true;

  if (typeof raw.ok !== "boolean") {
    throw new Error(`${prefix}: missing boolean "ok"`);
  }
  const ok = raw.ok;

  const rawFixture = raw.fixture !== undefined ? raw.fixture : raw.fixtureId;
  let fixture: string | undefined;
  if (rawFixture !== undefined && rawFixture !== null) {
    if (typeof rawFixture !== "string") {
      throw new Error(`${prefix}: invalid "fixture" (expected string)`);
    }
    const trimmed = rawFixture.trim();
    if (trimmed) {
      fixture = trimmed;
      if (raw.fixture === undefined) {
        migrated = true;
        warnings.push({
          line,
          code: "LEGACY_FIELD_ALIAS",
          message: `${prefix}: migrated legacy "fixtureId" to "fixture"`,
        });
      }
    }
  }

  const rawRun = raw.run !== undefined ? raw.run : raw.runIndex;
  let runNum: number;
  if (rawRun === undefined || rawRun === null) {
    runNum = 1;
    migrated = true;
    warnings.push({
      line,
      code: "DEFAULTED_FIELD",
      message: `${prefix}: missing "run" index, defaulted to 1`,
    });
  } else if (typeof rawRun === "number" && Number.isSafeInteger(rawRun) && rawRun >= 1) {
    runNum = rawRun;
    if (raw.run === undefined) {
      migrated = true;
      warnings.push({
        line,
        code: "LEGACY_FIELD_ALIAS",
        message: `${prefix}: migrated legacy "runIndex" to "run"`,
      });
    }
  } else {
    throw new Error(`${prefix}: invalid "run" (expected positive integer, got ${String(rawRun)})`);
  }

  const rawMs =
    raw.ms !== undefined ? raw.ms : raw.latencyMs !== undefined ? raw.latencyMs : raw.durationMs;
  let ms: number;
  if (rawMs === undefined || rawMs === null) {
    ms = 0;
    migrated = true;
    warnings.push({
      line,
      code: "DEFAULTED_FIELD",
      message: `${prefix}: missing "ms" latency, defaulted to 0`,
    });
  } else if (typeof rawMs === "number" && Number.isFinite(rawMs) && rawMs >= 0) {
    ms = rawMs;
    if (raw.ms === undefined) {
      migrated = true;
      warnings.push({
        line,
        code: "LEGACY_FIELD_ALIAS",
        message: `${prefix}: migrated legacy latency field to "ms"`,
      });
    }
  } else {
    throw new Error(`${prefix}: invalid "ms" (expected non-negative finite number, got ${String(rawMs)})`);
  }

  let rawText: string;
  if (raw.raw === undefined || raw.raw === null) {
    rawText = "";
    migrated = true;
    warnings.push({
      line,
      code: "DEFAULTED_FIELD",
      message: `${prefix}: missing "raw" field, defaulted to empty string`,
    });
  } else if (typeof raw.raw === "string") {
    rawText = raw.raw;
  } else {
    throw new Error(`${prefix}: invalid "raw" (expected string)`);
  }

  let errorText: string | undefined;
  if (raw.error !== undefined && raw.error !== null) {
    if (typeof raw.error !== "string") {
      throw new Error(`${prefix}: invalid "error" (expected string)`);
    }
    errorText = raw.error;
  }

  let confidence: number | undefined;
  if (raw.confidence !== undefined && raw.confidence !== null) {
    if (
      typeof raw.confidence !== "number" ||
      !Number.isFinite(raw.confidence) ||
      raw.confidence < 0 ||
      raw.confidence > 1
    ) {
      throw new Error(`${prefix}: invalid "confidence" (expected finite number in [0, 1], got ${String(raw.confidence)})`);
    }
    confidence = raw.confidence;
  }

  const usageInfo = normalizeUsageRecord(raw, prefix, line, warnings);
  if (usageInfo.migrated) migrated = true;

  let answer: Answer | undefined;
  if (raw.answer !== undefined && raw.answer !== null) {
    const answerInfo = normalizeAnswerRecord(raw.answer, prefix, line, warnings);
    answer = answerInfo.answer;
    if (answerInfo.migrated) migrated = true;
  } else if (ok && rawText.trim() && !opts.strict) {
    try {
      answer = parseAnswer(rawText);
      migrated = true;
      warnings.push({
        line,
        code: "RECOVERED_ANSWER",
        message: `${prefix}: recovered missing answer object from raw response JSON`,
      });
    } catch {
      // Leave answer undefined so strict validators can flag ok=true without an answer.
    }
  }

  const rawRecordedAt = raw.recordedAt !== undefined ? raw.recordedAt : raw.timestamp;
  let recordedAt: string | undefined;
  if (rawRecordedAt !== undefined && rawRecordedAt !== null) {
    if (typeof rawRecordedAt !== "string" || Number.isNaN(Date.parse(rawRecordedAt))) {
      throw new Error(`${prefix}: invalid timestamp "${String(rawRecordedAt)}"`);
    }
    recordedAt = new Date(Date.parse(rawRecordedAt)).toISOString();
    if (raw.recordedAt === undefined) {
      migrated = true;
      warnings.push({
        line,
        code: "LEGACY_FIELD_ALIAS",
        message: `${prefix}: migrated legacy "timestamp" to "recordedAt"`,
      });
    }
  }

  const rawCommit = raw.commit ?? raw.gitSha ?? raw.sha;
  let commit: string | undefined;
  if (rawCommit !== undefined && rawCommit !== null) {
    if (typeof rawCommit !== "string" || !rawCommit.trim()) {
      throw new Error(`${prefix}: invalid "commit" (expected non-empty string)`);
    }
    commit = rawCommit.trim();
    if (raw.commit === undefined) {
      migrated = true;
      warnings.push({
        line,
        code: "LEGACY_FIELD_ALIAS",
        message: `${prefix}: migrated legacy commit SHA field to "commit"`,
      });
    }
  }

  let variant: string | undefined;
  if (raw.variant !== undefined && raw.variant !== null) {
    if (typeof raw.variant !== "string" || !raw.variant.trim()) {
      throw new Error(`${prefix}: invalid "variant" (expected non-empty string)`);
    }
    variant = raw.variant.trim();
  }

  let seed: number | undefined;
  if (raw.seed !== undefined && raw.seed !== null) {
    if (typeof raw.seed !== "number" || !Number.isSafeInteger(raw.seed)) {
      throw new Error(`${prefix}: invalid "seed" (expected safe integer)`);
    }
    seed = raw.seed;
  }

  if (opts.strict && ok && !answer) {
    throw new Error(`${prefix}: run has ok=true but no answer`);
  }

  const normalized: Run = {
    schemaVersion: CURRENT_RUN_SCHEMA_VERSION,
    ...(fixture ? { fixture } : {}),
    model,
    condition: condInfo.condition,
    run: runNum,
    ms,
    ok,
    ...(errorText !== undefined ? { error: errorText } : {}),
    ...(answer !== undefined ? { answer } : {}),
    ...(usageInfo.usage !== undefined ? { usage: usageInfo.usage } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
    ...(recordedAt !== undefined ? { recordedAt } : {}),
    ...(commit !== undefined ? { commit } : {}),
    ...(variant !== undefined ? { variant } : {}),
    ...(seed !== undefined ? { seed } : {}),
    raw: rawText,
  };

  return {
    run: normalized,
    sourceVersion: versionInfo.version,
    migrated,
    warnings,
  };
}

export function parseAndMigrateJsonl(content: string, opts: ParseJsonlOptions = {}): ParsedJsonlResult {
  const sourceLabel = opts.sourceLabel ?? "jsonl";
  const runs: Run[] = [];
  const versionSet = new Set<number>();
  const warnings: MigrationWarning[] = [];
  const errors: string[] = [];
  let migratedCount = 0;

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]?.trim() ?? "";
    if (!rawLine) continue;
    const lineNo = i + 1;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch (err) {
      const msg = `${sourceLabel}:${lineNo}: invalid JSON (${String(err)})`;
      if (opts.allowPartial) {
        errors.push(msg);
        continue;
      }
      throw new Error(msg, { cause: err });
    }

    try {
      const res = normalizeRunRecord(parsed, {
        line: lineNo,
        sourceLabel,
        strict: opts.strict,
      });
      runs.push(res.run);
      versionSet.add(res.sourceVersion);
      if (res.migrated) migratedCount++;
      warnings.push(...res.warnings);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (opts.allowPartial) {
        errors.push(msg);
        continue;
      }
      throw err;
    }
  }

  return {
    runs,
    detectedVersions: [...versionSet].toSorted((a, b) => a - b),
    migratedCount,
    warnings,
    errors,
  };
}

export function validateSavedRunsJsonl(
  content: string,
  sourceLabel = "jsonl",
): ParsedJsonlResult & { valid: boolean } {
  const parsed = parseAndMigrateJsonl(content, {
    sourceLabel,
    strict: false,
    allowPartial: true,
  });

  const errors = [...parsed.errors];
  if (parsed.runs.length === 0 && errors.length === 0) {
    errors.push(`${sourceLabel}: file has 0 runs`);
  }
  for (let i = 0; i < parsed.runs.length; i++) {
    const run = parsed.runs[i];
    if (run?.ok && !run.answer) {
      errors.push(`${sourceLabel}: run #${i + 1} has ok=true but no answer`);
    }
  }

  return {
    ...parsed,
    errors,
    valid: errors.length === 0,
  };
}

export function serializeRunsJsonl(runs: Run[]): string {
  return (
    runs
      .map((run) =>
        JSON.stringify({
          schemaVersion: CURRENT_RUN_SCHEMA_VERSION,
          ...run,
        }),
      )
      .join("\n") + (runs.length > 0 ? "\n" : "")
  );
}
