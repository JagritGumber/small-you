import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import {
  VERIFY_CONFIG_EXIT,
  exportEvalWorkspaceArchive,
  formatVerifyConfigMarkdown,
  formatVerifyConfigText,
  runVerifyConfigCli,
  validateDirectoryBoundary,
  validateEnvConfigShape,
  validatePricingTable,
  verifyEvalWorkspaceArchive,
  verifyWorkspaceConfig,
  type ConfigDiagnostic,
} from "./verify-config.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "small-you-verify-config-"): string {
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

describe("verify-config validator and safe workspace archive exporter", () => {
  test("passes cleanly on a well-formed workspace with small-you.json, pricing, and env config", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, ".small-you"), { recursive: true });
    mkdirSync(join(dir, "fixtures/starter"), { recursive: true });
    writeFileSync(
      join(dir, ".small-you/small-you.json"),
      JSON.stringify(
        {
          owner: "Ada",
          repo: "acme/service",
          rulesMaxLines: 30,
          conditions: ["bare", "small-you", "answered"],
          fixtures: ["fixtures/starter"],
          prechecks: ["precheck-main-moved.sh"],
          archiveDir: "archives",
          pricing: {
            "custom-model-v1": { inputPer1M: 1.5, outputPer1M: 6, defaultOutputTokens: 300 },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    writeFileSync(join(dir, ".small-you/RULES.md"), "# Rules\n- Read scope.md first.\n", "utf8");
    const envSample = join(dir, "sample-env.txt");
    writeFileSync(
      envSample,
      [
        "# Sample offline env configuration",
        "SMALL_YOU_SEED=42",
        "SMALL_YOU_RUNS=2",
        "SMALL_YOU_TIMEOUT_MS=60000",
        "SMALL_YOU_MAX_BUDGET_USD=2.5",
        "SMALL_YOU_STRICT=true",
        "SMALL_YOU_DEFAULT_FORMAT=json",
      ].join("\n"),
      "utf8",
    );

    const report = verifyWorkspaceConfig({
      workspaceRoot: dir,
      envFilePath: envSample,
      requireConfig: true,
    });

    expect(report.ok).toBe(true);
    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(0);
    expect(report.summary.checkedJsonConfigs).toBe(1);
    expect(report.summary.checkedEnvKeys).toBe(6);
    expect(report.summary.checkedPricingModels).toBeGreaterThanOrEqual(8);
    expect(report.summary.checkedBoundaries).toBeGreaterThanOrEqual(3);
  });

  test("flags invalid JSON config fields, duplicate keys, unknown keys, and boundary escapes", () => {
    const dir = makeTempDir();
    const outsideDir = makeTempDir("small-you-outside-");
    writeFileSync(join(outsideDir, "secret.txt"), "outside", "utf8");
    mkdirSync(join(dir, ".small-you"), { recursive: true });
    symlinkSync(outsideDir, join(dir, "escape-link"));

    writeFileSync(
      join(dir, ".small-you/small-you.json"),
      [
        "{",
        '  "owner": "",',
        '  "owner": "Duplicate",',
        '  "repo": "not-org-slash-repo",',
        '  "rulesMaxLines": 200,',
        '  "conditions": ["bare", "invalid-cond", "bare"],',
        '  "fixtures": ["../outside", "/etc/passwd", "escape-link"],',
        '  "unknownKey": true',
        "}",
      ].join("\n"),
      "utf8",
    );

    const report = verifyWorkspaceConfig({ workspaceRoot: dir, requireConfig: true });
    expect(report.ok).toBe(false);
    const codes = new Set(report.diagnostics.map((d) => d.code));
    expect(codes.has("CONFIG_DUPLICATE_KEY")).toBe(true);
    expect(codes.has("CONFIG_UNKNOWN_KEY")).toBe(true);
    expect(codes.has("CONFIG_INVALID_RULES_MAX_LINES")).toBe(true);
    expect(codes.has("CONFIG_INVALID_CONDITION")).toBe(true);
    expect(codes.has("BOUNDARY_PATH_TRAVERSAL")).toBe(true);
    expect(codes.has("BOUNDARY_ABSOLUTE_PATH")).toBe(true);
    expect(codes.has("BOUNDARY_SYMLINK_ESCAPE")).toBe(true);
  });

  test("rejects broken external symlinks, non-existent paths under external symlink dirs, and null bytes", () => {
    const dir = makeTempDir();
    const outsideDir = makeTempDir("small-you-outside-");
    symlinkSync(outsideDir, join(dir, "escape-dir"));
    symlinkSync(join(outsideDir, "nonexistent-secret.json"), join(dir, "broken-escape"));

    // Non-existent nested path beneath an existing external symlink directory must be rejected.
    const nestedDiagnostics: ConfigDiagnostic[] = [];
    const nestedRes = validateDirectoryBoundary(dir, "escape-dir/future/out.json", "archiveDir", nestedDiagnostics);
    expect(nestedRes.ok).toBe(false);
    expect(nestedDiagnostics.some((d) => d.code === "BOUNDARY_SYMLINK_ESCAPE")).toBe(true);

    // Broken symlink pointing outside workspace must be rejected.
    const brokenDiagnostics: ConfigDiagnostic[] = [];
    const brokenRes = validateDirectoryBoundary(dir, "broken-escape", "fixtures[0]", brokenDiagnostics);
    expect(brokenRes.ok).toBe(false);
    expect(brokenDiagnostics.some((d) => d.code === "BOUNDARY_SYMLINK_ESCAPE")).toBe(true);

    // Null bytes in paths must be rejected.
    const nullDiagnostics: ConfigDiagnostic[] = [];
    const nullRes = validateDirectoryBoundary(dir, "fixtures/a\0b", "fixtures[1]", nullDiagnostics);
    expect(nullRes.ok).toBe(false);
    expect(nullDiagnostics.some((d) => d.code === "BOUNDARY_NULL_BYTE")).toBe(true);
  });

  test("validates model pricing tables with actionable errors and warnings", () => {
    const diagnostics: ConfigDiagnostic[] = [];
    const checked = validatePricingTable(
      {
        "good-model": { inputPer1M: 1, outputPer1M: 5, defaultOutputTokens: 250 },
        "bad-model": { inputPer1M: -2, outputPer1M: "nan", defaultOutputTokens: 1.5, extra: true },
        "expensive-model": { inputPer1M: 900, outputPer1M: 2000 },
      },
      "custom-pricing.json",
      diagnostics,
    );

    expect(checked).toBe(3);
    const codes = new Set(diagnostics.map((d) => d.code));
    expect(codes.has("PRICING_INVALID_INPUT_RATE")).toBe(true);
    expect(codes.has("PRICING_INVALID_OUTPUT_RATE")).toBe(true);
    expect(codes.has("PRICING_INVALID_DEFAULT_OUTPUT_TOKENS")).toBe(true);
    expect(codes.has("PRICING_UNKNOWN_FIELD")).toBe(true);
    expect(codes.has("PRICING_EXTREME_INPUT_RATE")).toBe(true);
    expect(codes.has("PRICING_EXTREME_OUTPUT_RATE")).toBe(true);
  });

  test("validates env config shapes and never echoes secret values", () => {
    const diagnostics: ConfigDiagnostic[] = [];
    const secretSentinel = "sk-test-secret-with whitespace-9999";
    validateEnvConfigShape(
      {
        OPENAI_API_KEY: secretSentinel,
        GEMINI_API_KEY: "changeme",
        SMALL_YOU_SEED: "-5",
        SMALL_YOU_RUNS: "500",
        SMALL_YOU_STRICT: "maybe",
        SMALL_YOU_DEFAULT_FORMAT: "xml",
        SMALL_YOU_UNKNOWN_FLAG: "1",
      },
      "env",
      diagnostics,
    );

    const codes = new Set(diagnostics.map((d) => d.code));
    expect(codes.has("ENV_SECRET_WHITESPACE")).toBe(true);
    expect(codes.has("ENV_PLACEHOLDER_SECRET")).toBe(true);
    expect(codes.has("ENV_INVALID_SEED")).toBe(true);
    expect(codes.has("ENV_INVALID_RUNS")).toBe(true);
    expect(codes.has("ENV_INVALID_STRICT")).toBe(true);
    expect(codes.has("ENV_INVALID_DEFAULT_FORMAT")).toBe(true);
    expect(codes.has("ENV_UNKNOWN_SMALL_YOU_KEY")).toBe(true);
    expect(JSON.stringify(diagnostics)).not.toContain(secretSentinel);
  });

  test("exports a deterministic, PII-free eval workspace archive, skips .env/symlinks, and verifies integrity", () => {
    const dir = makeTempDir();
    const outsideDir = makeTempDir("small-you-outside-");
    writeFileSync(join(outsideDir, "leak.txt"), "do not archive", "utf8");
    mkdirSync(join(dir, ".small-you"), { recursive: true });
    writeFileSync(
      join(dir, ".small-you/small-you.json"),
      JSON.stringify({ owner: "Ada", repo: "acme/eval" }, null, 2),
      "utf8",
    );
    writeFileSync(join(dir, ".small-you/RULES.md"), "# Rules\n- Read scope.md first.\n", "utf8");
    // Sensitive file and external symlink must never be included in the archive.
    writeFileSync(join(dir, ".small-you/.env.local"), "OPENAI_API_KEY=sk-proj-abc12345678901234567890\n", "utf8");
    symlinkSync(join(outsideDir, "leak.txt"), join(dir, ".small-you/outside-link.md"));

    const archiveA = exportEvalWorkspaceArchive({ workspaceRoot: dir });
    const archiveB = exportEvalWorkspaceArchive({ workspaceRoot: dir });

    expect(archiveA.archiveSha256).toBe(archiveB.archiveSha256);
    expect(archiveA.summary.scrubClean).toBe(true);
    expect(archiveA.files.map((f) => f.path)).toEqual([".small-you/RULES.md", ".small-you/small-you.json"]);

    const archivePath = join(dir, "workspace-archive.json");
    writeFileSync(archivePath, JSON.stringify(archiveA, null, 2), "utf8");

    const verified = verifyEvalWorkspaceArchive(archivePath);
    expect(verified.ok).toBe(true);
    expect(verified.fileCount).toBe(2);
    expect(verified.piiFindingsCount).toBe(0);

    // Tamper with archive content and assert verification catches it.
    const tampered = {
      ...archiveA,
      files: archiveA.files.map((f, idx) => (idx === 0 ? { ...f, content: f.content + "\nTAMPERED" } : f)),
    };
    const tamperedPath = join(dir, "tampered-archive.json");
    writeFileSync(tamperedPath, JSON.stringify(tampered, null, 2), "utf8");

    const badVerify = verifyEvalWorkspaceArchive(tamperedPath);
    expect(badVerify.ok).toBe(false);
    expect(badVerify.diagnostics.some((d) => d.code === "ARCHIVE_FILE_SHA_MISMATCH")).toBe(true);
    expect(badVerify.diagnostics.some((d) => d.code === "ARCHIVE_BYTES_MISMATCH")).toBe(true);
  });

  test("refuses to archive unredacted PII unless --allow-scrub is enabled", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, ".small-you"), { recursive: true });
    writeFileSync(join(dir, ".small-you/RULES.md"), "# Rules\nContact alice@example.com for help.\n", "utf8");

    expect(() => exportEvalWorkspaceArchive({ workspaceRoot: dir })).toThrow(/refusing to export unredacted PII/);

    const scrubbed = exportEvalWorkspaceArchive({ workspaceRoot: dir, allowScrub: true });
    expect(scrubbed.summary.scrubClean).toBe(true);
    expect(scrubbed.files[0]?.content).not.toContain("alice@example.com");
  });

  test("formats text and markdown without em-dashes", () => {
    const report = verifyWorkspaceConfig({ workspaceRoot: process.cwd() });
    const text = formatVerifyConfigText(report);
    const md = formatVerifyConfigMarkdown(report);
    expect(text).toContain("verify-config: PASS");
    expect(md).toContain("# Workspace Config Verification [PASS]");
    expect(text).not.toContain("\u2014");
    expect(md).not.toContain("\u2014");
  });
});

