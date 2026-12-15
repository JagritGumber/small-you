import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import { runDoctor } from "./doctor.ts";
import { formatInitResult, parseInitArgs, runInitCli, scaffoldProject } from "./init.ts";
import { buildFixturePrompt, loadFixtureFromDir } from "./suites.ts";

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

describe("scaffoldProject", () => {
  test("dry-run plans all eval files without creating target directory or writing to disk", () => {
    const parent = makeTempDir("small-you-init-dry-");
    const target = join(parent, "brand-new-eval");

    const res = scaffoldProject({
      target,
      mode: "eval",
      owner: "Jagrit",
      repo: "acme/service",
      suiteId: "payments",
      dryRun: true,
    });

    expect(res.ok).toBe(true);
    expect(res.dryRun).toBe(true);
    expect(res.written).toBe(0);
    expect(res.files.length).toBeGreaterThanOrEqual(15);
    expect(res.files.every((f) => f.action === "create")).toBe(true);
    expect(existsSync(target)).toBe(false);
    expect(formatInitResult(res)).toContain("small-you init [DRY-RUN]");
  });

  test("bootstraps full eval project that passes doctor --strict with executable prechecks", () => {
    const target = makeTempDir("small-you-init-eval-");

    const res = scaffoldProject({
      target,
      mode: "eval",
      owner: "Maya",
      repo: "acme/core",
      suiteId: "billing",
    });

    expect(res.ok).toBe(true);
    expect(res.written).toBe(res.files.length);
    expect(existsSync(join(target, ".small-you/RULES.md"))).toBe(true);
    expect(existsSync(join(target, ".small-you/small-you.json"))).toBe(true);
    expect(existsSync(join(target, "fixtures/billing/suite.json"))).toBe(true);

    if (process.platform !== "win32") {
      const mode = statSync(join(target, ".small-you/precheck-main-moved.sh")).mode;
      expect(mode & 0o111).toBeGreaterThan(0);
    }

    const doc = runDoctor({ target, mode: "project", strict: true });
    expect(doc.ok).toBe(true);
    expect(doc.errors).toBe(0);
    expect(doc.warnings).toBe(0);

    const loaded = loadFixtureFromDir(join(target, "fixtures/billing"));
    expect(loaded.spec.id).toBe("billing");
    expect(buildFixturePrompt(loaded, "small-you")).toContain("EVAL-1");
  });

  test("refuses to overwrite existing files without --force and never leaves partial writes", () => {
    const target = makeTempDir("small-you-init-safe-");
    mkdirSync(join(target, ".small-you"), { recursive: true });
    const rulesPath = join(target, ".small-you/RULES.md");
    writeFileSync(rulesPath, "# Custom Rules\n");

    const blocked = scaffoldProject({
      target,
      mode: "project",
      owner: "Maya",
      force: false,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.written).toBe(0);
    expect(blocked.conflicts).toEqual([".small-you/RULES.md"]);
    // Atomic pre-flight: scope.md must NOT have been written when RULES.md conflicted.
    expect(existsSync(join(target, ".small-you/scope.md"))).toBe(false);
    expect(readFileSync(rulesPath, "utf8")).toBe("# Custom Rules\n");

    // With --force, existing file is marked overwrite and replaced cleanly.
    const forced = scaffoldProject({
      target,
      mode: "project",
      owner: "Maya",
      force: true,
      includePrechecks: false,
    });
    expect(forced.ok).toBe(true);
    expect(forced.files.find((f) => f.relativePath === ".small-you/RULES.md")?.action).toBe("overwrite");
    expect(readFileSync(rulesPath, "utf8")).toContain("Maya");
    expect(existsSync(join(target, ".small-you/precheck-main-moved.sh"))).toBe(false);

    const doc = runDoctor({ target, mode: "project", strict: true });
    expect(doc.ok).toBe(true);
  });

  test("bootstraps standalone fixture mode and rejects invalid target file or suite id", () => {
    const dir = makeTempDir("small-you-init-fix-");
    const res = scaffoldProject({ target: dir, mode: "fixture", suiteId: "auth-v1", owner: "Sam" });
    expect(res.ok).toBe(true);
    const doc = runDoctor({ target: dir, mode: "fixture", strict: true });
    expect(doc.ok).toBe(true);
    expect(doc.errors).toBe(0);

    const fileTarget = join(dir, "plain.txt");
    writeFileSync(fileTarget, "not a dir");
    const badTarget = scaffoldProject({ target: fileTarget, mode: "fixture" });
    expect(badTarget.ok).toBe(false);
    expect(badTarget.error).toContain("not a directory");

    expect(() => scaffoldProject({ target: dir, suiteId: "bad id!" })).toThrow(/invalid --suite-id/);
  });
});

describe("init CLI and unified CLI", () => {
  test("parses init CLI flags and rejects unknown options", () => {
    expect(parseInitArgs(["--help"])).toEqual({ mode: "help" });
    expect(
      parseInitArgs([
        "./out",
        "--mode",
        "project",
        "--owner",
        "Ada",
        "--repo",
        "acme/web",
        "--suite-id",
        "web-1",
        "--dry-run",
        "--force",
        "--no-prechecks",
        "--json",
      ]),
    ).toEqual({
      mode: "run",
      target: "./out",
      initMode: "project",
      owner: "Ada",
      repo: "acme/web",
      suiteId: "web-1",
      dryRun: true,
      force: true,
      includePrechecks: false,
      json: true,
    });

    expect(() => parseInitArgs(["--mode", "nope"])).toThrow(/unknown --mode/);
    expect(() => parseInitArgs(["a", "b"])).toThrow(/at most one target directory/);
  });

  test("dispatches init, doctor, validate, and help through unified CLI", async () => {
    const target = makeTempDir("small-you-cli-");
    expect(await runCli(["--help"])).toBe(0);
    expect(await runCli(["unknown-cmd"])).toBe(1);
    expect(runInitCli([target, "--dry-run", "--json"])).toBe(0);
    expect(await runCli(["init", target, "--owner", "Ada", "--suite-id", "smoke"])).toBe(0);
    expect(await runCli(["doctor", target, "--strict"])).toBe(0);
    expect(await runCli(["validate"])).toBe(0);
  });
});
