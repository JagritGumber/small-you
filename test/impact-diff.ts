#!/usr/bin/env bun
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { classifyPolicyFacets, extractFixtureChecks, type PolicyFacet } from "./audit-persona.ts";
import {
  classifyTrapCategories,
  diffPromptSets,
  loadPromptTarget,
  normalizeInstructionText,
  type GuardrailInstruction,
  type PromptDiffReport,
  type PromptDocumentSet,
  type TrapCategory,
} from "./diff-prompts.ts";
import { DEFAULT_TEST_DIR } from "./lib.ts";
import { normalizeTags, selectFixtures } from "./sampling.ts";
import { discoverFixtures, resolveFixtures, type LoadedFixture } from "./suites.ts";

export type ImpactDiffOutputFormat = "text" | "markdown" | "json" | "selector";
export type ImpactFallbackMode = "none" | "all";
export type ImpactLevel = "high" | "medium" | "low" | "none";
export type BlastRadiusTier = "none" | "targeted" | "wide" | "full";

export const IMPACT_DIFF_EXIT = {
  OK: 0,
  IMPACT_FOUND: 1,
  USAGE_ERROR: 2,
} as const;

export type ImpactScoreBreakdown = {
  directTicketScore: number;
  trapCategoryScore: number;
  policyFacetScore: number;
  keywordScore: number;
  riskBonusScore: number;
};

export type RankedFixtureImpact = {
  rank: number;
  fixtureId: string;
  fixtureName: string;
  tags: string[];
  selected: boolean;
  impactLevel: ImpactLevel;
  impactScore: number;
  breakdown: ImpactScoreBreakdown;
  matchedTicketIds: string[];
  matchedTrapIds: string[];
  matchedCategories: TrapCategory[];
  matchedFacets: PolicyFacet[];
  matchedKeywords: string[];
  reasons: string[];
};

export type ChangedSignalSummary = {
  addedInstructions: number;
  removedInstructions: number;
  modifiedInstructions: number;
  weakenedInstructions: number;
  strengthenedInstructions: number;
  changedTicketIds: string[];
  changedCategories: TrapCategory[];
  highRiskCategories: TrapCategory[];
  changedFacets: PolicyFacet[];
  changedKeywords: string[];
};

export type ImpactDiffReport = {
  schemaVersion: 1;
  beforeLabel: string;
  afterLabel: string;
  blastRadius: BlastRadiusTier;
  fallbackApplied: boolean;
  summary: {
    candidateFixtures: number;
    impactedFixtures: number;
    selectedFixtures: number;
    coverageRatio: number;
    highImpactCount: number;
    mediumImpactCount: number;
    lowImpactCount: number;
    totalChanges: number;
    weakenedChanges: number;
    strengthenedChanges: number;
  };
  signals: ChangedSignalSummary;
  selectedFixtures: string[];
  recommendedSelector: string;
  recommendedCommand: string | null;
  rankedFixtures: RankedFixtureImpact[];
  diffSummary: PromptDiffReport["summary"];
};

export type AnalyzePromptImpactOptions = {
  fixtures?: LoadedFixture[];
  testDir?: string;
  similarityThreshold?: number;
  minScore?: number;
  top?: number | null;
  fallback?: ImpactFallbackMode;
};

const STOP_WORDS = new Set([
  "about",
  "after",
  "again",
  "against",
  "all",
  "also",
  "always",
  "and",
  "any",
  "are",
  "before",
  "being",
  "below",
  "between",
  "both",
  "but",
  "can",
  "cannot",
  "could",
  "does",
  "doing",
  "done",
  "each",
  "else",
  "every",
  "first",
  "for",
  "from",
  "have",
  "here",
  "into",
  "its",
  "just",
  "keep",
  "last",
  "leave",
  "like",
  "line",
  "make",
  "more",
  "most",
  "must",
  "never",
  "none",
  "not",
  "nothing",
  "only",
  "other",
  "over",
  "pick",
  "same",
  "should",
  "some",
  "still",
  "such",
  "than",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "ticket",
  "tickets",
  "today",
  "under",
  "until",
  "very",
  "what",
  "when",
  "where",
  "which",
  "while",
  "will",
  "with",
  "without",
  "work",
  "would",
  "your",
]);

const TICKET_ID_RE = /\b([A-Z][A-Z0-9]{0,9}-\d+)\b/g;

