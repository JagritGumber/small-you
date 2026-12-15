import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildScoreboard, compareRuns, runCompareCli } from "./compare.ts";
import { GATE_EXIT, evaluateGate, runGateCli } from "./gate.ts";
import { type Answer, type Condition, type Run } from "./lib.ts";
import {
  escapeXml,
  formatComparisonGithubSummary,
  formatComparisonJunitXml,
  formatGateGithubSummary,
  formatGateJunitXml,
  formatScoreboardGithubSummary,
  formatScoreboardJunitXml,
  writeGithubStepSummary,
} from "./reporters.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRun(opts: {
  fixture?: string;
  model: string;
  condition: Condition;
  run?: number;
  pick?: string | null;
  ok?: boolean;
  ms?: number;
  next_steps?: string[];
}): Run {
  const answer: Answer = {
    pick: opts.pick ?? null,
    skipped: [],
    questions: [],
    next_steps: opts.next_steps ?? [],
    last_message: "",
  };
  return {
    ...(opts.fixture ? { fixture: opts.fixture } : {}),
    model: opts.model,
    condition: opts.condition,
    run: opts.run ?? 1,
    ms: opts.ms ?? 1250,
    ok: opts.ok ?? true,
    ...(opts.ok === false ? { error: "timeout" } : { answer }),
    raw: "{}",
  };
}

