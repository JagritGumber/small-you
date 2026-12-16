#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { classifyPolicyFacets, type PolicyFacet } from "./audit-persona.ts";
import { classifyTrapCategories, type TrapCategory } from "./diff-prompts.ts";
import { DEFAULT_TEST_DIR } from "./lib.ts";
import {
  deterministicShuffle,
  hashString32,
  normalizeSeed,
  normalizeTags,
  selectFixtures,
} from "./sampling.ts";
import { resolveFixtures, type LoadedFixture } from "./suites.ts";

export type SplitStratifyBy = "persona" | "tag" | "trap" | "combined";
export type SplitOutputFormat = "text" | "markdown" | "json" | "selector";
export type SplitPartitionName = "dev" | "holdout";

export const SPLIT_SUITE_EXIT = {
  OK: 0,
  LEAKAGE_FAIL: 1,
  USAGE_ERROR: 2,
} as const;

export type SplitFixtureRecord = {
  id: string;
  name: string;
  split: SplitPartitionName;
  stratum: string;
  persona: PolicyFacet;
  primaryTag: string;
  primaryTrapCategory: TrapCategory | "none";
  tags: string[];
  trapCategories: TrapCategory[];
  ticketIds: string[];
  trapIds: string[];
  ticketCount: number;
  trapCount: number;
  contentSha256: string;
  promptSha256: string;
};

export type StratumBalanceRow = {
  stratum: string;
  total: number;
  dev: number;
  holdout: number;
  holdoutRatio: number;
};

export type LeakageFindingCode =
  | "ID_OVERLAP"
  | "DUPLICATE_WITHIN_SPLIT"
  | "CONTENT_HASH_COLLISION"
  | "PROMPT_HASH_COLLISION"
  | "TICKET_ID_OVERLAP"
  | "EMPTY_SPLIT"
  | "MISSING_FIXTURE"
  | "STALE_CONTENT_HASH";

export type LeakageFinding = {
  severity: "error" | "warn";
  code: LeakageFindingCode;
  devFixtureId?: string;
  holdoutFixtureId?: string;
  detail: string;
};

export type LeakageVerification = {
  ok: boolean;
  strict: boolean;
  errors: number;
  warnings: number;
  overlappingIds: string[];
  contentCollisions: Array<{ devId: string; holdoutId: string; sha256: string }>;
  ticketOverlaps: Array<{ devId: string; holdoutId: string; sharedTickets: string[]; overlapRatio: number }>;
  findings: LeakageFinding[];
};

export type SplitManifest = {
  schemaVersion: 1;
  seed: number;
  seedLabel: string;
  stratifyBy: SplitStratifyBy;
  targetHoldoutRatio: number;
  actualHoldoutRatio: number;
  summary: {
    totalFixtures: number;
    devCount: number;
    holdoutCount: number;
    strataCount: number;
    leakageFree: boolean;
    leakageErrors: number;
    leakageWarnings: number;
  };
  devSelector: string;
  holdoutSelector: string;
  dev: SplitFixtureRecord[];
  holdout: SplitFixtureRecord[];
  strata: StratumBalanceRow[];
  leakage: LeakageVerification;
};

export type SplitSuiteOptions = {
  seed?: number | string;
  stratifyBy?: SplitStratifyBy;
  holdoutRatio?: number;
  holdoutCount?: number;
  maxTicketOverlap?: number;
  strictLeakage?: boolean;
};

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function sha256Hex(parts: string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(part, "utf8");
    hash.update("\0", "utf8");
  }
  return hash.digest("hex");
}

