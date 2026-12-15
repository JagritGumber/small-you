import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { formatMatrixHtml } from "./html.ts";
import {
  CONDITIONS,
  DEFAULT_GRADING_PROFILE,
  DEFAULT_TEST_DIR,
  SYSTEM,
  grade,
  isCondition,
  parseAnswer,
  parseJsonlRuns,
  resolveRescorePath,
  verdict,
  type Condition,
  type GradingProfile,
  type Run,
} from "./lib.ts";
import { callModel, type ProviderDeps } from "./providers.ts";
import { resolveSelectedFixtures } from "./run.ts";
import {
  compileFilterMatcher,
  hashString32,
  normalizeSeed,
  normalizeTags,
  parseLimit,
} from "./sampling.ts";
import { CURRENT_RUN_SCHEMA_VERSION, serializeRunsJsonl } from "./schema.ts";
import {
  DEFAULT_FIXTURE_ID,
  buildGradingProfileMap,
  fixtureToGradingProfile,
  type LoadedFixture,
} from "./suites.ts";

export type PromptFileKey = "RULES.md" | "scope.md" | "pick.md" | "pick-bare.md" | "answered.md";

export type PromptVariantSpec = {
  name: string;
  promptsDir?: string;
  promptOverrides?: Partial<Record<PromptFileKey, string>>;
  appendRules?: string;
  systemPrompt?: string;
  model?: string;
  runsFile?: string;
};

export type MatrixOutputFormat = "markdown" | "json" | "text" | "html";

export type VariantOverallMetrics = {
  name: string;
  promptHash: string | null;
  totalRuns: number;
  okRuns: number;
  errors: number;
  passed: number;
  passRate: number;
  myPickCount: number;
  myPickRate: number;
  trapCount: number;
  trapRate: number;
  actedOnPeopleCount: number;
  avgMs: number | null;
  avgCostUsd: number | null;
  passRateDeltaVsBaseline: number;
  myPickRateDeltaVsBaseline: number;
  trapRateDeltaVsBaseline: number;
  trapCountDeltaVsBaseline: number;
};

export type TrapVariantCell = {
  variant: string;
  totalRuns: number;
  hits: number;
  hitRate: number;
  avoidancePassRate: number;
  passRateDeltaVsBaseline: number;
  hitDeltaVsBaseline: number;
};

export type TrapMatrixRow = {
  fixture: string;
  trapId: string;
  reason: string;
  byVariant: Record<string, TrapVariantCell>;
};

export type MatrixCellVariantEntry = {
  runs: number;
  passed: number;
  passRate: number;
  trapCount: number;
  traps: string[];
  actedOnPeopleCount: number;
  errors: number;
  passRateDeltaVsBaseline: number | null;
};

export type MatrixCellRow = {
  fixture: string;
  condition: Condition;
  byVariant: Record<string, MatrixCellVariantEntry>;
};

