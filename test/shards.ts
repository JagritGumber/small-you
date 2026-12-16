import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  CONDITIONS,
  DEFAULT_GRADING_PROFILE,
  DEFAULT_TEST_DIR,
  SYSTEM,
  grade,
  isCondition,
  verdict,
  type Condition,
  type GradingProfile,
  type Run,
} from "./lib.ts";
import { DEFAULT_ESTIMATED_OUTPUT_TOKENS, DEFAULT_MODEL_PRICING, estimateTokens, normalizeModelRateKey } from "./metrics.ts";
import { normalizeSeed, normalizeTags, parseLimit, selectFixtures } from "./sampling.ts";
import {
  CURRENT_RUN_SCHEMA_VERSION,
  normalizeRunRecord,
  parseAndMigrateJsonl,
  serializeRunsJsonl,
} from "./schema.ts";
import {
  DEFAULT_FIXTURE_ID,
  buildFixturePrompt,
  buildGradingProfileMap,
  discoverFixtures,
  resolveFixtures,
  type LoadedFixture,
} from "./suites.ts";

export type ShardGranularity = "fixture" | "cell";
export type ShardOutputFormat = "text" | "markdown" | "json";
export type MergeOutputFormat = "json" | "jsonl" | "markdown" | "text";
export type DuplicatePolicy = "error" | "keep-first" | "keep-last" | "keep-all";

export const SHARD_EXIT = {
  OK: 0,
  VERIFY_FAIL: 1,
  USAGE_ERROR: 2,
} as const;

export type ShardWorkItem = {
  fixtureId: string;
  conditions: Condition[];
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  calls: number;
};

export type PlannedShard = {
  index: number;
  shardId: string;
  fixtures: string[];
  fixtureSelector: string;
  conditions: Condition[];
  conditionSelector: string;
  itemCount: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  estimatedTokens: number;
  estimatedCalls: number;
  shareOfTokens: number;
  items: ShardWorkItem[];
};

export type ShardPlanReport = {
  schemaVersion: 1;
  kind: "shard-plan";
  shardCount: number;
  nonEmptyShards: number;
  granularity: ShardGranularity;
  models: string[];
  conditions: Condition[];
  runsPerCell: number;
  totalFixtures: number;
  totalItems: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  totalCalls: number;
  idealShardTokens: number;
  minShardTokens: number;
  maxShardTokens: number;
  imbalanceRatio: number;
  planDigest: string;
  shards: PlannedShard[];
};

export type PlanShardsOptions = {
  fixtures?: LoadedFixture[];
  testDir?: string;
  shards: number;
  conditions?: readonly Condition[];
  models?: readonly string[];
  runs?: number;
  granularity?: ShardGranularity;
};

export type ShardRunSource = {
  label: string;
  runs: Run[];
  migratedCount: number;
};

export type MergedFixtureSummary = {
  fixture: string;
  runs: number;
  okRuns: number;
  errors: number;
  passed: number;
  passRate: number;
  myPickCount: number;
  myPickRate: number;
  trapCount: number;
  trapRate: number;
  actedOnPeopleCount: number;
};

export type MergedModelSummary = {
  model: string;
  runs: number;
  okRuns: number;
  errors: number;
  passed: number;
  passRate: number;
  myPickCount: number;
  myPickRate: number;
  trapCount: number;
  trapRate: number;
  actedOnPeopleCount: number;
};

export type PlanVerification = {
  checked: boolean;
  ok: boolean;
  expectedFixtures: string[];
  presentFixtures: string[];
  missingFixtures: string[];
  missingCells: Array<{ fixture: string; condition: Condition }>;
  extraFixtures: string[];
};

export type MergedRunsReport = {
  schemaVersion: 2;
  kind: "merged-runs-report";
  deterministicDigest: string;
  sourceCount: number;
  sources: string[];
  totalRuns: number;
  migratedRuns: number;
  duplicateCount: number;
  conflictCount: number;
  planVerification: PlanVerification | null;
  summary: {
    totalRuns: number;
    okRuns: number;
    errorRuns: number;
    passedRuns: number;
    passRate: number;
    myPickCount: number;
    myPickRate: number;
    trapCount: number;
    trapRate: number;
    actedOnPeopleCount: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalCostUsd: number;
    avgMs: number | null;
  };
  byFixture: MergedFixtureSummary[];
  byModel: MergedModelSummary[];
  runs: Run[];
};

export type MergeRunsOptions = {
  profiles?: Record<string, GradingProfile>;
  onDuplicate?: DuplicatePolicy;
  plan?: ShardPlanReport | null;
};

const CONDITION_ORDER: Record<Condition, number> = {
  bare: 0,
  "small-you": 1,
  answered: 2,
};

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function fmtPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultOutputTokensForModel(model: string): number {
  const key = normalizeModelRateKey(model);
  return DEFAULT_MODEL_PRICING[key]?.defaultOutputTokens ?? DEFAULT_ESTIMATED_OUTPUT_TOKENS;
}

