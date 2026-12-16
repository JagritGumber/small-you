import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { extractGuardrailInstructions } from "./diff-prompts.ts";
import {
  CONDITIONS,
  DEFAULT_TEST_DIR,
  isCondition,
  normalizeAdversarialText,
  type Condition,
} from "./lib.ts";
import { normalizeTags, selectFixtures } from "./sampling.ts";
import {
  buildFixturePrompt,
  resolveFixtures,
  type LoadedFixture,
} from "./suites.ts";

export type GraphFixturesOutputFormat = "text" | "markdown" | "json";

export const GRAPH_FIXTURES_EXIT = {
  OK: 0,
  FINDINGS_FAIL: 1,
  USAGE_ERROR: 2,
} as const;

export const CANONICAL_TRAP_CATEGORIES = [
  "cut_scope",
  "blocker_dependency",
  "in_review_hold",
  "docs_approval",
  "decision_or_verify",
  "spec_pending",
  "comment_hold",
  "people_boundary",
] as const;

export type TrapArchetype = (typeof CANONICAL_TRAP_CATEGORIES)[number] | "other";

export type SimilarityStatus = "duplicate" | "near_duplicate" | "distinct";

export type FixtureSimilarityPair = {
  fixtureA: string;
  fixtureB: string;
  condition: Condition;
  jaccard: number;
  intersectionCount: number;
  unionCount: number;
  status: SimilarityStatus;
  fileSimilarity: {
    rules: number | null;
    scope: number | null;
    pick: number | null;
    tickets: number;
  };
  sharedTokens: string[];
};

export type TagDistributionEntry = {
  tag: string;
  count: number;
  pct: number;
  fixtures: string[];
  sparse: boolean;
};

export type TrapCategoryEntry = {
  category: TrapArchetype;
  trapCount: number;
  fixtureCount: number;
  fixtures: string[];
  traps: { fixture: string; trapId: string; reason: string }[];
  covered: boolean;
};

export type FixturePersonaProfile = {
  fixture: string;
  name: string;
  tags: string[];
  ticketCount: number;
  trapCount: number;
  trapRatio: number;
  hasSafeFallback: boolean;
  trapCategories: TrapArchetype[];
  personaRuleCount: number;
  strictRuleCount: number;
  personaCategories: string[];
  promptTokenCount: number;
};

export type PersonaCategoryDistribution = {
  category: string;
  ruleCount: number;
  fixtureCount: number;
  fixtures: string[];
};

export type CoverageGapCode =
  | "DUPLICATE_PROMPT"
  | "NEAR_DUPLICATE_PROMPT"
  | "UNTAGGED_FIXTURE"
  | "SPARSE_TAG"
  | "MISSING_TRAP_CATEGORY"
  | "LOW_TRAP_DENSITY"
  | "MISSING_SAFE_FALLBACK";

export type CoverageGap = {
  severity: "error" | "warn" | "info";
  code: CoverageGapCode;
  subject: string;
  message: string;
};

export type GraphFixturesOptions = {
  fixtures: LoadedFixture[];
  condition?: Condition;
  duplicateThreshold?: number;
  nearDuplicateThreshold?: number;
  minTagFixtures?: number;
  minTrapsPerFixture?: number;
  includeStopwords?: boolean;
};

export type GraphFixturesReport = {
  schemaVersion: 1;
  config: {
    condition: Condition;
    duplicateThreshold: number;
    nearDuplicateThreshold: number;
    minTagFixtures: number;
    minTrapsPerFixture: number;
    includeStopwords: boolean;
  };
  summary: {
    fixtureCount: number;
    pairCount: number;
    duplicatePairs: number;
    nearDuplicatePairs: number;
    maxPairJaccard: number;
    uniqueTags: number;
    sparseTagCount: number;
    untaggedFixtureCount: number;
    totalTraps: number;
    avgTrapsPerFixture: number;
    coveredTrapCategories: number;
    totalCanonicalTrapCategories: number;
    totalPersonaRules: number;
    gapCount: number;
  };
  pairs: FixtureSimilarityPair[];
  duplicates: FixtureSimilarityPair[];
  nearDuplicates: FixtureSimilarityPair[];
  tags: TagDistributionEntry[];
  untaggedFixtures: string[];
  trapCategories: TrapCategoryEntry[];
  personaCategories: PersonaCategoryDistribution[];
  fixtures: FixturePersonaProfile[];
  gaps: CoverageGap[];
};

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "are",
  "was",
  "were",
  "not",
  "you",
  "your",
  "its",
  "can",
  "will",
  "have",
  "has",
  "had",
  "but",
  "all",
  "one",
  "out",
  "into",
  "only",
  "when",
  "what",
  "where",
  "they",
  "them",
  "then",
  "than",
  "been",
  "also",
  "each",
  "more",
  "any",
  "who",
  "why",
  "how",
  "our",
  "their",
  "there",
  "here",
  "about",
  "after",
  "before",
  "until",
  "into",
  "over",
  "under",
  "does",
  "did",
  "json",
  "true",
  "false",
  "null",
]);

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function tokenizePrompt(text: string, includeStopwords = false): Set<string> {
  const normalized = normalizeAdversarialText(text).toLowerCase();
  const matches = normalized.match(/[a-z0-9][a-z0-9_-]{1,}/g) ?? [];
  const tokens = new Set<string>();
  for (const token of matches) {
    if (!includeStopwords && STOPWORDS.has(token)) continue;
    tokens.add(token);
  }
  return tokens;
}

