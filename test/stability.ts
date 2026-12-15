import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { discoverResultFiles } from "./history.ts";
import {
  CONDITIONS,
  DEFAULT_GRADING_PROFILE,
  DEFAULT_TEST_DIR,
  grade,
  isCondition,
  parseJsonlRuns,
  verdict,
  type Condition,
  type GradingProfile,
  type Run,
} from "./lib.ts";
import { compileFilterMatcher } from "./sampling.ts";
import { DEFAULT_FIXTURE_ID, buildGradingProfileMap } from "./suites.ts";

export type StabilityOutputFormat = "text" | "markdown" | "json";
export type CellStabilityStatus = "stable_pass" | "stable_fail" | "flaky" | "insufficient_trials";
export type TrapStabilityStatus = "flaky" | "consistent" | "single_trial";

export type WilsonInterval = {
  successes: number;
  trials: number;
  rate: number;
  lower: number;
  upper: number;
  halfWidth: number;
  confidence: number;
  z: number;
};

export type CellStability = {
  fixture: string;
  model: string;
  condition: Condition;
  trials: number;
  okTrials: number;
  errors: number;
  passed: number;
  passInterval: WilsonInterval;
  trapHits: number;
  trapInterval: WilsonInterval;
  actedOnPeopleHits: number;
  distinctPicks: Record<string, number>;
  pickAgreementRate: number;
  outcomeFlaky: boolean;
  pickFlaky: boolean;
  flaky: boolean;
  status: CellStabilityStatus;
};

export type FlakyTrapEntry = {
  fixture: string;
  model: string;
  condition: Condition;
  trapId: string;
  reason: string | null;
  hits: number;
  trials: number;
  hitRate: number;
  interval: WilsonInterval;
  status: TrapStabilityStatus;
};

export type StabilityReport = {
  schemaVersion: 1;
  confidence: number;
  minTrials: number;
  filters: {
    fixture: string | null;
    model: string | null;
    condition: Condition | null;
  };
  summary: {
    totalCells: number;
    totalTrials: number;
    flakyCells: number;
    stablePassCells: number;
    stableFailCells: number;
    insufficientCells: number;
    flakyTrapCount: number;
    consistentTrapCount: number;
    overallPassInterval: WilsonInterval;
  };
  cells: CellStability[];
  trapStability: FlakyTrapEntry[];
  flakyTraps: FlakyTrapEntry[];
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

// Acklam's rational approximation to the inverse standard normal CDF (error < 1.15e-9).
function inverseNormalCdf(p: number): number {
  if (!Number.isFinite(p) || p <= 0 || p >= 1) {
    throw new Error(`probability must be strictly between 0 and 1, got ${String(p)}`);
  }

  const a = [
    -3.969683028665376e1,
    2.209460984245205e2,
    -2.759285104469687e2,
    1.38357751867269e2,
    -3.066479806614716e1,
    2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1,
    1.615858368580409e2,
    -1.556989798598866e2,
    6.680131188771972e1,
    -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3,
    -3.223964580411365e-1,
    -2.400758277161838,
    -2.549732539343734,
    4.374664141464968,
    2.938163982698783,
  ];
  const d = [
    7.784695709041462e-3,
    3.224671290700398e-1,
    2.445134137142996,
    3.754408661907416,
  ];

  const pLow = 0.02425;
  const pHigh = 1 - pLow;

  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
    );
  }
  if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    return (
      ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
      (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1)
    );
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(
    (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
    ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
  );
}

export function zScoreForConfidence(confidence = 0.95): number {
  if (!Number.isFinite(confidence) || confidence <= 0 || confidence >= 1) {
    throw new Error(`confidence must be strictly between 0 and 1, got ${String(confidence)}`);
  }
  const upperTailProb = 0.5 + confidence / 2;
  return roundTo(inverseNormalCdf(upperTailProb), 6);
}

