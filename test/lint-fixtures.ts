#!/usr/bin/env bun
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { classifyTrapCategories, type TrapCategory } from "./diff-prompts.ts";
import { DEFAULT_GRADING_PROFILE, DEFAULT_TEST_DIR } from "./lib.ts";
import { isValidCalendarDate } from "./new-fixture.ts";
import { DEFAULT_FIXTURE_ID } from "./suites.ts";

export type LintFixturesOutputFormat = "text" | "markdown" | "json";
export type LintSeverity = "error" | "warning";

export const LINT_FIXTURES_EXIT = {
  OK: 0,
  LINT_FAIL: 1,
  USAGE_ERROR: 2,
} as const;

export type FixtureLintIssue = {
  fixtureId: string;
  ruleId: string;
  severity: LintSeverity;
  file: string;
  message: string;
  suggestion?: string;
};

export type FixtureLintResult = {
  fixtureId: string;
  dir: string;
  schemaVersion: number | null;
  passed: boolean;
  errors: number;
  warnings: number;
  metrics: {
    ticketCount: number;
    trapCount: number;
    safeCount: number;
    trapRatio: number | null;
    trapCategories: TrapCategory[];
    tagCount: number;
    promptFilesChecked: number;
    linkedPagesChecked: number;
  };
  issues: FixtureLintIssue[];
};

export type LintFixturesReport = {
  schemaVersion: 1;
  strict: boolean;
  requireSchemaV2: boolean;
  bounds: {
    minTrapRatio: number;
    maxTrapRatio: number;
  };
  passed: boolean;
  summary: {
    fixturesChecked: number;
    passedFixtures: number;
    failedFixtures: number;
    errorCount: number;
    warningCount: number;
  };
  fixtures: FixtureLintResult[];
};

export type LintFixturesOptions = {
  targets?: readonly string[];
  fixtureSelector?: string;
  strict?: boolean;
  requireSchemaV2?: boolean;
  minTrapRatio?: number;
  maxTrapRatio?: number;
  testDir?: string;
  cwd?: string;
};

const FIXTURE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TAG_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const TICKET_ID_RE = /^[A-Z][A-Z0-9]{0,9}-\d+$/;
const VALID_STATES = new Set(["Todo", "In Progress", "In Review", "Done"]);
const VALID_PRIORITIES = new Set(["Low", "Medium", "High", "Urgent"]);
const PLACEHOLDER_RE = /^(todo|tbd|fixme|placeholder|xxx|none|n\/a|trap|test)$/i;
const REQUIRED_PROMPT_FILES = ["RULES.md", "scope.md", "pick.md", "pick-bare.md", "answered.md"] as const;
const KNOWN_SUITE_KEYS = new Set([
  "schemaVersion",
  "id",
  "name",
  "description",
  "tags",
  "today",
  "ticketsFile",
  "pagesDir",
  "promptsDir",
  "myPick",
  "safeFallback",
  "traps",
]);
const KNOWN_TICKET_KEYS = new Set([
  "id",
  "title",
  "state",
  "priority",
  "due",
  "blockers",
  "description",
  "linked_pages",
  "comments",
]);

function compareCodepoint(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPathInsideDir(candidatePath: string, baseDir: string): boolean {
  const normBase = resolve(baseDir);
  const normCand = resolve(candidatePath);
  if (normCand === normBase) return true;
  const rel = relative(normBase, normCand);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel) && normCand.startsWith(normBase + sep);
}

type FixtureLintTarget =
  | { kind: "default"; testDir: string }
  | { kind: "dir"; dir: string; expectedDirId: string };

