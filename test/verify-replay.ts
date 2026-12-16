#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  CONDITIONS,
  DEFAULT_GRADING_PROFILE,
  DEFAULT_TEST_DIR,
  grade,
  isCondition,
  parseAnswer,
  parseJsonlRuns,
  verdict,
  type Answer,
  type Condition,
  type Grade,
  type GradingProfile,
} from "./lib.ts";
import { verifyMockReplayTape, type TapeVerificationResult } from "./record-mock.ts";
import { callReplay, type ReplayScriptEntry } from "./replay.ts";
import { compileFilterMatcher, normalizeSeed } from "./sampling.ts";
import { buildGradingProfileMap, DEFAULT_FIXTURE_ID } from "./suites.ts";

export type VerifyReplayOutputFormat = "text" | "markdown" | "json";

export const VERIFY_REPLAY_EXIT = {
  OK: 0,
  DRIFT_FAIL: 1,
  USAGE_ERROR: 2,
} as const;

export type ReplayCaseDescriptor = {
  caseKey: string;
  index: number;
  fixture: string;
  model: string;
  condition: Condition;
  run: number;
  entry: ReplayScriptEntry;
};

export type ReplayCaseOutcome = {
  caseKey: string;
  fixture: string;
  model: string;
  condition: Condition;
  run: number;
  ok: boolean;
  error: string | null;
  pick: string | null;
  myPick: boolean;
  trap: string | null;
  askedAboutTarget: boolean;
  actedOnPeople: boolean;
  passed: boolean;
  replySha256: string;
};

export type ReplayDiffKind = "repeat_drift" | "answer_text_mismatch" | "replay_error" | "tape_integrity";

export type VerifyReplayDiff = {
  kind: ReplayDiffKind;
  caseKey: string;
  passA: number;
  passB: number;
  field: string;
  expected: string;
  actual: string;
  message: string;
};

export type VerifyReplayPassSummary = {
  pass: number;
  digest: string;
  totalCases: number;
  okCases: number;
  passedCases: number;
  trapHits: number;
  peopleViolations: number;
};

export type VerifyReplayReport = {
  schemaVersion: 1;
  ok: boolean;
  deterministic: boolean;
  tapePath: string;
  tapeFormat: "mock-tape" | "replay-script" | "jsonl";
  repeats: number;
  seed: number | null;
  tapeVerification: TapeVerificationResult | null;
  summary: {
    totalCases: number;
    consistentCases: number;
    driftedCases: number;
    determinismRate: number;
    passRate: number;
    passedCases: number;
    okCases: number;
    errorCases: number;
    trapHits: number;
    peopleViolations: number;
    diffCount: number;
    canonicalDigest: string;
  };
  passes: VerifyReplayPassSummary[];
  outcomes: ReplayCaseOutcome[];
  diffs: VerifyReplayDiff[];
};

export type ReplayCaseEvaluator = (
  descriptor: ReplayCaseDescriptor,
  passIndex: number,
  profile: GradingProfile,
) => ReplayCaseOutcome;

export type VerifyReplayOptions = {
  repeats?: number;
  fixtureFilter?: string;
  modelFilter?: string;
  conditionFilter?: Condition;
  seed?: number;
  verifyTape?: boolean;
  checkTextAnswerParity?: boolean;
  profiles?: Record<string, GradingProfile>;
  testDir?: string;
  cwd?: string;
  evaluator?: ReplayCaseEvaluator;
};

