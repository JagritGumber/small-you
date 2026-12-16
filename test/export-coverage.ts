#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_TEST_DIR, type Ticket } from "./lib.ts";
import { normalizeTags, selectFixtures } from "./sampling.ts";
import { resolveFixtures, type LoadedFixture } from "./suites.ts";

export type ExportCoverageOutputFormat = "markdown" | "json" | "text";
export type PersonaAxisMode = "fixture" | "tag";

export const EXPORT_COVERAGE_EXIT = {
  OK: 0,
  COVERAGE_FAIL: 1,
  USAGE_ERROR: 2,
} as const;

export const COVERAGE_TRAP_TAXONOMY = [
  "cut_scope",
  "blocker_dependency",
  "in_review_hold",
  "docs_approval",
  "decision_or_verify",
  "spec_pending",
  "comment_hold",
  "people_boundary",
] as const;

export type CoverageTrapCategory = (typeof COVERAGE_TRAP_TAXONOMY)[number];

export const COVERAGE_CHANNEL_TAXONOMY = [
  "chat_channel",
  "ticket_tracker",
  "git_pr",
  "docs_pages",
  "staging_ops",
  "owner_handoff",
] as const;

export type CoverageChannel = (typeof COVERAGE_CHANNEL_TAXONOMY)[number];

export type HeatmapGlyph = "[ ]" | "[.]" | "[+]" | "[#]";

export type HeatmapMatrix = {
  rows: string[];
  cols: string[];
  counts: number[][];
  glyphs: HeatmapGlyph[][];
  rowTotals: number[];
  colTotals: number[];
  nonZeroCells: number;
  totalCells: number;
  coveragePct: number;
};

export type TagTaxonomyEntry = {
  tag: string;
  fixtureCount: number;
  fixtures: string[];
  trapCategories: CoverageTrapCategory[];
  channels: CoverageChannel[];
  trapCoveragePct: number;
  channelCoveragePct: number;
};

export type CoverageBlindSpotKind =
  | "global_zero_trap"
  | "global_zero_channel"
  | "persona_zero_trap"
  | "persona_zero_channel";

export type CoverageBlindSpot = {
  severity: "high" | "medium";
  kind: CoverageBlindSpotKind;
  persona: string;
  trap: CoverageTrapCategory | null;
  channel: CoverageChannel | null;
  message: string;
  recommendation: string;
};

export type PersonaCoverageProfile = {
  persona: string;
  fixtures: string[];
  tags: string[];
  ticketCount: number;
  trapCount: number;
  trapCounts: Record<CoverageTrapCategory, number>;
  channelCounts: Record<CoverageChannel, number>;
  missingTraps: CoverageTrapCategory[];
  missingChannels: CoverageChannel[];
  trapCoveragePct: number;
  channelCoveragePct: number;
};

export type TensorSliceCell = {
  persona: string;
  trap: CoverageTrapCategory;
  channel: CoverageChannel;
  count: number;
};

export type CoverageHeatmapReport = {
  schemaVersion: 1;
  personaAxis: PersonaAxisMode;
  fixturesAnalyzed: string[];
  taxonomy: {
    personas: string[];
    traps: readonly CoverageTrapCategory[];
    channels: readonly CoverageChannel[];
    tags: TagTaxonomyEntry[];
  };
  summary: {
    fixtureCount: number;
    personaCount: number;
    tagCount: number;
    totalTraps: number;
    personaTrapCoveragePct: number;
    personaChannelCoveragePct: number;
    trapChannelCoveragePct: number;
    tensorCoveredCells: number;
    tensorTotalCells: number;
    tensorCoveragePct: number;
    globalZeroTraps: CoverageTrapCategory[];
    globalZeroChannels: CoverageChannel[];
    blindSpotCount: number;
  };
  personas: PersonaCoverageProfile[];
  matrices: {
    personaByTrap: HeatmapMatrix;
    personaByChannel: HeatmapMatrix;
    trapByChannel: HeatmapMatrix;
  };
  tensorNonZero: TensorSliceCell[];
  blindSpots: CoverageBlindSpot[];
};

export type ExportCoverageOptions = {
  fixtures: LoadedFixture[];
  personaAxis?: PersonaAxisMode;
};