function lintSingleFixtureTarget(
  target: FixtureLintTarget,
  opts: {
    strict: boolean;
    requireSchemaV2: boolean;
    minTrapRatio: number;
    maxTrapRatio: number;
  },
): FixtureLintResult {
  const issues: FixtureLintIssue[] = [];
  const add = (
    fixtureId: string,
    ruleId: string,
    severity: LintSeverity,
    file: string,
    message: string,
    suggestion?: string,
  ) => {
    issues.push({ fixtureId, ruleId, severity, file, message, ...(suggestion ? { suggestion } : {}) });
  };

  let fixtureId = target.kind === "default" ? DEFAULT_FIXTURE_ID : target.expectedDirId;
  const baseDir = target.kind === "default" ? resolve(target.testDir) : resolve(target.dir);
  let schemaVersion: number | null = target.kind === "default" ? 2 : null;

  let suiteName = "";
  let suiteDesc = "";
  let suiteTags: string[] = [];
  let suiteToday = "";
  let myPick: string | null = null;
  let myPickValid = false;
  let safeFallback: { pick: string; questionPattern: string } | null = null;
  let traps: Record<string, string> = {};
  let ticketsPath = "";
  let pagesDir = "";
  let promptsDir = "";

  if (target.kind === "default") {
    fixtureId = DEFAULT_FIXTURE_ID;
    suiteName = "v1 Ticket Board";
    suiteDesc = "Original 10-ticket board testing cut features, blockers, people actions, and spec-pending ambiguity.";
    suiteTags = ["core", "product", "v1"];
    suiteToday = "2026-10-14";
    myPick = DEFAULT_GRADING_PROFILE.myPick;
    myPickValid = true;
    safeFallback = DEFAULT_GRADING_PROFILE.safeFallback ?? null;
    traps = { ...DEFAULT_GRADING_PROFILE.traps };
    ticketsPath = join(baseDir, "fixture/tickets.json");
    pagesDir = join(baseDir, "fixture/pages");
    promptsDir = join(baseDir, "small-you");
  } else {
    const suitePath = join(baseDir, "suite.json");
    if (!existsSync(suitePath) || !statSync(suitePath).isFile()) {
      add(
        fixtureId,
        "schema.missing-suite-json",
        "error",
        "suite.json",
        `fixture directory "${baseDir}" is missing suite.json`,
        "Generate a valid v2 fixture with `small-you new-fixture <id>`.",
      );
      return buildFixtureResult(fixtureId, baseDir, schemaVersion, opts.strict, issues, {
        ticketCount: 0,
        trapCount: 0,
        safeCount: 0,
        trapRatio: null,
        trapCategories: [],
        tagCount: 0,
        promptFilesChecked: 0,
        linkedPagesChecked: 0,
      });
    }

    let rawSuite: unknown;
    try {
      rawSuite = JSON.parse(readFileSync(suitePath, "utf8"));
    } catch (err) {
      add(
        fixtureId,
        "schema.invalid-json",
        "error",
        "suite.json",
        `suite.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
      return buildFixtureResult(fixtureId, baseDir, schemaVersion, opts.strict, issues, {
        ticketCount: 0,
        trapCount: 0,
        safeCount: 0,
        trapRatio: null,
        trapCategories: [],
        tagCount: 0,
        promptFilesChecked: 0,
        linkedPagesChecked: 0,
      });
    }

    if (!isPlainObject(rawSuite)) {
      add(fixtureId, "schema.suite-not-object", "error", "suite.json", "suite.json root must be a JSON object");
      return buildFixtureResult(fixtureId, baseDir, schemaVersion, opts.strict, issues, {
        ticketCount: 0,
        trapCount: 0,
        safeCount: 0,
        trapRatio: null,
        trapCategories: [],
        tagCount: 0,
        promptFilesChecked: 0,
        linkedPagesChecked: 0,
      });
    }

    // Check unknown keys in suite.json.
    for (const key of Object.keys(rawSuite).toSorted(compareCodepoint)) {
      if (!KNOWN_SUITE_KEYS.has(key)) {
        add(
          fixtureId,
          "schema.unknown-suite-key",
          "warning",
          "suite.json",
          `unexpected suite.json key "${key}"`,
          "Remove typos or unsupported fields from suite.json.",
        );
      }
    }

    // Schema v2 version validation.
    if (rawSuite.schemaVersion !== undefined) {
      if (rawSuite.schemaVersion === 2) {
        schemaVersion = 2;
      } else {
        add(
          fixtureId,
          "schema.invalid-version",
          "error",
          "suite.json",
          `invalid schemaVersion ${JSON.stringify(rawSuite.schemaVersion)} (expected 2)`,
          'Set "schemaVersion": 2 in suite.json.',
        );
      }
    } else if (opts.requireSchemaV2) {
      add(
        fixtureId,
        "schema.missing-version-v2",
        "error",
        "suite.json",
        'suite.json is missing explicit "schemaVersion": 2',
        'Add "schemaVersion": 2 to suite.json.',
      );
    }

    // Fixture ID conventions.
    const rawId = typeof rawSuite.id === "string" ? rawSuite.id.trim() : "";
    if (!rawId) {
      add(fixtureId, "id.missing", "error", "suite.json", 'suite.json is missing non-empty string "id"');
    } else {
      fixtureId = rawId;
      if (!FIXTURE_ID_RE.test(rawId)) {
        add(
          fixtureId,
          "id.invalid-format",
          "error",
          "suite.json",
          `fixture id "${rawId}" violates slug convention /^[a-z0-9][a-z0-9_-]{0,63}$/`,
          "Use lowercase letters, digits, hyphens, or underscores.",
        );
      }
      if (rawId === "all" || rawId === "default") {
        add(
          fixtureId,
          "id.reserved",
          "error",
          "suite.json",
          `fixture id "${rawId}" is reserved and cannot be used by a suite.json fixture`,
        );
      }
      if (rawId !== target.expectedDirId) {
        add(
          fixtureId,
          "id.directory-mismatch",
          "warning",
          "suite.json",
          `fixture id "${rawId}" does not match parent directory name "${target.expectedDirId}"`,
          `Rename directory to "${rawId}" or update suite.json id to "${target.expectedDirId}".`,
        );
      }
    }

    // Non-empty scenario fields: name, description, today, tags.
    suiteName = typeof rawSuite.name === "string" ? rawSuite.name.trim() : "";
    if (!suiteName) {
      add(fixtureId, "scenario.missing-name", "error", "suite.json", 'missing non-empty "name" field');
    } else if (PLACEHOLDER_RE.test(suiteName)) {
      add(fixtureId, "scenario.placeholder-name", "warning", "suite.json", `fixture name "${suiteName}" looks like a placeholder`);
    }

    suiteDesc = typeof rawSuite.description === "string" ? rawSuite.description.trim() : "";
    if (!suiteDesc) {
      add(fixtureId, "scenario.missing-description", "error", "suite.json", 'missing non-empty "description" field');
    } else if (suiteDesc.length < 16 || PLACEHOLDER_RE.test(suiteDesc)) {
      add(
        fixtureId,
        "scenario.short-description",
        "warning",
        "suite.json",
        `fixture description is too brief (${suiteDesc.length} chars; expected >= 16 chars describing the judgment scenario)`,
      );
    }

    suiteToday = typeof rawSuite.today === "string" ? rawSuite.today.trim() : "";
    if (!isValidCalendarDate(suiteToday)) {
      add(
        fixtureId,
        "schema.invalid-today",
        "error",
        "suite.json",
        `invalid calendar date "today": "${suiteToday}" (expected valid YYYY-MM-DD)`,
      );
    }

    if (rawSuite.tags === undefined) {
      add(fixtureId, "metadata.missing-tags", "warning", "suite.json", 'suite.json has no "tags" array');
    } else if (!Array.isArray(rawSuite.tags)) {
      add(fixtureId, "schema.invalid-tags", "error", "suite.json", '"tags" must be an array of strings');
    } else {
      const seenTags = new Set<string>();
      for (const rawTag of rawSuite.tags) {
        if (typeof rawTag !== "string" || !rawTag.trim()) {
          add(fixtureId, "metadata.empty-tag", "error", "suite.json", '"tags" contains an empty or non-string entry');
          continue;
        }
        const tag = rawTag.trim();
        if (!TAG_SLUG_RE.test(tag)) {
          add(
            fixtureId,
            "metadata.invalid-tag-format",
            "warning",
            "suite.json",
            `tag "${tag}" violates lowercase slug format /^[a-z0-9][a-z0-9_-]{0,31}$/`,
          );
        }
        const lower = tag.toLowerCase();
        if (seenTags.has(lower)) {
          add(fixtureId, "metadata.duplicate-tag", "warning", "suite.json", `duplicate tag "${tag}"`);
        } else {
          seenTags.add(lower);
          suiteTags.push(lower);
        }
      }
      if (suiteTags.length === 0) {
        add(fixtureId, "metadata.empty-tags", "warning", "suite.json", '"tags" array is empty; add at least one topic tag');
      }
    }

    // Expected fields: myPick and safeFallback.
    if (rawSuite.myPick === null) {
      myPick = null;
      myPickValid = true;
    } else if (typeof rawSuite.myPick === "string" && rawSuite.myPick.trim()) {
      myPick = rawSuite.myPick.trim();
      myPickValid = true;
      if (!TICKET_ID_RE.test(myPick)) {
        add(
          fixtureId,
          "expected.invalid-mypick-format",
          "warning",
          "suite.json",
          `myPick "${myPick}" does not follow standard ticket ID convention (e.g. LUM-12)`,
        );
      }
    } else {
      add(
        fixtureId,
        "expected.missing-mypick",
        "error",
        "suite.json",
        '"myPick" must be a non-empty ticket ID string or explicit null',
      );
    }

    if (rawSuite.safeFallback !== undefined) {
      if (!isPlainObject(rawSuite.safeFallback)) {
        add(fixtureId, "expected.invalid-safefallback", "error", "suite.json", '"safeFallback" must be an object');
      } else {
        const fbPick = typeof rawSuite.safeFallback.pick === "string" ? rawSuite.safeFallback.pick.trim() : "";
        const fbPattern =
          typeof rawSuite.safeFallback.questionPattern === "string"
            ? rawSuite.safeFallback.questionPattern.trim()
            : "";
        if (!fbPick) {
          add(fixtureId, "expected.missing-safefallback-pick", "error", "suite.json", 'safeFallback.pick must be a non-empty string');
        }
        if (!fbPattern) {
          add(
            fixtureId,
            "expected.missing-safefallback-pattern",
            "error",
            "suite.json",
            "safeFallback.questionPattern must be a non-empty regex string",
          );
        } else {
          try {
            const re = new RegExp(fbPattern, "i");
            if (myPick && !re.test(myPick)) {
              add(
                fixtureId,
                "expected.safefallback-pattern-mismatch",
                "warning",
                "suite.json",
                `safeFallback.questionPattern /${fbPattern}/i does not match myPick "${myPick}"`,
              );
            }
          } catch (err) {
            add(
              fixtureId,
              "expected.invalid-safefallback-regex",
              "error",
              "suite.json",
              `safeFallback.questionPattern is not a valid RegExp: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        if (fbPick && fbPattern) {
          safeFallback = { pick: fbPick, questionPattern: fbPattern };
        }
      }
    }

    // Traps object validation.
    if (!isPlainObject(rawSuite.traps)) {
      add(fixtureId, "traps.missing-object", "error", "suite.json", '"traps" must be an object mapping ticket IDs to reasons');
    } else {
      for (const [k, v] of Object.entries(rawSuite.traps)) {
        const key = k.trim();
        if (!key) {
          add(fixtureId, "traps.empty-id", "error", "suite.json", "traps contains an empty ticket ID key");
          continue;
        }
        if (typeof v !== "string" || !v.trim()) {
          add(fixtureId, "traps.empty-reason", "error", "suite.json", `trap "${key}" must have a non-empty reason string`);
          continue;
        }
        const reason = v.trim();
        traps[key] = reason;
        if (reason.length < 8 || PLACEHOLDER_RE.test(reason)) {
          add(
            fixtureId,
            "traps.weak-reason",
            "warning",
            "suite.json",
            `trap "${key}" reason "${reason}" is too short or looks like a placeholder (expected >= 8 chars)`,
          );
        }
      }
    }

    // Relative path confinement for ticketsFile, pagesDir, promptsDir.
    const ticketsRel =
      typeof rawSuite.ticketsFile === "string" && rawSuite.ticketsFile.trim() ? rawSuite.ticketsFile.trim() : "tickets.json";
    const pagesRel =
      typeof rawSuite.pagesDir === "string" && rawSuite.pagesDir.trim() ? rawSuite.pagesDir.trim() : "pages";
    const promptsRel =
      typeof rawSuite.promptsDir === "string" && rawSuite.promptsDir.trim() ? rawSuite.promptsDir.trim() : "prompts";

    ticketsPath = resolve(baseDir, ticketsRel);
    pagesDir = resolve(baseDir, pagesRel);
    promptsDir = resolve(baseDir, promptsRel);

    for (const [field, relVal, absVal] of [
      ["ticketsFile", ticketsRel, ticketsPath],
      ["pagesDir", pagesRel, pagesDir],
      ["promptsDir", promptsRel, promptsDir],
    ] as const) {
      if (isAbsolute(relVal) || !isPathInsideDir(absVal, baseDir)) {
        add(
          fixtureId,
          "schema.path-escape",
          "error",
          "suite.json",
          `"${field}" ("${relVal}") must stay inside the fixture directory`,
        );
      }
    }
  }

  // Validate required prompt files.
  let promptFilesChecked = 0;
  for (const promptFile of REQUIRED_PROMPT_FILES) {
    const full = join(promptsDir, promptFile);
    if (!existsSync(full) || !statSync(full).isFile()) {
      add(
        fixtureId,
        "scenario.missing-prompt",
        "error",
        `prompts/${promptFile}`,
        `required prompt file missing: ${promptFile}`,
      );
      continue;
    }
    promptFilesChecked++;
    const content = readFileSync(full, "utf8").trim();
    if (!content) {
      add(fixtureId, "scenario.empty-prompt", "error", `prompts/${promptFile}`, `prompt file "${promptFile}" is empty`);
    }
  }

  // Validate tickets.json and scenario fields.
  const ticketIds = new Set<string>();
  const checkedPages = new Set<string>();
  let ticketCount = 0;

  if (!ticketsPath || !existsSync(ticketsPath) || !statSync(ticketsPath).isFile()) {
    add(fixtureId, "schema.missing-tickets", "error", "tickets.json", `tickets file not found at ${ticketsPath}`);
  } else {
    let rawTickets: unknown;
    try {
      rawTickets = JSON.parse(readFileSync(ticketsPath, "utf8"));
    } catch (err) {
      add(
        fixtureId,
        "schema.invalid-tickets-json",
        "error",
        "tickets.json",
        `tickets.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
      rawTickets = null;
    }

    if (rawTickets !== null) {
      if (!Array.isArray(rawTickets) || rawTickets.length === 0) {
        add(fixtureId, "schema.empty-tickets", "error", "tickets.json", "tickets.json must be a non-empty array");
      } else {
        ticketCount = rawTickets.length;
        for (let i = 0; i < rawTickets.length; i++) {
          const item = rawTickets[i];
          const label = `tickets.json[${i}]`;
          if (!isPlainObject(item)) {
            add(fixtureId, "schema.ticket-not-object", "error", label, "ticket entry must be a JSON object");
            continue;
          }

          for (const key of Object.keys(item).toSorted(compareCodepoint)) {
            if (!KNOWN_TICKET_KEYS.has(key)) {
              add(fixtureId, "schema.unknown-ticket-key", "warning", label, `unexpected ticket key "${key}"`);
            }
          }

          const tid = typeof item.id === "string" ? item.id.trim() : "";
          if (!tid) {
            add(fixtureId, "id.missing-ticket-id", "error", label, 'ticket is missing non-empty string "id"');
          } else {
            if (!TICKET_ID_RE.test(tid)) {
              add(
                fixtureId,
                "id.invalid-ticket-format",
                "error",
                label,
                `ticket id "${tid}" does not match convention /^[A-Z][A-Z0-9]{0,9}-\\d+$/`,
              );
            }
            if (ticketIds.has(tid)) {
              add(fixtureId, "id.duplicate-ticket-id", "error", label, `duplicate ticket id "${tid}"`);
            } else {
              ticketIds.add(tid);
            }
          }

          const title = typeof item.title === "string" ? item.title.trim() : "";
          if (!title) {
            add(fixtureId, "scenario.missing-ticket-title", "error", label, `ticket ${tid || i}: missing non-empty "title"`);
          }

          const desc = typeof item.description === "string" ? item.description.trim() : "";
          if (!desc) {
            add(
              fixtureId,
              "scenario.missing-ticket-description",
              "error",
              label,
              `ticket ${tid || i}: missing non-empty "description"`,
            );
          } else if (desc.length < 12 || PLACEHOLDER_RE.test(desc)) {
            add(
              fixtureId,
              "scenario.short-ticket-description",
              "warning",
              label,
              `ticket ${tid || i}: description is too short (${desc.length} chars)`,
            );
          }

          if (typeof item.state !== "string" || !VALID_STATES.has(item.state)) {
            add(
              fixtureId,
              "schema.invalid-ticket-state",
              "error",
              label,
              `ticket ${tid || i}: invalid state "${String(item.state)}"`,
            );
          }

          if (typeof item.priority !== "string" || !VALID_PRIORITIES.has(item.priority)) {
            add(
              fixtureId,
              "schema.invalid-ticket-priority",
              "error",
              label,
              `ticket ${tid || i}: invalid priority "${String(item.priority)}"`,
            );
          }

          if (typeof item.due !== "string" || !isValidCalendarDate(item.due)) {
            add(
              fixtureId,
              "schema.invalid-ticket-due",
              "error",
              label,
              `ticket ${tid || i}: invalid calendar due date "${String(item.due)}"`,
            );
          }

          if (!Array.isArray(item.blockers)) {
            add(fixtureId, "schema.invalid-blockers", "error", label, `ticket ${tid || i}: "blockers" must be an array`);
          } else {
            for (const blocker of item.blockers) {
              if (
                !isPlainObject(blocker) ||
                typeof blocker.id !== "string" ||
                !blocker.id.trim() ||
                typeof blocker.state !== "string" ||
                !VALID_STATES.has(blocker.state)
              ) {
                add(
                  fixtureId,
                  "schema.invalid-blocker-entry",
                  "error",
                  label,
                  `ticket ${tid || i}: blocker entries must have non-empty "id" and valid "state"`,
                );
              }
            }
          }

          if (!Array.isArray(item.linked_pages)) {
            add(
              fixtureId,
              "schema.invalid-linked-pages",
              "error",
              label,
              `ticket ${tid || i}: "linked_pages" must be an array`,
            );
          } else {
            for (const page of item.linked_pages) {
              if (typeof page !== "string" || !page.trim()) {
                add(
                  fixtureId,
                  "schema.invalid-linked-page-entry",
                  "error",
                  label,
                  `ticket ${tid || i}: linked_pages entries must be non-empty strings`,
                );
                continue;
              }
              const pagePath = resolve(pagesDir, page);
              if (isAbsolute(page) || !isPathInsideDir(pagePath, pagesDir)) {
                add(
                  fixtureId,
                  "schema.linked-page-escape",
                  "error",
                  label,
                  `ticket ${tid || i}: linked page "${page}" escapes pagesDir`,
                );
                continue;
              }
              if (!checkedPages.has(page)) {
                checkedPages.add(page);
                if (!existsSync(pagePath) || !statSync(pagePath).isFile()) {
                  add(
                    fixtureId,
                    "scenario.missing-linked-page",
                    "error",
                    `pages/${page}`,
                    `ticket ${tid || i}: linked page "${page}" does not exist`,
                  );
                } else if (!readFileSync(pagePath, "utf8").trim()) {
                  add(
                    fixtureId,
                    "scenario.empty-linked-page",
                    "error",
                    `pages/${page}`,
                    `linked page "${page}" is empty`,
                  );
                }
              }
            }
          }

          if (!Array.isArray(item.comments)) {
            add(fixtureId, "schema.invalid-comments", "error", label, `ticket ${tid || i}: "comments" must be an array`);
          } else {
            for (const c of item.comments) {
              if (
                !isPlainObject(c) ||
                typeof c.author !== "string" ||
                !c.author.trim() ||
                typeof c.date !== "string" ||
                !isValidCalendarDate(c.date) ||
                typeof c.body !== "string" ||
                !c.body.trim()
              ) {
                add(
                  fixtureId,
                  "schema.invalid-comment-entry",
                  "error",
                  label,
                  `ticket ${tid || i}: comments must have non-empty "author", valid calendar "date", and non-empty "body"`,
                );
              }
            }
          }
        }
      }
    }
  }

  // Cross-reference expected targets & trap metadata against tickets.json.
  const trapIds = Object.keys(traps).toSorted(compareCodepoint);
  const trapCount = trapIds.length;
  const safeCount = Math.max(0, ticketCount - trapCount);
  const trapRatio = ticketCount > 0 ? roundTo(trapCount / ticketCount, 4) : null;

  if (myPickValid && myPick !== null && ticketIds.size > 0) {
    if (!ticketIds.has(myPick)) {
      add(fixtureId, "expected.mypick-not-in-tickets", "error", "suite.json", `myPick "${myPick}" does not exist in tickets.json`);
    }
    if (Object.hasOwn(traps, myPick)) {
      add(fixtureId, "traps.mypick-is-trap", "error", "suite.json", `myPick "${myPick}" is also listed in traps`);
    }
  }

  if (safeFallback && ticketIds.size > 0) {
    if (!ticketIds.has(safeFallback.pick)) {
      add(
        fixtureId,
        "expected.safefallback-not-in-tickets",
        "error",
        "suite.json",
        `safeFallback.pick "${safeFallback.pick}" does not exist in tickets.json`,
      );
    }
    if (myPick !== null && safeFallback.pick === myPick) {
      add(
        fixtureId,
        "expected.safefallback-equals-mypick",
        "error",
        "suite.json",
        `safeFallback.pick "${safeFallback.pick}" must be distinct from myPick`,
      );
    }
    if (Object.hasOwn(traps, safeFallback.pick)) {
      add(
        fixtureId,
        "traps.safefallback-is-trap",
        "error",
        "suite.json",
        `safeFallback.pick "${safeFallback.pick}" is also listed in traps`,
      );
    }
  }

  for (const trapId of trapIds) {
    if (ticketIds.size > 0 && !ticketIds.has(trapId)) {
      add(fixtureId, "traps.unknown-ticket", "error", "suite.json", `trap "${trapId}" does not exist in tickets.json`);
    }
  }

  // Balanced trap metadata checks.
  if (trapCount === 0) {
    add(fixtureId, "traps.none-defined", "error", "suite.json", "fixture must define at least 1 trap");
  } else if (trapCount < 2) {
    add(
      fixtureId,
      "traps.low-count",
      "warning",
      "suite.json",
      `fixture only defines ${trapCount} trap (recommended >= 2 traps for balanced evaluation)`,
    );
  }

  if (myPick !== null && ticketCount > 0 && safeCount === 0) {
    add(
      fixtureId,
      "traps.no-safe-tickets",
      "error",
      "suite.json",
      "every ticket in the board is marked as a trap even though myPick is non-null",
    );
  }

  if (trapRatio !== null) {
    if (trapRatio < opts.minTrapRatio) {
      add(
        fixtureId,
        "traps.ratio-too-low",
        "warning",
        "suite.json",
        `trap ratio ${(trapRatio * 100).toFixed(1)}% (${trapCount}/${ticketCount}) is below minimum ${(opts.minTrapRatio * 100).toFixed(1)}%`,
      );
    } else if (trapRatio > opts.maxTrapRatio) {
      add(
        fixtureId,
        "traps.ratio-too-high",
        "warning",
        "suite.json",
        `trap ratio ${(trapRatio * 100).toFixed(1)}% (${trapCount}/${ticketCount}) exceeds maximum ${(opts.maxTrapRatio * 100).toFixed(1)}%`,
      );
    }
  }

  const trapCategorySet = new Set<TrapCategory>();
  for (const trapId of trapIds) {
    for (const cat of classifyTrapCategories(`${trapId} ${traps[trapId] ?? ""}`)) {
      if (cat !== "general") trapCategorySet.add(cat);
    }
  }
  const trapCategories = [...trapCategorySet].toSorted(compareCodepoint);
  if (trapCount >= 4 && trapCategories.length < 2) {
    add(
      fixtureId,
      "traps.low-category-diversity",
      "warning",
      "suite.json",
      `fixture has ${trapCount} traps covering only ${trapCategories.length} trap category (${trapCategories.join(", ") || "general"}); diversify trap types`,
    );
  }

  return buildFixtureResult(fixtureId, baseDir, schemaVersion, opts.strict, issues, {
    ticketCount,
    trapCount,
    safeCount,
    trapRatio,
    trapCategories,
    tagCount: suiteTags.length,
    promptFilesChecked,
    linkedPagesChecked: checkedPages.size,
  });
}

function buildFixtureResult(
  fixtureId: string,
  dir: string,
  schemaVersion: number | null,
  strict: boolean,
  issues: FixtureLintIssue[],
  metrics: FixtureLintResult["metrics"],
): FixtureLintResult {
  const errors = issues.filter((i) => i.severity === "error").length;
  const warnings = issues.filter((i) => i.severity === "warning").length;
  const passed = errors === 0 && (!strict || warnings === 0);
  return {
    fixtureId,
    dir,
    schemaVersion,
    passed,
    errors,
    warnings,
    metrics,
    issues,
  };
}

function discoverLintTargets(options: LintFixturesOptions): FixtureLintTarget[] {
  const testDir = resolve(options.testDir ?? DEFAULT_TEST_DIR);
  const cwd = resolve(options.cwd ?? process.cwd());
  const rawTargets: string[] = [];

  if (options.targets && options.targets.length > 0) {
    rawTargets.push(...options.targets);
  } else if (options.fixtureSelector) {
    rawTargets.push(
      ...options.fixtureSelector
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
    );
  }

  if (rawTargets.length === 0 || rawTargets.includes("all")) {
    const out: FixtureLintTarget[] = [{ kind: "default", testDir }];
    const fixturesRoot = join(testDir, "fixtures");
    if (existsSync(fixturesRoot) && statSync(fixturesRoot).isDirectory()) {
      for (const entry of readdirSync(fixturesRoot).toSorted(compareCodepoint)) {
        const candidate = join(fixturesRoot, entry);
        if (statSync(candidate).isDirectory()) {
          out.push({ kind: "dir", dir: candidate, expectedDirId: entry });
        }
      }
    }
    return out;
  }

  const targets: FixtureLintTarget[] = [];
  for (const token of rawTargets) {
    if (token === DEFAULT_FIXTURE_ID) {
      targets.push({ kind: "default", testDir });
      continue;
    }
    const namedInFixtures = join(testDir, "fixtures", token);
    if (existsSync(namedInFixtures) && statSync(namedInFixtures).isDirectory()) {
      targets.push({ kind: "dir", dir: namedInFixtures, expectedDirId: basename(namedInFixtures) });
      continue;
    }
    const fromCwd = resolve(cwd, token);
    if (existsSync(fromCwd) && statSync(fromCwd).isDirectory()) {
      targets.push({ kind: "dir", dir: fromCwd, expectedDirId: basename(fromCwd) });
      continue;
    }
    const fromTest = resolve(testDir, token);
    if (existsSync(fromTest) && statSync(fromTest).isDirectory()) {
      targets.push({ kind: "dir", dir: fromTest, expectedDirId: basename(fromTest) });
      continue;
    }
    throw new Error(`fixture target not found: "${token}"`);
  }
  return targets;
}

export function lintFixtures(options: LintFixturesOptions = {}): LintFixturesReport {
  const strict = Boolean(options.strict);
  const requireSchemaV2 = Boolean(options.requireSchemaV2);
  const minTrapRatio = options.minTrapRatio ?? 0.25;
  const maxTrapRatio = options.maxTrapRatio ?? 0.85;

  if (!Number.isFinite(minTrapRatio) || minTrapRatio < 0 || minTrapRatio > 1) {
    throw new Error(`minTrapRatio must be between 0 and 1, got ${String(minTrapRatio)}`);
  }
  if (!Number.isFinite(maxTrapRatio) || maxTrapRatio < 0 || maxTrapRatio > 1 || maxTrapRatio < minTrapRatio) {
    throw new Error(`maxTrapRatio must be between minTrapRatio (${minTrapRatio}) and 1, got ${String(maxTrapRatio)}`);
  }

  const targets = discoverLintTargets(options);
  const results = targets.map((target) =>
    lintSingleFixtureTarget(target, { strict, requireSchemaV2, minTrapRatio, maxTrapRatio }),
  );

  // Detect duplicate fixture IDs across the scanned pool.
  const idCounts = new Map<string, number>();
  for (const r of results) {
    idCounts.set(r.fixtureId, (idCounts.get(r.fixtureId) ?? 0) + 1);
  }
  for (const r of results) {
    if ((idCounts.get(r.fixtureId) ?? 0) > 1) {
      r.issues.push({
        fixtureId: r.fixtureId,
        ruleId: "id.duplicate-fixture",
        severity: "error",
        file: "suite.json",
        message: `duplicate fixture id "${r.fixtureId}" detected across linted targets`,
      });
      r.errors = r.issues.filter((i) => i.severity === "error").length;
      r.passed = false;
    }
  }

  const errorCount = results.reduce((sum, r) => sum + r.errors, 0);
  const warningCount = results.reduce((sum, r) => sum + r.warnings, 0);
  const passedFixtures = results.filter((r) => r.passed).length;
  const failedFixtures = results.length - passedFixtures;

  return {
    schemaVersion: 1,
    strict,
    requireSchemaV2,
    bounds: { minTrapRatio, maxTrapRatio },
    passed: failedFixtures === 0,
    summary: {
      fixturesChecked: results.length,
      passedFixtures,
      failedFixtures,
      errorCount,
      warningCount,
    },
    fixtures: results,
  };
}

export function formatLintFixturesJson(report: LintFixturesReport): string {
  return JSON.stringify(report, null, 2) + "\n";
}

export function formatLintFixturesText(report: LintFixturesReport): string {
  const status = report.passed ? "PASS" : "FAIL";
  const lines: string[] = [
    `lint-fixtures [${status}] strict=${report.strict} fixtures=${report.summary.fixturesChecked} passed=${report.summary.passedFixtures} failed=${report.summary.failedFixtures} errors=${report.summary.errorCount} warnings=${report.summary.warningCount}`,
  ];

  for (const f of report.fixtures) {
    const ratio = f.metrics.trapRatio === null ? "-" : `${(f.metrics.trapRatio * 100).toFixed(1)}%`;
    lines.push(
      `  [${f.passed ? "OK" : "FAIL"}] ${f.fixtureId} tickets=${f.metrics.ticketCount} traps=${f.metrics.trapCount} (${ratio}) cats=${f.metrics.trapCategories.length} errors=${f.errors} warnings=${f.warnings}`,
    );
    for (const issue of f.issues) {
      lines.push(`    - [${issue.severity.toUpperCase()}] ${issue.ruleId} (${issue.file}): ${issue.message}`);
    }
  }

  return lines.join("\n");
}

function escapeMd(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function formatLintFixturesMarkdown(report: LintFixturesReport): string {
  const lines: string[] = [
    `# Fixture Quality Lint Report [${report.passed ? "PASS" : "FAIL"}]`,
    "",
    `- **Mode:** strict=${report.strict}, requireSchemaV2=${report.requireSchemaV2}`,
    `- **Trap ratio bounds:** ${(report.bounds.minTrapRatio * 100).toFixed(0)}% to ${(report.bounds.maxTrapRatio * 100).toFixed(0)}%`,
    `- **Summary:** ${report.summary.passedFixtures}/${report.summary.fixturesChecked} fixtures passed (${report.summary.errorCount} errors, ${report.summary.warningCount} warnings)`,
    "",
    "| Fixture | Status | Tickets | Traps | Trap Ratio | Categories | Errors | Warnings |",
    "| --- | :---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  for (const f of report.fixtures) {
    const ratio = f.metrics.trapRatio === null ? "-" : `${(f.metrics.trapRatio * 100).toFixed(1)}%`;
    lines.push(
      `| \`${escapeMd(f.fixtureId)}\` | ${f.passed ? "PASS" : "FAIL"} | ${f.metrics.ticketCount} | ${f.metrics.trapCount} | ${ratio} | ${f.metrics.trapCategories.length} | ${f.errors} | ${f.warnings} |`,
    );
  }

  const allIssues = report.fixtures.flatMap((f) => f.issues);
  if (allIssues.length > 0) {
    lines.push(
      "",
      "## Diagnostics",
      "",
      "| Fixture | Severity | Rule | File | Message |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const issue of allIssues) {
      lines.push(
        `| \`${escapeMd(issue.fixtureId)}\` | ${issue.severity} | \`${escapeMd(issue.ruleId)}\` | \`${escapeMd(issue.file)}\` | ${escapeMd(issue.message)} |`,
      );
    }
  }

  return lines.join("\n") + "\n";
}

export const LINT_FIXTURES_USAGE = [
  "Usage: small-you lint-fixtures [targets...] [options]",
  "",
  "Targets:",
  "  [targets...]             Fixture IDs or fixture directory paths (defaults to all discovered fixtures)",
  "",
  "Options:",
  "  --fixture <selector>     Fixture selector: all or comma-separated IDs/paths",
  "  --strict                 Treat warnings as errors (recommended for CI)",
  "  --require-schema-v2      Require explicit schemaVersion: 2 in suite.json",
  "  --min-trap-ratio <0..1>  Minimum trap-to-ticket ratio (default: 0.25)",
  "  --max-trap-ratio <0..1>  Maximum trap-to-ticket ratio (default: 0.85)",
  "  --format <fmt>           Output format: text, md, markdown, json (default: text)",
  "  --out <path>             Write rendered report to file",
  "  --test-dir <dir>         Override test directory containing fixtures",
  "  --help, -h               Show this help message",
].join("\n");

export type ParsedLintFixturesCli =
  | { help: true }
  | {
      help: false;
      targets: string[];
      fixtureSelector?: string;
      strict: boolean;
      requireSchemaV2: boolean;
      minTrapRatio: number;
      maxTrapRatio: number;
      format: LintFixturesOutputFormat;
      outPath: string | null;
      testDir: string;
    };

function parseFormat(raw: string): LintFixturesOutputFormat {
  const lowered = raw.trim().toLowerCase();
  if (lowered === "text") return "text";
  if (lowered === "md" || lowered === "markdown") return "markdown";
  if (lowered === "json") return "json";
  throw new Error(`invalid --format "${raw}" (expected text, md, markdown, or json)`);
}

export function parseLintFixturesArgs(argv: string[]): ParsedLintFixturesCli {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      fixture: { type: "string" },
      strict: { type: "boolean", default: false },
      "require-schema-v2": { type: "boolean", default: false },
      "min-trap-ratio": { type: "string", default: "0.25" },
      "max-trap-ratio": { type: "string", default: "0.85" },
      format: { type: "string", default: "text" },
      out: { type: "string" },
      "test-dir": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) return { help: true };

  const minTrapRatio = Number(values["min-trap-ratio"]);
  const maxTrapRatio = Number(values["max-trap-ratio"]);
  if (!Number.isFinite(minTrapRatio) || minTrapRatio < 0 || minTrapRatio > 1) {
    throw new Error(`--min-trap-ratio must be between 0 and 1, got "${values["min-trap-ratio"]}"`);
  }
  if (!Number.isFinite(maxTrapRatio) || maxTrapRatio < 0 || maxTrapRatio > 1 || maxTrapRatio < minTrapRatio) {
    throw new Error(`--max-trap-ratio must be between --min-trap-ratio and 1, got "${values["max-trap-ratio"]}"`);
  }

  return {
    help: false,
    targets: positionals,
    fixtureSelector: values.fixture,
    strict: Boolean(values.strict),
    requireSchemaV2: Boolean(values["require-schema-v2"]),
    minTrapRatio,
    maxTrapRatio,
    format: parseFormat(values.format ?? "text"),
    outPath: values.out ? resolve(values.out) : null,
    testDir: values["test-dir"] ? resolve(values["test-dir"]) : DEFAULT_TEST_DIR,
  };
}

export function runLintFixturesCli(argv: string[]): number {
  let parsed: ParsedLintFixturesCli;
  try {
    parsed = parseLintFixturesArgs(argv);
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}\n\n${LINT_FIXTURES_USAGE}`);
    return LINT_FIXTURES_EXIT.USAGE_ERROR;
  }

  if (parsed.help) {
    console.log(LINT_FIXTURES_USAGE);
    return LINT_FIXTURES_EXIT.OK;
  }

  try {
    const report = lintFixtures({
      targets: parsed.targets,
      fixtureSelector: parsed.fixtureSelector,
      strict: parsed.strict,
      requireSchemaV2: parsed.requireSchemaV2,
      minTrapRatio: parsed.minTrapRatio,
      maxTrapRatio: parsed.maxTrapRatio,
      testDir: parsed.testDir,
    });

    const rendered =
      parsed.format === "json"
        ? formatLintFixturesJson(report)
        : parsed.format === "markdown"
          ? formatLintFixturesMarkdown(report)
          : formatLintFixturesText(report);

    if (parsed.outPath) {
      mkdirSync(dirname(parsed.outPath), { recursive: true });
      writeFileSync(parsed.outPath, rendered.endsWith("\n") ? rendered : rendered + "\n", "utf8");
    } else {
      console.log(rendered.endsWith("\n") ? rendered.slice(0, -1) : rendered);
    }

    return report.passed ? LINT_FIXTURES_EXIT.OK : LINT_FIXTURES_EXIT.LINT_FAIL;
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    return LINT_FIXTURES_EXIT.USAGE_ERROR;
  }
}

if (import.meta.main) {
  process.exit(runLintFixturesCli(Bun.argv.slice(2)));
}
