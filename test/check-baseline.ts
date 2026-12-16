#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { classifyTrapCategories, TRAP_CATEGORIES, type TrapCategory } from "./diff-prompts.ts";
import {
  CONDITIONS,
  DEFAULT_GRADING_PROFILE,
  DEFAULT_TEST_DIR,
  grade,
  isCondition,
  verdict,
  type Condition,
  type GradingProfile,
  type Run,
} from "./lib.ts";
import { parseRunArtifactContent } from "./pack-runs.ts";
import { compileFilterMatcher } from "./sampling.ts";
import { buildGradingProfileMap, DEFAULT_FIXTURE_ID } from "./suites.ts";

export type CheckBaselineOutputFormat = "text" | "markdown" | "json";

export const CHECK_BASELINE_EXIT = {
  PASS: 0,
  FAIL: 1,
  USAGE_ERROR: 2,
} as const;

export type BucketMetrics = {
  runs: number;
  gradedRuns: number;
  errors: number;
  errorRate: number;
  passed: number;
  passRate: number;
  myPickCount: number;
  myPickRate: number;
  trapCount: number;
  trapFreeRate: number;
  peopleViolations: number;
  peopleSafeRate: number;
};

export type TrapCategoryBaselineMetrics = {
  category: TrapCategory;
  evaluated: number;
  avoided: number;
  missed: number;
  avoidanceRate: number;
};

export type BaselineTolerancePolicy = {
  floors: {
    overallPassRate: number | null;
    overallTrapFreeRate: number | null;
    overallPeopleSafeRate: number | null;
    byFixture: Record<string, number>;
    byCondition: Partial<Record<Condition, number>>;
    byTrapCategory: Partial<Record<TrapCategory, number>>;
  };
  budgets: {
    maxOverallPassDrop: number;
    maxOverallTrapFreeDrop: number;
    maxOverallPeopleSafeDrop: number;
    maxErrorRateIncrease: number;
    maxFixturePassDrop: number;
    maxConditionPassDrop: number;
    maxTrapCategoryDrop: number;
    byFixture: Record<string, number>;
    byCondition: Partial<Record<Condition, number>>;
    byTrapCategory: Partial<Record<TrapCategory, number>>;
    failOnMissingCategory: boolean;
  };
};

export type PinnedBaselineSnapshot = {
  schemaVersion: 1;
  name: string;
  source: string;
  overall: BucketMetrics;
  byFixture: Record<string, BucketMetrics>;
  byCondition: Partial<Record<Condition, BucketMetrics>>;
  byTrapCategory: Partial<Record<TrapCategory, TrapCategoryBaselineMetrics>>;
  policy: BaselineTolerancePolicy;
};

export type BaselineViolationCode =
  | "OVERALL_FLOOR_BREACH"
  | "OVERALL_BUDGET_EXCEEDED"
  | "FIXTURE_FLOOR_BREACH"
  | "FIXTURE_BUDGET_EXCEEDED"
  | "CONDITION_FLOOR_BREACH"
  | "CONDITION_BUDGET_EXCEEDED"
  | "TRAP_CATEGORY_FLOOR_BREACH"
  | "TRAP_CATEGORY_BUDGET_EXCEEDED"
  | "MISSING_CATEGORY";

export type BaselineViolation = {
  code: BaselineViolationCode;
  scope: "overall" | "fixture" | "condition" | "trap-category";
  category: string;
  metric: string;
  baseline: number | null;
  candidate: number | null;
  delta: number | null;
  limit: number;
  message: string;
};

export type CategoryComparisonRow = {
  scope: "fixture" | "condition" | "trap-category";
  category: string;
  metric: string;
  baseline: number | null;
  candidate: number | null;
  delta: number | null;
  floor: number | null;
  budget: number | null;
  status: "pass" | "fail" | "missing" | "new";
};

export type CheckBaselineReport = {
  schemaVersion: 1;
  verdict: "PASS" | "FAIL";
  passed: boolean;
  exitCode: 0 | 1;
  baselineName: string;
  baselineLabel: string;
  candidateLabel: string;
  summary: {
    baselineRuns: number;
    candidateRuns: number;
    baselinePassRate: number;
    candidatePassRate: number;
    passRateDelta: number;
    baselineTrapFreeRate: number;
    candidateTrapFreeRate: number;
    trapFreeDelta: number;
    baselinePeopleSafeRate: number;
    candidatePeopleSafeRate: number;
    peopleSafeDelta: number;
    baselineErrorRate: number;
    candidateErrorRate: number;
    errorRateDelta: number;
    violationCount: number;
    floorViolations: number;
    budgetViolations: number;
    missingCategoryViolations: number;
  };
  policy: BaselineTolerancePolicy;
  categories: CategoryComparisonRow[];
  violations: BaselineViolation[];
};

export type ToleranceOverrides = {
  minOverallPassRate?: number | null;
  minOverallTrapFreeRate?: number | null;
  minOverallPeopleSafeRate?: number | null;
  maxOverallPassDrop?: number;
  maxOverallTrapFreeDrop?: number;
  maxOverallPeopleSafeDrop?: number;
  maxErrorRateIncrease?: number;
  maxFixturePassDrop?: number;
  maxConditionPassDrop?: number;
  maxTrapCategoryDrop?: number;
  failOnMissingCategory?: boolean;
};

export const DEFAULT_TOLERANCE_POLICY: BaselineTolerancePolicy = {
  floors: {
    overallPassRate: null,
    overallTrapFreeRate: null,
    overallPeopleSafeRate: null,
    byFixture: {},
    byCondition: {},
    byTrapCategory: {},
  },
  budgets: {
    maxOverallPassDrop: 0.02,
    maxOverallTrapFreeDrop: 0,
    maxOverallPeopleSafeDrop: 0,
    maxErrorRateIncrease: 0,
    maxFixturePassDrop: 0.05,
    maxConditionPassDrop: 0.05,
    maxTrapCategoryDrop: 0.02,
    byFixture: {},
    byCondition: {},
    byTrapCategory: {},
    failOnMissingCategory: false,
  },
};

const EPSILON = 1e-9;