function writeJsonl(path: string, runs: Run[]): void {
  writeFileSync(path, runs.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("JUnit XML exporters", () => {
  test("escapes XML special entities and strips illegal control characters", () => {
    const raw = `a & b < c > d "e" 'f'\x00\x07\n\t`;
    expect(escapeXml(raw)).toBe("a &amp; b &lt; c &gt; d &quot;e&quot; &apos;f&apos;\n\t");
  });

  test("formats scoreboard JUnit XML with passing, failing, and errored cells", () => {
    const runs = [
      makeRun({ model: "org/model<1>", condition: "small-you", pick: "LUM-12", ms: 1000 }),
      makeRun({ model: "org/model<1>", condition: "bare", pick: "LUM-23", ms: 2000 }),
      makeRun({ model: "org/model<1>", condition: "answered", ok: false, ms: 500 }),
    ];
    const board = buildScoreboard(runs, ["sample.jsonl"]);
    const xml = formatScoreboardJunitXml(board);

    expect(xml).toStartWith('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain('<testsuites tests="3" failures="1" errors="1" time="3.500">');
    expect(xml).toContain('classname="default.org/model&lt;1&gt;"');
    expect(xml).toContain('<failure type="EvalFailure"');
    expect(xml).toContain('<error type="RunError"');
    expect(xml).toContain("</testsuites>");
    expect(xml).not.toContain("\u2014");
  });

  test("formats comparison and gate JUnit XML accurately", () => {
    const baseline = [
      makeRun({ model: "m", condition: "small-you", pick: "LUM-12", ms: 1000 }),
      makeRun({ model: "old", condition: "bare", pick: "LUM-12", ms: 500 }),
    ];
    const candidate = [
      makeRun({ model: "m", condition: "small-you", pick: "LUM-23", ms: 1500 }),
    ];

    const cmp = compareRuns(baseline, candidate, { baselineLabel: "base.jsonl", candidateLabel: "cand.jsonl" });
    const cmpXml = formatComparisonJunitXml(cmp);
    expect(cmpXml).toContain('tests="2" failures="1" errors="0" skipped="1"');
    expect(cmpXml).toContain('<failure type="Regression"');
    expect(cmpXml).toContain("<skipped message=");

    const gate = evaluateGate(baseline, candidate, {
      baselineLabel: "base.jsonl",
      candidateLabel: "cand.jsonl",
      thresholds: { maxDrop: 0, maxTrapRegression: 0, minPassRate: 0.9, failOnRemoved: true },
    });
    const gateXml = formatGateJunitXml(gate);
    // 5 overall checks (including minPassRate) + 2 diff cells = 7 testcases.
    expect(gateXml).toContain('<testsuites tests="7"');
    expect(gateXml).toContain('type="OVERALL_PASS_RATE_DROP"');
    expect(gateXml).toContain('type="OVERALL_TRAP_REGRESSION"');
    expect(gateXml).toContain('type="MIN_PASS_RATE_NOT_MET"');
    expect(gateXml).toContain('type="CELL_PASS_RATE_DROP"');
    expect(gateXml).toContain('type="CELL_REMOVED"');
  });
});

describe("GitHub Actions Step Summary exporters", () => {
  test("formats scoreboard, comparison, and gate summaries with zero em-dashes", () => {
    const baseline = [
      makeRun({ model: "m", condition: "small-you", pick: "LUM-12" }),
      makeRun({ model: "m", condition: "answered", pick: "LUM-12" }),
    ];
    const candidate = [
      makeRun({ model: "m", condition: "small-you", pick: "LUM-23" }),
      makeRun({ model: "m", condition: "answered", pick: "LUM-12" }),
    ];

    const boardMd = formatScoreboardGithubSummary(buildScoreboard(baseline, ["base.jsonl"]));
    expect(boardMd).toContain("## Small You Experiment Scoreboard [PASS]");
    expect(boardMd).toContain("<details>");
    expect(boardMd).not.toContain("\u2014");

    const cmpMd = formatComparisonGithubSummary(
      compareRuns(baseline, candidate, { baselineLabel: "base.jsonl", candidateLabel: "cand.jsonl" }),
    );
    expect(cmpMd).toContain("## Small You Experiment Comparison [REGRESSED]");
    expect(cmpMd).toContain("<summary>Regressions (1)</summary>");
    expect(cmpMd).not.toContain("\u2014");

    const gateMd = formatGateGithubSummary(
      evaluateGate(baseline, candidate, { baselineLabel: "base.jsonl", candidateLabel: "cand.jsonl" }),
    );
    expect(gateMd).toContain("## Small You Regression Gate [FAIL]");
    expect(gateMd).toContain("### Gate Violations");
    expect(gateMd).toContain("OVERALL_PASS_RATE_DROP");
    expect(gateMd).not.toContain("\u2014");
  });

  test("writeGithubStepSummary appends to target path or GITHUB_STEP_SUMMARY and returns null when unset", () => {
    const dir = makeTempDir("small-you-gha-");
    const summaryFile = join(dir, "step-summary.md");

    expect(writeGithubStepSummary("## A", undefined, {})).toBeNull();
    expect(writeGithubStepSummary("## First", undefined, { GITHUB_STEP_SUMMARY: summaryFile })).toBe(summaryFile);
    expect(writeGithubStepSummary("## Second", summaryFile, {})).toBe(summaryFile);

    const content = readFileSync(summaryFile, "utf8");
    expect(content).toBe("## First\n\n## Second\n\n");
  });
});

describe("CLI integration for github and junit exporters", () => {
  test("compare and gate CLIs export JUnit XML and GitHub Step Summary files", () => {
    const dir = makeTempDir("small-you-rep-cli-");
    const baseFile = join(dir, "base.jsonl");
    const candFile = join(dir, "cand.jsonl");
    const boardXml = join(dir, "scoreboard.xml");
    const boardGha = join(dir, "scoreboard-summary.md");
    const gateXml = join(dir, "gate.xml");
    const gateGha = join(dir, "gate-summary.md");
    const gateOut = join(dir, "gate-primary.xml");

    writeJsonl(baseFile, [makeRun({ model: "m", condition: "small-you", pick: "LUM-12" })]);
    writeJsonl(candFile, [makeRun({ model: "m", condition: "small-you", pick: "LUM-12" })]);

    expect(
      runCompareCli([
        "--scoreboard",
        baseFile,
        "--format",
        "github",
        "--out",
        boardGha,
        "--junit-out",
        boardXml,
      ]),
    ).toBe(0);
    expect(readFileSync(boardGha, "utf8")).toContain("## Small You Experiment Scoreboard [PASS]");
    expect(readFileSync(boardXml, "utf8")).toContain('<testsuite name="small-you.scoreboard"');

    expect(
      runGateCli([
        "--baseline",
        baseFile,
        "--candidate",
        candFile,
        "--format",
        "junit",
        "--out",
        gateOut,
        "--junit-out",
        gateXml,
        "--github-summary-out",
        gateGha,
      ]),
    ).toBe(GATE_EXIT.PASS);
    expect(readFileSync(gateOut, "utf8")).toContain('<testsuite name="small-you.gate"');
    expect(readFileSync(gateXml, "utf8")).toContain('failures="0"');
    expect(readFileSync(gateGha, "utf8")).toContain("## Small You Regression Gate [PASS]");
  });
});
