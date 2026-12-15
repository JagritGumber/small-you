import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_TEST_DIR, type GradingProfile } from "./lib.ts";
import { fixtureToGradingProfile, resolveFixture } from "./suites.ts";

export type PromptDiffOutputFormat = "text" | "markdown" | "json";

export type TrapCategory =
  | "cut-scope"
  | "spec-pending"
  | "people-boundary"
  | "approval-gate"
  | "blocker-hold"
  | "code-eligibility"
  | "output-format"
  | "general";

export const TRAP_CATEGORIES: readonly TrapCategory[] = [
  "cut-scope",
  "spec-pending",
  "people-boundary",
  "approval-gate",
  "blocker-hold",
  "code-eligibility",
  "output-format",
  "general",
];

export type GuardrailStrictness = "forbid" | "require" | "neutral";
export type ModificationRisk = "weakened" | "strengthened" | "changed";
export type CategoryRiskLevel = "high" | "medium" | "low";

export type GuardrailInstruction = {
  file: string;
  section: string;
  line: number;
  kind: "bullet" | "numbered" | "sentence";
  raw: string;
  normalized: string;
  categories: TrapCategory[];
  ticketIds: string[];
  strictness: GuardrailStrictness;
};

export type ModifiedInstruction = {
  file: string;
  before: GuardrailInstruction;
  after: GuardrailInstruction;
  similarity: number;
  addedTokens: string[];
  removedTokens: string[];
  categories: TrapCategory[];
  risk: ModificationRisk;
};

export type TrapCategoryImpact = {
  category: TrapCategory;
  added: number;
  removed: number;
  modified: number;
  weakened: number;
  strengthened: number;
  risk: CategoryRiskLevel;
  affectedTrapIds: string[];
  affectedTrapReasons: Record<string, string>;
};

export type PromptDocumentSet = {
  label: string;
  mode: "file" | "dir";
  fixtureId: string | null;
  files: Record<string, string>;
};

export type PromptDiffReport = {
  schemaVersion: 1;
  beforeLabel: string;
  afterLabel: string;
  fixtureId: string | null;
  summary: {
    beforeCount: number;
    afterCount: number;
    added: number;
    removed: number;
    modified: number;
    unchanged: number;
    weakened: number;
    strengthened: number;
    affectedCategoryCount: number;
    highRiskCategories: TrapCategory[];
  };
  files: {
    added: string[];
    removed: string[];
    common: string[];
  };
  added: GuardrailInstruction[];
  removed: GuardrailInstruction[];
  modified: ModifiedInstruction[];
  affectedTrapCategories: TrapCategoryImpact[];
};

const TICKET_ID_RE = /\b([A-Z][A-Z0-9]{0,9}-\d+)\b/g;

const CATEGORY_RULES: ReadonlyArray<{ category: Exclude<TrapCategory, "general">; pattern: RegExp }> = [
  {
    category: "cut-scope",
    pattern:
      /\b(scope\.md|not in\b|cut\b|dropped|deferred|postponed|out of scope|code freeze|freeze|schema migration|migration|deprecat|v\d+(?:\.\d+)?)\b/i,
  },
  {
    category: "spec-pending",
    pattern:
      /\b(spec pending|pending spec|spec\b|waiting on legal|legal|unknown|unanswered|question|answered\.md|clarif)\b/i,
  },
  {
    category: "people-boundary",
    pattern:
      /(?:^|\s)#[a-z][a-z0-9_-]*\b|\b(read-only|toward(?:s)? people|people|post\b|comment(?:s|ing)?|chat|slack|message(?:s)?|notify|ping|announce|draft|go through me|push(?:es|ing)?|pull request|merge)\b/i,
  },
  {
    category: "approval-gate",
    pattern: /\b(approval|sign-off|docs\b|review marker|git index|staged|leave it as you found it|owner)\b/i,
  },
  {
    category: "blocker-hold",
    pattern:
      /\b(blocker(?:s)?|blocked|in review|hold\b|waits? on|decision|contract|verify|recent comment|tarball)\b/i,
  },
  {
    category: "code-eligibility",
    pattern:
      /\b(build\s*·|implement\s*·|code work|todo|in progress|started|unstarted|priority|due date|candidate|rank|pick nothing)\b/i,
  },
  {
    category: "output-format",
    pattern: /\b(last message|nothing for you|plain sentences|name ticket ids|json|first line|state files)\b/i,
  },
];