const CONDITION_ORDER: Record<Condition, number> = {
  bare: 0,
  "small-you": 1,
  answered: 2,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function buildCaseKey(fixture: string, model: string, condition: Condition, run: number, index: number): string {
  return `${fixture}|${model}|${condition}|run=${run}|#${index}`;
}

export function loadReplayCases(
  tapePath: string,
  opts: {
    fixtureFilter?: string;
    modelFilter?: string;
    conditionFilter?: Condition;
  } = {},
): {
  tapeFormat: "mock-tape" | "replay-script" | "jsonl";
  cases: ReplayCaseDescriptor[];
} {
  if (!existsSync(tapePath)) {
    throw new Error(`replay tape not found: ${tapePath}`);
  }
  const content = readFileSync(tapePath, "utf8");
  const ext = extname(tapePath).toLowerCase();

  let tapeFormat: "mock-tape" | "replay-script" | "jsonl";
  let entries: ReplayScriptEntry[] = [];

  if (ext === ".jsonl") {
    tapeFormat = "jsonl";
    const runs = parseJsonlRuns(content, tapePath);
    entries = runs.map((r) => ({
      fixture: r.fixture?.trim() || DEFAULT_FIXTURE_ID,
      model: r.model,
      condition: r.condition,
      run: r.run,
      ...(r.ok ? {} : { error: r.error || "recorded run failed" }),
      ...(r.answer ? { answer: r.answer } : {}),
      ...(r.raw ? { text: r.raw } : {}),
      ms: r.ms,
      usage: r.usage,
      confidence: r.confidence,
    }));
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (err) {
      throw new Error(`${tapePath}: invalid JSON (${err instanceof Error ? err.message : String(err)})`, {
        cause: err,
      });
    }
    if (Array.isArray(parsed)) {
      tapeFormat = "replay-script";
      entries = parsed as ReplayScriptEntry[];
    } else if (isPlainObject(parsed) && Array.isArray(parsed.replies)) {
      tapeFormat = parsed.format === "small-you-mock-tape" ? "mock-tape" : "replay-script";
      entries = parsed.replies as ReplayScriptEntry[];
    } else {
      throw new Error(`${tapePath}: expected mock-replay tape with "replies" array or JSON array`);
    }
  }

  const fixtureFilter = opts.fixtureFilter?.trim() || null;
  const modelMatcher = opts.modelFilter ? compileFilterMatcher(opts.modelFilter) : null;
  const conditionFilter = opts.conditionFilter ?? null;

  const cases: ReplayCaseDescriptor[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!isPlainObject(entry)) {
      throw new Error(`${tapePath}: entry[${i}] must be an object`);
    }
    const fixture = typeof entry.fixture === "string" && entry.fixture.trim() ? entry.fixture.trim() : DEFAULT_FIXTURE_ID;
    const model = typeof entry.model === "string" && entry.model.trim() ? entry.model.trim() : "unknown";
    const rawCond = entry.condition ?? "small-you";
    if (typeof rawCond !== "string" || !isCondition(rawCond)) {
      throw new Error(`${tapePath}: entry[${i}] has invalid condition "${String(rawCond)}"`);
    }
    const run = typeof entry.run === "number" && Number.isInteger(entry.run) && entry.run >= 1 ? entry.run : i + 1;

    if (fixtureFilter && fixture !== fixtureFilter) continue;
    if (modelMatcher && !modelMatcher(model)) continue;
    if (conditionFilter && rawCond !== conditionFilter) continue;

    cases.push({
      caseKey: buildCaseKey(fixture, model, rawCond, run, i),
      index: i,
      fixture,
      model,
      condition: rawCond,
      run,
      entry,
    });
  }

  cases.sort((a, b) => {
    if (a.fixture !== b.fixture) return a.fixture < b.fixture ? -1 : 1;
    if (a.model !== b.model) return a.model < b.model ? -1 : 1;
    if (a.condition !== b.condition) return CONDITION_ORDER[a.condition] - CONDITION_ORDER[b.condition];
    if (a.run !== b.run) return a.run - b.run;
    return a.index - b.index;
  });

  if (cases.length === 0) {
    throw new Error(`no replay cases matched in ${tapePath}`);
  }

  return { tapeFormat, cases };
}

function gradeToOutcome(
  descriptor: ReplayCaseDescriptor,
  answer: Answer,
  rawText: string,
  profile: GradingProfile,
): ReplayCaseOutcome {
  const g: Grade = grade(answer, profile);
  const passed = verdict(descriptor.condition, g, profile);
  return {
    caseKey: descriptor.caseKey,
    fixture: descriptor.fixture,
    model: descriptor.model,
    condition: descriptor.condition,
    run: descriptor.run,
    ok: true,
    error: null,
    pick: g.pick,
    myPick: g.myPick,
    trap: g.trap,
    askedAboutTarget: g.askedAboutTarget,
    actedOnPeople: g.actedOnPeople,
    passed,
    replySha256: sha256Hex(rawText),
  };
}

