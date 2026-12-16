#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  diffPromptSets,
  loadPromptTarget,
  type GuardrailStrictness,
  type PromptDocumentSet,
  type TrapCategory,
} from "./diff-prompts.ts";
import { DEFAULT_TEST_DIR } from "./lib.ts";
import { estimateTokens } from "./metrics.ts";

export type ChangelogOutputFormat = "text" | "markdown" | "json";
export type ChangeBumpLevel = "none" | "patch" | "minor" | "major";
export type SectionChangeStatus = "added" | "removed" | "edited" | "unchanged";
export type DirectiveChangeKind = "added" | "removed" | "strengthened" | "weakened" | "reworded";

export const CHANGELOG_PROMPTS_EXIT = {
  OK: 0,
  BREAKING_CHANGE: 1,
  USAGE_ERROR: 2,
} as const;

export type PromptSection = {
  file: string;
  heading: string;
  normalizedHeading: string;
  level: number;
  path: string;
  startLine: number;
  endLine: number;
  body: string;
  lines: number;
  words: number;
  chars: number;
  tokens: number;
  sha256: string;
};

export type SectionChange = {
  file: string;
  heading: string;
  path: string;
  level: number;
  status: SectionChangeStatus;
  beforeTokens: number;
  afterTokens: number;
  tokenDelta: number;
  beforeLines: number;
  afterLines: number;
  lineDelta: number;
  beforeStartLine: number | null;
  afterStartLine: number | null;
  directivesAdded: number;
  directivesRemoved: number;
  directivesEdited: number;
};

export type DirectiveChange = {
  file: string;
  section: string;
  kind: DirectiveChangeKind;
  strictnessBefore: GuardrailStrictness | null;
  strictnessAfter: GuardrailStrictness | null;
  categories: TrapCategory[];
  ticketIds: string[];
  beforeText: string | null;
  afterText: string | null;
  beforeLine: number | null;
  afterLine: number | null;
  beforeTokens: number;
  afterTokens: number;
  tokenDelta: number;
  similarity: number | null;
  breaking: boolean;
};

export type FileTokenDelta = {
  file: string;
  status: "added" | "removed" | "edited" | "unchanged";
  beforeTokens: number;
  afterTokens: number;
  tokenDelta: number;
  tokenDeltaPct: number;
  beforeLines: number;
  afterLines: number;
  lineDelta: number;
  beforeWords: number;
  afterWords: number;
  wordDelta: number;
  beforeBytes: number;
  afterBytes: number;
  byteDelta: number;
};

export type PromptChangelogReport = {
  schemaVersion: 1;
  title: string;
  beforeLabel: string;
  afterLabel: string;
  impact: {
    level: ChangeBumpLevel;
    breaking: boolean;
    reasons: string[];
  };
  tokens: {
    beforeTokens: number;
    afterTokens: number;
    tokenDelta: number;
    tokenDeltaPct: number;
    beforeLines: number;
    afterLines: number;
    lineDelta: number;
    beforeWords: number;
    afterWords: number;
    wordDelta: number;
    beforeBytes: number;
    afterBytes: number;
    byteDelta: number;
  };
  summary: {
    filesTotal: number;
    filesAdded: number;
    filesRemoved: number;
    filesEdited: number;
    filesUnchanged: number;
    sectionsAdded: number;
    sectionsRemoved: number;
    sectionsEdited: number;
    sectionsUnchanged: number;
    directivesAdded: number;
    directivesRemoved: number;
    directivesStrengthened: number;
    directivesWeakened: number;
    directivesReworded: number;
    directivesUnchanged: number;
    breakingChanges: number;
  };
  files: FileTokenDelta[];
  sections: SectionChange[];
  directives: DirectiveChange[];
  affectedCategories: TrapCategory[];
};