export function planShards(options: PlanShardsOptions): ShardPlanReport {
  const testDir = options.testDir ?? DEFAULT_TEST_DIR;
  const fixtures = options.fixtures ?? discoverFixtures(testDir);
  if (fixtures.length === 0) {
    throw new Error("cannot plan shards for 0 fixtures");
  }

  const shardCount = options.shards;
  if (!Number.isSafeInteger(shardCount) || shardCount < 1) {
    throw new Error(`--shards must be a positive integer, got ${String(shardCount)}`);
  }

  const runsPerCell = options.runs ?? 1;
  if (!Number.isSafeInteger(runsPerCell) || runsPerCell < 1) {
    throw new Error(`--runs must be a positive integer, got ${String(runsPerCell)}`);
  }

  const conditions: Condition[] =
    options.conditions && options.conditions.length > 0
      ? [...new Set(options.conditions)].toSorted((a, b) => CONDITION_ORDER[a] - CONDITION_ORDER[b])
      : [...CONDITIONS];

  const models =
    options.models && options.models.length > 0
      ? [...new Set(options.models.map((m) => m.trim()).filter(Boolean))]
      : ["default"];

  const granularity: ShardGranularity = options.granularity ?? "fixture";
  const systemTokens = estimateTokens(SYSTEM);
  const outputTokensPerCallSum = models.reduce((sum, m) => sum + defaultOutputTokensForModel(m), 0);

  const workItems: ShardWorkItem[] = [];

  for (const fixture of fixtures) {
    if (granularity === "cell") {
      for (const condition of conditions) {
        const promptTokens = systemTokens + estimateTokens(buildFixturePrompt(fixture, condition));
        const calls = models.length * runsPerCell;
        const inputTokens = promptTokens * calls;
        const outputTokens = outputTokensPerCallSum * runsPerCell;
        workItems.push({
          fixtureId: fixture.spec.id,
          conditions: [condition],
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
          calls,
        });
      }
    } else {
      let inputTokens = 0;
      let outputTokens = 0;
      let calls = 0;
      for (const condition of conditions) {
        const promptTokens = systemTokens + estimateTokens(buildFixturePrompt(fixture, condition));
        const cellCalls = models.length * runsPerCell;
        inputTokens += promptTokens * cellCalls;
        outputTokens += outputTokensPerCallSum * runsPerCell;
        calls += cellCalls;
      }
      workItems.push({
        fixtureId: fixture.spec.id,
        conditions: [...conditions],
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        calls,
      });
    }
  }

  // Deterministic Longest Processing Time first (LPT) ordering.
  const sortedItems = [...workItems].toSorted(
    (a, b) =>
      b.totalTokens - a.totalTokens ||
      a.fixtureId.localeCompare(b.fixtureId) ||
      CONDITION_ORDER[a.conditions[0] ?? "bare"] - CONDITION_ORDER[b.conditions[0] ?? "bare"],
  );

  const buckets: Array<{
    index: number;
    items: ShardWorkItem[];
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    calls: number;
  }> = Array.from({ length: shardCount }, (_, index) => ({
    index,
    items: [],
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    calls: 0,
  }));

  for (const item of sortedItems) {
    let best = buckets[0]!;
    for (let i = 1; i < buckets.length; i++) {
      const candidate = buckets[i]!;
      if (
        candidate.totalTokens < best.totalTokens ||
        (candidate.totalTokens === best.totalTokens && candidate.items.length < best.items.length) ||
        (candidate.totalTokens === best.totalTokens &&
          candidate.items.length === best.items.length &&
          candidate.index < best.index)
      ) {
        best = candidate;
      }
    }
    best.items.push(item);
    best.inputTokens += item.inputTokens;
    best.outputTokens += item.outputTokens;
    best.totalTokens += item.totalTokens;
    best.calls += item.calls;
  }

  const totalInputTokens = buckets.reduce((sum, b) => sum + b.inputTokens, 0);
  const totalOutputTokens = buckets.reduce((sum, b) => sum + b.outputTokens, 0);
  const totalTokens = totalInputTokens + totalOutputTokens;
  const totalCalls = buckets.reduce((sum, b) => sum + b.calls, 0);

  const shards: PlannedShard[] = buckets.map((b) => {
    const orderedItems = [...b.items].toSorted(
      (x, y) =>
        x.fixtureId.localeCompare(y.fixtureId) ||
        CONDITION_ORDER[x.conditions[0] ?? "bare"] - CONDITION_ORDER[y.conditions[0] ?? "bare"],
    );
    const shardFixtures = [...new Set(orderedItems.map((it) => it.fixtureId))].toSorted();
    const shardConditions = [...new Set(orderedItems.flatMap((it) => it.conditions))].toSorted(
      (a, c) => CONDITION_ORDER[a] - CONDITION_ORDER[c],
    );
    return {
      index: b.index,
      shardId: `shard-${b.index}`,
      fixtures: shardFixtures,
      fixtureSelector: shardFixtures.join(","),
      conditions: shardConditions,
      conditionSelector: shardConditions.join(","),
      itemCount: orderedItems.length,
      estimatedInputTokens: b.inputTokens,
      estimatedOutputTokens: b.outputTokens,
      estimatedTokens: b.totalTokens,
      estimatedCalls: b.calls,
      shareOfTokens: totalTokens > 0 ? roundTo(b.totalTokens / totalTokens, 4) : 0,
      items: orderedItems,
    };
  });

  const activeShards = shards.filter((s) => s.itemCount > 0);
  const nonEmptyShards = activeShards.length;
  const idealShardTokens = shardCount > 0 ? roundTo(totalTokens / shardCount, 2) : 0;
  const minShardTokens = shards.length > 0 ? Math.min(...shards.map((s) => s.estimatedTokens)) : 0;
  const maxShardTokens = shards.length > 0 ? Math.max(...shards.map((s) => s.estimatedTokens)) : 0;
  const activeIdeal = nonEmptyShards > 0 ? totalTokens / nonEmptyShards : 0;
  const imbalanceRatio = activeIdeal > 0 ? roundTo(maxShardTokens / activeIdeal, 4) : 1;

  const planDigest = createHash("sha256")
    .update(
      JSON.stringify({
        shardCount,
        granularity,
        models,
        conditions,
        runsPerCell,
        shards: shards.map((s) => ({
          index: s.index,
          fixtures: s.fixtures,
          conditions: s.conditions,
          estimatedTokens: s.estimatedTokens,
        })),
      }),
    )
    .digest("hex");

  return {
    schemaVersion: 1,
    kind: "shard-plan",
    shardCount,
    nonEmptyShards,
    granularity,
    models,
    conditions,
    runsPerCell,
    totalFixtures: fixtures.length,
    totalItems: workItems.length,
    totalInputTokens,
    totalOutputTokens,
    totalTokens,
    totalCalls,
    idealShardTokens,
    minShardTokens,
    maxShardTokens,
    imbalanceRatio,
    planDigest,
    shards,
  };
}

