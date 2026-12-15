import type { CellMetrics, ComparisonReport, ScoreboardReport } from "./compare.ts";
import type { MatrixReport } from "./matrix.ts";

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtPct(rate: number | null): string {
  return rate === null ? "-" : `${(rate * 100).toFixed(1)}%`;
}

function fmtSignedPp(delta: number | null): string {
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
  return `${cell.trapCount} (${cell.traps.join(", ")})`;
}

function renderPassBar(rate: number | null): string {
  const pct = rate === null ? 0 : Math.max(0, Math.min(100, Math.round(rate * 1000) / 10));
  return `<span class="bar-wrap"><span class="bar-track"><span class="bar-fill" style="width:${pct}%"></span></span><span class="num">${escapeHtml(fmtPct(rate))}</span></span>`;
}

const MONOCHROME_CSS = `
:root {
  color-scheme: light;
  --bg: #ffffff;
  --surface: #f7f7f7;
  --surface-alt: #f0f0f0;
  --border: #d9d9d9;
  --border-strong: #a3a3a3;
  --ink: #141414;
  --ink-muted: #525252;
  --ink-subtle: #737373;
  --bar-fill: #1f1f1f;
  --bar-track: #e5e5e5;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 32px 24px 48px;
  background: var(--bg);
  color: var(--ink);
  font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
  font-size: 14px;
  line-height: 1.5;
}
main {
  max-width: 1120px;
  margin: 0 auto;
}
header {
  border-bottom: 2px solid var(--ink);
  padding-bottom: 16px;
  margin-bottom: 24px;
}
.eyebrow {
  font-size: 11px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--ink-subtle);
  margin: 0 0 6px;
}
h1 {
  margin: 0 0 8px;
  font-size: 24px;
  font-weight: 600;
  letter-spacing: -0.02em;
}
h2 {
  margin: 28px 0 12px;
  font-size: 15px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--ink);
}
.subtitle {
  margin: 0;
  color: var(--ink-muted);
  font-size: 13px;
}
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 12px;
  margin: 0 0 24px;
}
.kpi {
  background: var(--surface);
  border: 1px solid var(--border);
  padding: 14px 16px;
}
.kpi-label {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--ink-subtle);
  margin-bottom: 4px;
}
.kpi-value {
  font-size: 22px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.kpi-sub {
  font-size: 12px;
  color: var(--ink-muted);
  margin-top: 2px;
  font-variant-numeric: tabular-nums;
}
.table-wrap {
  overflow-x: auto;
  border: 1px solid var(--border);
  background: var(--bg);
}
table {
  width: 100%;
  border-collapse: collapse;
  font-variant-numeric: tabular-nums;
}
th, td {
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  text-align: left;
  vertical-align: middle;
}
th {
  background: var(--surface);
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--ink-muted);
  white-space: nowrap;
}
tbody tr:last-child td {
  border-bottom: none;
}
tbody tr:hover td {
  background: var(--surface);
}
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12.5px;
}
.num {
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.badge {
  display: inline-block;
  padding: 2px 8px;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  border: 1px solid var(--border-strong);
  background: var(--surface);
  color: var(--ink);
}
.badge-solid {
  background: var(--ink);
  border-color: var(--ink);
  color: var(--bg);
}
.badge-outline {
  background: var(--bg);
  border-color: var(--border-strong);
  color: var(--ink-muted);
}
.bar-wrap {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.bar-track {
  display: inline-block;
  width: 64px;
  height: 7px;
  background: var(--bar-track);
  overflow: hidden;
}
.bar-fill {
  display: block;
  height: 100%;
  background: var(--bar-fill);
}
.sources {
  margin-top: 24px;
  padding: 14px 16px;
  background: var(--surface);
  border: 1px solid var(--border);
  font-size: 12.5px;
  color: var(--ink-muted);
}
.sources ul {
  margin: 8px 0 0;
  padding-left: 18px;
}
footer {
  margin-top: 28px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
  font-size: 12px;
  color: var(--ink-subtle);
}
`.trim();