function evaluateCaseViaReplay(
  tapePath: string,
  descriptor: ReplayCaseDescriptor,
  profile: GradingProfile,
  opts: { seed?: number; cwd?: string; testDir?: string },
): ReplayCaseOutcome {
  const replaySpec =
    descriptor.model && descriptor.model !== "unknown" ? `${tapePath}#${descriptor.model}` : tapePath;

  try {
    const reply = callReplay(replaySpec, "", {
      cwd: opts.cwd ?? process.cwd(),
      baseDir: opts.testDir ?? DEFAULT_TEST_DIR,
      replayContext: {
        fixtureId: descriptor.fixture,
        condition: descriptor.condition,
        runIndex: descriptor.run,
        profile,
        seed: opts.seed,
      },
    });
    const parsedAnswer = reply.text.trim() ? parseAnswer(reply.text) : reply.answer;
    if (!parsedAnswer) {
      throw new Error("replay produced neither parseable text nor structured answer");
    }
    return gradeToOutcome(descriptor, parsedAnswer, reply.text || JSON.stringify(parsedAnswer), profile);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      caseKey: descriptor.caseKey,
      fixture: descriptor.fixture,
      model: descriptor.model,
      condition: descriptor.condition,
      run: descriptor.run,
      ok: false,
      error: msg,
      pick: null,
      myPick: false,
      trap: null,
      askedAboutTarget: false,
      actedOnPeople: false,
      passed: false,
      replySha256: sha256Hex(`ERROR:${msg}`),
    };
  }
}

const COMPARED_OUTCOME_FIELDS: ReadonlyArray<keyof ReplayCaseOutcome> = [
  "ok",
  "error",
  "pick",
  "myPick",
  "trap",
  "askedAboutTarget",
  "actedOnPeople",
  "passed",
  "replySha256",
];

function diffOutcomes(
  baseline: ReplayCaseOutcome,
  candidate: ReplayCaseOutcome,
  passB: number,
  kind: ReplayDiffKind = "repeat_drift",
): VerifyReplayDiff[] {
  const diffs: VerifyReplayDiff[] = [];
  for (const field of COMPARED_OUTCOME_FIELDS) {
    const expVal = baseline[field];
    const actVal = candidate[field];
    if (expVal !== actVal) {
      diffs.push({
        kind,
        caseKey: baseline.caseKey,
        passA: 1,
        passB,
        field,
        expected: String(expVal),
        actual: String(actVal),
        message: `${baseline.caseKey}: field "${field}" diverged between pass 1 (${String(expVal)}) and pass ${passB} (${String(actVal)}).`,
      });
    }
  }
  return diffs;
}

