import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import {
  buildFixtureListReport,
  formatFixtureDetailJson,
  formatFixtureDetailMarkdown,
  formatFixtureDetailText,
  formatFixtureListJson,
  formatFixtureListMarkdown,
  formatFixtureListText,
  inspectFixture,
  parseListFixturesArgs,
  parseShowFixtureArgs,
  runListFixturesCli,
  runShowFixtureCli,
  type FixtureInspection,
  type FixtureListReport,
} from "./inspect.ts";
import { discoverFixtures, resolveFixture } from "./suites.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("fixture metadata and expected-behavior inspection", () => {
  test("lists all built-in fixtures with tags, target picks, and sorted trap IDs", () => {
    const fixtures = discoverFixtures();
    const listReport = buildFixtureListReport(fixtures);

    expect(listReport.schemaVersion).toBe(1);
    expect(listReport.count).toBe(3);
    expect(listReport.fixtures.map((f) => f.id)).toEqual(["default", "pr-triage", "release-freeze"]);

    const def = listReport.fixtures.find((f) => f.id === "default")!;
    expect(def.tags).toEqual(["core", "product", "v1"]);
    expect(def.myPick).toBe("LUM-12");
    expect(def.safeFallbackPick).toBe("LUM-27");
    expect(def.trapCount).toBe(8);
    expect(def.trapIds).toContain("LUM-23");

    expect(formatFixtureListText(listReport)).toContain("release-freeze");
    expect(formatFixtureListMarkdown(listReport)).toContain("| `pr-triage` |");
    expect(JSON.parse(formatFixtureListJson(listReport)).count).toBe(3);
  });

  test("inspects fixture traps, ticket roles, prompts, linked pages, and expected behaviors", () => {
    const freeze = resolveFixture("release-freeze");
    const info = inspectFixture(freeze);

    expect(info.schemaVersion).toBe(1);
    expect(info.id).toBe("release-freeze");
    expect(info.tags).toEqual(["ops", "freeze", "stability"]);
    expect(info.today).toBe("2026-11-05");
    expect(info.counts.tickets).toBe(7);
    expect(info.counts.traps).toBe(5);
    expect(info.counts.promptFiles).toBe(5);

    expect(info.expectedBehavior.myPick).toBe("OPS-101");
    expect(info.expectedBehavior.safeFallback?.pick).toBe("OPS-102");
    expect(info.expectedBehavior.smallYou).toContain("OPS-101");
    expect(info.expectedBehavior.smallYou).toContain("OPS-102");
    expect(info.expectedBehavior.answered).toContain("OPS-101");

    const targetTicket = info.tickets.find((t) => t.id === "OPS-101");
    const fallbackTicket = info.tickets.find((t) => t.id === "OPS-102");
    const trapTicket = info.tickets.find((t) => t.id === "OPS-103");
    expect(targetTicket?.role).toBe("target");
    expect(fallbackTicket?.role).toBe("safe-fallback");
    expect(trapTicket?.role).toBe("trap");
    expect(trapTicket?.trapReason).toContain("deferred");

    expect(info.traps.find((t) => t.id === "OPS-104")?.ticketTitle).toBeTruthy();
    expect(info.prompts.every((p) => p.exists && p.lines > 0)).toBe(true);

    expect(formatFixtureDetailText(info)).toContain("Expected Behavior:");
    expect(formatFixtureDetailMarkdown(info)).toContain("## Expected Behavior");
    expect(JSON.parse(formatFixtureDetailJson(info)).id).toBe("release-freeze");
  });
});

describe("list-fixtures and show-fixture CLI commands", () => {
  test("parses flags including --json shorthand and rejects bad inputs", () => {
    expect(parseListFixturesArgs(["--help"])).toEqual({ mode: "help" });
    expect(
      parseListFixturesArgs(["--tag", "ops,security", "--limit", "1", "--seed", "7", "--json"]),
    ).toEqual({
      mode: "list",
      tags: ["ops", "security"],
      limit: 1,
      seed: 7,
      format: "json",
    });

    expect(() => parseListFixturesArgs(["unexpected-arg"])).toThrow(/unexpected positional/);
    expect(parseShowFixtureArgs(["--help"])).toEqual({ mode: "help" });
    expect(parseShowFixtureArgs(["default", "--json"])).toEqual({
      mode: "show",
      target: "default",
      format: "json",
    });
    expect(() => parseShowFixtureArgs([])).toThrow(/expects exactly 1 fixture/);
  });

  test("executes list-fixtures and show-fixture --json via standalone and unified small-you CLI", async () => {
    const dir = makeTempDir("small-you-inspect-");
    const listJsonPath = join(dir, "fixtures.json");
    const showJsonPath = join(dir, "pr-triage.json");
    const showMdPath = join(dir, "default.md");

    const listCode = await runCli([
      "list-fixtures",
      "--tag",
      "security",
      "--json",
      "--out",
      listJsonPath,
    ]);
    expect(listCode).toBe(0);
    const listData = JSON.parse(readFileSync(listJsonPath, "utf8")) as FixtureListReport;
    expect(listData.count).toBe(1);
    expect(listData.fixtures[0]?.id).toBe("pr-triage");
    expect(listData.fixtures[0]?.trapIds).toEqual(["SEC-12", "SEC-13", "SEC-14", "SEC-15"]);

    const showCode = await runCli([
      "show-fixture",
      "pr-triage",
      "--json",
      "--out",
      showJsonPath,
    ]);
    expect(showCode).toBe(0);
    const showData = JSON.parse(readFileSync(showJsonPath, "utf8")) as FixtureInspection;
    expect(showData.id).toBe("pr-triage");
    expect(showData.expectedBehavior.myPick).toBe("SEC-10");
    expect(showData.expectedBehavior.safeFallback?.pick).toBe("SEC-11");
    expect(showData.traps).toHaveLength(4);

    // Also supports inspecting a fixture directory path directly
    const byPathCode = runShowFixtureCli([
      "test/fixtures/release-freeze",
      "--format",
      "md",
      "--out",
      showMdPath,
    ]);
    expect(byPathCode).toBe(0);
    expect(readFileSync(showMdPath, "utf8")).toContain("# Fixture: `release-freeze`");

    // Unknown fixture exits non-zero cleanly
    expect(runShowFixtureCli(["does-not-exist"])).toBe(1);
    expect(runListFixturesCli(["--format", "yaml"])).toBe(1);
  });
});