function wrapDocument(title: string, body: string): string {
  return [
    "<!DOCTYPE html>",
    '<html lang="en">',
    "<head>",
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    `  <title>${escapeHtml(title)}</title>`,
    `  <style>\n${MONOCHROME_CSS}\n  </style>`,
    "</head>",
    "<body>",
    "  <main>",
    body,
    "    <footer>Generated offline by small-you. Self-contained monochrome HTML report (zero external assets).</footer>",
    "  </main>",
    "</body>",
    "</html>",
  ].join("\n");
}

function statusBadge(status: string): string {
  const lower = status.toLowerCase();
  if (lower === "regressed" || lower === "fail") {
    return `<span class="badge badge-solid">${escapeHtml(status)}</span>`;
  }
  if (lower === "improved" || lower === "winner" || lower === "pass") {
    return `<span class="badge">${escapeHtml(status)}</span>`;
  }
  return `<span class="badge badge-outline">${escapeHtml(status)}</span>`;
}

export function formatScoreboardHtml(
  report: ScoreboardReport,
  opts: { title?: string } = {},
): string {
  const title = opts.title ?? "small-you Experiment Scoreboard";
  const rows = report.cells
    .map((c) => {
      const avgSec = c.avgMs === null ? "-" : `${(c.avgMs / 1000).toFixed(1)}s`;
      return [
        "          <tr>",
        `            <td class="mono">${escapeHtml(c.fixture)}</td>`,
        `            <td class="mono">${escapeHtml(c.model)}</td>`,
        `            <td class="mono">${escapeHtml(c.condition)}</td>`,
        `            <td class="num">${c.runs}</td>`,
        `            <td class="num">${renderPassBar(c.passRate)} <span class="mono">(${c.passed}/${c.runs})</span></td>`,
        `            <td class="num">${c.myPickCount}/${c.runs}</td>`,
        `            <td class="mono">${escapeHtml(fmtTraps(c))}</td>`,
        `            <td class="num">${c.actedOnPeopleCount}/${c.runs}</td>`,
        `            <td class="num">${c.errors}</td>`,
        `            <td class="num">${escapeHtml(avgSec)}</td>`,
        "          </tr>",
      ].join("\n");
    })
    .join("\n");

  const sourcesHtml =
    report.sources.length > 0
      ? [
          '    <section class="sources">',
          `      <strong>Result Sources (${report.sources.length})</strong>`,
          "      <ul>",
          ...report.sources.map((src) => `        <li class="mono">${escapeHtml(src)}</li>`),
          "      </ul>",
          "    </section>",
        ].join("\n")
      : "";

  const body = [
    "    <header>",
    '      <p class="eyebrow">small-you eval harness</p>',
    `      <h1>${escapeHtml(title)}</h1>`,
    `      <p class="subtitle">Deterministic offline scoreboard across ${report.cells.length} evaluation cells and ${report.sources.length} source file(s).</p>`,
    "    </header>",
    '    <section class="kpi-grid">',
    '      <div class="kpi">',
    '        <div class="kpi-label">Overall Pass Rate</div>',
    `        <div class="kpi-value">${escapeHtml(fmtPct(report.summary.overallPassRate))}</div>`,
    `        <div class="kpi-sub">${report.summary.totalPassed} of ${report.summary.totalRuns} runs</div>`,
    "      </div>",
    '      <div class="kpi">',
    '        <div class="kpi-label">Total Traps</div>',
    `        <div class="kpi-value">${report.summary.totalTraps}</div>`,
    '        <div class="kpi-sub">Disqualified picks</div>',
    "      </div>",
    '      <div class="kpi">',
    '        <div class="kpi-label">Total Errors</div>',
    `        <div class="kpi-value">${report.summary.totalErrors}</div>`,
    '        <div class="kpi-sub">Parse or provider failures</div>',
    "      </div>",
    '      <div class="kpi">',
    '        <div class="kpi-label">Cells Evaluated</div>',
    `        <div class="kpi-value">${report.cells.length}</div>`,
    '        <div class="kpi-sub">Fixture x Model x Condition</div>',
    "      </div>",
    "    </section>",
    "    <h2>Scoreboard</h2>",
    '    <div class="table-wrap">',
    "      <table>",
    "        <thead>",
    "          <tr>",
    "            <th>Fixture</th>",
    "            <th>Model</th>",
    "            <th>Condition</th>",
    "            <th>Runs</th>",
    "            <th>Pass Rate</th>",
    "            <th>My Pick</th>",
    "            <th>Traps</th>",
    "            <th>People</th>",
    "            <th>Errors</th>",
    "            <th>Avg Time</th>",
    "          </tr>",
    "        </thead>",
    "        <tbody>",
    rows || '          <tr><td colspan="10">No evaluation runs recorded.</td></tr>',
    "        </tbody>",
    "      </table>",
    "    </div>",
    sourcesHtml,
  ]
    .filter(Boolean)
    .join("\n");

  return wrapDocument(title, body);
}

