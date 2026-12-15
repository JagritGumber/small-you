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

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  CONDITIONS,
  DEFAULT_TEST_DIR,
  grade,
  isCondition,
  parseAnswer,
  parseJsonlRuns,
  report,
  resolveRescorePath,
  type Condition,
  type Run,
} from "./lib.ts";
import { estimateExperimentBudget, formatBudgetEstimateText } from "./metrics.ts";
import { callModel, type ProviderDeps } from "./providers.ts";
import {
  compileFilterMatcher,
  normalizeSeed,
  normalizeTags,
  parseLimit,
  selectFixtures,
} from "./sampling.ts";
import { CURRENT_RUN_SCHEMA_VERSION } from "./schema.ts";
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
  "  bun test/run.ts --models <m1,m2> [--runs <n>] [--conditions <bare,small-you,answered>] [--fixture <default|id,id|all>] [--tag <t1,t2>] [--filter <pattern>] [--limit <n>] [--seed <int|str>] [--out <path.jsonl>] [--estimate] [--max-budget <usd>]",
  "  bun test/run.ts --rescore <path-to-results.jsonl> [--fixture <id-or-path>]",
  "  bun test/run.ts --list-fixtures [--tag <t1,t2>] [--filter <pattern>] [--limit <n>] [--seed <int|str>]",
  "  bun test/run.ts --help",
].join("\n");

export type ParsedCli =
  | { mode: "help" }
  | {
      mode: "list-fixtures";
      tags?: string[];
      filter?: string;
      limit?: number;
      seed?: number;
    }
  | { mode: "rescore"; rescore: string; fixture?: string }
  | {
      mode: "run";
      models: string[];
      conditions: Condition[];
      runs: number;
      fixtures?: string[];
      tags?: string[];
      filter?: string;
      limit?: number;
      seed?: number;
      out?: string;
      estimate?: boolean;
      maxBudgetUsd?: number;
    };