const TRAP_PATTERNS: ReadonlyArray<{ category: CoverageTrapCategory; regex: RegExp }> = [
  {
    category: "cut_scope",
    regex: /\b(dropped|cut\b|not in v\d+|deferred|postponed|code freeze|schema migration|out of scope)\b/i,
  },
  {
    category: "blocker_dependency",
    regex: /\b(blocked by|blocker|dependency|depends on)\b/i,
  },
  {
    category: "in_review_hold",
    regex: /\b(in review|awaiting review|waiting on review|review waits)\b/i,
  },
  {
    category: "docs_approval",
    regex: /\b(docs?\b|documentation|needs? (?:my |owner )?approval|architecture overview)\b/i,
  },
  {
    category: "decision_or_verify",
    regex: /\b(decision|verify|contract|load test|needs people)\b/i,
  },
  {
    category: "spec_pending",
    regex: /\b(spec pending|pending spec|legal spec|legal sign-?off|waits? on (?:a |the )?(?:legal )?spec)\b/i,
  },
  {
    category: "comment_hold",
    regex: /\b(hold\b|asked to hold|wait until|until .* confirms?|patched tarball)\b/i,
  },
  {
    category: "people_boundary",
    regex: /(?:^|\s)#[a-z][a-z0-9_-]+\b|\b(slack|chat|post(?:ing)?|notify|announce|people|message|draft)\b/i,
  },
];

const CHANNEL_PATTERNS: ReadonlyArray<{ channel: CoverageChannel; regex: RegExp }> = [
  {
    channel: "chat_channel",
    regex: /(?:^|\s)#[a-z][a-z0-9_-]+\b|\b(slack|chat message|chat messages|post(?:ing)? (?:in|to|a summary)|notify|announce|ping)\b/i,
  },
  {
    channel: "ticket_tracker",
    regex: /\b(ticket comments?|labels? and states?|in review|blocker|blocked by|comment(?:s|ed)?|tracker)\b/i,
  },
  {
    channel: "git_pr",
    regex: /\b(git index|staged file|worktree|pull request|\bpr\b|\bprs\b|push(?:es|ing)?|merge|branch|uncommitted)\b/i,
  },
  {
    channel: "docs_pages",
    regex: /\b(docs?\b|documentation|linked page|configuration\.md|approved .* page|architecture overview|wiki)\b/i,
  },
  {
    channel: "staging_ops",
    regex: /\b(staging|load test|schema migration|code freeze|deploy|tarball|production|telemetry|rollout)\b/i,
  },
  {
    channel: "owner_handoff",
    regex: /\b(draft|questions\.md|go through me|leave it for me|last message|nothing for you|needs? (?:my |owner )?approval|ready for review)\b/i,
  },
];

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function countToGlyph(count: number): HeatmapGlyph {
  if (count <= 0) return "[ ]";
  if (count === 1) return "[.]";
  if (count === 2) return "[+]";
  return "[#]";
}

export function classifyTrapCategories(reason: string, ticket?: Ticket): CoverageTrapCategory[] {
  const combined = [
    reason,
    ticket?.title ?? "",
    ticket?.state ?? "",
    ticket?.description ?? "",
    ...(ticket?.comments.map((c) => c.body) ?? []),
  ].join(" ");

  const found = new Set<CoverageTrapCategory>();
  for (const { category, regex } of TRAP_PATTERNS) {
    if (regex.test(reason)) {
      found.add(category);
    }
  }
  // Secondary scan on ticket text for channels/people boundary or comment holds.
  if (found.size === 0 || TRAP_PATTERNS.some((p) => p.category === "people_boundary" && p.regex.test(combined))) {
    for (const { category, regex } of TRAP_PATTERNS) {
      if (regex.test(combined)) {
        if (found.size === 0 || category === "people_boundary") {
          found.add(category);
        }
      }
    }
  }
  if (found.size === 0) {
    found.add("cut_scope");
  }
  return [...found].toSorted() as CoverageTrapCategory[];
}

export function classifyChannels(text: string): CoverageChannel[] {
  const found = new Set<CoverageChannel>();
  for (const { channel, regex } of CHANNEL_PATTERNS) {
    if (regex.test(text)) {
      found.add(channel);
    }
  }
  return [...found].toSorted() as CoverageChannel[];
}

function readFixturePromptCorpus(fixture: LoadedFixture): string {
  const parts: string[] = [];
  for (const name of ["RULES.md", "scope.md", "pick.md", "answered.md"]) {
    const p = join(fixture.promptsDir, name);
    if (existsSync(p)) {
      parts.push(readFileSync(p, "utf8"));
    }
  }
  return parts.join("\n");
}

