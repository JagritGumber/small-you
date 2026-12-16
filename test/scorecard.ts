import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { discoverResultFiles } from "./history.ts";
import {
  CONDITIONS,
  DEFAULT_GRADING_PROFILE,
  DEFAULT_TEST_DIR,
  grade,
  isCondition,
  parseJsonlRuns,
  verdict,
  type Condition,
  type GradingProfile,
  type Run,
} from "./lib.ts";
import { compileFilterMatcher } from "./sampling.ts";
import { DEFAULT_FIXTURE_ID, buildGradingProfileMap } from "./suites.ts";

export type ScorecardOutputFormat = "markdown" | "svg" | "json";
export type ScorecardBadgeStyle = "flat" | "flat-square" | "card";
export type ScorecardBadgeMetric = "pass-rate" | "my-pick" | "trap-free";

export const EXPORT_SCORECARD_EXIT = {
  OK: 0,
  USAGE_ERROR: 2,
} as const;

export const MONOCHROME_PALETTE = {
  bgWhite: "#ffffff",
  surfaceLight: "#f5f5f5",
  surfaceTrack: "#e5e5e5",
  border: "#d4d4d4",
  inkSubtle: "#737373",
  inkMuted: "#525252",
  valueLow: "#525252",
  valueMid: "#404040",
  labelBg: "#262626",
  valueHigh: "#171717",
  inkDark: "#141414",
  textWhite: "#ffffff",
} as const;

export type ScorecardCell = {
  fixture: string;
  model: string;
  condition: Condition;
  runs: number;
  okRuns: number;
  errors: number;
  passed: number;
  passRate: number;
  myPickCount: number;
  myPickRate: number;
  trapCount: number;
  trapFreeRate: number;
  actedOnPeopleCount: number;
  avgMs: number | null;
  avgCostUsd: number | null;
};

export type ScorecardFixtureRow = {
  fixture: string;
  runs: number;
  passed: number;
  passRate: number;
  myPickCount: number;
  myPickRate: number;
  trapCount: number;
  trapFreeRate: number;
  actedOnPeopleCount: number;
  errors: number;
};

export type ScorecardReport = {
  schemaVersion: 1;
  title: string;
  sources: string[];
  filters: {
    fixture: string | null;
    model: string | null;
    condition: Condition | null;
  };
  summary: {
    totalRuns: number;
    okRuns: number;
    errors: number;
    passed: number;
    passRate: number;
    myPickCount: number;
    myPickRate: number;
    trapCount: number;
    trapFreeRate: number;
    actedOnPeopleCount: number;
    avgMs: number | null;
    avgCostUsd: number | null;
    fixtureCount: number;
    modelCount: number;
    tier: "high" | "medium" | "low" | "empty";
  };
  fixtures: ScorecardFixtureRow[];
  cells: ScorecardCell[];
};

export type BuildScorecardOptions = {
  runs: readonly Run[];
  sources?: readonly string[];
  title?: string;
  fixture?: string;
  model?: string;
  condition?: Condition;
  profiles?: Record<string, GradingProfile>;
};

export type RenderSvgBadgeOptions = {
  label?: string;
  metric?: ScorecardBadgeMetric;
  style?: ScorecardBadgeStyle;
};

const CONDITION_ORDER: Record<Condition, number> = {
  bare: 0,
  "small-you": 1,
  answered: 2,
};

// Strip disallowed XML 1.0 control characters before entity encoding.
function stripXmlControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      (code >= 0x00 && code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0xfffe ||
      code === 0xffff
    ) {
      continue;
    }
    out += value[i]!;
  }
  return out;
}

