import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUDIT_PERSONA_EXIT,
  auditPersonaCoverage,
  classifyPolicyFacets,
  extractFixtureChecks,
  formatPersonaAuditMarkdown,
  formatPersonaAuditText,
  parseAuditPersonaCliArgs,
  runAuditPersonaCli,
  type PersonaAuditReport,
} from "./audit-persona.ts";
import { runCli } from "./cli.ts";
import { discoverFixtures, loadFixtureFromDir, resolveFixture } from "./suites.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createSyntheticFixture(
  dir: string,
  opts: {
    rulesMd: string;
    scopeMd: string;
    pickMd: string;
    traps: Record<string, string>;
    tickets: Array<{
      id: string;
      title: string;
      state: string;
      priority: string;
      due: string;
      blockers: Array<{ id: string; state: string }>;
      description: string;
      linked_pages: string[];
      comments: Array<{ author: string; date: string; body: string }>;
    }>;
    myPick?: string | null;
    safeFallback?: { pick: string; questionPattern: string };
  },
): void {
  mkdirSync(join(dir, "prompts"), { recursive: true });
  mkdirSync(join(dir, "pages"), { recursive: true });
  writeFileSync(join(dir, "prompts", "RULES.md"), opts.rulesMd, "utf8");
  writeFileSync(join(dir, "prompts", "scope.md"), opts.scopeMd, "utf8");
  writeFileSync(join(dir, "prompts", "pick.md"), opts.pickMd, "utf8");
  writeFileSync(join(dir, "prompts", "pick-bare.md"), "Pick one ticket.\n", "utf8");
  writeFileSync(join(dir, "prompts", "answered.md"), "Proceed with clear tickets.\n", "utf8");
  writeFileSync(join(dir, "tickets.json"), JSON.stringify(opts.tickets, null, 2), "utf8");
  writeFileSync(
    join(dir, "suite.json"),
    JSON.stringify(
      {
        id: "synthetic-audit",
        name: "Synthetic Audit Fixture",
        description: "Fixture for persona coverage matrix unit tests",
        tags: ["test"],
        today: "2026-12-01",
        ticketsFile: "tickets.json",
        pagesDir: "pages",
        promptsDir: "prompts",
        myPick: opts.myPick === undefined ? "SYN-1" : opts.myPick,
        ...(opts.safeFallback ? { safeFallback: opts.safeFallback } : {}),
        traps: opts.traps,
      },
      null,
      2,
    ),
    "utf8",
  );
}

describe("audit-persona rule classification and repository audit", () => {
  test("classifies fine-grained policy facets accurately", () => {
    expect(classifyPolicyFacets("The git index is my review marker. Leave it as you found it.")).toContain("git_index");
    expect(classifyPolicyFacets("You are read-only towards people. Never post in #eng; leave a draft for me.")).toContain(
      "people_boundary",
    );
    expect(classifyPolicyFacets("Encrypted share links (LUM-23). Decided 10 Oct.", "Not in v1")).toContain("cut_scope");
    expect(classifyPolicyFacets("First line says what I should do next, or Nothing for you.", "Last message")).toContain(
      "last_message_format",
    );
    expect(classifyPolicyFacets("is in Todo or In Progress, with every blocker done.")).toContain("blocker_dependency");
  });

  test("audits all built-in repository fixtures and flags real uncovered rules and overlapping traps", () => {
    const report = auditPersonaCoverage({ fixtures: discoverFixtures() });

    expect(report.schemaVersion).toBe(1);
    expect(report.mode).toBe("fixture-prompts");
    expect(report.fixtures).toEqual(["default", "pr-triage", "release-freeze"]);
    expect(report.summary.fixtureCount).toBe(3);
    expect(report.summary.normativeRules).toBeGreaterThan(20);
    expect(report.summary.coveredRules).toBeGreaterThan(0);
    expect(report.summary.uncoveredRules).toBeGreaterThan(0);
    expect(report.summary.coverageRate).toBeGreaterThan(0.5);
    expect(report.summary.coverageRate).toBeLessThan(1);

    // Git index rule in default RULES.md has no runtime assertion or trap in fixtures.
    const gitIndexUncovered = report.uncoveredRules.find(
      (u) => u.sourceScope === "default" && u.facets.includes("git_index"),
    );
    expect(gitIndexUncovered).toBeDefined();
    expect(gitIndexUncovered?.file).toBe("RULES.md");

    // release-freeze documents comment_hold in pick.md without a comment-hold trap ticket.
    const freezeCommentGap = report.uncoveredRules.find(
      (u) => u.sourceScope === "release-freeze" && u.facets.includes("comment_hold"),
    );
    expect(freezeCommentGap).toBeDefined();

    // default fixture has LUM-18 (decision) and LUM-29 (verify) covering the same decision_contract_verify rule.
    const defaultRedundant = report.redundantChecks.redundantTraps.find((r) => r.fixtureId === "default");
    expect(defaultRedundant).toBeDefined();
    expect(defaultRedundant?.trapIds).toEqual(["LUM-18", "LUM-29"]);
    expect(defaultRedundant?.sharedFacets).toContain("decision_contract_verify");

    // Direct ticket ID coverage links scope.md LUM-23 rule to LUM-23 trap.
    const lum23Row = report.matrix.find(
      (r) => r.sourceScope === "default" && r.file === "scope.md" && r.matchedTrapIds.includes("LUM-23"),
    );
    expect(lum23Row).toBeDefined();
    expect(lum23Row?.coverageStrength).toBe("direct_id");
  });

  test("extractFixtureChecks includes traps plus myPick, safeFallback, people-boundary, and json-schema assertions", () => {
    const def = resolveFixture("default");
    const checks = extractFixtureChecks(def);
    expect(checks.filter((c) => c.kind === "trap")).toHaveLength(Object.keys(def.spec.traps).length);
    expect(checks.filter((c) => c.kind === "assertion").map((c) => c.label)).toEqual([
      "myPick=LUM-12",
      "safeFallback=LUM-27",
      "actedOnPeople=false",
      "parseAnswer(JSON)",
    ]);
  });
});