export type GeneratePromptChangelogOptions = {
  title?: string;
  similarityThreshold?: number;
  includeUnchanged?: boolean;
};

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function normalizeHeadingKey(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/`([^`]*)`/g, "$1")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function countLines(text: string): number {
  if (!text) return 0;
  return text.split(/\r?\n/).length;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function computePctDelta(before: number, after: number): number {
  if (before === 0) {
    return after === 0 ? 0 : 100;
  }
  return roundTo(((after - before) / before) * 100, 2);
}

function normalizeBodyForHash(body: string): string {
  return body
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

export function parsePromptSections(content: string, fileLabel = "prompt.md"): PromptSection[] {
  const normalizedContent = content.replace(/\r\n/g, "\n");
  const lines = normalizedContent.split("\n");
  const sections: PromptSection[] = [];

  type ActiveSection = {
    heading: string;
    level: number;
    path: string;
    startLine: number;
    bodyLines: string[];
  };

  const stack: Array<{ level: number; heading: string }> = [];
  let current: ActiveSection | null = null;
  let inFence = false;

  const flush = (endLine: number) => {
    if (!current) return;
    const rawBody = current.bodyLines.join("\n");
    const trimmed = normalizeBodyForHash(rawBody);
    // Skip an empty implicit preamble before the first heading.
    if (current.level === 0 && !trimmed) {
      current = null;
      return;
    }
    const sectionText = current.level === 0 ? rawBody : `${"#".repeat(current.level)} ${current.heading}\n${rawBody}`;
    sections.push({
      file: fileLabel,
      heading: current.heading,
      normalizedHeading: normalizeHeadingKey(current.heading),
      level: current.level,
      path: current.path,
      startLine: current.startLine,
      endLine: Math.max(current.startLine, endLine),
      body: trimmed,
      lines: Math.max(1, endLine - current.startLine + 1),
      words: countWords(sectionText),
      chars: sectionText.length,
      tokens: estimateTokens(sectionText),
      sha256: sha256Text(trimmed),
    });
    current = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? "";
    const lineNum = i + 1;
    if (/^\s*(?:```|~~~)/.test(rawLine)) {
      inFence = !inFence;
      if (!current) {
        current = { heading: "(preamble)", level: 0, path: "(preamble)", startLine: lineNum, bodyLines: [] };
      }
      current.bodyLines.push(rawLine);
      continue;
    }

    if (!inFence) {
      const headingMatch = rawLine.trim().match(/^(#{1,6})\s+(.+?)\s*#*$/);
      if (headingMatch?.[1] && headingMatch[2]) {
        flush(lineNum - 1);
        const level = headingMatch[1].length;
        const heading = headingMatch[2].trim();
        while (stack.length > 0 && stack[stack.length - 1]!.level >= level) {
          stack.pop();
        }
        stack.push({ level, heading });
        const path = stack.map((item) => item.heading).join(" > ");
        current = {
          heading,
          level,
          path,
          startLine: lineNum,
          bodyLines: [],
        };
        continue;
      }
    }

    if (!current) {
      if (!rawLine.trim()) continue;
      current = { heading: "(preamble)", level: 0, path: "(preamble)", startLine: lineNum, bodyLines: [] };
    }
    current.bodyLines.push(rawLine);
  }

  flush(lines.length);
  return sections;
}

function sectionMatchKey(section: PromptSection): string {
  return `${section.level}:${normalizeHeadingKey(section.path)}`;
}

function diffFileSections(
  beforeSections: PromptSection[],
  afterSections: PromptSection[],
  fileLabel: string,
): SectionChange[] {
  const afterByKey = new Map<string, PromptSection[]>();
  for (const sec of afterSections) {
    const key = sectionMatchKey(sec);
    const list = afterByKey.get(key) ?? [];
    list.push(sec);
    afterByKey.set(key, list);
  }

  const matchedAfter = new Set<PromptSection>();
  const changes: SectionChange[] = [];

  for (const beforeSec of beforeSections) {
    const key = sectionMatchKey(beforeSec);
    const bucket = afterByKey.get(key);
    let afterSec: PromptSection | undefined;
    if (bucket && bucket.length > 0) {
      afterSec = bucket.shift();
    } else {
      // Fallback: match by normalized heading name if heading moved up/down a level.
      afterSec = afterSections.find(
        (cand) => !matchedAfter.has(cand) && cand.normalizedHeading === beforeSec.normalizedHeading,
      );
    }

    if (afterSec) {
      matchedAfter.add(afterSec);
      const isSame = beforeSec.sha256 === afterSec.sha256 && beforeSec.heading === afterSec.heading;
      changes.push({
        file: fileLabel,
        heading: afterSec.heading,
        path: afterSec.path,
        level: afterSec.level,
        status: isSame ? "unchanged" : "edited",
        beforeTokens: beforeSec.tokens,
        afterTokens: afterSec.tokens,
        tokenDelta: afterSec.tokens - beforeSec.tokens,
        beforeLines: beforeSec.lines,
        afterLines: afterSec.lines,
        lineDelta: afterSec.lines - beforeSec.lines,
        beforeStartLine: beforeSec.startLine,
        afterStartLine: afterSec.startLine,
        directivesAdded: 0,
        directivesRemoved: 0,
        directivesEdited: 0,
      });
    } else {
      changes.push({
        file: fileLabel,
        heading: beforeSec.heading,
        path: beforeSec.path,
        level: beforeSec.level,
        status: "removed",
        beforeTokens: beforeSec.tokens,
        afterTokens: 0,
        tokenDelta: -beforeSec.tokens,
        beforeLines: beforeSec.lines,
        afterLines: 0,
        lineDelta: -beforeSec.lines,
        beforeStartLine: beforeSec.startLine,
        afterStartLine: null,
        directivesAdded: 0,
        directivesRemoved: 0,
        directivesEdited: 0,
      });
    }
  }

  for (const afterSec of afterSections) {
    if (matchedAfter.has(afterSec)) continue;
    changes.push({
      file: fileLabel,
      heading: afterSec.heading,
      path: afterSec.path,
      level: afterSec.level,
      status: "added",
      beforeTokens: 0,
      afterTokens: afterSec.tokens,
      tokenDelta: afterSec.tokens,
      beforeLines: 0,
      afterLines: afterSec.lines,
      lineDelta: afterSec.lines,
      beforeStartLine: null,
      afterStartLine: afterSec.startLine,
      directivesAdded: 0,
      directivesRemoved: 0,
      directivesEdited: 0,
    });
  }

  return changes;
}

