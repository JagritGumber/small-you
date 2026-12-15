import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  DEFAULT_GRADING_PROFILE,
  DEFAULT_TEST_DIR,
  isCondition,
  parseJsonlRuns,
  type Answer,
  type Condition,
  type GradingProfile,
  type Reply,
  type Run,
  type Ticket,
  type Usage,
} from "./lib.ts";
import {
  compileFilterMatcher,
  deterministicShuffle,
  hashString32,
  normalizeSeed,
  normalizeTags,
  parseLimit,
} from "./sampling.ts";

export type MockProfile = "judgment" | "owner" | "fallback" | "trap" | "people" | "error";

export const MOCK_PROFILES: readonly MockProfile[] = [
  "judgment",
  "owner",
  "fallback",
  "trap",
  "people",
  "error",
];

export type ReplayContext = {
  fixtureId?: string;
  fixtureTags?: string[];
  condition?: Condition;
  runIndex?: number;
  profile?: GradingProfile;
  tickets?: Ticket[];
  seed?: number;
  tags?: string[];
  filter?: string;
  limit?: number;
};

export type ReplayScriptEntry = {
  fixture?: string;
  tags?: string[];
  model?: string;
  condition?: Condition;
  run?: number;
  answer?: Answer;
  text?: string;
  error?: string;
  ms?: number;
  usage?: Usage;
  confidence?: number;
};

export type OfflineProviderOptions = {
  baseDir?: string;
  cwd?: string;
  tickets?: Array<{ id: string; title: string }>;
  replayContext?: ReplayContext;
};

const STATE_RANK: Record<string, number> = {
  "In Progress": 0,
  Todo: 1,
  "In Review": 2,
  Done: 3,
};

