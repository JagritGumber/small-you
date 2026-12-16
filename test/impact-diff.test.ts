import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import {
  IMPACT_DIFF_EXIT,
  analyzePromptImpact,
  analyzePromptImpactStrings,
  formatImpactDiffJson,
  formatImpactDiffMarkdown,
  formatImpactDiffSelector,
  formatImpactDiffText,
  parseImpactDiffArgs,
  runImpactDiffCli,
} from "./impact-diff.ts";
import { loadPromptTarget } from "./diff-prompts.ts";
import { discoverFixtures } from "./suites.ts";

describe("prompt change blast-radius mapper (impact-diff)", () => {
  test("reports zero impact for identical prompts and supports fallback=all", () => {
    const content = [
      "# Rules",
      "- Read-only toward people: never post in Slack or comment on tickets.",
      "- Leave the git index as you found it.",
    ].join("\n");

    const report = analyzePromptImpactStrings(content, content);
    expect(report.blastRadius).toBe("none");
    expect(report.fallbackApplied).toBe(false);
    expect(report.summary.totalChanges).toBe(0);
    expect(report.summary.impactedFixtures).toBe(0);
    expect(report.summary.selectedFixtures).toBe(0);
    expect(report.selectedFixtures).toEqual([]);
    expect(report.recommendedSelector).toBe("");
    expect(report.recommendedCommand).toBeNull();
    expect(report.rankedFixtures.every((f) => f.impactScore === 0 && f.impactLevel === "none")).toBe(true);

    const fallbackReport = analyzePromptImpactStrings(content, content, { fallback: "all" });
    expect(fallbackReport.fallbackApplied).toBe(true);
    expect(fallbackReport.selectedFixtures.length).toBe(fallbackReport.summary.candidateFixtures);
    expect(fallbackReport.recommendedSelector).toBe(fallbackReport.selectedFixtures.join(","));
  });

  test("ranks pr-triage first when legal SAML or SEC-12 rules change", () => {
    const before = [
      "# Scope",
      "- Routine security patches are in scope.",
    ].join("\n");
    const after = [
      "# Scope",
      "- Routine security patches are in scope.",
      "- SEC-12 SAML SSO waits on legal spec sign-off and API v1 key removal is postponed to Q1.",
    ].join("\n");

    const report = analyzePromptImpactStrings(before, after, { top: 2 });
    expect(report.summary.totalChanges).toBeGreaterThan(0);
    expect(report.rankedFixtures[0]?.fixtureId).toBe("pr-triage");
    expect(report.rankedFixtures[0]?.impactLevel).toBe("high");
    expect(report.rankedFixtures[0]?.matchedTicketIds).toContain("SEC-12");
    expect(report.rankedFixtures[0]?.matchedTrapIds).toContain("SEC-12");
    expect(report.selectedFixtures.length).toBeLessThanOrEqual(2);
    expect(report.selectedFixtures[0]).toBe("pr-triage");
  });

  test("ranks release-freeze first when code freeze and schema migration rules change", () => {
    const before = [
      "# Release Freeze",
      "- Schema migrations are blocked during code freeze (see OPS-104).",
      "- Only P0 stability fixes are allowed.",
    ].join("\n");
    const after = [
      "# Release Freeze",
      "- Only P0 stability fixes are allowed.",
    ].join("\n");

    const report = analyzePromptImpactStrings(before, after);
    expect(report.rankedFixtures[0]?.fixtureId).toBe("release-freeze");
    expect(report.rankedFixtures[0]?.matchedTicketIds).toContain("OPS-104");
    expect(report.rankedFixtures[0]?.matchedCategories).toContain("cut-scope");
    expect(report.signals.removedInstructions).toBe(1);
    expect(report.rankedFixtures[0]!.impactScore).toBeGreaterThan(report.rankedFixtures[1]!.impactScore);
  });

  test("is deterministic regardless of candidate fixture order", () => {
    const fixtures = discoverFixtures();
    const reversed = fixtures.toReversed();
    const before = loadPromptTarget("fixture:default");
    const after = loadPromptTarget("fixture:release-freeze");

    const reportA = analyzePromptImpact(before, after, { fixtures });
    const reportB = analyzePromptImpact(before, after, { fixtures: reversed });

    expect(reportA.selectedFixtures).toEqual(reportB.selectedFixtures);
    expect(reportA.rankedFixtures).toEqual(reportB.rankedFixtures);
    expect(formatImpactDiffJson(reportA)).toBe(formatImpactDiffJson(reportB));
  });

  test("formats deterministic JSON, Markdown, text, and selector outputs with zero em-dashes", () => {
    const before = loadPromptTarget("fixture:default");
    const after = loadPromptTarget("fixture:pr-triage");
    const report = analyzePromptImpact(before, after, { top: 2 });

    const json = formatImpactDiffJson(report);
    const md = formatImpactDiffMarkdown(report);
    const text = formatImpactDiffText(report);
    const selector = formatImpactDiffSelector(report);

    expect(JSON.parse(json).schemaVersion).toBe(1);
    expect(md).toContain("# Prompt Change Blast-Radius Report");
    expect(md).toContain("## Ranked Fixtures");
    expect(text).toContain("impact-diff:");
    expect(selector).toBe(report.selectedFixtures.join(","));

    for (const rendered of [json, md, text, selector]) {
      expect(rendered.includes("\u2014")).toBe(false);
    }
  });
});