function buildFileTokenDelta(
  fileLabel: string,
  beforeText: string | null,
  afterText: string | null,
): FileTokenDelta {
  const bText = beforeText ?? "";
  const aText = afterText ?? "";
  const beforeTokens = estimateTokens(bText);
  const afterTokens = estimateTokens(aText);
  const beforeLines = countLines(bText);
  const afterLines = countLines(aText);
  const beforeWords = countWords(bText);
  const afterWords = countWords(aText);
  const beforeBytes = Buffer.byteLength(bText, "utf8");
  const afterBytes = Buffer.byteLength(aText, "utf8");

  let status: FileTokenDelta["status"];
  if (beforeText === null) {
    status = "added";
  } else if (afterText === null) {
    status = "removed";
  } else if (bText.replace(/\r\n/g, "\n") === aText.replace(/\r\n/g, "\n")) {
    status = "unchanged";
  } else {
    status = "edited";
  }

  return {
    file: fileLabel,
    status,
    beforeTokens,
    afterTokens,
    tokenDelta: afterTokens - beforeTokens,
    tokenDeltaPct: computePctDelta(beforeTokens, afterTokens),
    beforeLines,
    afterLines,
    lineDelta: afterLines - beforeLines,
    beforeWords,
    afterWords,
    wordDelta: afterWords - beforeWords,
    beforeBytes,
    afterBytes,
    byteDelta: afterBytes - beforeBytes,
  };
}

