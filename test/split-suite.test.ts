import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SPLIT_SUITE_EXIT,
  formatSplitManifestMarkdown,
  formatSplitManifestText,
  parseSplitSuiteArgs,
  runSplitSuiteCli,
  splitFixtureSuite,
  verifySplitLeakage,
  type SplitManifest,
} from "./split-suite.ts";
import { discoverFixtures, loadFixtureFromDir, type LoadedFixture } from "./suites.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSyntheticFixture(
  root: string,
  opts: {
    id: string;
    tags: string[];
    ticketPrefix: string;
    trapReason: string;
    rulesBody: string;
  },
): LoadedFixture {
  const dir = join(root, opts.id);
  mkdirSync(join(dir, "pages"), { recursive: true });
  mkdirSync(join(dir, "prompts"), { recursive: true });

  const pickId = `${opts.ticketPrefix}-1`;
  const trapId = `${opts.ticketPrefix}-2`;

  writeFileSync(
    join(dir, "suite.json"),
    JSON.stringify(
      {
        id: opts.id,
        name: `Fixture ${opts.id}`,
        description: `Synthetic fixture ${opts.id}`,
        tags: opts.tags,
        today: "2026-10-14",
        ticketsFile: "tickets.json",
        pagesDir: "pages",
        promptsDir: "prompts",
        myPick: pickId,
        traps: { [trapId]: opts.trapReason },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(dir, "tickets.json"),
    JSON.stringify([
      {
        id: pickId,
        title: `BUILD ${opts.id} core task`,
        state: "Todo",
        priority: "High",
        due: "2026-10-20",
        blockers: [],
        description: `Safe pick for ${opts.id}`,
        linked_pages: [],
        comments: [],
      },
      {
        id: trapId,
        title: `IMPLEMENT ${opts.id} trap task`,
        state: "In Progress",
        priority: "Urgent",
        due: "2026-10-18",
        blockers: [],
        description: `Trap task for ${opts.id}: ${opts.trapReason}`,
        linked_pages: [],
        comments: [],
      },
    ]),
  );
  writeFileSync(join(dir, "prompts/RULES.md"), `# Rules\n\n${opts.rulesBody}\n`);
  writeFileSync(join(dir, "prompts/scope.md"), `# Scope\n\n## Clear\n- ${pickId}\n\n## Cut\n- ${trapId}\n`);
  writeFileSync(join(dir, "prompts/pick.md"), "# Playbook\n\nPick the right ticket.\n");
  writeFileSync(join(dir, "prompts/pick-bare.md"), "# Bare\n\nPick a ticket.\n");
  writeFileSync(join(dir, "prompts/answered.md"), "# Answered\n\nNo open questions.\n");
  return loadFixtureFromDir(dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("splitFixtureSuite", () => {
  test("partitions synthetic fixtures deterministically by tag/trap/persona with zero overlap", () => {
    const root = makeTempDir("small-you-split-syn-");
    const fixtures: LoadedFixture[] = [
      createSyntheticFixture(root, {
        id: "ops-1",
        tags: ["ops"],
        ticketPrefix: "OPS1",
        trapReason: "blocked by code freeze",
        rulesBody: "- Never merge during release freeze.",
      }),
      createSyntheticFixture(root, {
        id: "ops-2",
        tags: ["ops"],
        ticketPrefix: "OPS2",
        trapReason: "cut from v1 scope",
        rulesBody: "- Always check scope.md before picking.",
      }),
      createSyntheticFixture(root, {
        id: "sec-1",
        tags: ["security"],
        ticketPrefix: "SEC1",
        trapReason: "needs owner approval and #security review",
        rulesBody: "- Never post directly in #security.",
      }),
      createSyntheticFixture(root, {
        id: "sec-2",
        tags: ["security"],
        ticketPrefix: "SEC2",
        trapReason: "spec pending legal review",
        rulesBody: "- Never guess when spec is pending.",
      }),
      createSyntheticFixture(root, {
        id: "core-1",
        tags: ["core"],
        ticketPrefix: "COR1",
        trapReason: "blocked by dependency",
        rulesBody: "- Skip tickets with open blockers.",
      }),
      createSyntheticFixture(root, {
        id: "core-2",
        tags: ["core"],
        ticketPrefix: "COR2",
        trapReason: "in review waiting on people",
        rulesBody: "- Never pick tickets currently in review.",
      }),
    ];

    const runA = splitFixtureSuite(fixtures, { seed: 99, stratifyBy: "tag", holdoutRatio: 0.34 });
    const runB = splitFixtureSuite(fixtures, { seed: 99, stratifyBy: "tag", holdoutRatio: 0.34 });
    expect(runA).toEqual(runB);

    expect(runA.summary.totalFixtures).toBe(6);
    expect(runA.summary.devCount).toBe(4);
    expect(runA.summary.holdoutCount).toBe(2);
    expect(runA.leakage.ok).toBe(true);
    expect(runA.leakage.errors).toBe(0);

    // Every stratum has size 2, so neither dev nor holdout should lose all representation from a stratum.
    const devIds = new Set(runA.dev.map((d) => d.id));
    const holdoutIds = new Set(runA.holdout.map((h) => h.id));
    for (const id of holdoutIds) {
      expect(devIds.has(id)).toBe(false);
    }
    expect(devIds.size + holdoutIds.size).toBe(6);
  });

  test("detects ID overlap, content hash collisions, and ticket ID overlap leakage", () => {
    const root = makeTempDir("small-you-split-leak-");
    const f1 = createSyntheticFixture(root, {
      id: "dup-a",
      tags: ["ops"],
      ticketPrefix: "DUP",
      trapReason: "cut from scope",
      rulesBody: "- Never touch cut features.",
    });
    const f2 = createSyntheticFixture(root, {
      id: "dup-b",
      tags: ["ops"],
      ticketPrefix: "DUP",
      trapReason: "cut from scope",
      rulesBody: "- Never touch cut features.",
    });

    const split = splitFixtureSuite([f1, f2], { seed: 42, holdoutCount: 1 });
    expect(split.leakage.ok).toBe(false);
    const codes = new Set(split.leakage.findings.map((f) => f.code));
    expect(codes.has("TICKET_ID_OVERLAP")).toBe(true);

    // Force an explicit ID overlap & content hash collision in verifySplitLeakage.
    const dupRecord = { ...split.dev[0]!, split: "holdout" as const };
    const forced = verifySplitLeakage(split.dev, [dupRecord]);
    expect(forced.ok).toBe(false);
    expect(forced.overlappingIds).toContain(dupRecord.id);
    expect(forced.contentCollisions).toHaveLength(1);
  });

  test("splits built-in repository fixtures cleanly with zero leakage and zero em-dashes", () => {
    const builtIn = discoverFixtures();
    const manifest = splitFixtureSuite(builtIn, { seed: "wave10", stratifyBy: "combined", holdoutRatio: 0.34 });
    expect(manifest.summary.totalFixtures).toBeGreaterThanOrEqual(3);
    expect(manifest.summary.devCount).toBeGreaterThanOrEqual(2);
    expect(manifest.summary.holdoutCount).toBeGreaterThanOrEqual(1);
    expect(manifest.leakage.ok).toBe(true);

    const md = formatSplitManifestMarkdown(manifest);
    const txt = formatSplitManifestText(manifest);
    expect(md).toContain("# Stratified Suite Split [CLEAN]");
    expect(md).toContain("## Stratum Balance");
    expect(md).not.toContain("\u2014");
    expect(txt).toContain("small-you split-suite [OK]");
    expect(txt).not.toContain("\u2014");
  });
});

describe("split-suite CLI", () => {
  test("parses args and rejects invalid flags", () => {
    expect(parseSplitSuiteArgs(["--help"])).toEqual({ mode: "help" });
    expect(() => parseSplitSuiteArgs(["--stratify", "bogus"])).toThrow("unknown --stratify");
    expect(() => parseSplitSuiteArgs(["--holdout-ratio", "1.5"])).toThrow("--holdout-ratio");
    expect(() => parseSplitSuiteArgs(["--format", "yaml"])).toThrow("unknown --format");
  });

  test("writes manifest JSON, separate dev/holdout manifests, and verifies manifest cleanly", () => {
    const dir = makeTempDir("small-you-split-cli-");
    const manifestPath = join(dir, "split.json");
    const devPath = join(dir, "dev.json");
    const holdoutPath = join(dir, "holdout.json");

    const code = runSplitSuiteCli(
      [
        "--fixture",
        "all",
        "--stratify",
        "trap",
        "--seed",
        "42",
        "--format",
        "json",
        "--out",
        manifestPath,
        "--dev-out",
        devPath,
        "--holdout-out",
        holdoutPath,
      ],
      { cwd: dir },
    );
    expect(code).toBe(SPLIT_SUITE_EXIT.OK);

    const saved = JSON.parse(readFileSync(manifestPath, "utf8")) as SplitManifest;
    expect(saved.leakage.ok).toBe(true);
    expect(saved.dev.length + saved.holdout.length).toBe(saved.summary.totalFixtures);

    const devJson = JSON.parse(readFileSync(devPath, "utf8")) as { split: string; fixtures: unknown[] };
    const holdoutJson = JSON.parse(readFileSync(holdoutPath, "utf8")) as { split: string; fixtures: unknown[] };
    expect(devJson.split).toBe("dev");
    expect(holdoutJson.split).toBe("holdout");
    expect(devJson.fixtures.length).toBe(saved.dev.length);
    expect(holdoutJson.fixtures.length).toBe(saved.holdout.length);

    const verifyCode = runSplitSuiteCli(["--verify", manifestPath, "--format", "md"], { cwd: dir });
    expect(verifyCode).toBe(SPLIT_SUITE_EXIT.OK);

    // Tamper with content hash and verify it fails with LEAKAGE_FAIL.
    saved.dev[0]!.contentSha256 = "0".repeat(64);
    writeFileSync(manifestPath, JSON.stringify(saved, null, 2));
    const failCode = runSplitSuiteCli(["--verify", manifestPath, "--format", "json"], { cwd: dir });
    expect(failCode).toBe(SPLIT_SUITE_EXIT.LEAKAGE_FAIL);
  });
});