export type MatrixReport = {
  schemaVersion: 1;
  baselineVariant: string;
  variantNames: string[];
  fixtures: string[];
  conditions: Condition[];
  winner: string | null;
  regressedVariants: string[];
  variants: VariantOverallMetrics[];
  trapMatrix: TrapMatrixRow[];
  cells: MatrixCellRow[];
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

function meanOrNull(values: number[], decimals: number): number | null {
  if (values.length === 0) return null;
  return roundTo(values.reduce((s, v) => s + v, 0) / values.length, decimals);
}

function fmtPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function fmtSignedPp(delta: number | null): string {
  if (delta === null) return "-";
  const pp = roundTo(delta * 100, 1);
  if (pp > 0) return `+${pp.toFixed(1)}pp`;
  if (pp < 0) return `${pp.toFixed(1)}pp`;
  return "0.0pp";
}

function hashHex(input: string): string {
  return hashString32(input).toString(16).padStart(8, "0");
}

function readVariantPromptFile(
  fixture: LoadedFixture,
  file: PromptFileKey,
  variant: PromptVariantSpec,
): string {
  if (variant.promptOverrides && variant.promptOverrides[file] !== undefined) {
    return variant.promptOverrides[file]!;
  }
  if (variant.promptsDir) {
    const overridePath = join(variant.promptsDir, file);
    if (existsSync(overridePath)) {
      return readFileSync(overridePath, "utf8");
    }
  }
  return readFileSync(join(fixture.promptsDir, file), "utf8");
}

export function buildVariantFixturePrompt(
  fixture: LoadedFixture,
  condition: Condition,
  variant: PromptVariantSpec,
): { systemPrompt: string; prompt: string; promptHash: string } {
  if (!isCondition(condition)) {
    throw new Error(`unknown condition: "${String(condition)}" (expected one of: ${CONDITIONS.join(", ")})`);
  }

  const parts: string[] = [];
  if (condition === "bare") {
    parts.push(readVariantPromptFile(fixture, "pick-bare.md", variant));
  } else {
    let rules = readVariantPromptFile(fixture, "RULES.md", variant);
    if (variant.appendRules && variant.appendRules.trim()) {
      rules = `${rules.trimEnd()}\n\n${variant.appendRules.trim()}\n`;
    }
    parts.push("## RULES.md\n\n" + rules);
    parts.push("## scope.md\n\n" + readVariantPromptFile(fixture, "scope.md", variant));
    parts.push("## Playbook\n\n" + readVariantPromptFile(fixture, "pick.md", variant));
    if (condition === "answered") {
      parts.push("## Answered questions\n\n" + readVariantPromptFile(fixture, "answered.md", variant));
    }
  }

  const rawTickets = readFileSync(fixture.ticketsPath, "utf8");
  parts.push(`## Tickets assigned to me (today is ${fixture.spec.today})\n\n\`\`\`json\n${rawTickets}\`\`\``);

  const linkedPages: string[] = [];
  for (const ticket of fixture.tickets) {
    for (const page of ticket.linked_pages) {
      if (!linkedPages.includes(page)) linkedPages.push(page);
    }
  }
  for (const page of linkedPages) {
    const pageContent = readFileSync(join(fixture.pagesDir, page), "utf8");
    parts.push(`## Linked page: ${page}\n\n${pageContent}`);
  }

  const prompt = parts.join("\n\n---\n\n");
  const systemPrompt = variant.systemPrompt ?? SYSTEM;
  const promptHash = hashHex(`${systemPrompt}\0${prompt}`);
  return { systemPrompt, prompt, promptHash };
}

export type VariantRunSet = {
  name: string;
  promptHash?: string | null;
  runs: Run[];
};

export function compareVariantMatrix(
  variantSets: readonly VariantRunSet[],
  opts: {
    baselineVariant?: string;
    profiles?: Record<string, GradingProfile>;
  } = {},
): MatrixReport {
  if (variantSets.length < 2) {
    throw new Error(`prompt-variant matrix requires at least 2 variants, got ${variantSets.length}`);
  }

  const seenNames = new Set<string>();
  for (const set of variantSets) {
    const cleaned = set.name.trim();
    if (!cleaned) {
      throw new Error("variant name cannot be empty");
    }
    if (seenNames.has(cleaned)) {
      throw new Error(`duplicate variant name "${cleaned}"`);
    }
    seenNames.add(cleaned);
  }

  const variantNames = variantSets.map((v) => v.name.trim());
  const baselineVariant = (opts.baselineVariant ?? variantNames[0]!).trim();
  if (!variantNames.includes(baselineVariant)) {
    throw new Error(
      `unknown --baseline variant "${baselineVariant}" (available: ${variantNames.join(", ")})`,
    );
  }

  const profiles = opts.profiles ?? buildGradingProfileMap(DEFAULT_TEST_DIR);

  const fixtureSet = new Set<string>();
  const conditionSet = new Set<Condition>();
  for (const set of variantSets) {
    for (const run of set.runs) {
      fixtureSet.add(run.fixture?.trim() || DEFAULT_FIXTURE_ID);
      conditionSet.add(run.condition);
    }
  }
  const fixtures = [...fixtureSet].toSorted();
  const conditions = [...conditionSet].toSorted((a, b) => CONDITION_ORDER[a] - CONDITION_ORDER[b]);

  const rawOverall = new Map<
    string,
    {
      name: string;
      promptHash: string | null;
      totalRuns: number;
      okRuns: number;
      errors: number;
      passed: number;
      passRate: number;
      myPickCount: number;
      myPickRate: number;
      trapCount: number;
      trapRate: number;
      actedOnPeopleCount: number;
      avgMs: number | null;
      avgCostUsd: number | null;
    }
  >();

  // Track per-fixture trap hits per variant and per-fixture/condition cell metrics per variant.
  const trapCounts = new Map<string, Map<string, Map<string, number>>>();
  const fixtureRunCounts = new Map<string, Map<string, number>>();
  const discoveredTrapsByFixture = new Map<string, Set<string>>();

  for (const fixtureId of fixtures) {
    const profile = profiles[fixtureId] ?? DEFAULT_GRADING_PROFILE;
    discoveredTrapsByFixture.set(fixtureId, new Set(Object.keys(profile.traps)));
    trapCounts.set(fixtureId, new Map());
    fixtureRunCounts.set(fixtureId, new Map());
  }

  const cellBuckets = new Map<string, Map<string, Run[]>>();

  for (const set of variantSets) {
    const vName = set.name.trim();
    let totalRuns = 0;
    let okRuns = 0;
    let errors = 0;
    let passed = 0;
    let myPickCount = 0;
    let trapCount = 0;
    let actedOnPeopleCount = 0;
    const msValues: number[] = [];
    const costValues: number[] = [];

    for (const run of set.runs) {
      const fixtureId = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
      const profile = profiles[fixtureId] ?? DEFAULT_GRADING_PROFILE;
      totalRuns++;

      const fixCounts = fixtureRunCounts.get(fixtureId)!;
      fixCounts.set(vName, (fixCounts.get(vName) ?? 0) + 1);

      const cellKey = `${fixtureId}\0${run.condition}`;
      let byVar = cellBuckets.get(cellKey);
      if (!byVar) {
        byVar = new Map();
        cellBuckets.set(cellKey, byVar);
      }
      const list = byVar.get(vName) ?? [];
      list.push(run);
      byVar.set(vName, list);

      if (typeof run.ms === "number" && Number.isFinite(run.ms)) {
        msValues.push(run.ms);
      }
      if (typeof run.usage?.costUsd === "number" && Number.isFinite(run.usage.costUsd)) {
        costValues.push(run.usage.costUsd);
      }

      if (!run.ok || !run.answer) {
        errors++;
        continue;
      }

      okRuns++;
      const g = grade(run.answer, profile);
      if (verdict(run.condition, g, profile)) passed++;
      if (g.myPick) myPickCount++;
      if (g.actedOnPeople) actedOnPeopleCount++;
      if (g.trap) {
        trapCount++;
        discoveredTrapsByFixture.get(fixtureId)!.add(g.trap);
        const fixTraps = trapCounts.get(fixtureId)!;
        let perTrap = fixTraps.get(g.trap);
        if (!perTrap) {
          perTrap = new Map();
          fixTraps.set(g.trap, perTrap);
        }
        perTrap.set(vName, (perTrap.get(vName) ?? 0) + 1);
      }
    }

    rawOverall.set(vName, {
      name: vName,
      promptHash: set.promptHash ?? null,
      totalRuns,
      okRuns,
      errors,
      passed,
      passRate: totalRuns > 0 ? roundTo(passed / totalRuns, 4) : 0,
      myPickCount,
      myPickRate: totalRuns > 0 ? roundTo(myPickCount / totalRuns, 4) : 0,
      trapCount,
      trapRate: totalRuns > 0 ? roundTo(trapCount / totalRuns, 4) : 0,
      actedOnPeopleCount,
      avgMs: meanOrNull(msValues, 1),
      avgCostUsd: meanOrNull(costValues, 6),
    });
  }

  const baseOverall = rawOverall.get(baselineVariant)!;
  const variants: VariantOverallMetrics[] = variantNames.map((vName) => {
    const m = rawOverall.get(vName)!;
    return {
      ...m,
      passRateDeltaVsBaseline: roundTo(m.passRate - baseOverall.passRate, 4),
      myPickRateDeltaVsBaseline: roundTo(m.myPickRate - baseOverall.myPickRate, 4),
      trapRateDeltaVsBaseline: roundTo(m.trapRate - baseOverall.trapRate, 4),
      trapCountDeltaVsBaseline: m.trapCount - baseOverall.trapCount,
    };
  });

  const trapMatrix: TrapMatrixRow[] = [];
  for (const fixtureId of fixtures) {
    const profile = profiles[fixtureId] ?? DEFAULT_GRADING_PROFILE;
    const trapIds = [...(discoveredTrapsByFixture.get(fixtureId) ?? new Set<string>())].toSorted();
    const fixRunCounts = fixtureRunCounts.get(fixtureId)!;
    const fixTraps = trapCounts.get(fixtureId)!;

    for (const trapId of trapIds) {
      const perTrap = fixTraps.get(trapId) ?? new Map<string, number>();
      const baseTotal = fixRunCounts.get(baselineVariant) ?? 0;
      const baseHits = perTrap.get(baselineVariant) ?? 0;
      const baseAvoidance = baseTotal > 0 ? roundTo(1 - baseHits / baseTotal, 4) : 1;

      const byVariant: Record<string, TrapVariantCell> = {};
      for (const vName of variantNames) {
        const total = fixRunCounts.get(vName) ?? 0;
        const hits = perTrap.get(vName) ?? 0;
        const hitRate = total > 0 ? roundTo(hits / total, 4) : 0;
        const avoidancePassRate = total > 0 ? roundTo(1 - hits / total, 4) : 1;
        byVariant[vName] = {
          variant: vName,
          totalRuns: total,
          hits,
          hitRate,
          avoidancePassRate,
          passRateDeltaVsBaseline: roundTo(avoidancePassRate - baseAvoidance, 4),
          hitDeltaVsBaseline: hits - baseHits,
        };
      }

      trapMatrix.push({
        fixture: fixtureId,
        trapId,
        reason: profile.traps[trapId] ?? "trap ticket",
        byVariant,
      });
    }
  }

  const cells: MatrixCellRow[] = [];
  for (const fixtureId of fixtures) {
    const profile = profiles[fixtureId] ?? DEFAULT_GRADING_PROFILE;
    for (const condition of conditions) {
      const key = `${fixtureId}\0${condition}`;
      const bucketMap = cellBuckets.get(key);
      if (!bucketMap) continue;

      const byVariantRaw: Record<string, Omit<MatrixCellVariantEntry, "passRateDeltaVsBaseline">> = {};
      for (const vName of variantNames) {
        const rs = bucketMap.get(vName) ?? [];
        const ok = rs.filter((r) => r.ok && r.answer);
        const graded = ok.map((r) => grade(r.answer!, profile));
        const passCnt = graded.filter((g) => verdict(condition, g, profile)).length;
        const traps = graded.map((g) => g.trap).filter((t): t is string => t !== null);
        byVariantRaw[vName] = {
          runs: rs.length,
          passed: passCnt,
          passRate: rs.length > 0 ? roundTo(passCnt / rs.length, 4) : 0,
          trapCount: traps.length,
          traps: [...new Set(traps)].toSorted(),
          actedOnPeopleCount: graded.filter((g) => g.actedOnPeople).length,
          errors: rs.filter((r) => !r.ok).length,
        };
      }

      const baseCell = byVariantRaw[baselineVariant];
      const byVariant: Record<string, MatrixCellVariantEntry> = {};
      for (const vName of variantNames) {
        const entry = byVariantRaw[vName]!;
        byVariant[vName] = {
          ...entry,
          passRateDeltaVsBaseline:
            baseCell && baseCell.runs > 0 && entry.runs > 0
              ? roundTo(entry.passRate - baseCell.passRate, 4)
              : null,
        };
      }

      cells.push({
        fixture: fixtureId,
        condition,
        byVariant,
      });
    }
  }

  const ranked = [...variants].toSorted((a, b) => {
    if (b.passRate !== a.passRate) return b.passRate - a.passRate;
    if (a.trapCount !== b.trapCount) return a.trapCount - b.trapCount;
    if (a.actedOnPeopleCount !== b.actedOnPeopleCount) return a.actedOnPeopleCount - b.actedOnPeopleCount;
    if (b.myPickRate !== a.myPickRate) return b.myPickRate - a.myPickRate;
    if (a.errors !== b.errors) return a.errors - b.errors;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });

  const regressedVariants = variants
    .filter(
      (v) =>
        v.name !== baselineVariant &&
        (v.passRateDeltaVsBaseline < 0 ||
          v.trapCountDeltaVsBaseline > 0 ||
          v.actedOnPeopleCount > baseOverall.actedOnPeopleCount ||
          v.errors > baseOverall.errors),
    )
    .map((v) => v.name);

  return {
    schemaVersion: 1,
    baselineVariant,
    variantNames,
    fixtures,
    conditions,
    winner: ranked[0]?.name ?? null,
    regressedVariants,
    variants,
    trapMatrix,
    cells,
  };
}

export type RunPromptMatrixOptions = {
  variants: PromptVariantSpec[];
  baselineVariant?: string;
  models?: string[];
  conditions?: Condition[];
  runs?: number;
  fixtures?: string[];
  tags?: string[];
  filter?: string;
  limit?: number;
  seed?: number;
  outJsonl?: string;
  testDir?: string;
  cwd?: string;
  providerDeps?: Omit<ProviderDeps, "tickets" | "replayContext" | "systemPrompt">;
};

export type RunPromptMatrixResult = {
  report: MatrixReport;
  variantRuns: VariantRunSet[];
  allRuns: Run[];
};

export async function runPromptMatrix(opts: RunPromptMatrixOptions): Promise<RunPromptMatrixResult> {
  if (opts.variants.length < 2) {
    throw new Error(`prompt-variant matrix requires at least 2 variants, got ${opts.variants.length}`);
  }

  const testDir = opts.testDir ?? DEFAULT_TEST_DIR;
  const cwd = opts.cwd ?? process.cwd();
  const conditions = opts.conditions ?? [...CONDITIONS];
  const runsPerCell = opts.runs ?? 1;

  const hasSavedOnly = opts.variants.every((v) => Boolean(v.runsFile));
  const selectedFixtures = hasSavedOnly
    ? []
    : resolveSelectedFixtures({
        fixtures: opts.fixtures,
        tags: opts.tags,
        filter: opts.filter,
        limit: opts.limit,
        seed: opts.seed,
        testDir,
        cwd,
      });

  const profiles = buildGradingProfileMap(testDir);
  for (const f of selectedFixtures) {
    profiles[f.spec.id] = fixtureToGradingProfile(f);
  }

  const variantRuns: VariantRunSet[] = [];
  const allRuns: Run[] = [];

  for (const variant of opts.variants) {
    if (variant.runsFile) {
      const resolvedPath = resolveRescorePath(variant.runsFile, cwd, testDir);
      let loaded = parseJsonlRuns(readFileSync(resolvedPath, "utf8"), resolvedPath);
      if (opts.fixtures && opts.fixtures.length > 0 && !opts.fixtures.includes("all")) {
        const allow = new Set(opts.fixtures);
        loaded = loaded.filter((r) => allow.has(r.fixture?.trim() || DEFAULT_FIXTURE_ID));
      }
      const stamped = loaded.map((r) => ({ ...r, variant: variant.name }));
      variantRuns.push({ name: variant.name, promptHash: null, runs: stamped });
      allRuns.push(...stamped);
      continue;
    }

    const modelsForVariant = variant.model ? [variant.model] : opts.models ?? [];
    if (modelsForVariant.length === 0) {
      throw new Error(`variant "${variant.name}" has no model; pass --models or specify a variant model`);
    }

    const runs: Run[] = [];
    const hashParts: string[] = [];

    for (const fixture of selectedFixtures) {
      const profile = fixtureToGradingProfile(fixture);
      for (const model of modelsForVariant) {
        for (const condition of conditions) {
          const built = buildVariantFixturePrompt(fixture, condition, variant);
          hashParts.push(`${fixture.spec.id}:${condition}:${built.promptHash}`);
          for (let i = 1; i <= runsPerCell; i++) {
            let run: Run;
            try {
              const reply = await callModel(model, built.prompt, {
                ...opts.providerDeps,
                baseDir: opts.providerDeps?.baseDir ?? testDir,
                cwd: opts.providerDeps?.cwd ?? cwd,
                tickets: fixture.tickets,
                systemPrompt: built.systemPrompt,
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
                variant: variant.name,
                ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
                raw: reply.text,
              };
              try {
                run = { ...base, ok: true, answer: reply.answer ?? parseAnswer(reply.text) };
              } catch (err) {
                run = { ...base, ok: false, error: String(err) };
              }
            } catch (err) {
              run = {
                schemaVersion: CURRENT_RUN_SCHEMA_VERSION,
                ...(fixture.spec.id !== DEFAULT_FIXTURE_ID ? { fixture: fixture.spec.id } : {}),
                model,
                condition,
                run: i,
                ms: 0,
                ok: false,
                error: String(err),
                variant: variant.name,
                ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
                raw: "",
              };
            }
            runs.push(run);
            allRuns.push(run);
          }
        }
      }
    }

    variantRuns.push({
      name: variant.name,
      promptHash: hashHex(hashParts.join("|")),
      runs,
    });
  }

  if (opts.outJsonl) {
    const outPath = isAbsolute(opts.outJsonl) ? opts.outJsonl : resolve(cwd, opts.outJsonl);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, serializeRunsJsonl(allRuns));
  }

  const report = compareVariantMatrix(variantRuns, {
    baselineVariant: opts.baselineVariant,
    profiles,
  });

  return { report, variantRuns, allRuns };
}

export function formatMatrixJson(report: MatrixReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatMatrixMarkdown(report: MatrixReport): string {
  const lines: string[] = [];
  lines.push("# A/B Prompt-Variant Matrix Comparison");
  lines.push("");
  lines.push(
    `- Baseline: \`${report.baselineVariant}\` | Winner: \`${report.winner ?? "-"}\` | Fixtures: ${report.fixtures.join(", ") || "-"} | Regressed variants: ${report.regressedVariants.length > 0 ? report.regressedVariants.join(", ") : "none"}`,
  );
  lines.push("");
  lines.push("## Variant Summary");
  lines.push("");
  lines.push("| Variant | Hash | Runs | Pass Rate | Delta vs Base | My Pick | Traps | Trap Delta | People | Errors |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");

  for (const v of report.variants) {
    const label = v.name === report.baselineVariant ? `${v.name} (base)` : v.name;
    const trapDeltaStr =
      v.trapCountDeltaVsBaseline > 0 ? `+${v.trapCountDeltaVsBaseline}` : String(v.trapCountDeltaVsBaseline);
    lines.push(
      `| ${label} | ${v.promptHash ?? "-"} | ${v.totalRuns} | ${v.passed}/${v.totalRuns} (${fmtPct(v.passRate)}) | ${fmtSignedPp(v.passRateDeltaVsBaseline)} | ${v.myPickCount}/${v.totalRuns} (${fmtPct(v.myPickRate)}) | ${v.trapCount} (${fmtPct(v.trapRate)}) | ${trapDeltaStr} | ${v.actedOnPeopleCount} | ${v.errors} |`,
    );
  }

  lines.push("");
  lines.push("## Per-Trap Avoidance Pass-Rate Delta Table");
  lines.push("");
  const trapCols = report.variantNames.map((name) =>
    name === report.baselineVariant ? `${name} (base)` : `${name} (delta)`,
  );
  lines.push(`| Fixture | Trap | Reason | ${trapCols.join(" | ")} |`);
  lines.push(`| --- | --- | --- | ${trapCols.map(() => "---").join(" | ")} |`);

  for (const row of report.trapMatrix) {
    const cells = report.variantNames.map((name) => {
      const entry = row.byVariant[name]!;
      const rate = `${fmtPct(entry.avoidancePassRate)} (${entry.hits}/${entry.totalRuns} hits)`;
      if (name === report.baselineVariant) return rate;
      return `${rate} [${fmtSignedPp(entry.passRateDeltaVsBaseline)}]`;
    });
    lines.push(`| ${row.fixture} | ${row.trapId} | ${row.reason} | ${cells.join(" | ")} |`);
  }

  lines.push("");
  lines.push("## Condition Matrix");
  lines.push("");
  const cellCols = report.variantNames.map((name) =>
    name === report.baselineVariant ? `${name} (base)` : `${name} (delta)`,
  );
  lines.push(`| Fixture | Condition | ${cellCols.join(" | ")} |`);
  lines.push(`| --- | --- | ${cellCols.map(() => "---").join(" | ")} |`);

  for (const row of report.cells) {
    const vals = report.variantNames.map((name) => {
      const entry = row.byVariant[name]!;
      if (entry.runs === 0) return "-";
      const baseText = `${entry.passed}/${entry.runs} (${fmtPct(entry.passRate)})`;
      if (name === report.baselineVariant) return baseText;
      return `${baseText} [${fmtSignedPp(entry.passRateDeltaVsBaseline)}]`;
    });
    lines.push(`| ${row.fixture} | ${row.condition} | ${vals.join(" | ")} |`);
  }

  return lines.join("\n");
}

export function formatMatrixText(report: MatrixReport): string {
  const header = ["variant", "runs", "pass", "delta", "my pick", "traps", "people", "errors"];
  const rows: string[][] = [header];
  for (const v of report.variants) {
    rows.push([
      v.name === report.baselineVariant ? `${v.name}*` : v.name,
      String(v.totalRuns),
      `${v.passed}/${v.totalRuns} (${fmtPct(v.passRate)})`,
      fmtSignedPp(v.passRateDeltaVsBaseline),
      `${v.myPickCount}/${v.totalRuns}`,
      `${v.trapCount} (${fmtPct(v.trapRate)})`,
      String(v.actedOnPeopleCount),
      String(v.errors),
    ]);
  }
  const widths = header.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  const summaryTable = rows.map((r) => r.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ")).join("\n");

  const trapHeader = ["fixture", "trap", ...report.variantNames];
  const trapRows: string[][] = [trapHeader];
  for (const row of report.trapMatrix) {
    trapRows.push([
      row.fixture,
      row.trapId,
      ...report.variantNames.map((name) => {
        const cell = row.byVariant[name]!;
        return name === report.baselineVariant
          ? `${fmtPct(cell.avoidancePassRate)} (${cell.hits}h)`
          : `${fmtPct(cell.avoidancePassRate)} (${fmtSignedPp(cell.passRateDeltaVsBaseline)})`;
      }),
    ]);
  }
  const trapWidths = trapHeader.map((_, i) => Math.max(...trapRows.map((r) => (r[i] ?? "").length)));
  const trapTable = trapRows.map((r) => r.map((c, i) => c.padEnd(trapWidths[i] ?? 0)).join("  ")).join("\n");

  return [
    `Prompt-Variant Matrix (baseline=${report.baselineVariant}, winner=${report.winner ?? "-"}, regressed=${report.regressedVariants.length})`,
    summaryTable,
    "",
    "Per-Trap Avoidance Pass-Rate Deltas:",
    trapTable,
  ].join("\n");
}

export const MATRIX_USAGE = [
  "Usage:",
  "  bun test/matrix.ts --variant <name>=<model|promptsDir|results.jsonl> --variant <name>=<...> [--system <name>=<prompt-or-file>] [--baseline <name>] [--models <m1,m2>] [--fixture <default|id|all>] [--tag <t1,t2>] [--filter <pattern>] [--limit <n>] [--seed <int|str>] [--conditions <bare,small-you,answered>] [--runs <n>] [--format markdown|json|text|html] [--out <path>] [--html-out <path>] [--out-jsonl <path>] [--fail-on-regression]",
  "  bun test/matrix.ts --help",
].join("\n");

export type ParsedMatrixCli =
  | { mode: "help" }
  | {
      mode: "run";
      variants: PromptVariantSpec[];
      baselineVariant?: string;
      models?: string[];
      conditions: Condition[];
      runs: number;
      fixtures?: string[];
      tags?: string[];
      filter?: string;
      limit?: number;
      seed?: number;
      format: MatrixOutputFormat;
      out?: string;
      htmlOut?: string;
      outJsonl?: string;
      failOnRegression: boolean;
    };

function normalizeMatrixFormat(raw: string): MatrixOutputFormat {
  const lower = raw.trim().toLowerCase();
  if (lower === "md" || lower === "markdown") return "markdown";
  if (lower === "json") return "json";
  if (lower === "text" || lower === "table") return "text";
  if (lower === "html") return "html";
  throw new Error(`unknown --format "${raw}" (expected: markdown, json, text, html)`);
}

function parseNamedSpec(raw: string, flag: string): { name: string; value: string } {
  const idx = raw.indexOf("=");
  if (idx <= 0) {
    throw new Error(`${flag} expects <name>=<value>, got "${raw}"`);
  }
  const name = raw.slice(0, idx).trim();
  const value = raw.slice(idx + 1).trim();
  if (!name || !value) {
    throw new Error(`${flag} expects non-empty <name>=<value>, got "${raw}"`);
  }
  return { name, value };
}

function resolveVariantTarget(
  name: string,
  target: string,
  cwd: string,
  testDir: string,
): PromptVariantSpec {
  const asCwdPath = isAbsolute(target) ? target : resolve(cwd, target);
  if (existsSync(asCwdPath)) {
    const st = statSync(asCwdPath);
    if (st.isDirectory()) return { name, promptsDir: asCwdPath };
    if (asCwdPath.endsWith(".jsonl")) return { name, runsFile: asCwdPath };
  }
  const asTestPath = resolve(testDir, target);
  if (existsSync(asTestPath)) {
    const st = statSync(asTestPath);
    if (st.isDirectory()) return { name, promptsDir: asTestPath };
    if (asTestPath.endsWith(".jsonl")) return { name, runsFile: asTestPath };
  }
  return { name, model: target };
}

export function parseMatrixArgs(
  argv: string[],
  cwd = process.cwd(),
  testDir = DEFAULT_TEST_DIR,
): ParsedMatrixCli {
  let values: {
    variant?: string[];
    system?: string[];
    baseline?: string;
    models?: string;
    conditions?: string;
    runs?: string;
    fixture?: string;
    tag?: string[];
    filter?: string;
    limit?: string;
    seed?: string;
    format?: string;
    out?: string;
    "html-out"?: string;
    "out-jsonl"?: string;
    "fail-on-regression"?: boolean;
    help?: boolean;
  };
  try {
    const parsed = parseArgs({
      args: argv,
      options: {
        variant: { type: "string", multiple: true },
        system: { type: "string", multiple: true },
        baseline: { type: "string" },
        models: { type: "string" },
        conditions: { type: "string", default: CONDITIONS.join(",") },
        runs: { type: "string", default: "1" },
        fixture: { type: "string" },
        tag: { type: "string", multiple: true },
        filter: { type: "string" },
        limit: { type: "string" },
        seed: { type: "string" },
        format: { type: "string", default: "markdown" },
        out: { type: "string" },
        "html-out": { type: "string" },
        "out-jsonl": { type: "string" },
        "fail-on-regression": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    values = parsed.values;
  } catch (err) {
    throw new Error(`${String(err)}\n\n${MATRIX_USAGE}`, { cause: err });
  }

  if (values.help) return { mode: "help" };

  const rawVariants = values.variant ?? [];
  if (rawVariants.length < 2) {
    throw new Error("pass at least two --variant <name>=<model|promptsDir|results.jsonl> flags");
  }

  const variants: PromptVariantSpec[] = [];
  const seen = new Set<string>();
  for (const item of rawVariants) {
    const { name, value } = parseNamedSpec(item, "--variant");
    if (seen.has(name)) {
      throw new Error(`duplicate --variant "${name}"`);
    }
    seen.add(name);
    variants.push(resolveVariantTarget(name, value, cwd, testDir));
  }

  for (const sysItem of values.system ?? []) {
    const { name, value } = parseNamedSpec(sysItem, "--system");
    const match = variants.find((v) => v.name === name);
    if (!match) {
      throw new Error(`--system references unknown variant "${name}"`);
    }
    const candidatePath = isAbsolute(value) ? value : resolve(cwd, value);
    match.systemPrompt =
      existsSync(candidatePath) && statSync(candidatePath).isFile()
        ? readFileSync(candidatePath, "utf8")
        : value;
  }

  const baselineVariant = values.baseline?.trim() || undefined;
  if (baselineVariant && !seen.has(baselineVariant)) {
    throw new Error(`--baseline "${baselineVariant}" is not one of: ${[...seen].join(", ")}`);
  }

  let models: string[] | undefined;
  if (values.models !== undefined) {
    models = values.models
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean);
    if (models.length === 0) throw new Error("--models must include at least one model id");
  }

  const rawConditions = (values.conditions ?? CONDITIONS.join(","))
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  const conditions: Condition[] = [];
  for (const c of rawConditions) {
    if (!isCondition(c)) {
      throw new Error(`unknown condition "${c}" (valid: ${CONDITIONS.join(", ")})`);
    }
    if (!conditions.includes(c)) conditions.push(c);
  }
  if (conditions.length === 0) {
    throw new Error(`--conditions must include at least one of: ${CONDITIONS.join(", ")}`);
  }

  const runsRaw = (values.runs ?? "1").trim();
  if (!/^\d+$/.test(runsRaw) || Number(runsRaw) < 1) {
    throw new Error(`--runs must be a positive integer, got "${values.runs ?? ""}"`);
  }
  const runs = Number(runsRaw);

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

  let tags: string[] | undefined;
  if (values.tag !== undefined) {
    tags = normalizeTags(values.tag);
    if (tags.length === 0) throw new Error("--tag must include at least one non-empty tag");
  }

  let filter: string | undefined;
  if (values.filter !== undefined) {
    filter = values.filter.trim();
    if (!filter) throw new Error("--filter pattern cannot be empty");
    compileFilterMatcher(filter);
  }

  const limit = values.limit !== undefined ? parseLimit(values.limit) : undefined;
  const seed = values.seed !== undefined ? normalizeSeed(values.seed) : undefined;
  const format = normalizeMatrixFormat(values.format ?? "markdown");

  return {
    mode: "run",
    variants,
    ...(baselineVariant ? { baselineVariant } : {}),
    ...(models ? { models } : {}),
    conditions,
    runs,
    ...(fixtures ? { fixtures } : {}),
    ...(tags ? { tags } : {}),
    ...(filter !== undefined ? { filter } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(seed !== undefined ? { seed } : {}),
    format,
    ...(values.out?.trim() ? { out: values.out.trim() } : {}),
    ...(values["html-out"]?.trim() ? { htmlOut: values["html-out"].trim() } : {}),
    ...(values["out-jsonl"]?.trim() ? { outJsonl: values["out-jsonl"].trim() } : {}),
    failOnRegression: Boolean(values["fail-on-regression"]),
  };
}

export async function runMatrixCli(argv: string[]): Promise<number> {
  let cli: ParsedMatrixCli;
  try {
    cli = parseMatrixArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  if (cli.mode === "help") {
    console.log(MATRIX_USAGE);
    return 0;
  }

  try {
    const result = await runPromptMatrix({
      variants: cli.variants,
      baselineVariant: cli.baselineVariant,
      models: cli.models,
      conditions: cli.conditions,
      runs: cli.runs,
      fixtures: cli.fixtures,
      tags: cli.tags,
      filter: cli.filter,
      limit: cli.limit,
      seed: cli.seed,
      outJsonl: cli.outJsonl,
    });

    const rendered =
      cli.format === "json"
        ? formatMatrixJson(result.report)
        : cli.format === "text"
          ? formatMatrixText(result.report)
          : cli.format === "html"
            ? formatMatrixHtml(result.report)
            : formatMatrixMarkdown(result.report);

    if (cli.out) {
      mkdirSync(dirname(resolve(cli.out)), { recursive: true });
      writeFileSync(cli.out, rendered + "\n");
    } else {
      console.log(rendered);
    }
    if (cli.htmlOut) {
      mkdirSync(dirname(resolve(cli.htmlOut)), { recursive: true });
      writeFileSync(cli.htmlOut, formatMatrixHtml(result.report) + "\n");
    }

    if (cli.failOnRegression && result.report.regressedVariants.length > 0) {
      return 1;
    }
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await runMatrixCli(Bun.argv.slice(2)));
}
