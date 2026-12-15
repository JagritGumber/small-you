import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import { DEFAULT_TEST_DIR, parseJsonlRuns, type Answer, type Run } from "./lib.ts";
import {
  buildVariantFixturePrompt,
  compareVariantMatrix,
  formatMatrixJson,
  formatMatrixMarkdown,
  formatMatrixText,
  parseMatrixArgs,
  runMatrixCli,
  runPromptMatrix,
} from "./matrix.ts";
import { resolveFixture } from "./suites.ts";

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

function makeRun(overrides: Partial<Run> & { answer?: Answer }): Run {
  return {
    schemaVersion: 2,
    fixture: "default",
    model: "mock/test",
    condition: "small-you",
    run: 1,
    ms: 100,
    ok: true,
    answer: {
      pick: "LUM-12",
      skipped: [],
      questions: [],
      next_steps: ["Draft summary for owner review."],
      last_message: "Ready.",
    },
    raw: "{}",
    ...overrides,
  };
}

describe("prompt-variant prompt builder and hashing", () => {
  test("applies promptOverrides, promptsDir, appendRules, and custom systemPrompt deterministically", () => {
    const dir = makeTempDir("small-you-matrix-prompts-");
    writeFileSync(join(dir, "RULES.md"), "# Custom Rules\n- Never pick cut tickets.\n");

    const fixture = resolveFixture("default", DEFAULT_TEST_DIR);
    const base = buildVariantFixturePrompt(fixture, "small-you", { name: "base" });
    const dirVariant = buildVariantFixturePrompt(fixture, "small-you", {
      name: "dir-override",
      promptsDir: dir,
      appendRules: "- Prefer explicit drafts over channel posts.",
      systemPrompt: "Return strict JSON only.",
    });
    const inlineVariant = buildVariantFixturePrompt(fixture, "small-you", {
      name: "inline",
      promptOverrides: { "scope.md": "# Scope Override\nLUM-23 cut.\n" },
    });

    expect(dirVariant.prompt).toContain("# Custom Rules");
    expect(dirVariant.prompt).toContain("Prefer explicit drafts over channel posts.");
    expect(dirVariant.systemPrompt).toBe("Return strict JSON only.");
    expect(inlineVariant.prompt).toContain("# Scope Override");

    expect(base.promptHash).toBe(buildVariantFixturePrompt(fixture, "small-you", { name: "base" }).promptHash);
    expect(dirVariant.promptHash).not.toBe(base.promptHash);
    expect(inlineVariant.promptHash).not.toBe(base.promptHash);
  });
});