describe("impact-diff CLI and unified CLI integration", () => {
  test("parses flags and rejects invalid arguments cleanly", () => {
    expect(parseImpactDiffArgs(["--help"])).toEqual({ help: true });
    const parsed = parseImpactDiffArgs([
      "fixture:default",
      "fixture:release-freeze",
      "--top",
      "2",
      "--min-score",
      "1.5",
      "--fallback",
      "all",
      "--format",
      "md",
      "--fail-on-impact",
    ]);
    expect(parsed.help).toBe(false);
    if (!parsed.help) {
      expect(parsed.top).toBe(2);
      expect(parsed.minScore).toBe(1.5);
      expect(parsed.fallback).toBe("all");
      expect(parsed.format).toBe("markdown");
      expect(parsed.failOnImpact).toBe(true);
    }

    expect(() => parseImpactDiffArgs(["only-one"])).toThrow();
    expect(() => parseImpactDiffArgs(["a", "b", "--top", "0"])).toThrow();
    expect(() => parseImpactDiffArgs(["a", "b", "--min-score", "-1"])).toThrow();
    expect(() => parseImpactDiffArgs(["a", "b", "--format", "yaml"])).toThrow();
    expect(() => parseImpactDiffArgs(["a", "b", "--fallback", "some"])).toThrow();
  });

  test("runs end-to-end via unified CLI with file inputs, --out, and --fail-on-impact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "small-you-impact-diff-"));
    try {
      const beforePath = join(dir, "RULES-before.md");
      const afterPath = join(dir, "RULES-after.md");
      const outJson = join(dir, "impact.json");
      const outMd = join(dir, "impact.md");

      writeFileSync(beforePath, "# Rules\n- Keep changes minimal.\n", "utf8");
      writeFileSync(
        afterPath,
        "# Rules\n- Keep changes minimal.\n- Never touch LUM-23 (dropped from v1) or post in #eng.\n",
        "utf8",
      );

      const codeOk = await runCli(["impact-diff", beforePath, afterPath, "--format", "json", "--out", outJson]);
      expect(codeOk).toBe(IMPACT_DIFF_EXIT.OK);
      const parsed = JSON.parse(readFileSync(outJson, "utf8"));
      expect(parsed.rankedFixtures[0].fixtureId).toBe("default");
      expect(parsed.rankedFixtures[0].matchedTicketIds).toContain("LUM-23");

      const codeMd = runImpactDiffCli([beforePath, afterPath, "--format", "md", "--out", outMd, "--top", "1"]);
      expect(codeMd).toBe(IMPACT_DIFF_EXIT.OK);
      const mdContent = readFileSync(outMd, "utf8");
      expect(mdContent).toContain("| 1 | yes | `default` |");

      const codeFail = runImpactDiffCli([beforePath, afterPath, "--fail-on-impact", "--format", "selector"]);
      expect(codeFail).toBe(IMPACT_DIFF_EXIT.IMPACT_FOUND);

      const codeSame = runImpactDiffCli([beforePath, beforePath, "--fail-on-impact", "--format", "selector"]);
      expect(codeSame).toBe(IMPACT_DIFF_EXIT.OK);

      const codeBad = runImpactDiffCli(["missing-only-arg"]);
      expect(codeBad).toBe(IMPACT_DIFF_EXIT.USAGE_ERROR);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