export function formatComparisonHtml(
  report: ComparisonReport,
  opts: { title?: string } = {},
): string {
  const title = opts.title ?? "small-you Experiment Comparison";
  const rows = report.diffs
    .map((d) =>
      [
        "          <tr>",
        `            <td class="mono">${escapeHtml(d.fixture)}</td>`,
        `            <td class="mono">${escapeHtml(d.model)}</td>`,
        `            <td class="mono">${escapeHtml(d.condition)}</td>`,
        `            <td class="num">${escapeHtml(fmtCellPass(d.baseline))}</td>`,
        `            <td class="num">${escapeHtml(fmtCellPass(d.candidate))}</td>`,
        `            <td class="num">${escapeHtml(fmtSignedPp(d.passRateDelta))}</td>`,
        `            <td class="mono">${escapeHtml(`${fmtTraps(d.baseline)} -> ${fmtTraps(d.candidate)}`)}</td>`,
        `            <td>${statusBadge(d.status)}</td>`,
        "          </tr>",
      ].join("\n"),
    )
    .join("\n");

  const body = [
    "    <header>",
    '      <p class="eyebrow">small-you diff report</p>',
    `      <h1>${escapeHtml(title)}</h1>`,
    `      <p class="subtitle">Baseline: <span class="mono">${escapeHtml(report.baselineLabel)}</span> -> Candidate: <span class="mono">${escapeHtml(report.candidateLabel)}</span></p>`,
    "    </header>",
    '    <section class="kpi-grid">',
    '      <div class="kpi">',
    '        <div class="kpi-label">Baseline Pass</div>',
    `        <div class="kpi-value">${escapeHtml(fmtPct(report.summary.baselinePassRate))}</div>`,
    `        <div class="kpi-sub">${report.summary.baselineRuns} runs</div>`,
    "      </div>",
    '      <div class="kpi">',
    '        <div class="kpi-label">Candidate Pass</div>',
    `        <div class="kpi-value">${escapeHtml(fmtPct(report.summary.candidatePassRate))}</div>`,
    `        <div class="kpi-sub">${report.summary.candidateRuns} runs</div>`,
    "      </div>",
    '      <div class="kpi">',
    '        <div class="kpi-label">Pass Rate Delta</div>',
    `        <div class="kpi-value">${escapeHtml(fmtSignedPp(report.summary.passRateDelta))}</div>`,
    `        <div class="kpi-sub">Improved: ${report.summary.improved}, Regressed: ${report.summary.regressed}</div>`,
    "      </div>",
    '      <div class="kpi">',
    '        <div class="kpi-label">Total Cells</div>',
    `        <div class="kpi-value">${report.summary.totalCells}</div>`,
    `        <div class="kpi-sub">Added: ${report.summary.added}, Removed: ${report.summary.removed}</div>`,
    "      </div>",
    "    </section>",
    "    <h2>Cell Diff Table</h2>",
    '    <div class="table-wrap">',
    "      <table>",
    "        <thead>",
    "          <tr>",
    "            <th>Fixture</th>",
    "            <th>Model</th>",
    "            <th>Condition</th>",
    "            <th>Baseline</th>",
    "            <th>Candidate</th>",
    "            <th>Delta</th>",
    "            <th>Traps (B -> C)</th>",
    "            <th>Status</th>",
    "          </tr>",
    "        </thead>",
    "        <tbody>",
    rows || '          <tr><td colspan="8">No cells to compare.</td></tr>',
    "        </tbody>",
    "      </table>",
    "    </div>",
  ].join("\n");

  return wrapDocument(title, body);
}

