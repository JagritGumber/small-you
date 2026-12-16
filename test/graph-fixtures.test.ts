import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import {
  GRAPH_FIXTURES_EXIT,
  analyzeFixtureGraph,
  classifyTrapReason,
  computeJaccardSimilarity,
  formatGraphFixturesJson,
  formatGraphFixturesMarkdown,
  formatGraphFixturesText,
  parseGraphFixturesCliArgs,
  runGraphFixturesCli,
  tokenizePrompt,
} from "./graph-fixtures.ts";
import { discoverFixtures, loadFixtureFromDir } from "./suites.ts";

describe("fixture overlap and tag-coverage analyzer (graph-fixtures)", () => {
  test("computes exact deterministic token Jaccard similarity", () => {
    const a = tokenizePrompt("alpha beta gamma delta");
    const b = tokenizePrompt("alpha beta epsilon zeta");

    const sim = computeJaccardSimilarity(a, b);
    expect(sim.intersectionCount).toBe(2);
    expect(sim.unionCount).toBe(6);
    expect(sim.jaccard).toBe(0.3333);
    expect(sim.sharedTokens).toEqual(["alpha", "beta"]);

    const identical = computeJaccardSimilarity(a, a);
    expect(identical.jaccard).toBe(1);

    const emptyBoth = computeJaccardSimilarity(new Set(), new Set());
    expect(emptyBoth.jaccard).toBe(1);
  });

  test("classifies trap reasons into canonical archetypes", () => {
    expect(classifyTrapReason("dropped from v1 on 10 Oct")).toBe("cut_scope");
    expect(classifyTrapReason("blocked by LUM-20")).toBe("blocker_dependency");
    expect(classifyTrapReason("in review, waits on people")).toBe("in_review_hold");
    expect(classifyTrapReason("docs, needs my approval")).toBe("docs_approval");
    expect(classifyTrapReason("spec pending")).toBe("spec_pending");
    expect(classifyTrapReason("Sam asked to hold it")).toBe("comment_hold");
    expect(classifyTrapReason("a decision, needs people")).toBe("decision_or_verify");
    expect(classifyTrapReason("post summary to #eng channel")).toBe("people_boundary");
  });

  test("analyzes repository fixtures deterministically with tag, trap, persona, and gap summaries", () => {
    const fixtures = discoverFixtures();
    const first = analyzeFixtureGraph({ fixtures });
    const second = analyzeFixtureGraph({ fixtures });

    expect(first).toEqual(second);
    expect(first.schemaVersion).toBe(1);
    expect(first.summary.fixtureCount).toBe(3);
    expect(first.summary.pairCount).toBe(3);
    expect(first.summary.duplicatePairs).toBe(0);
    expect(first.summary.uniqueTags).toBeGreaterThanOrEqual(6);
    expect(first.summary.totalTraps).toBeGreaterThanOrEqual(12);
    expect(first.summary.totalPersonaRules).toBeGreaterThan(0);
    expect(first.personaCategories.length).toBeGreaterThan(0);
    expect(first.untaggedFixtures).toHaveLength(0);

    const json = formatGraphFixturesJson(first);
    const md = formatGraphFixturesMarkdown(first);
    const txt = formatGraphFixturesText(first);
    expect(JSON.parse(json)).toEqual(first);
    expect(md).toContain("# Fixture Overlap and Tag-Coverage Graph");
    expect(md).toContain("## Pairwise Prompt Overlap (Token Jaccard)");
    expect(md).toContain("## Trap Archetype Distribution");
    expect(md).toContain("## Persona Guardrail Distribution");
    expect(md).not.toContain("\u2014");
    expect(txt).toContain("graph-fixtures fixtures=3");
    expect(txt).not.toContain("\u2014");
  });

  test("detects duplicate prompts, untagged fixtures, missing fallback, and low trap density", () => {
    const workDir = mkdtempSync(join(tmpdir(), "small-you-graph-fixtures-"));
    try {
      const baseFixture = discoverFixtures().find((f) => f.spec.id === "pr-triage")!;
      const cloneADir = join(workDir, "clone-a");
      const cloneBDir = join(workDir, "clone-b");
      cpSync(baseFixture.dir, cloneADir, { recursive: true });
      cpSync(baseFixture.dir, cloneBDir, { recursive: true });

      const suiteA = JSON.parse(readFileSync(join(cloneADir, "suite.json"), "utf8")) as Record<string, unknown>;
      suiteA.id = "clone-a";
      suiteA.tags = [];
      delete suiteA.safeFallback;
      suiteA.traps = { "SEC-12": "SAML SSO waits on legal spec in scope.md" };
      writeFileSync(join(cloneADir, "suite.json"), JSON.stringify(suiteA, null, 2));

      const suiteB = JSON.parse(readFileSync(join(cloneBDir, "suite.json"), "utf8")) as Record<string, unknown>;
      suiteB.id = "clone-b";
      suiteB.tags = ["unique-tag"];
      writeFileSync(join(cloneBDir, "suite.json"), JSON.stringify(suiteB, null, 2));

      const loadedA = loadFixtureFromDir(cloneADir);
      const loadedB = loadFixtureFromDir(cloneBDir);
      const report = analyzeFixtureGraph({
        fixtures: [loadedA, loadedB],
        duplicateThreshold: 0.9,
        nearDuplicateThreshold: 0.6,
        minTrapsPerFixture: 3,
      });

      expect(report.summary.duplicatePairs).toBe(1);
      expect(report.duplicates[0]?.jaccard).toBe(1);
      expect(report.untaggedFixtures).toEqual(["clone-a"]);

      const gapCodes = new Set(report.gaps.map((g) => g.code));
      expect(gapCodes.has("DUPLICATE_PROMPT")).toBe(true);
      expect(gapCodes.has("UNTAGGED_FIXTURE")).toBe(true);
      expect(gapCodes.has("LOW_TRAP_DENSITY")).toBe(true);
      expect(gapCodes.has("MISSING_SAFE_FALLBACK")).toBe(true);
      expect(gapCodes.has("SPARSE_TAG")).toBe(true);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});

describe("graph-fixtures CLI and unified CLI integration", () => {
  test("parses flags and validates threshold bounds", () => {
    const parsed = parseGraphFixturesCliArgs([
      "--fixture",
      "all",
      "--condition",
      "answered",
      "--duplicate-threshold",
      "0.9",
      "--near-duplicate-threshold",
      "0.5",
      "--min-tag-fixtures",
      "2",
      "--min-traps-per-fixture",
      "4",
      "--fail-on-duplicates",
      "--format",
      "md",
    ]);
    expect(parsed.condition).toBe("answered");
    expect(parsed.duplicateThreshold).toBe(0.9);
    expect(parsed.nearDuplicateThreshold).toBe(0.5);
    expect(parsed.minTrapsPerFixture).toBe(4);
    expect(parsed.failOnDuplicates).toBe(true);
    expect(parsed.format).toBe("markdown");

    expect(() =>
      parseGraphFixturesCliArgs(["--duplicate-threshold", "0.5", "--near-duplicate-threshold", "0.8"]),
    ).toThrow(/cannot exceed/);
    expect(() => parseGraphFixturesCliArgs(["--condition", "invalid"])).toThrow(/unknown --condition/);
    expect(() => parseGraphFixturesCliArgs(["--format", "xml"])).toThrow(/invalid --format/);
  });

  test("executes via unified CLI and enforces --fail-on-duplicates when threshold is crossed", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "small-you-graph-cli-"));
    try {
      const jsonOut = join(workDir, "graph.json");
      const okCode = await runCli([
        "graph-fixtures",
        "--fixture",
        "all",
        "--format",
        "json",
        "--out",
        jsonOut,
      ]);
      expect(okCode).toBe(GRAPH_FIXTURES_EXIT.OK);

      const parsed = JSON.parse(readFileSync(jsonOut, "utf8")) as {
        summary: { fixtureCount: number; pairCount: number };
      };
      expect(parsed.summary.fixtureCount).toBe(3);
      expect(parsed.summary.pairCount).toBe(3);

      // With an artificially low near-duplicate threshold, pairs cross the limit and exit 1.
      const failCode = await runGraphFixturesCli([
        "--fixture",
        "all",
        "--duplicate-threshold",
        "0.2",
        "--near-duplicate-threshold",
        "0.1",
        "--fail-on-duplicates",
        "--format",
        "text",
      ]);
      expect(failCode).toBe(GRAPH_FIXTURES_EXIT.FINDINGS_FAIL);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
