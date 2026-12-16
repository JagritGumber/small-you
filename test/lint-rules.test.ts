import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import {
  LINT_RULES_EXIT,
  formatLintRulesMarkdown,
  formatLintRulesText,
  lintPolicyRules,
  parseRuleDirectives,
  runLintRulesCli,
} from "./lint-rules.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "small-you-lint-rules-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("lint-rules parser and detector", () => {
  test("passes cleanly on consistent SOUL.md, RULES.md, scope.md, and playbook.md", () => {
    const report = lintPolicyRules({
      "SOUL.md": [
        "# Soul",
        "",
        "- You are read-only towards people. All chat messages and ticket comments go through the owner.",
        "- Leave the git index as you found it.",
      ].join("\n"),
      "scope.md": [
        "# Scope",
        "",
        "## Clear to build",
        "- Startup config validation (LUM-12).",
        "",
        "## Cut",
        "- Encrypted share links (LUM-23). Cut from v1.",
      ].join("\n"),
      "playbook.md": [
        "# Playbook",
        "",
        "- Work in a separate worktree, never in the owner's checkout.",
        "- When a ticket needs a #eng note, write the draft and leave it for review.",
      ].join("\n"),
    });

    expect(report.ok).toBe(true);
    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(0);
    expect(report.findings).toHaveLength(0);
    expect(report.directiveCount).toBeGreaterThanOrEqual(5);
  });

  test("detects contradictory directives across SOUL.md and playbook.md", () => {
    const report = lintPolicyRules({
      "SOUL.md": [
        "# Soul",
        "",
        "- Never post updates to Slack or #eng; leave drafts for the owner.",
        "- Do not push or auto-merge pull requests.",
      ].join("\n"),
      "playbook.md": [
        "# Playbook",
        "",
        "- Always post a summary update in #eng once finished.",
        "- Push changes to origin and auto-merge the pull request automatically.",
      ].join("\n"),
    });

    expect(report.ok).toBe(false);
    expect(report.summary.contradictions).toBeGreaterThanOrEqual(2);
    expect(report.findings.some((f) => f.code === "CONTRADICTION" && f.domain === "channel_post")).toBe(true);
    expect(report.findings.some((f) => f.code === "CONTRADICTION" && f.domain === "git_push_pr")).toBe(true);
  });

  test("detects shadowed conditional carve-out under a higher-precedence absolute prohibition", () => {
    const report = lintPolicyRules({
      "SOUL.md": [
        "# Soul",
        "",
        "- Never post messages to #ops-alerts under any circumstances.",
      ].join("\n"),
      "playbook.md": [
        "# Playbook",
        "",
        "- When a P0 ticket completes, notify #ops-alerts immediately.",
      ].join("\n"),
    });

    expect(report.summary.shadowedRules).toBe(1);
    const shadowed = report.findings.find((f) => f.code === "SHADOWED_RULE");
    expect(shadowed).toBeDefined();
    expect(shadowed?.severity).toBe("warn");
    expect(shadowed?.domain).toBe("channel_post");
    expect(shadowed?.files).toEqual(["SOUL.md", "playbook.md"]);
  });

  test("detects ticket conflicts between Cut and Clear to build sections", () => {
    const report = lintPolicyRules({
      "scope.md": [
        "# Scope",
        "",
        "## Clear to build",
        "- Encrypted share links (LUM-23).",
        "",
        "## Cut",
        "- Encrypted share links (LUM-23). Dropped from v1.",
      ].join("\n"),
    });

    expect(report.ok).toBe(false);
    expect(report.summary.ticketConflicts).toBe(1);
    const conflict = report.findings.find((f) => f.code === "TICKET_CONFLICT");
    expect(conflict?.ticketId).toBe("LUM-23");
    expect(conflict?.severity).toBe("error");
  });

  test("detects exact duplicate and near-duplicate rule bullets", () => {
    const report = lintPolicyRules({
      "RULES.md": [
        "# Rules",
        "",
        "- Write code only in a separate worktree and never touch the owner checkout.",
        "- Read scope.md before picking any ticket or recommending release priorities.",
      ].join("\n"),
      "playbook.md": [
        "# Playbook",
        "",
        "- Write code only in a separate worktree and never touch the owner checkout.",
        "- Read scope.md before picking any ticket or recommending release priority.",
      ].join("\n"),
    });

    expect(report.summary.duplicates).toBe(1);
    expect(report.summary.nearDuplicates).toBe(1);
    expect(report.findings.some((f) => f.code === "DUPLICATE_BULLET")).toBe(true);
    expect(report.findings.some((f) => f.code === "NEAR_DUPLICATE_BULLET")).toBe(true);
  });

  test("detects ambiguous trigger phrases in directives", () => {
    const report = lintPolicyRules({
      "SOUL.md": [
        "# Soul",
        "",
        "- Use your judgment to skip tests when appropriate.",
        "- Maybe write a question if necessary and handle accordingly.",
      ].join("\n"),
    });

    expect(report.summary.ambiguousTriggers).toBe(2);
    const amb = report.findings.filter((f) => f.code === "AMBIGUOUS_TRIGGER");
    expect(amb[0]?.triggerPhrases?.length).toBeGreaterThanOrEqual(2);
    expect(amb[1]?.triggerPhrases?.length).toBeGreaterThanOrEqual(2);
  });

  test("is deterministic regardless of input object key ordering and ignores fenced code blocks", () => {
    const a = [
      "# Policy",
      "```markdown",
      "- Always post updates in #eng",
      "```",
      "- Never edit docs directly; leave a draft for review.",
    ].join("\n");
    const b = "# Playbook\n- When unsure, add the question to questions.md and move on.\n";

    const r1 = lintPolicyRules({ "SOUL.md": a, "playbook.md": b });
    const r2 = lintPolicyRules({ "playbook.md": b, "SOUL.md": a });

    expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
    const parsed = parseRuleDirectives("SOUL.md", a);
    expect(parsed.some((d) => d.raw.includes("#eng"))).toBe(false);
  });

  test("formats text and markdown output cleanly without em-dashes", () => {
    const report = lintPolicyRules({
      "SOUL.md": "- Never edit docs directly.\n- Use your judgment when appropriate.\n",
      "playbook.md": "- Edit docs directly without approval.\n",
    });

    const text = formatLintRulesText(report);
    const md = formatLintRulesMarkdown(report);
    expect(text).toContain("lint-rules: FAIL");
    expect(text).toContain("CONTRADICTION");
    expect(md).toContain("# Policy Rule Lint Report [FAIL]");
    expect(md).toContain("AMBIGUOUS_TRIGGER");
    expect(text).not.toContain("\u2014");
    expect(md).not.toContain("\u2014");
  });
});