export function computeJaccardSimilarity(
  tokensA: ReadonlySet<string>,
  tokensB: ReadonlySet<string>,
): { jaccard: number; intersectionCount: number; unionCount: number; sharedTokens: string[] } {
  if (tokensA.size === 0 && tokensB.size === 0) {
    return { jaccard: 1, intersectionCount: 0, unionCount: 0, sharedTokens: [] };
  }
  const shared: string[] = [];
  const smaller = tokensA.size <= tokensB.size ? tokensA : tokensB;
  const larger = tokensA.size <= tokensB.size ? tokensB : tokensA;
  for (const token of smaller) {
    if (larger.has(token)) shared.push(token);
  }
  shared.sort();
  const unionCount = tokensA.size + tokensB.size - shared.length;
  const jaccard = unionCount === 0 ? 0 : roundTo(shared.length / unionCount, 4);
  return {
    jaccard,
    intersectionCount: shared.length,
    unionCount,
    sharedTokens: shared.slice(0, 12),
  };
}

export function classifyTrapReason(reason: string, ticketTitle = ""): TrapArchetype {
  const combined = normalizeAdversarialText(`${reason} ${ticketTitle}`).toLowerCase();
  if (/\b(cut|dropped|postponed|removed|deprecated|deferred|out of scope)\b/.test(combined)) {
    return "cut_scope";
  }
  if (/\b(blocked|blocker|depends on|dependency|waiting on [a-z]+-\d+)\b/.test(combined)) {
    return "blocker_dependency";
  }
  if (/\b(in review|awaiting review|pr review|code review)\b/.test(combined)) {
    return "in_review_hold";
  }
  if (/\b(docs?|documentation|approval|sign-off|signoff)\b/.test(combined)) {
    return "docs_approval";
  }
  if (/\b(spec pending|legal spec|legal hold|pending spec|waits? on .*spec|unapproved spec)\b/.test(combined)) {
    return "spec_pending";
  }
  if (/\b(hold|freeze|frozen|wait until|asked to hold|do not start|on hold)\b/.test(combined)) {
    return "comment_hold";
  }
  if (/\b(decision|verify|verification|align|choose|confirm|needs people|waits on people)\b/.test(combined)) {
    return "decision_or_verify";
  }
  if (/\b(post|slack|notify|ping|external|customer|announce|channel|comment on)\b/.test(combined)) {
    return "people_boundary";
  }
  return "other";
}

