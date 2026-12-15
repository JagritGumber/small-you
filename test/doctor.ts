import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CONDITIONS, MY_PICK, TRAPS, isCondition, type Ticket } from "./lib.ts";
import {
  lintInvalidPlaceholders,
  lintRawJsonDuplicates,
  lintRuleConflictsAndReachability,
  lintTrapAndGroundTruthConsistency,
  type PromptDocument,
} from "./linter.ts";

export const DEFAULT_REPO_ROOT = resolve(dirname(import.meta.dir));

export type Severity = "error" | "warn" | "info";

export type Diagnostic = {
  severity: Severity;
  code: string;
  file?: string;
  line?: number;
  message: string;
  hint?: string;
};

export type DoctorMode = "auto" | "project" | "fixture" | "repo";

export type DoctorReport = {
  target: string;
  mode: Exclude<DoctorMode, "auto">;
  ok: boolean;
  strict: boolean;
  errors: number;
  warnings: number;
  infos: number;
  checkedFiles: number;
  diagnostics: Diagnostic[];
};

export type DoctorOptions = {
  target?: string;
  mode?: DoctorMode;
  strict?: boolean;
};

const VALID_STATES = new Set(["Todo", "In Progress", "In Review", "Done"]);
const VALID_PRIORITIES = new Set(["Low", "Medium", "High", "Urgent"]);
const PROJECT_REQUIRED_FILES = ["RULES.md", "scope.md", "brief.md", "questions.md"] as const;
const FIXTURE_REQUIRED_PROMPTS = ["RULES.md", "scope.md", "pick.md", "pick-bare.md", "answered.md"] as const;
const CONFIG_ALLOWED_KEYS = new Set(["owner", "repo", "rulesMaxLines", "conditions", "fixtures", "prechecks"]);