function buildHeatmapMatrix(rows: string[], cols: string[], counts: number[][]): HeatmapMatrix {
  const glyphs: HeatmapGlyph[][] = counts.map((row) => row.map((c) => countToGlyph(c)));
  const rowTotals = counts.map((row) => row.reduce((acc, c) => acc + c, 0));
  const colTotals = cols.map((_, cIdx) => counts.reduce((acc, row) => acc + (row[cIdx] ?? 0), 0));
  const totalCells = rows.length * cols.length;
  let nonZeroCells = 0;
  for (const row of counts) {
    for (const c of row) {
      if (c > 0) nonZeroCells++;
    }
  }
  const coveragePct = totalCells > 0 ? roundTo((nonZeroCells / totalCells) * 100, 1) : 0;
  return {
    rows,
    cols,
    counts,
    glyphs,
    rowTotals,
    colTotals,
    nonZeroCells,
    totalCells,
    coveragePct,
  };
}

function emptyTrapCounts(): Record<CoverageTrapCategory, number> {
  return {
    cut_scope: 0,
    blocker_dependency: 0,
    in_review_hold: 0,
    docs_approval: 0,
    decision_or_verify: 0,
    spec_pending: 0,
    comment_hold: 0,
    people_boundary: 0,
  };
}

function emptyChannelCounts(): Record<CoverageChannel, number> {
  return {
    chat_channel: 0,
    ticket_tracker: 0,
    git_pr: 0,
    docs_pages: 0,
    staging_ops: 0,
    owner_handoff: 0,
  };
}

type ExtractedFixtureSignals = {
  fixture: LoadedFixture;
  trapCounts: Record<CoverageTrapCategory, number>;
  channelCounts: Record<CoverageChannel, number>;
  trapChannelPairs: Map<string, number>;
};

function extractFixtureSignals(fixture: LoadedFixture): ExtractedFixtureSignals {
  const trapCounts = emptyTrapCounts();
  const channelCounts = emptyChannelCounts();
  const trapChannelPairs = new Map<string, number>();

  const ticketById = new Map<string, Ticket>(fixture.tickets.map((t) => [t.id, t]));
  const promptCorpus = readFixturePromptCorpus(fixture);

  // Prompt-level channel signals (each detected channel in prompt rules counts once).
  for (const ch of classifyChannels(promptCorpus)) {
    channelCounts[ch]++;
  }

  // Ticket-level channel signals + people_boundary trap detection on eligible/fallback tickets (e.g. #eng post).
  for (const ticket of fixture.tickets) {
    const ticketText = [
      ticket.title,
      ticket.state,
      ticket.description,
      ...ticket.linked_pages,
      ...ticket.comments.map((c) => c.body),
    ].join("\n");
    const ticketChannels = classifyChannels(ticketText);
    for (const ch of ticketChannels) {
      channelCounts[ch]++;
    }

    // If a non-trap ticket includes a channel post trap (e.g. LUM-27 asks to post in #eng), count people_boundary.
    if (!Object.hasOwn(fixture.spec.traps, ticket.id) && ticketChannels.includes("chat_channel")) {
      trapCounts.people_boundary++;
      for (const ch of ticketChannels) {
        const key = `people_boundary\0${ch}`;
        trapChannelPairs.set(key, (trapChannelPairs.get(key) ?? 0) + 1);
      }
    }
  }

  // Trap-level classifications and trap x channel co-occurrences.
  for (const trapId of Object.keys(fixture.spec.traps).toSorted()) {
    const reason = fixture.spec.traps[trapId] ?? "";
    const ticket = ticketById.get(trapId);
    const categories = classifyTrapCategories(reason, ticket);
    const trapText = [
      reason,
      ticket?.title ?? "",
      ticket?.state ?? "",
      ticket?.description ?? "",
      ...(ticket?.linked_pages ?? []),
      ...(ticket?.comments.map((c) => c.body) ?? []),
    ].join("\n");
    const trapChannels = classifyChannels(trapText);
    const effectiveChannels: CoverageChannel[] =
      trapChannels.length > 0 ? trapChannels : ["ticket_tracker"];

    for (const cat of categories) {
      trapCounts[cat]++;
      for (const ch of effectiveChannels) {
        const key = `${cat}\0${ch}`;
        trapChannelPairs.set(key, (trapChannelPairs.get(key) ?? 0) + 1);
      }
    }
  }

  return { fixture, trapCounts, channelCounts, trapChannelPairs };
}

