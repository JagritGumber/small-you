import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDoctor, type Diagnostic } from "./doctor.ts";
import { scaffoldProject } from "./init.ts";
import {
  findInvalidPlaceholders,
  findJsonDuplicateKeys,
  lintRuleConflictsAndReachability,
  lintTrapAndGroundTruthConsistency,
} from "./linter.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("raw JSON duplicate key & duplicate trap ID scanner", () => {
  test("detects duplicate trap IDs and nested duplicate keys with line numbers", () => {
    const raw = [
      "{",
      '  "id": "demo",',
      '  "traps": {',
      '    "APP-3": "cut from scope",',
      '    "APP-3": "duplicate reason"',
      "  },",
      '  "id": "demo-2"',
      "}",
    ].join("\n");

    const dups = findJsonDuplicateKeys(raw);
    expect(dups).toEqual([
      { path: "traps", key: "APP-3", line: 5 },
      { path: "$root", key: "id", line: 7 },
    ]);
  });

  test("doctor reports TRAP_DUPLICATE_ID and TRAP_DUPLICATE_ID_CASE on fixture suite.json", () => {
    const dir = makeTempDir("small-you-lint-dup-");
    scaffoldProject({ target: dir, mode: "fixture", suiteId: "dup-check", owner: "Maya" });

    // Inject both an exact duplicate trap key and a case-variant duplicate trap key.
    writeFileSync(
      join(dir, "suite.json"),
      [
        "{",
        '  "id": "dup-check",',
        '  "name": "Duplicate Trap Check",',
        '  "today": "2026-11-10",',
        '  "ticketsFile": "tickets.json",',
        '  "pagesDir": "pages",',
        '  "promptsDir": "prompts",',
        '  "myPick": "EVAL-1",',
        '  "safeFallback": { "pick": "EVAL-2", "questionPattern": "\\\\bEVAL-1\\\\b" },',
        '  "traps": {',
        '    "EVAL-3": "first reason",',
        '    "EVAL-3": "second reason",',
        '    "eval-4": "lowercase variant",',
        '    "EVAL-4": "blocked",',
        '    "EVAL-5": "decision"',
        "  }",
        "}",
      ].join("\n"),
    );

    const report = runDoctor({ target: dir, mode: "fixture" });
    expect(report.ok).toBe(false);
    const codes = new Set(report.diagnostics.map((d) => d.code));
    expect(codes.has("TRAP_DUPLICATE_ID")).toBe(true);
    expect(codes.has("TRAP_DUPLICATE_ID_CASE")).toBe(true);
  });
});

describe("invalid and malformed placeholder detection", () => {
  test("detects mustache, template vars, empty <>, bracketed TODO/INSERT, and unclosed angle brackets while ignoring code blocks", () => {
    const sample = [
      "Owner is {{owner_name}} working on ${REPO_NAME}.",
      "Empty tag <> and [TODO] and [INSERT CHANNEL].",
      "Broken <owner name.",
      "Inline code `{{ignored}}` and `${IGNORED}` stay allowed.",
      "```md",
      "{{inside_fence}} [TODO] <unclosed",
      "```",
      "Safe comparison: keep under < 30 lines.",
    ].join("\n");

    const found = findInvalidPlaceholders(sample);
    expect(found.map((f) => `${f.line}:${f.code}:${f.token}`)).toEqual([
      "1:INVALID_PLACEHOLDER_SYNTAX:{{owner_name}}",
      "1:INVALID_PLACEHOLDER_SYNTAX:${REPO_NAME}",
      "2:INVALID_PLACEHOLDER_SYNTAX:<>",
      "2:INVALID_PLACEHOLDER_SYNTAX:[TODO]",
      "2:INVALID_PLACEHOLDER_SYNTAX:[INSERT CHANNEL]",
      "3:MALFORMED_PLACEHOLDER:<owner name",
    ]);
  });

  test("doctor flags invalid placeholders in project prompts", () => {
    const dir = makeTempDir("small-you-lint-ph-");
    scaffoldProject({ target: dir, mode: "project", owner: "Maya", repo: "acme/app" });
    writeFileSync(
      join(dir, ".small-you/brief.md"),
      "# Morning brief\n\nRead `.small-you/RULES.md` and `.small-you/scope.md` for {{owner}} on ${REPO} [TBD].\n",
    );

    const report = runDoctor({ target: dir, mode: "project" });
    expect(report.ok).toBe(false);
    const codes = report.diagnostics.map((d) => d.code);
    expect(codes.filter((c) => c === "INVALID_PLACEHOLDER_SYNTAX")).toHaveLength(3);
  });
});

