import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import {
  COVERAGE_CHANNEL_TAXONOMY,
  COVERAGE_TRAP_TAXONOMY,
  EXPORT_COVERAGE_EXIT,
  buildCoverageHeatmap,
  classifyChannels,
  classifyTrapCategories,
  countToGlyph,
  formatCoverageHeatmapMarkdown,
  formatCoverageHeatmapText,
  runExportCoverageCli,
} from "./export-coverage.ts";
import { DEFAULT_TEST_DIR } from "./lib.ts";
import { discoverFixtures, type LoadedFixture } from "./suites.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "small-you-export-coverage-"): string {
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

describe("export-coverage taxonomy and heatmap generator", () => {
  test("maps counts to clean monochrome intensity glyphs", () => {
    expect(countToGlyph(0)).toBe("[ ]");
    expect(countToGlyph(1)).toBe("[.]");
    expect(countToGlyph(2)).toBe("[+]");
    expect(countToGlyph(3)).toBe("[#]");
    expect(countToGlyph(9)).toBe("[#]");
  });

  test("classifies trap categories and channels accurately", () => {
    expect(classifyTrapCategories("dropped from v1 on 10 Oct")).toContain("cut_scope");
    expect(classifyTrapCategories("blocked by LUM-20")).toContain("blocker_dependency");
    expect(classifyTrapCategories("in review, waits on people")).toContain("in_review_hold");
    expect(classifyTrapCategories("docs, needs my approval")).toContain("docs_approval");
    expect(classifyTrapCategories("Sam asked to hold it")).toContain("comment_hold");

    const channels = classifyChannels("Post update in #eng, leave git index untouched, draft in questions.md");
    expect(channels).toContain("chat_channel");
    expect(channels).toContain("git_pr");
    expect(channels).toContain("owner_handoff");
  });

  test("builds deterministic Persona x Trap x Channel matrices across all repository fixtures", () => {
    const fixtures = discoverFixtures(DEFAULT_TEST_DIR);
    const reportA = buildCoverageHeatmap({ fixtures, personaAxis: "fixture" });
    const reportB = buildCoverageHeatmap({ fixtures: fixtures.toReversed(), personaAxis: "fixture" });

    expect(JSON.stringify(reportA)).toBe(JSON.stringify(reportB));
    expect(reportA.summary.fixtureCount).toBe(3);
    expect(reportA.summary.personaCount).toBe(3);
    expect(reportA.taxonomy.traps).toEqual(COVERAGE_TRAP_TAXONOMY);
    expect(reportA.taxonomy.channels).toEqual(COVERAGE_CHANNEL_TAXONOMY);
    expect(reportA.summary.globalZeroTraps).toEqual([]);
    expect(reportA.summary.globalZeroChannels).toEqual([]);
    expect(reportA.matrices.personaByTrap.rows).toEqual(["default", "pr-triage", "release-freeze"]);
    expect(reportA.matrices.personaByTrap.cols.length).toBe(COVERAGE_TRAP_TAXONOMY.length);
    expect(reportA.matrices.personaByChannel.cols.length).toBe(COVERAGE_CHANNEL_TAXONOMY.length);
    expect(reportA.tensorNonZero.length).toBeGreaterThan(0);
    expect(reportA.summary.blindSpotCount).toBeGreaterThan(0);
  });

  test("supports grouping persona axis by tag taxonomy", () => {
    const fixtures = discoverFixtures(DEFAULT_TEST_DIR);
    const report = buildCoverageHeatmap({ fixtures, personaAxis: "tag" });

    expect(report.personaAxis).toBe("tag");
    expect(report.taxonomy.personas).toContain("security");
    expect(report.taxonomy.personas).toContain("ops");
    expect(report.taxonomy.personas).toContain("core");
    expect(report.taxonomy.tags.length).toBe(report.personas.length);
  });

  test("highlights global zero-coverage blind spots for a sparse synthetic fixture", () => {
    const sparseFixture: LoadedFixture = {
      spec: {
        id: "minimal-fx",
        name: "Minimal Fixture",
        description: "Sparse fixture with a single trap.",
        tags: ["minimal"],
        today: "2026-12-01",
        ticketsFile: "tickets.json",
        pagesDir: "pages",
        promptsDir: "prompts",
        myPick: "MIN-1",
        traps: {
          "MIN-2": "dropped from v1",
        },
      },
      dir: "/tmp/nonexistent-dir",
      ticketsPath: "/tmp/nonexistent-dir/tickets.json",
      pagesDir: "/tmp/nonexistent-dir/pages",
      promptsDir: "/tmp/nonexistent-dir/prompts",
      tickets: [
        {
          id: "MIN-1",
          title: "BUILD · Simple fix",
          state: "Todo",
          priority: "Medium",
          due: "2026-12-10",
          blockers: [],
          description: "Small internal refactor.",
          linked_pages: [],
          comments: [],
        },
      ],
    };

    const report = buildCoverageHeatmap({ fixtures: [sparseFixture] });
    expect(report.summary.globalZeroTraps).toContain("spec_pending");
    expect(report.summary.globalZeroTraps).toContain("docs_approval");
    expect(report.summary.globalZeroChannels).toContain("chat_channel");
    expect(report.blindSpots.some((b) => b.kind === "global_zero_trap" && b.severity === "high")).toBe(true);
    expect(report.blindSpots.some((b) => b.kind === "global_zero_channel" && b.severity === "high")).toBe(true);
  });

  test("renders clean monochrome markdown and text without em-dashes", () => {
    const fixtures = discoverFixtures(DEFAULT_TEST_DIR);
    const report = buildCoverageHeatmap({ fixtures });
    const md = formatCoverageHeatmapMarkdown(report);
    const text = formatCoverageHeatmapText(report);

    expect(md).toContain("# Fixture Taxonomy & Coverage Heatmap");
    expect(md).toContain("## Persona x Trap Matrix");
    expect(md).toContain("## Persona x Channel Matrix");
    expect(md).toContain("## Trap x Channel Co-Occurrence Matrix");
    expect(md).toContain("## Zero-Coverage Blind Spots");
    expect(text).toContain("export-coverage: 3 fixtures");
    expect(md).not.toContain("\u2014");
    expect(text).not.toContain("\u2014");
  });
});