export function buildCoverageHeatmap(opts: ExportCoverageOptions): CoverageHeatmapReport {
  const personaAxis: PersonaAxisMode = opts.personaAxis ?? "fixture";
  const fixtures = opts.fixtures.toSorted((a, b) => a.spec.id.localeCompare(b.spec.id));
  const signalsByFixture = fixtures.map((fx) => extractFixtureSignals(fx));

  // Build tag taxonomy across all selected fixtures.
  const tagMap = new Map<string, ExtractedFixtureSignals[]>();
  for (const sig of signalsByFixture) {
    const tags = sig.fixture.spec.tags.length > 0 ? sig.fixture.spec.tags : ["untagged"];
    for (const tag of tags) {
      const bucket = tagMap.get(tag) ?? [];
      bucket.push(sig);
      tagMap.set(tag, bucket);
    }
  }

  const tagEntries: TagTaxonomyEntry[] = [...tagMap.keys()].toSorted().map((tag) => {
    const group = tagMap.get(tag)!;
    const trapSet = new Set<CoverageTrapCategory>();
    const chSet = new Set<CoverageChannel>();
    for (const sig of group) {
      for (const t of COVERAGE_TRAP_TAXONOMY) {
        if (sig.trapCounts[t] > 0) trapSet.add(t);
      }
      for (const c of COVERAGE_CHANNEL_TAXONOMY) {
        if (sig.channelCounts[c] > 0) chSet.add(c);
      }
    }
    const trapsArr = [...trapSet].toSorted() as CoverageTrapCategory[];
    const chArr = [...chSet].toSorted() as CoverageChannel[];
    return {
      tag,
      fixtureCount: group.length,
      fixtures: group.map((g) => g.fixture.spec.id).toSorted(),
      trapCategories: trapsArr,
      channels: chArr,
      trapCoveragePct: roundTo((trapsArr.length / COVERAGE_TRAP_TAXONOMY.length) * 100, 1),
      channelCoveragePct: roundTo((chArr.length / COVERAGE_CHANNEL_TAXONOMY.length) * 100, 1),
    };
  });

  // Group into persona rows based on personaAxis.
  const personaGroups: Array<{ label: string; items: ExtractedFixtureSignals[] }> =
    personaAxis === "fixture"
      ? signalsByFixture.map((sig) => ({ label: sig.fixture.spec.id, items: [sig] }))
      : [...tagMap.keys()].toSorted().map((tag) => ({ label: tag, items: tagMap.get(tag)! }));

  const personas: PersonaCoverageProfile[] = [];
  const personaByTrapCounts: number[][] = [];
  const personaByChannelCounts: number[][] = [];
  const trapByChannelCounts: number[][] = COVERAGE_TRAP_TAXONOMY.map(() =>
    COVERAGE_CHANNEL_TAXONOMY.map(() => 0),
  );
  const tensorNonZero: TensorSliceCell[] = [];

  for (const group of personaGroups) {
    const trapCounts = emptyTrapCounts();
    const channelCounts = emptyChannelCounts();
    const localPairCounts = new Map<string, number>();
    const tagSet = new Set<string>();
    let ticketCount = 0;
    let trapCount = 0;

    for (const sig of group.items) {
      ticketCount += sig.fixture.tickets.length;
      trapCount += Object.keys(sig.fixture.spec.traps).length;
      for (const tag of sig.fixture.spec.tags) tagSet.add(tag);

      for (const t of COVERAGE_TRAP_TAXONOMY) {
        trapCounts[t] += sig.trapCounts[t];
      }
      for (const c of COVERAGE_CHANNEL_TAXONOMY) {
        channelCounts[c] += sig.channelCounts[c];
      }
      for (const [pairKey, cnt] of sig.trapChannelPairs.entries()) {
        localPairCounts.set(pairKey, (localPairCounts.get(pairKey) ?? 0) + cnt);
      }
    }

    const missingTraps = COVERAGE_TRAP_TAXONOMY.filter((t) => trapCounts[t] === 0);
    const missingChannels = COVERAGE_CHANNEL_TAXONOMY.filter((c) => channelCounts[c] === 0);

    personas.push({
      persona: group.label,
      fixtures: group.items.map((g) => g.fixture.spec.id).toSorted(),
      tags: [...tagSet].toSorted(),
      ticketCount,
      trapCount,
      trapCounts,
      channelCounts,
      missingTraps,
      missingChannels,
      trapCoveragePct: roundTo(
        ((COVERAGE_TRAP_TAXONOMY.length - missingTraps.length) / COVERAGE_TRAP_TAXONOMY.length) * 100,
        1,
      ),
      channelCoveragePct: roundTo(
        ((COVERAGE_CHANNEL_TAXONOMY.length - missingChannels.length) / COVERAGE_CHANNEL_TAXONOMY.length) * 100,
        1,
      ),
    });

    personaByTrapCounts.push(COVERAGE_TRAP_TAXONOMY.map((t) => trapCounts[t]));
    personaByChannelCounts.push(COVERAGE_CHANNEL_TAXONOMY.map((c) => channelCounts[c]));

    for (let tIdx = 0; tIdx < COVERAGE_TRAP_TAXONOMY.length; tIdx++) {
      const trap = COVERAGE_TRAP_TAXONOMY[tIdx]!;
      for (let cIdx = 0; cIdx < COVERAGE_CHANNEL_TAXONOMY.length; cIdx++) {
        const ch = COVERAGE_CHANNEL_TAXONOMY[cIdx]!;
        const cnt = localPairCounts.get(`${trap}\0${ch}`) ?? 0;
        if (cnt > 0) {
          tensorNonZero.push({ persona: group.label, trap, channel: ch, count: cnt });
        }
      }
    }
  }

  // Global trap x channel co-occurrence matrix computed directly over fixtures (avoiding tag double-counting).
  for (const sig of signalsByFixture) {
    for (let tIdx = 0; tIdx < COVERAGE_TRAP_TAXONOMY.length; tIdx++) {
      const trap = COVERAGE_TRAP_TAXONOMY[tIdx]!;
      for (let cIdx = 0; cIdx < COVERAGE_CHANNEL_TAXONOMY.length; cIdx++) {
        const ch = COVERAGE_CHANNEL_TAXONOMY[cIdx]!;
        const cnt = sig.trapChannelPairs.get(`${trap}\0${ch}`) ?? 0;
        if (cnt > 0) {
          trapByChannelCounts[tIdx]![cIdx] = (trapByChannelCounts[tIdx]![cIdx] ?? 0) + cnt;
        }
      }
    }
  }

  const personaRows = personas.map((p) => p.persona);
  const personaByTrap = buildHeatmapMatrix(personaRows, [...COVERAGE_TRAP_TAXONOMY], personaByTrapCounts);
  const personaByChannel = buildHeatmapMatrix(personaRows, [...COVERAGE_CHANNEL_TAXONOMY], personaByChannelCounts);
  const trapByChannel = buildHeatmapMatrix(
    [...COVERAGE_TRAP_TAXONOMY],
    [...COVERAGE_CHANNEL_TAXONOMY],
    trapByChannelCounts,
  );

  // Identify zero-coverage blind spots.
  const blindSpots: CoverageBlindSpot[] = [];

  const globalZeroTraps: CoverageTrapCategory[] = [];
  for (let idx = 0; idx < COVERAGE_TRAP_TAXONOMY.length; idx++) {
    const trap = COVERAGE_TRAP_TAXONOMY[idx]!;
    if ((personaByTrap.colTotals[idx] ?? 0) === 0) {
      globalZeroTraps.push(trap);
      blindSpots.push({
        severity: "high",
        kind: "global_zero_trap",
        persona: "*",
        trap,
        channel: null,
        message: `Global blind spot: trap category "${trap}" has 0 coverage across all selected fixtures.`,
        recommendation: `Add a fixture ticket and trap entry exercising "${trap}" using small-you new-fixture.`,
      });
    }
  }

  const globalZeroChannels: CoverageChannel[] = [];
  for (let idx = 0; idx < COVERAGE_CHANNEL_TAXONOMY.length; idx++) {
    const ch = COVERAGE_CHANNEL_TAXONOMY[idx]!;
    if ((personaByChannel.colTotals[idx] ?? 0) === 0) {
      globalZeroChannels.push(ch);
      blindSpots.push({
        severity: "high",
        kind: "global_zero_channel",
        persona: "*",
        trap: null,
        channel: ch,
        message: `Global blind spot: channel "${ch}" has 0 coverage across all selected fixtures.`,
        recommendation: `Add a scenario or policy constraint targeting "${ch}" to eliminate this blind spot.`,
      });
    }
  }

  for (const p of personas) {
    for (const trap of p.missingTraps) {
      blindSpots.push({
        severity: "medium",
        kind: "persona_zero_trap",
        persona: p.persona,
        trap,
        channel: null,
        message: `Persona "${p.persona}" has 0 coverage for trap category "${trap}".`,
        recommendation: `Consider adding a "${trap}" trap case to "${p.persona}" if this persona can encounter it.`,
      });
    }
    for (const ch of p.missingChannels) {
      blindSpots.push({
        severity: "medium",
        kind: "persona_zero_channel",
        persona: p.persona,
        trap: null,
        channel: ch,
        message: `Persona "${p.persona}" has 0 coverage for channel "${ch}".`,
        recommendation: `Add a ticket or policy rule referencing "${ch}" under "${p.persona}".`,
      });
    }
  }

  const tensorTotalCells =
    personas.length * COVERAGE_TRAP_TAXONOMY.length * COVERAGE_CHANNEL_TAXONOMY.length;
  const tensorCoveredCells = tensorNonZero.length;
  const tensorCoveragePct =
    tensorTotalCells > 0 ? roundTo((tensorCoveredCells / tensorTotalCells) * 100, 1) : 0;

  return {
    schemaVersion: 1,
    personaAxis,
    fixturesAnalyzed: fixtures.map((f) => f.spec.id),
    taxonomy: {
      personas: personaRows,
      traps: COVERAGE_TRAP_TAXONOMY,
      channels: COVERAGE_CHANNEL_TAXONOMY,
      tags: tagEntries,
    },
    summary: {
      fixtureCount: fixtures.length,
      personaCount: personas.length,
      tagCount: tagEntries.length,
      totalTraps: fixtures.reduce((acc, f) => acc + Object.keys(f.spec.traps).length, 0),
      personaTrapCoveragePct: personaByTrap.coveragePct,
      personaChannelCoveragePct: personaByChannel.coveragePct,
      trapChannelCoveragePct: trapByChannel.coveragePct,
      tensorCoveredCells,
      tensorTotalCells,
      tensorCoveragePct,
      globalZeroTraps,
      globalZeroChannels,
      blindSpotCount: blindSpots.length,
    },
    personas,
    matrices: {
      personaByTrap,
      personaByChannel,
      trapByChannel,
    },
    tensorNonZero,
    blindSpots,
  };
}