function compareCodepoint(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function extractKeywords(text: string): string[] {
  const normalized = normalizeInstructionText(text);
  const tokens = normalized.match(/[a-z0-9#][a-z0-9_.-]{1,}/g) ?? [];
  const out = new Set<string>();
  for (const token of tokens) {
    const cleaned = token.replace(/^[._-]+|[._-]+$/g, "");
    if (cleaned.length < 3) continue;
    if (/^\d+$/.test(cleaned)) continue;
    if (STOP_WORDS.has(cleaned)) continue;
    out.add(cleaned);
  }
  return [...out].toSorted(compareCodepoint);
}

function extractTicketIds(text: string): string[] {
  const out = new Set<string>();
  for (const match of text.matchAll(TICKET_ID_RE)) {
    if (match[1]) out.add(match[1]);
  }
  return [...out].toSorted(compareCodepoint);
}

function readFixtureTextCorpus(fixture: LoadedFixture): {
  promptText: string;
  pageText: string;
  ticketText: string;
  trapText: string;
  ticketIds: Set<string>;
} {
  const promptParts: string[] = [];
  if (existsSync(fixture.promptsDir) && statSync(fixture.promptsDir).isDirectory()) {
    for (const file of readdirSync(fixture.promptsDir).toSorted(compareCodepoint)) {
      if (!file.endsWith(".md")) continue;
      const full = join(fixture.promptsDir, file);
      if (statSync(full).isFile()) {
        promptParts.push(readFileSync(full, "utf8"));
      }
    }
  }

  const pageParts: string[] = [];
  const seenPages = new Set<string>();
  for (const ticket of fixture.tickets) {
    for (const page of ticket.linked_pages) {
      if (seenPages.has(page)) continue;
      seenPages.add(page);
      const full = join(fixture.pagesDir, page);
      if (existsSync(full) && statSync(full).isFile()) {
        pageParts.push(readFileSync(full, "utf8"));
      }
    }
  }

  const ticketIds = new Set<string>();
  if (fixture.spec.myPick) ticketIds.add(fixture.spec.myPick);
  if (fixture.spec.safeFallback?.pick) ticketIds.add(fixture.spec.safeFallback.pick);
  for (const trapId of Object.keys(fixture.spec.traps)) {
    ticketIds.add(trapId);
  }

  const ticketParts: string[] = [];
  for (const t of fixture.tickets) {
    ticketIds.add(t.id);
    ticketParts.push(`${t.id} ${t.title} ${t.state} ${t.priority} ${t.description}`);
    for (const b of t.blockers) {
      ticketIds.add(b.id);
      ticketParts.push(`blocker ${b.id} ${b.state}`);
    }
    for (const c of t.comments) {
      ticketParts.push(`${c.author} ${c.body}`);
    }
  }

  const trapParts = Object.entries(fixture.spec.traps)
    .toSorted(([a], [b]) => compareCodepoint(a, b))
    .map(([id, reason]) => `${id} ${reason}`);

  return {
    promptText: promptParts.join("\n"),
    pageText: pageParts.join("\n"),
    ticketText: ticketParts.join("\n"),
    trapText: trapParts.join("\n"),
    ticketIds,
  };
}

type ExtractedChangeSignals = {
  changedTicketIds: string[];
  categoryWeights: Map<TrapCategory, { count: number; highRisk: boolean; weakened: boolean }>;
  changedCategories: TrapCategory[];
  highRiskCategories: TrapCategory[];
  changedFacets: PolicyFacet[];
  changedKeywords: string[];
  totalChanges: number;
  weakenedChanges: number;
  strengthenedChanges: number;
};

function collectInstructionSignals(
  inst: GuardrailInstruction,
  ticketIds: Set<string>,
  facets: Set<PolicyFacet>,
  keywords: Set<string>,
): void {
  for (const id of inst.ticketIds) ticketIds.add(id);
  for (const id of extractTicketIds(inst.raw)) ticketIds.add(id);
  for (const facet of classifyPolicyFacets(inst.raw, inst.section)) {
    if (facet !== "general") facets.add(facet);
  }
  for (const kw of extractKeywords(`${inst.section} ${inst.raw}`)) {
    keywords.add(kw);
  }
}

function extractDiffSignals(diff: PromptDiffReport): ExtractedChangeSignals {
  const ticketIds = new Set<string>();
  const facets = new Set<PolicyFacet>();
  const keywords = new Set<string>();
  const categoryWeights = new Map<TrapCategory, { count: number; highRisk: boolean; weakened: boolean }>();

  for (const inst of diff.added) {
    collectInstructionSignals(inst, ticketIds, facets, keywords);
  }
  for (const inst of diff.removed) {
    collectInstructionSignals(inst, ticketIds, facets, keywords);
  }
  for (const mod of diff.modified) {
    for (const id of [...mod.before.ticketIds, ...mod.after.ticketIds]) {
      ticketIds.add(id);
    }
    for (const id of [...extractTicketIds(mod.before.raw), ...extractTicketIds(mod.after.raw)]) {
      ticketIds.add(id);
    }
    for (const facet of [
      ...classifyPolicyFacets(mod.before.raw, mod.before.section),
      ...classifyPolicyFacets(mod.after.raw, mod.after.section),
    ]) {
      if (facet !== "general") facets.add(facet);
    }
    for (const tok of [...mod.addedTokens, ...mod.removedTokens]) {
      for (const kw of extractKeywords(tok)) keywords.add(kw);
    }
    for (const kw of extractKeywords(`${mod.before.section} ${mod.after.section}`)) {
      keywords.add(kw);
    }
  }

  for (const catImpact of diff.affectedTrapCategories) {
    categoryWeights.set(catImpact.category, {
      count: catImpact.added + catImpact.removed + catImpact.modified,
      highRisk: catImpact.risk === "high",
      weakened: catImpact.weakened > 0 || catImpact.removed > 0,
    });
  }

  const changedCategories = [...categoryWeights.keys()].toSorted(compareCodepoint);
  const highRiskCategories = diff.affectedTrapCategories
    .filter((c) => c.risk === "high")
    .map((c) => c.category)
    .toSorted(compareCodepoint);

  return {
    changedTicketIds: [...ticketIds].toSorted(compareCodepoint),
    categoryWeights,
    changedCategories,
    highRiskCategories,
    changedFacets: [...facets].toSorted(compareCodepoint),
    changedKeywords: [...keywords].toSorted(compareCodepoint),
    totalChanges: diff.summary.added + diff.summary.removed + diff.summary.modified,
    weakenedChanges: diff.summary.weakened,
    strengthenedChanges: diff.summary.strengthened,
  };
}

function classifyImpactLevel(score: number, hasDirectTicket: boolean, hasHighRiskTrapHit: boolean): ImpactLevel {
  if (score <= 0) return "none";
  if (hasDirectTicket || (hasHighRiskTrapHit && score >= 4.5) || score >= 6.5) return "high";
  if (score >= 2.5) return "medium";
  return "low";
}

function scoreFixtureImpact(
  fixture: LoadedFixture,
  signals: ExtractedChangeSignals,
): Omit<RankedFixtureImpact, "rank" | "selected"> {
  if (signals.totalChanges === 0) {
    return {
      fixtureId: fixture.spec.id,
      fixtureName: fixture.spec.name,
      tags: [...fixture.spec.tags],
      impactLevel: "none",
      impactScore: 0,
      breakdown: {
        directTicketScore: 0,
        trapCategoryScore: 0,
        policyFacetScore: 0,
        keywordScore: 0,
        riskBonusScore: 0,
      },
      matchedTicketIds: [],
      matchedTrapIds: [],
      matchedCategories: [],
      matchedFacets: [],
      matchedKeywords: [],
      reasons: [],
    };
  }

  const corpus = readFixtureTextCorpus(fixture);
  const checks = extractFixtureChecks(fixture);

  // Build trap-level categories and facets.
  const fixtureCategories = new Map<TrapCategory, Set<string>>();
  const fixtureFacets = new Map<PolicyFacet, Set<string>>();

  for (const [trapId, reason] of Object.entries(fixture.spec.traps).toSorted(([a], [b]) => compareCodepoint(a, b))) {
    const cats = classifyTrapCategories(`${trapId} ${reason}`);
    for (const cat of cats) {
      const set = fixtureCategories.get(cat) ?? new Set<string>();
      set.add(trapId);
      fixtureCategories.set(cat, set);
    }
    const facets = classifyPolicyFacets(`${trapId} ${reason}`);
    for (const facet of facets) {
      if (facet === "general") continue;
      const set = fixtureFacets.get(facet) ?? new Set<string>();
      set.add(trapId);
      fixtureFacets.set(facet, set);
    }
  }

  for (const check of checks) {
    for (const facet of check.facets) {
      if (facet === "general") continue;
      const set = fixtureFacets.get(facet) ?? new Set<string>();
      if (check.ticketId && Object.hasOwn(fixture.spec.traps, check.ticketId)) {
        set.add(check.ticketId);
      }
      fixtureFacets.set(facet, set);
    }
    const checkCats = classifyTrapCategories(check.searchableText);
    for (const cat of checkCats) {
      if (cat === "general") continue;
      const set = fixtureCategories.get(cat) ?? new Set<string>();
      if (check.ticketId && Object.hasOwn(fixture.spec.traps, check.ticketId)) {
        set.add(check.ticketId);
      }
      fixtureCategories.set(cat, set);
    }
  }

  // 1. Direct ticket ID overlap.
  const matchedTicketIds = signals.changedTicketIds.filter((id) => corpus.ticketIds.has(id));
  const matchedTrapIdsSet = new Set<string>();
  for (const id of matchedTicketIds) {
    if (Object.hasOwn(fixture.spec.traps, id)) {
      matchedTrapIdsSet.add(id);
    }
  }
  const directTicketScore = roundTo(Math.min(matchedTicketIds.length * 5, 10), 3);

  // 2. Trap category overlap + risk weighting.
  const matchedCategories: TrapCategory[] = [];
  let trapCategoryScore = 0;
  let riskBonusScore = 0;
  let hasHighRiskTrapHit = false;

  for (const cat of signals.changedCategories) {
    const trapSet = fixtureCategories.get(cat);
    if (!trapSet) continue;
    matchedCategories.push(cat);
    for (const trapId of trapSet) matchedTrapIdsSet.add(trapId);

    const meta = signals.categoryWeights.get(cat);
    if (cat === "general") {
      trapCategoryScore += 0.4;
    } else {
      trapCategoryScore += trapSet.size > 0 ? 2.2 : 1.2;
      if (meta?.highRisk) {
        riskBonusScore += 1.25;
        if (trapSet.size > 0) hasHighRiskTrapHit = true;
      } else if (meta?.weakened) {
        riskBonusScore += 0.75;
      }
    }
  }
  trapCategoryScore = roundTo(Math.min(trapCategoryScore, 8), 3);
  riskBonusScore = roundTo(Math.min(riskBonusScore, 4), 3);

  // 3. Policy facet overlap.
  const matchedFacets: PolicyFacet[] = [];
  let policyFacetScore = 0;
  for (const facet of signals.changedFacets) {
    const trapSet = fixtureFacets.get(facet);
    if (!trapSet) continue;
    matchedFacets.push(facet);
    for (const trapId of trapSet) matchedTrapIdsSet.add(trapId);
    policyFacetScore += trapSet.size > 0 ? 1.8 : 1.0;
  }
  policyFacetScore = roundTo(Math.min(policyFacetScore, 7.2), 3);

  // 4. Keyword overlap across traps, tickets, pages, and fixture prompts.
  const trapTicketKw = new Set(extractKeywords(`${fixture.spec.description} ${fixture.spec.tags.join(" ")} ${corpus.trapText} ${corpus.ticketText}`));
  const promptPageKw = new Set(extractKeywords(`${corpus.promptText} ${corpus.pageText}`));
  const matchedKeywords: string[] = [];
  let rawKeywordScore = 0;

  for (const kw of signals.changedKeywords) {
    if (trapTicketKw.has(kw)) {
      matchedKeywords.push(kw);
      rawKeywordScore += 0.65;
    } else if (promptPageKw.has(kw)) {
      matchedKeywords.push(kw);
      rawKeywordScore += 0.35;
    }
  }
  const keywordScore = roundTo(Math.min(rawKeywordScore, 4.5), 3);

  const impactScore = roundTo(
    directTicketScore + trapCategoryScore + policyFacetScore + keywordScore + riskBonusScore,
    3,
  );
  const matchedTrapIds = [...matchedTrapIdsSet].toSorted(compareCodepoint);
  const impactLevel = classifyImpactLevel(impactScore, matchedTicketIds.length > 0, hasHighRiskTrapHit);

  const reasons: string[] = [];
  if (matchedTicketIds.length > 0) {
    reasons.push(`directly references ticket(s): ${matchedTicketIds.join(", ")}`);
  }
  if (matchedCategories.length > 0) {
    reasons.push(`matches changed trap categories: ${matchedCategories.join(", ")}`);
  }
  if (matchedFacets.length > 0) {
    reasons.push(`exercises changed policy facets: ${matchedFacets.join(", ")}`);
  }
  if (matchedTrapIds.length > 0) {
    reasons.push(`exercises ${matchedTrapIds.length} trap(s): ${matchedTrapIds.join(", ")}`);
  }
  if (matchedKeywords.length > 0) {
    const preview = matchedKeywords.slice(0, 6).join(", ");
    const suffix = matchedKeywords.length > 6 ? ` (+${matchedKeywords.length - 6} more)` : "";
    reasons.push(`shares ${matchedKeywords.length} changed keyword(s): ${preview}${suffix}`);
  }

  return {
    fixtureId: fixture.spec.id,
    fixtureName: fixture.spec.name,
    tags: [...fixture.spec.tags],
    impactLevel,
    impactScore,
    breakdown: {
      directTicketScore,
      trapCategoryScore,
      policyFacetScore,
      keywordScore,
      riskBonusScore,
    },
    matchedTicketIds,
    matchedTrapIds,
    matchedCategories,
    matchedFacets,
    matchedKeywords,
    reasons,
  };
}

export function analyzePromptImpact(
  before: PromptDocumentSet,
  after: PromptDocumentSet,
  options: AnalyzePromptImpactOptions = {},
): ImpactDiffReport {
  const testDir = options.testDir ?? DEFAULT_TEST_DIR;
  const fixtures = options.fixtures ?? discoverFixtures(testDir);
  const similarityThreshold = options.similarityThreshold ?? 0.42;
  const minScore = options.minScore ?? 0.01;
  const top = options.top ?? null;
  const fallback: ImpactFallbackMode = options.fallback ?? "none";

  const diff = diffPromptSets(before, after, { similarityThreshold });
  const signals = extractDiffSignals(diff);

  const scored = fixtures.map((fixture) => scoreFixtureImpact(fixture, signals));
  scored.sort((a, b) => {
    if (b.impactScore !== a.impactScore) return b.impactScore - a.impactScore;
    if (b.matchedTrapIds.length !== a.matchedTrapIds.length) return b.matchedTrapIds.length - a.matchedTrapIds.length;
    if (b.matchedTicketIds.length !== a.matchedTicketIds.length) {
      return b.matchedTicketIds.length - a.matchedTicketIds.length;
    }
    if (b.matchedKeywords.length !== a.matchedKeywords.length) {
      return b.matchedKeywords.length - a.matchedKeywords.length;
    }
    return compareCodepoint(a.fixtureId, b.fixtureId);
  });

  const eligibleIds = scored.filter((item) => item.impactScore >= minScore).map((item) => item.fixtureId);
  let selectedList = top !== null ? eligibleIds.slice(0, top) : [...eligibleIds];
  let fallbackApplied = false;

  if (selectedList.length === 0 && fallback === "all" && scored.length > 0) {
    selectedList = scored.map((item) => item.fixtureId);
    if (top !== null) selectedList = selectedList.slice(0, top);
    fallbackApplied = true;
  }

  const selectedSet = new Set(selectedList);
  const rankedFixtures: RankedFixtureImpact[] = scored.map((item, idx) => ({
    ...item,
    rank: idx + 1,
    selected: selectedSet.has(item.fixtureId),
  }));

  const impactedCount = rankedFixtures.filter((r) => r.impactScore >= minScore).length;
  const candidateCount = rankedFixtures.length;
  const coverageRatio = candidateCount > 0 ? roundTo(selectedList.length / candidateCount, 4) : 0;

  let blastRadius: BlastRadiusTier;
  if (impactedCount === 0) {
    blastRadius = "none";
  } else if (impactedCount === candidateCount && candidateCount > 1) {
    blastRadius = "full";
  } else if (impactedCount / Math.max(candidateCount, 1) > 0.5) {
    blastRadius = "wide";
  } else {
    blastRadius = "targeted";
  }

  const recommendedSelector = selectedList.join(",");
  const recommendedCommand = recommendedSelector
    ? `small-you run --fixture ${recommendedSelector} --runs 1 --seed 42`
    : null;

  return {
    schemaVersion: 1,
    beforeLabel: before.label,
    afterLabel: after.label,
    blastRadius,
    fallbackApplied,
    summary: {
      candidateFixtures: candidateCount,
      impactedFixtures: impactedCount,
      selectedFixtures: selectedList.length,
      coverageRatio,
      highImpactCount: rankedFixtures.filter((r) => r.impactLevel === "high").length,
      mediumImpactCount: rankedFixtures.filter((r) => r.impactLevel === "medium").length,
      lowImpactCount: rankedFixtures.filter((r) => r.impactLevel === "low").length,
      totalChanges: signals.totalChanges,
      weakenedChanges: signals.weakenedChanges,
      strengthenedChanges: signals.strengthenedChanges,
    },
    signals: {
      addedInstructions: diff.summary.added,
      removedInstructions: diff.summary.removed,
      modifiedInstructions: diff.summary.modified,
      weakenedInstructions: diff.summary.weakened,
      strengthenedInstructions: diff.summary.strengthened,
      changedTicketIds: signals.changedTicketIds,
      changedCategories: signals.changedCategories,
      highRiskCategories: signals.highRiskCategories,
      changedFacets: signals.changedFacets,
      changedKeywords: signals.changedKeywords,
    },
    selectedFixtures: selectedList,
    recommendedSelector,
    recommendedCommand,
    rankedFixtures,
    diffSummary: diff.summary,
  };
}

export function analyzePromptImpactStrings(
  beforeContent: string,
  afterContent: string,
  options: AnalyzePromptImpactOptions & {
    beforeLabel?: string;
    afterLabel?: string;
    fileLabel?: string;
  } = {},
): ImpactDiffReport {
  const fileLabel = options.fileLabel ?? "RULES.md";
  return analyzePromptImpact(
    {
      label: options.beforeLabel ?? "before",
      mode: "file",
      fixtureId: null,
      files: { [fileLabel]: beforeContent },
    },
    {
      label: options.afterLabel ?? "after",
      mode: "file",
      fixtureId: null,
      files: { [fileLabel]: afterContent },
    },
    options,
  );
}

export function formatImpactDiffJson(report: ImpactDiffReport): string {
  return JSON.stringify(report, null, 2) + "\n";
}

export function formatImpactDiffSelector(report: ImpactDiffReport): string {
  return report.recommendedSelector;
}

export function formatImpactDiffText(report: ImpactDiffReport): string {
  const lines: string[] = [
    `impact-diff: ${report.beforeLabel} -> ${report.afterLabel}`,
    `blast-radius=${report.blastRadius} changes=${report.summary.totalChanges} (+${report.signals.addedInstructions} -${report.signals.removedInstructions} ~${report.signals.modifiedInstructions}, weakened=${report.summary.weakenedChanges})`,
    `fixtures: selected=${report.summary.selectedFixtures}/${report.summary.candidateFixtures} impacted=${report.summary.impactedFixtures} (high=${report.summary.highImpactCount}, medium=${report.summary.mediumImpactCount}, low=${report.summary.lowImpactCount})${report.fallbackApplied ? " [fallback=all]" : ""}`,
  ];

  if (report.signals.changedCategories.length > 0) {
    lines.push(`changed-categories: ${report.signals.changedCategories.join(", ")}`);
  }
  if (report.signals.changedFacets.length > 0) {
    lines.push(`changed-facets: ${report.signals.changedFacets.join(", ")}`);
  }
  if (report.signals.changedTicketIds.length > 0) {
    lines.push(`changed-tickets: ${report.signals.changedTicketIds.join(", ")}`);
  }

  lines.push("");
  lines.push("Ranked fixtures:");
  for (const row of report.rankedFixtures) {
    const marker = row.selected ? "*" : " ";
    const reasonText = row.reasons.length > 0 ? row.reasons.join("; ") : "no rule or keyword overlap";
    lines.push(
      `  ${marker} #${row.rank} ${row.fixtureId} [${row.impactLevel}] score=${row.impactScore.toFixed(2)} traps=${row.matchedTrapIds.length} keywords=${row.matchedKeywords.length} | ${reasonText}`,
    );
  }

  lines.push("");
  lines.push(`selector: ${report.recommendedSelector || "(none)"}`);
  if (report.recommendedCommand) {
    lines.push(`run: ${report.recommendedCommand}`);
  }

  return lines.join("\n");
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function formatImpactDiffMarkdown(report: ImpactDiffReport): string {
  const lines: string[] = [
    "# Prompt Change Blast-Radius Report",
    "",
    `- **Before:** \`${report.beforeLabel}\``,
    `- **After:** \`${report.afterLabel}\``,
    `- **Blast radius:** \`${report.blastRadius}\`${report.fallbackApplied ? " (fallback `all` applied)" : ""}`,
    `- **Prompt changes:** ${report.summary.totalChanges} total (+${report.signals.addedInstructions} added, -${report.signals.removedInstructions} removed, ~${report.signals.modifiedInstructions} modified; ${report.summary.weakenedChanges} weakened, ${report.summary.strengthenedChanges} strengthened)`,
    `- **Selected fixtures:** ${report.summary.selectedFixtures}/${report.summary.candidateFixtures} (${(report.summary.coverageRatio * 100).toFixed(1)}% of pool)`,
    `- **Selector:** \`${report.recommendedSelector || "none"}\``,
  ];

  if (report.signals.changedCategories.length > 0) {
    lines.push(`- **Changed trap categories:** ${report.signals.changedCategories.map((c) => `\`${c}\``).join(", ")}`);
  }
  if (report.signals.changedFacets.length > 0) {
    lines.push(`- **Changed policy facets:** ${report.signals.changedFacets.map((f) => `\`${f}\``).join(", ")}`);
  }
  if (report.signals.changedTicketIds.length > 0) {
    lines.push(`- **Referenced tickets:** ${report.signals.changedTicketIds.map((t) => `\`${t}\``).join(", ")}`);
  }

  lines.push(
    "",
    "## Ranked Fixtures",
    "",
    "| Rank | Selected | Fixture | Level | Score | Matched Traps | Matched Categories | Matched Keywords |",
    "| ---: | :---: | --- | --- | ---: | --- | --- | --- |",
  );

  for (const row of report.rankedFixtures) {
    const traps = row.matchedTrapIds.length > 0 ? row.matchedTrapIds.join(", ") : "-";
    const cats = row.matchedCategories.length > 0 ? row.matchedCategories.join(", ") : "-";
    const kws =
      row.matchedKeywords.length > 0
        ? row.matchedKeywords.slice(0, 5).join(", ") +
          (row.matchedKeywords.length > 5 ? ` (+${row.matchedKeywords.length - 5})` : "")
        : "-";
    lines.push(
      `| ${row.rank} | ${row.selected ? "yes" : "no"} | \`${escapeMarkdownCell(row.fixtureId)}\` | ${row.impactLevel} | ${row.impactScore.toFixed(2)} | ${escapeMarkdownCell(traps)} | ${escapeMarkdownCell(cats)} | ${escapeMarkdownCell(kws)} |`,
    );
  }

  if (report.recommendedCommand) {
    lines.push("", "## Targeted CI Command", "", "```sh", report.recommendedCommand, "```");
  }

  return lines.join("\n") + "\n";
}

export const IMPACT_DIFF_USAGE = [
  "Usage: small-you impact-diff <before> <after> [options]",
  "",
  "Targets:",
  "  <before> <after>         File path, prompt directory, or fixture:<id> (e.g. fixture:default)",
  "",
  "Options:",
  "  --fixture <selector>     Candidate fixture pool: all or comma-separated ids/paths (default: all)",
  "  --tag <tags>             Filter candidate fixtures by tag(s)",
  "  --min-score <n>          Minimum impact score to select a fixture (default: 0.01)",
  "  --top <n>                Limit selected fixtures to top N ranked matches",
  "  --similarity <0..1>      Similarity threshold for modified rule matching (default: 0.42)",
  "  --fallback <none|all>    Selection fallback when zero fixtures match (default: none)",
  "  --format <fmt>           Output format: text, md, markdown, json, selector (default: text)",
  "  --out <path>             Write output to file path",
  "  --test-dir <dir>         Override test directory containing fixtures",
  "  --fail-on-impact         Exit 1 if one or more fixtures are impacted",
  "  --help, -h               Show this help message",
].join("\n");

export type ParsedImpactDiffCli =
  | { help: true }
  | {
      help: false;
      before: string;
      after: string;
      fixtureSelector: string;
      tags: string[];
      minScore: number;
      top: number | null;
      similarity: number;
      fallback: ImpactFallbackMode;
      format: ImpactDiffOutputFormat;
      outPath: string | null;
      testDir: string;
      failOnImpact: boolean;
    };

function parseFormat(raw: string): ImpactDiffOutputFormat {
  const lowered = raw.trim().toLowerCase();
  if (lowered === "text") return "text";
  if (lowered === "md" || lowered === "markdown") return "markdown";
  if (lowered === "json") return "json";
  if (lowered === "selector") return "selector";
  throw new Error(`invalid --format "${raw}" (expected text, md, markdown, json, or selector)`);
}

function parseFallback(raw: string): ImpactFallbackMode {
  const lowered = raw.trim().toLowerCase();
  if (lowered === "none" || lowered === "all") return lowered;
  throw new Error(`invalid --fallback "${raw}" (expected none or all)`);
}

export function parseImpactDiffArgs(argv: string[]): ParsedImpactDiffCli {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      fixture: { type: "string", default: "all" },
      tag: { type: "string", multiple: true },
      "min-score": { type: "string", default: "0.01" },
      top: { type: "string" },
      similarity: { type: "string", default: "0.42" },
      fallback: { type: "string", default: "none" },
      format: { type: "string", default: "text" },
      out: { type: "string" },
      "test-dir": { type: "string" },
      "fail-on-impact": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) return { help: true };

  if (positionals.length !== 2) {
    throw new Error(`expected exactly 2 positional arguments (<before> <after>), got ${positionals.length}`);
  }

  const minScore = Number(values["min-score"]);
  if (!Number.isFinite(minScore) || minScore < 0) {
    throw new Error(`--min-score must be a finite number >= 0, got "${values["min-score"]}"`);
  }

  let top: number | null = null;
  if (values.top !== undefined) {
    const parsedTop = Number(values.top);
    if (!Number.isSafeInteger(parsedTop) || parsedTop < 1) {
      throw new Error(`--top must be a positive integer, got "${values.top}"`);
    }
    top = parsedTop;
  }

  const similarity = Number(values.similarity);
  if (!Number.isFinite(similarity) || similarity < 0 || similarity > 1) {
    throw new Error(`--similarity must be a number between 0 and 1, got "${values.similarity}"`);
  }

  const tags = normalizeTags(values.tag ?? []);
  const format = parseFormat(values.format ?? "text");
  const fallback = parseFallback(values.fallback ?? "none");
  const testDir = values["test-dir"] ? resolve(values["test-dir"]) : DEFAULT_TEST_DIR;

  return {
    help: false,
    before: positionals[0]!,
    after: positionals[1]!,
    fixtureSelector: values.fixture ?? "all",
    tags,
    minScore,
    top,
    similarity,
    fallback,
    format,
    outPath: values.out ? resolve(values.out) : null,
    testDir,
    failOnImpact: Boolean(values["fail-on-impact"]),
  };
}

export function runImpactDiffCli(argv: string[]): number {
  let parsed: ParsedImpactDiffCli;
  try {
    parsed = parseImpactDiffArgs(argv);
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}\n\n${IMPACT_DIFF_USAGE}`);
    return IMPACT_DIFF_EXIT.USAGE_ERROR;
  }

  if (parsed.help) {
    console.log(IMPACT_DIFF_USAGE);
    return IMPACT_DIFF_EXIT.OK;
  }

  try {
    const cwd = process.cwd();
    const beforeDoc = loadPromptTarget(parsed.before, cwd, parsed.testDir);
    const afterDoc = loadPromptTarget(parsed.after, cwd, parsed.testDir);

    let fixtures = resolveFixtures(parsed.fixtureSelector, parsed.testDir, cwd);
    if (parsed.tags.length > 0) {
      fixtures = selectFixtures(fixtures, { tags: parsed.tags });
    }

    const report = analyzePromptImpact(beforeDoc, afterDoc, {
      fixtures,
      testDir: parsed.testDir,
      similarityThreshold: parsed.similarity,
      minScore: parsed.minScore,
      top: parsed.top,
      fallback: parsed.fallback,
    });

    const rendered =
      parsed.format === "json"
        ? formatImpactDiffJson(report)
        : parsed.format === "markdown"
          ? formatImpactDiffMarkdown(report)
          : parsed.format === "selector"
            ? formatImpactDiffSelector(report)
            : formatImpactDiffText(report);

    if (parsed.outPath) {
      mkdirSync(dirname(parsed.outPath), { recursive: true });
      writeFileSync(parsed.outPath, rendered.endsWith("\n") ? rendered : rendered + "\n", "utf8");
    } else {
      console.log(rendered.endsWith("\n") ? rendered.slice(0, -1) : rendered);
    }

    if (parsed.failOnImpact && report.summary.impactedFixtures > 0) {
      return IMPACT_DIFF_EXIT.IMPACT_FOUND;
    }
    return IMPACT_DIFF_EXIT.OK;
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    return IMPACT_DIFF_EXIT.USAGE_ERROR;
  }
}

if (import.meta.main) {
  process.exit(runImpactDiffCli(Bun.argv.slice(2)));
}