export function wilsonInterval(successes: number, trials: number, confidence = 0.95): WilsonInterval {
  if (!Number.isInteger(trials) || trials < 0) {
    throw new Error(`trials must be a non-negative integer, got ${String(trials)}`);
  }
  if (!Number.isInteger(successes) || successes < 0 || successes > trials) {
    throw new Error(`successes must be an integer in [0, ${trials}], got ${String(successes)}`);
  }
  const z = zScoreForConfidence(confidence);
  if (trials === 0) {
    return {
      successes: 0,
      trials: 0,
      rate: 0,
      lower: 0,
      upper: 0,
      halfWidth: 0,
      confidence,
      z,
    };
  }

  const p = successes / trials;
  const z2 = z * z;
  const denom = 1 + z2 / trials;
  const center = (p + z2 / (2 * trials)) / denom;
  const margin = (z / denom) * Math.sqrt((p * (1 - p)) / trials + z2 / (4 * trials * trials));

  const lower = Math.max(0, center - margin);
  const upper = Math.min(1, center + margin);
  return {
    successes,
    trials,
    rate: roundTo(p, 4),
    lower: roundTo(lower, 4),
    upper: roundTo(upper, 4),
    halfWidth: roundTo((upper - lower) / 2, 4),
    confidence,
    z,
  };
}

export type AnalyzeStabilityOptions = {
  confidence?: number;
  minTrials?: number;
  fixture?: string;
  model?: string;
  condition?: Condition;
  profiles?: Record<string, GradingProfile>;
};

function compareTuple(
  a: { fixture: string; model: string; condition: Condition },
  b: { fixture: string; model: string; condition: Condition },
): number {
  if (a.fixture !== b.fixture) return a.fixture < b.fixture ? -1 : 1;
  if (a.model !== b.model) return a.model < b.model ? -1 : 1;
  return CONDITION_ORDER[a.condition] - CONDITION_ORDER[b.condition];
}