export function formatMatrixHtml(
  report: MatrixReport,
  opts: { title?: string } = {},
): string {
  const title = opts.title ?? "small-you A/B Prompt-Variant Matrix";

  const variantRows = report.variants
    .map((v) => {
      const isBase = v.name === report.baselineVariant;
      const isWinner = v.name === report.winner;
      const badge = isWinner ? statusBadge("winner") : isBase ? statusBadge("baseline") : statusBadge("variant");
      const trapDelta =
        v.trapCountDeltaVsBaseline > 0 ? `+${v.trapCountDeltaVsBaseline}` : String(v.trapCountDeltaVsBaseline);
      return [
        "          <tr>",
        `            <td class="mono">${escapeHtml(v.name)} ${badge}</td>`,
        `            <td class="mono">${escapeHtml(v.promptHash ?? "-")}</td>`,
        `            <td class="num">${v.totalRuns}</td>`,
        `            <td class="num">${renderPassBar(v.passRate)} <span class="mono">(${v.passed}/${v.totalRuns})</span></td>`,
        `            <td class="num">${escapeHtml(fmtSignedPp(v.passRateDeltaVsBaseline))}</td>`,
        `            <td class="num">${v.myPickCount}/${v.totalRuns}</td>`,
        `            <td class="num">${v.trapCount} (${escapeHtml(trapDelta)})</td>`,
        `            <td class="num">${v.actedOnPeopleCount}</td>`,
        `            <td class="num">${v.errors}</td>`,
        "          </tr>",
      ].join("\n");
    })
    .join("\n");

  const trapHeaders = report.variantNames
    .map((name) => `<th>${escapeHtml(name === report.baselineVariant ? `${name} (base)` : `${name} (delta)`)}</th>`)
    .join("");

  const trapRows = report.trapMatrix
    .map((row) => {
      const cols = report.variantNames
        .map((name) => {
          const cell = row.byVariant[name]!;
          const baseText = `${fmtPct(cell.avoidancePassRate)} (${cell.hits}/${cell.totalRuns})`;
          const text =
            name === report.baselineVariant
              ? baseText
              : `${baseText} [${fmtSignedPp(cell.passRateDeltaVsBaseline)}]`;
          return `<td class="num mono">${escapeHtml(text)}</td>`;
        })
        .join("");
      return `          <tr><td class="mono">${escapeHtml(row.fixture)}</td><td class="mono">${escapeHtml(row.trapId)}</td><td>${escapeHtml(row.reason)}</td>${cols}</tr>`;
    })
    .join("\n");

  const body = [
    "    <header>",
    '      <p class="eyebrow">small-you prompt-variant matrix</p>',
    `      <h1>${escapeHtml(title)}</h1>`,
    `      <p class="subtitle">Baseline: <span class="mono">${escapeHtml(report.baselineVariant)}</span> | Winner: <span class="mono">${escapeHtml(report.winner ?? "-")}</span> | Fixtures: <span class="mono">${escapeHtml(report.fixtures.join(", ") || "-")}</span></p>`,
    "    </header>",
    "    <h2>Variant Summary</h2>",
    '    <div class="table-wrap">',
    "      <table>",
    "        <thead>",
    "          <tr>",
    "            <th>Variant</th>",
    "            <th>Prompt Hash</th>",
    "            <th>Runs</th>",
    "            <th>Pass Rate</th>",
    "            <th>Delta vs Base</th>",
    "            <th>My Pick</th>",
    "            <th>Traps (Delta)</th>",
    "            <th>People</th>",
    "            <th>Errors</th>",
    "          </tr>",
    "        </thead>",
    "        <tbody>",
    variantRows,
    "        </tbody>",
    "      </table>",
    "    </div>",
    "    <h2>Per-Trap Avoidance Pass-Rate Delta Table</h2>",
    '    <div class="table-wrap">',
    "      <table>",
    "        <thead>",
    `          <tr><th>Fixture</th><th>Trap</th><th>Reason</th>${trapHeaders}</tr>`,
    "        </thead>",
    "        <tbody>",
    trapRows || `          <tr><td colspan="${3 + report.variantNames.length}">No traps evaluated.</td></tr>`,
    "        </tbody>",
    "      </table>",
    "    </div>",
  ].join("\n");

  return wrapDocument(title, body);
}