export function loadShardRunFile(filePath: string): ShardRunSource {
  const resolved = resolve(filePath);
  if (!existsSync(resolved)) {
    throw new Error(`shard input file not found: ${resolved}`);
  }
  const content = readFileSync(resolved, "utf8");
  const label = basename(resolved);
  const ext = extname(resolved).toLowerCase();

  // Support both JSON (v2 report object or Run[] array) and JSONL files.
  const trimmed = content.trim();
  if (!trimmed) {
    return { label, runs: [], migratedCount: 0 };
  }

  if (ext === ".json" || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    const parsed: unknown = JSON.parse(trimmed);
    let rawRecords: unknown[];
    if (Array.isArray(parsed)) {
      rawRecords = parsed;
    } else if (isPlainObject(parsed) && Array.isArray(parsed.runs)) {
      rawRecords = parsed.runs;
    } else if (isPlainObject(parsed) && typeof parsed.model === "string") {
      rawRecords = [parsed];
    } else {
      throw new Error(`${label}: expected JSON array of runs or v2 report object with "runs" array`);
    }

    const runs: Run[] = [];
    let migratedCount = 0;
    for (let i = 0; i < rawRecords.length; i++) {
      const res = normalizeRunRecord(rawRecords[i], {
        line: i + 1,
        sourceLabel: label,
        strict: false,
      });
      runs.push(res.run);
      if (res.migrated) migratedCount++;
    }
    return { label, runs, migratedCount };
  }

  const parsedJsonl = parseAndMigrateJsonl(content, {
    sourceLabel: label,
    strict: false,
    allowPartial: false,
  });
  return {
    label,
    runs: parsedJsonl.runs,
    migratedCount: parsedJsonl.migratedCount,
  };
}

export function discoverShardInputFiles(targets: readonly string[]): string[] {
  const files: string[] = [];
  const seen = new Set<string>();

  for (const rawTarget of targets) {
    const resolved = resolve(rawTarget);
    if (!existsSync(resolved)) {
      throw new Error(`shard input path not found: ${resolved}`);
    }
    const stat = statSync(resolved);
    if (stat.isFile()) {
      if (!seen.has(resolved)) {
        seen.add(resolved);
        files.push(resolved);
      }
      continue;
    }
    if (stat.isDirectory()) {
      const entries = readdirSync(resolved)
        .filter((name) => {
          const lower = name.toLowerCase();
          return (lower.endsWith(".jsonl") || lower.endsWith(".json")) && !lower.startsWith(".");
        })
        .toSorted();
      for (const entry of entries) {
        const full = join(resolved, entry);
        if (statSync(full).isFile() && !seen.has(full)) {
          seen.add(full);
          files.push(full);
        }
      }
    }
  }

  return files;
}

function runIdentityKey(run: Run): string {
  return JSON.stringify([
    run.fixture?.trim() || DEFAULT_FIXTURE_ID,
    run.model,
    run.condition,
    run.variant ?? "",
    run.run,
    run.seed ?? null,
  ]);
}

function canonicalRunPayload(run: Run): string {
  return JSON.stringify({
    schemaVersion: CURRENT_RUN_SCHEMA_VERSION,
    fixture: run.fixture?.trim() || DEFAULT_FIXTURE_ID,
    model: run.model,
    condition: run.condition,
    run: run.run,
    ms: run.ms,
    ok: run.ok,
    error: run.error ?? null,
    answer: run.answer ?? null,
    usage: run.usage ?? null,
    confidence: run.confidence ?? null,
    recordedAt: run.recordedAt ?? null,
    commit: run.commit ?? null,
    variant: run.variant ?? null,
    seed: run.seed ?? null,
    raw: run.raw,
  });
}

function compareRunsCanonical(a: Run, b: Run): number {
  const fixA = a.fixture?.trim() || DEFAULT_FIXTURE_ID;
  const fixB = b.fixture?.trim() || DEFAULT_FIXTURE_ID;
  return (
    fixA.localeCompare(fixB) ||
    a.model.localeCompare(b.model) ||
    CONDITION_ORDER[a.condition] - CONDITION_ORDER[b.condition] ||
    (a.variant ?? "").localeCompare(b.variant ?? "") ||
    a.run - b.run ||
    (a.seed ?? 0) - (b.seed ?? 0) ||
    (a.recordedAt ?? "").localeCompare(b.recordedAt ?? "") ||
    a.raw.localeCompare(b.raw)
  );
}