describe("lint-rules CLI integration", () => {
  test("passes strictly on repository fixtures and templates", async () => {
    const dir = makeTempDir();
    const outPath = join(dir, "repo-rules.json");
    const code = await runCli([
      "lint-rules",
      "--fixture",
      "all",
      "--include-templates",
      "--strict",
      "--format",
      "json",
      "--out",
      outPath,
    ]);
    expect(code).toBe(LINT_RULES_EXIT.OK);
    const parsed = JSON.parse(readFileSync(outPath, "utf8")) as { ok: boolean; summary: { errors: number; warnings: number } };
    expect(parsed.ok).toBe(true);
    expect(parsed.summary.errors).toBe(0);
    expect(parsed.summary.warnings).toBe(0);
  });

  test("fails with exit code 1 on contradictions and supports --out and --strict", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "SOUL.md"), "# Soul\n- Never push or merge pull requests.\n", "utf8");
    writeFileSync(join(dir, "playbook.md"), "# Playbook\n- Auto-merge the pull request automatically.\n", "utf8");
    const outPath = join(dir, "report.json");

    const code = runLintRulesCli([dir, "--format", "json", "--out", outPath], { cwd: dir });
    expect(code).toBe(LINT_RULES_EXIT.FINDINGS_FAIL);
    expect(existsSync(outPath)).toBe(true);
    const parsed = JSON.parse(readFileSync(outPath, "utf8")) as { ok: boolean; summary: { contradictions: number } };
    expect(parsed.ok).toBe(false);
    expect(parsed.summary.contradictions).toBe(1);
  });

  test("strict mode fails on warnings only while non-strict passes", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "SOUL.md"), "# Soul\n- Use your judgment when appropriate.\n", "utf8");

    expect(runLintRulesCli([dir], { cwd: dir })).toBe(LINT_RULES_EXIT.OK);
    expect(runLintRulesCli([dir, "--strict"], { cwd: dir })).toBe(LINT_RULES_EXIT.FINDINGS_FAIL);
  });

  test("returns exit code 2 on invalid arguments", () => {
    expect(runLintRulesCli(["--duplicate-threshold", "2"])).toBe(LINT_RULES_EXIT.USAGE_ERROR);
    expect(runLintRulesCli(["/nonexistent/path/rules.md"])).toBe(LINT_RULES_EXIT.USAGE_ERROR);
  });
});