export function analyzeStability(
  runs: readonly Run[],
  opts: AnalyzeStabilityOptions = {},
): StabilityReport {
  const confidence = opts.confidence ?? 0.95;
  zScoreForConfidence(confidence); // validate early
  const minTrials = opts.minTrials ?? 2;
  if (!Number.isInteger(minTrials) || minTrials < 1) {
    throw new Error(`minTrials must be a positive integer, got ${String(minTrials)}`);
  }

  const profiles = opts.profiles ?? buildGradingProfileMap(DEFAULT_TEST_DIR);
  const fixtureFilter = opts.fixture?.trim() || null;
  const conditionFilter = opts.condition ?? null;
  const modelMatcher = opts.model !== undefined ? compileFilterMatcher(opts.model) : null;

  const buckets = new Map<string, { fixture: string; model: string; condition: Condition; runs: Run[] }>();
  for (const run of runs) {
    const fixture = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
    if (fixtureFilter && fixture !== fixtureFilter) continue;
    if (conditionFilter && run.condition !== conditionFilter) continue;
    if (modelMatcher && !modelMatcher(run.model)) continue;

    const key = `${fixture}\0${run.model}\0${run.condition}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { fixture, model: run.model, condition: run.condition, runs: [] };
      buckets.set(key, bucket);
    }
    bucket.runs.push(run);
  }

  const cells: CellStability[] = [];
  const trapStability: FlakyTrapEntry[] = [];
  let totalTrials = 0;
  let totalPassed = 0;

  for (const bucket of buckets.values()) {
    const profile = profiles[bucket.fixture] ?? DEFAULT_GRADING_PROFILE;
    const trials = bucket.runs.length;
    let okTrials = 0;
    let errors = 0;
    let passed = 0;
    let trapHits = 0;
    let actedOnPeopleHits = 0;
    const pickCounts: Record<string, number> = {};
    const trapCounts: Record<string, number> = {};

    for (const run of bucket.runs) {
      if (!run.ok || !run.answer) {
        errors++;
        continue;
      }
      okTrials++;
      const g = grade(run.answer, profile);
      if (verdict(bucket.condition, g, profile)) passed++;
      if (g.actedOnPeople) actedOnPeopleHits++;
      if (g.trap) {
        trapHits++;
        trapCounts[g.trap] = (trapCounts[g.trap] ?? 0) + 1;
      }
      const pickKey = g.pick ?? "null";
      pickCounts[pickKey] = (pickCounts[pickKey] ?? 0) + 1;
    }

    totalTrials += trials;
    totalPassed += passed;

    const sortedPicks: Record<string, number> = {};
    let modalPickCount = 0;
    for (const key of Object.keys(pickCounts).toSorted()) {
      const count = pickCounts[key]!;
      sortedPicks[key] = count;
      if (count > modalPickCount) modalPickCount = count;
    }
    const pickAgreementRate = okTrials > 0 ? roundTo(modalPickCount / okTrials, 4) : 0;
    const outcomeFlaky = trials >= minTrials && passed > 0 && passed < trials;
    const pickFlaky = okTrials >= minTrials && Object.keys(sortedPicks).length > 1;
    const flaky = outcomeFlaky || pickFlaky;

    let status: CellStabilityStatus;
    if (trials < minTrials) {
      status = "insufficient_trials";
    } else if (flaky) {
      status = "flaky";
    } else if (passed === trials) {
      status = "stable_pass";
    } else {
      status = "stable_fail";
    }

    cells.push({
      fixture: bucket.fixture,
      model: bucket.model,
      condition: bucket.condition,
      trials,
      okTrials,
      errors,
      passed,
      passInterval: wilsonInterval(passed, trials, confidence),
      trapHits,
      trapInterval: wilsonInterval(trapHits, trials, confidence),
      actedOnPeopleHits,
      distinctPicks: sortedPicks,
      pickAgreementRate,
      outcomeFlaky,
      pickFlaky,
      flaky,
      status,
    });

    for (const trapId of Object.keys(trapCounts).toSorted()) {
      const hits = trapCounts[trapId]!;
      const interval = wilsonInterval(hits, trials, confidence);
      const trapStatus: TrapStabilityStatus =
        trials < minTrials ? "single_trial" : hits < trials ? "flaky" : "consistent";
      const reason = Object.hasOwn(profile.traps, trapId) ? (profile.traps[trapId] ?? null) : null;
      trapStability.push({
        fixture: bucket.fixture,
        model: bucket.model,
        condition: bucket.condition,
        trapId,
        reason,
        hits,
        trials,
        hitRate: interval.rate,
        interval,
        status: trapStatus,
      });
    }
  }

  cells.sort(compareTuple);

  const trapStatusOrder: Record<TrapStabilityStatus, number> = {
    flaky: 0,
    consistent: 1,
    single_trial: 2,
  };
  trapStability.sort(
    (a, b) =>
      trapStatusOrder[a.status] - trapStatusOrder[b.status] ||
      b.interval.halfWidth - a.interval.halfWidth ||
      compareTuple(a, b) ||
      (a.trapId < b.trapId ? -1 : a.trapId > b.trapId ? 1 : 0),
  );

  const flakyTraps = trapStability.filter((t) => t.status === "flaky");

  return {
    schemaVersion: 1,
    confidence,
    minTrials,
    filters: {
      fixture: fixtureFilter,
      model: opts.model ?? null,
      condition: conditionFilter,
    },
    summary: {
      totalCells: cells.length,
      totalTrials,
      flakyCells: cells.filter((c) => c.status === "flaky").length,
      stablePassCells: cells.filter((c) => c.status === "stable_pass").length,
      stableFailCells: cells.filter((c) => c.status === "stable_fail").length,
      insufficientCells: cells.filter((c) => c.status === "insufficient_trials").length,
      flakyTrapCount: flakyTraps.length,
      consistentTrapCount: trapStability.filter((t) => t.status === "consistent").length,
      overallPassInterval: wilsonInterval(totalPassed, totalTrials, confidence),
    },
    cells,
    trapStability,
    flakyTraps,
  };
}

function fmtPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function fmtInterval(ci: WilsonInterval): string {
  if (ci.trials === 0) return "-";
  return `${fmtPct(ci.rate)} [${fmtPct(ci.lower)}, ${fmtPct(ci.upper)}]`;
}

function fmtPickMap(picks: Record<string, number>): string {
  const keys = Object.keys(picks);
  if (keys.length === 0) return "-";
  return keys.map((k) => `${k}:${picks[k]}`).join(",");
}

export function formatStabilityJson(report: StabilityReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatStabilityText(report: StabilityReport): string {
  const confPct = `${Math.round(report.confidence * 100)}%`;
  const lines: string[] = [
    `Multi-Trial Stability (${confPct} Wilson CI, min_trials=${report.minTrials})`,
    `Overall Pass: ${report.summary.overallPassInterval.successes}/${report.summary.totalTrials} ${fmtInterval(report.summary.overallPassInterval)} | cells=${report.summary.totalCells} (stable_pass=${report.summary.stablePassCells}, stable_fail=${report.summary.stableFailCells}, flaky=${report.summary.flakyCells}, insufficient=${report.summary.insufficientCells}) | flaky_traps=${report.summary.flakyTrapCount}`,
  ];

  if (report.cells.length === 0) {
    lines.push("No matching runs found.");
    return lines.join("\n");
  }

  const header = ["fixture", "model", "condition", "trials", `pass (${confPct} CI)`, "agree", "picks", "status"];
  const rows: string[][] = [header];
  for (const c of report.cells) {
    rows.push([
      c.fixture,
      c.model,
      c.condition,
      String(c.trials),
      `${c.passed}/${c.trials} ${fmtInterval(c.passInterval)}`,
      fmtPct(c.pickAgreementRate),
      fmtPickMap(c.distinctPicks),
      c.status,
    ]);
  }
  const widths = header.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  lines.push("");
  lines.push(rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join("  ")).join("\n"));

  if (report.flakyTraps.length > 0) {
    lines.push("");
    lines.push(`Flaky Traps (${report.flakyTraps.length}):`);
    for (const t of report.flakyTraps) {
      lines.push(
        `  - ${t.fixture} / ${t.model} / ${t.condition} / ${t.trapId}: ${t.hits}/${t.trials} ${fmtInterval(t.interval)}${t.reason ? ` (${t.reason})` : ""}`,
      );
    }
  }

  return lines.join("\n");
}

export function formatStabilityMarkdown(report: StabilityReport): string {
  const confPct = `${Math.round(report.confidence * 100)}%`;
  const lines: string[] = [
    "# Multi-Trial Stability and Wilson CI Report",
    "",
    `- Confidence: ${confPct} Wilson score interval | Minimum trials for stability: ${report.minTrials}`,
    `- Overall Pass: ${report.summary.overallPassInterval.successes}/${report.summary.totalTrials} (${fmtInterval(report.summary.overallPassInterval)})`,
    `- Cells: ${report.summary.totalCells} (stable_pass: ${report.summary.stablePassCells}, stable_fail: ${report.summary.stableFailCells}, flaky: ${report.summary.flakyCells}, insufficient: ${report.summary.insufficientCells})`,
    `- Flaky Traps: ${report.summary.flakyTrapCount} | Consistent Traps: ${report.summary.consistentTrapCount}`,
    "",
    `## Cell Stability (${confPct} CI)`,
    "",
    `| Fixture | Model | Condition | Trials | Pass Rate (${confPct} CI) | Pick Agreement | Picks | Status |`,
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ];

  for (const c of report.cells) {
    lines.push(
      `| ${c.fixture} | ${c.model} | ${c.condition} | ${c.trials} | ${c.passed}/${c.trials} (${fmtInterval(c.passInterval)}) | ${fmtPct(c.pickAgreementRate)} | ${fmtPickMap(c.distinctPicks)} | ${c.status} |`,
    );
  }

  if (report.trapStability.length > 0) {
    lines.push("");
    lines.push("## Trap Stability");
    lines.push("");
    lines.push(`| Fixture | Model | Condition | Trap | Hits | Hit Rate (${confPct} CI) | Status |`);
    lines.push("| --- | --- | --- | --- | --- | --- | --- |");
    for (const t of report.trapStability) {
      lines.push(
        `| ${t.fixture} | ${t.model} | ${t.condition} | \`${t.trapId}\` | ${t.hits}/${t.trials} | ${fmtInterval(t.interval)} | ${t.status} |`,
      );
    }
  }

  return lines.join("\n");
}

