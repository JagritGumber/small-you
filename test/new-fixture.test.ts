import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import { diagnoseFixtureDir } from "./doctor.ts";
import { CONDITIONS } from "./lib.ts";
import {
  NEW_FIXTURE_EXIT,
  NEW_FIXTURE_TEMPLATES,
  assertConfinedTarget,
  assertSafeRelativePath,
  formatNewFixtureJson,
  formatNewFixtureMarkdown,
  formatNewFixtureText,
  isValidCalendarDate,
  parseNewFixtureCliArgs,
  runNewFixtureCli,
  scaffoldNewFixture,
  validateFixtureId,
} from "./new-fixture.ts";
import { buildFixturePrompt, loadFixtureFromDir } from "./suites.ts";

describe("schema-safe fixture scaffold generator (new-fixture)", () => {
  test("creates schema-valid v2 fixtures across all templates that pass loader and strict doctor", () => {
    const rootDir = mkdtempSync(join(tmpdir(), "small-you-new-fixture-"));
    try {
      for (const template of NEW_FIXTURE_TEMPLATES) {
        const id = `sample-${template}`;
        const result = scaffoldNewFixture({
          id,
          template,
          rootDir,
          owner: "Alex",
          today: "2026-11-20",
        });

        expect(result.ok).toBe(true);
        expect(result.fixtureSchemaVersion).toBe(2);
        expect(result.written).toBe(8);
        expect(result.conflicts).toHaveLength(0);
        expect(result.suite.schemaVersion).toBe(2);
        expect(result.suite.id).toBe(id);

        // Must load cleanly with suites.ts and render all 3 conditions.
        const loaded = loadFixtureFromDir(result.targetDir);
        expect(loaded.spec.id).toBe(id);
        expect(loaded.tickets.length).toBe(result.ticketCount);
        for (const cond of CONDITIONS) {
          const prompt = buildFixturePrompt(loaded, cond);
          expect(prompt.length).toBeGreaterThan(100);
        }

        // Must pass strict doctor with 0 errors and 0 warnings.
        const diag = diagnoseFixtureDir(result.targetDir, rootDir);
        const errs = diag.diagnostics.filter((d) => d.severity === "error");
        const warns = diag.diagnostics.filter((d) => d.severity === "warn");
        expect(errs).toEqual([]);
        expect(warns).toEqual([]);
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  test("enforces --dry-run and --force conflict guards without mutating existing files", () => {
    const rootDir = mkdtempSync(join(tmpdir(), "small-you-new-fixture-guard-"));
    try {
      // Dry run must write nothing to disk.
      const dry = scaffoldNewFixture({
        id: "dry-suite",
        rootDir,
        dryRun: true,
      });
      expect(dry.ok).toBe(true);
      expect(dry.dryRun).toBe(true);
      expect(dry.written).toBe(0);
      expect(dry.files).toHaveLength(8);
      expect(existsSync(dry.targetDir)).toBe(false);

      // Create the fixture for real.
      const created = scaffoldNewFixture({
        id: "guard-suite",
        rootDir,
        prefix: "GRD",
      });
      expect(created.ok).toBe(true);
      expect(created.written).toBe(8);

      const sentinelPath = join(created.targetDir, "suite.json");
      writeFileSync(sentinelPath, '{"sentinel": true}\n', "utf8");

      // Second run without --force must fail with conflicts and leave sentinel untouched.
      const blocked = scaffoldNewFixture({
        id: "guard-suite",
        rootDir,
        prefix: "GRD",
        force: false,
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.written).toBe(0);
      expect(blocked.conflicts.length).toBe(8);
      expect(blocked.error).toContain("--force");
      expect(readFileSync(sentinelPath, "utf8")).toBe('{"sentinel": true}\n');

      // With --force, existing regular files are cleanly overwritten.
      const forced = scaffoldNewFixture({
        id: "guard-suite",
        rootDir,
        prefix: "GRD",
        force: true,
      });
      expect(forced.ok).toBe(true);
      expect(forced.written).toBe(8);
      expect(forced.files.every((f) => f.action === "overwrite")).toBe(true);
      const parsedSuite = JSON.parse(readFileSync(sentinelPath, "utf8")) as { id: string; schemaVersion: number };
      expect(parsedSuite.id).toBe("guard-suite");
      expect(parsedSuite.schemaVersion).toBe(2);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  test("blocks path traversal, unsafe IDs, invalid dates, and symlink targets", () => {
    expect(() => validateFixtureId("../escape")).toThrow(/unsafe fixture id/);
    expect(() => validateFixtureId("foo/bar")).toThrow(/unsafe fixture id/);
    expect(() => validateFixtureId("foo\\bar")).toThrow(/unsafe fixture id/);
    expect(() => validateFixtureId(".hidden")).toThrow(/unsafe fixture id/);
    expect(() => validateFixtureId("bad\0id")).toThrow(/null bytes/);
    expect(() => validateFixtureId("default")).toThrow(/reserved/);
    expect(() => validateFixtureId("all")).toThrow(/reserved/);
    expect(() => validateFixtureId("UpperCase")).toThrow(/invalid fixture id/);

    expect(() => assertSafeRelativePath("../secret.txt")).toThrow(/traversal/);
    expect(() => assertSafeRelativePath("/etc/passwd")).toThrow(/absolute/);
    expect(() => assertSafeRelativePath("pages\\evil.md")).toThrow(/unsafe relative path/);

    expect(isValidCalendarDate("2026-11-15")).toBe(true);
    expect(isValidCalendarDate("2026-02-30")).toBe(false);
    expect(isValidCalendarDate("not-a-date")).toBe(false);

    const workDir = mkdtempSync(join(tmpdir(), "small-you-new-fixture-sec-"));
    try {
      const rootDir = join(workDir, "fixtures");
      const outsideDir = join(workDir, "outside");
      mkdirSync(rootDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      // Escaping --root via --out-dir must be rejected.
      expect(() =>
        assertConfinedTarget(rootDir, join(rootDir, "..", "outside")),
      ).toThrow(/path traversal blocked/);

      expect(() =>
        scaffoldNewFixture({
          id: "escape-test",
          rootDir,
          outDir: outsideDir,
        }),
      ).toThrow(/path traversal blocked/);

      // Symlinked target directory must be rejected even with --force.
      const linkTargetDir = join(rootDir, "linked-suite");
      symlinkSync(outsideDir, linkTargetDir, "dir");
      expect(() =>
        scaffoldNewFixture({
          id: "linked-suite",
          rootDir,
          force: true,
        }),
      ).toThrow(/symlink blocked/);

      // Symlinked file inside target directory must be rejected even with --force.
      const innerDir = join(rootDir, "file-link-suite");
      mkdirSync(innerDir, { recursive: true });
      const outsideFile = join(outsideDir, "victim.json");
      writeFileSync(outsideFile, "untouched", "utf8");
      symlinkSync(outsideFile, join(innerDir, "suite.json"), "file");
      expect(() =>
        scaffoldNewFixture({
          id: "file-link-suite",
          rootDir,
          force: true,
        }),
      ).toThrow(/symlink blocked/);
      expect(readFileSync(outsideFile, "utf8")).toBe("untouched");
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("formats deterministic text, markdown, and JSON outputs with zero em-dashes", () => {
    const rootDir = mkdtempSync(join(tmpdir(), "small-you-new-fixture-fmt-"));
    try {
      const result = scaffoldNewFixture({
        id: "fmt-suite",
        rootDir,
        dryRun: true,
      });
      const json = formatNewFixtureJson(result);
      const md = formatNewFixtureMarkdown(result);
      const txt = formatNewFixtureText(result);

      expect(JSON.parse(json)).toEqual(result);
      expect(md).toContain("# Fixture Scaffold: fmt-suite [DRY-RUN]");
      expect(md).toContain("Schema:** v2");
      expect(txt).toContain("new-fixture [DRY-RUN] id=fmt-suite");
      expect(md).not.toContain("\u2014");
      expect(txt).not.toContain("\u2014");
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

describe("new-fixture CLI and unified CLI integration", () => {
  test("parses flags and rejects invalid templates, formats, and missing id", () => {
    const parsed = parseNewFixtureCliArgs([
      "api-rate-limits",
      "--template",
      "security",
      "--prefix",
      "API",
      "--tags",
      "api,security",
      "--today",
      "2026-12-01",
      "--dry-run",
      "--format",
      "json",
    ]);
    expect(parsed.id).toBe("api-rate-limits");
    expect(parsed.template).toBe("security");
    expect(parsed.prefix).toBe("API");
    expect(parsed.tags).toEqual(["api", "security"]);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.format).toBe("json");

    expect(() => parseNewFixtureCliArgs([])).toThrow(/positional <id>/);
    expect(() => parseNewFixtureCliArgs(["x", "--template", "unknown"])).toThrow(/invalid --template/);
    expect(() => parseNewFixtureCliArgs(["x", "--format", "toml"])).toThrow(/invalid --format/);
  });

  test("runs dry-run, creation, conflict rejection, and --force overwrite via unified CLI", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "small-you-new-fixture-cli-"));
    try {
      const dryCode = await runCli([
        "new-fixture",
        "cli-demo",
        "--root",
        rootDir,
        "--dry-run",
        "--format",
        "json",
      ]);
      expect(dryCode).toBe(NEW_FIXTURE_EXIT.OK);
      expect(existsSync(join(rootDir, "cli-demo"))).toBe(false);

      const createCode = await runCli([
        "new-fixture",
        "cli-demo",
        "--root",
        rootDir,
        "--template",
        "ops",
        "--format",
        "text",
      ]);
      expect(createCode).toBe(NEW_FIXTURE_EXIT.OK);
      expect(existsSync(join(rootDir, "cli-demo", "suite.json"))).toBe(true);

      const conflictCode = await runNewFixtureCli([
        "cli-demo",
        "--root",
        rootDir,
        "--format",
        "md",
      ]);
      expect(conflictCode).toBe(NEW_FIXTURE_EXIT.CONFLICT);

      const forceCode = await runNewFixtureCli([
        "cli-demo",
        "--root",
        rootDir,
        "--force",
        "--format",
        "text",
      ]);
      expect(forceCode).toBe(NEW_FIXTURE_EXIT.OK);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
