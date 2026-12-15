// Small You experiment: does an unattended agent's judgment come from the
// model, or from the files that describe you?
//
// Same 10 tickets, three conditions, any number of models, all through Pi:
//   bare        a one-paragraph "pick the best ticket" prompt
//   small-you   + RULES.md, scope.md and the full picking playbook
//   answered    + the one question the agent asked, answered as a rule
//
// Model ids:
//   <provider>/<model>              any Pi model (`pi --list-models`), e.g. openai/gpt-6.1-sol
//   gemini-api/<model>[:<level>]    Gemini REST directly, e.g. gemini-api/gemini-4-argon:high
//                                   (needs GEMINI_API_KEY; skips Pi's thinkingBudget bug, pi#10890)
//   openai-decisions/<model>        OpenAI Decisions API choice question, e.g. openai-decisions/gpt-6-luna
//                                   (needs OPENAI_API_KEY)
//
// Usage:
//   bun test/run.ts --models openai/gpt-6.1-sol,gemini-api/gemini-4-argon:high --runs 3
//   bun test/run.ts --rescore test/results/<file>.jsonl   (re-grade without calling models)

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  CONDITIONS,
  DEFAULT_TEST_DIR,
  grade,
  isCondition,
  parseAnswer,
  parseJsonlRuns,
  report,
  type Condition,
  type Run,
} from "./lib.ts";
import { callModel } from "./providers.ts";
import {
  DEFAULT_FIXTURE_ID,
  buildFixturePrompt,
  buildGradingProfileMap,
  discoverFixtures,
  fixtureToGradingProfile,
  resolveFixtures,
} from "./suites.ts";

export const USAGE = [
  "Usage:",
  "  bun test/run.ts --models <m1,m2> [--runs <n>] [--conditions <bare,small-you,answered>] [--fixture <default|id,id|all>]",
  "  bun test/run.ts --rescore <path-to-results.jsonl> [--fixture <id-or-path>]",
  "  bun test/run.ts --list-fixtures",
  "  bun test/run.ts --help",
].join("\n");

export type ParsedCli =
  | { mode: "help" }
  | { mode: "list-fixtures" }
  | { mode: "rescore"; rescore: string; fixture?: string }
  | { mode: "run"; models: string[]; conditions: Condition[]; runs: number; fixtures?: string[] };