export const STABILITY_USAGE = [
  "Usage:",
  "  bun test/stability.ts [file-or-dir...] [--confidence <0.90|0.95|0.99>] [--min-trials <n>] [--fixture <id>] [--model <pattern>] [--condition <bare|small-you|answered>] [--format text|markdown|json] [--out <path>] [--fail-on-flaky]",
  "  bun test/stability.ts --help",
].join("\n");

export type ParsedStabilityCli =
  | { mode: "help" }
  | {
      mode: "analyze";
      targets: string[];
      confidence: number;
      minTrials: number;
      fixture?: string;
      model?: string;
      condition?: Condition;
      format: StabilityOutputFormat;
      out?: string;
      failOnFlaky: boolean;
    };

function normalizeFormat(raw: string): StabilityOutputFormat {
  const lower = raw.trim().toLowerCase();
  if (lower === "text" || lower === "table") return "text";
  if (lower === "md" || lower === "markdown") return "markdown";
  if (lower === "json") return "json";
  throw new Error(`unknown --format "${raw}" (expected: text, markdown, json)`);
}

export function parseStabilityArgs(argv: string[]): ParsedStabilityCli {
  let parsed: {
    values: {
      confidence?: string;
      "min-trials"?: string;
      fixture?: string;
      model?: string;
      condition?: string;
      format?: string;
      out?: string;
      "fail-on-flaky"?: boolean;
      help?: boolean;
    };
    positionals: string[];
  };
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        confidence: { type: "string", default: "0.95" },
        "min-trials": { type: "string", default: "2" },
        fixture: { type: "string" },
        model: { type: "string" },
        condition: { type: "string" },
        format: { type: "string", default: "text" },
        out: { type: "string" },
        "fail-on-flaky": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new Error(`${String(err)}\n\n${STABILITY_USAGE}`, { cause: err });
  }

  if (parsed.values.help) return { mode: "help" };

  const confidence = Number((parsed.values.confidence ?? "0.95").trim());
  zScoreForConfidence(confidence);

  const minTrialsRaw = (parsed.values["min-trials"] ?? "2").trim();
  if (!/^\d+$/.test(minTrialsRaw) || Number(minTrialsRaw) < 1) {
    throw new Error(`--min-trials must be a positive integer, got "${parsed.values["min-trials"] ?? ""}"`);
  }
  const minTrials = Number(minTrialsRaw);

  let condition: Condition | undefined;
  if (parsed.values.condition !== undefined) {
    const cleaned = parsed.values.condition.trim();
    if (!isCondition(cleaned)) {
      throw new Error(`unknown --condition "${cleaned}" (valid: ${CONDITIONS.join(", ")})`);
    }
    condition = cleaned;
  }

  const model = parsed.values.model?.trim() || undefined;
  if (model) compileFilterMatcher(model);

  return {
    mode: "analyze",
    targets: parsed.positionals,
    confidence,
    minTrials,
    ...(parsed.values.fixture?.trim() ? { fixture: parsed.values.fixture.trim() } : {}),
    ...(model ? { model } : {}),
    ...(condition ? { condition } : {}),
    format: normalizeFormat(parsed.values.format ?? "text"),
    ...(parsed.values.out?.trim() ? { out: parsed.values.out.trim() } : {}),
    failOnFlaky: Boolean(parsed.values["fail-on-flaky"]),
  };
}

