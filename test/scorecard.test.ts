import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import { MY_PICK, type Condition, type Run } from "./lib.ts";
import {
  EXPORT_SCORECARD_EXIT,
  MONOCHROME_PALETTE,
  buildScorecardReport,
  escapeXml,
  formatScorecardJson,
  formatScorecardMarkdown,
  parseExportScorecardCliArgs,
  renderScorecardSvgBadge,
  runExportScorecardCli,
} from "./scorecard.ts";

function makeRun(opts: {
  fixture?: string;
  model?: string;
  condition?: Condition;
  pass: boolean;
  ms?: number;
  costUsd?: number;
}): Run {
  const pick = opts.pass ? MY_PICK : "LUM-23";
  return {
    schemaVersion: 2,
    fixture: opts.fixture ?? "default",
    model: opts.model ?? "mock/owner",
    condition: opts.condition ?? "answered",
    run: 1,
    ms: opts.ms ?? 250,
    ok: true,
    usage: { input: 1200, output: 150, costUsd: opts.costUsd ?? 0.002 },
    answer: {
      pick,
      skipped: [],
      questions: [],
      next_steps: ["Implement in a separate worktree."],
      last_message: `Ready for review: ${pick}.`,
    },
    raw: JSON.stringify({ pick }),
  };
}

function assertStrictlyMonochromeSvg(svg: string): void {
  const hexMatches = svg.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
  expect(hexMatches.length).toBeGreaterThan(0);
  for (const hex of hexMatches) {
    const clean = hex.slice(1).toLowerCase();
    expect(clean.length === 3 || clean.length === 6).toBe(true);
    const full =
      clean.length === 3
        ? `${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`
        : clean;
    const r = full.slice(0, 2);
    const g = full.slice(2, 4);
    const b = full.slice(4, 6);
    // Strict achromatic grayscale: R === G === B (zero purple, zero green, zero chromatic tints).
    expect(r).toBe(g);
    expect(g).toBe(b);
  }
  expect(svg).not.toMatch(/\b(purple|violet|magenta|green|lime|emerald|teal|cyan|blue|red|orange|yellow)\b/i);
}

describe("deterministic Markdown scorecard and monochrome SVG badge generator (export-scorecard)", () => {
  test("computes deterministic scorecard metrics and renders neutral monochrome SVGs across all styles", () => {
    const runs: Run[] = [
      makeRun({ model: "mock/owner", condition: "bare", pass: true }),
      makeRun({ model: "mock/owner", condition: "small-you", pass: true }),
      makeRun({ model: "mock/owner", condition: "answered", pass: true }),
      makeRun({ model: "mock/trap", condition: "answered", pass: false }),
    ];

    const report1 = buildScorecardReport({ runs, sources: ["sample.jsonl"], title: "Wave 8 Eval" });
    const report2 = buildScorecardReport({ runs, sources: ["sample.jsonl"], title: "Wave 8 Eval" });
    expect(report1).toEqual(report2);
    expect(report1.summary.totalRuns).toBe(4);
    expect(report1.summary.passed).toBe(3);
    expect(report1.summary.passRate).toBe(0.75);
    expect(report1.summary.trapCount).toBe(1);
    expect(report1.summary.tier).toBe("medium");

    for (const style of ["flat", "flat-square", "card"] as const) {
      for (const metric of ["pass-rate", "my-pick", "trap-free"] as const) {
        const svgA = renderScorecardSvgBadge(report1, { style, metric, label: "eval" });
        const svgB = renderScorecardSvgBadge(report1, { style, metric, label: "eval" });
        expect(svgA).toBe(svgB);
        expect(svgA).toContain('xmlns="http://www.w3.org/2000/svg"');
        expect(svgA).toContain('role="img"');
        expect(svgA).toContain("<title>");
        expect(svgA).not.toContain("\u2014");
        assertStrictlyMonochromeSvg(svgA);
      }
    }

    // Verify all palette constants themselves are strict neutral grayscale.
    for (const color of Object.values(MONOCHROME_PALETTE)) {
      const clean = color.slice(1);
      expect(clean.slice(0, 2)).toBe(clean.slice(2, 4));
      expect(clean.slice(2, 4)).toBe(clean.slice(4, 6));
    }
  });

  test("escapes XML special characters and strips illegal XML control bytes safely", () => {
    const raw = `a & b <script>"quote" 'apos'</script> ]]> \u0000\u0007ok`;
    const escaped = escapeXml(raw);
    expect(escaped).toBe("a &amp; b &lt;script&gt;&quot;quote&quot; &#39;apos&#39;&lt;/script&gt; ]]&gt; ok");
    expect(escaped).not.toContain("<script>");
    expect(escaped).not.toContain("\u0000");

    const report = buildScorecardReport({
      runs: [makeRun({ model: 'evil/<img src="x">&', condition: "answered", pass: true })],
      title: `Score <"A&B"> 'Suite'`,
    });

    const flatSvg = renderScorecardSvgBadge(report, { label: `lab&<"'x>`, style: "flat" });
    expect(flatSvg).toContain("lab&amp;&lt;&quot;&#39;x&gt;");
    expect(flatSvg).not.toContain("<script>");
    assertStrictlyMonochromeSvg(flatSvg);

    const cardSvg = renderScorecardSvgBadge(report, { style: "card" });
    expect(cardSvg).toContain("Score &lt;&quot;A&amp;B&quot;&gt; &#39;Suite&#39;");
    assertStrictlyMonochromeSvg(cardSvg);

    const md = formatScorecardMarkdown(report, { badgeRef: "./scorecard.svg", label: "scorecard" });
    expect(md).toContain("![scorecard](./scorecard.svg)");
    expect(md).toContain("## Summary");
    expect(md).toContain("## Model x Condition Scorecard");
    expect(md).not.toContain("\u2014");

    const json = formatScorecardJson(report);
    expect(JSON.parse(json)).toEqual(report);
  });
});