export function parseCliArgs(argv: string[]): ParsedCli {
  let values: {
    models?: string;
    runs?: string;
    conditions?: string;
    rescore?: string;
    fixture?: string;
    "list-fixtures"?: boolean;
    help?: boolean;
  };
  try {
    const parsed = parseArgs({
      args: argv,
      options: {
        models: { type: "string" },
        runs: { type: "string", default: "3" },
        conditions: { type: "string", default: CONDITIONS.join(",") },
        rescore: { type: "string" },
        fixture: { type: "string" },
        "list-fixtures": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    values = parsed.values;
  } catch (err) {
    throw new Error(`${String(err)}\n\n${USAGE}`, { cause: err });
  }

  if (values.help) {
    return { mode: "help" };
  }

  if (values["list-fixtures"]) {
    return { mode: "list-fixtures" };
  }

  if (values.rescore !== undefined) {
    const rescore = values.rescore.trim();
    if (!rescore) throw new Error("--rescore path cannot be empty");
    const fixture = values.fixture?.trim();
    return fixture ? { mode: "rescore", rescore, fixture } : { mode: "rescore", rescore };
  }

  if (!values.models) {
    throw new Error("pass --models a,b (Pi model ids; see `pi --list-models`)");
  }

  const models = values.models
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  if (models.length === 0) {
    throw new Error("--models must include at least one non-empty model id");
  }

  const rawConditions = (values.conditions ?? CONDITIONS.join(","))
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  if (rawConditions.length === 0) {
    throw new Error(`--conditions must include at least one of: ${CONDITIONS.join(", ")}`);
  }

  const conditions: Condition[] = [];
  for (const c of rawConditions) {
    if (!isCondition(c)) {
      throw new Error(`unknown condition "${c}" (valid: ${CONDITIONS.join(", ")})`);
    }
    if (!conditions.includes(c)) conditions.push(c);
  }

  const runsRaw = (values.runs ?? "3").trim();
  if (!/^\d+$/.test(runsRaw)) {
    throw new Error(`--runs must be a positive integer, got "${values.runs ?? ""}"`);
  }
  const runs = Number(runsRaw);
  if (!Number.isSafeInteger(runs) || runs < 1) {
    throw new Error(`--runs must be a positive integer, got "${values.runs ?? ""}"`);
  }

  if (values.fixture !== undefined) {
    const fixtures = values.fixture
      .split(",")
      .map((f) => f.trim())
      .filter(Boolean);
    if (fixtures.length === 0) {
      throw new Error("--fixture must include at least one fixture id, path, or 'all'");
    }
    return { mode: "run", models, conditions, runs, fixtures };
  }

  return { mode: "run", models, conditions, runs };
}

export function resolveRescorePath(
  inputPath: string,
  cwd = process.cwd(),
  testDir = DEFAULT_TEST_DIR,
): string {
  if (isAbsolute(inputPath)) {
    if (existsSync(inputPath)) return inputPath;
    throw new Error(`rescore file not found: ${inputPath}`);
  }
  const fromCwd = resolve(cwd, inputPath);
  if (existsSync(fromCwd)) return fromCwd;

  const fromTestDir = resolve(testDir, inputPath);
  if (existsSync(fromTestDir)) return fromTestDir;

  throw new Error(`rescore file not found: ${inputPath} (checked ${fromCwd} and ${fromTestDir})`);
}

export async function runMain(argv: string[]): Promise<void> {
  let cli: ParsedCli;
  try {
    cli = parseCliArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  if (cli.mode === "help") {
    console.log(USAGE);
    return;
  }

  if (cli.mode === "list-fixtures") {
    for (const fixture of discoverFixtures(DEFAULT_TEST_DIR)) {
      console.log(
        `${fixture.spec.id}  (${fixture.tickets.length} tickets, target=${fixture.spec.myPick ?? "none"}, traps=${Object.keys(fixture.spec.traps).length})  ${fixture.spec.name}`,
      );
    }
    return;
  }

  if (cli.mode === "rescore") {
    const resolvedPath = resolveRescorePath(cli.rescore);
    const runs = parseJsonlRuns(readFileSync(resolvedPath, "utf8"), resolvedPath);
    const profiles = buildGradingProfileMap(DEFAULT_TEST_DIR);
    if (cli.fixture) {
      const selected = resolveFixtures(cli.fixture, DEFAULT_TEST_DIR);
      for (const f of selected) {
        profiles[f.spec.id] = fixtureToGradingProfile(f);
      }
      if (selected.length === 1 && selected[0]) {
        const only = selected[0];
        for (const r of runs) {
          if (!r.fixture) r.fixture = only.spec.id;
        }
      }
    }
    report(runs, profiles);
    return;
  }

  const selectedFixtures = resolveFixtures((cli.fixtures ?? [DEFAULT_FIXTURE_ID]).join(","), DEFAULT_TEST_DIR);
  const profiles: Record<string, ReturnType<typeof fixtureToGradingProfile>> = {};
  for (const f of selectedFixtures) {
    profiles[f.spec.id] = fixtureToGradingProfile(f);
  }

  const resultsDir = join(DEFAULT_TEST_DIR, "results");
  mkdirSync(resultsDir, { recursive: true });
  const out = join(resultsDir, `${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
  writeFileSync(out, "");

  const runs: Run[] = [];
  for (const fixture of selectedFixtures) {
    const profile = fixtureToGradingProfile(fixture);
    for (const model of cli.models) {
      for (const condition of cli.conditions) {
        const prompt = buildFixturePrompt(fixture, condition);
        for (let i = 1; i <= cli.runs; i++) {
          let run: Run;
          try {
            const reply = await callModel(model, prompt, { tickets: fixture.tickets });
            const base = {
              ...(fixture.spec.id !== DEFAULT_FIXTURE_ID ? { fixture: fixture.spec.id } : {}),
              model,
              condition,
              run: i,
              ms: reply.ms,
              usage: reply.usage,
              confidence: reply.confidence,
              raw: reply.text,
            };
            try {
              run = { ...base, ok: true, answer: reply.answer ?? parseAnswer(reply.text) };
            } catch (e) {
              run = { ...base, ok: false, error: String(e) };
            }
          } catch (e) {
            run = {
              ...(fixture.spec.id !== DEFAULT_FIXTURE_ID ? { fixture: fixture.spec.id } : {}),
              model,
              condition,
              run: i,
              ms: 0,
              ok: false,
              error: String(e),
              raw: "",
            };
          }
          runs.push(run);
          appendFileSync(out, JSON.stringify(run) + "\n");
          const g = run.answer ? grade(run.answer, profile) : null;
          console.error(
            `[${fixture.spec.id}] ${model} ${condition} #${i}: ${run.ok ? `pick=${g?.pick} ${run.ms}ms` : run.error}`,
          );
        }
      }
    }
  }

  console.log(`\nresults: ${out}\n`);
  report(runs, profiles);
}

if (import.meta.main) {
  await runMain(Bun.argv.slice(2));
}