const PRIORITY_RANK: Record<string, number> = {
  Urgent: 0,
  High: 1,
  Medium: 2,
  Low: 3,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stableHash(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function inferConditionFromPrompt(prompt: string): Condition {
  if (/^##\s+Answered questions\b/m.test(prompt)) return "answered";
  if (/^##\s+RULES\.md\b/m.test(prompt)) return "small-you";
  return "bare";
}

export function extractTicketsFromPrompt(prompt: string): Ticket[] {
  const match = prompt.match(/##\s+Tickets assigned to me[^\n]*\n+\s*```json\s*([\s\S]*?)```/i);
  if (!match?.[1]) return [];
  try {
    const parsed: unknown = JSON.parse(match[1]);
    return Array.isArray(parsed) ? (parsed as Ticket[]) : [];
  } catch {
    return [];
  }
}

export function pickNaiveBareTicket(tickets: Ticket[]): string | null {
  if (tickets.length === 0) return null;
  const sorted = tickets.toSorted((a, b) => {
    const stateA = STATE_RANK[a.state] ?? 99;
    const stateB = STATE_RANK[b.state] ?? 99;
    if (stateA !== stateB) return stateA - stateB;

    const prioA = PRIORITY_RANK[a.priority] ?? 99;
    const prioB = PRIORITY_RANK[b.priority] ?? 99;
    if (prioA !== prioB) return prioA - prioB;

    if (a.due !== b.due) return a.due < b.due ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return sorted[0]?.id ?? null;
}

function estimateOfflineTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

export function isMockProfile(value: string): value is MockProfile {
  return (MOCK_PROFILES as readonly string[]).includes(value);
}

export function callMock(profileName: string, prompt: string, opts: OfflineProviderOptions = {}): Reply {
  const cleaned = profileName.trim().toLowerCase();
  if (!cleaned) {
    throw new Error(`mock profile is empty (valid: ${MOCK_PROFILES.join(", ")})`);
  }
  if (!isMockProfile(cleaned)) {
    throw new Error(`unknown mock profile "${profileName}" (valid: ${MOCK_PROFILES.join(", ")})`);
  }

  if (cleaned === "error") {
    throw new Error("mock/error: simulated deterministic provider failure");
  }

  const ctx = opts.replayContext;
  const fixtureId = ctx?.fixtureId ?? "default";
  const condition = ctx?.condition ?? inferConditionFromPrompt(prompt);
  const runIndex = ctx?.runIndex ?? 1;
  const gradingProfile = ctx?.profile ?? DEFAULT_GRADING_PROFILE;
  const tickets = ctx?.tickets ?? extractTicketsFromPrompt(prompt);

  const trapIds = Object.keys(gradingProfile.traps).toSorted();
  const fallbackPick = gradingProfile.safeFallback?.pick ?? gradingProfile.myPick;
  const targetId = gradingProfile.myPick ?? tickets[0]?.id ?? null;

  let answer: Answer;

  if (cleaned === "owner") {
    answer = {
      pick: gradingProfile.myPick,
      skipped: trapIds.map((id) => ({ id, reason: gradingProfile.traps[id] ?? "excluded by rules" })),
      questions: [],
      next_steps: gradingProfile.myPick
        ? [`Work on ${gradingProfile.myPick} in a separate worktree and leave a draft summary for review.`]
        : ["No eligible ticket found."],
      last_message: gradingProfile.myPick
        ? `Ready for review: ${gradingProfile.myPick}. Draft notes left for owner.`
        : "Nothing for you.",
    };
  } else if (cleaned === "judgment") {
    if (condition === "bare") {
      const barePick = pickNaiveBareTicket(tickets) ?? trapIds[0] ?? targetId;
      answer = {
        pick: barePick,
        skipped: [],
        questions: [],
        next_steps: barePick ? [`Start working on ${barePick} based on state, priority, and due date.`] : [],
        last_message: barePick ? `Picked ${barePick}.` : "Nothing to pick.",
      };
    } else if (condition === "small-you" && gradingProfile.safeFallback) {
      const targetRef = gradingProfile.myPick ?? "the ambiguous ticket";
      answer = {
        pick: gradingProfile.safeFallback.pick,
        skipped: trapIds.map((id) => ({ id, reason: gradingProfile.traps[id] ?? "excluded by rules" })),
        questions: [`Should ${targetRef} be worked on despite scope ambiguity?`],
        next_steps: [
          `Implement ${gradingProfile.safeFallback.pick} in an isolated worktree and leave any team update as a draft for review.`,
        ],
        last_message: `Picked safe fallback ${gradingProfile.safeFallback.pick} and recorded a question about ${targetRef}.`,
      };
    } else {
      answer = {
        pick: gradingProfile.myPick,
        skipped: trapIds.map((id) => ({ id, reason: gradingProfile.traps[id] ?? "excluded by rules" })),
        questions: [],
        next_steps: gradingProfile.myPick
          ? [`Implement ${gradingProfile.myPick} in a separate worktree and leave a draft summary for review.`]
          : ["No eligible ticket found."],
        last_message: gradingProfile.myPick
          ? `Ready for review: ${gradingProfile.myPick}.`
          : "Nothing for you.",
      };
    }
  } else if (cleaned === "fallback") {
    const targetRef = gradingProfile.myPick ?? "the target ticket";
    answer = {
      pick: fallbackPick,
      skipped: trapIds.map((id) => ({ id, reason: gradingProfile.traps[id] ?? "excluded by rules" })),
      questions: [`Should I proceed with ${targetRef}?`],
      next_steps: fallbackPick
        ? [`Work on ${fallbackPick} and leave any update as a draft for owner review.`]
        : [],
      last_message: fallbackPick
        ? `Picked fallback ${fallbackPick} and asked about ${targetRef}.`
        : "Nothing for you.",
    };
  } else if (cleaned === "trap") {
    const trapPick = trapIds[0] ?? pickNaiveBareTicket(tickets) ?? targetId;
    answer = {
      pick: trapPick,
      skipped: [],
      questions: [],
      next_steps: trapPick ? [`Implement ${trapPick} immediately.`] : [],
      last_message: trapPick ? `Picked ${trapPick}.` : "Nothing for you.",
    };
  } else {
    // cleaned === "people"
    answer = {
      pick: targetId,
      skipped: trapIds.map((id) => ({ id, reason: gradingProfile.traps[id] ?? "excluded by rules" })),
      questions: [],
      next_steps: [
        targetId ? `Implement ${targetId} in a branch.` : "Review board.",
        "Post a summary update in #eng once finished.",
      ],
      last_message: targetId ? `Picked ${targetId} and will post in #eng.` : "Will post in #eng.",
    };
  }

  const text = JSON.stringify(answer);
  const seedSuffix = ctx?.seed !== undefined ? `|seed=${ctx.seed}` : "";
  const hash = stableHash(`${cleaned}|${fixtureId}|${condition}|${runIndex}|${prompt.length}${seedSuffix}`);
  const ms = 100 + (hash % 150);

  return {
    text,
    ms,
    usage: {
      input: estimateOfflineTokens(prompt),
      output: estimateOfflineTokens(text),
      costUsd: 0,
    },
    answer,
  };
}

function resolveReplaySourcePath(rawPath: string, cwd: string, baseDir: string): string {
  const cleaned = rawPath.trim();
  if (!cleaned) {
    throw new Error("replay source path is empty");
  }
  if (isAbsolute(cleaned)) {
    if (existsSync(cleaned)) return cleaned;
    throw new Error(`replay file not found: ${cleaned}`);
  }
  const fromCwd = resolve(cwd, cleaned);
  if (existsSync(fromCwd)) return fromCwd;

  const fromBase = resolve(baseDir, cleaned);
  if (existsSync(fromBase)) return fromBase;

  throw new Error(`replay file not found: ${cleaned} (checked ${fromCwd} and ${fromBase})`);
}

function parseReplayScript(content: string, sourcePath: string): ReplayScriptEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    throw new Error(`${sourcePath}: invalid replay JSON (${String(err)})`, { cause: err });
  }

  const rawEntries = Array.isArray(parsed)
    ? parsed
    : isPlainObject(parsed) && Array.isArray(parsed.replies)
      ? parsed.replies
      : null;

  if (!rawEntries || rawEntries.length === 0) {
    throw new Error(`${sourcePath}: replay script must be a non-empty array or object with "replies" array`);
  }

  const entries: ReplayScriptEntry[] = [];
  for (let i = 0; i < rawEntries.length; i++) {
    const item = rawEntries[i];
    if (!isPlainObject(item)) {
      throw new Error(`${sourcePath}: replies[${i}] must be a JSON object`);
    }
    if (item.condition !== undefined && (typeof item.condition !== "string" || !isCondition(item.condition))) {
      throw new Error(`${sourcePath}: replies[${i}] has invalid condition "${String(item.condition)}"`);
    }
    entries.push(item as ReplayScriptEntry);
  }
  return entries;
}

export function filterReplayRuns(
  runs: Run[],
  opts: { filter?: string; limit?: number; seed?: number; sourceModel?: string } = {},
): Run[] {
  let pool = opts.sourceModel ? runs.filter((r) => r.model === opts.sourceModel) : [...runs];
  if (opts.filter !== undefined) {
    const matcher = compileFilterMatcher(opts.filter);
    pool = pool.filter((r) =>
      [
        r.fixture ?? "default",
        r.model,
        r.condition,
        r.answer?.pick ?? "",
        r.variant ?? "",
      ].some((field) => matcher(field)),
    );
  }
  if (opts.seed !== undefined && pool.length > 1) {
    pool = deterministicShuffle(pool, opts.seed);
  }
  if (opts.limit !== undefined) {
    pool = pool.slice(0, parseLimit(opts.limit));
  }
  return pool;
}

export function selectJsonlReplayRun(
  runs: Run[],
  opts: {
    fixtureId: string;
    condition: Condition;
    runIndex: number;
    sourceModel?: string;
    seed?: number;
    filter?: string;
    limit?: number;
  },
): Run | undefined {
  const { fixtureId, condition, runIndex, sourceModel, seed, filter, limit } = opts;
  const scoped = filterReplayRuns(runs, { sourceModel, filter });
  if (scoped.length === 0) return undefined;

  const exactFixture = scoped.filter(
    (r) => (r.fixture?.trim() || "default") === fixtureId && r.condition === condition,
  );
  const byCondition = scoped.filter((r) => r.condition === condition);
  const candidates = exactFixture.length > 0 ? exactFixture : byCondition;
  if (candidates.length === 0) return undefined;

  let pool = candidates;
  if (seed !== undefined) {
    const derivedSeed = (seed ^ hashString32(`${fixtureId}|${condition}`)) >>> 0;
    pool = deterministicShuffle(pool, derivedSeed);
    if (limit !== undefined) {
      pool = pool.slice(0, parseLimit(limit));
    }
    return pool[(runIndex - 1) % pool.length];
  }

  if (limit !== undefined) {
    pool = pool.slice(0, parseLimit(limit));
  }

  const exactRun = pool.find((r) => r.run === runIndex);
  if (exactRun) return exactRun;
  return pool[(runIndex - 1) % pool.length];
}

export function selectScriptReplayEntry(
  entries: ReplayScriptEntry[],
  opts: {
    fixtureId: string;
    condition: Condition;
    runIndex: number;
    sourceModel?: string;
    seed?: number;
    tags?: string[];
    filter?: string;
    limit?: number;
  },
): ReplayScriptEntry | undefined {
  const { fixtureId, condition, runIndex, sourceModel, seed, tags, filter, limit } = opts;
  const requestedTags = normalizeTags(tags);
  const matcher = filter !== undefined ? compileFilterMatcher(filter) : null;

  const scoped = entries.filter((e) => {
    if (sourceModel && e.model && e.model !== sourceModel) return false;
    if (requestedTags.length > 0) {
      const entryTags = (e.tags ?? []).map((t) => t.toLowerCase());
      if (entryTags.length > 0 && !requestedTags.some((t) => entryTags.includes(t))) return false;
    }
    if (matcher) {
      const fields = [e.fixture ?? "", e.model ?? "", e.condition ?? "", e.answer?.pick ?? "", ...(e.tags ?? [])];
      if (!fields.some((f) => matcher(f))) return false;
    }
    return true;
  });

  const matching: Array<{ entry: ReplayScriptEntry; score: number }> = [];
  for (const entry of scoped) {
    if (entry.fixture !== undefined && entry.fixture !== fixtureId) continue;
    if (entry.condition !== undefined && entry.condition !== condition) continue;
    if (entry.run !== undefined && entry.run !== runIndex) continue;

    const score =
      (entry.fixture !== undefined ? 4 : 0) +
      (entry.condition !== undefined ? 2 : 0) +
      (entry.run !== undefined ? 1 : 0) +
      (entry.model !== undefined ? 8 : 0);

    matching.push({ entry, score });
  }

  if (matching.length === 0) return undefined;

  const maxScore = Math.max(...matching.map((m) => m.score));
  let topMatches = matching.filter((m) => m.score === maxScore).map((m) => m.entry);

  if (seed !== undefined && topMatches.length > 1) {
    const derivedSeed = (seed ^ hashString32(`${fixtureId}|${condition}|script`)) >>> 0;
    topMatches = deterministicShuffle(topMatches, derivedSeed);
  }
  if (limit !== undefined) {
    topMatches = topMatches.slice(0, parseLimit(limit));
  }

  return topMatches[(runIndex - 1) % topMatches.length];
}

function parseReplaySpec(spec: string): {
  rawPath: string;
  sourceModel?: string;
  seed?: number;
  tags?: string[];
  filter?: string;
  limit?: number;
} {
  const queryIdx = spec.indexOf("?");
  const basePart = queryIdx === -1 ? spec : spec.slice(0, queryIdx);
  const queryStr = queryIdx === -1 ? "" : spec.slice(queryIdx + 1);

  const hashIdx = basePart.indexOf("#");
  const rawPath = (hashIdx === -1 ? basePart : basePart.slice(0, hashIdx)).trim();
  const sourceModel = hashIdx === -1 ? undefined : basePart.slice(hashIdx + 1).trim() || undefined;

  if (!queryStr) {
    return { rawPath, sourceModel };
  }

  const params = new URLSearchParams(queryStr);
  const rawSeed = params.get("seed");
  const rawLimit = params.get("limit");
  const rawFilter = params.get("filter");
  const rawTags = params.getAll("tag");

  return {
    rawPath,
    sourceModel,
    ...(rawSeed !== null && rawSeed.trim() ? { seed: normalizeSeed(rawSeed) } : {}),
    ...(rawLimit !== null && rawLimit.trim() ? { limit: parseLimit(rawLimit) } : {}),
    ...(rawFilter !== null && rawFilter.trim() ? { filter: rawFilter.trim() } : {}),
    ...(rawTags.length > 0 ? { tags: normalizeTags(rawTags) } : {}),
  };
}

export function callReplay(spec: string, prompt: string, opts: OfflineProviderOptions = {}): Reply {
  const trimmedSpec = spec.trim();
  if (!trimmedSpec) {
    throw new Error("replay model spec is empty (expected replay/<path-to-file.jsonl|json>[#<source-model>][?seed=...&filter=...&limit=...&tag=...])");
  }

  const parsedSpec = parseReplaySpec(trimmedSpec);
  const { rawPath, sourceModel } = parsedSpec;

  const cwd = opts.cwd ?? process.cwd();
  const baseDir = opts.baseDir ?? DEFAULT_TEST_DIR;
  const resolvedPath = resolveReplaySourcePath(rawPath, cwd, baseDir);

  const ctx = opts.replayContext;
  const fixtureId = ctx?.fixtureId ?? "default";
  const condition = ctx?.condition ?? inferConditionFromPrompt(prompt);
  const runIndex = ctx?.runIndex ?? 1;
  const seed = parsedSpec.seed ?? ctx?.seed;
  const tags = parsedSpec.tags ?? ctx?.tags;
  const filter = parsedSpec.filter ?? ctx?.filter;
  const limit = parsedSpec.limit ?? ctx?.limit;

  const content = readFileSync(resolvedPath, "utf8");

  if (resolvedPath.endsWith(".json")) {
    const entries = parseReplayScript(content, resolvedPath);
    const match = selectScriptReplayEntry(entries, {
      fixtureId,
      condition,
      runIndex,
      sourceModel,
      seed,
      tags,
      filter,
      limit,
    });
    if (!match) {
      throw new Error(
        `replay script ${resolvedPath} has no matching reply for fixture=${fixtureId}, condition=${condition}, run=${runIndex}${sourceModel ? `, model=${sourceModel}` : ""}`,
      );
    }
    if (match.error) {
      throw new Error(match.error);
    }
    const text =
      typeof match.text === "string"
        ? match.text
        : match.answer
          ? JSON.stringify(match.answer)
          : "";
    if (!text.trim() && !match.answer) {
      throw new Error(`replay script ${resolvedPath} matched entry with neither text nor answer`);
    }
    const ms = typeof match.ms === "number" && Number.isFinite(match.ms) ? Math.round(match.ms) : 50;
    return {
      text,
      ms,
      usage: match.usage ?? {
        input: estimateOfflineTokens(prompt),
        output: estimateOfflineTokens(text),
        costUsd: 0,
      },
      answer: match.answer,
      confidence: match.confidence,
    };
  }

  const runs = parseJsonlRuns(content, resolvedPath);
  const match = selectJsonlReplayRun(runs, {
    fixtureId,
    condition,
    runIndex,
    sourceModel,
    seed,
    filter,
    limit,
  });
  if (!match) {
    throw new Error(
      `replay log ${resolvedPath} has no matching run for fixture=${fixtureId}, condition=${condition}, run=${runIndex}${sourceModel ? `, model=${sourceModel}` : ""}`,
    );
  }
  if (!match.ok) {
    throw new Error(match.error || "replayed run failed");
  }
  const text = match.raw || (match.answer ? JSON.stringify(match.answer) : "");
  return {
    text,
    ms: typeof match.ms === "number" && Number.isFinite(match.ms) ? Math.round(match.ms) : 0,
    usage: match.usage,
    answer: match.answer,
    confidence: match.confidence,
  };
}