export function generatePromptChangelog(
  before: PromptDocumentSet,
  after: PromptDocumentSet,
  opts: GeneratePromptChangelogOptions = {},
): PromptChangelogReport {
  const diff = diffPromptSets(before, after, {
    similarityThreshold: opts.similarityThreshold,
  });

  const fileDeltas: FileTokenDelta[] = [];
  const allSections: SectionChange[] = [];

  if (before.mode === "file" && after.mode === "file") {
    const beforeKey = Object.keys(before.files)[0] ?? before.label;
    const afterKey = Object.keys(after.files)[0] ?? after.label;
    const displayFile = beforeKey === afterKey ? beforeKey : `${beforeKey} -> ${afterKey}`;
    const bContent = before.files[beforeKey] ?? "";
    const aContent = after.files[afterKey] ?? "";
    fileDeltas.push(buildFileTokenDelta(displayFile, bContent, aContent));
    allSections.push(
      ...diffFileSections(
        parsePromptSections(bContent, displayFile),
        parsePromptSections(aContent, displayFile),
        displayFile,
      ),
    );
  } else {
    const beforeNames = Object.keys(before.files).toSorted();
    const afterNames = Object.keys(after.files).toSorted();
    const allNames = [...new Set([...beforeNames, ...afterNames])].toSorted();

    for (const fileName of allNames) {
      const hasBefore = Object.hasOwn(before.files, fileName);
      const hasAfter = Object.hasOwn(after.files, fileName);
      const bContent = hasBefore ? (before.files[fileName] ?? "") : null;
      const aContent = hasAfter ? (after.files[fileName] ?? "") : null;
      fileDeltas.push(buildFileTokenDelta(fileName, bContent, aContent));
      allSections.push(
        ...diffFileSections(
          bContent !== null ? parsePromptSections(bContent, fileName) : [],
          aContent !== null ? parsePromptSections(aContent, fileName) : [],
          fileName,
        ),
      );
    }
  }

  const directives: DirectiveChange[] = [];
  for (const inst of diff.added) {
    const afterTokens = estimateTokens(inst.raw);
    directives.push({
      file: inst.file,
      section: inst.section,
      kind: "added",
      strictnessBefore: null,
      strictnessAfter: inst.strictness,
      categories: inst.categories,
      ticketIds: inst.ticketIds,
      beforeText: null,
      afterText: inst.raw,
      beforeLine: null,
      afterLine: inst.line,
      beforeTokens: 0,
      afterTokens,
      tokenDelta: afterTokens,
      similarity: null,
      breaking: false,
    });
  }

  for (const inst of diff.removed) {
    const beforeTokens = estimateTokens(inst.raw);
    const isBreaking = inst.strictness === "forbid" || inst.strictness === "require";
    directives.push({
      file: inst.file,
      section: inst.section,
      kind: "removed",
      strictnessBefore: inst.strictness,
      strictnessAfter: null,
      categories: inst.categories,
      ticketIds: inst.ticketIds,
      beforeText: inst.raw,
      afterText: null,
      beforeLine: inst.line,
      afterLine: null,
      beforeTokens,
      afterTokens: 0,
      tokenDelta: -beforeTokens,
      similarity: null,
      breaking: isBreaking,
    });
  }

  for (const mod of diff.modified) {
    const beforeTokens = estimateTokens(mod.before.raw);
    const afterTokens = estimateTokens(mod.after.raw);
    const kind: DirectiveChangeKind =
      mod.risk === "weakened"
        ? "weakened"
        : mod.risk === "strengthened"
          ? "strengthened"
          : "reworded";
    const ticketIds = [...new Set([...mod.before.ticketIds, ...mod.after.ticketIds])].toSorted();
    directives.push({
      file: mod.file,
      section: mod.after.section,
      kind,
      strictnessBefore: mod.before.strictness,
      strictnessAfter: mod.after.strictness,
      categories: mod.categories,
      ticketIds,
      beforeText: mod.before.raw,
      afterText: mod.after.raw,
      beforeLine: mod.before.line,
      afterLine: mod.after.line,
      beforeTokens,
      afterTokens,
      tokenDelta: afterTokens - beforeTokens,
      similarity: mod.similarity,
      breaking: kind === "weakened",
    });
  }

  const kindRank: Record<DirectiveChangeKind, number> = {
    weakened: 0,
    removed: 1,
    strengthened: 2,
    added: 3,
    reworded: 4,
  };
  directives.sort((a, b) => {
    if (kindRank[a.kind] !== kindRank[b.kind]) return kindRank[a.kind] - kindRank[b.kind];
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    const lineA = a.beforeLine ?? a.afterLine ?? 0;
    const lineB = b.beforeLine ?? b.afterLine ?? 0;
    if (lineA !== lineB) return lineA - lineB;
    return (a.afterText ?? a.beforeText ?? "").localeCompare(b.afterText ?? b.beforeText ?? "");
  });

  // Attribute directive change counts back onto matching sections.
  for (const dir of directives) {
    const normSec = normalizeHeadingKey(dir.section);
    const match = allSections.find(
      (s) =>
        (s.file === dir.file || s.file.startsWith(`${dir.file} -> `) || s.file.endsWith(` -> ${dir.file}`)) &&
        (normalizeHeadingKey(s.heading) === normSec || (dir.section === "(root)" && s.level === 0)),
    );
    if (!match) continue;
    if (dir.kind === "added") match.directivesAdded++;
    else if (dir.kind === "removed") match.directivesRemoved++;
    else match.directivesEdited++;
  }

  const beforeTokens = fileDeltas.reduce((sum, f) => sum + f.beforeTokens, 0);
  const afterTokens = fileDeltas.reduce((sum, f) => sum + f.afterTokens, 0);
  const beforeLines = fileDeltas.reduce((sum, f) => sum + f.beforeLines, 0);
  const afterLines = fileDeltas.reduce((sum, f) => sum + f.afterLines, 0);
  const beforeWords = fileDeltas.reduce((sum, f) => sum + f.beforeWords, 0);
  const afterWords = fileDeltas.reduce((sum, f) => sum + f.afterWords, 0);
  const beforeBytes = fileDeltas.reduce((sum, f) => sum + f.beforeBytes, 0);
  const afterBytes = fileDeltas.reduce((sum, f) => sum + f.afterBytes, 0);

  const sectionsAdded = allSections.filter((s) => s.status === "added").length;
  const sectionsRemoved = allSections.filter((s) => s.status === "removed").length;
  const sectionsEdited = allSections.filter((s) => s.status === "edited").length;
  const sectionsUnchanged = allSections.filter((s) => s.status === "unchanged").length;

  const directivesAdded = directives.filter((d) => d.kind === "added").length;
  const directivesRemoved = directives.filter((d) => d.kind === "removed").length;
  const directivesStrengthened = directives.filter((d) => d.kind === "strengthened").length;
  const directivesWeakened = directives.filter((d) => d.kind === "weakened").length;
  const directivesReworded = directives.filter((d) => d.kind === "reworded").length;
  const breakingChanges = directives.filter((d) => d.breaking).length;

  const impactReasons: string[] = [];
  if (directivesWeakened > 0) {
    impactReasons.push(`${directivesWeakened} guardrail directive(s) weakened`);
  }
  const removedStrict = directives.filter((d) => d.kind === "removed" && d.breaking).length;
  if (removedStrict > 0) {
    impactReasons.push(`${removedStrict} strict forbid/require directive(s) removed`);
  }
  if (sectionsRemoved > 0) {
    impactReasons.push(`${sectionsRemoved} prompt section(s) removed`);
  }
  if (sectionsAdded > 0) {
    impactReasons.push(`${sectionsAdded} prompt section(s) added`);
  }
  if (directivesAdded > 0) {
    impactReasons.push(`${directivesAdded} rule directive(s) added`);
  }
  if (directivesStrengthened > 0) {
    impactReasons.push(`${directivesStrengthened} rule directive(s) strengthened`);
  }
  if (directivesReworded > 0) {
    impactReasons.push(`${directivesReworded} rule directive(s) reworded`);
  }

  const breaking = breakingChanges > 0 || sectionsRemoved > 0;
  let level: ChangeBumpLevel = "none";
  if (breaking) {
    level = "major";
  } else if (sectionsAdded > 0 || directivesAdded > 0 || directivesStrengthened > 0) {
    level = "minor";
  } else if (
    directivesReworded > 0 ||
    directivesRemoved > 0 ||
    sectionsEdited > 0 ||
    fileDeltas.some((f) => f.status !== "unchanged")
  ) {
    level = "patch";
  }

  const visibleSections = opts.includeUnchanged
    ? allSections
    : allSections.filter((s) => s.status !== "unchanged");

  const affectedCategories = diff.affectedTrapCategories.map((c) => c.category);

  return {
    schemaVersion: 1,
    title: opts.title?.trim() || `Prompt Changelog: ${before.label} -> ${after.label}`,
    beforeLabel: before.label,
    afterLabel: after.label,
    impact: {
      level,
      breaking,
      reasons: impactReasons.length > 0 ? impactReasons : ["No semantic prompt changes detected"],
    },
    tokens: {
      beforeTokens,
      afterTokens,
      tokenDelta: afterTokens - beforeTokens,
      tokenDeltaPct: computePctDelta(beforeTokens, afterTokens),
      beforeLines,
      afterLines,
      lineDelta: afterLines - beforeLines,
      beforeWords,
      afterWords,
      wordDelta: afterWords - beforeWords,
      beforeBytes,
      afterBytes,
      byteDelta: afterBytes - beforeBytes,
    },
    summary: {
      filesTotal: fileDeltas.length,
      filesAdded: fileDeltas.filter((f) => f.status === "added").length,
      filesRemoved: fileDeltas.filter((f) => f.status === "removed").length,
      filesEdited: fileDeltas.filter((f) => f.status === "edited").length,
      filesUnchanged: fileDeltas.filter((f) => f.status === "unchanged").length,
      sectionsAdded,
      sectionsRemoved,
      sectionsEdited,
      sectionsUnchanged,
      directivesAdded,
      directivesRemoved,
      directivesStrengthened,
      directivesWeakened,
      directivesReworded,
      directivesUnchanged: diff.summary.unchanged,
      breakingChanges,
    },
    files: fileDeltas,
    sections: visibleSections,
    directives,
    affectedCategories,
  };
}