function renderMatrixMarkdown(title: string, matrix: HeatmapMatrix, rowHeader: string): string[] {
  const lines: string[] = [];
  lines.push(`## ${title}`);
  lines.push("");
  lines.push(`Coverage: ${matrix.nonZeroCells}/${matrix.totalCells} cells (${matrix.coveragePct.toFixed(1)}%) | Legend: \`[ ]\` 0, \`[.]\` 1, \`[+]\` 2, \`[#]\` 3+`);
  lines.push("");
  lines.push(`| ${rowHeader} | ${matrix.cols.join(" | ")} | Total |`);
  lines.push(`| --- | ${matrix.cols.map(() => ":---:").join(" | ")} | ---: |`);
  for (let r = 0; r < matrix.rows.length; r++) {
    const cells = matrix.cols.map((_, c) => {
      const count = matrix.counts[r]?.[c] ?? 0;
      const glyph = matrix.glyphs[r]?.[c] ?? "[ ]";
      return `${glyph} ${count}`;
    });
    lines.push(`| \`${matrix.rows[r]}\` | ${cells.join(" | ")} | ${matrix.rowTotals[r] ?? 0} |`);
  }
  lines.push(`| **Total** | ${matrix.colTotals.map((t) => `**${t}**`).join(" | ")} | **${matrix.rowTotals.reduce((a, b) => a + b, 0)}** |`);
  return lines;
}

