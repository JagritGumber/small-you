import type { LoadedFixture } from "./suites.ts";

export type FixtureSelectionOptions = {
  tags?: string[];
  filter?: string;
  limit?: number;
  seed?: number;
};

export function hashString32(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function normalizeSeed(raw: number | string): number {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw)) {
      throw new Error(`--seed must be a safe integer or non-empty string, got ${String(raw)}`);
    }
    return raw;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("--seed cannot be empty");
  }
  if (/^-?\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed)) {
      throw new Error(`--seed integer out of safe range: "${trimmed}"`);
    }
    return parsed;
  }
  return hashString32(trimmed);
}

export function createSeededRng(seed: number): () => number {
  let state = (seed >>> 0) || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function deterministicShuffle<T>(items: readonly T[], seed: number): T[] {
  const copy = [...items];
  const rng = createSeededRng(seed);
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

export function normalizeTags(raw: string | string[] | undefined): string[] {
  if (raw === undefined) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const out: string[] = [];
  for (const item of items) {
    for (const part of item.split(",")) {
      const cleaned = part.trim().toLowerCase();
      if (cleaned && !out.includes(cleaned)) {
        out.push(cleaned);
      }
    }
  }
  return out;
}

export function parseLimit(raw: string | number): number {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 1) {
      throw new Error(`--limit must be a positive integer, got ${String(raw)}`);
    }
    return raw;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`--limit must be a positive integer, got "${raw}"`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`--limit must be a positive integer, got "${raw}"`);
  }
  return value;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function compileFilterMatcher(pattern: string): (value: string) => boolean {
  const trimmed = pattern.trim();
  if (!trimmed) {
    throw new Error("--filter pattern cannot be empty");
  }

  if (trimmed.startsWith("/") && trimmed.lastIndexOf("/") > 0) {
    const lastSlash = trimmed.lastIndexOf("/");
    const body = trimmed.slice(1, lastSlash);
    const rawFlags = trimmed.slice(lastSlash + 1) || "i";
    try {
      // Validate raw flags first, then strip stateful g/y flags so repeated .test() calls never drift.
      const validated = new RegExp(body, rawFlags);
      const statelessFlags = validated.flags.replace(/[gy]/g, "");
      const regex = statelessFlags === validated.flags ? validated : new RegExp(validated.source, statelessFlags);
      return (value: string) => regex.test(value);
    } catch (err) {
      throw new Error(`invalid --filter regex "${trimmed}": ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
  }

  if (trimmed.includes("*") || trimmed.includes("?")) {
    const regexStr =
      "^" +
      trimmed
        .split(/(\*|\?)/)
        .map((part) => (part === "*" ? "[\\s\\S]*" : part === "?" ? "[\\s\\S]" : escapeRegExp(part)))
        .join("") +
      "$";
    const regex = new RegExp(regexStr, "i");
    return (value: string) => regex.test(value);
  }

  const needle = trimmed.toLowerCase();
  return (value: string) => value.toLowerCase().includes(needle);
}

export function fixtureMatchesTags(fixture: LoadedFixture, requestedTags: readonly string[]): boolean {
  if (requestedTags.length === 0) return true;
  const fixtureTags = new Set((fixture.spec.tags ?? []).map((t) => t.toLowerCase()));
  return requestedTags.some((tag) => fixtureTags.has(tag.toLowerCase()));
}

export function fixtureMatchesFilter(fixture: LoadedFixture, matcher: (value: string) => boolean): boolean {
  const fields: string[] = [
    fixture.spec.id,
    fixture.spec.name,
    fixture.spec.description,
    ...(fixture.spec.tags ?? []),
    ...fixture.tickets.map((t) => t.id),
    ...fixture.tickets.map((t) => t.title),
  ];
  return fields.some((field) => matcher(field));
}

export function selectFixtures(
  fixtures: readonly LoadedFixture[],
  opts: FixtureSelectionOptions = {},
): LoadedFixture[] {
  const requestedTags = normalizeTags(opts.tags);
  const matcher = opts.filter !== undefined ? compileFilterMatcher(opts.filter) : null;
  const limit = opts.limit !== undefined ? parseLimit(opts.limit) : undefined;
  const seed = opts.seed !== undefined ? normalizeSeed(opts.seed) : undefined;

  let selected = fixtures.filter((fixture) => {
    if (!fixtureMatchesTags(fixture, requestedTags)) return false;
    if (matcher && !fixtureMatchesFilter(fixture, matcher)) return false;
    return true;
  });

  if (seed !== undefined && selected.length > 1) {
    selected = deterministicShuffle(selected, seed);
  }

  if (limit !== undefined) {
    selected = selected.slice(0, limit);
  }

  return selected;
}