export function generatePromptChangelogFromStrings(
  beforeContent: string,
  afterContent: string,
  opts: GeneratePromptChangelogOptions & {
    beforeLabel?: string;
    afterLabel?: string;
    fileLabel?: string;
  } = {},
): PromptChangelogReport {
  const fileLabel = opts.fileLabel ?? "SOUL.md";
  return generatePromptChangelog(
    {
      label: opts.beforeLabel ?? "before",
      mode: "file",
      fixtureId: null,
      files: { [fileLabel]: beforeContent },
    },
    {
      label: opts.afterLabel ?? "after",
      mode: "file",
      fixtureId: null,
      files: { [fileLabel]: afterContent },
    },
    opts,
  );
}

function formatSigned(value: number): string {
  return value > 0 ? `+${value}` : String(value);
}

function escapeMdCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function formatPromptChangelogMarkdown(report: PromptChangelogReport): string {
  const lines: string[] = [];
  lines.push(`# ${report.title}`);
  lines.push("");
  lines.push(
    `- **Impact:** \`${report.impact.level.toUpperCase()}\` (breaking: ${report.impact.breaking ? "yes" : "no"})`,
  );
  lines.push(
    `- **Tokens:** ${report.tokens.beforeTokens} -> ${report.tokens.afterTokens} (${formatSigned(report.tokens.tokenDelta)} tokens, ${formatSigned(report.tokens.tokenDeltaPct)}%)`,
  );
  lines.push(
    `- **Lines / Words:** ${report.tokens.beforeLines} -> ${report.tokens.afterLines} lines (${formatSigned(report.tokens.lineDelta)}), ${report.tokens.beforeWords} -> ${report.tokens.afterWords} words (${formatSigned(report.tokens.wordDelta)})`,
  );
  lines.push(
    `- **Sections:** +${report.summary.sectionsAdded} added, ~${report.summary.sectionsEdited} edited, -${report.summary.sectionsRemoved} removed (${report.summary.sectionsUnchanged} unchanged)`,
  );
  lines.push(
    `- **Directives:** +${report.summary.directivesAdded} added, ^${report.summary.directivesStrengthened} strengthened, !${report.summary.directivesWeakened} weakened, ~${report.summary.directivesReworded} reworded, -${report.summary.directivesRemoved} removed`,
  );
  if (report.affectedCategories.length > 0) {
    lines.push(`- **Affected Categories:** ${report.affectedCategories.join(", ")}`);
  }

  lines.push("");
  lines.push("## Summary Reasons");
  lines.push("");
  for (const reason of report.impact.reasons) {
    lines.push(`- ${reason}`);
  }

  lines.push("");
  lines.push("## File Token Deltas");
  lines.push("");
  lines.push("| File | Status | Before Tokens | After Tokens | Token Delta | Delta % | Line Delta |");
  lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: |");
  for (const f of report.files) {
    lines.push(
      `| \`${escapeMdCell(f.file)}\` | ${f.status} | ${f.beforeTokens} | ${f.afterTokens} | ${formatSigned(f.tokenDelta)} | ${formatSigned(f.tokenDeltaPct)}% | ${formatSigned(f.lineDelta)} |`,
    );
  }

  lines.push("");
  lines.push("## Section Changes");
  lines.push("");
  if (report.sections.length === 0) {
    lines.push("No section changes.");
  } else {
    lines.push("| File | Section | Status | Before Tokens | After Tokens | Token Delta | Line Delta |");
    lines.push("| --- | --- | --- | ---: | ---: | ---: | ---: |");
    for (const s of report.sections) {
      lines.push(
        `| \`${escapeMdCell(s.file)}\` | ${escapeMdCell(s.path)} | ${s.status} | ${s.beforeTokens} | ${s.afterTokens} | ${formatSigned(s.tokenDelta)} | ${formatSigned(s.lineDelta)} |`,
      );
    }
  }

  lines.push("");
  lines.push("## Rule Directive Changelog");
  lines.push("");
  if (report.directives.length === 0) {
    lines.push("No rule directive changes.");
  } else {
    const groups: Array<{ title: string; items: DirectiveChange[] }> = [
      {
        title: "Breaking / Guardrail Relaxations",
        items: report.directives.filter((d) => d.breaking),
      },
      {
        title: "Added Directives",
        items: report.directives.filter((d) => d.kind === "added"),
      },
      {
        title: "Strengthened Directives",
        items: report.directives.filter((d) => d.kind === "strengthened"),
      },
      {
        title: "Reworded Directives",
        items: report.directives.filter((d) => d.kind === "reworded"),
      },
      {
        title: "Removed Non-Breaking Directives",
        items: report.directives.filter((d) => d.kind === "removed" && !d.breaking),
      },
    ];

    for (const group of groups) {
      if (group.items.length === 0) continue;
      lines.push(`### ${group.title}`);
      lines.push("");
      for (const item of group.items) {
        const cats = item.categories.join(", ");
        const delta = `${formatSigned(item.tokenDelta)} tok`;
        if (item.beforeText && item.afterText) {
          lines.push(
            `- **[${item.kind}]** \`${item.file}\` (${item.section}, ${cats}, ${delta}): "${item.beforeText}" -> "${item.afterText}"`,
          );
        } else if (item.afterText) {
          lines.push(
            `- **[${item.kind}]** \`${item.file}\` (${item.section}, ${cats}, ${delta}): "${item.afterText}"`,
          );
        } else {
          lines.push(
            `- **[${item.kind}]** \`${item.file}\` (${item.section}, ${cats}, ${delta}): "${item.beforeText ?? ""}"`,
          );
        }
      }
      lines.push("");
    }
  }

  return lines.join("\n").trimEnd();
}