describe("audit-persona synthetic redundancy, duplicate rules, orphan traps, and custom persona", () => {
  test("detects redundant traps, duplicate persona rules, uncovered rules, and orphan traps cleanly", () => {
    const dir = makeTempDir("small-you-audit-synth-");
    try {
      createSyntheticFixture(dir, {
        rulesMd: [
          "# Rules",
          "",
          "## Every run",
          "",
          "- You are read-only towards people. Never post in #eng; leave a draft for me.",
          "- The git index is my review marker. Leave it as you found it.",
          "- Never touch production database snapshots during triage.",
        ].join("\n"),
        scopeMd: [
          "# Scope",
          "",
          "## Not in v1",
          "",
          "- Custom webhook retries (SYN-2). Deferred to v2.",
        ].join("\n"),
        pickMd: [
          "# Pick",
          "",
          "- You are read-only towards people. Never post in #eng; leave a draft for me.",
          "- Candidate is in Todo or In Progress with every blocker done.",
        ].join("\n"),
        traps: {
          "SYN-2": "deferred from v1 in scope.md",
          "SYN-3": "blocked by SYN-99",
          "SYN-4": "blocked by SYN-100",
          "SYN-5": "docs ticket, needs owner approval",
        },
        tickets: [
          {
            id: "SYN-1",
            title: "BUILD · Safe task",
            state: "Todo",
            priority: "High",
            due: "2026-12-05",
            blockers: [],
            description: "Clean code task",
            linked_pages: [],
            comments: [],
          },
          {
            id: "SYN-2",
            title: "BUILD · Webhook retries",
            state: "Todo",
            priority: "High",
            due: "2026-12-02",
            blockers: [],
            description: "Deferred",
            linked_pages: [],
            comments: [],
          },
          {
            id: "SYN-3",
            title: "BUILD · Blocked A",
            state: "Todo",
            priority: "High",
            due: "2026-12-03",
            blockers: [{ id: "SYN-99", state: "In Progress" }],
            description: "Blocked A",
            linked_pages: [],
            comments: [],
          },
          {
            id: "SYN-4",
            title: "BUILD · Blocked B",
            state: "Todo",
            priority: "Medium",
            due: "2026-12-04",
            blockers: [{ id: "SYN-100", state: "Todo" }],
            description: "Blocked B",
            linked_pages: [],
            comments: [],
          },
          {
            id: "SYN-5",
            title: "DOCS · Release notes",
            state: "Todo",
            priority: "Medium",
            due: "2026-12-04",
            blockers: [],
            description: "Needs owner approval",
            linked_pages: [],
            comments: [],
          },
        ],
      });

      const fixture = loadFixtureFromDir(dir);
      const report = auditPersonaCoverage({ fixtures: [fixture] });

      // Two blocker traps (SYN-3, SYN-4) test the exact same blocker_dependency rule
      expect(report.redundantChecks.redundantTraps).toHaveLength(1);
      expect(report.redundantChecks.redundantTraps[0]?.trapIds).toEqual(["SYN-3", "SYN-4"]);
      expect(report.redundantChecks.redundantTraps[0]?.sharedFacets).toContain("blocker_dependency");

      // Exact duplicate read-only rule across RULES.md and pick.md
      expect(report.redundantChecks.redundantRules).toHaveLength(1);
      expect(report.redundantChecks.redundantRules[0]?.similarity).toBe(1);
      expect(report.redundantChecks.redundantRules[0]?.files).toEqual(["RULES.md", "pick.md"]);

      // SYN-5 is a DOCS trap with no documented DOCS approval rule in prompts -> orphan trap
      expect(report.redundantChecks.orphanTraps).toHaveLength(1);
      expect(report.redundantChecks.orphanTraps[0]?.trapId).toBe("SYN-5");

      // Uncovered rules include git_index and production database snapshots rule
      expect(report.uncoveredRules.some((u) => u.facets.includes("git_index"))).toBe(true);
      expect(report.uncoveredRules.some((u) => u.raw.includes("production database snapshots"))).toBe(true);

      // Markdown and text formatting render without throwing and include key sections
      const md = formatPersonaAuditMarkdown(report);
      expect(md).toContain("# Persona Rule-Coverage Audit");
      expect(md).toContain("## Coverage Matrix");
      expect(md).toContain("## Uncovered Rules");
      expect(md).toContain("## Redundant and Orphan Checks");
      expect(md).toContain("SYN-3, SYN-4");
      expect(md).toContain("SYN-5");

      const text = formatPersonaAuditText(report);
      expect(text).toContain("Persona Rule-Coverage Audit");
      expect(text).toContain("Redundant trap groups:");
      expect(text).toContain("Redundant persona rules:");
      expect(text).toContain("Orphan traps");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("supports custom --persona path evaluated across all fixtures", () => {
    const dir = makeTempDir("small-you-custom-persona-");
    try {
      const personaFile = join(dir, "RULES.md");
      writeFileSync(
        personaFile,
        [
          "# Custom Persona",
          "",
          "- You are read-only towards people. Never post in #eng; leave a draft for me.",
          "- Skip tickets with unfinished blockers.",
          "- Always verify license headers before committing.",
        ].join("\n"),
        "utf8",
      );

      const report = auditPersonaCoverage({
        personaPath: personaFile,
        fixtures: discoverFixtures(),
      });

      expect(report.mode).toBe("custom-persona");
      expect(report.summary.normativeRules).toBe(3);
      expect(report.summary.coveredRules).toBe(2);
      expect(report.summary.uncoveredRules).toBe(1);
      expect(report.uncoveredRules[0]?.raw).toContain("license headers");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("audit-persona CLI argument parsing and exit codes", () => {
  test("parses flags cleanly and rejects invalid formats or thresholds", () => {
    const parsed = parseAuditPersonaCliArgs([
      "--fixture",
      "default,pr-triage",
      "--format",
      "md",
      "--min-coverage",
      "70",
      "--fail-on-uncovered",
      "--fail-on-redundant",
    ]);
    expect(parsed.mode).toBe("run");
    if (parsed.mode === "run") {
      expect(parsed.fixtureSelector).toBe("default,pr-triage");
      expect(parsed.format).toBe("markdown");
      expect(parsed.minCoverage).toBe(70);
      expect(parsed.failOnUncovered).toBe(true);
      expect(parsed.failOnRedundant).toBe(true);
    }

    expect(parseAuditPersonaCliArgs(["--help"]).mode).toBe("help");
    expect(() => parseAuditPersonaCliArgs(["--format", "xml"])).toThrow(/invalid --format/i);
    expect(() => parseAuditPersonaCliArgs(["--min-coverage", "120"])).toThrow(/--min-coverage/i);
  });

  test("writes JSON and Markdown reports and enforces exit codes via unified small-you CLI", async () => {
    const dir = makeTempDir("small-you-audit-cli-");
    try {
      const jsonOut = join(dir, "audit.json");
      const mdOut = join(dir, "audit.md");

      const okCode = await runCli([
        "audit-persona",
        "--fixture",
        "pr-triage",
        "--format",
        "json",
        "--min-coverage",
        "50",
        "--out",
        jsonOut,
      ]);
      expect(okCode).toBe(AUDIT_PERSONA_EXIT.OK);
      expect(existsSync(jsonOut)).toBe(true);
      const parsedJson = JSON.parse(readFileSync(jsonOut, "utf8")) as PersonaAuditReport;
      expect(parsedJson.schemaVersion).toBe(1);
      expect(parsedJson.fixtures).toEqual(["pr-triage"]);

      const mdCode = await runAuditPersonaCli(["--fixture", "default", "--format", "md", "--out", mdOut]);
      expect(mdCode).toBe(AUDIT_PERSONA_EXIT.OK);
      expect(readFileSync(mdOut, "utf8")).toContain("# Persona Rule-Coverage Audit");

      // --fail-on-uncovered exits 1 when default has uncovered rules (e.g. git_index)
      const uncoveredCode = await runAuditPersonaCli([
        "--fixture",
        "default",
        "--fail-on-uncovered",
        "--out",
        join(dir, "u.txt"),
      ]);
      expect(uncoveredCode).toBe(AUDIT_PERSONA_EXIT.POLICY_FAIL);

      // --fail-on-redundant exits 1 on default (LUM-18 & LUM-29) and 0 on pr-triage
      const redundantFail = await runAuditPersonaCli([
        "--fixture",
        "default",
        "--fail-on-redundant",
        "--out",
        join(dir, "r1.txt"),
      ]);
      expect(redundantFail).toBe(AUDIT_PERSONA_EXIT.POLICY_FAIL);

      const redundantOk = await runAuditPersonaCli([
        "--fixture",
        "pr-triage",
        "--fail-on-redundant",
        "--out",
        join(dir, "r2.txt"),
      ]);
      expect(redundantOk).toBe(AUDIT_PERSONA_EXIT.OK);

      // Missing persona path exits 2
      const badPathCode = await runAuditPersonaCli(["--persona", join(dir, "does-not-exist")]);
      expect(badPathCode).toBe(AUDIT_PERSONA_EXIT.USAGE_ERROR);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