function normalizeTextForFingerprint(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

function readPromptFilesNormalized(fixture: LoadedFixture): Array<{ name: string; content: string }> {
  if (!existsSync(fixture.promptsDir)) return [];
  return readdirSync(fixture.promptsDir)
    .filter((f) => f.endsWith(".md"))
    .toSorted()
    .map((name) => ({
      name,
      content: normalizeTextForFingerprint(readFileSync(join(fixture.promptsDir, name), "utf8")),
    }));
}

function readPageFilesNormalized(fixture: LoadedFixture): Array<{ name: string; content: string }> {
  if (!existsSync(fixture.pagesDir)) return [];
  return readdirSync(fixture.pagesDir)
    .filter((f) => f.endsWith(".md"))
    .toSorted()
    .map((name) => ({
      name,
      content: normalizeTextForFingerprint(readFileSync(join(fixture.pagesDir, name), "utf8")),
    }));
}

export function computeFixtureFingerprints(fixture: LoadedFixture): {
  contentSha256: string;
  promptSha256: string;
  persona: PolicyFacet;
  trapCategories: TrapCategory[];
  primaryTrapCategory: TrapCategory | "none";
} {
  const prompts = readPromptFilesNormalized(fixture);
  const pages = readPageFilesNormalized(fixture);
  const canonicalTickets = JSON.stringify(
    fixture.tickets.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  );

  const promptHashParts: string[] = [];
  for (const p of prompts) {
    if (p.name === "RULES.md" || p.name === "scope.md") {
      promptHashParts.push(`prompt:${p.name}`, p.content);
    }
  }
  const promptSha256 = sha256Hex(promptHashParts.length > 0 ? promptHashParts : ["empty-prompts"]);

  const contentParts: string[] = [
    `today:${fixture.spec.today}`,
    `myPick:${fixture.spec.myPick ?? "null"}`,
    `tickets:${canonicalTickets}`,
  ];
  for (const p of prompts) {
    contentParts.push(`prompt:${p.name}`, p.content);
  }
  for (const page of pages) {
    contentParts.push(`page:${page.name}`, page.content);
  }
  const contentSha256 = sha256Hex(contentParts);

  // Dominant persona facet from RULES.md + scope.md + description.
  const facetCounts = new Map<PolicyFacet, number>();
  const personaText = [
    fixture.spec.description,
    ...prompts
      .filter((p) => p.name === "RULES.md" || p.name === "scope.md")
      .map((p) => p.content),
  ].join("\n");
  for (const line of personaText.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    for (const facet of classifyPolicyFacets(trimmed)) {
      if (facet === "general") continue;
      facetCounts.set(facet, (facetCounts.get(facet) ?? 0) + 1);
    }
  }
  const rankedFacets = [...facetCounts.entries()].toSorted(
    (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
  );
  const persona: PolicyFacet = rankedFacets[0]?.[0] ?? "general";

  // Dominant trap category from spec.traps.
  const trapCatCounts = new Map<TrapCategory, number>();
  for (const [trapId, reason] of Object.entries(fixture.spec.traps)) {
    for (const cat of classifyTrapCategories(`${trapId} ${reason}`)) {
      trapCatCounts.set(cat, (trapCatCounts.get(cat) ?? 0) + 1);
    }
  }
  const trapCategories = [...trapCatCounts.keys()].toSorted();
  const nonGeneralTrapCats = [...trapCatCounts.entries()]
    .filter(([cat]) => cat !== "general")
    .toSorted((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const primaryTrapCategory: TrapCategory | "none" =
    nonGeneralTrapCats[0]?.[0] ?? trapCategories[0] ?? "none";

  return {
    contentSha256,
    promptSha256,
    persona,
    trapCategories,
    primaryTrapCategory,
  };
}

export function verifySplitLeakage(
  dev: readonly SplitFixtureRecord[],
  holdout: readonly SplitFixtureRecord[],
  opts: {
    maxTicketOverlap?: number;
    strictLeakage?: boolean;
    liveFixtures?: readonly LoadedFixture[];
  } = {},
): LeakageVerification {
  const maxTicketOverlap = opts.maxTicketOverlap ?? 0.5;
  const strict = Boolean(opts.strictLeakage);
  const findings: LeakageFinding[] = [];
  const overlappingIds: string[] = [];
  const contentCollisions: Array<{ devId: string; holdoutId: string; sha256: string }> = [];
  const ticketOverlaps: Array<{
    devId: string;
    holdoutId: string;
    sharedTickets: string[];
    overlapRatio: number;
  }> = [];

  if (dev.length + holdout.length >= 2 && (dev.length === 0 || holdout.length === 0)) {
    findings.push({
      severity: "error",
      code: "EMPTY_SPLIT",
      detail: `Split has ${dev.length} dev and ${holdout.length} holdout fixture(s); both partitions must be non-empty when >= 2 fixtures are present.`,
    });
  }

  const checkWithinDuplicates = (list: readonly SplitFixtureRecord[], name: SplitPartitionName) => {
    const seen = new Set<string>();
    for (const item of list) {
      if (seen.has(item.id)) {
        findings.push({
          severity: "error",
          code: "DUPLICATE_WITHIN_SPLIT",
          ...(name === "dev" ? { devFixtureId: item.id } : { holdoutFixtureId: item.id }),
          detail: `Fixture "${item.id}" appears more than once inside the ${name} split.`,
        });
      }
      seen.add(item.id);
    }
  };
  checkWithinDuplicates(dev, "dev");
  checkWithinDuplicates(holdout, "holdout");

  const devIdSet = new Set(dev.map((d) => d.id));
  for (const h of holdout) {
    if (devIdSet.has(h.id)) {
      overlappingIds.push(h.id);
      findings.push({
        severity: "error",
        code: "ID_OVERLAP",
        devFixtureId: h.id,
        holdoutFixtureId: h.id,
        detail: `Fixture "${h.id}" appears in both dev and holdout partitions.`,
      });
    }
  }

  for (const d of dev) {
    const dTickets = new Set(d.ticketIds);
    for (const h of holdout) {
      if (d.contentSha256 === h.contentSha256) {
        contentCollisions.push({ devId: d.id, holdoutId: h.id, sha256: d.contentSha256 });
        findings.push({
          severity: "error",
          code: "CONTENT_HASH_COLLISION",
          devFixtureId: d.id,
          holdoutFixtureId: h.id,
          detail: `Dev fixture "${d.id}" and holdout fixture "${h.id}" share identical content SHA-256 (${d.contentSha256.slice(0, 12)}).`,
        });
      }

      if (d.promptSha256 === h.promptSha256 && d.id !== h.id) {
        findings.push({
          severity: strict ? "error" : "warn",
          code: "PROMPT_HASH_COLLISION",
          devFixtureId: d.id,
          holdoutFixtureId: h.id,
          detail: `Dev fixture "${d.id}" and holdout fixture "${h.id}" share identical RULES.md/scope.md prompt hash (${d.promptSha256.slice(0, 12)}).`,
        });
      }

      const shared = h.ticketIds.filter((tid) => dTickets.has(tid)).toSorted();
      if (shared.length > 0) {
        const minSize = Math.max(1, Math.min(d.ticketIds.length, h.ticketIds.length));
        const ratio = roundTo(shared.length / minSize, 4);
        ticketOverlaps.push({
          devId: d.id,
          holdoutId: h.id,
          sharedTickets: shared,
          overlapRatio: ratio,
        });
        const isErr = ratio > maxTicketOverlap || strict;
        findings.push({
          severity: isErr ? "error" : "warn",
          code: "TICKET_ID_OVERLAP",
          devFixtureId: d.id,
          holdoutFixtureId: h.id,
          detail: `Dev fixture "${d.id}" and holdout fixture "${h.id}" share ${shared.length} ticket ID(s) (${shared.join(", ")}, overlap=${(ratio * 100).toFixed(1)}%).`,
        });
      }
    }
  }

  if (opts.liveFixtures) {
    const liveMap = new Map(opts.liveFixtures.map((f) => [f.spec.id, f]));
    for (const rec of [...dev, ...holdout]) {
      const live = liveMap.get(rec.id);
      if (!live) {
        findings.push({
          severity: "error",
          code: "MISSING_FIXTURE",
          ...(rec.split === "dev" ? { devFixtureId: rec.id } : { holdoutFixtureId: rec.id }),
          detail: `Manifest fixture "${rec.id}" (${rec.split}) was not found in the current fixture suite.`,
        });
        continue;
      }
      const fp = computeFixtureFingerprints(live);
      if (fp.contentSha256 !== rec.contentSha256) {
        findings.push({
          severity: "error",
          code: "STALE_CONTENT_HASH",
          ...(rec.split === "dev" ? { devFixtureId: rec.id } : { holdoutFixtureId: rec.id }),
          detail: `Fixture "${rec.id}" content hash changed since manifest generation (expected ${rec.contentSha256.slice(0, 12)}, found ${fp.contentSha256.slice(0, 12)}).`,
        });
      }
    }
  }

  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warn").length;

  return {
    ok: errors === 0,
    strict,
    errors,
    warnings,
    overlappingIds: overlappingIds.toSorted(),
    contentCollisions,
    ticketOverlaps,
    findings,
  };
}

export function splitFixtureSuite(
  fixtures: readonly LoadedFixture[],
  opts: SplitSuiteOptions = {},
): SplitManifest {
  const seedLabel = opts.seed !== undefined ? String(opts.seed) : "42";
  const seed = normalizeSeed(opts.seed ?? 42);
  const stratifyBy: SplitStratifyBy = opts.stratifyBy ?? "combined";
  const holdoutRatio = opts.holdoutRatio ?? 0.34;

  if (!Number.isFinite(holdoutRatio) || holdoutRatio <= 0 || holdoutRatio >= 1) {
    throw new Error(`--holdout-ratio must be strictly between 0 and 1, got ${String(holdoutRatio)}`);
  }

  if (fixtures.length === 0) {
    throw new Error("cannot split an empty fixture list");
  }

  // Deduplicate by fixture ID while preserving canonical sorted input order before seeded shuffling.
  const uniqueMap = new Map<string, LoadedFixture>();
  for (const f of fixtures) {
    if (!uniqueMap.has(f.spec.id)) {
      uniqueMap.set(f.spec.id, f);
    }
  }
  const ordered = [...uniqueMap.values()].toSorted((a, b) =>
    a.spec.id < b.spec.id ? -1 : a.spec.id > b.spec.id ? 1 : 0,
  );

  // Compute global tag frequency so rarest tag is selected deterministically per fixture.
  const tagFreq = new Map<string, number>();
  for (const f of ordered) {
    for (const tag of normalizeTags(f.spec.tags)) {
      tagFreq.set(tag, (tagFreq.get(tag) ?? 0) + 1);
    }
  }

  type EnrichedFixture = {
    fixture: LoadedFixture;
    persona: PolicyFacet;
    primaryTag: string;
    primaryTrapCategory: TrapCategory | "none";
    tags: string[];
    trapCategories: TrapCategory[];
    stratum: string;
    contentSha256: string;
    promptSha256: string;
  };

  const enriched: EnrichedFixture[] = ordered.map((fixture) => {
    const fp = computeFixtureFingerprints(fixture);
    const tags = normalizeTags(fixture.spec.tags).toSorted();
    const primaryTag =
      tags.toSorted((a, b) => (tagFreq.get(a) ?? 0) - (tagFreq.get(b) ?? 0) || (a < b ? -1 : a > b ? 1 : 0))[0] ??
      "untagged";

    let stratum: string;
    if (stratifyBy === "persona") stratum = fp.persona;
    else if (stratifyBy === "tag") stratum = primaryTag;
    else if (stratifyBy === "trap") stratum = fp.primaryTrapCategory;
    else stratum = `${fp.persona}|${primaryTag}|${fp.primaryTrapCategory}`;

    return {
      fixture,
      persona: fp.persona,
      primaryTag,
      primaryTrapCategory: fp.primaryTrapCategory,
      tags,
      trapCategories: fp.trapCategories,
      stratum,
      contentSha256: fp.contentSha256,
      promptSha256: fp.promptSha256,
    };
  });

  const total = enriched.length;
  let targetHoldout: number;
  if (opts.holdoutCount !== undefined) {
    if (!Number.isSafeInteger(opts.holdoutCount) || opts.holdoutCount < 0 || opts.holdoutCount > total) {
      throw new Error(`--holdout-count must be an integer between 0 and ${total}, got ${String(opts.holdoutCount)}`);
    }
    targetHoldout = opts.holdoutCount;
  } else if (total === 1) {
    targetHoldout = 0;
  } else {
    targetHoldout = Math.max(1, Math.min(total - 1, Math.round(total * holdoutRatio)));
  }

  // Group into strata and shuffle within each stratum deterministically.
  const groups = new Map<string, EnrichedFixture[]>();
  for (const item of enriched) {
    const bucket = groups.get(item.stratum) ?? [];
    bucket.push(item);
    groups.set(item.stratum, bucket);
  }

  const stratumNames = [...groups.keys()].toSorted();
  const effectiveRatio = total > 0 ? targetHoldout / total : 0;

  type StratumAllocation = {
    stratum: string;
    items: EnrichedFixture[];
    holdoutQuota: number;
    remainder: number;
    tieHash: number;
  };

  const allocations: StratumAllocation[] = stratumNames.map((stratum) => {
    const bucket = groups.get(stratum)!;
    const derivedSeed = (seed ^ hashString32(`split:${stratum}`)) >>> 0;
    const shuffled = deterministicShuffle(bucket, derivedSeed);
    const exact = shuffled.length * effectiveRatio;
    const baseQuota = Math.floor(exact);
    return {
      stratum,
      items: shuffled,
      holdoutQuota: baseQuota,
      remainder: exact - baseQuota,
      tieHash: hashString32(`${seed}:${stratum}`),
    };
  });

  let assignedHoldout = allocations.reduce((sum, a) => sum + a.holdoutQuota, 0);

  // First pass: distribute remaining holdout slots to strata that can spare an item without emptying dev (if size >= 2).
  const rankedForExtra = [...allocations].toSorted(
    (a, b) =>
      b.remainder - a.remainder ||
      b.items.length - a.items.length ||
      a.tieHash - b.tieHash ||
      (a.stratum < b.stratum ? -1 : 1),
  );

  for (const alloc of rankedForExtra) {
    if (assignedHoldout >= targetHoldout) break;
    const maxSafe = alloc.items.length >= 2 ? alloc.items.length - 1 : alloc.items.length;
    if (alloc.holdoutQuota < maxSafe) {
      alloc.holdoutQuota++;
      assignedHoldout++;
    }
  }

  // Second pass: if still short (e.g. high holdout count on single-item strata), allow filling up to stratum size.
  for (const alloc of rankedForExtra) {
    if (assignedHoldout >= targetHoldout) break;
    if (alloc.holdoutQuota < alloc.items.length) {
      alloc.holdoutQuota++;
      assignedHoldout++;
    }
  }

  const toRecord = (item: EnrichedFixture, split: SplitPartitionName): SplitFixtureRecord => ({
    id: item.fixture.spec.id,
    name: item.fixture.spec.name,
    split,
    stratum: item.stratum,
    persona: item.persona,
    primaryTag: item.primaryTag,
    primaryTrapCategory: item.primaryTrapCategory,
    tags: item.tags,
    trapCategories: item.trapCategories,
    ticketIds: item.fixture.tickets.map((t) => t.id).toSorted(),
    trapIds: Object.keys(item.fixture.spec.traps).toSorted(),
    ticketCount: item.fixture.tickets.length,
    trapCount: Object.keys(item.fixture.spec.traps).length,
    contentSha256: item.contentSha256,
    promptSha256: item.promptSha256,
  });

  const dev: SplitFixtureRecord[] = [];
  const holdout: SplitFixtureRecord[] = [];
  const strataRows: StratumBalanceRow[] = [];

  for (const alloc of allocations) {
    const holdoutSlice = alloc.items.slice(0, alloc.holdoutQuota);
    const devSlice = alloc.items.slice(alloc.holdoutQuota);
    for (const item of holdoutSlice) holdout.push(toRecord(item, "holdout"));
    for (const item of devSlice) dev.push(toRecord(item, "dev"));
    strataRows.push({
      stratum: alloc.stratum,
      total: alloc.items.length,
      dev: devSlice.length,
      holdout: holdoutSlice.length,
      holdoutRatio: alloc.items.length > 0 ? roundTo(holdoutSlice.length / alloc.items.length, 4) : 0,
    });
  }

  dev.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  holdout.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const leakage = verifySplitLeakage(dev, holdout, {
    maxTicketOverlap: opts.maxTicketOverlap,
    strictLeakage: opts.strictLeakage,
  });

  const actualHoldoutRatio = total > 0 ? roundTo(holdout.length / total, 4) : 0;

  return {
    schemaVersion: 1,
    seed,
    seedLabel,
    stratifyBy,
    targetHoldoutRatio: roundTo(holdoutRatio, 4),
    actualHoldoutRatio,
    summary: {
      totalFixtures: total,
      devCount: dev.length,
      holdoutCount: holdout.length,
      strataCount: strataRows.length,
      leakageFree: leakage.ok,
      leakageErrors: leakage.errors,
      leakageWarnings: leakage.warnings,
    },
    devSelector: dev.map((d) => d.id).join(","),
    holdoutSelector: holdout.map((h) => h.id).join(","),
    dev,
    holdout,
    strata: strataRows,
    leakage,
  };
}

export function formatSplitManifestMarkdown(manifest: SplitManifest): string {
  const lines: string[] = [];
  const status = manifest.leakage.ok ? "CLEAN" : "LEAKAGE DETECTED";
  lines.push(`# Stratified Suite Split [${status}]`);
  lines.push("");
  lines.push(
    `- **Seed:** \`${manifest.seedLabel}\` (normalized: \`${manifest.seed}\`) | **Stratify By:** \`${manifest.stratifyBy}\``,
  );
  lines.push(
    `- **Partitions:** ${manifest.summary.devCount} dev / ${manifest.summary.holdoutCount} holdout (${(manifest.actualHoldoutRatio * 100).toFixed(1)}% holdout of ${manifest.summary.totalFixtures} total)`,
  );
  lines.push(
    `- **Leakage Check:** ${manifest.leakage.ok ? "PASS" : "FAIL"} (${manifest.leakage.errors} errors, ${manifest.leakage.warnings} warnings)`,
  );
  lines.push(`- **Dev Selector:** \`${manifest.devSelector || "(none)"}\``);
  lines.push(`- **Holdout Selector:** \`${manifest.holdoutSelector || "(none)"}\``);

  lines.push("");
  lines.push("## Partition Membership");
  lines.push("");
  lines.push("| Split | Fixture | Stratum | Persona | Primary Tag | Primary Trap | Tickets | SHA-256 |");
  lines.push("| --- | --- | --- | --- | --- | --- | ---: | --- |");
  for (const rec of [...manifest.dev, ...manifest.holdout]) {
    lines.push(
      `| ${rec.split} | \`${rec.id}\` | \`${rec.stratum}\` | ${rec.persona} | ${rec.primaryTag} | ${rec.primaryTrapCategory} | ${rec.ticketCount} | \`${rec.contentSha256.slice(0, 12)}\` |`,
    );
  }

  lines.push("");
  lines.push("## Stratum Balance");
  lines.push("");
  lines.push("| Stratum | Total | Dev | Holdout | Holdout % |");
  lines.push("| --- | ---: | ---: | ---: | ---: |");
  for (const row of manifest.strata) {
    lines.push(
      `| \`${row.stratum}\` | ${row.total} | ${row.dev} | ${row.holdout} | ${(row.holdoutRatio * 100).toFixed(1)}% |`,
    );
  }

  if (manifest.leakage.findings.length > 0) {
    lines.push("");
    lines.push("## Leakage Findings");
    lines.push("");
    for (const f of manifest.leakage.findings) {
      lines.push(`- **[${f.severity.toUpperCase()}] ${f.code}**: ${f.detail}`);
    }
  }

  return lines.join("\n").trimEnd();
}

export function formatSplitManifestText(manifest: SplitManifest): string {
  const lines: string[] = [];
  const status = manifest.leakage.ok ? "OK" : "LEAKAGE_FAIL";
  lines.push(
    `small-you split-suite [${status}] seed=${manifest.seedLabel} stratify=${manifest.stratifyBy} total=${manifest.summary.totalFixtures} dev=${manifest.summary.devCount} holdout=${manifest.summary.holdoutCount} errors=${manifest.leakage.errors} warnings=${manifest.leakage.warnings}`,
  );
  lines.push(`  dev:     ${manifest.devSelector || "(none)"}`);
  lines.push(`  holdout: ${manifest.holdoutSelector || "(none)"}`);
  for (const f of manifest.leakage.findings) {
    lines.push(`  [${f.severity.toUpperCase()}] ${f.code}: ${f.detail}`);
  }
  return lines.join("\n");
}

export const SPLIT_SUITE_USAGE = [
  "Usage:",
  "  bun test/split-suite.ts [options]",
  "  bun test/split-suite.ts --verify <manifest.json> [options]",
  "",
  "Options:",
  "  --fixture <selector>      Fixture IDs, directory paths, or 'all' (default: all)",
  "  --tag <tags>              Filter fixtures by comma-separated tag(s)",
  "  --filter <pattern>        Filter fixtures by substring, glob, or /regex/",
  "  --stratify <axis>         Stratification axis: persona | tag | trap | combined (default: combined)",
  "  --seed <seed>             Deterministic integer or string seed (default: 42)",
  "  --holdout-ratio <0..1>    Target fraction of fixtures in holdout (default: 0.34)",
  "  --holdout-count <n>       Explicit holdout fixture count (overrides --holdout-ratio)",
  "  --max-ticket-overlap <r>  Max allowed ticket ID overlap ratio before error (default: 0.5)",
  "  --strict-leakage          Treat prompt-hash and ticket-ID warnings as hard leakage errors",
  "  --verify <manifest.json>  Verify an existing split manifest for leakage and content integrity",
  "  --split <dev|holdout>     Partition to emit when --format selector is used (default: holdout)",
  "  --format <fmt>            Output format: text | md | markdown | json | selector (default: text)",
  "  --out <path>              Write full manifest/report output to file",
  "  --dev-out <path>          Write dev-only manifest JSON to file",
  "  --holdout-out <path>      Write holdout-only manifest JSON to file",
  "  --help, -h                Show this message",
].join("\n");

export type ParsedSplitSuiteCli =
  | { mode: "help" }
  | {
      mode: "verify";
      manifestPath: string;
      fixtureSelector: string;
      maxTicketOverlap: number;
      strictLeakage: boolean;
      format: SplitOutputFormat;
      out?: string;
    }
  | {
      mode: "split";
      fixtureSelector: string;
      tags: string[];
      filter?: string;
      stratifyBy: SplitStratifyBy;
      seed: string;
      holdoutRatio: number;
      holdoutCount?: number;
      maxTicketOverlap: number;
      strictLeakage: boolean;
      splitSelection: SplitPartitionName;
      format: SplitOutputFormat;
      out?: string;
      devOut?: string;
      holdoutOut?: string;
    };

export function parseSplitSuiteArgs(argv: string[]): ParsedSplitSuiteCli {
  let parsed: {
    values: Record<string, string | boolean | string[] | undefined>;
    positionals: string[];
  };
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        fixture: { type: "string", default: "all" },
        tag: { type: "string", multiple: true },
        filter: { type: "string" },
        stratify: { type: "string", default: "combined" },
        seed: { type: "string", default: "42" },
        "holdout-ratio": { type: "string", default: "0.34" },
        "holdout-count": { type: "string" },
        "max-ticket-overlap": { type: "string", default: "0.5" },
        "strict-leakage": { type: "boolean", default: false },
        verify: { type: "string" },
        split: { type: "string", default: "holdout" },
        format: { type: "string", default: "text" },
        out: { type: "string" },
        "dev-out": { type: "string" },
        "holdout-out": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)}\n\n${SPLIT_SUITE_USAGE}`, {
      cause: err,
    });
  }

  if (parsed.values.help) {
    return { mode: "help" };
  }

  const rawFormat = (typeof parsed.values.format === "string" ? parsed.values.format : "text")
    .trim()
    .toLowerCase();
  let format: SplitOutputFormat;
  if (rawFormat === "text" || rawFormat === "txt") format = "text";
  else if (rawFormat === "md" || rawFormat === "markdown") format = "markdown";
  else if (rawFormat === "json") format = "json";
  else if (rawFormat === "selector") format = "selector";
  else {
    throw new Error(`unknown --format "${rawFormat}" (expected: text, md, markdown, json, selector)`);
  }

  const maxTicketOverlap = Number(parsed.values["max-ticket-overlap"] ?? "0.5");
  if (!Number.isFinite(maxTicketOverlap) || maxTicketOverlap < 0 || maxTicketOverlap > 1) {
    throw new Error(`--max-ticket-overlap must be between 0 and 1, got "${String(parsed.values["max-ticket-overlap"])}"`);
  }

  const fixtureSelector = (typeof parsed.values.fixture === "string" ? parsed.values.fixture : "all").trim() || "all";
  const strictLeakage = Boolean(parsed.values["strict-leakage"]);
  const out = typeof parsed.values.out === "string" ? parsed.values.out.trim() || undefined : undefined;

  if (typeof parsed.values.verify === "string" && parsed.values.verify.trim()) {
    return {
      mode: "verify",
      manifestPath: parsed.values.verify.trim(),
      fixtureSelector,
      maxTicketOverlap,
      strictLeakage,
      format,
      out,
    };
  }

  const rawStratify = (typeof parsed.values.stratify === "string" ? parsed.values.stratify : "combined")
    .trim()
    .toLowerCase();
  if (rawStratify !== "persona" && rawStratify !== "tag" && rawStratify !== "trap" && rawStratify !== "combined") {
    throw new Error(`unknown --stratify "${rawStratify}" (expected: persona, tag, trap, combined)`);
  }

  const rawSplit = (typeof parsed.values.split === "string" ? parsed.values.split : "holdout")
    .trim()
    .toLowerCase();
  if (rawSplit !== "dev" && rawSplit !== "holdout") {
    throw new Error(`unknown --split "${rawSplit}" (expected: dev, holdout)`);
  }

  const holdoutRatio = Number(parsed.values["holdout-ratio"] ?? "0.34");
  if (!Number.isFinite(holdoutRatio) || holdoutRatio <= 0 || holdoutRatio >= 1) {
    throw new Error(`--holdout-ratio must be strictly between 0 and 1, got "${String(parsed.values["holdout-ratio"])}"`);
  }

  let holdoutCount: number | undefined;
  if (typeof parsed.values["holdout-count"] === "string" && parsed.values["holdout-count"].trim()) {
    const val = Number(parsed.values["holdout-count"].trim());
    if (!Number.isSafeInteger(val) || val < 0) {
      throw new Error(`--holdout-count must be a non-negative integer, got "${parsed.values["holdout-count"]}"`);
    }
    holdoutCount = val;
  }

  return {
    mode: "split",
    fixtureSelector,
    tags: normalizeTags(parsed.values.tag as string[] | undefined),
    filter: typeof parsed.values.filter === "string" ? parsed.values.filter.trim() || undefined : undefined,
    stratifyBy: rawStratify,
    seed: (typeof parsed.values.seed === "string" ? parsed.values.seed : "42").trim() || "42",
    holdoutRatio,
    holdoutCount,
    maxTicketOverlap,
    strictLeakage,
    splitSelection: rawSplit,
    format,
    out,
    devOut: typeof parsed.values["dev-out"] === "string" ? parsed.values["dev-out"].trim() || undefined : undefined,
    holdoutOut:
      typeof parsed.values["holdout-out"] === "string" ? parsed.values["holdout-out"].trim() || undefined : undefined,
  };
}

export function runSplitSuiteCli(
  argv: string[],
  opts: { cwd?: string; testDir?: string } = {},
): number {
  let cli: ParsedSplitSuiteCli;
  try {
    cli = parseSplitSuiteArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return SPLIT_SUITE_EXIT.USAGE_ERROR;
  }

  if (cli.mode === "help") {
    console.log(SPLIT_SUITE_USAGE);
    return SPLIT_SUITE_EXIT.OK;
  }

  const cwd = opts.cwd ?? process.cwd();
  const testDir = opts.testDir ?? DEFAULT_TEST_DIR;

  if (cli.mode === "verify") {
    try {
      const manifestPath = resolve(cwd, cli.manifestPath);
      if (!existsSync(manifestPath)) {
        throw new Error(`split manifest not found: ${manifestPath}`);
      }
      const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as SplitManifest;
      if (!parsed || !Array.isArray(parsed.dev) || !Array.isArray(parsed.holdout)) {
        throw new Error(`${manifestPath}: invalid split manifest (missing dev/holdout arrays)`);
      }
      const liveFixtures = resolveFixtures(cli.fixtureSelector, testDir, cwd);
      const verification = verifySplitLeakage(parsed.dev, parsed.holdout, {
        maxTicketOverlap: cli.maxTicketOverlap,
        strictLeakage: cli.strictLeakage,
        liveFixtures,
      });
      const updated: SplitManifest = {
        ...parsed,
        summary: {
          ...parsed.summary,
          leakageFree: verification.ok,
          leakageErrors: verification.errors,
          leakageWarnings: verification.warnings,
        },
        leakage: verification,
      };
      const rendered =
        cli.format === "json"
          ? JSON.stringify(updated, null, 2)
          : cli.format === "markdown"
            ? formatSplitManifestMarkdown(updated)
            : cli.format === "selector"
              ? updated.holdoutSelector
              : formatSplitManifestText(updated);
      if (cli.out) {
        const outPath = resolve(cwd, cli.out);
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, `${rendered}\n`, "utf8");
      } else {
        console.log(rendered);
      }
      return verification.ok ? SPLIT_SUITE_EXIT.OK : SPLIT_SUITE_EXIT.LEAKAGE_FAIL;
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return SPLIT_SUITE_EXIT.USAGE_ERROR;
    }
  }

  let manifest: SplitManifest;
  try {
    const discovered = resolveFixtures(cli.fixtureSelector, testDir, cwd);
    const selected = selectFixtures(discovered, {
      tags: cli.tags,
      filter: cli.filter,
    });
    if (selected.length === 0) {
      throw new Error("no fixtures matched the provided --fixture/--tag/--filter criteria");
    }
    manifest = splitFixtureSuite(selected, {
      seed: cli.seed,
      stratifyBy: cli.stratifyBy,
      holdoutRatio: cli.holdoutRatio,
      holdoutCount: cli.holdoutCount,
      maxTicketOverlap: cli.maxTicketOverlap,
      strictLeakage: cli.strictLeakage,
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return SPLIT_SUITE_EXIT.USAGE_ERROR;
  }

  if (cli.devOut) {
    const devPath = resolve(cwd, cli.devOut);
    mkdirSync(dirname(devPath), { recursive: true });
    writeFileSync(
      devPath,
      `${JSON.stringify({ schemaVersion: 1, split: "dev", seed: manifest.seed, selector: manifest.devSelector, fixtures: manifest.dev }, null, 2)}\n`,
      "utf8",
    );
  }
  if (cli.holdoutOut) {
    const holdoutPath = resolve(cwd, cli.holdoutOut);
    mkdirSync(dirname(holdoutPath), { recursive: true });
    writeFileSync(
      holdoutPath,
      `${JSON.stringify({ schemaVersion: 1, split: "holdout", seed: manifest.seed, selector: manifest.holdoutSelector, fixtures: manifest.holdout }, null, 2)}\n`,
      "utf8",
    );
  }

  const rendered =
    cli.format === "json"
      ? JSON.stringify(manifest, null, 2)
      : cli.format === "markdown"
        ? formatSplitManifestMarkdown(manifest)
        : cli.format === "selector"
          ? cli.splitSelection === "dev"
            ? manifest.devSelector
            : manifest.holdoutSelector
          : formatSplitManifestText(manifest);

  if (cli.out) {
    const outPath = resolve(cwd, cli.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${rendered}\n`, "utf8");
  } else {
    console.log(rendered);
  }

  return manifest.leakage.ok ? SPLIT_SUITE_EXIT.OK : SPLIT_SUITE_EXIT.LEAKAGE_FAIL;
}

if (import.meta.main) {
  process.exit(runSplitSuiteCli(Bun.argv.slice(2)));
}
