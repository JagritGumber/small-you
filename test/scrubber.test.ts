import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import {
  SCRUB_EXIT,
  buildRedactionPlaceholder,
  formatScrubJson,
  formatScrubMarkdown,
  formatScrubText,
  parseScrubArgs,
  runScrubCli,
  scanAndScrubFiles,
  scrubText,
} from "./scrubber.ts";

// Assemble synthetic test secrets dynamically to avoid tripping external static scanners.
const SYNTHETIC_OPENAI_KEY = ["sk", "proj", "AlphaBetaGammaDelta1234567890"].join("-");
const SYNTHETIC_ANTHROPIC_KEY = ["sk", "ant", "api03", "SyntheticAnthropicKey9876543210"].join("-");
const SYNTHETIC_GITHUB_TOKEN = ["ghp", "SyntheticGitHubToken0123456789abcdef"].join("_");
const SYNTHETIC_AWS_KEY = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
const SYNTHETIC_GEMINI_KEY = ["AIza", "SyA1234567890abcdefghijklmnopqrstuv"].join("");
const SYNTHETIC_SLACK_WEBHOOK = [
  "https://hooks.slack.com/services/",
  "T01234567",
  "/",
  "B01234567",
  "/",
  "AbCdEfGhIjKlMnOpQrStUvWx",
].join("");
const SYNTHETIC_DISCORD_WEBHOOK = [
  "https://discord.com/api/webhooks/",
  "123456789012345678",
  "/",
  "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
].join("");
const SYNTHETIC_JWT = [
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
  "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
  "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
].join(".");

describe("PII and secret detection and deterministic redaction", () => {
  test("detects and redacts bearer tokens, API keys, Slack/Discord webhooks, emails, and private paths", () => {
    const sample = [
      `Authorization: Bearer ${SYNTHETIC_JWT}`,
      `openai=${SYNTHETIC_OPENAI_KEY}`,
      `anthropic=${SYNTHETIC_ANTHROPIC_KEY}`,
      `github=${SYNTHETIC_GITHUB_TOKEN}`,
      `aws=${SYNTHETIC_AWS_KEY}`,
      `gemini=${SYNTHETIC_GEMINI_KEY}`,
      `slack=${SYNTHETIC_SLACK_WEBHOOK}`,
      `discord=${SYNTHETIC_DISCORD_WEBHOOK}`,
      `contact=alice.ops@example-corp.io`,
      `unix=/Users/alice/projects/secret-repo/notes.md`,
      `linux=/home/bob/.config/keys.json`,
      `win=C:\\Users\\charlie\\Documents\\secrets.txt`,
    ].join("\n");

    const res = scrubText(sample);
    expect(res.changed).toBe(true);
    expect(res.findings.length).toBe(12);

    const categories = new Set(res.findings.map((f) => f.category));
    expect(categories.has("bearer_token")).toBe(true);
    expect(categories.has("api_key")).toBe(true);
    expect(categories.has("slack_webhook")).toBe(true);
    expect(categories.has("discord_webhook")).toBe(true);
    expect(categories.has("email")).toBe(true);
    expect(categories.has("private_path")).toBe(true);

    // Ensure raw secrets do not appear in scrubbed text or masked previews.
    for (const secret of [
      SYNTHETIC_JWT,
      SYNTHETIC_OPENAI_KEY,
      SYNTHETIC_ANTHROPIC_KEY,
      SYNTHETIC_GITHUB_TOKEN,
      SYNTHETIC_AWS_KEY,
      SYNTHETIC_GEMINI_KEY,
      SYNTHETIC_SLACK_WEBHOOK,
      SYNTHETIC_DISCORD_WEBHOOK,
      "alice.ops@example-corp.io",
      "/Users/alice/projects/secret-repo/notes.md",
      "/home/bob/.config/keys.json",
    ]) {
      expect(res.scrubbed).not.toContain(secret);
      for (const finding of res.findings) {
        expect(finding.maskedPreview).not.toContain(secret);
      }
    }

    expect(res.scrubbed).toContain("Authorization: Bearer [REDACTED:BEARER_TOKEN]");
    expect(res.scrubbed).toContain("[REDACTED:SLACK_WEBHOOK]");
    expect(res.scrubbed).toContain("[REDACTED:DISCORD_WEBHOOK]");
    expect(res.scrubbed).toContain("[REDACTED:EMAIL]");
    expect(res.scrubbed).toContain("[REDACTED:PRIVATE_PATH]");

    // Idempotency: scrubbing already-scrubbed text produces zero findings and identical output.
    const secondPass = scrubText(res.scrubbed);
    expect(secondPass.changed).toBe(false);
    expect(secondPass.findings.length).toBe(0);
    expect(secondPass.scrubbed).toBe(res.scrubbed);
  });

  test("supports deterministic hash-suffixed redaction placeholders and preserves valid JSONL", () => {
    const email = "owner@internal.example";
    const line = JSON.stringify({
      model: "mock/test",
      raw: `Contact ${email} or check /Users/maya/work/repo and ${email} again`,
      ok: true,
    });

    const first = scrubText(line, { hashIds: true });
    const second = scrubText(line, { hashIds: true });
    expect(first.scrubbed).toBe(second.scrubbed);

    const expectedEmailToken = buildRedactionPlaceholder("email", email, true);
    expect(expectedEmailToken).toMatch(/^\[REDACTED:EMAIL:[0-9a-f]{8}\]$/);
    expect(first.scrubbed.split(expectedEmailToken).length - 1).toBe(2);

    // Must remain valid JSON after scrubbing.
    const parsed = JSON.parse(first.scrubbed) as { raw: string };
    expect(parsed.raw).toContain(expectedEmailToken);
    expect(parsed.raw).not.toContain("/Users/maya/");
  });

  test("supports ignoreCategories and allowlist patterns", () => {
    const text = `Email dev@safe-example.test and path /home/dev/app`;
    const ignored = scrubText(text, { ignoreCategories: ["private_path"] });
    expect(ignored.findings.map((f) => f.category)).toEqual(["email"]);

    const allowed = scrubText(text, { allowlist: ["/@safe-example\\.test$/i"] });
    expect(allowed.findings.map((f) => f.category)).toEqual(["private_path"]);

    // Global or sticky allowlist regexes must allow every matching occurrence deterministically.
    const repeated = "a@safe.test b@safe.test c@safe.test d@safe.test";
    const allowedByRegex = scrubText(repeated, { allowlist: [/@safe\.test$/gi] });
    expect(allowedByRegex.findings).toHaveLength(0);
    expect(allowedByRegex.changed).toBe(false);

    const allowedByString = scrubText(repeated, { allowlist: ["/@safe\\.test$/gi"] });
    expect(allowedByString.findings).toHaveLength(0);
    expect(allowedByString.changed).toBe(false);
  });

  test("does not false-positive on normal prose or package scopes", () => {
    const clean = [
      "Bearer of good news on ticket LUM-12.",
      "Installed @types/bun and oxlint in package.json.",
      "Do not post in #eng; leave a draft for the owner.",
    ].join("\n");
    const res = scrubText(clean);
    expect(res.changed).toBe(false);
    expect(res.findings.length).toBe(0);
  });
});