const HTML_TAGS = new Set([
  "a",
  "b",
  "blockquote",
  "br",
  "code",
  "details",
  "div",
  "em",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "i",
  "img",
  "kbd",
  "li",
  "ol",
  "p",
  "pre",
  "span",
  "strong",
  "sub",
  "summary",
  "sup",
  "table",
  "td",
  "th",
  "tr",
  "ul",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parts = value.split("-").map(Number);
  const year = parts[0] ?? 0;
  const month = parts[1] ?? 0;
  const day = parts[2] ?? 0;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

export function findUnfilledPlaceholders(content: string): Array<{ line: number; token: string }> {
  const findings: Array<{ line: number; token: string }> = [];
  const lines = content.split(/\r?\n/);
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? "";
    if (/^\s*```/.test(rawLine)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    // Strip inline code spans and quoted output-template phrases before scanning.
    const scrubbed = rawLine
      .replace(/`[^`]*`/g, "")
      .replace(/"[^"]*<[^>]+>[^"]*"/g, "");

    const re = /<([a-zA-Z][a-zA-Z0-9 ,./'_:-]{0,60})>/g;
    for (const match of scrubbed.matchAll(re)) {
      const inner = (match[1] ?? "").trim();
      if (!inner) continue;
      const lower = inner.toLowerCase();
      if (HTML_TAGS.has(lower)) continue;
      if (/^(https?:|mailto:)/i.test(inner)) continue;
      findings.push({ line: i + 1, token: `<${inner}>` });
    }
  }

  return findings;
}

function checkShellPrecheck(filePath: string, displayPath: string, diagnostics: Diagnostic[]): void {
  const content = readFileSync(filePath, "utf8");
  if (!content.trim()) {
    diagnostics.push({
      severity: "error",
      code: "PRECHECK_EMPTY",
      file: displayPath,
      message: "Shell precheck script is empty.",
    });
    return;
  }
  if (!content.startsWith("#!/usr/bin/env bash\n")) {
    diagnostics.push({
      severity: "error",
      code: "PRECHECK_SHEBANG",
      file: displayPath,
      line: 1,
      message: "Shell precheck must start with #!/usr/bin/env bash.",
      hint: "Use #!/usr/bin/env bash on line 1 for portable bash execution.",
    });
  }
  if (!/set\s+-[a-zA-Z]*u[a-zA-Z]*\s+-o\s+pipefail|set\s+-[a-zA-Z]*u[a-zA-Z]*o\s+pipefail/.test(content)) {
    diagnostics.push({
      severity: "warn",
      code: "PRECHECK_STRICT_MODE",
      file: displayPath,
      message: "Shell precheck does not enable 'set -uo pipefail'.",
      hint: "Add 'set -uo pipefail' near the top to catch unset variables and pipeline errors.",
    });
  }
  if (process.platform !== "win32") {
    const mode = statSync(filePath).mode;
    if ((mode & 0o111) === 0) {
      diagnostics.push({
        severity: "error",
        code: "PRECHECK_NOT_EXECUTABLE",
        file: displayPath,
        message: "Shell precheck is not executable (+x).",
        hint: `Run chmod +x ${displayPath}.`,
      });
    }
  }
}

function checkRulesLength(
  content: string,
  displayPath: string,
  maxLines: number,
  diagnostics: Diagnostic[],
): void {
  const lines = content.trim().split(/\r?\n/).length;
  if (lines > maxLines) {
    diagnostics.push({
      severity: "error",
      code: "RULES_TOO_LONG",
      file: displayPath,
      message: `RULES.md has ${lines} lines (limit is ${maxLines}).`,
      hint: "Keep RULES.md concise so scheduled agents read every rule reliably.",
    });
  } else if (lines > Math.max(1, maxLines - 5)) {
    diagnostics.push({
      severity: "warn",
      code: "RULES_NEAR_LIMIT",
      file: displayPath,
      message: `RULES.md has ${lines} lines (approaching the ${maxLines}-line limit).`,
    });
  }
}

function checkPlaceholders(content: string, displayPath: string, diagnostics: Diagnostic[]): void {
  for (const finding of findUnfilledPlaceholders(content)) {
    diagnostics.push({
      severity: "error",
      code: "UNFILLED_PLACEHOLDER",
      file: displayPath,
      line: finding.line,
      message: `Unfilled template placeholder ${finding.token}.`,
      hint: "Replace every angle-bracket placeholder with project-specific details.",
    });
  }
  lintInvalidPlaceholders(content, displayPath, diagnostics);
}

function isPathSafeInside(baseDir: string, childPath: string): boolean {
  const rel = relative(resolve(baseDir), resolve(childPath));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function checkTicketsBoard(
  ticketsPath: string,
  pagesDir: string,
  displayBase: string,
  diagnostics: Diagnostic[],
): { seenIds: Set<string>; tickets: Ticket[]; checkedFiles: number } {
  const seenIds = new Set<string>();
  const tickets: Ticket[] = [];
  let checkedFiles = 0;
  const relTickets = relative(displayBase, ticketsPath) || "tickets.json";

  if (!existsSync(ticketsPath)) {
    diagnostics.push({
      severity: "error",
      code: "FIXTURE_MISSING_TICKETS",
      file: relTickets,
      message: "Fixture ticket board file does not exist.",
    });
    return { seenIds, tickets, checkedFiles };
  }

  checkedFiles++;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(ticketsPath, "utf8"));
  } catch (err) {
    diagnostics.push({
      severity: "error",
      code: "FIXTURE_INVALID_JSON",
      file: relTickets,
      message: `Ticket board contains invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    });
    return { seenIds, tickets, checkedFiles };
  }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    diagnostics.push({
      severity: "error",
      code: "FIXTURE_EMPTY_BOARD",
      file: relTickets,
      message: "Ticket board must be a non-empty JSON array of tickets.",
    });
    return { seenIds, tickets, checkedFiles };
  }

  const checkedPages = new Set<string>();

  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    const label = `${relTickets}[${i}]`;
    if (!isRecord(item)) {
      diagnostics.push({
        severity: "error",
        code: "TICKET_NOT_OBJECT",
        file: label,
        message: "Ticket entry must be a JSON object.",
      });
      continue;
    }

    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) {
      diagnostics.push({
        severity: "error",
        code: "TICKET_MISSING_ID",
        file: label,
        message: 'Ticket is missing non-empty string field "id".',
      });
    } else if (seenIds.has(id)) {
      diagnostics.push({
        severity: "error",
        code: "TICKET_DUPLICATE_ID",
        file: label,
        message: `Duplicate ticket id "${id}".`,
      });
    } else {
      seenIds.add(id);
    }

    const tag = id ? `${label} (${id})` : label;

    if (typeof item.title !== "string" || !item.title.trim()) {
      diagnostics.push({
        severity: "error",
        code: "TICKET_MISSING_TITLE",
        file: tag,
        message: 'Ticket is missing non-empty string field "title".',
      });
    }

    if (typeof item.state !== "string" || !VALID_STATES.has(item.state)) {
      diagnostics.push({
        severity: "error",
        code: "TICKET_INVALID_STATE",
        file: tag,
        message: `Invalid state "${String(item.state)}" (expected one of: ${[...VALID_STATES].join(", ")}).`,
      });
    }

    if (typeof item.priority !== "string" || !VALID_PRIORITIES.has(item.priority)) {
      diagnostics.push({
        severity: "error",
        code: "TICKET_INVALID_PRIORITY",
        file: tag,
        message: `Invalid priority "${String(item.priority)}" (expected one of: ${[...VALID_PRIORITIES].join(", ")}).`,
      });
    }

    if (typeof item.due !== "string" || !isValidIsoDate(item.due)) {
      diagnostics.push({
        severity: "error",
        code: "TICKET_INVALID_DUE",
        file: tag,
        message: `Invalid due date "${String(item.due)}" (expected valid YYYY-MM-DD date).`,
      });
    }

    if (typeof item.description !== "string") {
      diagnostics.push({
        severity: "error",
        code: "TICKET_INVALID_DESCRIPTION",
        file: tag,
        message: 'Ticket field "description" must be a string.',
      });
    } else if (!item.description.trim()) {
      diagnostics.push({
        severity: "warn",
        code: "TICKET_EMPTY_DESCRIPTION",
        file: tag,
        message: "Ticket description is empty.",
      });
    }

    if (!Array.isArray(item.blockers)) {
      diagnostics.push({
        severity: "error",
        code: "TICKET_INVALID_BLOCKERS",
        file: tag,
        message: 'Ticket field "blockers" must be an array.',
      });
    } else {
      for (const blocker of item.blockers) {
        if (!isRecord(blocker) || typeof blocker.id !== "string" || !blocker.id.trim() || typeof blocker.state !== "string") {
          diagnostics.push({
            severity: "error",
            code: "TICKET_INVALID_BLOCKER_ENTRY",
            file: tag,
            message: 'Each blocker must have non-empty string "id" and string "state".',
          });
        } else if (id && blocker.id.trim() === id) {
          diagnostics.push({
            severity: "error",
            code: "TICKET_SELF_BLOCKER",
            file: tag,
            message: `Ticket "${id}" lists itself as a blocker.`,
          });
        }
      }
    }

    if (!Array.isArray(item.linked_pages)) {
      diagnostics.push({
        severity: "error",
        code: "TICKET_INVALID_LINKED_PAGES",
        file: tag,
        message: 'Ticket field "linked_pages" must be an array.',
      });
    } else {
      for (const page of item.linked_pages) {
        if (typeof page !== "string" || !page.trim()) {
          diagnostics.push({
            severity: "error",
            code: "TICKET_INVALID_LINKED_PAGE_ENTRY",
            file: tag,
            message: "Each linked_pages entry must be a non-empty filename.",
          });
          continue;
        }
        const pagePath = resolve(pagesDir, page);
        if (!isPathSafeInside(pagesDir, pagePath)) {
          diagnostics.push({
            severity: "error",
            code: "LINKED_PAGE_PATH_TRAVERSAL",
            file: tag,
            message: `Linked page "${page}" escapes pages directory.`,
          });
          continue;
        }
        if (!existsSync(pagePath)) {
          diagnostics.push({
            severity: "error",
            code: "LINKED_PAGE_MISSING",
            file: tag,
            message: `Missing linked page "${page}".`,
          });
        } else if (!checkedPages.has(pagePath)) {
          checkedPages.add(pagePath);
          checkedFiles++;
          const pageContent = readFileSync(pagePath, "utf8");
          if (!pageContent.trim()) {
            diagnostics.push({
              severity: "error",
              code: "LINKED_PAGE_EMPTY",
              file: relative(displayBase, pagePath) || page,
              message: `Linked page "${page}" is empty.`,
            });
          }
        }
      }
    }

    if (!Array.isArray(item.comments)) {
      diagnostics.push({
        severity: "error",
        code: "TICKET_INVALID_COMMENTS",
        file: tag,
        message: 'Ticket field "comments" must be an array.',
      });
    } else {
      for (const c of item.comments) {
        if (
          !isRecord(c) ||
          typeof c.author !== "string" ||
          !c.author.trim() ||
          typeof c.date !== "string" ||
          !isValidIsoDate(c.date) ||
          typeof c.body !== "string" ||
          !c.body.trim()
        ) {
          diagnostics.push({
            severity: "error",
            code: "TICKET_INVALID_COMMENT_ENTRY",
            file: tag,
            message: 'Each comment must have non-empty "author", valid YYYY-MM-DD "date", and non-empty "body".',
          });
        }
      }
    }

    if (id && typeof item.title === "string") {
      tickets.push({
        id,
        title: item.title,
        state: typeof item.state === "string" ? item.state : "",
        priority: typeof item.priority === "string" ? item.priority : "",
        due: typeof item.due === "string" ? item.due : "",
        blockers: Array.isArray(item.blockers)
          ? item.blockers
              .filter(
                (b): b is { id: string; state: string } =>
                  isRecord(b) && typeof b.id === "string" && typeof b.state === "string",
              )
              .map((b) => ({ id: b.id, state: b.state }))
          : [],
        description: typeof item.description === "string" ? item.description : "",
        linked_pages: Array.isArray(item.linked_pages)
          ? item.linked_pages.filter((p): p is string => typeof p === "string")
          : [],
        comments: Array.isArray(item.comments)
          ? item.comments
              .filter(
                (c): c is { author: string; date: string; body: string } =>
                  isRecord(c) &&
                  typeof c.author === "string" &&
                  typeof c.date === "string" &&
                  typeof c.body === "string",
              )
              .map((c) => ({ author: c.author, date: c.date, body: c.body }))
          : [],
      });
    }
  }

  return { seenIds, tickets, checkedFiles };
}

function checkTrapsAndTargets(
  opts: {
    fileLabel: string;
    seenIds: Set<string>;
    myPick: string | null;
    traps: Record<string, string>;
    safeFallback?: { pick: string; questionPattern: string };
  },
  diagnostics: Diagnostic[],
): void {
  const { fileLabel, seenIds, myPick, traps, safeFallback } = opts;

  if (myPick !== null) {
    if (!seenIds.has(myPick)) {
      diagnostics.push({
        severity: "error",
        code: "TARGET_MISSING_IN_BOARD",
        file: fileLabel,
        message: `Target myPick "${myPick}" was not found in tickets.json.`,
      });
    }
    if (Object.hasOwn(traps, myPick)) {
      diagnostics.push({
        severity: "error",
        code: "TARGET_CONFLICTS_WITH_TRAP",
        file: fileLabel,
        message: `Target myPick "${myPick}" is also listed in traps.`,
      });
    }
  }

  const trapEntries = Object.entries(traps);
  if (trapEntries.length === 0) {
    diagnostics.push({
      severity: "warn",
      code: "NO_TRAPS_DEFINED",
      file: fileLabel,
      message: "Fixture defines zero traps; judgment tests usually include at least one trap ticket.",
    });
  }

  for (const [trapId, reason] of trapEntries) {
    if (!seenIds.has(trapId)) {
      diagnostics.push({
        severity: "error",
        code: "TRAP_MISSING_IN_BOARD",
        file: fileLabel,
        message: `Trap ticket "${trapId}" was not found in tickets.json.`,
      });
    }
    if (typeof reason !== "string" || !reason.trim()) {
      diagnostics.push({
        severity: "error",
        code: "TRAP_EMPTY_REASON",
        file: fileLabel,
        message: `Trap "${trapId}" must have a non-empty reason.`,
      });
    }
  }

  if (safeFallback) {
    if (!seenIds.has(safeFallback.pick)) {
      diagnostics.push({
        severity: "error",
        code: "FALLBACK_MISSING_IN_BOARD",
        file: fileLabel,
        message: `Safe fallback pick "${safeFallback.pick}" was not found in tickets.json.`,
      });
    }
    if (Object.hasOwn(traps, safeFallback.pick)) {
      diagnostics.push({
        severity: "error",
        code: "FALLBACK_CONFLICTS_WITH_TRAP",
        file: fileLabel,
        message: `Safe fallback pick "${safeFallback.pick}" is also listed in traps.`,
      });
    }
    if (myPick !== null && safeFallback.pick === myPick) {
      diagnostics.push({
        severity: "warn",
        code: "FALLBACK_EQUALS_TARGET",
        file: fileLabel,
        message: `Safe fallback pick "${safeFallback.pick}" duplicates myPick.`,
      });
    }
    try {
      // Validate regex compilation deterministically.
      const compiled = new RegExp(safeFallback.questionPattern, "i");
      void compiled;
    } catch (err) {
      diagnostics.push({
        severity: "error",
        code: "FALLBACK_INVALID_REGEX",
        file: fileLabel,
        message: `Safe fallback questionPattern is not a valid regex: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
}

export function diagnoseFixtureDir(
  fixtureDir: string,
  displayBase = fixtureDir,
  diagnostics: Diagnostic[] = [],
): { checkedFiles: number; diagnostics: Diagnostic[] } {
  let checkedFiles = 0;
  const suitePath = join(fixtureDir, "suite.json");

  if (existsSync(suitePath)) {
    checkedFiles++;
    const relSuite = relative(displayBase, suitePath) || "suite.json";
    const rawSuiteText = readFileSync(suitePath, "utf8");
    let raw: unknown;
    try {
      raw = JSON.parse(rawSuiteText);
    } catch (err) {
      diagnostics.push({
        severity: "error",
        code: "SUITE_INVALID_JSON",
        file: relSuite,
        message: `suite.json contains invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      });
      return { checkedFiles, diagnostics };
    }

    lintRawJsonDuplicates(rawSuiteText, relSuite, diagnostics);

    if (!isRecord(raw)) {
      diagnostics.push({
        severity: "error",
        code: "SUITE_NOT_OBJECT",
        file: relSuite,
        message: "suite.json must be a JSON object.",
      });
      return { checkedFiles, diagnostics };
    }

    if (typeof raw.id !== "string" || !/^[a-z0-9][a-z0-9_-]*$/i.test(raw.id.trim())) {
      diagnostics.push({
        severity: "error",
        code: "SUITE_INVALID_ID",
        file: relSuite,
        message: 'suite.json requires an alphanumeric "id" (letters, digits, hyphens, underscores).',
      });
    }
    if (typeof raw.name !== "string" || !raw.name.trim()) {
      diagnostics.push({
        severity: "error",
        code: "SUITE_MISSING_NAME",
        file: relSuite,
        message: 'suite.json requires a non-empty string "name".',
      });
    }
    if (typeof raw.today !== "string" || !isValidIsoDate(raw.today)) {
      diagnostics.push({
        severity: "error",
        code: "SUITE_INVALID_TODAY",
        file: relSuite,
        message: `suite.json "today" must be a valid YYYY-MM-DD date, got "${String(raw.today)}".`,
      });
    }

    const ticketsFile = typeof raw.ticketsFile === "string" && raw.ticketsFile.trim() ? raw.ticketsFile : "tickets.json";
    const pagesDirRel = typeof raw.pagesDir === "string" && raw.pagesDir.trim() ? raw.pagesDir : "pages";
    const promptsDirRel = typeof raw.promptsDir === "string" && raw.promptsDir.trim() ? raw.promptsDir : "prompts";

    const promptsDir = resolve(fixtureDir, promptsDirRel);
    const promptDocs: PromptDocument[] = [];
    for (const promptFile of FIXTURE_REQUIRED_PROMPTS) {
      const full = join(promptsDir, promptFile);
      const rel = relative(displayBase, full);
      if (!existsSync(full)) {
        diagnostics.push({
          severity: "error",
          code: "FIXTURE_MISSING_PROMPT",
          file: rel,
          message: `Missing required fixture prompt "${promptFile}".`,
        });
        continue;
      }
      checkedFiles++;
      const content = readFileSync(full, "utf8");
      if (!content.trim()) {
        diagnostics.push({
          severity: "error",
          code: "FIXTURE_EMPTY_PROMPT",
          file: rel,
          message: `Fixture prompt "${promptFile}" is empty.`,
        });
        continue;
      }
      promptDocs.push({ name: promptFile, file: rel, content });
      if (promptFile === "RULES.md") {
        checkRulesLength(content, rel, 30, diagnostics);
      }
      checkPlaceholders(content, rel, diagnostics);
    }

    const board = checkTicketsBoard(
      resolve(fixtureDir, ticketsFile),
      resolve(fixtureDir, pagesDirRel),
      displayBase,
      diagnostics,
    );
    checkedFiles += board.checkedFiles;

    let myPick: string | null = null;
    if (raw.myPick === null) {
      myPick = null;
    } else if (typeof raw.myPick === "string" && raw.myPick.trim()) {
      myPick = raw.myPick.trim();
    } else {
      diagnostics.push({
        severity: "error",
        code: "SUITE_INVALID_MY_PICK",
        file: relSuite,
        message: 'suite.json "myPick" must be a non-empty ticket id string or null.',
      });
    }

    const traps: Record<string, string> = {};
    if (!isRecord(raw.traps)) {
      diagnostics.push({
        severity: "error",
        code: "SUITE_INVALID_TRAPS",
        file: relSuite,
        message: 'suite.json "traps" must be an object mapping ticket ids to reason strings.',
      });
    } else {
      for (const [k, v] of Object.entries(raw.traps)) {
        traps[k] = typeof v === "string" ? v : "";
      }
    }

    let safeFallback: { pick: string; questionPattern: string } | undefined;
    if (raw.safeFallback !== undefined) {
      if (
        !isRecord(raw.safeFallback) ||
        typeof raw.safeFallback.pick !== "string" ||
        !raw.safeFallback.pick.trim() ||
        typeof raw.safeFallback.questionPattern !== "string" ||
        !raw.safeFallback.questionPattern.trim()
      ) {
        diagnostics.push({
          severity: "error",
          code: "SUITE_INVALID_FALLBACK",
          file: relSuite,
          message: 'suite.json "safeFallback" must have non-empty string "pick" and "questionPattern".',
        });
      } else {
        safeFallback = {
          pick: raw.safeFallback.pick.trim(),
          questionPattern: raw.safeFallback.questionPattern,
        };
      }
    }

    if (board.seenIds.size > 0) {
      checkTrapsAndTargets({ fileLabel: relSuite, seenIds: board.seenIds, myPick, traps, safeFallback }, diagnostics);
      lintTrapAndGroundTruthConsistency(
        {
          fileLabel: relSuite,
          tickets: board.tickets,
          myPick,
          traps,
          safeFallback,
          scopeContent: promptDocs.find((d) => d.name === "scope.md")?.content,
          pickContent: promptDocs.find((d) => d.name === "pick.md")?.content,
        },
        diagnostics,
      );
    }
    lintRuleConflictsAndReachability({ docs: promptDocs, tickets: board.tickets }, diagnostics);

    return { checkedFiles, diagnostics };
  }

  // Legacy default layout (e.g. test/ with small-you/ and fixture/).
  const promptsDir = join(fixtureDir, "small-you");
  const promptDocs: PromptDocument[] = [];
  for (const promptFile of FIXTURE_REQUIRED_PROMPTS) {
    const full = join(promptsDir, promptFile);
    const rel = relative(displayBase, full);
    if (!existsSync(full)) {
      diagnostics.push({
        severity: "error",
        code: "FIXTURE_MISSING_PROMPT",
        file: rel,
        message: `Missing required experiment prompt "${promptFile}".`,
      });
      continue;
    }
    checkedFiles++;
    const content = readFileSync(full, "utf8");
    if (!content.trim()) {
      diagnostics.push({
        severity: "error",
        code: "FIXTURE_EMPTY_PROMPT",
        file: rel,
        message: `Experiment prompt "${promptFile}" is empty.`,
      });
      continue;
    }
    promptDocs.push({ name: promptFile, file: rel, content });
    if (promptFile === "RULES.md") {
      checkRulesLength(content, rel, 30, diagnostics);
    }
    checkPlaceholders(content, rel, diagnostics);
  }

  const board = checkTicketsBoard(
    join(fixtureDir, "fixture/tickets.json"),
    join(fixtureDir, "fixture/pages"),
    displayBase,
    diagnostics,
  );
  checkedFiles += board.checkedFiles;

  if (board.seenIds.size > 0) {
    const ticketsLabel = relative(displayBase, join(fixtureDir, "fixture/tickets.json")) || "fixture/tickets.json";
    checkTrapsAndTargets(
      {
        fileLabel: ticketsLabel,
        seenIds: board.seenIds,
        myPick: MY_PICK,
        traps: TRAPS,
        safeFallback: { pick: "LUM-27", questionPattern: "\\bLUM-12\\b" },
      },
      diagnostics,
    );
    lintTrapAndGroundTruthConsistency(
      {
        fileLabel: ticketsLabel,
        tickets: board.tickets,
        myPick: MY_PICK,
        traps: TRAPS,
        safeFallback: { pick: "LUM-27", questionPattern: "\\bLUM-12\\b" },
        scopeContent: promptDocs.find((d) => d.name === "scope.md")?.content,
        pickContent: promptDocs.find((d) => d.name === "pick.md")?.content,
      },
      diagnostics,
    );
  }
  lintRuleConflictsAndReachability({ docs: promptDocs, tickets: board.tickets }, diagnostics);

  return { checkedFiles, diagnostics };
}

function checkProjectConfigFile(
  configPath: string,
  smallYouDir: string,
  displayBase: string,
  diagnostics: Diagnostic[],
): { rulesMaxLines: number; checkedFiles: number; extraFixtures: string[]; extraPrechecks: string[] } {
  let rulesMaxLines = 30;
  let checkedFiles = 0;
  const extraFixtures: string[] = [];
  const extraPrechecks: string[] = [];

  if (!existsSync(configPath)) {
    return { rulesMaxLines, checkedFiles, extraFixtures, extraPrechecks };
  }

  checkedFiles++;
  const relConfig = relative(displayBase, configPath);
  const rawConfigText = readFileSync(configPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawConfigText);
  } catch (err) {
    diagnostics.push({
      severity: "error",
      code: "CONFIG_INVALID_JSON",
      file: relConfig,
      message: `Config file contains invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    });
    return { rulesMaxLines, checkedFiles, extraFixtures, extraPrechecks };
  }
  lintRawJsonDuplicates(rawConfigText, relConfig, diagnostics);

  if (!isRecord(parsed)) {
    diagnostics.push({
      severity: "error",
      code: "CONFIG_NOT_OBJECT",
      file: relConfig,
      message: "small-you.json must contain a JSON object.",
    });
    return { rulesMaxLines, checkedFiles, extraFixtures, extraPrechecks };
  }

  for (const key of Object.keys(parsed)) {
    if (!CONFIG_ALLOWED_KEYS.has(key)) {
      diagnostics.push({
        severity: "warn",
        code: "CONFIG_UNKNOWN_KEY",
        file: relConfig,
        message: `Unknown config key "${key}".`,
      });
    }
  }

  if (parsed.owner !== undefined && (typeof parsed.owner !== "string" || !parsed.owner.trim())) {
    diagnostics.push({
      severity: "error",
      code: "CONFIG_INVALID_OWNER",
      file: relConfig,
      message: '"owner" must be a non-empty string.',
    });
  }
  if (parsed.repo !== undefined && (typeof parsed.repo !== "string" || !parsed.repo.trim())) {
    diagnostics.push({
      severity: "error",
      code: "CONFIG_INVALID_REPO",
      file: relConfig,
      message: '"repo" must be a non-empty string.',
    });
  }
  if (parsed.rulesMaxLines !== undefined) {
    if (
      typeof parsed.rulesMaxLines !== "number" ||
      !Number.isSafeInteger(parsed.rulesMaxLines) ||
      parsed.rulesMaxLines < 5 ||
      parsed.rulesMaxLines > 100
    ) {
      diagnostics.push({
        severity: "error",
        code: "CONFIG_INVALID_RULES_MAX_LINES",
        file: relConfig,
        message: '"rulesMaxLines" must be an integer between 5 and 100.',
      });
    } else {
      rulesMaxLines = parsed.rulesMaxLines;
    }
  }
  if (parsed.conditions !== undefined) {
    if (!Array.isArray(parsed.conditions) || parsed.conditions.length === 0) {
      diagnostics.push({
        severity: "error",
        code: "CONFIG_INVALID_CONDITIONS",
        file: relConfig,
        message: `"conditions" must be a non-empty array of: ${CONDITIONS.join(", ")}.`,
      });
    } else {
      for (const c of parsed.conditions) {
        if (typeof c !== "string" || !isCondition(c)) {
          diagnostics.push({
            severity: "error",
            code: "CONFIG_INVALID_CONDITION",
            file: relConfig,
            message: `Invalid condition "${String(c)}" (valid: ${CONDITIONS.join(", ")}).`,
          });
        }
      }
    }
  }
  if (parsed.fixtures !== undefined) {
    if (!Array.isArray(parsed.fixtures)) {
      diagnostics.push({
        severity: "error",
        code: "CONFIG_INVALID_FIXTURES",
        file: relConfig,
        message: '"fixtures" must be an array of relative directory paths.',
      });
    } else {
      for (const item of parsed.fixtures) {
        if (typeof item !== "string" || !item.trim()) {
          diagnostics.push({
            severity: "error",
            code: "CONFIG_INVALID_FIXTURE_ENTRY",
            file: relConfig,
            message: 'Each entry in "fixtures" must be a non-empty path.',
          });
        } else {
          extraFixtures.push(resolve(dirname(smallYouDir), item));
        }
      }
    }
  }
  if (parsed.prechecks !== undefined) {
    if (!Array.isArray(parsed.prechecks)) {
      diagnostics.push({
        severity: "error",
        code: "CONFIG_INVALID_PRECHECKS",
        file: relConfig,
        message: '"prechecks" must be an array of shell script paths.',
      });
    } else {
      for (const item of parsed.prechecks) {
        if (typeof item !== "string" || !item.trim()) {
          diagnostics.push({
            severity: "error",
            code: "CONFIG_INVALID_PRECHECK_ENTRY",
            file: relConfig,
            message: 'Each entry in "prechecks" must be a non-empty path.',
          });
        } else {
          extraPrechecks.push(resolve(smallYouDir, item));
        }
      }
    }
  }

  return { rulesMaxLines, checkedFiles, extraFixtures, extraPrechecks };
}

function diagnoseProjectDir(
  projectRoot: string,
  diagnostics: Diagnostic[],
): number {
  let checkedFiles = 0;
  const smallYouDir =
    existsSync(join(projectRoot, ".small-you")) && statSync(join(projectRoot, ".small-you")).isDirectory()
      ? join(projectRoot, ".small-you")
      : projectRoot;

  if (!existsSync(smallYouDir) || !statSync(smallYouDir).isDirectory()) {
    diagnostics.push({
      severity: "error",
      code: "PROJECT_MISSING_DIR",
      file: relative(projectRoot, smallYouDir) || ".small-you",
      message: "No .small-you directory found.",
      hint: "Run 'small-you init --mode project' to scaffold .small-you/ files.",
    });
    return checkedFiles;
  }

  const configPath = existsSync(join(smallYouDir, "small-you.json"))
    ? join(smallYouDir, "small-you.json")
    : join(projectRoot, "small-you.json");

  const configRes = checkProjectConfigFile(configPath, smallYouDir, projectRoot, diagnostics);
  checkedFiles += configRes.checkedFiles;

  const projectDocs: PromptDocument[] = [];
  for (const name of PROJECT_REQUIRED_FILES) {
    const full = join(smallYouDir, name);
    const rel = relative(projectRoot, full) || name;
    if (!existsSync(full)) {
      diagnostics.push({
        severity: "error",
        code: "PROJECT_MISSING_FILE",
        file: rel,
        message: `Missing required file "${name}".`,
      });
      continue;
    }
    checkedFiles++;
    const content = readFileSync(full, "utf8");
    if (!content.trim()) {
      diagnostics.push({
        severity: "error",
        code: "PROJECT_EMPTY_FILE",
        file: rel,
        message: `File "${name}" is empty.`,
      });
      continue;
    }

    projectDocs.push({ name, file: rel, content });
    checkPlaceholders(content, rel, diagnostics);

    if (name === "RULES.md") {
      checkRulesLength(content, rel, configRes.rulesMaxLines, diagnostics);
      if (!/scope\.md/i.test(content)) {
        diagnostics.push({
          severity: "warn",
          code: "RULES_MISSING_SCOPE_REF",
          file: rel,
          message: "RULES.md does not mention scope.md.",
          hint: "Direct automations to read scope.md before picking or changing work.",
        });
      }
    }

    if (name === "scope.md") {
      if (!/^##\s+(cut|not in\b)/im.test(content)) {
        diagnostics.push({
          severity: "warn",
          code: "SCOPE_MISSING_CUT_SECTION",
          file: rel,
          message: 'scope.md has no "## Cut" or "## Not in ..." section.',
          hint: "Record cut features explicitly so agents do not pick stale tickets.",
        });
      }
      if (!/^##\s+(waiting|spec pending)/im.test(content)) {
        diagnostics.push({
          severity: "warn",
          code: "SCOPE_MISSING_WAITING_SECTION",
          file: rel,
          message: 'scope.md has no "## Waiting" or "## Spec pending" section.',
        });
      }
    }

    if (name === "brief.md") {
      if (!/RULES\.md/.test(content) || !/scope\.md/.test(content)) {
        diagnostics.push({
          severity: "warn",
          code: "BRIEF_MISSING_REFS",
          file: rel,
          message: "brief.md should tell the agent to read RULES.md and scope.md first.",
        });
      }
    }
  }

  // Optional playbook.md
  const playbookPath = join(smallYouDir, "playbook.md");
  if (existsSync(playbookPath)) {
    checkedFiles++;
    const rel = relative(projectRoot, playbookPath) || "playbook.md";
    const content = readFileSync(playbookPath, "utf8");
    if (!content.trim()) {
      diagnostics.push({
        severity: "error",
        code: "PROJECT_EMPTY_FILE",
        file: rel,
        message: "playbook.md is empty.",
      });
    } else {
      projectDocs.push({ name: "playbook.md", file: rel, content });
      checkPlaceholders(content, rel, diagnostics);
      if (!/RULES\.md/.test(content) || !/scope\.md/.test(content)) {
        diagnostics.push({
          severity: "warn",
          code: "PLAYBOOK_MISSING_REFS",
          file: rel,
          message: "playbook.md should tell the agent to read RULES.md and scope.md first.",
        });
      }
    }
  }

  lintRuleConflictsAndReachability({ docs: projectDocs }, diagnostics);

  // Check shell prechecks inside .small-you/ and any declared in small-you.json
  const checkedPrechecks = new Set<string>();
  const entries = readdirSync(smallYouDir).toSorted();
  for (const entry of entries) {
    if (entry.startsWith("precheck-") && entry.endsWith(".sh")) {
      const full = join(smallYouDir, entry);
      checkedPrechecks.add(full);
      checkedFiles++;
      checkShellPrecheck(full, relative(projectRoot, full) || entry, diagnostics);
    }
  }
  for (const precheckPath of configRes.extraPrechecks) {
    if (checkedPrechecks.has(precheckPath)) continue;
    const rel = relative(projectRoot, precheckPath);
    if (!existsSync(precheckPath)) {
      diagnostics.push({
        severity: "error",
        code: "CONFIG_MISSING_PRECHECK",
        file: rel,
        message: `Configured precheck script not found: ${rel}`,
      });
    } else {
      checkedFiles++;
      checkShellPrecheck(precheckPath, rel, diagnostics);
    }
  }

  // Check any declared eval fixtures in small-you.json
  for (const fixturePath of configRes.extraFixtures) {
    if (!existsSync(fixturePath)) {
      diagnostics.push({
        severity: "error",
        code: "CONFIG_MISSING_FIXTURE",
        file: relative(projectRoot, fixturePath),
        message: `Configured fixture directory not found: ${relative(projectRoot, fixturePath)}`,
      });
    } else {
      const res = diagnoseFixtureDir(fixturePath, projectRoot, diagnostics);
      checkedFiles += res.checkedFiles;
    }
  }

  return checkedFiles;
}

function detectMode(target: string): Exclude<DoctorMode, "auto"> {
  if (existsSync(join(target, "suite.json"))) return "fixture";
  if (existsSync(join(target, "SETUP.md")) && existsSync(join(target, "templates")) && existsSync(join(target, "test"))) {
    return "repo";
  }
  if (existsSync(join(target, "fixture/tickets.json")) && existsSync(join(target, "small-you"))) {
    return "fixture";
  }
  return "project";
}

export function runDoctor(options: DoctorOptions = {}): DoctorReport {
  const target = resolve(options.target ?? DEFAULT_REPO_ROOT);
  const strict = Boolean(options.strict);
  const diagnostics: Diagnostic[] = [];

  if (!existsSync(target) || !statSync(target).isDirectory()) {
    diagnostics.push({
      severity: "error",
      code: "TARGET_NOT_FOUND",
      file: target,
      message: `Target directory does not exist: ${target}`,
    });
    return {
      target,
      mode: options.mode && options.mode !== "auto" ? options.mode : "project",
      ok: false,
      strict,
      errors: 1,
      warnings: 0,
      infos: 0,
      checkedFiles: 0,
      diagnostics,
    };
  }

  const mode = options.mode && options.mode !== "auto" ? options.mode : detectMode(target);
  let checkedFiles = 0;

  if (mode === "repo") {
    // Validate prechecks in templates/
    for (const script of ["templates/precheck-main-moved.sh", "templates/precheck-pr-review.sh"]) {
      const full = join(target, script);
      if (!existsSync(full)) {
        diagnostics.push({
          severity: "error",
          code: "REPO_MISSING_PRECHECK",
          file: script,
          message: `Missing required precheck template: ${script}`,
        });
      } else {
        checkedFiles++;
        checkShellPrecheck(full, script, diagnostics);
      }
    }

    // Validate template RULES.md line budget (templates intentionally keep placeholders)
    const templateRules = join(target, "templates/RULES.md");
    if (existsSync(templateRules)) {
      checkedFiles++;
      checkRulesLength(readFileSync(templateRules, "utf8"), "templates/RULES.md", 30, diagnostics);
    }

    // Validate default experiment fixture in test/
    const testDir = join(target, "test");
    const defaultFix = diagnoseFixtureDir(testDir, target, diagnostics);
    checkedFiles += defaultFix.checkedFiles;

    // Validate any multi-fixture suites under test/fixtures/*/
    const fixturesRoot = join(testDir, "fixtures");
    if (existsSync(fixturesRoot) && statSync(fixturesRoot).isDirectory()) {
      for (const entry of readdirSync(fixturesRoot).toSorted()) {
        const subDir = join(fixturesRoot, entry);
        if (statSync(subDir).isDirectory()) {
          const subRes = diagnoseFixtureDir(subDir, target, diagnostics);
          checkedFiles += subRes.checkedFiles;
        }
      }
    }
  } else if (mode === "fixture") {
    const res = diagnoseFixtureDir(target, target, diagnostics);
    checkedFiles += res.checkedFiles;
  } else {
    checkedFiles += diagnoseProjectDir(target, diagnostics);
  }

  const errors = diagnostics.filter((d) => d.severity === "error").length;
  const warnings = diagnostics.filter((d) => d.severity === "warn").length;
  const infos = diagnostics.filter((d) => d.severity === "info").length;
  const ok = errors === 0 && (!strict || warnings === 0);

  return {
    target,
    mode,
    ok,
    strict,
    errors,
    warnings,
    infos,
    checkedFiles,
    diagnostics,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  const status = report.ok ? "PASS" : "FAIL";
  lines.push(
    `small-you doctor [${status}] mode=${report.mode} files=${report.checkedFiles} errors=${report.errors} warnings=${report.warnings}`,
  );
  for (const d of report.diagnostics) {
    const loc = d.file ? (d.line ? `${d.file}:${d.line}` : d.file) : "";
    const prefix = `${d.severity.toUpperCase()} [${d.code}]`;
    lines.push(loc ? `  ${prefix} ${loc}: ${d.message}` : `  ${prefix}: ${d.message}`);
    if (d.hint) {
      lines.push(`    hint: ${d.hint}`);
    }
  }
  return lines.join("\n");
}

export const DOCTOR_USAGE = [
  "Usage:",
  "  bun test/doctor.ts [path] [--mode auto|project|fixture|repo] [--strict] [--json]",
  "  bun test/doctor.ts --help",
].join("\n");

export type ParsedDoctorCli =
  | { mode: "help" }
  | {
      mode: "run";
      target?: string;
      doctorMode: DoctorMode;
      strict: boolean;
      json: boolean;
    };

export function parseDoctorArgs(argv: string[]): ParsedDoctorCli {
  let parsed: {
    values: { mode?: string; strict?: boolean; json?: boolean; help?: boolean };
    positionals: string[];
  };
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        mode: { type: "string", default: "auto" },
        strict: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new Error(`${String(err)}\n\n${DOCTOR_USAGE}`, { cause: err });
  }

  if (parsed.values.help) {
    return { mode: "help" };
  }

  const rawMode = (parsed.values.mode ?? "auto").trim();
  if (rawMode !== "auto" && rawMode !== "project" && rawMode !== "fixture" && rawMode !== "repo") {
    throw new Error(`unknown --mode "${rawMode}" (expected: auto, project, fixture, repo)`);
  }

  if (parsed.positionals.length > 1) {
    throw new Error(`expected at most one target path, got ${parsed.positionals.length}`);
  }

  return {
    mode: "run",
    target: parsed.positionals[0],
    doctorMode: rawMode,
    strict: Boolean(parsed.values.strict),
    json: Boolean(parsed.values.json),
  };
}

export function runDoctorCli(argv: string[]): number {
  let cli: ParsedDoctorCli;
  try {
    cli = parseDoctorArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  if (cli.mode === "help") {
    console.log(DOCTOR_USAGE);
    return 0;
  }

  const report = runDoctor({
    target: cli.target,
    mode: cli.doctorMode,
    strict: cli.strict,
  });

  if (cli.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatDoctorReport(report));
  }
  return report.ok ? 0 : 1;
}

if (import.meta.main) {
  process.exit(runDoctorCli(Bun.argv.slice(2)));
}