export function parseCliArgs(argv: string[]): ParsedCli {
  let values: {
    models?: string;
    runs?: string;
    conditions?: string;
    rescore?: string;
    fixture?: string;
    tag?: string[];
    filter?: string;
    limit?: string;
    seed?: string;
    out?: string;
    estimate?: boolean;
    "max-budget"?: string;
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
        tag: { type: "string", multiple: true },
        filter: { type: "string" },
        limit: { type: "string" },
        seed: { type: "string" },
        out: { type: "string" },
        estimate: { type: "boolean", default: false },
        "max-budget": { type: "string" },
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

  let tags: string[] | undefined;
  if (values.tag !== undefined) {
    tags = normalizeTags(values.tag);
    if (tags.length === 0) {
      throw new Error("--tag must include at least one non-empty tag");
    }
  }

  let filter: string | undefined;
  if (values.filter !== undefined) {
    filter = values.filter.trim();
    if (!filter) {
      throw new Error("--filter pattern cannot be empty");
    }
    compileFilterMatcher(filter);
  }

  const limit = values.limit !== undefined ? parseLimit(values.limit) : undefined;
  const seed = values.seed !== undefined ? normalizeSeed(values.seed) : undefined;

  if (values["list-fixtures"]) {
    return {
      mode: "list-fixtures",
      ...(tags ? { tags } : {}),
      ...(filter !== undefined ? { filter } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(seed !== undefined ? { seed } : {}),
    };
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

  const out = values.out !== undefined ? values.out.trim() : undefined;
  if (values.out !== undefined && !out) {
    throw new Error("--out path cannot be empty");
  }

  let fixtures: string[] | undefined;
  if (values.fixture !== undefined) {
    fixtures = values.fixture
      .split(",")
      .map((f) => f.trim())
      .filter(Boolean);
    if (fixtures.length === 0) {
      throw new Error("--fixture must include at least one fixture id, path, or 'all'");
    }
  }

  let maxBudgetUsd: number | undefined;
  if (values["max-budget"] !== undefined) {
    const parsedBudget = Number(values["max-budget"].trim());
    if (!Number.isFinite(parsedBudget) || parsedBudget < 0) {
      throw new Error(`--max-budget must be a non-negative finite number, got "${values["max-budget"]}"`);
    }
    maxBudgetUsd = parsedBudget;
  }

  return {
    mode: "run",
    models,
    conditions,
    runs,
    ...(fixtures ? { fixtures } : {}),
    ...(tags ? { tags } : {}),
    ...(filter !== undefined ? { filter } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(seed !== undefined ? { seed } : {}),
    ...(out ? { out } : {}),
    ...(values.estimate ? { estimate: true } : {}),
    ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
  };
}

export { resolveRescorePath };

export type RunExperimentOptions = {
  models: string[];
  conditions: Condition[];
  runs: number;
  fixtures?: string[];
  tags?: string[];
  filter?: string;
  limit?: number;
  seed?: number;
  out?: string;
  testDir?: string;
  cwd?: string;
  providerDeps?: Omit<ProviderDeps, "tickets" | "replayContext">;
  quiet?: boolean;
};

export type RunExperimentResult = {
  outPath: string;
  runs: Run[];
  profiles: Record<string, ReturnType<typeof fixtureToGradingProfile>>;
  selectedFixtureIds: string[];
};

export function resolveSelectedFixtures(opts: {
  fixtures?: string[];
  tags?: string[];
  filter?: string;
  limit?: number;
  seed?: number;
  testDir?: string;
  cwd?: string;
}) {
  const testDir = opts.testDir ?? DEFAULT_TEST_DIR;
  const cwd = opts.cwd ?? process.cwd();
  const hasSamplingFilters =
    (opts.tags !== undefined && opts.tags.length > 0) ||
    opts.filter !== undefined ||
    opts.limit !== undefined ||
    opts.seed !== undefined;

  const baseFixtures = opts.fixtures
    ? resolveFixtures(opts.fixtures.join(","), testDir, cwd)
    : hasSamplingFilters
      ? discoverFixtures(testDir)
      : resolveFixtures(DEFAULT_FIXTURE_ID, testDir, cwd);

  const selected = selectFixtures(baseFixtures, {
    tags: opts.tags,
    filter: opts.filter,
    limit: opts.limit,
    seed: opts.seed,
  });

  if (selected.length === 0) {
    throw new Error("no fixtures matched the requested --fixture/--tag/--filter/--limit selection");
  }
  return selected;
}

export async function runExperiment(opts: RunExperimentOptions): Promise<RunExperimentResult> {
  const testDir = opts.testDir ?? DEFAULT_TEST_DIR;
  const cwd = opts.cwd ?? process.cwd();
  const selectedFixtures = resolveSelectedFixtures({
    fixtures: opts.fixtures,
    tags: opts.tags,
    filter: opts.filter,
    limit: opts.limit,
    seed: opts.seed,
    testDir,
    cwd,
  });
  const profiles: Record<string, ReturnType<typeof fixtureToGradingProfile>> = {};
  for (const f of selectedFixtures) {
    profiles[f.spec.id] = fixtureToGradingProfile(f);
  }

  const outPath = opts.out
    ? isAbsolute(opts.out)
      ? opts.out
      : resolve(cwd, opts.out)
    : join(testDir, "results", `${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, "");

  const runs: Run[] = [];
  for (const fixture of selectedFixtures) {
    const profile = fixtureToGradingProfile(fixture);
    for (const model of opts.models) {
      for (const condition of opts.conditions) {
        const prompt = buildFixturePrompt(fixture, condition);
        for (let i = 1; i <= opts.runs; i++) {
          let run: Run;
          try {
            const reply = await callModel(model, prompt, {
              ...opts.providerDeps,
              baseDir: opts.providerDeps?.baseDir ?? testDir,
              cwd: opts.providerDeps?.cwd ?? cwd,
              tickets: fixture.tickets,
              replayContext: {
                fixtureId: fixture.spec.id,
                fixtureTags: fixture.spec.tags,
                condition,
                runIndex: i,
                profile,
                tickets: fixture.tickets,
                ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
                ...(opts.tags ? { tags: opts.tags } : {}),
              },
            });
            const base = {
              schemaVersion: CURRENT_RUN_SCHEMA_VERSION,
              ...(fixture.spec.id !== DEFAULT_FIXTURE_ID ? { fixture: fixture.spec.id } : {}),
              model,
              condition,
              run: i,
              ms: reply.ms,
              usage: reply.usage,
              confidence: reply.confidence,
              ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
              raw: reply.text,
            };
            try {
              run = { ...base, ok: true, answer: reply.answer ?? parseAnswer(reply.text) };
            } catch (e) {
              run = { ...base, ok: false, error: String(e) };
            }
          } catch (e) {
            run = {
              schemaVersion: CURRENT_RUN_SCHEMA_VERSION,
              ...(fixture.spec.id !== DEFAULT_FIXTURE_ID ? { fixture: fixture.spec.id } : {}),
              model,
              condition,
              run: i,
              ms: 0,
              ok: false,
              error: String(e),
              ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
              raw: "",
            };
          }
          runs.push(run);
          appendFileSync(outPath, JSON.stringify(run) + "\n");
          if (!opts.quiet) {
            const g = run.answer ? grade(run.answer, profile) : null;
            console.error(
              `[${fixture.spec.id}] ${model} ${condition} #${i}: ${run.ok ? `pick=${g?.pick} ${run.ms}ms` : run.error}`,
            );
          }
        }
      }
    }
  }

  return {
    outPath,
    runs,
    profiles,
    selectedFixtureIds: selectedFixtures.map((f) => f.spec.id),
  };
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
    const listed = selectFixtures(discoverFixtures(DEFAULT_TEST_DIR), {
      tags: cli.tags,
      filter: cli.filter,
      limit: cli.limit,
      seed: cli.seed,
    });
    for (const fixture of listed) {
      const tagLabel = fixture.spec.tags.length > 0 ? ` tags=[${fixture.spec.tags.join(",")}]` : "";
      console.log(
        `${fixture.spec.id}  (${fixture.tickets.length} tickets, target=${fixture.spec.myPick ?? "none"}, traps=${Object.keys(fixture.spec.traps).length}${tagLabel})  ${fixture.spec.name}`,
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

  if (cli.estimate || cli.maxBudgetUsd !== undefined) {
    const selectedFixtures = resolveSelectedFixtures({
      fixtures: cli.fixtures,
      tags: cli.tags,
      filter: cli.filter,
      limit: cli.limit,
      seed: cli.seed,
      testDir: DEFAULT_TEST_DIR,
    });
    const budget = estimateExperimentBudget({
      fixtures: selectedFixtures,
      models: cli.models,
      conditions: cli.conditions,
      runsPerCell: cli.runs,
      maxBudgetUsd: cli.maxBudgetUsd,
    });
    if (cli.estimate) {
      console.log(formatBudgetEstimateText(budget));
      if (budget.exceedsBudget) {
        process.exit(1);
      }
      return;
    }
    if (budget.exceedsBudget) {
      console.error(formatBudgetEstimateText(budget));
      console.error(
        `estimated cost $${budget.knownCostUsd.toFixed(4)} exceeds --max-budget $${(cli.maxBudgetUsd ?? 0).toFixed(4)}`,
      );
      process.exit(1);
    }
  }

  const result = await runExperiment({
    models: cli.models,
    conditions: cli.conditions,
    runs: cli.runs,
    fixtures: cli.fixtures,
    tags: cli.tags,
    filter: cli.filter,
    limit: cli.limit,
    seed: cli.seed,
    out: cli.out,
  });

  console.log(`\nresults: ${result.outPath}\n`);
  report(result.runs, result.profiles);
}

if (import.meta.main) {
  await runMain(Bun.argv.slice(2));
}