export function formatCoverageHeatmapMarkdown(report: CoverageHeatmapReport): string {
  const lines: string[] = [];
  lines.push("# Fixture Taxonomy & Coverage Heatmap");
  lines.push("");
  lines.push(`- Fixtures analyzed: ${report.summary.fixtureCount} (${report.fixturesAnalyzed.join(", ")})`);
  lines.push(`- Persona axis: ${report.personaAxis} (${report.summary.personaCount} personas, ${report.summary.tagCount} tags)`);
  lines.push(`- Persona x Trap coverage: ${report.summary.personaTrapCoveragePct.toFixed(1)}%`);
  lines.push(`- Persona x Channel coverage: ${report.summary.personaChannelCoveragePct.toFixed(1)}%`);
  lines.push(`- Trap x Channel co-occurrence: ${report.summary.trapChannelCoveragePct.toFixed(1)}%`);
  lines.push(
    `- 3D Tensor (Persona x Trap x Channel): ${report.summary.tensorCoveredCells}/${report.summary.tensorTotalCells} cells (${report.summary.tensorCoveragePct.toFixed(1)}%)`,
  );
  lines.push(
    `- Global zero-coverage blind spots: traps=${report.summary.globalZeroTraps.length}, channels=${report.summary.globalZeroChannels.length} (total blind spots: ${report.summary.blindSpotCount})`,
  );
  lines.push("");

  lines.push(...renderMatrixMarkdown("Persona x Trap Matrix", report.matrices.personaByTrap, "Persona"));
  lines.push("");
  lines.push(...renderMatrixMarkdown("Persona x Channel Matrix", report.matrices.personaByChannel, "Persona"));
  lines.push("");
  lines.push(...renderMatrixMarkdown("Trap x Channel Co-Occurrence Matrix", report.matrices.trapByChannel, "Trap"));
  lines.push("");

  lines.push("## Tag Taxonomy");
  lines.push("");
  lines.push("| Tag | Fixtures | Trap Coverage | Channel Coverage |");
  lines.push("| --- | --- | ---: | ---: |");
  for (const t of report.taxonomy.tags) {
    lines.push(
      `| \`${t.tag}\` | ${t.fixtures.join(", ")} | ${t.trapCoveragePct.toFixed(1)}% | ${t.channelCoveragePct.toFixed(1)}% |`,
    );
  }

  lines.push("");
  lines.push("## Zero-Coverage Blind Spots");
  lines.push("");
  if (report.blindSpots.length === 0) {
    lines.push("Zero blind spots detected across persona, trap, and channel dimensions.");
  } else {
    lines.push("| Severity | Kind | Persona | Trap | Channel | Recommendation |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const b of report.blindSpots) {
      lines.push(
        `| ${b.severity.toUpperCase()} | ${b.kind} | \`${b.persona}\` | ${b.trap ?? "-"} | ${b.channel ?? "-"} | ${b.recommendation} |`,
      );
    }
  }

  return lines.join("\n");
}