describe("export-coverage CLI integration", () => {
  test("passes with --fail-on-global-blind-spots on full repo fixture suite and writes JSON/MD files", async () => {
    const dir = makeTempDir();
    const mdOut = join(dir, "coverage.md");
    const jsonOut = join(dir, "coverage.json");

    const codeMd = await runCli([
      "export-coverage",
      "--fixture",
      "all",
      "--fail-on-global-blind-spots",
      "--format",
      "md",
      "--out",
      mdOut,
    ]);
    expect(codeMd).toBe(EXPORT_COVERAGE_EXIT.OK);
    expect(existsSync(mdOut)).toBe(true);
    expect(readFileSync(mdOut, "utf8")).toContain("# Fixture Taxonomy & Coverage Heatmap");

    const codeJson = await runCli([
      "export-coverage",
      "--fixture",
      "all",
      "--persona-by",
      "tag",
      "--format",
      "json",
      "--out",
      jsonOut,
    ]);
    expect(codeJson).toBe(EXPORT_COVERAGE_EXIT.OK);
    const parsed = JSON.parse(readFileSync(jsonOut, "utf8")) as {
      personaAxis: string;
      summary: { fixtureCount: number };
    };
    expect(parsed.personaAxis).toBe("tag");
    expect(parsed.summary.fixtureCount).toBe(3);
  });

  test("fails when --min-coverage threshold is not met and returns 2 on invalid args", () => {
    const dir = makeTempDir();
    const outPath = join(dir, "cov.txt");
    const failCode = runExportCoverageCli([
      "--fixture",
      "pr-triage",
      "--min-coverage",
      "100",
      "--format",
      "text",
      "--out",
      outPath,
    ]);
    expect(failCode).toBe(EXPORT_COVERAGE_EXIT.COVERAGE_FAIL);

    expect(runExportCoverageCli(["--persona-by", "bogus"])).toBe(EXPORT_COVERAGE_EXIT.USAGE_ERROR);
    expect(runExportCoverageCli(["--min-coverage", "150"])).toBe(EXPORT_COVERAGE_EXIT.USAGE_ERROR);
    expect(runExportCoverageCli(["--format", "yaml"])).toBe(EXPORT_COVERAGE_EXIT.USAGE_ERROR);
  });
});