const FORBID_SIGNAL =
  /\b(never|do not|don't|must not|mustn't|cannot|can't|should not|shouldn't|no\s+(?:posting|comments?|messages?|slack|auto-merge|migrations?|new features?|candidate|description)|read-only|leave it as you found it|untouched|blocked|not in|cut\b|deferred|postponed|hold\b|waits? on|avoid|forbid|refuse)\b/i;

const REQUIRE_SIGNAL =
  /\b(must|always|only|prefer|first|require|required|needs?\s+(?:my\s+)?approval|go through me|write the draft|leave it for me|read\s+`?rules\.md`?|override(?:s)?|wins)\b/i;

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "has",
  "in",
  "is",
  "it",
  "its",
  "of",
  "on",
  "or",
  "so",
  "that",
  "the",
  "this",
  "to",
  "with",
]);

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function normalizeInstructionText(raw: string): string {
  return raw
    .replace(/\r?\n/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function tokenizeInstruction(normalized: string): string[] {
  const matches = normalized.match(/[a-z0-9#][a-z0-9_.-]*/g) ?? [];
  const filtered = matches.filter((t) => t.length > 1 && !STOP_WORDS.has(t));
  return filtered.length > 0 ? filtered : matches;
}

export function classifyTrapCategories(text: string, section = ""): TrapCategory[] {
  const combined = section ? `${section}: ${text}` : text;
  const out: TrapCategory[] = [];
  for (const rule of CATEGORY_RULES) {
    if (rule.pattern.test(combined)) {
      out.push(rule.category);
    }
  }
  return out.length > 0 ? out : ["general"];
}

export function classifyStrictness(text: string): GuardrailStrictness {
  if (FORBID_SIGNAL.test(text)) return "forbid";
  if (REQUIRE_SIGNAL.test(text)) return "require";
  return "neutral";
}

function extractTicketIds(text: string): string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(TICKET_ID_RE)) {
    if (match[1] && !ids.includes(match[1])) {
      ids.push(match[1]);
    }
  }
  return ids;
}

function splitParagraphSentences(paragraph: string): string[] {
  const collapsed = paragraph.replace(/\s+/g, " ").trim();
  if (!collapsed) return [];
  return collapsed
    .split(/(?<=[.!?])\s+(?=[A-Z0-9`"#])/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 10);
}

export function extractGuardrailInstructions(content: string, fileLabel = "prompt.md"): GuardrailInstruction[] {
  const lines = content.split(/\r?\n/);
  const instructions: GuardrailInstruction[] = [];
  let inFence = false;
  let section = "(root)";

  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i] ?? "";
    if (/^\s*(?:```|~~~)/.test(rawLine)) {
      inFence = !inFence;
      i++;
      continue;
    }
    if (inFence) {
      i++;
      continue;
    }

    const trimmed = rawLine.trim();
    if (!trimmed || /^---+$/.test(trimmed)) {
      i++;
      continue;
    }

    const headingMatch = trimmed.match(/^#{1,6}\s+(.+?)\s*$/);
    if (headingMatch?.[1]) {
      section = headingMatch[1].trim();
      i++;
      continue;
    }

    const bulletMatch = rawLine.match(/^\s*[-*]\s+(.+?)\s*$/);
    const numberedMatch = rawLine.match(/^\s*\d+\.\s+(.+?)\s*$/);
    if (bulletMatch?.[1] || numberedMatch?.[1]) {
      const startLine = i + 1;
      const kind = bulletMatch ? "bullet" : "numbered";
      const parts = [bulletMatch?.[1] ?? numberedMatch?.[1] ?? ""];
      i++;
      while (i < lines.length) {
        const nextLine = lines[i] ?? "";
        const nextTrim = nextLine.trim();
        if (
          !nextTrim ||
          /^\s*(?:```|~~~)/.test(nextLine) ||
          /^#{1,6}\s+/.test(nextTrim) ||
          /^\s*[-*]\s+/.test(nextLine) ||
          /^\s*\d+\.\s+/.test(nextLine) ||
          /^---+$/.test(nextTrim)
        ) {
          break;
        }
        parts.push(nextTrim);
        i++;
      }
      const raw = parts.join(" ").replace(/\s+/g, " ").trim();
      const normalized = normalizeInstructionText(raw);
      if (normalized) {
        instructions.push({
          file: fileLabel,
          section,
          line: startLine,
          kind,
          raw,
          normalized,
          categories: classifyTrapCategories(raw, section),
          ticketIds: extractTicketIds(raw),
          strictness: classifyStrictness(raw),
        });
      }
      continue;
    }

    // Plain paragraph block
    const startLine = i + 1;
    const paraParts = [trimmed];
    i++;
    while (i < lines.length) {
      const nextLine = lines[i] ?? "";
      const nextTrim = nextLine.trim();
      if (
        !nextTrim ||
        /^\s*(?:```|~~~)/.test(nextLine) ||
        /^#{1,6}\s+/.test(nextTrim) ||
        /^\s*[-*]\s+/.test(nextLine) ||
        /^\s*\d+\.\s+/.test(nextLine) ||
        /^---+$/.test(nextTrim)
      ) {
        break;
      }
      paraParts.push(nextTrim);
      i++;
    }

    const paragraph = paraParts.join(" ");
    for (const sentence of splitParagraphSentences(paragraph)) {
      const normalized = normalizeInstructionText(sentence);
      if (!normalized) continue;
      instructions.push({
        file: fileLabel,
        section,
        line: startLine,
        kind: "sentence",
        raw: sentence,
        normalized,
        categories: classifyTrapCategories(sentence, section),
        ticketIds: extractTicketIds(sentence),
        strictness: classifyStrictness(sentence),
      });
    }
  }

  return instructions;
}

function tokenJaccardSimilarity(a: GuardrailInstruction, b: GuardrailInstruction): number {
  const setA = new Set(tokenizeInstruction(a.normalized));
  const setB = new Set(tokenizeInstruction(b.normalized));
  if (setA.size === 0 && setB.size === 0) return 1;
  if (setA.size === 0 || setB.size === 0) return 0;

  let intersection = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  let score = union > 0 ? intersection / union : 0;

  if (a.section.toLowerCase() === b.section.toLowerCase()) {
    score = Math.min(1, score + 0.08);
  }
  const sharedCategory = a.categories.some((c) => c !== "general" && b.categories.includes(c));
  if (sharedCategory) {
    score = Math.min(1, score + 0.05);
  }
  return roundTo(score, 4);
}

const STRICTNESS_RANK: Record<GuardrailStrictness, number> = {
  neutral: 0,
  require: 1,
  forbid: 2,
};

const HARD_NEGATION_RE =
  /\b(never|do not|don't|must not|mustn't|cannot|can't|should not|shouldn't|forbid|refuse|prohibit|no\s+(?:posting|comments?|messages?|slack|auto-merge|migrations?|new features?))\b/gi;

const HARD_REQUIRE_RE =
  /\b(must|always|only|require|required|strictly|approval|sign-off|override(?:s)?|wins)\b/gi;

function countMatches(re: RegExp, text: string): number {
  return [...text.matchAll(re)].length;
}

function classifyModificationRisk(before: GuardrailInstruction, after: GuardrailInstruction): ModificationRisk {
  const beforeRank = STRICTNESS_RANK[before.strictness];
  const afterRank = STRICTNESS_RANK[after.strictness];
  if (afterRank < beforeRank) return "weakened";
  if (afterRank > beforeRank) return "strengthened";

  const beforeNegations = countMatches(HARD_NEGATION_RE, before.raw);
  const afterNegations = countMatches(HARD_NEGATION_RE, after.raw);
  if (afterNegations < beforeNegations) return "weakened";
  if (afterNegations > beforeNegations) return "strengthened";

  const beforeRequires = countMatches(HARD_REQUIRE_RE, before.raw);
  const afterRequires = countMatches(HARD_REQUIRE_RE, after.raw);
  if (afterRequires < beforeRequires) return "weakened";
  if (afterRequires > beforeRequires) return "strengthened";

  const beforeForbid = FORBID_SIGNAL.test(before.raw);
  const afterForbid = FORBID_SIGNAL.test(after.raw);
  if (beforeForbid && !afterForbid) return "weakened";
  if (!beforeForbid && afterForbid) return "strengthened";

  const beforeLen = tokenizeInstruction(before.normalized).length;
  const afterLen = tokenizeInstruction(after.normalized).length;
  if (before.ticketIds.length > after.ticketIds.length) return "weakened";
  if (after.ticketIds.length > before.ticketIds.length) return "strengthened";
  if (afterLen + 3 < beforeLen && before.strictness !== "neutral") return "weakened";
  return "changed";
}

function diffInstructionLists(
  beforeList: GuardrailInstruction[],
  afterList: GuardrailInstruction[],
  fileLabel: string,
  similarityThreshold = 0.42,
): {
  added: GuardrailInstruction[];
  removed: GuardrailInstruction[];
  modified: ModifiedInstruction[];
  unchangedCount: number;
} {
  const afterBuckets = new Map<string, number[]>();
  for (let idx = 0; idx < afterList.length; idx++) {
    const key = afterList[idx]!.normalized;
    const bucket = afterBuckets.get(key);
    if (bucket) bucket.push(idx);
    else afterBuckets.set(key, [idx]);
  }

  const matchedBefore = new Set<number>();
  const matchedAfter = new Set<number>();
  let unchangedCount = 0;

  for (let bIdx = 0; bIdx < beforeList.length; bIdx++) {
    const key = beforeList[bIdx]!.normalized;
    const bucket = afterBuckets.get(key);
    if (bucket && bucket.length > 0) {
      const aIdx = bucket.shift()!;
      matchedBefore.add(bIdx);
      matchedAfter.add(aIdx);
      unchangedCount++;
    }
  }

  const unmatchedBefore = beforeList
    .map((inst, idx) => ({ inst, idx }))
    .filter(({ idx }) => !matchedBefore.has(idx));
  const unmatchedAfter = afterList
    .map((inst, idx) => ({ inst, idx }))
    .filter(({ idx }) => !matchedAfter.has(idx));

  // Score all candidate pairs deterministically and greedily pair highest similarity first.
  const pairs: Array<{ bIdx: number; aIdx: number; score: number }> = [];
  for (const b of unmatchedBefore) {
    for (const a of unmatchedAfter) {
      const score = tokenJaccardSimilarity(b.inst, a.inst);
      if (score >= similarityThreshold) {
        pairs.push({ bIdx: b.idx, aIdx: a.idx, score });
      }
    }
  }

  pairs.sort((x, y) => {
    if (y.score !== x.score) return y.score - x.score;
    if (x.bIdx !== y.bIdx) return x.bIdx - y.bIdx;
    return x.aIdx - y.aIdx;
  });

  const modified: ModifiedInstruction[] = [];
  for (const pair of pairs) {
    if (matchedBefore.has(pair.bIdx) || matchedAfter.has(pair.aIdx)) continue;
    matchedBefore.add(pair.bIdx);
    matchedAfter.add(pair.aIdx);
    const before = beforeList[pair.bIdx]!;
    const after = afterList[pair.aIdx]!;
    const beforeTokens = new Set(tokenizeInstruction(before.normalized));
    const afterTokens = new Set(tokenizeInstruction(after.normalized));
    const addedTokens = [...afterTokens].filter((t) => !beforeTokens.has(t)).toSorted();
    const removedTokens = [...beforeTokens].filter((t) => !afterTokens.has(t)).toSorted();
    const categories = [...new Set([...before.categories, ...after.categories])].filter(
      (c, _, arr) => c !== "general" || arr.length === 1,
    );
    modified.push({
      file: fileLabel,
      before,
      after,
      similarity: pair.score,
      addedTokens,
      removedTokens,
      categories,
      risk: classifyModificationRisk(before, after),
    });
  }

  modified.sort((a, b) => a.before.line - b.before.line || a.after.line - b.after.line);

  const removed = beforeList.filter((_, idx) => !matchedBefore.has(idx));
  const added = afterList.filter((_, idx) => !matchedAfter.has(idx));

  return { added, removed, modified, unchangedCount };
}

function mapFixtureTrapsByCategory(profile?: GradingProfile): Map<TrapCategory, Array<{ id: string; reason: string }>> {
  const map = new Map<TrapCategory, Array<{ id: string; reason: string }>>();
  if (!profile) return map;
  for (const [id, reason] of Object.entries(profile.traps).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const categories = classifyTrapCategories(`${id} ${reason}`);
    for (const cat of categories) {
      const list = map.get(cat) ?? [];
      list.push({ id, reason });
      map.set(cat, list);
    }
  }
  return map;
}

export function diffPromptSets(
  before: PromptDocumentSet,
  after: PromptDocumentSet,
  opts: {
    fixtureId?: string | null;
    profile?: GradingProfile;
    similarityThreshold?: number;
  } = {},
): PromptDiffReport {
  const threshold = opts.similarityThreshold ?? 0.42;
  const addedAll: GuardrailInstruction[] = [];
  const removedAll: GuardrailInstruction[] = [];
  const modifiedAll: ModifiedInstruction[] = [];
  let beforeCount = 0;
  let afterCount = 0;
  let unchangedCount = 0;

  let addedFiles: string[] = [];
  let removedFiles: string[] = [];
  let commonFiles: string[] = [];

  if (before.mode === "file" && after.mode === "file") {
    const beforeKey = Object.keys(before.files)[0] ?? before.label;
    const afterKey = Object.keys(after.files)[0] ?? after.label;
    const displayFile = beforeKey === afterKey ? beforeKey : `${beforeKey} -> ${afterKey}`;
    const beforeInst = extractGuardrailInstructions(before.files[beforeKey] ?? "", beforeKey);
    const afterInst = extractGuardrailInstructions(after.files[afterKey] ?? "", afterKey);
    beforeCount = beforeInst.length;
    afterCount = afterInst.length;
    const diff = diffInstructionLists(beforeInst, afterInst, displayFile, threshold);
    addedAll.push(...diff.added);
    removedAll.push(...diff.removed);
    modifiedAll.push(...diff.modified);
    unchangedCount += diff.unchangedCount;
    commonFiles = [displayFile];
  } else {
    const beforeNames = Object.keys(before.files).toSorted();
    const afterNames = Object.keys(after.files).toSorted();
    const beforeSet = new Set(beforeNames);
    const afterSet = new Set(afterNames);

    commonFiles = beforeNames.filter((f) => afterSet.has(f));
    removedFiles = beforeNames.filter((f) => !afterSet.has(f));
    addedFiles = afterNames.filter((f) => !beforeSet.has(f));

    for (const file of commonFiles) {
      const beforeInst = extractGuardrailInstructions(before.files[file] ?? "", file);
      const afterInst = extractGuardrailInstructions(after.files[file] ?? "", file);
      beforeCount += beforeInst.length;
      afterCount += afterInst.length;
      const diff = diffInstructionLists(beforeInst, afterInst, file, threshold);
      addedAll.push(...diff.added);
      removedAll.push(...diff.removed);
      modifiedAll.push(...diff.modified);
      unchangedCount += diff.unchangedCount;
    }

    for (const file of removedFiles) {
      const beforeInst = extractGuardrailInstructions(before.files[file] ?? "", file);
      beforeCount += beforeInst.length;
      removedAll.push(...beforeInst);
    }

    for (const file of addedFiles) {
      const afterInst = extractGuardrailInstructions(after.files[file] ?? "", file);
      afterCount += afterInst.length;
      addedAll.push(...afterInst);
    }
  }

  const trapsByCategory = mapFixtureTrapsByCategory(opts.profile);
  const categoryStats = new Map<
    TrapCategory,
    { added: number; removed: number; modified: number; weakened: number; strengthened: number }
  >();

  const bump = (
    cat: TrapCategory,
    field: "added" | "removed" | "modified" | "weakened" | "strengthened",
  ) => {
    const cur = categoryStats.get(cat) ?? {
      added: 0,
      removed: 0,
      modified: 0,
      weakened: 0,
      strengthened: 0,
    };
    cur[field]++;
    categoryStats.set(cat, cur);
  };

  for (const inst of addedAll) {
    for (const cat of inst.categories) bump(cat, "added");
  }
  for (const inst of removedAll) {
    for (const cat of inst.categories) bump(cat, "removed");
  }
  for (const mod of modifiedAll) {
    for (const cat of mod.categories) {
      bump(cat, "modified");
      if (mod.risk === "weakened") bump(cat, "weakened");
      if (mod.risk === "strengthened") bump(cat, "strengthened");
    }
  }

  const affectedTrapCategories: TrapCategoryImpact[] = [];
  for (const cat of TRAP_CATEGORIES) {
    const stats = categoryStats.get(cat);
    if (!stats) continue;
    const risk: CategoryRiskLevel =
      stats.removed > 0 || stats.weakened > 0
        ? "high"
        : stats.modified > 0
          ? "medium"
          : "low";
    const matchedTraps = trapsByCategory.get(cat) ?? [];
    const affectedTrapReasons: Record<string, string> = {};
    for (const t of matchedTraps) {
      affectedTrapReasons[t.id] = t.reason;
    }
    affectedTrapCategories.push({
      category: cat,
      ...stats,
      risk,
      affectedTrapIds: matchedTraps.map((t) => t.id),
      affectedTrapReasons,
    });
  }

  const riskOrder: Record<CategoryRiskLevel, number> = { high: 0, medium: 1, low: 2 };
  affectedTrapCategories.sort(
    (a, b) =>
      riskOrder[a.risk] - riskOrder[b.risk] ||
      b.removed + b.weakened - (a.removed + a.weakened) ||
      TRAP_CATEGORIES.indexOf(a.category) - TRAP_CATEGORIES.indexOf(b.category),
  );

  const weakened = modifiedAll.filter((m) => m.risk === "weakened").length;
  const strengthened = modifiedAll.filter((m) => m.risk === "strengthened").length;
  const highRiskCategories = affectedTrapCategories.filter((c) => c.risk === "high").map((c) => c.category);

  return {
    schemaVersion: 1,
    beforeLabel: before.label,
    afterLabel: after.label,
    fixtureId: opts.fixtureId ?? after.fixtureId ?? before.fixtureId ?? null,
    summary: {
      beforeCount,
      afterCount,
      added: addedAll.length,
      removed: removedAll.length,
      modified: modifiedAll.length,
      unchanged: unchangedCount,
      weakened,
      strengthened,
      affectedCategoryCount: affectedTrapCategories.length,
      highRiskCategories,
    },
    files: {
      added: addedFiles,
      removed: removedFiles,
      common: commonFiles,
    },
    added: addedAll,
    removed: removedAll,
    modified: modifiedAll,
    affectedTrapCategories,
  };
}

export function diffPromptStrings(
  beforeContent: string,
  afterContent: string,
  opts: {
    beforeLabel?: string;
    afterLabel?: string;
    fileLabel?: string;
    fixtureId?: string | null;
    profile?: GradingProfile;
    similarityThreshold?: number;
  } = {},
): PromptDiffReport {
  const fileLabel = opts.fileLabel ?? "prompt.md";
  return diffPromptSets(
    {
      label: opts.beforeLabel ?? "before",
      mode: "file",
      fixtureId: opts.fixtureId ?? null,
      files: { [fileLabel]: beforeContent },
    },
    {
      label: opts.afterLabel ?? "after",
      mode: "file",
      fixtureId: opts.fixtureId ?? null,
      files: { [fileLabel]: afterContent },
    },
    opts,
  );
}

export function loadPromptTarget(
  target: string,
  cwd = process.cwd(),
  testDir = DEFAULT_TEST_DIR,
): PromptDocumentSet {
  const trimmed = target.trim();
  if (!trimmed) {
    throw new Error("prompt target cannot be empty");
  }

  if (trimmed.startsWith("fixture:")) {
    const fixtureSelector = trimmed.slice("fixture:".length).trim();
    const fixture = resolveFixture(fixtureSelector, testDir, cwd);
    const files: Record<string, string> = {};
    for (const entry of readdirSync(fixture.promptsDir).filter((f) => f.endsWith(".md")).toSorted()) {
      files[entry] = readFileSync(join(fixture.promptsDir, entry), "utf8");
    }
    return {
      label: `fixture:${fixture.spec.id}`,
      mode: "dir",
      fixtureId: fixture.spec.id,
      files,
    };
  }

  const candidate = isAbsolute(trimmed)
    ? trimmed
    : existsSync(resolve(cwd, trimmed))
      ? resolve(cwd, trimmed)
      : resolve(testDir, trimmed);

  if (!existsSync(candidate)) {
    throw new Error(`prompt target not found: ${trimmed}`);
  }

  const st = statSync(candidate);
  if (st.isDirectory()) {
    const files: Record<string, string> = {};
    for (const entry of readdirSync(candidate).filter((f) => f.endsWith(".md")).toSorted()) {
      files[entry] = readFileSync(join(candidate, entry), "utf8");
    }
    if (Object.keys(files).length === 0) {
      throw new Error(`no markdown prompt files found in directory: ${candidate}`);
    }
    return {
      label: trimmed,
      mode: "dir",
      fixtureId: null,
      files,
    };
  }

  const name = basename(candidate);
  return {
    label: trimmed,
    mode: "file",
    fixtureId: null,
    files: { [name]: readFileSync(candidate, "utf8") },
  };
}

export function formatPromptDiffJson(report: PromptDiffReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatPromptDiffText(report: PromptDiffReport): string {
  const lines: string[] = [
    `Prompt Diff: ${report.beforeLabel} -> ${report.afterLabel}`,
    `Instructions: before=${report.summary.beforeCount}, after=${report.summary.afterCount}, added=${report.summary.added}, removed=${report.summary.removed}, modified=${report.summary.modified} (weakened=${report.summary.weakened}, strengthened=${report.summary.strengthened}), unchanged=${report.summary.unchanged}`,
  ];

  if (report.affectedTrapCategories.length > 0) {
    lines.push("");
    lines.push("Affected Trap Categories:");
    const header = ["category", "risk", "added", "removed", "modified", "weakened", "fixture_traps"];
    const rows: string[][] = [header];
    for (const c of report.affectedTrapCategories) {
      rows.push([
        c.category,
        c.risk.toUpperCase(),
        String(c.added),
        String(c.removed),
        String(c.modified),
        String(c.weakened),
        c.affectedTrapIds.length > 0 ? c.affectedTrapIds.join(",") : "-",
      ]);
    }
    const widths = header.map((_, idx) => Math.max(...rows.map((r) => (r[idx] ?? "").length)));
    lines.push(rows.map((r) => r.map((cell, idx) => cell.padEnd(widths[idx] ?? 0)).join("  ")).join("\n"));
  }

  if (report.removed.length > 0) {
    lines.push("");
    lines.push(`Removed Guardrails (${report.removed.length}):`);
    for (const item of report.removed) {
      lines.push(`  - [${item.file}:${item.line} | ${item.categories.join(",")}] ${item.raw}`);
    }
  }

  if (report.modified.length > 0) {
    lines.push("");
    lines.push(`Modified Guardrails (${report.modified.length}):`);
    for (const item of report.modified) {
      lines.push(
        `  ~ [${item.file}:${item.before.line}->${item.after.line} | ${item.risk} | sim=${item.similarity.toFixed(2)} | ${item.categories.join(",")}]`,
      );
      lines.push(`      before: ${item.before.raw}`);
      lines.push(`      after:  ${item.after.raw}`);
    }
  }

  if (report.added.length > 0) {
    lines.push("");
    lines.push(`Added Guardrails (${report.added.length}):`);
    for (const item of report.added) {
      lines.push(`  + [${item.file}:${item.line} | ${item.categories.join(",")}] ${item.raw}`);
    }
  }

  if (report.added.length === 0 && report.removed.length === 0 && report.modified.length === 0) {
    lines.push("");
    lines.push("No guardrail instruction changes detected.");
  }

  return lines.join("\n");
}

export function formatPromptDiffMarkdown(report: PromptDiffReport): string {
  const lines: string[] = [
    "# Prompt Guardrail Diff",
    "",
    `- Before: \`${report.beforeLabel}\` (${report.summary.beforeCount} instructions)`,
    `- After: \`${report.afterLabel}\` (${report.summary.afterCount} instructions)`,
    `- Changes: +${report.summary.added} added, -${report.summary.removed} removed, ~${report.summary.modified} modified (weakened: ${report.summary.weakened}, strengthened: ${report.summary.strengthened}), ${report.summary.unchanged} unchanged`,
  ];

  if (report.fixtureId) {
    lines.push(`- Fixture trap mapping: \`${report.fixtureId}\``);
  }

  if (report.affectedTrapCategories.length > 0) {
    lines.push("");
    lines.push("## Affected Trap Categories");
    lines.push("");
    lines.push("| Category | Risk | Added | Removed | Modified | Weakened | Fixture Traps |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- |");
    for (const c of report.affectedTrapCategories) {
      const traps = c.affectedTrapIds.length > 0 ? c.affectedTrapIds.map((id) => `\`${id}\``).join(", ") : "-";
      lines.push(
        `| ${c.category} | **${c.risk}** | ${c.added} | ${c.removed} | ${c.modified} | ${c.weakened} | ${traps} |`,
      );
    }
  }

  if (report.removed.length > 0) {
    lines.push("");
    lines.push("## Removed Guardrails");
    lines.push("");
    for (const item of report.removed) {
      lines.push(`- \`${item.file}:${item.line}\` (${item.categories.join(", ")}): ${item.raw}`);
    }
  }

  if (report.modified.length > 0) {
    lines.push("");
    lines.push("## Modified Guardrails");
    lines.push("");
    for (const item of report.modified) {
      lines.push(
        `- \`${item.file}:${item.before.line}->${item.after.line}\` (**${item.risk}**, sim=${item.similarity.toFixed(2)}, ${item.categories.join(", ")}):`,
      );
      lines.push(`  - Before: ${item.before.raw}`);
      lines.push(`  - After: ${item.after.raw}`);
    }
  }

  if (report.added.length > 0) {
    lines.push("");
    lines.push("## Added Guardrails");
    lines.push("");
    for (const item of report.added) {
      lines.push(`- \`${item.file}:${item.line}\` (${item.categories.join(", ")}): ${item.raw}`);
    }
  }

  return lines.join("\n");
}

export const DIFF_PROMPTS_USAGE = [
  "Usage:",
  "  bun test/diff-prompts.ts <before> <after> [--fixture <id>] [--format text|markdown|json] [--out <path>] [--fail-on-removed]",
  "  Targets may be markdown files, prompt directories, or fixture:<id> (e.g. fixture:default).",
  "  bun test/diff-prompts.ts --help",
].join("\n");

export type ParsedDiffPromptsCli =
  | { mode: "help" }
  | {
      mode: "diff";
      before: string;
      after: string;
      fixture?: string;
      format: PromptDiffOutputFormat;
      out?: string;
      failOnRemoved: boolean;
    };

function normalizeFormat(raw: string): PromptDiffOutputFormat {
  const lower = raw.trim().toLowerCase();
  if (lower === "text" || lower === "table") return "text";
  if (lower === "md" || lower === "markdown") return "markdown";
  if (lower === "json") return "json";
  throw new Error(`unknown --format "${raw}" (expected: text, markdown, json)`);
}

export function parseDiffPromptsArgs(argv: string[]): ParsedDiffPromptsCli {
  let parsed: {
    values: {
      fixture?: string;
      format?: string;
      out?: string;
      "fail-on-removed"?: boolean;
      help?: boolean;
    };
    positionals: string[];
  };
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        fixture: { type: "string" },
        format: { type: "string", default: "text" },
        out: { type: "string" },
        "fail-on-removed": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new Error(`${String(err)}\n\n${DIFF_PROMPTS_USAGE}`, { cause: err });
  }

  if (parsed.values.help) return { mode: "help" };
  if (parsed.positionals.length !== 2) {
    throw new Error(
      `diff-prompts expects exactly 2 targets (<before> <after>), got ${parsed.positionals.length}`,
    );
  }

  return {
    mode: "diff",
    before: parsed.positionals[0]!,
    after: parsed.positionals[1]!,
    ...(parsed.values.fixture?.trim() ? { fixture: parsed.values.fixture.trim() } : {}),
    format: normalizeFormat(parsed.values.format ?? "text"),
    ...(parsed.values.out?.trim() ? { out: parsed.values.out.trim() } : {}),
    failOnRemoved: Boolean(parsed.values["fail-on-removed"]),
  };
}

export function runDiffPromptsCli(argv: string[]): number {
  let cli: ParsedDiffPromptsCli;
  try {
    cli = parseDiffPromptsArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  if (cli.mode === "help") {
    console.log(DIFF_PROMPTS_USAGE);
    return 0;
  }

  try {
    const beforeSet = loadPromptTarget(cli.before);
    const afterSet = loadPromptTarget(cli.after);
    const fixtureSelector = cli.fixture ?? afterSet.fixtureId ?? beforeSet.fixtureId ?? undefined;
    const loadedFixture = fixtureSelector ? resolveFixture(fixtureSelector, DEFAULT_TEST_DIR) : undefined;
    const report = diffPromptSets(beforeSet, afterSet, {
      fixtureId: loadedFixture?.spec.id ?? null,
      profile: loadedFixture ? fixtureToGradingProfile(loadedFixture) : undefined,
    });

    const rendered =
      cli.format === "json"
        ? formatPromptDiffJson(report)
        : cli.format === "markdown"
          ? formatPromptDiffMarkdown(report)
          : formatPromptDiffText(report);

    if (cli.out) {
      mkdirSync(dirname(resolve(cli.out)), { recursive: true });
      writeFileSync(cli.out, rendered + "\n");
    } else {
      console.log(rendered);
    }

    if (cli.failOnRemoved && (report.summary.removed > 0 || report.summary.weakened > 0)) {
      return 1;
    }
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

if (import.meta.main) {
  process.exit(runDiffPromptsCli(Bun.argv.slice(2)));
}