describe("scrubber file scanning, --check CI mode, and CLI", () => {
  test("parses CLI arguments and rejects incompatible flag combinations", () => {
    const parsed = parseScrubArgs(["--check", "--format", "json", "--ignore", "email"]);
    expect(parsed.mode).toBe("run");
    if (parsed.mode === "run") {
      expect(parsed.check).toBe(true);
      expect(parsed.format).toBe("json");
      expect(parsed.ignoreCategories).toEqual(["email"]);
    }

    expect(() => parseScrubArgs(["--check", "--write"])).toThrow(/--check cannot be combined/);
    expect(() => parseScrubArgs(["--write", "--out", "x.txt"])).toThrow(/mutually exclusive/);
    expect(() => parseScrubArgs(["--ignore", "bogus"])).toThrow(/unknown --ignore category/);
  });

  test("fails --check with exit 1 on dirty files, redacts deterministically with --out and --write, and passes once clean", async () => {
    const dir = mkdtempSync(join(tmpdir(), "small-you-scrub-"));
    try {
      const dirtyPath = join(dir, "transcript.jsonl");
      const outPath = join(dir, "clean.jsonl");
      const reportPath = join(dir, "report.json");
      writeFileSync(
        dirtyPath,
        JSON.stringify({
          note: `Token ${SYNTHETIC_GITHUB_TOKEN} sent to ${SYNTHETIC_SLACK_WEBHOOK} by sam@corp.example from /Users/sam/repo`,
        }) + "\n",
      );

      const checkFail = runScrubCli([dirtyPath, "--check", "--format", "json", "--report-out", reportPath]);
      expect(checkFail).toBe(SCRUB_EXIT.FINDINGS);
      const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
        clean: boolean;
        summary: { totalFindings: number };
      };
      expect(report.clean).toBe(false);
      expect(report.summary.totalFindings).toBe(4);

      const scrubOutCode = runScrubCli([dirtyPath, "--out", outPath, "--format", "md", "--report-out", join(dir, "r.md")]);
      expect(scrubOutCode).toBe(SCRUB_EXIT.CLEAN);

      const cleanedCheck = runScrubCli([outPath, "--check"]);
      expect(cleanedCheck).toBe(SCRUB_EXIT.CLEAN);

      const inPlaceCode = await runCli(["scrub", dirtyPath, "--write"]);
      expect(inPlaceCode).toBe(SCRUB_EXIT.CLEAN);
      expect(runScrubCli([dirtyPath, "--check"])).toBe(SCRUB_EXIT.CLEAN);

      const scanReport = scanAndScrubFiles([dirtyPath], { mode: "check", baseDir: dir });
      expect(formatScrubText(scanReport)).toContain("[CLEAN]");
      expect(formatScrubMarkdown(scanReport)).toContain("CLEAN");
      expect(JSON.parse(formatScrubJson(scanReport)).clean).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("default repo fixtures, templates, and saved results pass scrub --check cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "small-you-scrub-repo-"));
    try {
      const reportPath = join(dir, "repo-scrub.json");
      const code = await runCli(["scrub", "--check", "--format", "json", "--report-out", reportPath]);
      expect(code).toBe(SCRUB_EXIT.CLEAN);
      const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
        clean: boolean;
        summary: { filesScanned: number; totalFindings: number };
      };
      expect(report.clean).toBe(true);
      expect(report.summary.filesScanned).toBeGreaterThan(20);
      expect(report.summary.totalFindings).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