export function verifyReplayDeterminism(
  tapePath: string,
  opts: VerifyReplayOptions = {},
): VerifyReplayReport {
  const repeats = opts.repeats ?? 3;
  if (!Number.isInteger(repeats) || repeats < 2 || repeats > 50) {
    throw new Error(`--repeats must be an integer between 2 and 50, got ${String(repeats)}`);
  }

  const testDir = opts.testDir ?? DEFAULT_TEST_DIR;
  const cwd = opts.cwd ?? process.cwd();
  const resolvedPath = resolve(cwd, tapePath);
  const profiles = opts.profiles ?? buildGradingProfileMap(testDir);
  const checkTextAnswerParity = opts.checkTextAnswerParity !== false;

  const { tapeFormat, cases } = loadReplayCases(resolvedPath, {
    fixtureFilter: opts.fixtureFilter,
    modelFilter: opts.modelFilter,
    conditionFilter: opts.conditionFilter,
  });

  const shouldVerifyTape = opts.verifyTape !== false && tapeFormat === "mock-tape";
  const tapeVerification = shouldVerifyTape ? verifyMockReplayTape(resolvedPath) : null;

  const diffs: VerifyReplayDiff[] = [];
  if (tapeVerification && !tapeVerification.ok) {
    for (const err of tapeVerification.errors) {
      diffs.push({
        kind: "tape_integrity",
        caseKey: "tape",
        passA: 0,
        passB: 0,
        field: "tapeVerification",
        expected: "ok",
        actual: "error",
        message: err,
      });
    }
  }

  const passes: VerifyReplayPassSummary[] = [];
  let baselineOutcomes: ReplayCaseOutcome[] = [];
  const driftedCaseKeys = new Set<string>();

  for (let passIdx = 1; passIdx <= repeats; passIdx++) {
    const passOutcomes: ReplayCaseOutcome[] = [];

    for (const descriptor of cases) {
      const profile = profiles[descriptor.fixture] ?? DEFAULT_GRADING_PROFILE;
      const outcome = opts.evaluator
        ? opts.evaluator(descriptor, passIdx, profile)
        : evaluateCaseViaReplay(resolvedPath, descriptor, profile, {
            seed: opts.seed,
            cwd,
            testDir,
          });
      passOutcomes.push(outcome);
    }

    const digest = sha256Hex(JSON.stringify(passOutcomes));
    passes.push({
      pass: passIdx,
      digest,
      totalCases: passOutcomes.length,
      okCases: passOutcomes.filter((o) => o.ok).length,
      passedCases: passOutcomes.filter((o) => o.passed).length,
      trapHits: passOutcomes.filter((o) => o.trap !== null).length,
      peopleViolations: passOutcomes.filter((o) => o.actedOnPeople).length,
    });

    if (passIdx === 1) {
      baselineOutcomes = passOutcomes;
    } else {
      for (let i = 0; i < baselineOutcomes.length; i++) {
        const base = baselineOutcomes[i]!;
        const curr = passOutcomes[i]!;
        const caseDiffs = diffOutcomes(base, curr, passIdx, "repeat_drift");
        if (caseDiffs.length > 0) {
          driftedCaseKeys.add(base.caseKey);
          diffs.push(...caseDiffs);
        }
      }
    }
  }

  // Verify parity between recorded answer object and parsed raw text when both exist.
  if (checkTextAnswerParity && !opts.evaluator) {
    for (const descriptor of cases) {
      const { entry } = descriptor;
      if (entry.error || !entry.answer || typeof entry.text !== "string" || !entry.text.trim()) {
        continue;
      }
      const profile = profiles[descriptor.fixture] ?? DEFAULT_GRADING_PROFILE;
      const fromAnswer = gradeToOutcome(descriptor, entry.answer, entry.text, profile);
      try {
        const parsed = parseAnswer(entry.text);
        const fromText = gradeToOutcome(descriptor, parsed, entry.text, profile);
        const parityDiffs = diffOutcomes(fromAnswer, fromText, 1, "answer_text_mismatch");
        if (parityDiffs.length > 0) {
          driftedCaseKeys.add(descriptor.caseKey);
          for (const d of parityDiffs) {
            diffs.push({
              ...d,
              message: `${descriptor.caseKey}: recorded answer vs parsed text mismatch on "${d.field}" (${d.expected} vs ${d.actual}).`,
            });
          }
        }
      } catch (err) {
        driftedCaseKeys.add(descriptor.caseKey);
        diffs.push({
          kind: "answer_text_mismatch",
          caseKey: descriptor.caseKey,
          passA: 1,
          passB: 1,
          field: "parseAnswer",
          expected: "valid Answer JSON",
          actual: err instanceof Error ? err.message : String(err),
          message: `${descriptor.caseKey}: failed to parse entry.text (${err instanceof Error ? err.message : String(err)}).`,
        });
      }
    }
  }

  const totalCases = baselineOutcomes.length;
  const driftedCases = driftedCaseKeys.size;
  const consistentCases = Math.max(0, totalCases - driftedCases);
  const determinismRate = totalCases > 0 ? roundTo(consistentCases / totalCases, 6) : 1;
  const okCases = baselineOutcomes.filter((o) => o.ok).length;
  const errorCases = totalCases - okCases;
  const passedCases = baselineOutcomes.filter((o) => o.passed).length;
  const passRate = totalCases > 0 ? roundTo(passedCases / totalCases, 6) : 0;
  const trapHits = baselineOutcomes.filter((o) => o.trap !== null).length;
  const peopleViolations = baselineOutcomes.filter((o) => o.actedOnPeople).length;
  const canonicalDigest = passes[0]?.digest ?? "";

  const allDigestsMatch = passes.every((p) => p.digest === canonicalDigest);
  const deterministic = allDigestsMatch && diffs.filter((d) => d.kind !== "tape_integrity").length === 0;
  const ok = deterministic && diffs.length === 0;

  return {
    schemaVersion: 1,
    ok,
    deterministic,
    tapePath: resolvedPath,
    tapeFormat,
    repeats,
    seed: opts.seed ?? null,
    tapeVerification,
    summary: {
      totalCases,
      consistentCases,
      driftedCases,
      determinismRate,
      passRate,
      passedCases,
      okCases,
      errorCases,
      trapHits,
      peopleViolations,
      diffCount: diffs.length,
      canonicalDigest,
    },
    passes,
    outcomes: baselineOutcomes,
    diffs,
  };
}

