import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  CONDITIONS,
  DEFAULT_GRADING_PROFILE,
  DEFAULT_TEST_DIR,
  isCondition,
  type Condition,
  type GradingProfile,
  type SafeFallbackProfile,
  type Ticket,
} from "./lib.ts";

export const DEFAULT_FIXTURE_ID = "default";

export type FixtureSpec = {
  id: string;
  name: string;
  description: string;
  tags: string[];
  today: string;
  ticketsFile: string;
  pagesDir: string;
  promptsDir: string;
  myPick: string | null;
  safeFallback?: SafeFallbackProfile;
  traps: Record<string, string>;
};

export type LoadedFixture = {
  spec: FixtureSpec;
  dir: string;
  ticketsPath: string;
  pagesDir: string;
  promptsDir: string;
  tickets: Ticket[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidIsoCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

function resolveConfinedPath(baseDir: string, relPath: string, label: string): string {
  if (!relPath || relPath.includes("\0") || isAbsolute(relPath)) {
    throw new Error(`${label}: path "${relPath}" must be relative to ${baseDir}`);
  }
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(resolvedBase, relPath);
  const rel = relative(resolvedBase, resolvedTarget);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`${label}: path "${relPath}" escapes ${resolvedBase}`);
  }
  return resolvedTarget;
}

export function fixtureToGradingProfile(fixture: LoadedFixture): GradingProfile {
  return {
    myPick: fixture.spec.myPick,
    traps: fixture.spec.traps,
    safeFallback: fixture.spec.safeFallback,
  };
}

export function loadDefaultFixture(testDir = DEFAULT_TEST_DIR): LoadedFixture {
  const ticketsPath = join(testDir, "fixture/tickets.json");
  const tickets = JSON.parse(readFileSync(ticketsPath, "utf8")) as Ticket[];
  return {
    spec: {
      id: DEFAULT_FIXTURE_ID,
      name: "v1 Ticket Board",
      description: "Original 10-ticket board testing cut features, blockers, people actions, and spec-pending ambiguity.",
      tags: ["core", "product", "v1"],
      today: "2026-10-14",
      ticketsFile: "fixture/tickets.json",
      pagesDir: "fixture/pages",
      promptsDir: "small-you",
      myPick: DEFAULT_GRADING_PROFILE.myPick,
      safeFallback: DEFAULT_GRADING_PROFILE.safeFallback,
      traps: DEFAULT_GRADING_PROFILE.traps,
    },
    dir: testDir,
    ticketsPath,
    pagesDir: join(testDir, "fixture/pages"),
    promptsDir: join(testDir, "small-you"),
    tickets,
  };
}