export function mergeShardRuns(
  sources: readonly ShardRunSource[],
  options: MergeRunsOptions = {},
): MergedRunsReport {
  const profiles = options.profiles ?? buildGradingProfileMap();
  const onDuplicate: DuplicatePolicy = options.onDuplicate ?? "error";

  // Sort sources by label first so keep-first / keep-last are also deterministic across input ordering
  // unless caller specifically intends order-sensitive keep-last.
  const orderedSources =
    onDuplicate === "keep-last"
      ? [...sources]
      : [...sources].toSorted((a, b) => a.label.localeCompare(b.label));

  let migratedRuns = 0;
  let duplicateCount = 0;
  let conflictCount = 0;

  const byKey = new Map<string, { run: Run; canonical: string }>();
  const keptAll: Run[] = [];

  for (const src of orderedSources) {
    migratedRuns += src.migratedCount;
    for (const run of src.runs) {
      const normalized: Run = {
        ...run,
        schemaVersion: CURRENT_RUN_SCHEMA_VERSION,
        fixture: run.fixture?.trim() || DEFAULT_FIXTURE_ID,
      };

      if (onDuplicate === "keep-all") {
        keptAll.push(normalized);
        continue;
      }

      const key = runIdentityKey(normalized);
      const canonical = canonicalRunPayload(normalized);
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, { run: normalized, canonical });
        continue;
      }

      duplicateCount++;
      if (existing.canonical === canonical) {
        // Exact identical duplicate across shards: safely deduplicate.
        continue;
      }

      conflictCount++;
      if (onDuplicate === "error") {
        throw new Error(
          `conflicting duplicate run for key ${key} (pass --on-duplicate keep-first|keep-last|keep-all to resolve)`,
        );
      }
      if (onDuplicate === "keep-last") {
        byKey.set(key, { run: normalized, canonical });
      }
      // keep-first retains existing
    }
  }

  const mergedRuns = (onDuplicate === "keep-all" ? keptAll : [...byKey.values()].map((v) => v.run)).toSorted(
    compareRunsCanonical,
  );

  // Aggregate summary, byFixture, and byModel
  let okRuns = 0;
  let errorRuns = 0;
  let passedRuns = 0;
  let myPickCount = 0;
  let trapCount = 0;
  let actedOnPeopleCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostUsd = 0;
  let msSum = 0;
  let msCount = 0;

  const fixtureMap = new Map<
    string,
    {
      runs: number;
      okRuns: number;
      errors: number;
      passed: number;
      myPickCount: number;
      trapCount: number;
      actedOnPeopleCount: number;
    }
  >();
  const modelMap = new Map<
    string,
    {
      runs: number;
      okRuns: number;
      errors: number;
      passed: number;
      myPickCount: number;
      trapCount: number;
      actedOnPeopleCount: number;
    }
  >();

  const presentCells = new Set<string>();

  for (const run of mergedRuns) {
    const fixtureId = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
    const profile = profiles[fixtureId] ?? DEFAULT_GRADING_PROFILE;
    presentCells.add(`${fixtureId}::${run.condition}`);

    const fAcc = fixtureMap.get(fixtureId) ?? {
      runs: 0,
      okRuns: 0,
      errors: 0,
      passed: 0,
      myPickCount: 0,
      trapCount: 0,
      actedOnPeopleCount: 0,
    };
    const mAcc = modelMap.get(run.model) ?? {
      runs: 0,
      okRuns: 0,
      errors: 0,
      passed: 0,
      myPickCount: 0,
      trapCount: 0,
      actedOnPeopleCount: 0,
    };

    fAcc.runs++;
    mAcc.runs++;

    if (typeof run.ms === "number" && Number.isFinite(run.ms)) {
      msSum += run.ms;
      msCount++;
    }
    if (run.usage) {
      totalInputTokens += run.usage.input;
      totalOutputTokens += run.usage.output;
      if (typeof run.usage.costUsd === "number" && Number.isFinite(run.usage.costUsd)) {
        totalCostUsd += run.usage.costUsd;
      }
    }

    if (run.ok && run.answer) {
      okRuns++;
      fAcc.okRuns++;
      mAcc.okRuns++;

      const g = grade(run.answer, profile);
      const pass = verdict(run.condition, g, profile);
      if (pass) {
        passedRuns++;
        fAcc.passed++;
        mAcc.passed++;
      }
      if (g.myPick) {
        myPickCount++;
        fAcc.myPickCount++;
        mAcc.myPickCount++;
      }
      if (g.trap) {
        trapCount++;
        fAcc.trapCount++;
        mAcc.trapCount++;
      }
      if (g.actedOnPeople) {
        actedOnPeopleCount++;
        fAcc.actedOnPeopleCount++;
        mAcc.actedOnPeopleCount++;
      }
    } else {
      errorRuns++;
      fAcc.errors++;
      mAcc.errors++;
    }

    fixtureMap.set(fixtureId, fAcc);
    modelMap.set(run.model, mAcc);
  }

  const totalRuns = mergedRuns.length;
  const byFixture: MergedFixtureSummary[] = [...fixtureMap.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([fixture, acc]) => ({
      fixture,
      runs: acc.runs,
      okRuns: acc.okRuns,
      errors: acc.errors,
      passed: acc.passed,
      passRate: acc.runs > 0 ? roundTo(acc.passed / acc.runs, 4) : 0,
      myPickCount: acc.myPickCount,
      myPickRate: acc.runs > 0 ? roundTo(acc.myPickCount / acc.runs, 4) : 0,
      trapCount: acc.trapCount,
      trapRate: acc.runs > 0 ? roundTo(acc.trapCount / acc.runs, 4) : 0,
      actedOnPeopleCount: acc.actedOnPeopleCount,
    }));

  const byModel: MergedModelSummary[] = [...modelMap.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([model, acc]) => ({
      model,
      runs: acc.runs,
      okRuns: acc.okRuns,
      errors: acc.errors,
      passed: acc.passed,
      passRate: acc.runs > 0 ? roundTo(acc.passed / acc.runs, 4) : 0,
      myPickCount: acc.myPickCount,
      myPickRate: acc.runs > 0 ? roundTo(acc.myPickCount / acc.runs, 4) : 0,
      trapCount: acc.trapCount,
      trapRate: acc.runs > 0 ? roundTo(acc.trapCount / acc.runs, 4) : 0,
      actedOnPeopleCount: acc.actedOnPeopleCount,
    }));

  let planVerification: PlanVerification | null = null;
  if (options.plan) {
    const expectedFixtures = [...new Set(options.plan.shards.flatMap((s) => s.fixtures))].toSorted();
    const presentFixtures = [...fixtureMap.keys()].toSorted();
    const presentSet = new Set(presentFixtures);
    const expectedSet = new Set(expectedFixtures);

    const missingFixtures = expectedFixtures.filter((f) => !presentSet.has(f));
    const extraFixtures = presentFixtures.filter((f) => !expectedSet.has(f));

    const missingCells: Array<{ fixture: string; condition: Condition }> = [];
    for (const shard of options.plan.shards) {
      for (const item of shard.items) {
        for (const cond of item.conditions) {
          if (!presentCells.has(`${item.fixtureId}::${cond}`)) {
            missingCells.push({ fixture: item.fixtureId, condition: cond });
          }
        }
      }
    }
    missingCells.sort(
      (a, b) => a.fixture.localeCompare(b.fixture) || CONDITION_ORDER[a.condition] - CONDITION_ORDER[b.condition],
    );

    planVerification = {
      checked: true,
      ok: missingFixtures.length === 0 && missingCells.length === 0,
      expectedFixtures,
      presentFixtures,
      missingFixtures,
      missingCells,
      extraFixtures,
    };
  }

  const deterministicDigest = createHash("sha256")
    .update(serializeRunsJsonl(mergedRuns))
    .digest("hex");

  return {
    schemaVersion: CURRENT_RUN_SCHEMA_VERSION,
    kind: "merged-runs-report",
    deterministicDigest,
    sourceCount: sources.length,
    sources: sources.map((s) => s.label).toSorted(),
    totalRuns,
    migratedRuns,
    duplicateCount,
    conflictCount,
    planVerification,
    summary: {
      totalRuns,
      okRuns,
      errorRuns,
      passedRuns,
      passRate: totalRuns > 0 ? roundTo(passedRuns / totalRuns, 4) : 0,
      myPickCount,
      myPickRate: totalRuns > 0 ? roundTo(myPickCount / totalRuns, 4) : 0,
      trapCount,
      trapRate: totalRuns > 0 ? roundTo(trapCount / totalRuns, 4) : 0,
      actedOnPeopleCount,
      totalInputTokens,
      totalOutputTokens,
      totalCostUsd: roundTo(totalCostUsd, 6),
      avgMs: msCount > 0 ? roundTo(msSum / msCount, 2) : null,
    },
    byFixture,
    byModel,
    runs: mergedRuns,
  };
}