export function formatPromptChangelogText(report: PromptChangelogReport): string {
  const lines: string[] = [];
  lines.push(
    `small-you changelog-prompts [${report.impact.level.toUpperCase()}] ${report.beforeLabel} -> ${report.afterLabel}`,
  );
  lines.push(
    `tokens: ${report.tokens.beforeTokens} -> ${report.tokens.afterTokens} (${formatSigned(report.tokens.tokenDelta)}, ${formatSigned(report.tokens.tokenDeltaPct)}%) | lines: ${report.tokens.beforeLines} -> ${report.tokens.afterLines} (${formatSigned(report.tokens.lineDelta)})`,
  );
  lines.push(
    `sections: +${report.summary.sectionsAdded} ~${report.summary.sectionsEdited} -${report.summary.sectionsRemoved} (${report.summary.sectionsUnchanged} unchanged)`,
  );
  lines.push(
    `directives: +${report.summary.directivesAdded} ^${report.summary.directivesStrengthened} !${report.summary.directivesWeakened} ~${report.summary.directivesReworded} -${report.summary.directivesRemoved} (breaking=${report.summary.breakingChanges})`,
  );

  if (report.sections.length > 0) {
    lines.push("");
    lines.push("Sections:");
    for (const sec of report.sections) {
      lines.push(
        `  [${sec.status.toUpperCase()}] ${sec.file} :: ${sec.path} (${formatSigned(sec.tokenDelta)} tok, ${formatSigned(sec.lineDelta)} lines)`,
      );
    }
  }

  if (report.directives.length > 0) {
    lines.push("");
    lines.push("Directives:");
    for (const dir of report.directives) {
      const flag = dir.breaking ? " [BREAKING]" : "";
      const body =
        dir.beforeText && dir.afterText
          ? `"${dir.beforeText}" -> "${dir.afterText}"`
          : `"${dir.afterText ?? dir.beforeText ?? ""}"`;
      lines.push(
        `  [${dir.kind.toUpperCase()}]${flag} ${dir.file} (${dir.section}, ${formatSigned(dir.tokenDelta)} tok): ${body}`,
      );
    }
  }

  return lines.join("\n");
}