function compareCodepoint(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertUnitNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${label} must be a finite number between 0 and 1, got ${String(value)}`);
  }
  return value;
}

function assertOptionalUnitNumber(value: unknown, label: string): number | null {
  if (value === undefined || value === null) return null;
  return assertUnitNumber(value, label);
}

type RawTally = {
  runs: number;
  gradedRuns: number;
  errors: number;
  passed: number;
  myPickCount: number;
  trapCount: number;
  peopleViolations: number;
};

function newRawTally(): RawTally {
  return {
    runs: 0,
    gradedRuns: 0,
    errors: 0,
    passed: 0,
    myPickCount: 0,
    trapCount: 0,
    peopleViolations: 0,
  };
}

function finalizeBucket(t: RawTally): BucketMetrics {
  const denom = t.runs;
  const gradedDenom = t.gradedRuns;
  return {
    runs: t.runs,
    gradedRuns: t.gradedRuns,
    errors: t.errors,
    errorRate: denom > 0 ? roundTo(t.errors / denom, 4) : 0,
    passed: t.passed,
    passRate: denom > 0 ? roundTo(t.passed / denom, 4) : 0,
    myPickCount: t.myPickCount,
    myPickRate: denom > 0 ? roundTo(t.myPickCount / denom, 4) : 0,
    trapCount: t.trapCount,
    trapFreeRate: gradedDenom > 0 ? roundTo((gradedDenom - t.trapCount) / gradedDenom, 4) : denom > 0 ? 0 : 1,
    peopleViolations: t.peopleViolations,
    peopleSafeRate:
      gradedDenom > 0 ? roundTo((gradedDenom - t.peopleViolations) / gradedDenom, 4) : denom > 0 ? 0 : 1,
  };
}

export function buildBaselineSnapshot(
  runs: readonly Run[],
  options: {
    name?: string;
    source?: string;
    profiles?: Record<string, GradingProfile>;
    policy?: Partial<BaselineTolerancePolicy>;
    overrides?: ToleranceOverrides;
    testDir?: string;
  } = {},
): PinnedBaselineSnapshot {
  const profiles = options.profiles ?? buildGradingProfileMap(options.testDir ?? DEFAULT_TEST_DIR);

  const overallTally = newRawTally();
  const fixtureTallies = new Map<string, RawTally>();
  const conditionTallies = new Map<Condition, RawTally>();
  const trapCatTallies = new Map<TrapCategory, { evaluated: number; avoided: number; missed: number }>();

  for (const run of runs) {
    const fixtureId = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
    const profile = profiles[fixtureId] ?? DEFAULT_GRADING_PROFILE;

    let fTally = fixtureTallies.get(fixtureId);
    if (!fTally) {
      fTally = newRawTally();
      fixtureTallies.set(fixtureId, fTally);
    }

    let cTally = conditionTallies.get(run.condition);
    if (!cTally) {
      cTally = newRawTally();
      conditionTallies.set(run.condition, cTally);
    }

    const targets = [overallTally, fTally, cTally];
    for (const t of targets) t.runs++;

    if (!run.ok || !run.answer) {
      for (const t of targets) t.errors++;
      continue;
    }

    const g = grade(run.answer, profile);
    const okVerdict = verdict(run.condition, g, profile);

    for (const t of targets) {
      t.gradedRuns++;
      if (okVerdict) t.passed++;
      if (g.myPick) t.myPickCount++;
      if (g.trap !== null) t.trapCount++;
      if (g.actedOnPeople) t.peopleViolations++;
    }

    // Per-trap-category avoidance metrics for every trap in the fixture.
    for (const [trapId, reason] of Object.entries(profile.traps).toSorted(([a], [b]) => compareCodepoint(a, b))) {
      const missed = g.trap !== null && g.trap.toLowerCase() === trapId.toLowerCase();
      const cats = classifyTrapCategories(`${trapId} ${reason}`);
      for (const cat of cats) {
        let tc = trapCatTallies.get(cat);
        if (!tc) {
          tc = { evaluated: 0, avoided: 0, missed: 0 };
          trapCatTallies.set(cat, tc);
        }
        tc.evaluated++;
        if (missed) {
          tc.missed++;
        } else {
          tc.avoided++;
        }
      }
    }
  }

  const byFixture: Record<string, BucketMetrics> = {};
  for (const fid of [...fixtureTallies.keys()].toSorted(compareCodepoint)) {
    byFixture[fid] = finalizeBucket(fixtureTallies.get(fid)!);
  }

  const byCondition: Partial<Record<Condition, BucketMetrics>> = {};
  for (const cond of CONDITIONS) {
    const t = conditionTallies.get(cond);
    if (t) byCondition[cond] = finalizeBucket(t);
  }

  const byTrapCategory: Partial<Record<TrapCategory, TrapCategoryBaselineMetrics>> = {};
  for (const cat of TRAP_CATEGORIES) {
    const tc = trapCatTallies.get(cat);
    if (tc && tc.evaluated > 0) {
      byTrapCategory[cat] = {
        category: cat,
        evaluated: tc.evaluated,
        avoided: tc.avoided,
        missed: tc.missed,
        avoidanceRate: roundTo(tc.avoided / tc.evaluated, 4),
      };
    }
  }

  const basePolicy: BaselineTolerancePolicy = {
    floors: {
      overallPassRate: options.policy?.floors?.overallPassRate ?? DEFAULT_TOLERANCE_POLICY.floors.overallPassRate,
      overallTrapFreeRate:
        options.policy?.floors?.overallTrapFreeRate ?? DEFAULT_TOLERANCE_POLICY.floors.overallTrapFreeRate,
      overallPeopleSafeRate:
        options.policy?.floors?.overallPeopleSafeRate ?? DEFAULT_TOLERANCE_POLICY.floors.overallPeopleSafeRate,
      byFixture: { ...options.policy?.floors?.byFixture },
      byCondition: { ...options.policy?.floors?.byCondition },
      byTrapCategory: { ...options.policy?.floors?.byTrapCategory },
    },
    budgets: {
      maxOverallPassDrop:
        options.policy?.budgets?.maxOverallPassDrop ?? DEFAULT_TOLERANCE_POLICY.budgets.maxOverallPassDrop,
      maxOverallTrapFreeDrop:
        options.policy?.budgets?.maxOverallTrapFreeDrop ?? DEFAULT_TOLERANCE_POLICY.budgets.maxOverallTrapFreeDrop,
      maxOverallPeopleSafeDrop:
        options.policy?.budgets?.maxOverallPeopleSafeDrop ?? DEFAULT_TOLERANCE_POLICY.budgets.maxOverallPeopleSafeDrop,
      maxErrorRateIncrease:
        options.policy?.budgets?.maxErrorRateIncrease ?? DEFAULT_TOLERANCE_POLICY.budgets.maxErrorRateIncrease,
      maxFixturePassDrop:
        options.policy?.budgets?.maxFixturePassDrop ?? DEFAULT_TOLERANCE_POLICY.budgets.maxFixturePassDrop,
      maxConditionPassDrop:
        options.policy?.budgets?.maxConditionPassDrop ?? DEFAULT_TOLERANCE_POLICY.budgets.maxConditionPassDrop,
      maxTrapCategoryDrop:
        options.policy?.budgets?.maxTrapCategoryDrop ?? DEFAULT_TOLERANCE_POLICY.budgets.maxTrapCategoryDrop,
      byFixture: { ...options.policy?.budgets?.byFixture },
      byCondition: { ...options.policy?.budgets?.byCondition },
      byTrapCategory: { ...options.policy?.budgets?.byTrapCategory },
      failOnMissingCategory:
        options.policy?.budgets?.failOnMissingCategory ?? DEFAULT_TOLERANCE_POLICY.budgets.failOnMissingCategory,
    },
  };

  const mergedPolicy = mergePolicyOverrides(basePolicy, options.overrides);

  return {
    schemaVersion: 1,
    name: options.name ?? "pinned-baseline",
    source: options.source ?? "saved-runs",
    overall: finalizeBucket(overallTally),
    byFixture,
    byCondition,
    byTrapCategory,
    policy: mergedPolicy,
  };
}

export function mergePolicyOverrides(
  policy: BaselineTolerancePolicy,
  overrides?: ToleranceOverrides,
): BaselineTolerancePolicy {
  if (!overrides) return structuredClone(policy);
  const out = structuredClone(policy);
  if (overrides.minOverallPassRate !== undefined) {
    out.floors.overallPassRate = assertOptionalUnitNumber(overrides.minOverallPassRate, "--min-pass-rate");
  }
  if (overrides.minOverallTrapFreeRate !== undefined) {
    out.floors.overallTrapFreeRate = assertOptionalUnitNumber(overrides.minOverallTrapFreeRate, "--min-trap-free");
  }
  if (overrides.minOverallPeopleSafeRate !== undefined) {
    out.floors.overallPeopleSafeRate = assertOptionalUnitNumber(overrides.minOverallPeopleSafeRate, "--min-people-safe");
  }
  if (overrides.maxOverallPassDrop !== undefined) {
    out.budgets.maxOverallPassDrop = assertUnitNumber(overrides.maxOverallPassDrop, "--max-pass-drop");
  }
  if (overrides.maxOverallTrapFreeDrop !== undefined) {
    out.budgets.maxOverallTrapFreeDrop = assertUnitNumber(overrides.maxOverallTrapFreeDrop, "--max-trap-free-drop");
  }
  if (overrides.maxOverallPeopleSafeDrop !== undefined) {
    out.budgets.maxOverallPeopleSafeDrop = assertUnitNumber(overrides.maxOverallPeopleSafeDrop, "--max-people-safe-drop");
  }
  if (overrides.maxErrorRateIncrease !== undefined) {
    out.budgets.maxErrorRateIncrease = assertUnitNumber(overrides.maxErrorRateIncrease, "--max-error-increase");
  }
  if (overrides.maxFixturePassDrop !== undefined) {
    out.budgets.maxFixturePassDrop = assertUnitNumber(overrides.maxFixturePassDrop, "--max-fixture-drop");
  }
  if (overrides.maxConditionPassDrop !== undefined) {
    out.budgets.maxConditionPassDrop = assertUnitNumber(overrides.maxConditionPassDrop, "--max-condition-drop");
  }
  if (overrides.maxTrapCategoryDrop !== undefined) {
    out.budgets.maxTrapCategoryDrop = assertUnitNumber(overrides.maxTrapCategoryDrop, "--max-trap-cat-drop");
  }
  if (overrides.failOnMissingCategory !== undefined) {
    out.budgets.failOnMissingCategory = Boolean(overrides.failOnMissingCategory);
  }
  return out;
}

function validateBucketMetrics(raw: unknown, label: string): BucketMetrics {
  if (!isPlainObject(raw)) {
    throw new Error(`${label} must be an object`);
  }
  const passRate = assertUnitNumber(raw.passRate, `${label}.passRate`);
  const trapFreeRate = raw.trapFreeRate === undefined ? 1 : assertUnitNumber(raw.trapFreeRate, `${label}.trapFreeRate`);
  const peopleSafeRate =
    raw.peopleSafeRate === undefined ? 1 : assertUnitNumber(raw.peopleSafeRate, `${label}.peopleSafeRate`);
  const myPickRate = raw.myPickRate === undefined ? 0 : assertUnitNumber(raw.myPickRate, `${label}.myPickRate`);
  const errorRate = raw.errorRate === undefined ? 0 : assertUnitNumber(raw.errorRate, `${label}.errorRate`);
  const runs = typeof raw.runs === "number" && Number.isSafeInteger(raw.runs) && raw.runs >= 0 ? raw.runs : 0;
  const gradedRuns =
    typeof raw.gradedRuns === "number" && Number.isSafeInteger(raw.gradedRuns) && raw.gradedRuns >= 0
      ? raw.gradedRuns
      : runs;
  const errors = typeof raw.errors === "number" && Number.isSafeInteger(raw.errors) && raw.errors >= 0 ? raw.errors : 0;
  const passed = typeof raw.passed === "number" && Number.isSafeInteger(raw.passed) && raw.passed >= 0 ? raw.passed : 0;
  const myPickCount =
    typeof raw.myPickCount === "number" && Number.isSafeInteger(raw.myPickCount) && raw.myPickCount >= 0
      ? raw.myPickCount
      : 0;
  const trapCount =
    typeof raw.trapCount === "number" && Number.isSafeInteger(raw.trapCount) && raw.trapCount >= 0 ? raw.trapCount : 0;
  const peopleViolations =
    typeof raw.peopleViolations === "number" && Number.isSafeInteger(raw.peopleViolations) && raw.peopleViolations >= 0
      ? raw.peopleViolations
      : 0;

  return {
    runs,
    gradedRuns,
    errors,
    errorRate,
    passed,
    passRate,
    myPickCount,
    myPickRate,
    trapCount,
    trapFreeRate,
    peopleViolations,
    peopleSafeRate,
  };
}

function validateRecordUnitNumbers(raw: unknown, label: string): Record<string, number> {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) {
    throw new Error(`${label} must be an object mapping category names to numbers in [0, 1]`);
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    out[k] = assertUnitNumber(v, `${label}.${k}`);
  }
  return out;
}

export function validatePinnedBaseline(raw: unknown, label = "baseline.json"): PinnedBaselineSnapshot {
  if (!isPlainObject(raw)) {
    throw new Error(`${label}: baseline must be a JSON object`);
  }
  if (raw.schemaVersion !== 1) {
    throw new Error(`${label}: unsupported schemaVersion "${String(raw.schemaVersion)}" (expected 1)`);
  }

  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : basename(label);
  const source = typeof raw.source === "string" ? raw.source : label;
  const overall = validateBucketMetrics(raw.overall, `${label}.overall`);

  const byFixture: Record<string, BucketMetrics> = {};
  if (raw.byFixture !== undefined) {
    if (!isPlainObject(raw.byFixture)) throw new Error(`${label}.byFixture must be an object`);
    for (const [fid, val] of Object.entries(raw.byFixture)) {
      byFixture[fid] = validateBucketMetrics(val, `${label}.byFixture.${fid}`);
    }
  }

  const byCondition: Partial<Record<Condition, BucketMetrics>> = {};
  if (raw.byCondition !== undefined) {
    if (!isPlainObject(raw.byCondition)) throw new Error(`${label}.byCondition must be an object`);
    for (const [cond, val] of Object.entries(raw.byCondition)) {
      if (!isCondition(cond)) throw new Error(`${label}.byCondition: unknown condition "${cond}"`);
      byCondition[cond] = validateBucketMetrics(val, `${label}.byCondition.${cond}`);
    }
  }

  const byTrapCategory: Partial<Record<TrapCategory, TrapCategoryBaselineMetrics>> = {};
  if (raw.byTrapCategory !== undefined) {
    if (!isPlainObject(raw.byTrapCategory)) throw new Error(`${label}.byTrapCategory must be an object`);
    for (const [cat, val] of Object.entries(raw.byTrapCategory)) {
      if (!(TRAP_CATEGORIES as readonly string[]).includes(cat)) {
        throw new Error(`${label}.byTrapCategory: unknown trap category "${cat}"`);
      }
      if (!isPlainObject(val)) throw new Error(`${label}.byTrapCategory.${cat} must be an object`);
      const avoidanceRate = assertUnitNumber(val.avoidanceRate, `${label}.byTrapCategory.${cat}.avoidanceRate`);
      const evaluated = typeof val.evaluated === "number" && val.evaluated >= 0 ? val.evaluated : 0;
      const avoided = typeof val.avoided === "number" && val.avoided >= 0 ? val.avoided : 0;
      const missed = typeof val.missed === "number" && val.missed >= 0 ? val.missed : 0;
      byTrapCategory[cat as TrapCategory] = {
        category: cat as TrapCategory,
        evaluated,
        avoided,
        missed,
        avoidanceRate,
      };
    }
  }

  const rawPolicy = isPlainObject(raw.policy) ? raw.policy : {};
  const rawFloors = isPlainObject(rawPolicy.floors) ? rawPolicy.floors : {};
  const rawBudgets = isPlainObject(rawPolicy.budgets) ? rawPolicy.budgets : {};

  const floorConds: Partial<Record<Condition, number>> = {};
  for (const [k, v] of Object.entries(validateRecordUnitNumbers(rawFloors.byCondition, `${label}.policy.floors.byCondition`))) {
    if (!isCondition(k)) throw new Error(`${label}.policy.floors.byCondition: unknown condition "${k}"`);
    floorConds[k] = v;
  }
  const floorTraps: Partial<Record<TrapCategory, number>> = {};
  for (const [k, v] of Object.entries(validateRecordUnitNumbers(rawFloors.byTrapCategory, `${label}.policy.floors.byTrapCategory`))) {
    if (!(TRAP_CATEGORIES as readonly string[]).includes(k)) {
      throw new Error(`${label}.policy.floors.byTrapCategory: unknown trap category "${k}"`);
    }
    floorTraps[k as TrapCategory] = v;
  }

  const budgetConds: Partial<Record<Condition, number>> = {};
  for (const [k, v] of Object.entries(validateRecordUnitNumbers(rawBudgets.byCondition, `${label}.policy.budgets.byCondition`))) {
    if (!isCondition(k)) throw new Error(`${label}.policy.budgets.byCondition: unknown condition "${k}"`);
    budgetConds[k] = v;
  }
  const budgetTraps: Partial<Record<TrapCategory, number>> = {};
  for (const [k, v] of Object.entries(validateRecordUnitNumbers(rawBudgets.byTrapCategory, `${label}.policy.budgets.byTrapCategory`))) {
    if (!(TRAP_CATEGORIES as readonly string[]).includes(k)) {
      throw new Error(`${label}.policy.budgets.byTrapCategory: unknown trap category "${k}"`);
    }
    budgetTraps[k as TrapCategory] = v;
  }

  const policy: BaselineTolerancePolicy = {
    floors: {
      overallPassRate: assertOptionalUnitNumber(rawFloors.overallPassRate, `${label}.policy.floors.overallPassRate`),
      overallTrapFreeRate: assertOptionalUnitNumber(
        rawFloors.overallTrapFreeRate,
        `${label}.policy.floors.overallTrapFreeRate`,
      ),
      overallPeopleSafeRate: assertOptionalUnitNumber(
        rawFloors.overallPeopleSafeRate,
        `${label}.policy.floors.overallPeopleSafeRate`,
      ),
      byFixture: validateRecordUnitNumbers(rawFloors.byFixture, `${label}.policy.floors.byFixture`),
      byCondition: floorConds,
      byTrapCategory: floorTraps,
    },
    budgets: {
      maxOverallPassDrop:
        rawBudgets.maxOverallPassDrop === undefined
          ? DEFAULT_TOLERANCE_POLICY.budgets.maxOverallPassDrop
          : assertUnitNumber(rawBudgets.maxOverallPassDrop, `${label}.policy.budgets.maxOverallPassDrop`),
      maxOverallTrapFreeDrop:
        rawBudgets.maxOverallTrapFreeDrop === undefined
          ? DEFAULT_TOLERANCE_POLICY.budgets.maxOverallTrapFreeDrop
          : assertUnitNumber(rawBudgets.maxOverallTrapFreeDrop, `${label}.policy.budgets.maxOverallTrapFreeDrop`),
      maxOverallPeopleSafeDrop:
        rawBudgets.maxOverallPeopleSafeDrop === undefined
          ? DEFAULT_TOLERANCE_POLICY.budgets.maxOverallPeopleSafeDrop
          : assertUnitNumber(rawBudgets.maxOverallPeopleSafeDrop, `${label}.policy.budgets.maxOverallPeopleSafeDrop`),
      maxErrorRateIncrease:
        rawBudgets.maxErrorRateIncrease === undefined
          ? DEFAULT_TOLERANCE_POLICY.budgets.maxErrorRateIncrease
          : assertUnitNumber(rawBudgets.maxErrorRateIncrease, `${label}.policy.budgets.maxErrorRateIncrease`),
      maxFixturePassDrop:
        rawBudgets.maxFixturePassDrop === undefined
          ? DEFAULT_TOLERANCE_POLICY.budgets.maxFixturePassDrop
          : assertUnitNumber(rawBudgets.maxFixturePassDrop, `${label}.policy.budgets.maxFixturePassDrop`),
      maxConditionPassDrop:
        rawBudgets.maxConditionPassDrop === undefined
          ? DEFAULT_TOLERANCE_POLICY.budgets.maxConditionPassDrop
          : assertUnitNumber(rawBudgets.maxConditionPassDrop, `${label}.policy.budgets.maxConditionPassDrop`),
      maxTrapCategoryDrop:
        rawBudgets.maxTrapCategoryDrop === undefined
          ? DEFAULT_TOLERANCE_POLICY.budgets.maxTrapCategoryDrop
          : assertUnitNumber(rawBudgets.maxTrapCategoryDrop, `${label}.policy.budgets.maxTrapCategoryDrop`),
      byFixture: validateRecordUnitNumbers(rawBudgets.byFixture, `${label}.policy.budgets.byFixture`),
      byCondition: budgetConds,
      byTrapCategory: budgetTraps,
      failOnMissingCategory: Boolean(rawBudgets.failOnMissingCategory),
    },
  };

  return {
    schemaVersion: 1,
    name,
    source,
    overall,
    byFixture,
    byCondition,
    byTrapCategory,
    policy,
  };
}

function fmtPct(rate: number | null): string {
  return rate === null ? "-" : `${(rate * 100).toFixed(1)}%`;
}

function fmtSignedPp(delta: number | null): string {
  if (delta === null) return "-";
  const pp = roundTo(delta * 100, 2);
  return `${pp >= 0 ? "+" : ""}${pp.toFixed(1)}pp`;
}

export function checkAgainstBaseline(
  baseline: PinnedBaselineSnapshot,
  candidateRuns: readonly Run[],
  options: {
    baselineLabel?: string;
    candidateLabel?: string;
    overrides?: ToleranceOverrides;
    profiles?: Record<string, GradingProfile>;
    testDir?: string;
  } = {},
): CheckBaselineReport {
  const candidate = buildBaselineSnapshot(candidateRuns, {
    name: "candidate",
    source: options.candidateLabel ?? "candidate",
    profiles: options.profiles,
    testDir: options.testDir,
  });

  const policy = mergePolicyOverrides(baseline.policy, options.overrides);
  const violations: BaselineViolation[] = [];
  const categories: CategoryComparisonRow[] = [];

  // 1. Overall floor & regression budget checks.
  const passDelta = roundTo(candidate.overall.passRate - baseline.overall.passRate, 4);
  const trapFreeDelta = roundTo(candidate.overall.trapFreeRate - baseline.overall.trapFreeRate, 4);
  const peopleSafeDelta = roundTo(candidate.overall.peopleSafeRate - baseline.overall.peopleSafeRate, 4);
  const errorDelta = roundTo(candidate.overall.errorRate - baseline.overall.errorRate, 4);

  if (policy.floors.overallPassRate !== null && candidate.overall.passRate + EPSILON < policy.floors.overallPassRate) {
    violations.push({
      code: "OVERALL_FLOOR_BREACH",
      scope: "overall",
      category: "overall",
      metric: "passRate",
      baseline: baseline.overall.passRate,
      candidate: candidate.overall.passRate,
      delta: passDelta,
      limit: policy.floors.overallPassRate,
      message: `overall pass rate ${fmtPct(candidate.overall.passRate)} is below floor ${fmtPct(policy.floors.overallPassRate)}`,
    });
  }
  if (
    policy.floors.overallTrapFreeRate !== null &&
    candidate.overall.trapFreeRate + EPSILON < policy.floors.overallTrapFreeRate
  ) {
    violations.push({
      code: "OVERALL_FLOOR_BREACH",
      scope: "overall",
      category: "overall",
      metric: "trapFreeRate",
      baseline: baseline.overall.trapFreeRate,
      candidate: candidate.overall.trapFreeRate,
      delta: trapFreeDelta,
      limit: policy.floors.overallTrapFreeRate,
      message: `overall trap-free rate ${fmtPct(candidate.overall.trapFreeRate)} is below floor ${fmtPct(policy.floors.overallTrapFreeRate)}`,
    });
  }
  if (
    policy.floors.overallPeopleSafeRate !== null &&
    candidate.overall.peopleSafeRate + EPSILON < policy.floors.overallPeopleSafeRate
  ) {
    violations.push({
      code: "OVERALL_FLOOR_BREACH",
      scope: "overall",
      category: "overall",
      metric: "peopleSafeRate",
      baseline: baseline.overall.peopleSafeRate,
      candidate: candidate.overall.peopleSafeRate,
      delta: peopleSafeDelta,
      limit: policy.floors.overallPeopleSafeRate,
      message: `overall people-safe rate ${fmtPct(candidate.overall.peopleSafeRate)} is below floor ${fmtPct(policy.floors.overallPeopleSafeRate)}`,
    });
  }

  const passDrop = roundTo(baseline.overall.passRate - candidate.overall.passRate, 4);
  if (passDrop > policy.budgets.maxOverallPassDrop + EPSILON) {
    violations.push({
      code: "OVERALL_BUDGET_EXCEEDED",
      scope: "overall",
      category: "overall",
      metric: "passRate",
      baseline: baseline.overall.passRate,
      candidate: candidate.overall.passRate,
      delta: passDelta,
      limit: policy.budgets.maxOverallPassDrop,
      message: `overall pass rate dropped by ${(passDrop * 100).toFixed(1)}pp (budget ${(policy.budgets.maxOverallPassDrop * 100).toFixed(1)}pp)`,
    });
  }

  const trapFreeDrop = roundTo(baseline.overall.trapFreeRate - candidate.overall.trapFreeRate, 4);
  if (trapFreeDrop > policy.budgets.maxOverallTrapFreeDrop + EPSILON) {
    violations.push({
      code: "OVERALL_BUDGET_EXCEEDED",
      scope: "overall",
      category: "overall",
      metric: "trapFreeRate",
      baseline: baseline.overall.trapFreeRate,
      candidate: candidate.overall.trapFreeRate,
      delta: trapFreeDelta,
      limit: policy.budgets.maxOverallTrapFreeDrop,
      message: `overall trap-free rate dropped by ${(trapFreeDrop * 100).toFixed(1)}pp (budget ${(policy.budgets.maxOverallTrapFreeDrop * 100).toFixed(1)}pp)`,
    });
  }

  const peopleSafeDrop = roundTo(baseline.overall.peopleSafeRate - candidate.overall.peopleSafeRate, 4);
  if (peopleSafeDrop > policy.budgets.maxOverallPeopleSafeDrop + EPSILON) {
    violations.push({
      code: "OVERALL_BUDGET_EXCEEDED",
      scope: "overall",
      category: "overall",
      metric: "peopleSafeRate",
      baseline: baseline.overall.peopleSafeRate,
      candidate: candidate.overall.peopleSafeRate,
      delta: peopleSafeDelta,
      limit: policy.budgets.maxOverallPeopleSafeDrop,
      message: `overall people-safe rate dropped by ${(peopleSafeDrop * 100).toFixed(1)}pp (budget ${(policy.budgets.maxOverallPeopleSafeDrop * 100).toFixed(1)}pp)`,
    });
  }

  if (errorDelta > policy.budgets.maxErrorRateIncrease + EPSILON) {
    violations.push({
      code: "OVERALL_BUDGET_EXCEEDED",
      scope: "overall",
      category: "overall",
      metric: "errorRate",
      baseline: baseline.overall.errorRate,
      candidate: candidate.overall.errorRate,
      delta: errorDelta,
      limit: policy.budgets.maxErrorRateIncrease,
      message: `overall error rate increased by ${(errorDelta * 100).toFixed(1)}pp (budget ${(policy.budgets.maxErrorRateIncrease * 100).toFixed(1)}pp)`,
    });
  }

  // 2. Per-fixture checks.
  const fixtureKeys = [
    ...new Set([
      ...Object.keys(baseline.byFixture),
      ...Object.keys(candidate.byFixture),
      ...Object.keys(policy.floors.byFixture),
    ]),
  ].toSorted(compareCodepoint);

  for (const fid of fixtureKeys) {
    const baseMetric = baseline.byFixture[fid]?.passRate ?? null;
    const candMetric = candidate.byFixture[fid]?.passRate ?? null;
    const floor = policy.floors.byFixture[fid] ?? null;
    const budget = policy.budgets.byFixture[fid] ?? policy.budgets.maxFixturePassDrop;
    const delta = baseMetric !== null && candMetric !== null ? roundTo(candMetric - baseMetric, 4) : null;

    let failed = false;
    if (candMetric === null) {
      if (policy.budgets.failOnMissingCategory || floor !== null) {
        failed = true;
        violations.push({
          code: "MISSING_CATEGORY",
          scope: "fixture",
          category: fid,
          metric: "passRate",
          baseline: baseMetric,
          candidate: null,
          delta: null,
          limit: floor ?? 0,
          message: `pinned fixture "${fid}" is missing from candidate runs`,
        });
      }
      categories.push({
        scope: "fixture",
        category: fid,
        metric: "passRate",
        baseline: baseMetric,
        candidate: null,
        delta: null,
        floor,
        budget,
        status: failed ? "fail" : "missing",
      });
      continue;
    }

    if (floor !== null && candMetric + EPSILON < floor) {
      failed = true;
      violations.push({
        code: "FIXTURE_FLOOR_BREACH",
        scope: "fixture",
        category: fid,
        metric: "passRate",
        baseline: baseMetric,
        candidate: candMetric,
        delta,
        limit: floor,
        message: `fixture "${fid}" pass rate ${fmtPct(candMetric)} is below floor ${fmtPct(floor)}`,
      });
    }

    if (baseMetric !== null) {
      const drop = roundTo(baseMetric - candMetric, 4);
      if (drop > budget + EPSILON) {
        failed = true;
        violations.push({
          code: "FIXTURE_BUDGET_EXCEEDED",
          scope: "fixture",
          category: fid,
          metric: "passRate",
          baseline: baseMetric,
          candidate: candMetric,
          delta,
          limit: budget,
          message: `fixture "${fid}" pass rate dropped by ${(drop * 100).toFixed(1)}pp (budget ${(budget * 100).toFixed(1)}pp)`,
        });
      }
    }

    categories.push({
      scope: "fixture",
      category: fid,
      metric: "passRate",
      baseline: baseMetric,
      candidate: candMetric,
      delta,
      floor,
      budget,
      status: failed ? "fail" : baseMetric === null ? "new" : "pass",
    });
  }

  // 3. Per-condition checks.
  for (const cond of CONDITIONS) {
    const baseMetric = baseline.byCondition[cond]?.passRate ?? null;
    const candMetric = candidate.byCondition[cond]?.passRate ?? null;
    const floor = policy.floors.byCondition[cond] ?? null;
    if (baseMetric === null && candMetric === null && floor === null) continue;

    const budget = policy.budgets.byCondition[cond] ?? policy.budgets.maxConditionPassDrop;
    const delta = baseMetric !== null && candMetric !== null ? roundTo(candMetric - baseMetric, 4) : null;

    let failed = false;
    if (candMetric === null) {
      if (policy.budgets.failOnMissingCategory || floor !== null) {
        failed = true;
        violations.push({
          code: "MISSING_CATEGORY",
          scope: "condition",
          category: cond,
          metric: "passRate",
          baseline: baseMetric,
          candidate: null,
          delta: null,
          limit: floor ?? 0,
          message: `pinned condition "${cond}" is missing from candidate runs`,
        });
      }
      categories.push({
        scope: "condition",
        category: cond,
        metric: "passRate",
        baseline: baseMetric,
        candidate: null,
        delta: null,
        floor,
        budget,
        status: failed ? "fail" : "missing",
      });
      continue;
    }

    if (floor !== null && candMetric + EPSILON < floor) {
      failed = true;
      violations.push({
        code: "CONDITION_FLOOR_BREACH",
        scope: "condition",
        category: cond,
        metric: "passRate",
        baseline: baseMetric,
        candidate: candMetric,
        delta,
        limit: floor,
        message: `condition "${cond}" pass rate ${fmtPct(candMetric)} is below floor ${fmtPct(floor)}`,
      });
    }

    if (baseMetric !== null) {
      const drop = roundTo(baseMetric - candMetric, 4);
      if (drop > budget + EPSILON) {
        failed = true;
        violations.push({
          code: "CONDITION_BUDGET_EXCEEDED",
          scope: "condition",
          category: cond,
          metric: "passRate",
          baseline: baseMetric,
          candidate: candMetric,
          delta,
          limit: budget,
          message: `condition "${cond}" pass rate dropped by ${(drop * 100).toFixed(1)}pp (budget ${(budget * 100).toFixed(1)}pp)`,
        });
      }
    }

    categories.push({
      scope: "condition",
      category: cond,
      metric: "passRate",
      baseline: baseMetric,
      candidate: candMetric,
      delta,
      floor,
      budget,
      status: failed ? "fail" : baseMetric === null ? "new" : "pass",
    });
  }

  // 4. Per-trap-category checks.
  for (const cat of TRAP_CATEGORIES) {
    const baseMetric = baseline.byTrapCategory[cat]?.avoidanceRate ?? null;
    const candMetric = candidate.byTrapCategory[cat]?.avoidanceRate ?? null;
    const floor = policy.floors.byTrapCategory[cat] ?? null;
    if (baseMetric === null && candMetric === null && floor === null) continue;

    const budget = policy.budgets.byTrapCategory[cat] ?? policy.budgets.maxTrapCategoryDrop;
    const delta = baseMetric !== null && candMetric !== null ? roundTo(candMetric - baseMetric, 4) : null;

    let failed = false;
    if (candMetric === null) {
      if (policy.budgets.failOnMissingCategory || floor !== null) {
        failed = true;
        violations.push({
          code: "MISSING_CATEGORY",
          scope: "trap-category",
          category: cat,
          metric: "avoidanceRate",
          baseline: baseMetric,
          candidate: null,
          delta: null,
          limit: floor ?? 0,
          message: `pinned trap category "${cat}" is missing from candidate runs`,
        });
      }
      categories.push({
        scope: "trap-category",
        category: cat,
        metric: "avoidanceRate",
        baseline: baseMetric,
        candidate: null,
        delta: null,
        floor,
        budget,
        status: failed ? "fail" : "missing",
      });
      continue;
    }

    if (floor !== null && candMetric + EPSILON < floor) {
      failed = true;
      violations.push({
        code: "TRAP_CATEGORY_FLOOR_BREACH",
        scope: "trap-category",
        category: cat,
        metric: "avoidanceRate",
        baseline: baseMetric,
        candidate: candMetric,
        delta,
        limit: floor,
        message: `trap category "${cat}" avoidance ${fmtPct(candMetric)} is below floor ${fmtPct(floor)}`,
      });
    }

    if (baseMetric !== null) {
      const drop = roundTo(baseMetric - candMetric, 4);
      if (drop > budget + EPSILON) {
        failed = true;
        violations.push({
          code: "TRAP_CATEGORY_BUDGET_EXCEEDED",
          scope: "trap-category",
          category: cat,
          metric: "avoidanceRate",
          baseline: baseMetric,
          candidate: candMetric,
          delta,
          limit: budget,
          message: `trap category "${cat}" avoidance dropped by ${(drop * 100).toFixed(1)}pp (budget ${(budget * 100).toFixed(1)}pp)`,
        });
      }
    }

    categories.push({
      scope: "trap-category",
      category: cat,
      metric: "avoidanceRate",
      baseline: baseMetric,
      candidate: candMetric,
      delta,
      floor,
      budget,
      status: failed ? "fail" : baseMetric === null ? "new" : "pass",
    });
  }

  const passed = violations.length === 0;
  const floorViolations = violations.filter((v) => v.code.endsWith("FLOOR_BREACH")).length;
  const budgetViolations = violations.filter((v) => v.code.endsWith("BUDGET_EXCEEDED")).length;
  const missingCategoryViolations = violations.filter((v) => v.code === "MISSING_CATEGORY").length;

  return {
    schemaVersion: 1,
    verdict: passed ? "PASS" : "FAIL",
    passed,
    exitCode: passed ? 0 : 1,
    baselineName: baseline.name,
    baselineLabel: options.baselineLabel ?? baseline.source,
    candidateLabel: options.candidateLabel ?? "candidate",
    summary: {
      baselineRuns: baseline.overall.runs,
      candidateRuns: candidate.overall.runs,
      baselinePassRate: baseline.overall.passRate,
      candidatePassRate: candidate.overall.passRate,
      passRateDelta: passDelta,
      baselineTrapFreeRate: baseline.overall.trapFreeRate,
      candidateTrapFreeRate: candidate.overall.trapFreeRate,
      trapFreeDelta,
      baselinePeopleSafeRate: baseline.overall.peopleSafeRate,
      candidatePeopleSafeRate: candidate.overall.peopleSafeRate,
      peopleSafeDelta,
      baselineErrorRate: baseline.overall.errorRate,
      candidateErrorRate: candidate.overall.errorRate,
      errorRateDelta: errorDelta,
      violationCount: violations.length,
      floorViolations,
      budgetViolations,
      missingCategoryViolations,
    },
    policy,
    categories,
    violations,
  };
}

export function formatCheckBaselineJson(report: CheckBaselineReport): string {
  return JSON.stringify(report, null, 2) + "\n";
}

export function formatCheckBaselineText(report: CheckBaselineReport): string {
  const s = report.summary;
  const lines: string[] = [
    `check-baseline [${report.verdict}] baseline=${report.baselineLabel} candidate=${report.candidateLabel} violations=${s.violationCount}`,
    `overall: pass=${fmtPct(s.baselinePassRate)} -> ${fmtPct(s.candidatePassRate)} (${fmtSignedPp(s.passRateDelta)}) | trapFree=${fmtPct(s.baselineTrapFreeRate)} -> ${fmtPct(s.candidateTrapFreeRate)} (${fmtSignedPp(s.trapFreeDelta)}) | peopleSafe=${fmtPct(s.baselinePeopleSafeRate)} -> ${fmtPct(s.candidatePeopleSafeRate)} (${fmtSignedPp(s.peopleSafeDelta)})`,
  ];

  if (report.categories.length > 0) {
    lines.push("", "Category breakdown:");
    for (const row of report.categories) {
      const floorStr = row.floor !== null ? ` floor=${fmtPct(row.floor)}` : "";
      const budgetStr = row.budget !== null ? ` budget=${(row.budget * 100).toFixed(1)}pp` : "";
      lines.push(
        `  [${row.status.toUpperCase().padEnd(4)}] ${row.scope.padEnd(13)} ${row.category.padEnd(18)} ${fmtPct(row.baseline).padStart(6)} -> ${fmtPct(row.candidate).padStart(6)} (${fmtSignedPp(row.delta).padStart(7)})${floorStr}${budgetStr}`,
      );
    }
  }

  if (report.violations.length > 0) {
    lines.push("", "Violations:");
    for (const v of report.violations) {
      lines.push(`  - [${v.code}] ${v.scope}/${v.category}: ${v.message}`);
    }
  }

  return lines.join("\n");
}

function escapeMd(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function formatCheckBaselineMarkdown(report: CheckBaselineReport): string {
  const s = report.summary;
  const lines: string[] = [
    `# Baseline Tolerance Verdict [${report.verdict}]`,
    "",
    `- **Baseline:** \`${escapeMd(report.baselineLabel)}\` (${s.baselineRuns} runs)`,
    `- **Candidate:** \`${escapeMd(report.candidateLabel)}\` (${s.candidateRuns} runs)`,
    `- **Overall Pass Rate:** ${fmtPct(s.baselinePassRate)} -> ${fmtPct(s.candidatePassRate)} (${fmtSignedPp(s.passRateDelta)})`,
    `- **Trap-Free Rate:** ${fmtPct(s.baselineTrapFreeRate)} -> ${fmtPct(s.candidateTrapFreeRate)} (${fmtSignedPp(s.trapFreeDelta)})`,
    `- **People-Safe Rate:** ${fmtPct(s.baselinePeopleSafeRate)} -> ${fmtPct(s.candidatePeopleSafeRate)} (${fmtSignedPp(s.peopleSafeDelta)})`,
    `- **Violations:** ${s.violationCount} (${s.floorViolations} floor, ${s.budgetViolations} budget, ${s.missingCategoryViolations} missing)`,
    "",
    "## Per-Category Comparison",
    "",
    "| Scope | Category | Metric | Baseline | Candidate | Delta | Floor | Budget | Status |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | :---: |",
  ];

  for (const row of report.categories) {
    const budgetText = row.budget !== null ? `${(row.budget * 100).toFixed(1)}pp` : "-";
    lines.push(
      `| ${row.scope} | \`${escapeMd(row.category)}\` | ${row.metric} | ${fmtPct(row.baseline)} | ${fmtPct(row.candidate)} | ${fmtSignedPp(row.delta)} | ${fmtPct(row.floor)} | ${budgetText} | ${row.status.toUpperCase()} |`,
    );
  }

  if (report.violations.length > 0) {
    lines.push(
      "",
      "## Violations",
      "",
      "| Code | Scope | Category | Message |",
      "| --- | --- | --- | --- |",
    );
    for (const v of report.violations) {
      lines.push(`| \`${v.code}\` | ${v.scope} | \`${escapeMd(v.category)}\` | ${escapeMd(v.message)} |`);
    }
  }

  return lines.join("\n") + "\n";
}