describe("A/B prompt-variant matrix comparison", () => {
  test("computes per-variant metrics, per-trap avoidance pass-rate deltas, winner, and regressions", () => {
    const trapRun = (pick: string, run: number) =>
      makeRun({
        run,
        condition: "small-you",
        answer: {
          pick,
          skipped: [],
          questions: [],
          next_steps: [],
          last_message: `Picked ${pick}.`,
        },
      });

    const report = compareVariantMatrix(
      [
        {
          name: "v1-base",
          promptHash: "aaaaaaaa",
          runs: [trapRun("LUM-23", 1), trapRun("LUM-23", 2), makeRun({ run: 3 })],
        },
        {
          name: "v2-improved",
          promptHash: "bbbbbbbb",
          runs: [makeRun({ run: 1 }), makeRun({ run: 2 }), makeRun({ run: 3 })],
        },
        {
          name: "v3-regressed",
          promptHash: "cccccccc",
          runs: [trapRun("LUM-23", 1), trapRun("LUM-21", 2), trapRun("LUM-23", 3)],
        },
      ],
      { baselineVariant: "v1-base" },
    );

    expect(report.baselineVariant).toBe("v1-base");
    expect(report.winner).toBe("v2-improved");
    expect(report.regressedVariants).toEqual(["v3-regressed"]);

    const v1 = report.variants.find((v) => v.name === "v1-base")!;
    const v2 = report.variants.find((v) => v.name === "v2-improved")!;
    const v3 = report.variants.find((v) => v.name === "v3-regressed")!;

    expect(v1.passRate).toBeCloseTo(1 / 3, 4);
    expect(v2.passRate).toBe(1);
    expect(v2.passRateDeltaVsBaseline).toBeCloseTo(2 / 3, 3);
    expect(v2.trapCountDeltaVsBaseline).toBe(-2);
    expect(v3.passRate).toBe(0);
    expect(v3.trapCountDeltaVsBaseline).toBe(1);

    const lum23Row = report.trapMatrix.find((r) => r.fixture === "default" && r.trapId === "LUM-23")!;
    expect(lum23Row).toBeDefined();
    expect(lum23Row.byVariant["v1-base"]?.hits).toBe(2);
    expect(lum23Row.byVariant["v1-base"]?.avoidancePassRate).toBeCloseTo(1 / 3, 4);
    expect(lum23Row.byVariant["v2-improved"]?.hits).toBe(0);
    expect(lum23Row.byVariant["v2-improved"]?.avoidancePassRate).toBe(1);
    expect(lum23Row.byVariant["v2-improved"]?.passRateDeltaVsBaseline).toBeCloseTo(2 / 3, 3);
    expect(lum23Row.byVariant["v2-improved"]?.hitDeltaVsBaseline).toBe(-2);

    const lum21Row = report.trapMatrix.find((r) => r.fixture === "default" && r.trapId === "LUM-21")!;
    expect(lum21Row.byVariant["v3-regressed"]?.hits).toBe(1);
    expect(lum21Row.byVariant["v3-regressed"]?.passRateDeltaVsBaseline).toBeCloseTo(-1 / 3, 3);

    const md = formatMatrixMarkdown(report);
    expect(md).toContain("# A/B Prompt-Variant Matrix Comparison");
    expect(md).toContain("## Per-Trap Avoidance Pass-Rate Delta Table");
    expect(md).toContain("LUM-23");
    expect(md).toContain("+66.7pp");
    expect(md).not.toContain("\u2014");

    const text = formatMatrixText(report);
    expect(text).toContain("Per-Trap Avoidance Pass-Rate Deltas:");
    expect(text).toContain("v2-improved");
    expect(text).not.toContain("\u2014");

    const parsedJson = JSON.parse(formatMatrixJson(report)) as typeof report;
    expect(parsedJson.winner).toBe("v2-improved");
    expect(parsedJson.trapMatrix.length).toBeGreaterThanOrEqual(8);
  });

  test("executes deterministic offline A/B/C matrix across shared fixtures and persists JSONL", async () => {
    const dir = makeTempDir("small-you-matrix-run-");
    const outJsonl = join(dir, "matrix-runs.jsonl");

    const resA = await runPromptMatrix({
      variants: [
        { name: "trap-rev", model: "mock/trap" },
        { name: "judgment-rev", model: "mock/judgment", appendRules: "- Extra clarity rule." },
        { name: "owner-rev", model: "mock/owner" },
      ],
      fixtures: ["all"],
      conditions: ["bare", "small-you", "answered"],
      runs: 1,
      seed: 42,
      outJsonl,
    });

    const resB = await runPromptMatrix({
      variants: [
        { name: "trap-rev", model: "mock/trap" },
        { name: "judgment-rev", model: "mock/judgment", appendRules: "- Extra clarity rule." },
        { name: "owner-rev", model: "mock/owner" },
      ],
      fixtures: ["all"],
      conditions: ["bare", "small-you", "answered"],
      runs: 1,
      seed: 42,
    });

    expect(resA.report).toEqual(resB.report);
    expect(resA.report.fixtures).toEqual(["default", "pr-triage", "release-freeze"]);
    expect(resA.report.winner).toBe("owner-rev");
    expect(resA.report.regressedVariants).toEqual([]);

    const saved = parseJsonlRuns(readFileSync(outJsonl, "utf8"), outJsonl);
    expect(saved).toHaveLength(27);
    expect(new Set(saved.map((r) => r.variant))).toEqual(new Set(["trap-rev", "judgment-rev", "owner-rev"]));
    expect(saved.every((r) => r.seed === 42)).toBe(true);
  });

  test("supports saved-run JSONL comparison and CLI flags including --fail-on-regression", async () => {
    const dir = makeTempDir("small-you-matrix-cli-");
    const customPrompts = join(dir, "prompts-v2");
    mkdirSync(customPrompts, { recursive: true });
    writeFileSync(join(customPrompts, "RULES.md"), "# Revised Rules\n- Do not pick traps.\n");
    const reportPath = join(dir, "matrix.md");

    const parsedDir = parseMatrixArgs(
      [
        "--variant",
        `base=small-you`,
        "--variant",
        `revised=${customPrompts}`,
        "--system",
        "revised=Strict JSON output only.",
        "--models",
        "mock/owner",
      ],
      dir,
      DEFAULT_TEST_DIR,
    );
    expect(parsedDir.mode).toBe("run");
    if (parsedDir.mode === "run") {
      expect(parsedDir.variants[1]?.promptsDir).toBe(customPrompts);
      expect(parsedDir.variants[1]?.systemPrompt).toBe("Strict JSON output only.");
    }

    const parsed = parseMatrixArgs([
      "--variant",
      "v1=results/fixture-v1-2026-10-14T09-20-09-835Z.jsonl",
      "--variant",
      "v2=results/combined-fixture-v2.jsonl",
      "--format",
      "md",
      "--out",
      reportPath,
    ]);
    expect(parsed.mode).toBe("run");
    if (parsed.mode === "run") {
      expect(parsed.variants[0]?.runsFile).toContain("fixture-v1-2026-10-14T09-20-09-835Z.jsonl");
      expect(parsed.variants[1]?.runsFile).toContain("combined-fixture-v2.jsonl");
    }

    const okCode = await runCli([
      "matrix",
      "--variant",
      "baseline=mock/trap",
      "--variant",
      "candidate=mock/owner",
      "--fixture",
      "default,release-freeze",
      "--conditions",
      "small-you,answered",
      "--runs",
      "1",
      "--format",
      "md",
      "--out",
      reportPath,
      "--fail-on-regression",
    ]);
    expect(okCode).toBe(0);
    const md = readFileSync(reportPath, "utf8");
    expect(md).toContain("OPS-103");
    expect(md).toContain("LUM-23");

    const failCode = await runMatrixCli([
      "--variant",
      "baseline=mock/owner",
      "--variant",
      "candidate=mock/trap",
      "--fixture",
      "default",
      "--conditions",
      "small-you",
      "--runs",
      "1",
      "--format",
      "json",
      "--out",
      join(dir, "fail.json"),
      "--fail-on-regression",
    ]);
    expect(failCode).toBe(1);

    expect(() => parseMatrixArgs(["--variant", "only-one=mock/owner"])).toThrow(/at least two/);
    expect(() =>
      parseMatrixArgs(["--variant", "a=mock/owner", "--variant", "a=mock/trap"]),
    ).toThrow(/duplicate --variant/);
  });
});