describe("verify-config CLI integration", () => {
  test("validates repository workspace, exports archive, and verifies archive via CLI", async () => {
    const dir = makeTempDir();
    const archiveOut = join(dir, "repo-archive.json");
    const reportOut = join(dir, "verify-report.json");

    const verifyCode = await runCli(["verify-config", "--strict", "--format", "json", "--out", reportOut]);
    expect(verifyCode).toBe(VERIFY_CONFIG_EXIT.OK);
    expect(existsSync(reportOut)).toBe(true);

    const exportCode = await runCli([
      "verify-config",
      "--strict",
      "--export-archive",
      archiveOut,
      "--format",
      "json",
      "--out",
      join(dir, "export-summary.json"),
    ]);
    expect(exportCode).toBe(VERIFY_CONFIG_EXIT.OK);
    expect(existsSync(archiveOut)).toBe(true);

    const checkArchiveCode = await runCli([
      "verify-config",
      "--verify-archive",
      archiveOut,
      "--format",
      "json",
      "--out",
      join(dir, "archive-verify.json"),
    ]);
    expect(checkArchiveCode).toBe(VERIFY_CONFIG_EXIT.OK);
  });

  test("returns exit code 2 on invalid format flag", () => {
    expect(runVerifyConfigCli(["--format", "yaml"])).toBe(VERIFY_CONFIG_EXIT.USAGE_ERROR);
  });
});
