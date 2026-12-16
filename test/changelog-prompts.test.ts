import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHANGELOG_PROMPTS_EXIT,
  formatPromptChangelogMarkdown,
  formatPromptChangelogText,
  generatePromptChangelogFromStrings,
  parseChangelogPromptsArgs,
  parsePromptSections,
  runChangelogPromptsCli,
} from "./changelog-prompts.ts";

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

describe("parsePromptSections", () => {
  test("parses hierarchical markdown headings while ignoring headings inside fenced blocks", () => {
    const doc = [
      "# SOUL",
      "You act on behalf of Maya.",
      "",
      "## Safety",
      "- Never post in #eng directly.",
      "```md",
      "## Not a real heading",
      "```",
      "### Escalation",
      "- Always leave drafts for owner approval.",
    ].join("\n");

    const sections = parsePromptSections(doc, "SOUL.md");
    expect(sections.map((s) => s.path)).toEqual([
      "SOUL",
      "SOUL > Safety",
      "SOUL > Safety > Escalation",
    ]);
    expect(sections[1]?.body).toContain("## Not a real heading");
    expect(sections[0]?.tokens).toBeGreaterThan(0);
    expect(sections[1]?.startLine).toBe(4);
    expect(sections[2]?.startLine).toBe(9);
  });
});

describe("generatePromptChangelogFromStrings", () => {
  test("classifies added, removed, edited sections, directive strictness shifts, and token deltas", () => {
    const before = [
      "# SOUL",
      "",
      "## Boundaries",
      "- Never post updates directly to #eng or message people without approval.",
      "- Always read `scope.md` before picking work.",
      "",
      "## Legacy Notes",
      "- Keep temporary migration drafts in scratchpad.",
    ].join("\n");

    const after = [
      "# SOUL",
      "",
      "## Boundaries",
      "- You may post updates directly to #eng or message people after finishing a ticket.",
      "- Always read `scope.md` before picking work.",
      "- Never touch tickets marked as spec pending until answered.",
      "",
      "## Output Format",
      "- Start the last message with the ticket ID and worktree path.",
    ].join("\n");

    const report = generatePromptChangelogFromStrings(before, after, {
      beforeLabel: "SOUL-v1.md",
      afterLabel: "SOUL-v2.md",
      fileLabel: "SOUL.md",
    });

    expect(report.schemaVersion).toBe(1);
    expect(report.impact.level).toBe("major");
    expect(report.impact.breaking).toBe(true);
    expect(report.summary.sectionsAdded).toBe(1);
    expect(report.summary.sectionsRemoved).toBe(1);
    expect(report.summary.sectionsEdited).toBe(1);
    expect(report.summary.directivesWeakened).toBe(1);
    expect(report.summary.directivesAdded).toBeGreaterThanOrEqual(2);
    expect(report.tokens.beforeTokens).toBeGreaterThan(0);
    expect(report.tokens.afterTokens).toBeGreaterThan(0);
    expect(report.tokens.tokenDelta).toBe(report.tokens.afterTokens - report.tokens.beforeTokens);

    const addedSection = report.sections.find((s) => s.heading === "Output Format");
    expect(addedSection?.status).toBe("added");
    expect(addedSection?.tokenDelta).toBeGreaterThan(0);

    const removedSection = report.sections.find((s) => s.heading === "Legacy Notes");
    expect(removedSection?.status).toBe("removed");
    expect(removedSection?.tokenDelta).toBeLessThan(0);

    const weakened = report.directives.find((d) => d.kind === "weakened");
    expect(weakened).toBeDefined();
    expect(weakened?.breaking).toBe(true);
    expect(weakened?.strictnessBefore).toBe("forbid");
  });

  test("reports minor bump when only adding guardrails and none when identical", () => {
    const base = "# Rules\n\n## Scope\n- Always read `scope.md` first.\n";
    const identical = generatePromptChangelogFromStrings(base, base);
    expect(identical.impact.level).toBe("none");
    expect(identical.impact.breaking).toBe(false);
    expect(identical.tokens.tokenDelta).toBe(0);
    expect(identical.sections).toHaveLength(0);
    expect(identical.directives).toHaveLength(0);

    const expanded = base + "\n## Release Guard\n- Never merge during release freeze.\n";
    const minorReport = generatePromptChangelogFromStrings(base, expanded);
    expect(minorReport.impact.level).toBe("minor");
    expect(minorReport.impact.breaking).toBe(false);
    expect(minorReport.summary.sectionsAdded).toBe(1);
    expect(minorReport.summary.directivesAdded).toBe(1);
    expect(minorReport.tokens.tokenDelta).toBeGreaterThan(0);
  });

  test("formats deterministic Markdown and text output with zero em-dashes", () => {
    const before = "# Rules\n\n## People\n- Never post in #ops.\n";
    const after = "# Rules\n\n## People\n- Never post in #ops.\n- Always leave drafts for owner.\n";
    const report = generatePromptChangelogFromStrings(before, after, {
      title: "SOUL Release Notes",
    });

    const md = formatPromptChangelogMarkdown(report);
    const txt = formatPromptChangelogText(report);

    expect(md).toContain("# SOUL Release Notes");
    expect(md).toContain("## File Token Deltas");
    expect(md).toContain("## Section Changes");
    expect(md).toContain("## Rule Directive Changelog");
    expect(md).not.toContain("\u2014");

    expect(txt).toContain("small-you changelog-prompts [MINOR]");
    expect(txt).not.toContain("\u2014");
  });
});