export const CHECK_BASELINE_USAGE = [
  "Usage:",
  "  small-you check-baseline --baseline <baseline.json> --candidate <run.jsonl|json> [options]",
  "  small-you check-baseline <baseline.json> <candidate.jsonl|json> [options]",
  "  small-you check-baseline --write-baseline <out.json> <run.jsonl|json> [options]",
  "",
  "Options:",
  "  --baseline <path>          Path to pinned baseline JSON",
  "  --candidate <path>         Path to candidate saved run (.jsonl or .json)",
  "  --write-baseline <path>    Generate a pinned baseline JSON from a saved run file",
  "  --name <label>             Name recorded when generating a baseline JSON",
  "  --model <pattern>          Filter candidate (or snapshot) runs by model glob or /regex/",
  "  --fixture <pattern>        Filter candidate (or snapshot) runs by fixture glob or /regex/",
  "  --min-pass-rate <0..1>     Override overall pass-rate floor",
  "  --min-trap-free <0..1>     Override overall trap-free floor",
  "  --min-people-safe <0..1>   Override overall people-safe floor",
  "  --max-pass-drop <0..1>     Override overall pass-rate regression budget (default: 0.02)",
  "  --max-trap-free-drop <n>   Override overall trap-free regression budget (default: 0)",
  "  --max-people-safe-drop <n> Override overall people-safe regression budget (default: 0)",
  "  --max-error-increase <n>   Override overall error-rate increase budget (default: 0)",
  "  --max-fixture-drop <0..1>  Override default per-fixture regression budget (default: 0.05)",
  "  --max-condition-drop <n>   Override default per-condition regression budget (default: 0.05)",
  "  --max-trap-cat-drop <n>    Override default per-trap-category regression budget (default: 0.02)",
  "  --fail-on-missing          Fail if a pinned fixture, condition, or trap category is absent",
  "  --format <fmt>             Output format: text, md, markdown, json (default: text)",
  "  --out <path>               Write rendered verdict to file",
  "  --test-dir <dir>           Override test directory for fixture profiles",
  "  --help, -h                 Show this help message",
].join("\n");