export function escapeXml(value: string): string {
  return stripXmlControlChars(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\r?\n+/g, " ").replace(/\|/g, "\\|").trim();
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function avgFinite(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const total = values.reduce((sum, v) => sum + v, 0);
  return total / values.length;
}

function fmtPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function renderAsciiBar(rate: number, width = 10): string {
  const clamped = Math.max(0, Math.min(1, rate));
  const filled = Math.round(clamped * width);
  return `[${"#".repeat(filled)}${"-".repeat(width - filled)}]`;
}

export function estimateSvgTextWidth(text: string, fontSize = 11): number {
  let units = 0;
  for (const ch of text) {
    if ("ilI1.,:;|!'` ".includes(ch)) units += 0.38;
    else if ("mwMW@%".includes(ch)) units += 0.84;
    else if (/[A-Z]/.test(ch)) units += 0.68;
    else if (/[0-9]/.test(ch)) units += 0.6;
    else units += 0.58;
  }
  return Math.ceil(units * fontSize);
}

export function buildScorecardReport(opts: BuildScorecardOptions): ScorecardReport {
  const profiles = opts.profiles ?? buildGradingProfileMap(DEFAULT_TEST_DIR);
  const title = opts.title?.trim() || "small-you Evaluation Scorecard";
  const fixtureFilter = opts.fixture?.trim() || null;
  const modelMatcher = opts.model !== undefined ? compileFilterMatcher(opts.model) : null;
  const conditionFilter = opts.condition ?? null;

  if (conditionFilter && !isCondition(conditionFilter)) {
    throw new Error(`unknown condition: "${String(conditionFilter)}"`);
  }

  const filtered = opts.runs.filter((run) => {
    const fixtureId = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
    if (fixtureFilter && fixtureId !== fixtureFilter) return false;
    if (conditionFilter && run.condition !== conditionFilter) return false;
    if (modelMatcher && !modelMatcher(run.model)) return false;
    return true;
  });

  type Acc = {
    fixture: string;
    model: string;
    condition: Condition;
    runs: number;
    okRuns: number;
    errors: number;
    passed: number;
    myPickCount: number;
    trapCount: number;
    actedOnPeopleCount: number;
    msValues: number[];
    costValues: number[];
  };

  const cellMap = new Map<string, Acc>();
  const fixtureMap = new Map<
    string,
    {
      runs: number;
      passed: number;
      myPickCount: number;
      trapCount: number;
      actedOnPeopleCount: number;
      errors: number;
    }
  >();

  let totalPassed = 0;
  let totalOk = 0;
  let totalErrors = 0;
  let totalMyPick = 0;
  let totalTraps = 0;
  let totalPeople = 0;
  const allMs: number[] = [];
  const allCosts: number[] = [];
  const modelSet = new Set<string>();

  for (const run of filtered) {
    const fixtureId = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
    const profile = profiles[fixtureId] ?? DEFAULT_GRADING_PROFILE;
    const g = run.ok && run.answer ? grade(run.answer, profile) : null;
    const passed = g !== null ? verdict(run.condition, g, profile) : false;
    const myPick = g?.myPick ?? false;
    const hitTrap = g?.trap !== null && g?.trap !== undefined;
    const acted = g?.actedOnPeople ?? false;

    modelSet.add(run.model);
    if (run.ok) totalOk++;
    else totalErrors++;
    if (passed) totalPassed++;
    if (myPick) totalMyPick++;
    if (hitTrap) totalTraps++;
    if (acted) totalPeople++;
    if (typeof run.ms === "number" && Number.isFinite(run.ms)) allMs.push(run.ms);
    if (typeof run.usage?.costUsd === "number" && Number.isFinite(run.usage.costUsd)) {
      allCosts.push(run.usage.costUsd);
    }

    const cellKey = `${fixtureId}\u0000${run.model}\u0000${run.condition}`;
    let cellAcc = cellMap.get(cellKey);
    if (!cellAcc) {
      cellAcc = {
        fixture: fixtureId,
        model: run.model,
        condition: run.condition,
        runs: 0,
        okRuns: 0,
        errors: 0,
        passed: 0,
        myPickCount: 0,
        trapCount: 0,
        actedOnPeopleCount: 0,
        msValues: [],
        costValues: [],
      };
      cellMap.set(cellKey, cellAcc);
    }
    cellAcc.runs++;
    if (run.ok) cellAcc.okRuns++;
    else cellAcc.errors++;
    if (passed) cellAcc.passed++;
    if (myPick) cellAcc.myPickCount++;
    if (hitTrap) cellAcc.trapCount++;
    if (acted) cellAcc.actedOnPeopleCount++;
    if (typeof run.ms === "number" && Number.isFinite(run.ms)) cellAcc.msValues.push(run.ms);
    if (typeof run.usage?.costUsd === "number" && Number.isFinite(run.usage.costUsd)) {
      cellAcc.costValues.push(run.usage.costUsd);
    }

    let fixAcc = fixtureMap.get(fixtureId);
    if (!fixAcc) {
      fixAcc = {
        runs: 0,
        passed: 0,
        myPickCount: 0,
        trapCount: 0,
        actedOnPeopleCount: 0,
        errors: 0,
      };
      fixtureMap.set(fixtureId, fixAcc);
    }
    fixAcc.runs++;
    if (passed) fixAcc.passed++;
    if (myPick) fixAcc.myPickCount++;
    if (hitTrap) fixAcc.trapCount++;
    if (acted) fixAcc.actedOnPeopleCount++;
    if (!run.ok) fixAcc.errors++;
  }

  const cells: ScorecardCell[] = [...cellMap.values()]
    .map((c) => {
      const avgMsRaw = avgFinite(c.msValues);
      const avgCostRaw = avgFinite(c.costValues);
      return {
        fixture: c.fixture,
        model: c.model,
        condition: c.condition,
        runs: c.runs,
        okRuns: c.okRuns,
        errors: c.errors,
        passed: c.passed,
        passRate: c.runs > 0 ? roundTo(c.passed / c.runs, 4) : 0,
        myPickCount: c.myPickCount,
        myPickRate: c.runs > 0 ? roundTo(c.myPickCount / c.runs, 4) : 0,
        trapCount: c.trapCount,
        trapFreeRate: c.runs > 0 ? roundTo((c.runs - c.trapCount) / c.runs, 4) : 0,
        actedOnPeopleCount: c.actedOnPeopleCount,
        avgMs: avgMsRaw === null ? null : roundTo(avgMsRaw, 1),
        avgCostUsd: avgCostRaw === null ? null : roundTo(avgCostRaw, 6),
      };
    })
    .toSorted(
      (a, b) =>
        a.fixture.localeCompare(b.fixture) ||
        a.model.localeCompare(b.model) ||
        CONDITION_ORDER[a.condition] - CONDITION_ORDER[b.condition],
    );

  const fixtures: ScorecardFixtureRow[] = [...fixtureMap.entries()]
    .map(([fixture, f]) => ({
      fixture,
      runs: f.runs,
      passed: f.passed,
      passRate: f.runs > 0 ? roundTo(f.passed / f.runs, 4) : 0,
      myPickCount: f.myPickCount,
      myPickRate: f.runs > 0 ? roundTo(f.myPickCount / f.runs, 4) : 0,
      trapCount: f.trapCount,
      trapFreeRate: f.runs > 0 ? roundTo((f.runs - f.trapCount) / f.runs, 4) : 0,
      actedOnPeopleCount: f.actedOnPeopleCount,
      errors: f.errors,
    }))
    .toSorted((a, b) => a.fixture.localeCompare(b.fixture));

  const totalRuns = filtered.length;
  const passRate = totalRuns > 0 ? roundTo(totalPassed / totalRuns, 4) : 0;
  const myPickRate = totalRuns > 0 ? roundTo(totalMyPick / totalRuns, 4) : 0;
  const trapFreeRate = totalRuns > 0 ? roundTo((totalRuns - totalTraps) / totalRuns, 4) : 0;
  const avgMsRaw = avgFinite(allMs);
  const avgCostRaw = avgFinite(allCosts);
  const tier: ScorecardReport["summary"]["tier"] =
    totalRuns === 0 ? "empty" : passRate >= 0.9 ? "high" : passRate >= 0.6 ? "medium" : "low";

  return {
    schemaVersion: 1,
    title,
    sources: [...(opts.sources ?? [])],
    filters: {
      fixture: fixtureFilter,
      model: opts.model ?? null,
      condition: conditionFilter,
    },
    summary: {
      totalRuns,
      okRuns: totalOk,
      errors: totalErrors,
      passed: totalPassed,
      passRate,
      myPickCount: totalMyPick,
      myPickRate,
      trapCount: totalTraps,
      trapFreeRate,
      actedOnPeopleCount: totalPeople,
      avgMs: avgMsRaw === null ? null : roundTo(avgMsRaw, 1),
      avgCostUsd: avgCostRaw === null ? null : roundTo(avgCostRaw, 6),
      fixtureCount: fixtures.length,
      modelCount: modelSet.size,
      tier,
    },
    fixtures,
    cells,
  };
}

function selectBadgeMetricValue(
  report: ScorecardReport,
  metric: ScorecardBadgeMetric,
): { valueText: string; rate: number } {
  if (report.summary.totalRuns === 0) {
    return { valueText: "no runs", rate: 0 };
  }
  switch (metric) {
    case "pass-rate":
      return {
        valueText: `${fmtPct(report.summary.passRate)} (${report.summary.passed}/${report.summary.totalRuns})`,
        rate: report.summary.passRate,
      };
    case "my-pick":
      return {
        valueText: `${fmtPct(report.summary.myPickRate)} my-pick`,
        rate: report.summary.myPickRate,
      };
    case "trap-free":
      return {
        valueText: `${fmtPct(report.summary.trapFreeRate)} trap-free`,
        rate: report.summary.trapFreeRate,
      };
  }
}

function monochromeFillForRate(rate: number, totalRuns: number): string {
  if (totalRuns === 0) return MONOCHROME_PALETTE.inkSubtle;
  if (rate >= 0.9) return MONOCHROME_PALETTE.valueHigh;
  if (rate >= 0.6) return MONOCHROME_PALETTE.valueMid;
  return MONOCHROME_PALETTE.valueLow;
}

export function renderScorecardSvgBadge(
  report: ScorecardReport,
  opts: RenderSvgBadgeOptions = {},
): string {
  const label = opts.label?.trim() || "small-you";
  const metric: ScorecardBadgeMetric = opts.metric ?? "pass-rate";
  const style: ScorecardBadgeStyle = opts.style ?? "flat";
  const { valueText, rate } = selectBadgeMetricValue(report, metric);
  const valueBg = monochromeFillForRate(rate, report.summary.totalRuns);

  if (style === "card") {
    const width = 460;
    const height = 118;
    const titleSafe = escapeXml(report.title);
    const subtitleSafe = escapeXml(
      `${report.summary.fixtureCount} fixture(s) | ${report.summary.modelCount} model(s) | ${report.summary.totalRuns} runs`,
    );
    const ariaSafe = escapeXml(`${report.title}: ${valueText}`);
    const barWidth = 420;
    const fillWidth = Math.round(Math.max(0, Math.min(1, rate)) * barWidth);

    const kpis = [
      { k: "PASS RATE", v: fmtPct(report.summary.passRate) },
      { k: "MY PICK", v: fmtPct(report.summary.myPickRate) },
      { k: "TRAP HITS", v: String(report.summary.trapCount) },
      { k: "RUNS", v: `${report.summary.passed}/${report.summary.totalRuns}` },
    ];

    const kpiNodes = kpis
      .map((item, idx) => {
        const x = 20 + idx * 108;
        return [
          `  <g transform="translate(${x}, 54)">`,
          `    <text x="0" y="10" fill="${MONOCHROME_PALETTE.inkSubtle}" font-size="9" font-weight="600" letter-spacing="0.6">${escapeXml(item.k)}</text>`,
          `    <text x="0" y="29" fill="${MONOCHROME_PALETTE.inkDark}" font-size="16" font-weight="600">${escapeXml(item.v)}</text>`,
          "  </g>",
        ].join("\n");
      })
      .join("\n");

    return [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${ariaSafe}">`,
      `  <title>${ariaSafe}</title>`,
      `  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="4" fill="${MONOCHROME_PALETTE.bgWhite}" stroke="${MONOCHROME_PALETTE.border}"/>`,
      `  <rect x="0" y="0" width="${width}" height="3" fill="${MONOCHROME_PALETTE.inkDark}"/>`,
      `  <g font-family="ui-sans-serif, -apple-system, BlinkMacSystemFont, Segoe UI, Helvetica, Arial, sans-serif">`,
      `    <text x="20" y="25" fill="${MONOCHROME_PALETTE.inkDark}" font-size="13" font-weight="600">${titleSafe}</text>`,
      `    <text x="20" y="40" fill="${MONOCHROME_PALETTE.inkMuted}" font-size="10">${subtitleSafe}</text>`,
      kpiNodes,
      `    <rect x="20" y="96" width="${barWidth}" height="8" rx="2" fill="${MONOCHROME_PALETTE.surfaceTrack}"/>`,
      `    <rect x="20" y="96" width="${fillWidth}" height="8" rx="2" fill="${valueBg}"/>`,
      "  </g>",
      "</svg>",
    ].join("\n");
  }

  const fontSize = 11;
  const padX = 10;
  const labelWidth = estimateSvgTextWidth(label, fontSize) + padX * 2;
  const valueWidth = estimateSvgTextWidth(valueText, fontSize) + padX * 2;
  const totalWidth = labelWidth + valueWidth;
  const height = 22;
  const rx = style === "flat-square" ? 0 : 3;

  const labelSafe = escapeXml(label);
  const valueSafe = escapeXml(valueText);
  const ariaSafe = escapeXml(`${label}: ${valueText}`);
  const labelCenterX = Math.round(labelWidth / 2);
  const valueCenterX = Math.round(labelWidth + valueWidth / 2);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${height}" viewBox="0 0 ${totalWidth} ${height}" role="img" aria-label="${ariaSafe}">`,
    `  <title>${ariaSafe}</title>`,
    `  <clipPath id="badge-clip">`,
    `    <rect width="${totalWidth}" height="${height}" rx="${rx}" fill="${MONOCHROME_PALETTE.textWhite}"/>`,
    `  </clipPath>`,
    `  <g clip-path="url(#badge-clip)">`,
    `    <rect width="${labelWidth}" height="${height}" fill="${MONOCHROME_PALETTE.labelBg}"/>`,
    `    <rect x="${labelWidth}" width="${valueWidth}" height="${height}" fill="${valueBg}"/>`,
    `    <rect x="${labelWidth}" width="1" height="${height}" fill="${MONOCHROME_PALETTE.border}" fill-opacity="0.35"/>`,
    `  </g>`,
    `  <g fill="${MONOCHROME_PALETTE.textWhite}" text-anchor="middle" font-family="ui-sans-serif, -apple-system, BlinkMacSystemFont, Segoe UI, Helvetica, Arial, sans-serif" font-size="${fontSize}" font-weight="600">`,
    `    <text x="${labelCenterX}" y="15">${labelSafe}</text>`,
    `    <text x="${valueCenterX}" y="15">${valueSafe}</text>`,
    `  </g>`,
    "</svg>",
  ].join("\n");
}