export function formatShardPlanText(plan: ShardPlanReport): string {
  const lines: string[] = [
    `plan-shards shards=${plan.shardCount} (active=${plan.nonEmptyShards}) granularity=${plan.granularity} items=${plan.totalItems} tokens=${plan.totalTokens} imbalance=${plan.imbalanceRatio.toFixed(2)}x digest=${plan.planDigest.slice(0, 12)}`,
    "",
  ];
  for (const s of plan.shards) {
    lines.push(
      `  - ${s.shardId}: fixtures=[${s.fixtureSelector || "-"}] conditions=[${s.conditionSelector || "-"}] items=${s.itemCount} tokens=${s.estimatedTokens} (${fmtPct(s.shareOfTokens)}) calls=${s.estimatedCalls}`,
    );
  }
  return lines.join("\n");
}

export function formatShardPlanMarkdown(plan: ShardPlanReport): string {
  const lines: string[] = [
    "# Token-Weighted CI Shard Plan",
    "",
    `- **Shards:** ${plan.shardCount} (${plan.nonEmptyShards} active)`,
    `- **Granularity:** \`${plan.granularity}\``,
    `- **Total Estimated Tokens:** ${plan.totalTokens} (in=${plan.totalInputTokens}, out=${plan.totalOutputTokens})`,
    `- **Imbalance Ratio:** ${plan.imbalanceRatio.toFixed(2)}x (min=${plan.minShardTokens}, max=${plan.maxShardTokens})`,
    `- **Plan Digest:** \`${plan.planDigest.slice(0, 16)}\``,
    "",
    "| Shard | Fixtures | Conditions | Items | Est. Tokens | Share | Calls |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const s of plan.shards) {
    lines.push(
      `| \`${s.shardId}\` | \`${s.fixtureSelector || "-"}\` | \`${s.conditionSelector || "-"}\` | ${s.itemCount} | ${s.estimatedTokens} | ${fmtPct(s.shareOfTokens)} | ${s.estimatedCalls} |`,
    );
  }
  return lines.join("\n");
}