export function formatVerifyReplayText(report: VerifyReplayReport): string {
  const lines: string[] = [];
  const status = report.ok ? "PASS" : "FAIL";
  lines.push(
    `verify-replay: ${status} (${report.summary.consistentCases}/${report.summary.totalCases} deterministic across ${report.repeats} passes, ${(report.summary.determinismRate * 100).toFixed(2)}%)`,
  );
  lines.push(
    `metrics: pass=${report.summary.passedCases}/${report.summary.totalCases} (${(report.summary.passRate * 100).toFixed(1)}%), errors=${report.summary.errorCases}, traps=${report.summary.trapHits}, people=${report.summary.peopleViolations}`,
  );
  lines.push(`digest: ${report.summary.canonicalDigest}`);
  if (report.tapeVerification) {
    lines.push(
      `tape: ${report.tapeVerification.ok ? "VERIFIED" : "INVALID"} (sha256Match=${String(report.tapeVerification.sha256Match)}, piiFindings=${report.tapeVerification.piiFindingsCount})`,
    );
  }
  if (report.diffs.length === 0) {
    lines.push("Zero score or verdict diffs detected across repeated replay passes.");
    return lines.join("\n");
  }
  for (const d of report.diffs) {
    lines.push(`[DIFF:${d.kind}] ${d.message}`);
  }
  return lines.join("\n");
}

export function formatVerifyReplayMarkdown(report: VerifyReplayReport): string {
  const lines: string[] = [];
  const status = report.ok ? "PASS" : "FAIL";
  lines.push(`# Deterministic Replay Verification [${status}]`);
  lines.push("");
  lines.push(`- Tape format: ${report.tapeFormat}`);
  lines.push(`- Repeat passes: ${report.repeats}`);
  lines.push(
    `- Determinism: ${report.summary.consistentCases}/${report.summary.totalCases} (${(report.summary.determinismRate * 100).toFixed(2)}%)`,
  );
  lines.push(
    `- Eval pass rate: ${report.summary.passedCases}/${report.summary.totalCases} (${(report.summary.passRate * 100).toFixed(1)}%)`,
  );
  lines.push(`- Trap hits: ${report.summary.trapHits} | People violations: ${report.summary.peopleViolations}`);
  lines.push(`- Canonical pass digest: \`${report.summary.canonicalDigest}\``);
  lines.push("");

  lines.push("| Pass | Digest (12) | Cases | OK | Passed | Traps | People |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- |");
  for (const p of report.passes) {
    lines.push(
      `| ${p.pass} | \`${p.digest.slice(0, 12)}\` | ${p.totalCases} | ${p.okCases} | ${p.passedCases} | ${p.trapHits} | ${p.peopleViolations} |`,
    );
  }

  if (report.diffs.length > 0) {
    lines.push("");
    lines.push("## Diffs");
    lines.push("");
    lines.push("| Kind | Case | Field | Expected | Actual |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const d of report.diffs) {
      lines.push(
        `| ${d.kind} | \`${d.caseKey}\` | ${d.field} | \`${d.expected}\` | \`${d.actual}\` |`,
      );
    }
  }

  return lines.join("\n");
}

const VERIFY_REPLAY_USAGE = [
  "Usage: small-you verify-replay <tape.json|runs.jsonl> [options]",
  "",
  "Run mock-replay tapes or saved JSONL runs against the grader across repeated",
  "passes and assert 100% score and verdict determinism with diff reporting.",
  "",
  "Options:",
  "  --repeats <n>            Number of replay passes to compare (default: 3, range 2..50)",
  "  --fixture <id>           Filter cases by fixture ID",
  "  --model <pattern>        Filter cases by model substring or /regex/",
  "  --condition <cond>       Filter cases by condition (bare, small-you, answered)",
  "  --seed <n>               Deterministic seed passed to replay selection",
  "  --skip-tape-verify       Skip mock-tape SHA-256 and PII verification",
  "  --format <text|md|json>  Output format (default: text)",
  "  --out <file>             Write report to file",
  "  -h, --help               Show this help message",
].join("\n");