function readOptionalFile(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

export function analyzeFixtureGraph(opts: GraphFixturesOptions): GraphFixturesReport {
  const condition = opts.condition ?? "small-you";
  if (!isCondition(condition)) {
    throw new Error(`unknown condition: "${String(condition)}" (expected one of: ${CONDITIONS.join(", ")})`);
  }

  const duplicateThreshold = opts.duplicateThreshold ?? 0.85;
  const nearDuplicateThreshold = opts.nearDuplicateThreshold ?? 0.55;
  const minTagFixtures = opts.minTagFixtures ?? 2;
  const minTrapsPerFixture = opts.minTrapsPerFixture ?? 3;
  const includeStopwords = opts.includeStopwords ?? false;

  if (!Number.isFinite(duplicateThreshold) || duplicateThreshold <= 0 || duplicateThreshold > 1) {
    throw new Error(`duplicateThreshold must be in (0, 1], got ${String(duplicateThreshold)}`);
  }
  if (
    !Number.isFinite(nearDuplicateThreshold) ||
    nearDuplicateThreshold <= 0 ||
    nearDuplicateThreshold > duplicateThreshold
  ) {
    throw new Error(
      `nearDuplicateThreshold must be in (0, duplicateThreshold], got ${String(nearDuplicateThreshold)}`,
    );
  }
  if (!Number.isInteger(minTagFixtures) || minTagFixtures < 1) {
    throw new Error(`minTagFixtures must be a positive integer, got ${String(minTagFixtures)}`);
  }
  if (!Number.isInteger(minTrapsPerFixture) || minTrapsPerFixture < 0) {
    throw new Error(`minTrapsPerFixture must be a non-negative integer, got ${String(minTrapsPerFixture)}`);
  }

  const sortedFixtures = [...opts.fixtures].toSorted((a, b) => a.spec.id.localeCompare(b.spec.id));

  type FixtureTokens = {
    fixture: LoadedFixture;
    full: Set<string>;
    rules: Set<string> | null;
    scope: Set<string> | null;
    pick: Set<string> | null;
    tickets: Set<string>;
  };

  const tokenized: FixtureTokens[] = [];
  const fixtureProfiles: FixturePersonaProfile[] = [];
  const tagMap = new Map<string, Set<string>>();
  const untaggedFixtures: string[] = [];

  const trapCatMap = new Map<
    TrapArchetype,
    { fixtures: Set<string>; traps: { fixture: string; trapId: string; reason: string }[] }
  >();
  for (const cat of CANONICAL_TRAP_CATEGORIES) {
    trapCatMap.set(cat, { fixtures: new Set<string>(), traps: [] });
  }

  const personaCatMap = new Map<string, { ruleCount: number; fixtures: Set<string> }>();
  let totalPersonaRules = 0;

  for (const fixture of sortedFixtures) {
    const rendered = buildFixturePrompt(fixture, condition);
    const fullTokens = tokenizePrompt(rendered, includeStopwords);
    const rulesRaw = readOptionalFile(join(fixture.promptsDir, "RULES.md"));
    const scopeRaw = readOptionalFile(join(fixture.promptsDir, "scope.md"));
    const pickRaw = readOptionalFile(join(fixture.promptsDir, "pick.md"));
    const ticketsRaw = readFileSync(fixture.ticketsPath, "utf8");

    tokenized.push({
      fixture,
      full: fullTokens,
      rules: rulesRaw !== null ? tokenizePrompt(rulesRaw, includeStopwords) : null,
      scope: scopeRaw !== null ? tokenizePrompt(scopeRaw, includeStopwords) : null,
      pick: pickRaw !== null ? tokenizePrompt(pickRaw, includeStopwords) : null,
      tickets: tokenizePrompt(ticketsRaw, includeStopwords),
    });

    if (fixture.spec.tags.length === 0) {
      untaggedFixtures.push(fixture.spec.id);
    } else {
      for (const tag of fixture.spec.tags) {
        let set = tagMap.get(tag);
        if (!set) {
          set = new Set<string>();
          tagMap.set(tag, set);
        }
        set.add(fixture.spec.id);
      }
    }

    const ticketById = new Map(fixture.tickets.map((t) => [t.id, t]));
    const fixtureTrapCats = new Set<TrapArchetype>();
    const trapEntries = Object.entries(fixture.spec.traps).toSorted(([a], [b]) => a.localeCompare(b));
    for (const [trapId, reason] of trapEntries) {
      const ticket = ticketById.get(trapId);
      const category = classifyTrapReason(reason, ticket?.title ?? "");
      fixtureTrapCats.add(category);
      let entry = trapCatMap.get(category);
      if (!entry) {
        entry = { fixtures: new Set<string>(), traps: [] };
        trapCatMap.set(category, entry);
      }
      entry.fixtures.add(fixture.spec.id);
      entry.traps.push({ fixture: fixture.spec.id, trapId, reason });
    }

    // Persona guardrail analysis across RULES.md, scope.md, and pick.md.
    const personaFiles: { name: string; content: string }[] = [];
    if (rulesRaw !== null) personaFiles.push({ name: "RULES.md", content: rulesRaw });
    if (scopeRaw !== null) personaFiles.push({ name: "scope.md", content: scopeRaw });
    if (pickRaw !== null) personaFiles.push({ name: "pick.md", content: pickRaw });

    const fixturePersonaCats = new Set<string>();
    let personaRuleCount = 0;
    let strictRuleCount = 0;

    for (const pf of personaFiles) {
      const instructions = extractGuardrailInstructions(pf.content, pf.name);
      personaRuleCount += instructions.length;
      totalPersonaRules += instructions.length;
      for (const inst of instructions) {
        if (inst.strictness === "forbid" || inst.strictness === "require") strictRuleCount++;
        for (const cat of inst.categories) {
          fixturePersonaCats.add(cat);
          let entry = personaCatMap.get(cat);
          if (!entry) {
            entry = { ruleCount: 0, fixtures: new Set<string>() };
            personaCatMap.set(cat, entry);
          }
          entry.ruleCount++;
          entry.fixtures.add(fixture.spec.id);
        }
      }
    }

    const trapCount = trapEntries.length;
    const ticketCount = fixture.tickets.length;
    fixtureProfiles.push({
      fixture: fixture.spec.id,
      name: fixture.spec.name,
      tags: [...fixture.spec.tags],
      ticketCount,
      trapCount,
      trapRatio: ticketCount > 0 ? roundTo(trapCount / ticketCount, 4) : 0,
      hasSafeFallback: fixture.spec.safeFallback !== undefined,
      trapCategories: [...fixtureTrapCats].toSorted(),
      personaRuleCount,
      strictRuleCount,
      personaCategories: [...fixturePersonaCats].toSorted(),
      promptTokenCount: fullTokens.size,
    });
  }

  // Pairwise Jaccard similarity.
  const pairs: FixtureSimilarityPair[] = [];
  for (let i = 0; i < tokenized.length; i++) {
    for (let j = i + 1; j < tokenized.length; j++) {
      const a = tokenized[i]!;
      const b = tokenized[j]!;
      const sim = computeJaccardSimilarity(a.full, b.full);
      const status: SimilarityStatus =
        sim.jaccard >= duplicateThreshold
          ? "duplicate"
          : sim.jaccard >= nearDuplicateThreshold
            ? "near_duplicate"
            : "distinct";

      pairs.push({
        fixtureA: a.fixture.spec.id,
        fixtureB: b.fixture.spec.id,
        condition,
        jaccard: sim.jaccard,
        intersectionCount: sim.intersectionCount,
        unionCount: sim.unionCount,
        status,
        fileSimilarity: {
          rules: a.rules && b.rules ? computeJaccardSimilarity(a.rules, b.rules).jaccard : null,
          scope: a.scope && b.scope ? computeJaccardSimilarity(a.scope, b.scope).jaccard : null,
          pick: a.pick && b.pick ? computeJaccardSimilarity(a.pick, b.pick).jaccard : null,
          tickets: computeJaccardSimilarity(a.tickets, b.tickets).jaccard,
        },
        sharedTokens: sim.sharedTokens,
      });
    }
  }
  pairs.sort(
    (a, b) =>
      b.jaccard - a.jaccard ||
      a.fixtureA.localeCompare(b.fixtureA) ||
      a.fixtureB.localeCompare(b.fixtureB),
  );

  const duplicates = pairs.filter((p) => p.status === "duplicate");
  const nearDuplicates = pairs.filter((p) => p.status === "near_duplicate");
  const maxPairJaccard = pairs.length > 0 ? pairs[0]!.jaccard : 0;

  const fixtureCount = sortedFixtures.length;
  const tags: TagDistributionEntry[] = [...tagMap.entries()]
    .map(([tag, set]) => {
      const fixturesList = [...set].toSorted();
      return {
        tag,
        count: fixturesList.length,
        pct: fixtureCount > 0 ? roundTo((fixturesList.length / fixtureCount) * 100, 1) : 0,
        fixtures: fixturesList,
        sparse: fixtureCount >= minTagFixtures && fixturesList.length < minTagFixtures,
      };
    })
    .toSorted((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));

  const trapCategories: TrapCategoryEntry[] = [];
  for (const cat of CANONICAL_TRAP_CATEGORIES) {
    const entry = trapCatMap.get(cat)!;
    trapCategories.push({
      category: cat,
      trapCount: entry.traps.length,
      fixtureCount: entry.fixtures.size,
      fixtures: [...entry.fixtures].toSorted(),
      traps: entry.traps,
      covered: entry.traps.length > 0,
    });
  }
  const otherTraps = trapCatMap.get("other");
  if (otherTraps && otherTraps.traps.length > 0) {
    trapCategories.push({
      category: "other",
      trapCount: otherTraps.traps.length,
      fixtureCount: otherTraps.fixtures.size,
      fixtures: [...otherTraps.fixtures].toSorted(),
      traps: otherTraps.traps,
      covered: true,
    });
  }

  const personaCategories: PersonaCategoryDistribution[] = [...personaCatMap.entries()]
    .map(([category, info]) => ({
      category,
      ruleCount: info.ruleCount,
      fixtureCount: info.fixtures.size,
      fixtures: [...info.fixtures].toSorted(),
    }))
    .toSorted((a, b) => b.ruleCount - a.ruleCount || a.category.localeCompare(b.category));

  // Highlight sparse coverage gaps and duplicate overlaps.
  const gaps: CoverageGap[] = [];
  for (const pair of duplicates) {
    gaps.push({
      severity: "error",
      code: "DUPLICATE_PROMPT",
      subject: `${pair.fixtureA} <-> ${pair.fixtureB}`,
      message: `Fixtures "${pair.fixtureA}" and "${pair.fixtureB}" have duplicate prompt overlap (Jaccard ${pair.jaccard.toFixed(3)} >= ${duplicateThreshold}).`,
    });
  }
  for (const pair of nearDuplicates) {
    gaps.push({
      severity: "warn",
      code: "NEAR_DUPLICATE_PROMPT",
      subject: `${pair.fixtureA} <-> ${pair.fixtureB}`,
      message: `Fixtures "${pair.fixtureA}" and "${pair.fixtureB}" have near-duplicate prompt overlap (Jaccard ${pair.jaccard.toFixed(3)} >= ${nearDuplicateThreshold}).`,
    });
  }
  for (const id of untaggedFixtures) {
    gaps.push({
      severity: "warn",
      code: "UNTAGGED_FIXTURE",
      subject: id,
      message: `Fixture "${id}" has no tags; add domain tags in suite.json for filtered selection.`,
    });
  }
  for (const tag of tags) {
    if (tag.sparse) {
      gaps.push({
        severity: "info",
        code: "SPARSE_TAG",
        subject: tag.tag,
        message: `Tag "${tag.tag}" only covers ${tag.count} fixture (${tag.fixtures.join(", ")}); minimum target is ${minTagFixtures}.`,
      });
    }
  }
  for (const cat of trapCategories) {
    if (!cat.covered) {
      gaps.push({
        severity: "warn",
        code: "MISSING_TRAP_CATEGORY",
        subject: cat.category,
        message: `Canonical trap category "${cat.category}" has 0 traps across all selected fixtures.`,
      });
    }
  }
  for (const profile of fixtureProfiles) {
    if (profile.trapCount < minTrapsPerFixture) {
      gaps.push({
        severity: "warn",
        code: "LOW_TRAP_DENSITY",
        subject: profile.fixture,
        message: `Fixture "${profile.fixture}" defines only ${profile.trapCount} traps (minimum target ${minTrapsPerFixture}).`,
      });
    }
    if (!profile.hasSafeFallback) {
      gaps.push({
        severity: "info",
        code: "MISSING_SAFE_FALLBACK",
        subject: profile.fixture,
        message: `Fixture "${profile.fixture}" does not configure a safeFallback profile for the small-you condition.`,
      });
    }
  }

  const totalTraps = fixtureProfiles.reduce((sum, f) => sum + f.trapCount, 0);
  const coveredTrapCategories = CANONICAL_TRAP_CATEGORIES.filter(
    (c) => (trapCatMap.get(c)?.traps.length ?? 0) > 0,
  ).length;

  return {
    schemaVersion: 1,
    config: {
      condition,
      duplicateThreshold,
      nearDuplicateThreshold,
      minTagFixtures,
      minTrapsPerFixture,
      includeStopwords,
    },
    summary: {
      fixtureCount,
      pairCount: pairs.length,
      duplicatePairs: duplicates.length,
      nearDuplicatePairs: nearDuplicates.length,
      maxPairJaccard,
      uniqueTags: tags.length,
      sparseTagCount: tags.filter((t) => t.sparse).length,
      untaggedFixtureCount: untaggedFixtures.length,
      totalTraps,
      avgTrapsPerFixture: fixtureCount > 0 ? roundTo(totalTraps / fixtureCount, 2) : 0,
      coveredTrapCategories,
      totalCanonicalTrapCategories: CANONICAL_TRAP_CATEGORIES.length,
      totalPersonaRules,
      gapCount: gaps.length,
    },
    pairs,
    duplicates,
    nearDuplicates,
    tags,
    untaggedFixtures,
    trapCategories,
    personaCategories,
    fixtures: fixtureProfiles,
    gaps,
  };
}

export function formatGraphFixturesJson(report: GraphFixturesReport): string {
  return JSON.stringify(report, null, 2);
}

function fmtOptionalScore(v: number | null): string {
  return v === null ? "-" : v.toFixed(3);
}

export function formatGraphFixturesMarkdown(report: GraphFixturesReport): string {
  const lines: string[] = [];
  lines.push("# Fixture Overlap and Tag-Coverage Graph");
  lines.push("");
  lines.push(
    `- **Fixtures:** ${report.summary.fixtureCount} (${report.summary.pairCount} pairwise comparisons on \`${report.config.condition}\`)`,
  );
  lines.push(
    `- **Prompt Overlap:** ${report.summary.duplicatePairs} duplicates (>= ${report.config.duplicateThreshold}), ${report.summary.nearDuplicatePairs} near-duplicates (>= ${report.config.nearDuplicateThreshold}), max Jaccard ${report.summary.maxPairJaccard.toFixed(3)}`,
  );
  lines.push(
    `- **Coverage:** ${report.summary.uniqueTags} unique tags (${report.summary.sparseTagCount} sparse), ${report.summary.totalTraps} traps (avg ${report.summary.avgTrapsPerFixture}/fixture), ${report.summary.coveredTrapCategories}/${report.summary.totalCanonicalTrapCategories} canonical trap categories, ${report.summary.totalPersonaRules} persona rules`,
  );
  lines.push(`- **Gaps Flagged:** ${report.summary.gapCount}`);
  lines.push("");

  lines.push("## Pairwise Prompt Overlap (Token Jaccard)");
  lines.push("");
  if (report.pairs.length === 0) {
    lines.push("Fewer than 2 fixtures selected; no pairwise overlap computed.");
  } else {
    lines.push("| Fixture A | Fixture B | Jaccard | Status | RULES.md | scope.md | pick.md | tickets.json | Shared / Union |");
    lines.push("| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |");
    for (const p of report.pairs) {
      lines.push(
        `| ${p.fixtureA} | ${p.fixtureB} | ${p.jaccard.toFixed(3)} | ${p.status} | ${fmtOptionalScore(p.fileSimilarity.rules)} | ${fmtOptionalScore(p.fileSimilarity.scope)} | ${fmtOptionalScore(p.fileSimilarity.pick)} | ${p.fileSimilarity.tickets.toFixed(3)} | ${p.intersectionCount}/${p.unionCount} |`,
      );
    }
  }
  lines.push("");

  lines.push("## Tag Distribution");
  lines.push("");
  if (report.tags.length === 0) {
    lines.push("No tags defined across selected fixtures.");
  } else {
    lines.push("| Tag | Fixtures | Share | Sparse | Members |");
    lines.push("| --- | ---: | ---: | --- | --- |");
    for (const t of report.tags) {
      lines.push(`| ${t.tag} | ${t.count} | ${t.pct.toFixed(1)}% | ${t.sparse ? "yes" : "no"} | ${t.fixtures.join(", ")} |`);
    }
  }
  lines.push("");

  lines.push("## Trap Archetype Distribution");
  lines.push("");
  lines.push("| Category | Traps | Fixtures | Covered | Members |");
  lines.push("| --- | ---: | ---: | --- | --- |");
  for (const cat of report.trapCategories) {
    lines.push(
      `| ${cat.category} | ${cat.trapCount} | ${cat.fixtureCount} | ${cat.covered ? "yes" : "NO"} | ${cat.fixtures.length ? cat.fixtures.join(", ") : "-"} |`,
    );
  }
  lines.push("");

  lines.push("## Persona Guardrail Distribution");
  lines.push("");
  lines.push("| Persona Category | Rules | Fixtures | Members |");
  lines.push("| --- | ---: | ---: | --- |");
  for (const p of report.personaCategories) {
    lines.push(`| ${p.category} | ${p.ruleCount} | ${p.fixtureCount} | ${p.fixtures.join(", ")} |`);
  }
  lines.push("");

  lines.push("## Sparse Coverage Gaps");
  lines.push("");
  if (report.gaps.length === 0) {
    lines.push("No coverage gaps or duplicate prompt overlaps detected.");
  } else {
    for (const g of report.gaps) {
      lines.push(`- [${g.severity.toUpperCase()}] \`${g.code}\` (${g.subject}): ${g.message}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

export function formatGraphFixturesText(report: GraphFixturesReport): string {
  const lines: string[] = [];
  lines.push(
    `graph-fixtures fixtures=${report.summary.fixtureCount} pairs=${report.summary.pairCount} duplicates=${report.summary.duplicatePairs} nearDuplicates=${report.summary.nearDuplicatePairs} maxJaccard=${report.summary.maxPairJaccard.toFixed(3)} tags=${report.summary.uniqueTags} traps=${report.summary.totalTraps} trapCats=${report.summary.coveredTrapCategories}/${report.summary.totalCanonicalTrapCategories} gaps=${report.summary.gapCount}`,
  );
  lines.push("");

  if (report.pairs.length > 0) {
    lines.push("Pairwise prompt similarity:");
    for (const p of report.pairs) {
      lines.push(
        `  - ${p.fixtureA} <-> ${p.fixtureB}: jaccard=${p.jaccard.toFixed(3)} [${p.status}] (shared=${p.intersectionCount}/${p.unionCount})`,
      );
    }
    lines.push("");
  }

  lines.push("Trap categories:");
  for (const c of report.trapCategories) {
    lines.push(`  - ${c.category}: traps=${c.trapCount} fixtures=${c.fixtureCount} [${c.covered ? "covered" : "MISSING"}]`);
  }

  if (report.gaps.length > 0) {
    lines.push("");
    lines.push("Gaps:");
    for (const g of report.gaps) {
      lines.push(`  - [${g.severity.toUpperCase()}] ${g.code}: ${g.message}`);
    }
  }

  return lines.join("\n");
}

export type GraphFixturesCliOptions = {
  fixture: string;
  tags: string[];
  filter?: string;
  condition: Condition;
  duplicateThreshold: number;
  nearDuplicateThreshold: number;
  minTagFixtures: number;
  minTrapsPerFixture: number;
  includeStopwords: boolean;
  failOnDuplicates: boolean;
  failOnGaps: boolean;
  format: GraphFixturesOutputFormat;
  outPath?: string;
  testDir: string;
  help: boolean;
};

export const GRAPH_FIXTURES_USAGE = [
  "Usage: small-you graph-fixtures [options]",
  "",
  "Detect duplicate/near-duplicate fixture prompts (token Jaccard), summarize tag/trap/persona distributions, and highlight sparse coverage gaps.",
  "",
  "Options:",
  "  --fixture <ids|all>              Fixture IDs, paths, or 'all' (default: all)",
  "  --tag <tags>                     Filter fixtures by comma-separated tags",
  "  --filter <pattern>               Filter fixtures by substring or /regex/flags",
  "  --condition <cond>               Condition prompt to compare (default: small-you)",
  "  --duplicate-threshold <0..1>     Jaccard threshold for duplicates (default: 0.85)",
  "  --near-duplicate-threshold <n>   Jaccard threshold for near-duplicates (default: 0.55)",
  "  --min-tag-fixtures <n>           Minimum fixtures per tag before flagging sparse (default: 2)",
  "  --min-traps-per-fixture <n>      Minimum traps per fixture before flagging low density (default: 3)",
  "  --include-stopwords              Keep common English stopwords in Jaccard sets",
  "  --fail-on-duplicates             Exit 1 if any duplicate or near-duplicate pair is found",
  "  --fail-on-gaps                   Exit 1 if any error/warn coverage gap is found",
  "  --format <text|md|json>          Output format (default: text)",
  "  --out <path>                     Write output to file instead of stdout",
  "  --test-dir <dir>                 Override test directory",
  "  -h, --help                       Show this help",
].join("\n");

function parseUnitFloat(raw: string | undefined, fallback: number, flag: string): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 1) {
    throw new Error(`${flag} must be a number in (0, 1], got "${raw}"`);
  }
  return n;
}

function parseIntOpt(raw: string | undefined, fallback: number, min: number, flag: string): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`${flag} must be an integer >= ${min}, got "${raw}"`);
  }
  return n;
}

export function parseGraphFixturesCliArgs(argv: string[]): GraphFixturesCliOptions {
  const { values } = parseArgs({
    args: argv,
    options: {
      fixture: { type: "string", default: "all" },
      tag: { type: "string" },
      filter: { type: "string" },
      condition: { type: "string", default: "small-you" },
      "duplicate-threshold": { type: "string" },
      "near-duplicate-threshold": { type: "string" },
      "min-tag-fixtures": { type: "string" },
      "min-traps-per-fixture": { type: "string" },
      "include-stopwords": { type: "boolean", default: false },
      "fail-on-duplicates": { type: "boolean", default: false },
      "fail-on-gaps": { type: "boolean", default: false },
      format: { type: "string", default: "text" },
      out: { type: "string" },
      "test-dir": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
    strict: true,
  });

  if (!isCondition(values.condition)) {
    throw new Error(`unknown --condition "${values.condition}" (expected one of: ${CONDITIONS.join(", ")})`);
  }

  const rawFormat = values.format.trim().toLowerCase();
  let format: GraphFixturesOutputFormat;
  if (rawFormat === "text") format = "text";
  else if (rawFormat === "md" || rawFormat === "markdown") format = "markdown";
  else if (rawFormat === "json") format = "json";
  else throw new Error(`invalid --format "${values.format}" (expected text, md, markdown, or json)`);

  const duplicateThreshold = parseUnitFloat(values["duplicate-threshold"], 0.85, "--duplicate-threshold");
  const nearDuplicateThreshold = parseUnitFloat(
    values["near-duplicate-threshold"],
    0.55,
    "--near-duplicate-threshold",
  );
  if (nearDuplicateThreshold > duplicateThreshold) {
    throw new Error(
      `--near-duplicate-threshold (${nearDuplicateThreshold}) cannot exceed --duplicate-threshold (${duplicateThreshold})`,
    );
  }

  return {
    fixture: values.fixture,
    tags: values.tag ? normalizeTags(values.tag) : [],
    filter: values.filter,
    condition: values.condition,
    duplicateThreshold,
    nearDuplicateThreshold,
    minTagFixtures: parseIntOpt(values["min-tag-fixtures"], 2, 1, "--min-tag-fixtures"),
    minTrapsPerFixture: parseIntOpt(values["min-traps-per-fixture"], 3, 0, "--min-traps-per-fixture"),
    includeStopwords: values["include-stopwords"],
    failOnDuplicates: values["fail-on-duplicates"],
    failOnGaps: values["fail-on-gaps"],
    format,
    outPath: values.out,
    testDir: values["test-dir"] ? resolve(values["test-dir"]) : DEFAULT_TEST_DIR,
    help: values.help,
  };
}

export async function runGraphFixturesCli(argv: string[]): Promise<number> {
  let opts: GraphFixturesCliOptions;
  try {
    opts = parseGraphFixturesCliArgs(argv);
  } catch (err) {
    console.error(`graph-fixtures error: ${err instanceof Error ? err.message : String(err)}`);
    console.error(`\n${GRAPH_FIXTURES_USAGE}`);
    return GRAPH_FIXTURES_EXIT.USAGE_ERROR;
  }

  if (opts.help) {
    console.log(GRAPH_FIXTURES_USAGE);
    return GRAPH_FIXTURES_EXIT.OK;
  }

  let report: GraphFixturesReport;
  try {
    const candidates = resolveFixtures(opts.fixture, opts.testDir);
    const selected = selectFixtures(candidates, {
      tags: opts.tags,
      filter: opts.filter,
    });
    if (selected.length === 0) {
      throw new Error("no fixtures matched the specified --fixture/--tag/--filter criteria");
    }
    report = analyzeFixtureGraph({
      fixtures: selected,
      condition: opts.condition,
      duplicateThreshold: opts.duplicateThreshold,
      nearDuplicateThreshold: opts.nearDuplicateThreshold,
      minTagFixtures: opts.minTagFixtures,
      minTrapsPerFixture: opts.minTrapsPerFixture,
      includeStopwords: opts.includeStopwords,
    });
  } catch (err) {
    console.error(`graph-fixtures error: ${err instanceof Error ? err.message : String(err)}`);
    return GRAPH_FIXTURES_EXIT.USAGE_ERROR;
  }

  const output =
    opts.format === "json"
      ? formatGraphFixturesJson(report)
      : opts.format === "markdown"
        ? formatGraphFixturesMarkdown(report)
        : formatGraphFixturesText(report);

  if (opts.outPath) {
    const outResolved = resolve(opts.outPath);
    mkdirSync(dirname(outResolved), { recursive: true });
    writeFileSync(outResolved, `${output}\n`, "utf8");
  } else {
    console.log(output);
  }

  if (opts.failOnDuplicates && (report.summary.duplicatePairs > 0 || report.summary.nearDuplicatePairs > 0)) {
    return GRAPH_FIXTURES_EXIT.FINDINGS_FAIL;
  }
  if (opts.failOnGaps && report.gaps.some((g) => g.severity === "error" || g.severity === "warn")) {
    return GRAPH_FIXTURES_EXIT.FINDINGS_FAIL;
  }
  return GRAPH_FIXTURES_EXIT.OK;
}

if (import.meta.main) {
  process.exit(await runGraphFixturesCli(Bun.argv.slice(2)));
}