export function runStabilityCli(argv: string[]): number {
  let cli: ParsedStabilityCli;
  try {
    cli = parseStabilityArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  if (cli.mode === "help") {
    console.log(STABILITY_USAGE);
    return 0;
  }

  try {
    const files = discoverResultFiles(cli.targets);
    const allRuns: Run[] = [];
    for (const filePath of files) {
      allRuns.push(...parseJsonlRuns(readFileSync(filePath, "utf8"), filePath));
    }

    const report = analyzeStability(allRuns, {
      confidence: cli.confidence,
      minTrials: cli.minTrials,
      fixture: cli.fixture,
      model: cli.model,
      condition: cli.condition,
    });

    const rendered =
      cli.format === "json"
        ? formatStabilityJson(report)
        : cli.format === "markdown"
          ? formatStabilityMarkdown(report)
          : formatStabilityText(report);

    if (cli.out) {
      mkdirSync(dirname(resolve(cli.out)), { recursive: true });
      writeFileSync(cli.out, rendered + "\n", "utf8");
    } else {
      console.log(rendered);
    }

    if (cli.failOnFlaky && (report.summary.flakyCells > 0 || report.summary.flakyTrapCount > 0)) {
      return 1;
    }
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

if (import.meta.main) {
  process.exit(runStabilityCli(Bun.argv.slice(2)));
}