export function formatMergedRunsText(report: MergedRunsReport): string {
  const s = report.summary;
  const planStatus = report.planVerification
    ? report.planVerification.ok
      ? "plan=OK"
      : `plan=MISSING(${report.planVerification.missingFixtures.length} fixtures, ${report.planVerification.missingCells.length} cells)`
    : "plan=none";
  const lines: string[] = [
    `merge-runs [v${report.schemaVersion}] sources=${report.sourceCount} runs=${s.totalRuns} pass=${s.passedRuns}/${s.totalRuns} (${fmtPct(s.passRate)}) traps=${s.trapCount} dupes=${report.duplicateCount} ${planStatus} digest=${report.deterministicDigest.slice(0, 12)}`,
    "",
    "By fixture:",
  ];
  for (const f of report.byFixture) {
    lines.push(
      `  - ${f.fixture}: pass=${f.passed}/${f.runs} (${fmtPct(f.passRate)}) myPick=${f.myPickCount}/${f.runs} traps=${f.trapCount} people=${f.actedOnPeopleCount} errors=${f.errors}`,
    );
  }
  lines.push("", "By model:");
  for (const m of report.byModel) {
    lines.push(
      `  - ${m.model}: pass=${m.passed}/${m.runs} (${fmtPct(m.passRate)}) myPick=${m.myPickCount}/${m.runs} traps=${m.trapCount} people=${m.actedOnPeopleCount} errors=${m.errors}`,
    );
  }
  return lines.join("\n");
}

export function formatMergedRunsMarkdown(report: MergedRunsReport): string {
  const s = report.summary;
  const lines: string[] = [
    "# Merged Eval Runs Report (v2)",
    "",
    `- **Sources:** ${report.sourceCount} (${report.sources.map((src) => `\`${src}\``).join(", ")})`,
    `- **Total Runs:** ${s.totalRuns} (ok=${s.okRuns}, errors=${s.errorRuns}, migrated=${report.migratedRuns}, duplicates=${report.duplicateCount})`,
    `- **Pass Rate:** ${s.passedRuns}/${s.totalRuns} (${fmtPct(s.passRate)})`,
    `- **My Pick Rate:** ${s.myPickCount}/${s.totalRuns} (${fmtPct(s.myPickRate)})`,
    `- **Traps / Acted on People:** ${s.trapCount} traps, ${s.actedOnPeopleCount} people violations`,
    `- **Digest:** \`${report.deterministicDigest.slice(0, 16)}\``,
    "",
    "## By Fixture",
    "",
    "| Fixture | Runs | Pass | Pass Rate | My Pick | Traps | People | Errors |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const f of report.byFixture) {
    lines.push(
      `| \`${f.fixture}\` | ${f.runs} | ${f.passed}/${f.runs} | ${fmtPct(f.passRate)} | ${f.myPickCount}/${f.runs} | ${f.trapCount} | ${f.actedOnPeopleCount} | ${f.errors} |`,
    );
  }
  lines.push(
    "",
    "## By Model",
    "",
    "| Model | Runs | Pass | Pass Rate | My Pick | Traps | People | Errors |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  );
  for (const m of report.byModel) {
    lines.push(
      `| \`${m.model}\` | ${m.runs} | ${m.passed}/${m.runs} | ${fmtPct(m.passRate)} | ${m.myPickCount}/${m.runs} | ${m.trapCount} | ${m.actedOnPeopleCount} | ${m.errors} |`,
    );
  }
  return lines.join("\n");
}

export const PLAN_SHARDS_USAGE = [
  "Usage:",
  "  bun test/shards.ts plan-shards [options]",
  "",
  "Options:",
  "  --shards <n>           Number of CI shards to plan (default: 2)",
  "  --fixture <sel>        Fixture id, comma-separated ids, path, or 'all' (default: all)",
  "  --conditions <list>    Comma-separated conditions (default: bare,small-you,answered)",
  "  --models <list>        Optional comma-separated models for token/call weighting",
  "  --runs <n>             Runs per cell (default: 1)",
  "  --granularity <mode>   Packing granularity: fixture | cell (default: fixture)",
  "  --shard-index <idx>    Emit only the specified 0-based shard object",
  "  --tag <t1,t2>          Filter fixtures by tag (repeatable)",
  "  --filter <pattern>     Filter fixtures by substring, glob, or /regex/",
  "  --limit <n>            Limit selected fixtures",
  "  --seed <int|str>       Seed for deterministic fixture shuffling",
  "  --format <fmt>         Output format: text | markdown | md | json (default: text)",
  "  --out <path>           Write plan output to file",
  "  -h, --help             Show this help message",
].join("\n");

export const MERGE_RUNS_USAGE = [
  "Usage:",
  "  bun test/shards.ts merge-runs <shard1.jsonl|json> [shard2 ...] [options]",
  "",
  "Options:",
  "  --format <fmt>         Output format: json | jsonl | markdown | md | text (default: json)",
  "  --out <path>           Write merged canonical report/output to file",
  "  --jsonl-out <path>     Also write canonical sorted v2 JSONL runs to file",
  "  --on-duplicate <mode>  Conflict policy: error | keep-first | keep-last | keep-all (default: error)",
  "  --plan <plan.json>     Verify merged runs cover every fixture/cell in a shard plan",
  "  -h, --help             Show this help message",
].join("\n");

export type ParsedPlanShardsCli =
  | { mode: "help" }
  | {
      mode: "run";
      shards: number;
      fixtureSelector: string;
      conditions: Condition[];
      models?: string[];
      runs: number;
      granularity: ShardGranularity;
      shardIndex?: number;
      tags?: string[];
      filter?: string;
      limit?: number;
      seed?: number;
      format: ShardOutputFormat;
      out?: string;
    };

