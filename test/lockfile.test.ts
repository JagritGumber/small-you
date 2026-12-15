import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import {
  LOCKFILE_EXIT,
  formatLockfileVerifyMarkdown,
  formatLockfileVerifyText,
  generateFixtureLockfile,
  parseLockFixturesArgs,
  runLockFixturesCli,
  serializeFixtureLockfile,
  validateLockfileSchema,
  verifyFixtureLockfile,
} from "./lockfile.ts";

function buildTempRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "small-you-lock-"));
  mkdirSync(join(root, "templates"), { recursive: true });
  mkdirSync(join(root, "test/small-you"), { recursive: true });
  mkdirSync(join(root, "test/fixture/pages"), { recursive: true });
  mkdirSync(join(root, "test/fixtures/custom/prompts"), { recursive: true });

  writeFileSync(join(root, "templates/RULES.md"), "# Rules\nNo posting.\n");
  writeFileSync(join(root, "test/small-you/RULES.md"), "# Small You Rules\n");
  writeFileSync(join(root, "test/fixture/tickets.json"), "[]\n");
  writeFileSync(join(root, "test/fixture/pages/config.md"), "Config page\n");
  writeFileSync(join(root, "test/fixtures/custom/suite.json"), '{"id":"custom"}\n');
  writeFileSync(join(root, "test/fixtures/custom/prompts/RULES.md"), "# Custom Rules\n");
  return root;
}

describe("canonical fixture lockfile generator and verifier", () => {
  test("produces byte-for-byte deterministic SHA-256 lockfiles and normalizes CRLF", () => {
    const root = buildTempRepo();
    try {
      const first = generateFixtureLockfile(root);
      const second = generateFixtureLockfile(root);
      expect(serializeFixtureLockfile(first)).toBe(serializeFixtureLockfile(second));
      expect(first.rootDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(first.templatesDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(first.summary.totalFiles).toBe(6);
      expect(first.summary.templateFiles).toBe(1);
      expect(first.summary.fixtureCount).toBe(2);
      expect(Object.keys(first.fixtures)).toEqual(["custom", "default"]);

      // Converting LF to CRLF must keep the exact same canonical digest.
      writeFileSync(join(root, "templates/RULES.md"), "# Rules\r\nNo posting.\r\n");
      const afterCrlf = generateFixtureLockfile(root);
      expect(afterCrlf.rootDigest).toBe(first.rootDigest);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("detects modified, added, removed files and tampered rootDigest accurately", () => {
    const root = buildTempRepo();
    try {
      const baseline = generateFixtureLockfile(root);
      expect(verifyFixtureLockfile(baseline, baseline).ok).toBe(true);

      // Modify a file, add a new file, and remove an existing file.
      writeFileSync(join(root, "test/fixture/tickets.json"), '[{"id":"LUM-1"}]\n');
      writeFileSync(join(root, "test/fixtures/custom/extra.md"), "Extra page\n");
      unlinkSync(join(root, "test/fixture/pages/config.md"));

      const drifted = generateFixtureLockfile(root);
      const report = verifyFixtureLockfile(baseline, drifted);
      expect(report.ok).toBe(false);
      expect(report.added).toEqual(["test/fixtures/custom/extra.md"]);
      expect(report.removed).toEqual(["test/fixture/pages/config.md"]);
      expect(report.modified.map((m) => m.path)).toEqual(["test/fixture/tickets.json"]);
      expect(report.digestMismatches.length).toBeGreaterThanOrEqual(1);

      expect(formatLockfileVerifyText(report)).toContain("[DRIFT]");
      expect(formatLockfileVerifyMarkdown(report)).toContain("DRIFT DETECTED");

      // Tampering only rootDigest must still fail verification.
      const tampered = { ...baseline, rootDigest: "0".repeat(64) };
      const tamperedCheck = verifyFixtureLockfile(tampered, baseline);
      expect(tamperedCheck.ok).toBe(false);
      expect(tamperedCheck.digestMismatches.some((m) => m.includes("rootDigest"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("validates lockfile schema and rejects corrupt lockfiles", () => {
    const bad = validateLockfileSchema({
      schemaVersion: 99,
      algorithm: "md5",
      eolNormalized: false,
      rootDigest: "not-a-sha",
      templatesDigest: "bad",
      fixtures: null,
      entries: [{ path: "", category: "unknown", fixtureId: 123, bytes: -5, sha256: "short" }],
    });
    expect(bad.valid).toBe(false);
    expect(bad.errors.length).toBeGreaterThanOrEqual(7);
  });
});

describe("lock-fixtures CLI and repo lockfile verification", () => {
  test("parses flags and enforces exit codes 0 (verified), 1 (drift), and 2 (missing/bad)", async () => {
    const parsed = parseLockFixturesArgs(["--verify", "--format", "json"]);
    expect(parsed.mode).toBe("verify");
    expect(() => parseLockFixturesArgs(["extra-arg"])).toThrow(/unexpected positional/);

    const root = buildTempRepo();
    try {
      const lockPath = join(root, "test/fixtures.lock.json");

      // Missing lockfile -> exit 2
      expect(runLockFixturesCli(["--verify", "--root", root, "--lockfile", lockPath])).toBe(
        LOCKFILE_EXIT.USAGE_ERROR,
      );

      // Generate -> exit 0
      expect(runLockFixturesCli(["--root", root, "--lockfile", lockPath])).toBe(LOCKFILE_EXIT.OK);
      const written = JSON.parse(readFileSync(lockPath, "utf8")) as { summary: { totalFiles: number } };
      expect(written.summary.totalFiles).toBe(6);

      // Verify clean -> exit 0
      expect(await runCli(["lock-fixtures", "--verify", "--root", root, "--lockfile", lockPath, "--format", "json"])).toBe(
        LOCKFILE_EXIT.OK,
      );

      // Introduce drift -> exit 1
      writeFileSync(join(root, "templates/RULES.md"), "# Drifted Rules\n");
      expect(runLockFixturesCli(["--verify", "--root", root, "--lockfile", lockPath])).toBe(LOCKFILE_EXIT.DRIFT);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("checked-in repository test/fixtures.lock.json verifies cleanly offline", async () => {
    const code = await runCli(["lock-fixtures", "--verify"]);
    expect(code).toBe(LOCKFILE_EXIT.OK);
  });
});