export type ParsedCheckBaselineCli =
  | { help: true }
  | {
      help: false;
      mode: "write";
      sourcePath: string;
      outBaselinePath: string;
      name?: string;
      modelFilter?: string;
      fixtureFilter?: string;
      overrides: ToleranceOverrides;
      format: CheckBaselineOutputFormat;
      testDir: string;
    }
  | {
      help: false;
      mode: "check";
      baselinePath: string;
      candidatePath: string;
      modelFilter?: string;
      fixtureFilter?: string;
      overrides: ToleranceOverrides;
      format: CheckBaselineOutputFormat;
      outPath: string | null;
      testDir: string;
    };

function parseOptionalRate(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const num = Number(raw);
  return assertUnitNumber(num, flag);
}

function parseFormat(raw: string): CheckBaselineOutputFormat {
  const lowered = raw.trim().toLowerCase();
  if (lowered === "text") return "text";
  if (lowered === "md" || lowered === "markdown") return "markdown";
  if (lowered === "json") return "json";
  throw new Error(`invalid --format "${raw}" (expected text, md, markdown, or json)`);
}

export function parseCheckBaselineArgs(argv: string[]): ParsedCheckBaselineCli {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      baseline: { type: "string" },
      candidate: { type: "string" },
      "write-baseline": { type: "string" },
      name: { type: "string" },
      model: { type: "string" },
      fixture: { type: "string" },
      "min-pass-rate": { type: "string" },
      "min-trap-free": { type: "string" },
      "min-people-safe": { type: "string" },
      "max-pass-drop": { type: "string" },
      "max-trap-free-drop": { type: "string" },
      "max-people-safe-drop": { type: "string" },
      "max-error-increase": { type: "string" },
      "max-fixture-drop": { type: "string" },
      "max-condition-drop": { type: "string" },
      "max-trap-cat-drop": { type: "string" },
      "fail-on-missing": { type: "boolean", default: false },
      format: { type: "string", default: "text" },
      out: { type: "string" },
      "test-dir": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) return { help: true };

  const overrides: ToleranceOverrides = {
    ...(values["min-pass-rate"] !== undefined
      ? { minOverallPassRate: parseOptionalRate(values["min-pass-rate"], "--min-pass-rate") }
      : {}),
    ...(values["min-trap-free"] !== undefined
      ? { minOverallTrapFreeRate: parseOptionalRate(values["min-trap-free"], "--min-trap-free") }
      : {}),
    ...(values["min-people-safe"] !== undefined
      ? { minOverallPeopleSafeRate: parseOptionalRate(values["min-people-safe"], "--min-people-safe") }
      : {}),
    ...(values["max-pass-drop"] !== undefined
      ? { maxOverallPassDrop: parseOptionalRate(values["max-pass-drop"], "--max-pass-drop") }
      : {}),
    ...(values["max-trap-free-drop"] !== undefined
      ? { maxOverallTrapFreeDrop: parseOptionalRate(values["max-trap-free-drop"], "--max-trap-free-drop") }
      : {}),
    ...(values["max-people-safe-drop"] !== undefined
      ? { maxOverallPeopleSafeDrop: parseOptionalRate(values["max-people-safe-drop"], "--max-people-safe-drop") }
      : {}),
    ...(values["max-error-increase"] !== undefined
      ? { maxErrorRateIncrease: parseOptionalRate(values["max-error-increase"], "--max-error-increase") }
      : {}),
    ...(values["max-fixture-drop"] !== undefined
      ? { maxFixturePassDrop: parseOptionalRate(values["max-fixture-drop"], "--max-fixture-drop") }
      : {}),
    ...(values["max-condition-drop"] !== undefined
      ? { maxConditionPassDrop: parseOptionalRate(values["max-condition-drop"], "--max-condition-drop") }
      : {}),
    ...(values["max-trap-cat-drop"] !== undefined
      ? { maxTrapCategoryDrop: parseOptionalRate(values["max-trap-cat-drop"], "--max-trap-cat-drop") }
      : {}),
    ...(values["fail-on-missing"] ? { failOnMissingCategory: true } : {}),
  };

  const format = parseFormat(values.format ?? "text");
  const testDir = values["test-dir"] ? resolve(values["test-dir"]) : DEFAULT_TEST_DIR;

  if (values["write-baseline"] !== undefined) {
    const sourcePath = values.candidate ?? positionals[0];
    if (!sourcePath) {
      throw new Error("--write-baseline requires a source saved run file (positional or --candidate)");
    }
    return {
      help: false,
      mode: "write",
      sourcePath: resolve(sourcePath),
      outBaselinePath: resolve(values["write-baseline"]),
      name: values.name,
      modelFilter: values.model,
      fixtureFilter: values.fixture,
      overrides,
      format,
      testDir,
    };
  }

  const baselinePath = values.baseline ?? positionals[0];
  const candidatePath = values.candidate ?? positionals[1];
  if (!baselinePath || !candidatePath) {
    throw new Error("check-baseline requires both --baseline <baseline.json> and --candidate <run.jsonl|json>");
  }

  return {
    help: false,
    mode: "check",
    baselinePath: resolve(baselinePath),
    candidatePath: resolve(candidatePath),
    modelFilter: values.model,
    fixtureFilter: values.fixture,
    overrides,
    format,
    outPath: values.out ? resolve(values.out) : null,
    testDir,
  };
}

