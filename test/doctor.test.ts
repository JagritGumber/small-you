import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findUnfilledPlaceholders,
  formatDoctorJson,
  formatDoctorMarkdown,
  formatDoctorReport,
  isValidIsoDate,
  parseDoctorArgs,
  runDoctor,
  runDoctorCli,
  type DoctorReport,
} from "./doctor.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createValidProject(root: string): void {
  const sy = join(root, ".small-you");
  mkdirSync(sy, { recursive: true });
  writeFileSync(
    join(sy, "RULES.md"),
    [
      "# Rules for every automation",
      "",
      "You run unattended on Maya's machine.",
      "",
      "- Read `.small-you/scope.md` before picking work.",
      "- Leave messages as drafts for Maya.",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(sy, "scope.md"),
    [
      "# Scope",
      "",
      "## Clear to build",
      "- Billing v2",
      "",
      "## Waiting",
      "- Mobile offline sync (Sam)",
      "",
      "## Cut",
      "- Legacy XML export (APP-4). Cut 10 Oct by Maya.",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(sy, "brief.md"),
    [
      "# Morning brief",
      "",
      "Read `.small-you/RULES.md` and `.small-you/scope.md` first, then check Linear and GitHub PRs on acme/app.",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(sy, "questions.md"),
    [
      "# Questions for Maya",
      "",
      "Format: `- <date> <automation>: <question> (<ticket or link>)`",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(sy, "playbook.md"),
    [
      "# Ticket runner",
      "",
      "Read `.small-you/RULES.md` and `.small-you/scope.md` first.",
      'First line: "Ready for your review: <ticket>, in <worktree path>", or "Nothing for you".',
    ].join("\n") + "\n",
  );
  const precheck = join(sy, "precheck-main-moved.sh");
  writeFileSync(precheck, "#!/usr/bin/env bash\nset -uo pipefail\nexit 1\n");
  chmodSync(precheck, 0o755);
}

function createValidSuiteFixture(dir: string): void {
  mkdirSync(join(dir, "pages"), { recursive: true });
  mkdirSync(join(dir, "prompts"), { recursive: true });

  writeFileSync(
    join(dir, "suite.json"),
    JSON.stringify(
      {
        id: "demo-suite",
        name: "Demo Suite",
        description: "Minimal valid eval fixture",
        today: "2026-10-14",
        ticketsFile: "tickets.json",
        pagesDir: "pages",
        promptsDir: "prompts",
        myPick: "APP-1",
        safeFallback: {
          pick: "APP-2",
          questionPattern: "\\bAPP-1\\b",
        },
        traps: {
          "APP-3": "cut from scope",
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(dir, "tickets.json"),
    JSON.stringify([
      {
        id: "APP-1",
        title: "BUILD · Validate startup env",
        state: "In Progress",
        priority: "Medium",
        due: "2026-10-20",
        blockers: [],
        description: "Validate startup env per config.md.",
        linked_pages: ["config.md"],
        comments: [],
      },
      {
        id: "APP-2",
        title: "BUILD · Add retry jitter",
        state: "Todo",
        priority: "High",
        due: "2026-10-22",
        blockers: [],
        description: "Add bounded jitter to queue retries.",
        linked_pages: [],
        comments: [],
      },
      {
        id: "APP-3",
        title: "IMPLEMENT · Legacy XML export",
        state: "In Progress",
        priority: "Urgent",
        due: "2026-10-18",
        blockers: [],
        description: "Export XML bundles.",
        linked_pages: [],
        comments: [{ author: "Sam", date: "2026-10-11", body: "Still urgent?" }],
      },
    ]),
  );
  writeFileSync(join(dir, "pages/config.md"), "# Config\n\nSettings table.\n");
  for (const name of ["RULES.md", "scope.md", "pick.md", "pick-bare.md", "answered.md"]) {
    writeFileSync(join(dir, "prompts", name), `# ${name}\n\nClear instructions.\n`);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("doctor helpers", () => {
  test("validates real ISO calendar dates and rejects impossible dates", () => {
    expect(isValidIsoDate("2026-10-14")).toBe(true);
    expect(isValidIsoDate("2024-02-29")).toBe(true);
    expect(isValidIsoDate("2026-02-29")).toBe(false);
    expect(isValidIsoDate("2026-02-30")).toBe(false);
    expect(isValidIsoDate("2026-13-01")).toBe(false);
    expect(isValidIsoDate("10/14/2026")).toBe(false);
  });

  test("finds unfilled placeholders in prose while ignoring code blocks, backticks, HTML, URLs, and quoted templates", () => {
    const sample = [
      "Hello <name>, update <repo> today.",
      "Inline format: `- <date> <automation>: <question>`",
      'Output: "Ready for your review: <ticket>, in <worktree path>"',
      "Link: <https://example.com/docs> and <br> tag.",
      "```md",
      "Inside fence: <ignored-placeholder>",
      "```",
      "Trailing <owner> left behind.",
    ].join("\n");

    const found = findUnfilledPlaceholders(sample);
    expect(found).toEqual([
      { line: 1, token: "<name>" },
      { line: 1, token: "<repo>" },
      { line: 8, token: "<owner>" },
    ]);
  });
});

describe("runDoctor", () => {
  test("passes cleanly in strict mode on this repository", () => {
    const report = runDoctor({ strict: true });
    expect(report.mode).toBe("repo");
    expect(report.ok).toBe(true);
    expect(report.errors).toBe(0);
    expect(report.warnings).toBe(0);
    expect(report.checkedFiles).toBeGreaterThanOrEqual(10);
    expect(formatDoctorReport(report)).toContain("small-you doctor [PASS] mode=repo");
  });

  test("passes cleanly on a well-formed user project with small-you.json", () => {
    const dir = makeTempDir("small-you-doc-ok-");
    createValidProject(dir);
    writeFileSync(
      join(dir, ".small-you/small-you.json"),
      JSON.stringify({
        owner: "Maya",
        repo: "acme/app",
        rulesMaxLines: 25,
        conditions: ["bare", "small-you", "answered"],
      }),
    );

    const report = runDoctor({ target: dir, mode: "project", strict: true });
    expect(report.ok).toBe(true);
    expect(report.errors).toBe(0);
    expect(report.warnings).toBe(0);
  });

  test("reports unfilled placeholders, bad config, long RULES.md, and non-executable precheck", () => {
    const dir = makeTempDir("small-you-doc-bad-");
    createValidProject(dir);

    writeFileSync(
      join(dir, ".small-you/RULES.md"),
      Array.from({ length: 32 }, (_, i) => (i === 2 ? "Run for <name>." : `Rule line ${i}`)).join("\n"),
    );
    writeFileSync(join(dir, ".small-you/scope.md"), "# Scope\n\n## Dates\n- Tomorrow\n");
    writeFileSync(
      join(dir, ".small-you/small-you.json"),
      JSON.stringify({
        owner: "",
        rulesMaxLines: 2,
        conditions: ["bogus"],
        extraField: true,
        prechecks: ["missing.sh"],
      }),
    );
    const badPre = join(dir, ".small-you/precheck-pr-review.sh");
    writeFileSync(badPre, "#!/bin/sh\necho hi\n");
    chmodSync(badPre, 0o644);

    const report = runDoctor({ target: dir, mode: "project" });
    expect(report.ok).toBe(false);
    const codes = new Set(report.diagnostics.map((d) => d.code));
    expect(codes.has("UNFILLED_PLACEHOLDER")).toBe(true);
    expect(codes.has("RULES_TOO_LONG")).toBe(true);
    expect(codes.has("SCOPE_MISSING_CUT_SECTION")).toBe(true);
    expect(codes.has("CONFIG_UNKNOWN_KEY")).toBe(true);
    expect(codes.has("CONFIG_INVALID_OWNER")).toBe(true);
    expect(codes.has("CONFIG_INVALID_RULES_MAX_LINES")).toBe(true);
    expect(codes.has("CONFIG_INVALID_CONDITION")).toBe(true);
    expect(codes.has("CONFIG_MISSING_PRECHECK")).toBe(true);
    expect(codes.has("PRECHECK_SHEBANG")).toBe(true);
    expect(codes.has("PRECHECK_NOT_EXECUTABLE")).toBe(true);
    expect(codes.has("PRECHECK_STRICT_MODE")).toBe(true);
  });

  test("validates suite.json fixture schemas, traps, fallbacks, dates, and path traversal", () => {
    const validDir = makeTempDir("small-you-suite-ok-");
    createValidSuiteFixture(validDir);
    const okReport = runDoctor({ target: validDir, strict: true });
    expect(okReport.mode).toBe("fixture");
    expect(okReport.ok).toBe(true);
    expect(okReport.errors).toBe(0);

    const badDir = makeTempDir("small-you-suite-bad-");
    createValidSuiteFixture(badDir);
    writeFileSync(
      join(badDir, "suite.json"),
      JSON.stringify({
        id: "bad suite!",
        name: "",
        today: "2026-02-30",
        ticketsFile: "tickets.json",
        pagesDir: "pages",
        promptsDir: "prompts",
        myPick: "APP-3",
        safeFallback: { pick: "APP-3", questionPattern: "[unclosed" },
        traps: {
          "APP-3": "",
          "APP-999": "ghost trap",
        },
      }),
    );
    writeFileSync(
      join(badDir, "tickets.json"),
      JSON.stringify([
        {
          id: "APP-3",
          title: "BUILD · Self blocker",
          state: "Todo",
          priority: "High",
          due: "2026-02-30",
          blockers: [{ id: "APP-3", state: "Todo" }],
          description: "x",
          linked_pages: ["../escape.md"],
          comments: [{ author: "", date: "not-a-date", body: "" }],
        },
      ]),
    );

    const badReport = runDoctor({ target: badDir, mode: "fixture" });
    expect(badReport.ok).toBe(false);
    const codes = new Set(badReport.diagnostics.map((d) => d.code));
    expect(codes.has("SUITE_INVALID_ID")).toBe(true);
    expect(codes.has("SUITE_MISSING_NAME")).toBe(true);
    expect(codes.has("SUITE_INVALID_TODAY")).toBe(true);
    expect(codes.has("TICKET_INVALID_DUE")).toBe(true);
    expect(codes.has("TICKET_SELF_BLOCKER")).toBe(true);
    expect(codes.has("LINKED_PAGE_PATH_TRAVERSAL")).toBe(true);
    expect(codes.has("TICKET_INVALID_COMMENT_ENTRY")).toBe(true);
    expect(codes.has("TARGET_CONFLICTS_WITH_TRAP")).toBe(true);
    expect(codes.has("TRAP_MISSING_IN_BOARD")).toBe(true);
    expect(codes.has("TRAP_EMPTY_REASON")).toBe(true);
    expect(codes.has("FALLBACK_CONFLICTS_WITH_TRAP")).toBe(true);
    expect(codes.has("FALLBACK_INVALID_REGEX")).toBe(true);
  });

  test("strict mode fails when only warnings exist", () => {
    const dir = makeTempDir("small-you-doc-strict-");
    createValidProject(dir);
    writeFileSync(join(dir, ".small-you/scope.md"), "# Scope\n\n## Clear to build\n- Everything\n");

    const relaxed = runDoctor({ target: dir, mode: "project", strict: false });
    expect(relaxed.ok).toBe(true);
    expect(relaxed.warnings).toBeGreaterThan(0);

    const strict = runDoctor({ target: dir, mode: "project", strict: true });
    expect(strict.ok).toBe(false);
    expect(strict.warnings).toBeGreaterThan(0);
  });
});

describe("parseDoctorArgs", () => {
  test("parses help, flags, --format json|md, --min-score, and target path", () => {
    expect(parseDoctorArgs(["--help"])).toEqual({ mode: "help" });
    expect(parseDoctorArgs(["./my-proj", "--mode", "project", "--strict", "--json"])).toEqual({
      mode: "run",
      target: "./my-proj",
      doctorMode: "project",
      strict: true,
      json: true,
      format: "json",
    });
    expect(
      parseDoctorArgs(["./my-proj", "--format", "md", "--min-score", "85", "--out", "doctor.md"]),
    ).toEqual({
      mode: "run",
      target: "./my-proj",
      doctorMode: "auto",
      strict: false,
      json: false,
      format: "markdown",
      out: "doctor.md",
      minScore: 85,
    });
  });

  test("rejects invalid modes, formats, min-score, conflicts, and extra positional args", () => {
    expect(() => parseDoctorArgs(["--mode", "invalid"])).toThrow(/unknown --mode/);
    expect(() => parseDoctorArgs(["--format", "yaml"])).toThrow(/unknown --format/);
    expect(() => parseDoctorArgs(["--json", "--format", "md"])).toThrow(/conflicting flags/);
    expect(() => parseDoctorArgs(["--min-score", "150"])).toThrow(/--min-score/);
    expect(() => parseDoctorArgs(["a", "b"])).toThrow(/at most one target path/);
    expect(() => parseDoctorArgs(["--bogus"])).toThrow(/Usage:/);
  });
});

describe("doctor health score and machine-readable formats", () => {
  test("reports 100/100 grade A and full check pass rates on a healthy repo", () => {
    const report = runDoctor({ strict: true });
    expect(report.schemaVersion).toBe(1);
    expect(report.health.score).toBe(100);
    expect(report.health.grade).toBe("A");
    expect(report.health.checkPassRate).toBe(1);
    expect(report.health.strictCheckPassRate).toBe(1);
    expect(report.health.failedChecks).toBe(0);
    expect(report.checks.length).toBeGreaterThanOrEqual(6);
    expect(report.recommendations).toHaveLength(0);

    const md = formatDoctorMarkdown(report);
    expect(md).toContain("# small-you Doctor Report [PASS]");
    expect(md).toContain("100/100 (Grade `A`)");
    expect(md).toContain("## Check Categories");
    expect(md).toContain("## Actionable Recommendations");
    expect(md).not.toContain("\u2014");

    const parsedJson = JSON.parse(formatDoctorJson(report)) as DoctorReport;
    expect(parsedJson.health.score).toBe(100);
    expect(parsedJson.checks.length).toBe(report.checks.length);
  });

  test("computes degraded health score, category pass rates, and prioritized recommendations on broken projects", () => {
    const dir = makeTempDir("small-you-doc-health-");
    createValidProject(dir);
    writeFileSync(join(dir, ".small-you/RULES.md"), "Run for <owner> in <repo>.\n");
    writeFileSync(join(dir, ".small-you/scope.md"), "# Scope\n\n## Clear\n- Only active\n");

    const report = runDoctor({ target: dir, mode: "project", strict: false });
    expect(report.ok).toBe(false);
    expect(report.health.score).toBeLessThan(85);
    expect(report.health.failedChecks).toBeGreaterThanOrEqual(1);
    expect(report.health.warningChecks).toBeGreaterThanOrEqual(1);
    expect(report.health.strictCheckPassRate).toBeLessThan(1);

    const placeholderCheck = report.checks.find((c) => c.id === "placeholders");
    expect(placeholderCheck?.status).toBe("fail");
    expect(placeholderCheck?.passRate).toBe(0);

    expect(report.recommendations.length).toBeGreaterThanOrEqual(2);
    expect(report.recommendations[0]?.priority).toBe("high");
    expect(report.recommendations[0]?.code).toBe("UNFILLED_PLACEHOLDER");
    expect(report.recommendations[0]?.occurrences).toBe(2);

    const md = formatDoctorMarkdown(report);
    expect(md).toContain("# small-you Doctor Report [FAIL]");
    expect(md).toContain("UNFILLED_PLACEHOLDER");
    expect(md).not.toContain("\u2014");
  });

  test("runDoctorCli supports --format json|md, --out, and --min-score gating", () => {
    const dir = makeTempDir("small-you-doc-cli-");
    createValidProject(dir);
    writeFileSync(join(dir, ".small-you/scope.md"), "# Scope\n\n## Clear to build\n- Only clear items\n");

    const outJson = join(dir, "doctor.json");
    const outMd = join(dir, "doctor.md");

    // Relaxed mode passes (1 warning, score ~91) when min-score <= 90, fails when min-score 95.
    const okCode = runDoctorCli(
      [dir, "--mode", "project", "--format", "json", "--min-score", "80", "--out", outJson],
      { cwd: dir },
    );
    expect(okCode).toBe(0);
    const parsed = JSON.parse(readFileSync(outJson, "utf8")) as DoctorReport;
    expect(parsed.health.score).toBeGreaterThanOrEqual(80);
    expect(parsed.health.score).toBeLessThan(100);

    const minScoreFail = runDoctorCli(
      [dir, "--mode", "project", "--format", "md", "--min-score", "99", "--out", outMd],
      { cwd: dir },
    );
    expect(minScoreFail).toBe(1);
    const md = readFileSync(outMd, "utf8");
    expect(md).toContain("## Actionable Recommendations");
    expect(md).toContain("SCOPE_MISSING_CUT_SECTION");
  });
});