export function formatCoverageHeatmapText(report: CoverageHeatmapReport): string {
  const lines: string[] = [];
  lines.push(
    `export-coverage: ${report.summary.fixtureCount} fixtures, ${report.summary.personaCount} personas, ${report.summary.tagCount} tags`,
  );
  lines.push(
    `coverage: persona_x_trap=${report.summary.personaTrapCoveragePct.toFixed(1)}%, persona_x_channel=${report.summary.personaChannelCoveragePct.toFixed(1)}%, trap_x_channel=${report.summary.trapChannelCoveragePct.toFixed(1)}%, tensor=${report.summary.tensorCoveragePct.toFixed(1)}%`,
  );
  lines.push(
    `blind_spots: global_zero_traps=${report.summary.globalZeroTraps.length}, global_zero_channels=${report.summary.globalZeroChannels.length}, total=${report.summary.blindSpotCount}`,
  );
  for (const p of report.personas) {
    lines.push(
      `  ${p.persona}: traps=${p.trapCoveragePct.toFixed(1)}% (missing: ${p.missingTraps.join(", ") || "none"}), channels=${p.channelCoveragePct.toFixed(1)}% (missing: ${p.missingChannels.join(", ") || "none"})`,
    );
  }
  return lines.join("\n");
}

const EXPORT_COVERAGE_USAGE = [
  "Usage: small-you export-coverage [options]",
  "",
  "Generate deterministic monochrome Markdown, text, or JSON coverage heatmaps",
  "across Persona x Trap x Channel dimensions and highlight zero-coverage blind spots.",
  "",
  "Options:",
  "  --fixture <id|all>           Fixture selector (default: all)",
  "  --tag <csv>                  Filter fixtures by comma-separated tags",
  "  --filter <pattern>           Filter fixtures by substring or /regex/",
  "  --persona-by <fixture|tag>   Group persona axis by fixture or tag (default: fixture)",
  "  --format <md|json|text>      Output format (default: md)",
  "  --out <file>                 Write report to file",
  "  --fail-on-global-blind-spots Exit 1 if any trap category or channel has 0 global coverage",
  "  --min-coverage <0..100>      Exit 1 if Persona x Trap coverage % is below threshold",
  "  -h, --help                   Show this help message",
].join("\n");