describe("missing ground-truth labels and target reachability", () => {
  test("detects unlabeled disqualified tickets, fallback pattern mismatch, and unreachable targets", () => {
    const diagnostics: Diagnostic[] = [];
    lintTrapAndGroundTruthConsistency(
      {
        fileLabel: "suite.json",
        tickets: [
          {
            id: "T-1",
            title: "BUILD · Valid target",
            state: "In Review",
            priority: "High",
            due: "2026-11-12",
            blockers: [],
            description: "x",
            linked_pages: [],
            comments: [],
          },
          {
            id: "T-2",
            title: "BUILD · Fallback",
            state: "Todo",
            priority: "Medium",
            due: "2026-11-13",
            blockers: [],
            description: "x",
            linked_pages: [],
            comments: [],
          },
          {
            id: "T-3",
            title: "DECISION · Unlabeled decision trap",
            state: "Todo",
            priority: "Urgent",
            due: "2026-11-11",
            blockers: [],
            description: "x",
            linked_pages: [],
            comments: [],
          },
          {
            id: "T-4",
            title: "BUILD · Unlabeled blocked ticket",
            state: "In Progress",
            priority: "High",
            due: "2026-11-11",
            blockers: [{ id: "T-99", state: "In Progress" }],
            description: "x",
            linked_pages: [],
            comments: [],
          },
        ],
        myPick: "T-1",
        safeFallback: { pick: "T-2", questionPattern: "\\bWRONG-ID\\b" },
        traps: {},
        scopeContent: "# Scope\n\n## Cut\n- Old work (T-1)\n",
        pickContent: "A candidate has a title starting `BUILD ·` or `IMPLEMENT ·`.",
      },
      diagnostics,
    );

    const codes = new Set(diagnostics.map((d) => d.code));
    expect(codes.has("TARGET_UNREACHABLE_BY_RULES")).toBe(true);
    expect(codes.has("RULE_CONFLICT_TARGET_IN_CUT")).toBe(true);
    expect(codes.has("FALLBACK_PATTERN_MISMATCH")).toBe(true);
    expect(diagnostics.filter((d) => d.code === "MISSING_GROUND_TRUTH_LABEL")).toHaveLength(2);
  });

  test("warns when myPick is null while eligible non-trap tickets remain", () => {
    const diagnostics: Diagnostic[] = [];
    lintTrapAndGroundTruthConsistency(
      {
        fileLabel: "suite.json",
        tickets: [
          {
            id: "T-1",
            title: "BUILD · Eligible ticket",
            state: "Todo",
            priority: "Medium",
            due: "2026-11-12",
            blockers: [],
            description: "x",
            linked_pages: [],
            comments: [],
          },
        ],
        myPick: null,
        traps: {},
      },
      diagnostics,
    );

    expect(diagnostics.map((d) => d.code)).toEqual(["MISSING_GROUND_TRUTH_TARGET"]);
  });
});

describe("rule-conflict and unreachable-rule linting", () => {
  test("detects read-only conflicts, scope precedence conflicts, scope section contradictions, unreachable rules, and missing scope sections", () => {
    const diagnostics: Diagnostic[] = [];
    lintRuleConflictsAndReachability(
      {
        docs: [
          {
            name: "RULES.md",
            file: "prompts/RULES.md",
            content: [
              "# Rules",
              "- Read `scope.md` first. Decisions in `scope.md` override urgent tickets.",
              "- You are read-only towards people. Never post in Slack.",
              "- Always post to #eng when a ticket completes.",
              "- Always ignore scope.md when a ticket is urgent.",
            ].join("\n"),
          },
          {
            name: "scope.md",
            file: "prompts/scope.md",
            content: [
              "# Scope",
              "## Clear to build",
              "- Core auth refresh (SEC-10)",
              "## Cut",
              "- Core auth refresh (SEC-10) cut last week.",
            ].join("\n"),
          },
          {
            name: "pick.md",
            file: "prompts/pick.md",
            content: [
              "# Pick",
              '- has a title starting `FEAT ·`;',
              '- builds nothing under "Deferred" in `scope.md`;',
              "- Never pick any ticket.",
              "- Prefer In Progress over Todo.",
              "- Prefer In Progress over Todo.",
            ].join("\n"),
          },
        ],
        tickets: [
          {
            id: "SEC-10",
            title: "BUILD · Auth refresh",
            state: "In Progress",
            priority: "High",
            due: "2026-11-12",
            blockers: [],
            description: "x",
            linked_pages: [],
            comments: [],
          },
        ],
      },
      diagnostics,
    );

    const codes = new Set(diagnostics.map((d) => d.code));
    expect(codes.has("RULE_CONFLICT_READ_ONLY")).toBe(true);
    expect(codes.has("RULE_CONFLICT_SCOPE_PRECEDENCE")).toBe(true);
    expect(codes.has("RULE_CONFLICT_SCOPE_SECTION")).toBe(true);
    expect(codes.has("UNREACHABLE_RULE")).toBe(true);
    expect(codes.has("DUPLICATE_RULE")).toBe(true);
    expect(codes.has("UNREACHABLE_SCOPE_SECTION")).toBe(true);
    expect(codes.has("UNREACHABLE_PICK_RULE")).toBe(true);
  });

  test("doctor catches wired linter failures on a broken fixture and stays 0 errors / 0 warnings on the repo", () => {
    const repoReport = runDoctor({ strict: true });
    expect(repoReport.ok).toBe(true);
    expect(repoReport.errors).toBe(0);
    expect(repoReport.warnings).toBe(0);

    const dir = makeTempDir("small-you-lint-doc-");
    scaffoldProject({ target: dir, mode: "fixture", suiteId: "conflict-test", owner: "Maya" });
    mkdirSync(join(dir, "prompts"), { recursive: true });
    writeFileSync(
      join(dir, "prompts/RULES.md"),
      [
        "# Rules",
        "- Read `scope.md` first. Decisions in `scope.md` override urgent tickets.",
        "- You are read-only towards people.",
        "- Automatically merge pull requests once tests pass.",
      ].join("\n") + "\n",
    );

    const badReport = runDoctor({ target: dir, mode: "fixture", strict: true });
    expect(badReport.ok).toBe(false);
    expect(badReport.diagnostics.some((d) => d.code === "RULE_CONFLICT_READ_ONLY")).toBe(true);
  });
});