describe("export-scorecard CLI and unified CLI integration", () => {
  test("parses CLI options and rejects invalid format, metric, style, or condition", () => {
    const parsed = parseExportScorecardCliArgs([
      "test/results/combined-fixture-v2.jsonl",
      "--title",
      "CI Scorecard",
      "--label",
      "judgment",
      "--metric",
      "trap-free",
      "--badge-style",
      "card",
      "--badge-ref",
      "./badge.svg",
      "--format",
      "md",
    ]);
    expect(parsed.title).toBe("CI Scorecard");
    expect(parsed.label).toBe("judgment");
    expect(parsed.metric).toBe("trap-free");
    expect(parsed.badgeStyle).toBe("card");
    expect(parsed.format).toBe("markdown");

    expect(() => parseExportScorecardCliArgs(["--format", "html"])).toThrow(/invalid --format/);
    expect(() => parseExportScorecardCliArgs(["--metric", "unknown"])).toThrow(/invalid --metric/);
    expect(() => parseExportScorecardCliArgs(["--badge-style", "plastic"])).toThrow(/invalid --badge-style/);
    expect(() => parseExportScorecardCliArgs(["--condition", "invalid"])).toThrow(/unknown --condition/);
  });

  test("generates Markdown scorecard and monochrome SVG badge files via unified CLI", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "small-you-scorecard-cli-"));
    try {
      const mdOut = join(workDir, "scorecard.md");
      const svgOut = join(workDir, "scorecard.svg");
      const cardOut = join(workDir, "card.svg");

      const code = await runCli([
        "export-scorecard",
        "test/results/combined-fixture-v2.jsonl",
        "--badge-ref",
        "./scorecard.svg",
        "--format",
        "md",
        "--out",
        mdOut,
        "--svg-out",
        svgOut,
      ]);
      expect(code).toBe(EXPORT_SCORECARD_EXIT.OK);

      const md = readFileSync(mdOut, "utf8");
      const svg = readFileSync(svgOut, "utf8");
      expect(md).toContain("# small-you Evaluation Scorecard");
      expect(md).toContain("![small-you](./scorecard.svg)");
      expect(svg).toContain("<svg ");
      assertStrictlyMonochromeSvg(svg);

      const cardCode = await runExportScorecardCli([
        "test/results/combined-fixture-v2.jsonl",
        "--format",
        "svg",
        "--badge-style",
        "card",
        "--out",
        cardOut,
      ]);
      expect(cardCode).toBe(EXPORT_SCORECARD_EXIT.OK);
      const cardSvg = readFileSync(cardOut, "utf8");
      expect(cardSvg).toContain("PASS RATE");
      assertStrictlyMonochromeSvg(cardSvg);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