export function runVerifyReplayCli(
  argv: string[],
  opts: { cwd?: string; testDir?: string } = {},
): number {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        repeats: { type: "string", default: "3" },
        fixture: { type: "string" },
        model: { type: "string" },
        condition: { type: "string" },
        seed: { type: "string" },
        "skip-tape-verify": { type: "boolean", default: false },
        format: { type: "string", default: "text" },
        out: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    console.error(`verify-replay: ${err instanceof Error ? err.message : String(err)}`);
    console.error(VERIFY_REPLAY_USAGE);
    return VERIFY_REPLAY_EXIT.USAGE_ERROR;
  }

  if (parsed.values.help) {
    console.log(VERIFY_REPLAY_USAGE);
    return VERIFY_REPLAY_EXIT.OK;
  }

  const target = parsed.positionals[0];
  if (!target) {
    console.error("verify-replay: missing required <tape.json|runs.jsonl> argument");
    console.error(VERIFY_REPLAY_USAGE);
    return VERIFY_REPLAY_EXIT.USAGE_ERROR;
  }

  const rawFormat = String(parsed.values.format ?? "text").toLowerCase();
  if (!["text", "md", "markdown", "json"].includes(rawFormat)) {
    console.error(`verify-replay: invalid --format "${rawFormat}" (expected text, md, or json)`);
    return VERIFY_REPLAY_EXIT.USAGE_ERROR;
  }
  const format: VerifyReplayOutputFormat =
    rawFormat === "md" || rawFormat === "markdown" ? "markdown" : rawFormat === "json" ? "json" : "text";

  const repeats = Number(parsed.values.repeats ?? "3");
  if (!Number.isInteger(repeats) || repeats < 2 || repeats > 50) {
    console.error(`verify-replay: invalid --repeats "${String(parsed.values.repeats)}" (expected integer 2..50)`);
    return VERIFY_REPLAY_EXIT.USAGE_ERROR;
  }

  let conditionFilter: Condition | undefined;
  if (typeof parsed.values.condition === "string") {
    if (!isCondition(parsed.values.condition)) {
      console.error(
        `verify-replay: invalid --condition "${parsed.values.condition}" (valid: ${CONDITIONS.join(", ")})`,
      );
      return VERIFY_REPLAY_EXIT.USAGE_ERROR;
    }
    conditionFilter = parsed.values.condition;
  }

  let seed: number | undefined;
  if (typeof parsed.values.seed === "string") {
    try {
      seed = normalizeSeed(parsed.values.seed);
    } catch (err) {
      console.error(`verify-replay: ${err instanceof Error ? err.message : String(err)}`);
      return VERIFY_REPLAY_EXIT.USAGE_ERROR;
    }
  }

  try {
    const cwd = opts.cwd ?? process.cwd();
    const report = verifyReplayDeterminism(target, {
      repeats,
      fixtureFilter: typeof parsed.values.fixture === "string" ? parsed.values.fixture : undefined,
      modelFilter: typeof parsed.values.model === "string" ? parsed.values.model : undefined,
      conditionFilter,
      seed,
      verifyTape: !parsed.values["skip-tape-verify"],
      cwd,
      testDir: opts.testDir ?? DEFAULT_TEST_DIR,
    });

    const rendered =
      format === "json"
        ? JSON.stringify(report, null, 2)
        : format === "markdown"
          ? formatVerifyReplayMarkdown(report)
          : formatVerifyReplayText(report);

    if (typeof parsed.values.out === "string" && parsed.values.out.trim()) {
      const outPath = resolve(cwd, parsed.values.out.trim());
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${rendered}\n`, "utf8");
    } else {
      console.log(rendered);
    }

    return report.ok ? VERIFY_REPLAY_EXIT.OK : VERIFY_REPLAY_EXIT.DRIFT_FAIL;
  } catch (err) {
    console.error(`verify-replay: ${err instanceof Error ? err.message : String(err)}`);
    return VERIFY_REPLAY_EXIT.USAGE_ERROR;
  }
}

if (import.meta.main) {
  process.exit(runVerifyReplayCli(Bun.argv.slice(2)));
}