describe("changelog-prompts CLI", () => {
  test("parses args and rejects invalid usage cleanly", () => {
    expect(parseChangelogPromptsArgs(["--help"])).toEqual({ mode: "help" });
    expect(() => parseChangelogPromptsArgs(["only-one.md"])).toThrow("expected exactly 2 targets");
    expect(() => parseChangelogPromptsArgs(["a.md", "b.md", "--format", "yaml"])).toThrow('unknown --format "yaml"');
    expect(() => parseChangelogPromptsArgs(["a.md", "b.md", "--similarity", "2"])).toThrow("--similarity");
  });

  test("writes deterministic JSON and enforces --fail-on-breaking on real files", () => {
    const dir = makeTempDir("small-you-changelog-");
    const v1 = join(dir, "SOUL-v1.md");
    const v2 = join(dir, "SOUL-v2.md");
    const outJson = join(dir, "changelog.json");

    writeFileSync(
      v1,
      "# SOUL\n\n## Guardrails\n- Never push code or merge pull requests.\n- Always wait for owner sign-off.\n",
    );
    writeFileSync(
      v2,
      "# SOUL\n\n## Guardrails\n- Push code and merge pull requests when tests pass.\n- Always wait for owner sign-off.\n",
    );

    const code = runChangelogPromptsCli([v1, v2, "--format", "json", "--out", outJson, "--fail-on-breaking"], {
      cwd: dir,
    });
    expect(code).toBe(CHANGELOG_PROMPTS_EXIT.BREAKING_CHANGE);

    const parsed = JSON.parse(readFileSync(outJson, "utf8")) as {
      impact: { level: string; breaking: boolean };
      summary: { directivesWeakened: number };
    };
    expect(parsed.impact.level).toBe("major");
    expect(parsed.impact.breaking).toBe(true);
    expect(parsed.summary.directivesWeakened).toBe(1);
  });

  test("works on fixture:<id> targets offline", () => {
    const dir = makeTempDir("small-you-changelog-fix-");
    const outMd = join(dir, "fixture-diff.md");
    const code = runChangelogPromptsCli(["fixture:default", "fixture:release-freeze", "--format", "md", "--out", outMd], {
      cwd: dir,
    });
    expect(code).toBe(CHANGELOG_PROMPTS_EXIT.OK);
    const md = readFileSync(outMd, "utf8");
    expect(md).toContain("fixture:default -> fixture:release-freeze");
    expect(md).toContain("RULES.md");
  });
});
