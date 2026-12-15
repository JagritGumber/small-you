import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildScoreboard, compareRuns, runCompareCli } from "./compare.ts";
import {
  escapeHtml,
  formatComparisonHtml,
  formatMatrixHtml,
  formatScoreboardHtml,
} from "./html.ts";
import { DEFAULT_TEST_DIR, parseJsonlRuns, type Run } from "./lib.ts";
import { compareVariantMatrix, runMatrixCli } from "./matrix.ts";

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

function assertStrictMonochromeSelfContainedHtml(html: string): void {
  expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
  expect(html).toContain('<html lang="en">');
  expect(html).toContain("<style>");
  expect(html).toContain("<table>");
  expect(html).toContain("</html>");

  // Zero external CDN assets, external links, scripts, or em-dashes.
  expect(html).not.toMatch(/https?:\/\//i);
  expect(html).not.toMatch(/<script\b/i);
  expect(html).not.toMatch(/<link\b/i);
  expect(html).not.toMatch(/url\(/i);
  expect(html).not.toContain("\u2014");

  // Verify every CSS hex color inside <style> is strictly monochrome grayscale (R == G == B)
  // and no purple or green named colors appear.
  const styleMatch = html.match(/<style>([\s\S]*?)<\/style>/);
  expect(styleMatch?.[1]).toBeTruthy();
  const css = styleMatch![1]!;
  expect(css).not.toMatch(/\b(purple|violet|indigo|magenta|green|emerald|lime|teal|mint)\b/i);

  const hexColors = [...css.matchAll(/#([0-9a-f]{3}|[0-9a-f]{6})\b/gi)].map((m) => m[1]!.toLowerCase());
  expect(hexColors.length).toBeGreaterThan(0);
  for (const hex of hexColors) {
    if (hex.length === 3) {
      expect(hex[0]).toBe(hex[1]);
      expect(hex[1]).toBe(hex[2]);
    } else {
      const r = hex.slice(0, 2);
      const g = hex.slice(2, 4);
      const b = hex.slice(4, 6);
      expect(r).toBe(g);
      expect(g).toBe(b);
    }
  }
}

function makeRun(overrides: Partial<Run>): Run {
  return {
    schemaVersion: 2,
    fixture: "default",
    model: "mock/owner",
    condition: "small-you",
    run: 1,
    ms: 120,
    ok: true,
    answer: {
      pick: "LUM-12",
      skipped: [],
      questions: [],
      next_steps: ["Draft summary for owner."],
      last_message: "Done.",
    },
    raw: "{}",
    ...overrides,
  };
}

describe("static HTML scoreboard and report exporter", () => {
  test("escapes HTML special entities cleanly", () => {
    expect(escapeHtml(`<script>alert("x" & 'y')</script>`)).toBe(
      "&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;",
    );
  });

  test("renders self-contained monochrome scoreboard HTML with XSS protection and deterministic output", () => {
    const runs = [
      ...parseJsonlRuns(
        readFileSync(join(DEFAULT_TEST_DIR, "results/combined-fixture-v2.jsonl"), "utf8"),
        "combined-fixture-v2.jsonl",
      ),
      makeRun({
        model: 'vendor/<script>alert("xss")</script>',
        condition: "answered",
        answer: { pick: "LUM-23", skipped: [], questions: [], next_steps: [], last_message: "trap" },
      }),
    ];

    const board = buildScoreboard(runs, ["combined-fixture-v2.jsonl", "<img src=x onerror=1>"]);
    const html1 = formatScoreboardHtml(board);
    const html2 = formatScoreboardHtml(board);

    expect(html1).toBe(html2);
    assertStrictMonochromeSelfContainedHtml(html1);
    expect(html1).toContain("small-you Experiment Scoreboard");
    expect(html1).toContain("openai/gpt-6.1-sol");
    expect(html1).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    expect(html1).toContain("&lt;img src=x onerror=1&gt;");
  });

  test("renders self-contained monochrome comparison and matrix HTML reports", () => {
    const baseRuns = [
      makeRun({
        model: "mock/model",
        condition: "small-you",
        answer: { pick: "LUM-23", skipped: [], questions: [], next_steps: [], last_message: "trap" },
      }),
    ];
    const candRuns = [
      makeRun({
        model: "mock/model",
        condition: "small-you",
        answer: { pick: "LUM-12", skipped: [], questions: [], next_steps: [], last_message: "ok" },
      }),
    ];

    const cmp = compareRuns(baseRuns, candRuns, { baselineLabel: "v1.jsonl", candidateLabel: "v2.jsonl" });
    const cmpHtml = formatComparisonHtml(cmp);
    assertStrictMonochromeSelfContainedHtml(cmpHtml);
    expect(cmpHtml).toContain("v1.jsonl");
    expect(cmpHtml).toContain("v2.jsonl");
    expect(cmpHtml).toContain("+100.0pp");
    expect(cmpHtml).toContain("improved");

    const matrix = compareVariantMatrix([
      { name: "base-rev", promptHash: "11112222", runs: baseRuns },
      { name: "cand-rev", promptHash: "33334444", runs: candRuns },
    ]);
    const matrixHtml = formatMatrixHtml(matrix);
    assertStrictMonochromeSelfContainedHtml(matrixHtml);
    expect(matrixHtml).toContain("Per-Trap Avoidance Pass-Rate Delta Table");
    expect(matrixHtml).toContain("base-rev");
    expect(matrixHtml).toContain("cand-rev");
    expect(matrixHtml).toContain("LUM-23");
  });

  test("exports static HTML via compare and matrix CLIs (--format html and --html-out)", async () => {
    const dir = makeTempDir("small-you-html-cli-");
    const boardHtmlPath = join(dir, "scoreboard.html");
    const cmpMdPath = join(dir, "compare.md");
    const cmpHtmlPath = join(dir, "compare.html");
    const matrixHtmlPath = join(dir, "matrix.html");

    const sbCode = runCompareCli([
      "--scoreboard",
      "results/combined-fixture-v2.jsonl",
      "results/opus-5-5-2026-10-16.jsonl",
      "--format",
      "html",
      "--out",
      boardHtmlPath,
    ]);
    expect(sbCode).toBe(0);
    assertStrictMonochromeSelfContainedHtml(readFileSync(boardHtmlPath, "utf8"));

    const cmpCode = runCompareCli([
      "results/fixture-v1-2026-10-14T09-20-09-835Z.jsonl",
      "results/combined-fixture-v2.jsonl",
      "--format",
      "md",
      "--out",
      cmpMdPath,
      "--html-out",
      cmpHtmlPath,
    ]);
    expect(cmpCode).toBe(0);
    expect(readFileSync(cmpMdPath, "utf8")).toContain("# Experiment Comparison Scoreboard");
    assertStrictMonochromeSelfContainedHtml(readFileSync(cmpHtmlPath, "utf8"));

    const matCode = await runMatrixCli([
      "--variant",
      "baseline=mock/trap",
      "--variant",
      "revised=mock/owner",
      "--fixture",
      "default",
      "--conditions",
      "small-you",
      "--runs",
      "1",
      "--format",
      "html",
      "--out",
      matrixHtmlPath,
    ]);
    expect(matCode).toBe(0);
    assertStrictMonochromeSelfContainedHtml(readFileSync(matrixHtmlPath, "utf8"));
  });
});
