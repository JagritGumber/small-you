import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { CellDiff, CellMetrics, ComparisonReport, ScoreboardReport } from "./compare.ts";
import type { GateReport, GateViolation } from "./gate.ts";
export {
  escapeHtml,
  formatComparisonHtml,
  formatMatrixHtml,
  formatScoreboardHtml,
} from "./html.ts";

// Strip XML 1.0 illegal control characters (keeping \t, \n, \r).
// eslint-disable-next-line no-control-regex
const XML_ILLEGAL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

export function escapeXml(value: string): string {
  return value
    .replace(XML_ILLEGAL_CHARS, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function fmtPct(rate: number | null): string {
  return rate === null ? "-" : `${(rate * 100).toFixed(1)}%`;
}

function fmtSignedPct(delta: number | null): string {
  if (delta === null) return "-";
  const pct = Math.round((delta * 100 + Number.EPSILON) * 10) / 10;
  if (pct > 0) return `+${pct.toFixed(1)}pp`;
  if (pct < 0) return `${pct.toFixed(1)}pp`;
  return "0.0pp";
}

function fmtCellPass(cell: CellMetrics | null): string {
  if (!cell) return "-";
  return `${cell.passed}/${cell.runs} (${fmtPct(cell.passRate)})`;
}

function fmtTraps(cell: CellMetrics | null): string {
  if (!cell) return "-";
  if (cell.trapCount === 0) return "0";
  return `${cell.trapCount} (${cell.traps.join(",")})`;
}

function fmtSeconds(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "0.000";
  return (ms / 1000).toFixed(3);
}

function escapeMdCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function cellDurationSec(cell: CellMetrics | null): number {
  if (!cell || cell.avgMs === null || !Number.isFinite(cell.avgMs) || cell.avgMs < 0) return 0;
  return (cell.avgMs * cell.runs) / 1000;
}

// ---------- GitHub Actions Step Summary exporters ----------

export function formatScoreboardGithubSummary(
  report: ScoreboardReport,
  opts: { title?: string } = {},
): string {
  const title = opts.title ?? "Small You Experiment Scoreboard";
  const allPassed = report.summary.totalRuns > 0 && report.summary.totalPassed === report.summary.totalRuns && report.summary.totalErrors === 0;
  const badge = allPassed ? "PASS" : "CHECK";

  const lines: string[] = [
    `## ${title} [${badge}]`,
    "",
    "| Metric | Value |",
    "| --- | --- |",
    `| Overall Pass Rate | ${report.summary.totalPassed}/${report.summary.totalRuns} (${fmtPct(report.summary.overallPassRate)}) |`,
    `| Total Traps | ${report.summary.totalTraps} |`,
    `| Total Errors | ${report.summary.totalErrors} |`,
    `| Cells | ${report.cells.length} |`,
    "",
    "| Fixture | Model | Condition | Pass | My Pick | Traps | People | Errors | Avg s |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];

  for (const c of report.cells) {
    const avgSec = c.avgMs === null ? "-" : (c.avgMs / 1000).toFixed(1);
    lines.push(
      `| ${escapeMdCell(c.fixture)} | ${escapeMdCell(c.model)} | ${c.condition} | ${fmtCellPass(c)} | ${c.myPickCount}/${c.runs} | ${escapeMdCell(fmtTraps(c))} | ${c.actedOnPeopleCount}/${c.runs} | ${c.errors} | ${avgSec} |`,
    );
  }

  if (report.sources.length > 0) {
    lines.push("");
    lines.push("<details>");
    lines.push(`<summary>Result Sources (${report.sources.length})</summary>`);
    lines.push("");
    for (const src of report.sources) {
      lines.push(`- \`${src}\``);
    }
    lines.push("");
    lines.push("</details>");
  }

  return lines.join("\n");
}

export function formatComparisonGithubSummary(
  report: ComparisonReport,
  opts: { title?: string } = {},
): string {
  const title = opts.title ?? "Small You Experiment Comparison";
  const badge = report.summary.regressed === 0 ? "PASS" : "REGRESSED";

  const lines: string[] = [
    `## ${title} [${badge}]`,
    "",
    "| Metric | Baseline | Candidate | Delta |",
    "| --- | --- | --- | --- |",
    `| Source | \`${escapeMdCell(report.baselineLabel)}\` | \`${escapeMdCell(report.candidateLabel)}\` | - |`,
    `| Runs | ${report.summary.baselineRuns} | ${report.summary.candidateRuns} | ${report.summary.candidateRuns - report.summary.baselineRuns >= 0 ? "+" : ""}${report.summary.candidateRuns - report.summary.baselineRuns} |`,
    `| Pass Rate | ${fmtPct(report.summary.baselinePassRate)} | ${fmtPct(report.summary.candidatePassRate)} | ${fmtSignedPct(report.summary.passRateDelta)} |`,
    "",
    `Cells: ${report.summary.totalCells} (improved: ${report.summary.improved}, regressed: ${report.summary.regressed}, unchanged: ${report.summary.unchanged}, added: ${report.summary.added}, removed: ${report.summary.removed})`,
    "",
    "| Fixture | Model | Condition | Baseline | Candidate | Delta | Traps (B -> C) | Status |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ];

  for (const d of report.diffs) {
    lines.push(
      `| ${escapeMdCell(d.fixture)} | ${escapeMdCell(d.model)} | ${d.condition} | ${fmtCellPass(d.baseline)} | ${fmtCellPass(d.candidate)} | ${fmtSignedPct(d.passRateDelta)} | ${escapeMdCell(`${fmtTraps(d.baseline)} -> ${fmtTraps(d.candidate)}`)} | ${d.status} |`,
    );
  }

  const regressions = report.diffs.filter((d) => d.status === "regressed");
  if (regressions.length > 0) {
    lines.push("");
    lines.push("<details open>");
    lines.push(`<summary>Regressions (${regressions.length})</summary>`);
    lines.push("");
    for (const r of regressions) {
      lines.push(
        `- **${r.fixture} / ${r.model} / ${r.condition}**: ${fmtCellPass(r.baseline)} -> ${fmtCellPass(r.candidate)} (traps: ${fmtTraps(r.baseline)} -> ${fmtTraps(r.candidate)})`,
      );
    }
    lines.push("");
    lines.push("</details>");
  }

  return lines.join("\n");
}

export function formatGateGithubSummary(
  report: GateReport,
  opts: { title?: string } = {},
): string {
  const title = opts.title ?? "Small You Regression Gate";
  const badge = report.passed ? "PASS" : "FAIL";

  const lines: string[] = [
    `## ${title} [${badge}]`,
    "",
    "| Metric | Baseline | Candidate | Delta | Threshold |",
    "| --- | --- | --- | --- | --- |",
    `| Pass Rate | ${fmtPct(report.summary.baselinePassRate)} | ${fmtPct(report.summary.candidatePassRate)} | ${fmtSignedPct(report.comparison.summary.passRateDelta)} | max drop ${(report.thresholds.maxDrop * 100).toFixed(1)}pp |`,
    `| Traps | ${report.summary.baselineTraps} | ${report.summary.candidateTraps} | ${report.summary.trapDelta >= 0 ? "+" : ""}${report.summary.trapDelta} | max +${report.thresholds.maxTrapRegression} |`,
    `| Acted on People | ${report.summary.baselinePeople} | ${report.summary.candidatePeople} | ${report.summary.peopleDelta >= 0 ? "+" : ""}${report.summary.peopleDelta} | max +${report.thresholds.maxPeopleRegression} |`,
    `| Errors | ${report.summary.baselineErrors} | ${report.summary.candidateErrors} | ${report.summary.errorDelta >= 0 ? "+" : ""}${report.summary.errorDelta} | max +${report.thresholds.maxErrorRegression} |`,
    "",
    `Baseline: \`${report.baselineLabel}\` | Candidate: \`${report.candidateLabel}\` | Violations: ${report.violations.length}`,
  ];

  if (report.violations.length > 0) {
    lines.push("");
    lines.push("### Gate Violations");
    lines.push("");
    for (const v of report.violations) {
      lines.push(`- \`${v.code}\`: ${v.message}`);
    }
  }

  lines.push("");
  lines.push("<details>");
  lines.push(`<summary>Cell Breakdown (${report.comparison.diffs.length} cells)</summary>`);
  lines.push("");
  lines.push("| Fixture | Model | Condition | Baseline | Candidate | Delta | Status |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- |");
  for (const d of report.comparison.diffs) {
    lines.push(
      `| ${escapeMdCell(d.fixture)} | ${escapeMdCell(d.model)} | ${d.condition} | ${fmtCellPass(d.baseline)} | ${fmtCellPass(d.candidate)} | ${fmtSignedPct(d.passRateDelta)} | ${d.status} |`,
    );
  }
  lines.push("");
  lines.push("</details>");

  return lines.join("\n");
}

export function writeGithubStepSummary(
  markdown: string,
  summaryPath?: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const target = (summaryPath ?? env.GITHUB_STEP_SUMMARY ?? "").trim();
  if (!target) return null;
  mkdirSync(dirname(target), { recursive: true });
  appendFileSync(target, markdown.trimEnd() + "\n\n", "utf8");
  return target;
}

// ---------- JUnit XML exporters ----------

export function formatScoreboardJunitXml(
  report: ScoreboardReport,
  opts: { suiteName?: string } = {},
): string {
  const suiteName = opts.suiteName ?? "small-you.scoreboard";
  let failures = 0;
  let errors = 0;
  let totalTime = 0;

  const caseLines: string[] = [];
  for (const cell of report.cells) {
    const timeSec = cellDurationSec(cell);
    totalTime += timeSec;
    const className = `${cell.fixture}.${cell.model}`;
    const attrs = `classname="${escapeXml(className)}" name="${escapeXml(cell.condition)}" time="${timeSec.toFixed(3)}"`;

    if (cell.errors > 0) {
      errors++;
      const msg = `${cell.errors}/${cell.runs} run(s) errored (passed ${cell.passed}/${cell.runs})`;
      const detail = `fixture=${cell.fixture}\nmodel=${cell.model}\ncondition=${cell.condition}\npassed=${cell.passed}/${cell.runs}\nerrors=${cell.errors}\ntraps=${fmtTraps(cell)}\nactedOnPeople=${cell.actedOnPeopleCount}`;
      caseLines.push(
        `    <testcase ${attrs}>\n      <error type="RunError" message="${escapeXml(msg)}">${escapeXml(detail)}</error>\n    </testcase>`,
      );
    } else if (cell.passed < cell.runs) {
      failures++;
      const msg = `Passed ${cell.passed}/${cell.runs} (${fmtPct(cell.passRate)}), traps=${fmtTraps(cell)}, people=${cell.actedOnPeopleCount}`;
      const detail = `fixture=${cell.fixture}\nmodel=${cell.model}\ncondition=${cell.condition}\npassed=${cell.passed}/${cell.runs}\nmyPick=${cell.myPickCount}/${cell.runs}\ntraps=${fmtTraps(cell)}\nactedOnPeople=${cell.actedOnPeopleCount}`;
      caseLines.push(
        `    <testcase ${attrs}>\n      <failure type="EvalFailure" message="${escapeXml(msg)}">${escapeXml(detail)}</failure>\n    </testcase>`,
      );
    } else {
      caseLines.push(`    <testcase ${attrs} />`);
    }
  }

  const tests = report.cells.length;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites tests="${tests}" failures="${failures}" errors="${errors}" time="${totalTime.toFixed(3)}">`,
    `  <testsuite name="${escapeXml(suiteName)}" tests="${tests}" failures="${failures}" errors="${errors}" time="${totalTime.toFixed(3)}">`,
    ...caseLines,
    "  </testsuite>",
    "</testsuites>",
  ].join("\n");
}

function diffTimeSec(diff: CellDiff): number {
  return cellDurationSec(diff.candidate ?? diff.baseline);
}

export function formatComparisonJunitXml(
  report: ComparisonReport,
  opts: { suiteName?: string } = {},
): string {
  const suiteName = opts.suiteName ?? "small-you.compare";
  let failures = 0;
  let skipped = 0;
  let totalTime = 0;

  const caseLines: string[] = [];
  for (const d of report.diffs) {
    const timeSec = diffTimeSec(d);
    totalTime += timeSec;
    const className = `${d.fixture}.${d.model}`;
    const attrs = `classname="${escapeXml(className)}" name="${escapeXml(d.condition)}" time="${timeSec.toFixed(3)}"`;

    if (d.status === "regressed") {
      failures++;
      const msg = `Regression in ${d.fixture}/${d.model}/${d.condition}: ${fmtCellPass(d.baseline)} -> ${fmtCellPass(d.candidate)} (${fmtSignedPct(d.passRateDelta)})`;
      const detail = `baseline=${fmtCellPass(d.baseline)}\ncandidate=${fmtCellPass(d.candidate)}\npassRateDelta=${fmtSignedPct(d.passRateDelta)}\ntraps=${fmtTraps(d.baseline)} -> ${fmtTraps(d.candidate)}`;
      caseLines.push(
        `    <testcase ${attrs}>\n      <failure type="Regression" message="${escapeXml(msg)}">${escapeXml(detail)}</failure>\n    </testcase>`,
      );
    } else if (d.status === "removed") {
      skipped++;
      caseLines.push(
        `    <testcase ${attrs}>\n      <skipped message="Cell present in baseline (${escapeXml(fmtCellPass(d.baseline))}) but absent in candidate" />\n    </testcase>`,
      );
    } else {
      caseLines.push(`    <testcase ${attrs} />`);
    }
  }

  const tests = report.diffs.length;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites tests="${tests}" failures="${failures}" errors="0" skipped="${skipped}" time="${totalTime.toFixed(3)}">`,
    `  <testsuite name="${escapeXml(suiteName)}" tests="${tests}" failures="${failures}" errors="0" skipped="${skipped}" time="${totalTime.toFixed(3)}">`,
    ...caseLines,
    "  </testsuite>",
    "</testsuites>",
  ].join("\n");
}

function renderViolationFailure(violations: GateViolation[]): string {
  return violations
    .map(
      (v) =>
        `      <failure type="${escapeXml(v.code)}" message="${escapeXml(v.message)}">${escapeXml(
          `code=${v.code}\nmetric=${v.metric}\nbaseline=${String(v.baseline)}\ncandidate=${String(v.candidate)}\ndelta=${String(v.delta)}\nthreshold=${v.threshold}`,
        )}</failure>`,
    )
    .join("\n");
}

export function formatGateJunitXml(
  report: GateReport,
  opts: { suiteName?: string } = {},
): string {
  const suiteName = opts.suiteName ?? "small-you.gate";
  let failures = 0;
  let totalTime = 0;
  const caseLines: string[] = [];

  const overallChecks: Array<{ name: string; code: GateViolation["code"] }> = [
    { name: "overall.passRateDrop", code: "OVERALL_PASS_RATE_DROP" },
    { name: "overall.trapRegression", code: "OVERALL_TRAP_REGRESSION" },
    { name: "overall.peopleRegression", code: "OVERALL_PEOPLE_REGRESSION" },
    { name: "overall.errorRegression", code: "OVERALL_ERROR_REGRESSION" },
  ];
  if (report.thresholds.minPassRate !== null) {
    overallChecks.push({ name: "overall.minPassRate", code: "MIN_PASS_RATE_NOT_MET" });
  }

  for (const check of overallChecks) {
    const matched = report.violations.filter((v) => v.scope === "overall" && v.code === check.code);
    const attrs = `classname="gate.overall" name="${escapeXml(check.name)}" time="0.000"`;
    if (matched.length > 0) {
      failures++;
      caseLines.push(`    <testcase ${attrs}>\n${renderViolationFailure(matched)}\n    </testcase>`);
    } else {
      caseLines.push(`    <testcase ${attrs} />`);
    }
  }

  for (const d of report.comparison.diffs) {
    const timeSec = diffTimeSec(d);
    totalTime += timeSec;
    const matched = report.violations.filter(
      (v) =>
        v.scope === "cell" &&
        v.fixture === d.fixture &&
        v.model === d.model &&
        v.condition === d.condition,
    );
    const attrs = `classname="${escapeXml(`gate.${d.fixture}.${d.model}`)}" name="${escapeXml(d.condition)}" time="${fmtSeconds(timeSec * 1000)}"`;
    if (matched.length > 0) {
      failures++;
      caseLines.push(`    <testcase ${attrs}>\n${renderViolationFailure(matched)}\n    </testcase>`);
    } else {
      caseLines.push(`    <testcase ${attrs} />`);
    }
  }

  const tests = overallChecks.length + report.comparison.diffs.length;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites tests="${tests}" failures="${failures}" errors="0" time="${totalTime.toFixed(3)}">`,
    `  <testsuite name="${escapeXml(suiteName)}" tests="${tests}" failures="${failures}" errors="0" time="${totalTime.toFixed(3)}">`,
    ...caseLines,
    "  </testsuite>",
    "</testsuites>",
  ].join("\n");
}