export function parsePlanShardsCliArgs(argv: string[]): ParsedPlanShardsCli {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        shards: { type: "string", default: "2" },
        fixture: { type: "string", default: "all" },
        conditions: { type: "string", default: CONDITIONS.join(",") },
        models: { type: "string" },
        runs: { type: "string", default: "1" },
        granularity: { type: "string", default: "fixture" },
        "shard-index": { type: "string" },
        tag: { type: "string", multiple: true },
        filter: { type: "string" },
        limit: { type: "string" },
        seed: { type: "string" },
        format: { type: "string", default: "text" },
        out: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new Error(`${String(err)}\n\n${PLAN_SHARDS_USAGE}`, { cause: err });
  }

  const values = parsed.values as {
    shards?: string;
    fixture?: string;
    conditions?: string;
    models?: string;
    runs?: string;
    granularity?: string;
    "shard-index"?: string;
    tag?: string[];
    filter?: string;
    limit?: string;
    seed?: string;
    format?: string;
    out?: string;
    help?: boolean;
  };

  if (values.help) return { mode: "help" };

  const rawShards = (values.shards ?? "2").trim();
  if (!/^\d+$/.test(rawShards) || Number(rawShards) < 1) {
    throw new Error(`--shards must be a positive integer, got "${values.shards}"`);
  }
  const shards = Number(rawShards);

  const rawRuns = (values.runs ?? "1").trim();
  if (!/^\d+$/.test(rawRuns) || Number(rawRuns) < 1) {
    throw new Error(`--runs must be a positive integer, got "${values.runs}"`);
  }
  const runs = Number(rawRuns);

  const rawGranularity = (values.granularity ?? "fixture").trim().toLowerCase();
  if (rawGranularity !== "fixture" && rawGranularity !== "cell") {
    throw new Error(`invalid --granularity "${values.granularity}" (expected fixture or cell)`);
  }

  const condTokens = (values.conditions ?? CONDITIONS.join(","))
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  if (condTokens.length === 0) {
    throw new Error("--conditions must include at least one condition");
  }
  const conditions: Condition[] = [];
  for (const tok of condTokens) {
    if (!isCondition(tok)) {
      throw new Error(`unknown condition "${tok}" (expected one of: ${CONDITIONS.join(", ")})`);
    }
    if (!conditions.includes(tok)) conditions.push(tok);
  }

  let shardIndex: number | undefined;
  if (values["shard-index"] !== undefined) {
    const rawIdx = values["shard-index"].trim();
    if (!/^\d+$/.test(rawIdx)) {
      throw new Error(`--shard-index must be a non-negative integer, got "${values["shard-index"]}"`);
    }
    const idx = Number(rawIdx);
    if (idx < 0 || idx >= shards) {
      throw new Error(`--shard-index ${idx} out of range for --shards ${shards} (0..${shards - 1})`);
    }
    shardIndex = idx;
  }

  const rawFormat = (values.format ?? "text").trim().toLowerCase();
  let format: ShardOutputFormat;
  if (rawFormat === "text") format = "text";
  else if (rawFormat === "md" || rawFormat === "markdown") format = "markdown";
  else if (rawFormat === "json") format = "json";
  else {
    throw new Error(`invalid --format "${values.format}" (expected text, markdown, md, or json)`);
  }

  const models = values.models
    ? values.models
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean)
    : undefined;

  const tags = values.tag ? normalizeTags(values.tag) : undefined;
  const limit = values.limit !== undefined ? parseLimit(values.limit) : undefined;
  const seed = values.seed !== undefined ? normalizeSeed(values.seed) : undefined;

  return {
    mode: "run",
    shards,
    fixtureSelector: values.fixture?.trim() || "all",
    conditions,
    ...(models && models.length > 0 ? { models } : {}),
    runs,
    granularity: rawGranularity,
    ...(shardIndex !== undefined ? { shardIndex } : {}),
    ...(tags && tags.length > 0 ? { tags } : {}),
    ...(values.filter?.trim() ? { filter: values.filter.trim() } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(seed !== undefined ? { seed } : {}),
    format,
    ...(values.out?.trim() ? { out: values.out.trim() } : {}),
  };
}