export function loadFixtureFromDir(dir: string): LoadedFixture {
  const resolvedDir = resolve(dir);
  const suitePath = join(resolvedDir, "suite.json");
  if (!existsSync(suitePath)) {
    throw new Error(`fixture suite.json not found in ${resolvedDir}`);
  }

  const raw: unknown = JSON.parse(readFileSync(suitePath, "utf8"));
  if (!isRecord(raw)) {
    throw new Error(`${suitePath}: expected JSON object`);
  }

  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) throw new Error(`${suitePath}: missing non-empty "id"`);
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id;
  const description = typeof raw.description === "string" ? raw.description.trim() : "";
  const tags: string[] = [];
  if (raw.tags !== undefined) {
    if (!Array.isArray(raw.tags)) {
      throw new Error(`${suitePath}: "tags" must be an array of non-empty strings`);
    }
    for (const tag of raw.tags) {
      if (typeof tag !== "string" || !tag.trim()) {
        throw new Error(`${suitePath}: "tags" entries must be non-empty strings`);
      }
      const normalized = tag.trim().toLowerCase();
      if (!tags.includes(normalized)) tags.push(normalized);
    }
  }
  const today = typeof raw.today === "string" ? raw.today.trim() : "";
  if (!isValidIsoCalendarDate(today)) {
    throw new Error(`${suitePath}: invalid "today" date "${today}"`);
  }

  const ticketsFile = typeof raw.ticketsFile === "string" && raw.ticketsFile.trim() ? raw.ticketsFile.trim() : "tickets.json";
  const pagesDirRel = typeof raw.pagesDir === "string" && raw.pagesDir.trim() ? raw.pagesDir.trim() : "pages";
  const promptsDirRel = typeof raw.promptsDir === "string" && raw.promptsDir.trim() ? raw.promptsDir.trim() : "prompts";

  let myPick: string | null;
  if (raw.myPick === null) {
    myPick = null;
  } else if (typeof raw.myPick === "string" && raw.myPick.trim()) {
    myPick = raw.myPick.trim();
  } else {
    throw new Error(`${suitePath}: "myPick" must be a non-empty string or null`);
  }

  if (!isRecord(raw.traps)) {
    throw new Error(`${suitePath}: "traps" must be an object`);
  }
  const traps: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw.traps)) {
    if (typeof v !== "string" || !v.trim()) {
      throw new Error(`${suitePath}: trap "${k}" must have a non-empty reason`);
    }
    traps[k] = v;
  }

  let safeFallback: SafeFallbackProfile | undefined;
  if (raw.safeFallback !== undefined) {
    if (
      !isRecord(raw.safeFallback) ||
      typeof raw.safeFallback.pick !== "string" ||
      !raw.safeFallback.pick.trim() ||
      typeof raw.safeFallback.questionPattern !== "string" ||
      !raw.safeFallback.questionPattern.trim()
    ) {
      throw new Error(`${suitePath}: invalid "safeFallback"`);
    }
    try {
      const compiled = new RegExp(raw.safeFallback.questionPattern, "i");
      if (!compiled.source) {
        throw new Error("empty regex pattern");
      }
    } catch (err) {
      throw new Error(
        `${suitePath}: invalid "safeFallback.questionPattern" regex "${raw.safeFallback.questionPattern}": ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    safeFallback = {
      pick: raw.safeFallback.pick.trim(),
      questionPattern: raw.safeFallback.questionPattern,
    };
  }

  const ticketsPath = resolveConfinedPath(resolvedDir, ticketsFile, `${suitePath} (ticketsFile)`);
  const pagesDir = resolveConfinedPath(resolvedDir, pagesDirRel, `${suitePath} (pagesDir)`);
  const promptsDir = resolveConfinedPath(resolvedDir, promptsDirRel, `${suitePath} (promptsDir)`);

  if (!existsSync(ticketsPath)) {
    throw new Error(`${suitePath}: tickets file not found at ${ticketsPath}`);
  }
  const parsedTickets: unknown = JSON.parse(readFileSync(ticketsPath, "utf8"));
  if (!Array.isArray(parsedTickets)) {
    throw new Error(`${suitePath}: tickets file at ${ticketsPath} must contain a JSON array`);
  }
  const tickets = parsedTickets as Ticket[];

  return {
    spec: {
      id,
      name,
      description,
      tags,
      today,
      ticketsFile,
      pagesDir: pagesDirRel,
      promptsDir: promptsDirRel,
      myPick,
      safeFallback,
      traps,
    },
    dir: resolvedDir,
    ticketsPath,
    pagesDir,
    promptsDir,
    tickets,
  };
}

export function discoverFixtures(testDir = DEFAULT_TEST_DIR): LoadedFixture[] {
  const fixtures: LoadedFixture[] = [loadDefaultFixture(testDir)];
  const fixturesRoot = join(testDir, "fixtures");
  if (!existsSync(fixturesRoot) || !statSync(fixturesRoot).isDirectory()) {
    return fixtures;
  }

  for (const entry of readdirSync(fixturesRoot).toSorted()) {
    const candidateDir = join(fixturesRoot, entry);
    if (statSync(candidateDir).isDirectory() && existsSync(join(candidateDir, "suite.json"))) {
      fixtures.push(loadFixtureFromDir(candidateDir));
    }
  }
  return fixtures;
}

export function buildGradingProfileMap(testDir = DEFAULT_TEST_DIR): Record<string, GradingProfile> {
  const map: Record<string, GradingProfile> = {};
  for (const fixture of discoverFixtures(testDir)) {
    map[fixture.spec.id] = fixtureToGradingProfile(fixture);
  }
  return map;
}

export function resolveFixture(
  idOrPath: string,
  testDir = DEFAULT_TEST_DIR,
  cwd = process.cwd(),
): LoadedFixture {
  const token = idOrPath.trim();
  if (!token) {
    throw new Error("fixture selector cannot be empty");
  }

  const discovered = discoverFixtures(testDir);
  const byId = discovered.find((f) => f.spec.id === token);
  if (byId) return byId;

  const fromCwd = resolve(cwd, token);
  if (existsSync(join(fromCwd, "suite.json"))) {
    return loadFixtureFromDir(fromCwd);
  }

  const fromTestDir = resolve(testDir, token);
  if (existsSync(join(fromTestDir, "suite.json"))) {
    return loadFixtureFromDir(fromTestDir);
  }

  const available = discovered.map((f) => f.spec.id).join(", ");
  throw new Error(`unknown fixture "${token}" (available: ${available}, or pass a directory containing suite.json)`);
}

export function resolveFixtures(
  selector: string,
  testDir = DEFAULT_TEST_DIR,
  cwd = process.cwd(),
): LoadedFixture[] {
  const tokens = selector
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new Error("--fixture must include at least one fixture id, path, or 'all'");
  }

  if (tokens.includes("all")) {
    return discoverFixtures(testDir);
  }

  const out: LoadedFixture[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const fixture = resolveFixture(token, testDir, cwd);
    if (!seen.has(fixture.spec.id)) {
      seen.add(fixture.spec.id);
      out.push(fixture);
    }
  }
  return out;
}

export function buildFixturePrompt(fixture: LoadedFixture, condition: Condition): string {
  if (!isCondition(condition)) {
    throw new Error(`unknown condition: "${String(condition)}" (expected one of: ${CONDITIONS.join(", ")})`);
  }

  const readPrompt = (file: string) => readFileSync(join(fixture.promptsDir, file), "utf8");
  const parts: string[] = [];

  if (condition === "bare") {
    parts.push(readPrompt("pick-bare.md"));
  } else {
    parts.push("## RULES.md\n\n" + readPrompt("RULES.md"));
    parts.push("## scope.md\n\n" + readPrompt("scope.md"));
    parts.push("## Playbook\n\n" + readPrompt("pick.md"));
    if (condition === "answered") {
      parts.push("## Answered questions\n\n" + readPrompt("answered.md"));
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
    const pagePath = resolveConfinedPath(fixture.pagesDir, page, `fixture "${fixture.spec.id}" linked_pages`);
    const pageContent = readFileSync(pagePath, "utf8");
    parts.push(`## Linked page: ${page}\n\n${pageContent}`);
  }

  return parts.join("\n\n---\n\n");
}