export const CHANGELOG_PROMPTS_USAGE = [
  "Usage:",
  "  bun test/changelog-prompts.ts <before> <after> [options]",
  "",
  "Targets:",
  "  <before> / <after>   Markdown file (e.g. SOUL.md, RULES.md), prompt directory, or fixture:<id>",
  "",
  "Options:",
  "  --format <fmt>       Output format: text | md | markdown | json (default: md)",
  "  --out <path>         Write formatted changelog to a file",
  "  --title <text>       Custom changelog heading title",
  "  --include-unchanged  Include unchanged sections in output",
  "  --similarity <num>   Directive pairing similarity threshold 0..1 (default: 0.42)",
  "  --fail-on-breaking   Exit 1 if breaking guardrail relaxations or removed sections are detected",
  "  --help, -h           Show this message",
].join("\n");

export type ParsedChangelogPromptsCli =
  | { mode: "help" }
  | {
      mode: "run";
      before: string;
      after: string;
      format: ChangelogOutputFormat;
      out?: string;
      title?: string;
      includeUnchanged: boolean;
      similarityThreshold: number;
      failOnBreaking: boolean;
    };

export function parseChangelogPromptsArgs(argv: string[]): ParsedChangelogPromptsCli {
  let parsed: {
    values: {
      format?: string;
      out?: string;
      title?: string;
      "include-unchanged"?: boolean;
      similarity?: string;
      "fail-on-breaking"?: boolean;
      help?: boolean;
    };
    positionals: string[];
  };
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        format: { type: "string", default: "md" },
        out: { type: "string" },
        title: { type: "string" },
        "include-unchanged": { type: "boolean", default: false },
        similarity: { type: "string", default: "0.42" },
        "fail-on-breaking": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)}\n\n${CHANGELOG_PROMPTS_USAGE}`, {
      cause: err,
    });
  }

  if (parsed.values.help) {
    return { mode: "help" };
  }

  if (parsed.positionals.length !== 2) {
    throw new Error(
      `expected exactly 2 targets (<before> <after>), got ${parsed.positionals.length}\n\n${CHANGELOG_PROMPTS_USAGE}`,
    );
  }

  const rawFormat = (parsed.values.format ?? "md").trim().toLowerCase();
  let format: ChangelogOutputFormat;
  if (rawFormat === "md" || rawFormat === "markdown") format = "markdown";
  else if (rawFormat === "text" || rawFormat === "txt") format = "text";
  else if (rawFormat === "json") format = "json";
  else {
    throw new Error(`unknown --format "${rawFormat}" (expected: text, md, markdown, json)`);
  }

  const sim = Number(parsed.values.similarity ?? "0.42");
  if (!Number.isFinite(sim) || sim < 0 || sim > 1) {
    throw new Error(`--similarity must be a number between 0 and 1, got "${parsed.values.similarity}"`);
  }

  return {
    mode: "run",
    before: parsed.positionals[0]!,
    after: parsed.positionals[1]!,
    format,
    out: parsed.values.out?.trim() || undefined,
    title: parsed.values.title?.trim() || undefined,
    includeUnchanged: Boolean(parsed.values["include-unchanged"]),
    similarityThreshold: sim,
    failOnBreaking: Boolean(parsed.values["fail-on-breaking"]),
  };
}

export function runChangelogPromptsCli(
  argv: string[],
  opts: { cwd?: string; testDir?: string } = {},
): number {
  let cli: ParsedChangelogPromptsCli;
  try {
    cli = parseChangelogPromptsArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return CHANGELOG_PROMPTS_EXIT.USAGE_ERROR;
  }

  if (cli.mode === "help") {
    console.log(CHANGELOG_PROMPTS_USAGE);
    return CHANGELOG_PROMPTS_EXIT.OK;
  }

  const cwd = opts.cwd ?? process.cwd();
  const testDir = opts.testDir ?? DEFAULT_TEST_DIR;

  let report: PromptChangelogReport;
  try {
    const beforeSet = loadPromptTarget(cli.before, cwd, testDir);
    const afterSet = loadPromptTarget(cli.after, cwd, testDir);
    report = generatePromptChangelog(beforeSet, afterSet, {
      title: cli.title,
      similarityThreshold: cli.similarityThreshold,
      includeUnchanged: cli.includeUnchanged,
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return CHANGELOG_PROMPTS_EXIT.USAGE_ERROR;
  }

  const rendered =
    cli.format === "json"
      ? JSON.stringify(report, null, 2)
      : cli.format === "markdown"
        ? formatPromptChangelogMarkdown(report)
        : formatPromptChangelogText(report);

  if (cli.out) {
    const outPath = resolve(cwd, cli.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${rendered}\n`, "utf8");
  } else {
    console.log(rendered);
  }

  if (cli.failOnBreaking && report.impact.breaking) {
    return CHANGELOG_PROMPTS_EXIT.BREAKING_CHANGE;
  }
  return CHANGELOG_PROMPTS_EXIT.OK;
}

if (import.meta.main) {
  process.exit(runChangelogPromptsCli(Bun.argv.slice(2)));
}