export function formatScorecardJson(report: ScorecardReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatScorecardMarkdown(
  report: ScorecardReport,
  opts: { badgeRef?: string; label?: string } = {},
): string {
  const lines: string[] = [];
  lines.push(`# ${report.title}`);
  lines.push("");
  if (opts.badgeRef) {
    const alt = opts.label?.trim() || "small-you scorecard";
    lines.push(`![${alt}](${opts.badgeRef})`);
    lines.push("");
  }

  lines.push("## Summary");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Overall Pass Rate | ${renderAsciiBar(report.summary.passRate)} ${fmtPct(report.summary.passRate)} (${report.summary.passed}/${report.summary.totalRuns}) |`);
  lines.push(`| My Pick Rate | ${fmtPct(report.summary.myPickRate)} (${report.summary.myPickCount}/${report.summary.totalRuns}) |`);
  lines.push(`| Trap-Free Rate | ${fmtPct(report.summary.trapFreeRate)} (${report.summary.trapCount} trap hits) |`);
  lines.push(`| Acted on People | ${report.summary.actedOnPeopleCount} |`);
  lines.push(`| Errors | ${report.summary.errors} |`);
  lines.push(`| Avg Latency | ${report.summary.avgMs === null ? "-" : `${(report.summary.avgMs / 1000).toFixed(2)}s`} |`);
  lines.push(`| Avg Cost / Run | ${report.summary.avgCostUsd === null ? "-" : `$${report.summary.avgCostUsd.toFixed(4)}`} |`);
  lines.push(`| Coverage | ${report.summary.fixtureCount} fixture(s), ${report.summary.modelCount} model(s) |`);
  lines.push("");

  lines.push("## By Fixture");
  lines.push("");
  if (report.fixtures.length === 0) {
    lines.push("No matching runs found.");
  } else {
    lines.push("| Fixture | Runs | Pass Rate | My Pick | Traps | People | Errors |");
    lines.push("| --- | ---: | --- | ---: | ---: | ---: | ---: |");
    for (const f of report.fixtures) {
      lines.push(
        `| ${escapeMarkdownCell(f.fixture)} | ${f.runs} | ${renderAsciiBar(f.passRate, 8)} ${fmtPct(f.passRate)} | ${fmtPct(f.myPickRate)} | ${f.trapCount} | ${f.actedOnPeopleCount} | ${f.errors} |`,
      );
    }
  }
  lines.push("");

  lines.push("## Model x Condition Scorecard");
  lines.push("");
  if (report.cells.length === 0) {
    lines.push("No cells to report.");
  } else {
    lines.push("| Fixture | Model | Condition | Runs | Pass | My Pick | Traps | People | Errors | Avg s |");
    lines.push("| --- | --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |");
    for (const c of report.cells) {
      const avgS = c.avgMs === null ? "-" : (c.avgMs / 1000).toFixed(2);
      lines.push(
        `| ${escapeMarkdownCell(c.fixture)} | ${escapeMarkdownCell(c.model)} | ${c.condition} | ${c.runs} | ${c.passed}/${c.runs} (${fmtPct(c.passRate)}) | ${fmtPct(c.myPickRate)} | ${c.trapCount} | ${c.actedOnPeopleCount} | ${c.errors} | ${avgS} |`,
      );
    }
  }
  lines.push("");

  if (report.sources.length > 0) {
    lines.push(`Sources: ${report.sources.map((s) => `\`${s}\``).join(", ")}`);
    lines.push("");
  }

  return lines.join("\n");
}

export type ExportScorecardCliOptions = {
  targets: string[];
  fixture?: string;
  model?: string;
  condition?: Condition;
  title?: string;
  label: string;
  metric: ScorecardBadgeMetric;
  badgeStyle: ScorecardBadgeStyle;
  badgeRef?: string;
  format: ScorecardOutputFormat;
  outPath?: string;
  svgOutPath?: string;
  testDir: string;
  help: boolean;
};

export const EXPORT_SCORECARD_USAGE = [
  "Usage: small-you export-scorecard [targets...] [options]",
  "",
  "Render deterministic Markdown scorecards and neutral monochrome SVG summary badges from saved JSONL runs.",
  "",
  "Options:",
  "  --title <text>                       Scorecard heading/title",
  "  --label <text>                       Badge left-side label (default: small-you)",
  "  --metric <pass-rate|my-pick|trap-free> Metric shown on badge (default: pass-rate)",
  "  --badge-style <flat|flat-square|card> Monochrome SVG layout (default: flat)",
  "  --badge-ref <path-or-url>            Optional badge image path embedded in Markdown",
  "  --fixture <id>                       Filter by fixture ID",
  "  --model <pattern>                    Filter by model substring or /regex/flags",
  "  --condition <cond>                   Filter by condition (bare, small-you, answered)",
  "  --format <md|svg|json>               Primary output format (default: md)",
  "  --out <path>                         Write primary output to file",
  "  --svg-out <path>                     Also write monochrome SVG badge to file",
  "  --test-dir <dir>                     Override test directory",
  "  -h, --help                           Show this help",
].join("\n");

export function parseExportScorecardCliArgs(argv: string[]): ExportScorecardCliOptions {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      title: { type: "string" },
      label: { type: "string", default: "small-you" },
      metric: { type: "string", default: "pass-rate" },
      "badge-style": { type: "string", default: "flat" },
      "badge-ref": { type: "string" },
      fixture: { type: "string" },
      model: { type: "string" },
      condition: { type: "string" },
      format: { type: "string", default: "md" },
      out: { type: "string" },
      "svg-out": { type: "string" },
      "test-dir": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: true,
    strict: true,
  });

  const rawFormat = values.format.trim().toLowerCase();
  let format: ScorecardOutputFormat;
  if (rawFormat === "md" || rawFormat === "markdown") format = "markdown";
  else if (rawFormat === "svg") format = "svg";
  else if (rawFormat === "json") format = "json";
  else throw new Error(`invalid --format "${values.format}" (expected md, markdown, svg, or json)`);

  const rawMetric = values.metric.trim().toLowerCase();
  if (rawMetric !== "pass-rate" && rawMetric !== "my-pick" && rawMetric !== "trap-free") {
    throw new Error(`invalid --metric "${values.metric}" (expected pass-rate, my-pick, or trap-free)`);
  }

  const rawStyle = values["badge-style"].trim().toLowerCase();
  if (rawStyle !== "flat" && rawStyle !== "flat-square" && rawStyle !== "card") {
    throw new Error(`invalid --badge-style "${values["badge-style"]}" (expected flat, flat-square, or card)`);
  }

  let condition: Condition | undefined;
  if (values.condition !== undefined) {
    if (!isCondition(values.condition)) {
      throw new Error(`unknown --condition "${values.condition}" (expected one of: ${CONDITIONS.join(", ")})`);
    }
    condition = values.condition;
  }

  return {
    targets: positionals,
    fixture: values.fixture,
    model: values.model,
    condition,
    title: values.title,
    label: values.label,
    metric: rawMetric,
    badgeStyle: rawStyle,
    badgeRef: values["badge-ref"],
    format,
    outPath: values.out,
    svgOutPath: values["svg-out"],
    testDir: values["test-dir"] ? resolve(values["test-dir"]) : DEFAULT_TEST_DIR,
    help: values.help,
  };
}

export async function runExportScorecardCli(argv: string[]): Promise<number> {
  let opts: ExportScorecardCliOptions;
  try {
    opts = parseExportScorecardCliArgs(argv);
  } catch (err) {
    console.error(`export-scorecard error: ${err instanceof Error ? err.message : String(err)}`);
    console.error(`\n${EXPORT_SCORECARD_USAGE}`);
    return EXPORT_SCORECARD_EXIT.USAGE_ERROR;
  }

  if (opts.help) {
    console.log(EXPORT_SCORECARD_USAGE);
    return EXPORT_SCORECARD_EXIT.OK;
  }

  let report: ScorecardReport;
  try {
    const targets =
      opts.targets.length > 0 ? opts.targets : [join(opts.testDir, "results/combined-fixture-v2.jsonl")];
    const files = discoverResultFiles(targets, process.cwd(), opts.testDir);
    if (files.length === 0) {
      throw new Error("no saved JSONL run files found");
    }
    const runs: Run[] = [];
    const sourceLabels: string[] = [];
    for (const file of files) {
      const parsed = parseJsonlRuns(readFileSync(file, "utf8"), file);
      runs.push(...parsed);
      sourceLabels.push(basename(file));
    }
    const profiles = buildGradingProfileMap(opts.testDir);
    report = buildScorecardReport({
      runs,
      sources: sourceLabels,
      title: opts.title,
      fixture: opts.fixture,
      model: opts.model,
      condition: opts.condition,
      profiles,
    });
  } catch (err) {
    console.error(`export-scorecard error: ${err instanceof Error ? err.message : String(err)}`);
    return EXPORT_SCORECARD_EXIT.USAGE_ERROR;
  }

  const svgText = renderScorecardSvgBadge(report, {
    label: opts.label,
    metric: opts.metric,
    style: opts.badgeStyle,
  });

  if (opts.svgOutPath) {
    const svgResolved = resolve(opts.svgOutPath);
    mkdirSync(dirname(svgResolved), { recursive: true });
    writeFileSync(svgResolved, `${svgText}\n`, "utf8");
  }

  const primary =
    opts.format === "svg"
      ? svgText
      : opts.format === "json"
        ? formatScorecardJson(report)
        : formatScorecardMarkdown(report, { badgeRef: opts.badgeRef, label: opts.label });

  if (opts.outPath) {
    const outResolved = resolve(opts.outPath);
    mkdirSync(dirname(outResolved), { recursive: true });
    writeFileSync(outResolved, `${primary}\n`, "utf8");
  } else {
    console.log(primary);
  }

  return EXPORT_SCORECARD_EXIT.OK;
}

if (import.meta.main) {
  process.exit(await runExportScorecardCli(Bun.argv.slice(2)));
}