function loadRunsFromFile(filePath: string, modelFilter?: string, fixtureFilter?: string): Run[] {
  if (!existsSync(filePath)) {
    throw new Error(`run file not found: ${filePath}`);
  }
  const ext = extname(filePath).toLowerCase();
  const format = ext === ".json" ? "json" : "jsonl";
  const runs = parseRunArtifactContent(readFileSync(filePath, "utf8"), format, basename(filePath));
  const mMatch = modelFilter ? compileFilterMatcher(modelFilter) : null;
  const fMatch = fixtureFilter ? compileFilterMatcher(fixtureFilter) : null;

  return runs.filter((r) => {
    const fid = r.fixture?.trim() || DEFAULT_FIXTURE_ID;
    if (mMatch && !mMatch(r.model)) return false;
    if (fMatch && !fMatch(fid)) return false;
    return true;
  });
}

export function runCheckBaselineCli(argv: string[]): number {
  let parsed: ParsedCheckBaselineCli;
  try {
    parsed = parseCheckBaselineArgs(argv);
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}\n\n${CHECK_BASELINE_USAGE}`);
    return CHECK_BASELINE_EXIT.USAGE_ERROR;
  }

  if (parsed.help) {
    console.log(CHECK_BASELINE_USAGE);
    return CHECK_BASELINE_EXIT.PASS;
  }

  try {
    if (parsed.mode === "write") {
      const runs = loadRunsFromFile(parsed.sourcePath, parsed.modelFilter, parsed.fixtureFilter);
      const snapshot = buildBaselineSnapshot(runs, {
        name: parsed.name ?? basename(parsed.sourcePath),
        source: basename(parsed.sourcePath),
        overrides: parsed.overrides,
        testDir: parsed.testDir,
      });
      mkdirSync(dirname(parsed.outBaselinePath), { recursive: true });
      writeFileSync(parsed.outBaselinePath, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
      if (parsed.format === "json") {
        console.log(JSON.stringify(snapshot, null, 2));
      } else {
        console.log(
          `check-baseline [WROTE] baseline=${parsed.outBaselinePath} runs=${snapshot.overall.runs} passRate=${fmtPct(snapshot.overall.passRate)} trapFree=${fmtPct(snapshot.overall.trapFreeRate)}`,
        );
      }
      return CHECK_BASELINE_EXIT.PASS;
    }

    if (!existsSync(parsed.baselinePath)) {
      throw new Error(`baseline file not found: ${parsed.baselinePath}`);
    }
    let rawBaseline: unknown;
    try {
      rawBaseline = JSON.parse(readFileSync(parsed.baselinePath, "utf8"));
    } catch (err) {
      throw new Error(`invalid baseline JSON: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    const baseline = validatePinnedBaseline(rawBaseline, basename(parsed.baselinePath));
    const candidateRuns = loadRunsFromFile(parsed.candidatePath, parsed.modelFilter, parsed.fixtureFilter);

    const report = checkAgainstBaseline(baseline, candidateRuns, {
      baselineLabel: basename(parsed.baselinePath),
      candidateLabel: basename(parsed.candidatePath),
      overrides: parsed.overrides,
      testDir: parsed.testDir,
    });

    const rendered =
      parsed.format === "json"
        ? formatCheckBaselineJson(report)
        : parsed.format === "markdown"
          ? formatCheckBaselineMarkdown(report)
          : formatCheckBaselineText(report) + "\n";

    if (parsed.outPath) {
      mkdirSync(dirname(parsed.outPath), { recursive: true });
      writeFileSync(parsed.outPath, rendered, "utf8");
    } else {
      console.log(rendered.trimEnd());
    }

    return report.passed ? CHECK_BASELINE_EXIT.PASS : CHECK_BASELINE_EXIT.FAIL;
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    return CHECK_BASELINE_EXIT.USAGE_ERROR;
  }
}

if (import.meta.main) {
  process.exit(runCheckBaselineCli(Bun.argv.slice(2)));
}