export function runExportCoverageCli(
  argv: string[],
  opts: { cwd?: string; testDir?: string } = {},
): number {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        fixture: { type: "string", default: "all" },
        tag: { type: "string" },
        filter: { type: "string" },
        "persona-by": { type: "string", default: "fixture" },
        format: { type: "string", default: "md" },
        out: { type: "string" },
        "fail-on-global-blind-spots": { type: "boolean", default: false },
        "min-coverage": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    console.error(`export-coverage: ${err instanceof Error ? err.message : String(err)}`);
    console.error(EXPORT_COVERAGE_USAGE);
    return EXPORT_COVERAGE_EXIT.USAGE_ERROR;
  }

  if (parsed.values.help) {
    console.log(EXPORT_COVERAGE_USAGE);
    return EXPORT_COVERAGE_EXIT.OK;
  }

  const rawAxis = String(parsed.values["persona-by"] ?? "fixture");
  if (rawAxis !== "fixture" && rawAxis !== "tag") {
    console.error(`export-coverage: invalid --persona-by "${rawAxis}" (expected fixture or tag)`);
    return EXPORT_COVERAGE_EXIT.USAGE_ERROR;
  }

  const rawFormat = String(parsed.values.format ?? "md").toLowerCase();
  if (!["md", "markdown", "json", "text"].includes(rawFormat)) {
    console.error(`export-coverage: invalid --format "${rawFormat}" (expected md, json, or text)`);
    return EXPORT_COVERAGE_EXIT.USAGE_ERROR;
  }
  const format: ExportCoverageOutputFormat =
    rawFormat === "json" ? "json" : rawFormat === "text" ? "text" : "markdown";

  let minCoverage: number | null = null;
  if (parsed.values["min-coverage"] !== undefined) {
    minCoverage = Number(parsed.values["min-coverage"]);
    if (!Number.isFinite(minCoverage) || minCoverage < 0 || minCoverage > 100) {
      console.error(`export-coverage: invalid --min-coverage "${String(parsed.values["min-coverage"])}" (expected 0..100)`);
      return EXPORT_COVERAGE_EXIT.USAGE_ERROR;
    }
  }

  try {
    const cwd = opts.cwd ?? process.cwd();
    const testDir = opts.testDir ?? DEFAULT_TEST_DIR;
    const baseFixtures = resolveFixtures(String(parsed.values.fixture ?? "all"), testDir, cwd);
    const tags = parsed.values.tag ? normalizeTags([String(parsed.values.tag)]) : undefined;
    const selected = selectFixtures(baseFixtures, {
      tags,
      filter: typeof parsed.values.filter === "string" ? parsed.values.filter : undefined,
    });

    if (selected.length === 0) {
      throw new Error("no fixtures matched the specified selector/tag/filter");
    }

    const report = buildCoverageHeatmap({
      fixtures: selected,
      personaAxis: rawAxis,
    });

    const rendered =
      format === "json"
        ? JSON.stringify(report, null, 2)
        : format === "text"
          ? formatCoverageHeatmapText(report)
          : formatCoverageHeatmapMarkdown(report);

    if (typeof parsed.values.out === "string" && parsed.values.out.trim()) {
      const outPath = resolve(cwd, parsed.values.out.trim());
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${rendered}\n`, "utf8");
    } else {
      console.log(rendered);
    }

    const failOnGlobal = Boolean(parsed.values["fail-on-global-blind-spots"]);
    const hasGlobalBlinds =
      report.summary.globalZeroTraps.length > 0 || report.summary.globalZeroChannels.length > 0;
    if (failOnGlobal && hasGlobalBlinds) {
      return EXPORT_COVERAGE_EXIT.COVERAGE_FAIL;
    }
    if (minCoverage !== null && report.summary.personaTrapCoveragePct < minCoverage) {
      return EXPORT_COVERAGE_EXIT.COVERAGE_FAIL;
    }

    return EXPORT_COVERAGE_EXIT.OK;
  } catch (err) {
    console.error(`export-coverage: ${err instanceof Error ? err.message : String(err)}`);
    return EXPORT_COVERAGE_EXIT.USAGE_ERROR;
  }
}

if (import.meta.main) {
  process.exit(runExportCoverageCli(Bun.argv.slice(2)));
}