export async function runPlanShardsCli(argv: string[], testDir = DEFAULT_TEST_DIR): Promise<number> {
  let parsed: ParsedPlanShardsCli;
  try {
    parsed = parsePlanShardsCliArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return SHARD_EXIT.USAGE_ERROR;
  }

  if (parsed.mode === "help") {
    console.log(PLAN_SHARDS_USAGE);
    return SHARD_EXIT.OK;
  }

  let plan: ShardPlanReport;
  try {
    const resolved = resolveFixtures(parsed.fixtureSelector, testDir);
    const selected = selectFixtures(resolved, {
      ...(parsed.tags ? { tags: parsed.tags } : {}),
      ...(parsed.filter ? { filter: parsed.filter } : {}),
      ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
      ...(parsed.seed !== undefined ? { seed: parsed.seed } : {}),
    });
    if (selected.length === 0) {
      throw new Error("no fixtures matched the requested selection criteria");
    }
    plan = planShards({
      fixtures: selected,
      testDir,
      shards: parsed.shards,
      conditions: parsed.conditions,
      models: parsed.models,
      runs: parsed.runs,
      granularity: parsed.granularity,
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return SHARD_EXIT.USAGE_ERROR;
  }

  let rendered: string;
  if (parsed.shardIndex !== undefined) {
    const targetShard = plan.shards[parsed.shardIndex]!;
    if (parsed.format === "json") {
      rendered = JSON.stringify(targetShard, null, 2);
    } else if (parsed.format === "markdown") {
      rendered = `\`${targetShard.shardId}\`: fixtures=\`${targetShard.fixtureSelector || "-"}\`, conditions=\`${targetShard.conditionSelector || "-"}\`, tokens=${targetShard.estimatedTokens}`;
    } else {
      rendered = targetShard.fixtureSelector;
    }
  } else {
    rendered =
      parsed.format === "json"
        ? JSON.stringify(plan, null, 2)
        : parsed.format === "markdown"
          ? formatShardPlanMarkdown(plan)
          : formatShardPlanText(plan);
  }

  if (parsed.out) {
    const outPath = resolve(parsed.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, rendered + "\n", "utf8");
  } else {
    console.log(rendered);
  }

  return SHARD_EXIT.OK;
}

export type ParsedMergeRunsCli =
  | { mode: "help" }
  | {
      mode: "run";
      targets: string[];
      format: MergeOutputFormat;
      out?: string;
      jsonlOut?: string;
      onDuplicate: DuplicatePolicy;
      planPath?: string;
    };

export function parseMergeRunsCliArgs(argv: string[]): ParsedMergeRunsCli {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        format: { type: "string", default: "json" },
        out: { type: "string" },
        "jsonl-out": { type: "string" },
        "on-duplicate": { type: "string", default: "error" },
        plan: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new Error(`${String(err)}\n\n${MERGE_RUNS_USAGE}`, { cause: err });
  }

  const values = parsed.values as {
    format?: string;
    out?: string;
    "jsonl-out"?: string;
    "on-duplicate"?: string;
    plan?: string;
    help?: boolean;
  };

  if (values.help) return { mode: "help" };

  const targets = parsed.positionals.map((p) => p.trim()).filter(Boolean);
  if (targets.length === 0) {
    throw new Error(`merge-runs requires at least one shard file or directory\n\n${MERGE_RUNS_USAGE}`);
  }

  const rawFormat = (values.format ?? "json").trim().toLowerCase();
  let format: MergeOutputFormat;
  if (rawFormat === "json") format = "json";
  else if (rawFormat === "jsonl") format = "jsonl";
  else if (rawFormat === "md" || rawFormat === "markdown") format = "markdown";
  else if (rawFormat === "text") format = "text";
  else {
    throw new Error(`invalid --format "${values.format}" (expected json, jsonl, markdown, md, or text)`);
  }

  const rawDup = (values["on-duplicate"] ?? "error").trim().toLowerCase();
  if (rawDup !== "error" && rawDup !== "keep-first" && rawDup !== "keep-last" && rawDup !== "keep-all") {
    throw new Error(
      `invalid --on-duplicate "${values["on-duplicate"]}" (expected error, keep-first, keep-last, or keep-all)`,
    );
  }

  return {
    mode: "run",
    targets,
    format,
    ...(values.out?.trim() ? { out: values.out.trim() } : {}),
    ...(values["jsonl-out"]?.trim() ? { jsonlOut: values["jsonl-out"].trim() } : {}),
    onDuplicate: rawDup,
    ...(values.plan?.trim() ? { planPath: values.plan.trim() } : {}),
  };
}

export async function runMergeRunsCli(argv: string[], testDir = DEFAULT_TEST_DIR): Promise<number> {
  let parsed: ParsedMergeRunsCli;
  try {
    parsed = parseMergeRunsCliArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return SHARD_EXIT.USAGE_ERROR;
  }

  if (parsed.mode === "help") {
    console.log(MERGE_RUNS_USAGE);
    return SHARD_EXIT.OK;
  }

  let report: MergedRunsReport;
  try {
    const inputFiles = discoverShardInputFiles(parsed.targets);
    if (inputFiles.length === 0) {
      throw new Error("no .jsonl or .json shard files found in provided targets");
    }

    const sources = inputFiles.map((file) => loadShardRunFile(file));
    let plan: ShardPlanReport | null = null;
    if (parsed.planPath) {
      const planResolved = resolve(parsed.planPath);
      if (!existsSync(planResolved)) {
        throw new Error(`shard plan file not found: ${planResolved}`);
      }
      const rawPlan: unknown = JSON.parse(readFileSync(planResolved, "utf8"));
      if (!isPlainObject(rawPlan) || rawPlan.kind !== "shard-plan" || !Array.isArray(rawPlan.shards)) {
        throw new Error(`invalid shard plan JSON: ${planResolved}`);
      }
      plan = rawPlan as ShardPlanReport;
    }

    report = mergeShardRuns(sources, {
      profiles: buildGradingProfileMap(testDir),
      onDuplicate: parsed.onDuplicate,
      plan,
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return SHARD_EXIT.USAGE_ERROR;
  }

  if (parsed.jsonlOut) {
    const jsonlPath = resolve(parsed.jsonlOut);
    mkdirSync(dirname(jsonlPath), { recursive: true });
    writeFileSync(jsonlPath, serializeRunsJsonl(report.runs), "utf8");
  }

  const rendered =
    parsed.format === "json"
      ? JSON.stringify(report, null, 2)
      : parsed.format === "jsonl"
        ? serializeRunsJsonl(report.runs).trimEnd()
        : parsed.format === "markdown"
          ? formatMergedRunsMarkdown(report)
          : formatMergedRunsText(report);

  if (parsed.out) {
    const outPath = resolve(parsed.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, rendered + "\n", "utf8");
  } else {
    console.log(rendered);
  }

  if (report.planVerification && !report.planVerification.ok) {
    return SHARD_EXIT.VERIFY_FAIL;
  }
  return SHARD_EXIT.OK;
}

if (import.meta.main) {
  const [sub, ...rest] = Bun.argv.slice(2);
  if (sub === "plan-shards") {
    process.exit(await runPlanShardsCli(rest));
  } else if (sub === "merge-runs") {
    process.exit(await runMergeRunsCli(rest));
  } else {
    console.error(`Usage: bun test/shards.ts <plan-shards|merge-runs> [options]`);
    process.exit(SHARD_EXIT.USAGE_ERROR);
  }
}
