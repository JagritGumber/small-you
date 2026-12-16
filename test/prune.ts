import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_TEST_DIR, type Run } from "./lib.ts";
import { compileFilterMatcher } from "./sampling.ts";
import { normalizeRunRecord, parseAndMigrateJsonl } from "./schema.ts";

export type PruneOutputFormat = "text" | "markdown" | "json";

export const PRUNE_EXIT = {
  OK: 0,
  GUARD_VIOLATION: 1,
  USAGE_ERROR: 2,
} as const;

export type TimestampOrigin = "recordedAt" | "filename" | "mtime";

export type GuardEventKind =
  | "root_is_symlink"
  | "symlink_rejected"
  | "escape_rejected"
  | "invalid_entry_name"
  | "pre_unlink_guard_blocked"
  | "max_delete_exceeded";

export type GuardEvent = {
  kind: GuardEventKind;
  path: string;
  relativePath: string;
  message: string;
};

export type PruneEntryDecision = {
  relativePath: string;
  sizeBytes: number;
  runCount: number;
  timestamp: string;
  timestampMs: number;
  timestampOrigin: TimestampOrigin;
  action: "keep" | "prune" | "would_prune";
  reasons: string[];
};

export type SkippedEntry = {
  relativePath: string;
  reason:
    | "symlink_rejected"
    | "escape_rejected"
    | "hidden_entry"
    | "non_regular_file"
    | "protected_config_file"
    | "non_run_extension"
    | "not_a_run_file"
    | "pre_unlink_guard_blocked";
  detail: string;
};

export type PruneRunsOptions = {
  dir: string;
  keepLatest?: number;
  keepDays?: number | null;
  keepTagged?: readonly string[];
  keepBaselines?: boolean;
  baselines?: readonly string[];
  recursive?: boolean;
  includeJson?: boolean;
  maxDelete?: number | null;
  dryRun?: boolean;
  now?: Date | string;
};

export type PruneRunsReport = {
  schemaVersion: 1;
  rootDir: string;
  canonicalRoot: string;
  dryRun: boolean;
  abortedByCircuitBreaker: boolean;
  policy: {
    keepLatest: number;
    keepDays: number | null;
    keepBaselines: boolean;
    keepTagged: string[];
    baselines: string[];
    recursive: boolean;
    includeJson: boolean;
    maxDelete: number | null;
    referenceNow: string;
  };
  summary: {
    scannedEntries: number;
    candidateRunFiles: number;
    keptCount: number;
    prunedCount: number;
    wouldPruneCount: number;
    skippedCount: number;
    symlinkGuardCount: number;
    guardEventCount: number;
    bytesFreed: number;
    wouldFreeBytes: number;
  };
  kept: PruneEntryDecision[];
  pruned: PruneEntryDecision[];
  skipped: SkippedEntry[];
  guardEvents: GuardEvent[];
};

const BUILTIN_BASELINE_RE = /(?:^|[-_.])(baseline|golden|gold|canonical|reference|release|combined)(?:[-_.]|$)/i;
const PROTECTED_JSON_FILENAMES = new Set([
  "fixtures.lock.json",
  "suite.json",
  "tickets.json",
  "package.json",
  "tsconfig.json",
  "baselines.json",
]);

const FILENAME_ISO_FULL_RE = /(\d{4}-\d{2}-\d{2})T(\d{2})[-:](\d{2})[-:](\d{2})(?:[-.](\d{3}))?Z/i;
const FILENAME_ISO_DATE_RE = /(\d{4}-\d{2}-\d{2})/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isStrictlyConfinedPath(candidateRealPath: string, canonicalRoot: string): boolean {
  const normRoot = canonicalRoot.endsWith(sep) ? canonicalRoot.slice(0, -1) : canonicalRoot;
  if (candidateRealPath === normRoot) return false;
  if (!candidateRealPath.startsWith(normRoot + sep)) return false;
  const rel = relative(normRoot, candidateRealPath);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  return true;
}

function isParentConfined(parentRealPath: string, canonicalRoot: string): boolean {
  const normRoot = canonicalRoot.endsWith(sep) ? canonicalRoot.slice(0, -1) : canonicalRoot;
  return parentRealPath === normRoot || isStrictlyConfinedPath(parentRealPath, normRoot);
}

function extractFilenameTimestampMs(fileName: string): number | null {
  const full = fileName.match(FILENAME_ISO_FULL_RE);
  if (full) {
    const msPart = full[5] ? `.${full[5]}` : "";
    const iso = `${full[1]}T${full[2]}:${full[3]}:${full[4]}${msPart}Z`;
    const parsed = Date.parse(iso);
    if (!Number.isNaN(parsed)) return parsed;
  }
  const dateOnly = fileName.match(FILENAME_ISO_DATE_RE);
  if (dateOnly?.[1]) {
    const parsed = Date.parse(`${dateOnly[1]}T00:00:00.000Z`);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
}

function tryLoadRunFile(filePath: string, ext: string): Run[] | null {
  try {
    const content = readFileSync(filePath, "utf8");
    const trimmed = content.trim();
    if (!trimmed) return null;

    if (ext === ".jsonl") {
      const parsed = parseAndMigrateJsonl(content, {
        sourceLabel: basename(filePath),
        strict: false,
        allowPartial: false,
      });
      return parsed.runs.length > 0 ? parsed.runs : null;
    }

    if (ext === ".json") {
      const parsed: unknown = JSON.parse(trimmed);
      let rawRuns: unknown[] | null = null;
      if (Array.isArray(parsed)) {
        rawRuns = parsed;
      } else if (isPlainObject(parsed) && Array.isArray(parsed.runs)) {
        rawRuns = parsed.runs;
      }
      if (!rawRuns || rawRuns.length === 0) return null;
      const runs: Run[] = [];
      for (let i = 0; i < rawRuns.length; i++) {
        runs.push(
          normalizeRunRecord(rawRuns[i], {
            line: i + 1,
            sourceLabel: basename(filePath),
            strict: false,
          }).run,
        );
      }
      return runs;
    }
  } catch {
    return null;
  }
  return null;
}

function loadKeepManifestEntries(canonicalRoot: string): Set<string> {
  const protectedNames = new Set<string>();
  const keepFile = join(canonicalRoot, ".small-you-keep");
  if (existsSync(keepFile)) {
    try {
      const st = lstatSync(keepFile);
      if (!st.isSymbolicLink() && st.isFile() && isStrictlyConfinedPath(realpathSync(keepFile), canonicalRoot)) {
        for (const line of readFileSync(keepFile, "utf8").split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed && !trimmed.startsWith("#")) {
            protectedNames.add(trimmed.replaceAll("\\", "/"));
          }
        }
      }
    } catch {
      // Ignore unreadable keep manifest.
    }
  }

  const baselinesJson = join(canonicalRoot, "baselines.json");
  if (existsSync(baselinesJson)) {
    try {
      const st = lstatSync(baselinesJson);
      if (
        !st.isSymbolicLink() &&
        st.isFile() &&
        isStrictlyConfinedPath(realpathSync(baselinesJson), canonicalRoot)
      ) {
        const parsed: unknown = JSON.parse(readFileSync(baselinesJson, "utf8"));
        const entries = Array.isArray(parsed)
          ? parsed
          : isPlainObject(parsed) && Array.isArray(parsed.baselines)
            ? parsed.baselines
            : [];
        for (const item of entries) {
          if (typeof item === "string" && item.trim()) {
            protectedNames.add(item.trim().replaceAll("\\", "/"));
          }
        }
      }
    } catch {
      // Ignore malformed baselines manifest.
    }
  }

  return protectedNames;
}

type ScannedCandidate = {
  fullPath: string;
  relativePath: string;
  fileName: string;
  sizeBytes: number;
  runs: Run[];
  timestampMs: number;
  timestampOrigin: TimestampOrigin;
};

export function pruneSavedRuns(options: PruneRunsOptions): PruneRunsReport {
  const rootDir = resolve(options.dir);
  if (!existsSync(rootDir)) {
    throw new Error(`target directory not found: ${rootDir}`);
  }

  const rootLstat = lstatSync(rootDir);
  if (rootLstat.isSymbolicLink()) {
    throw new Error(`refusing to prune symlinked root directory: ${rootDir}`);
  }
  if (!rootLstat.isDirectory()) {
    throw new Error(`target path is not a directory: ${rootDir}`);
  }

  const canonicalRoot = realpathSync(rootDir);
  const keepLatest = options.keepLatest ?? 5;
  if (!Number.isSafeInteger(keepLatest) || keepLatest < 0) {
    throw new Error(`--keep-latest must be a non-negative integer, got ${String(keepLatest)}`);
  }

  const keepDays = options.keepDays ?? null;
  if (keepDays !== null && (typeof keepDays !== "number" || !Number.isFinite(keepDays) || keepDays < 0)) {
    throw new Error(`--keep-days must be a non-negative finite number, got ${String(keepDays)}`);
  }

  const maxDelete = options.maxDelete ?? null;
  if (maxDelete !== null && (!Number.isSafeInteger(maxDelete) || maxDelete < 0)) {
    throw new Error(`--max-delete must be a non-negative integer, got ${String(maxDelete)}`);
  }

  const keepBaselines = options.keepBaselines ?? true;
  const keepTagged = [...new Set((options.keepTagged ?? []).map((t) => t.trim()).filter(Boolean))];
  const baselines = [...new Set((options.baselines ?? []).map((b) => b.trim().replaceAll("\\", "/")).filter(Boolean))];
  const recursive = Boolean(options.recursive);
  const includeJson = Boolean(options.includeJson);
  const dryRun = Boolean(options.dryRun);

  const referenceDate =
    options.now instanceof Date
      ? options.now
      : typeof options.now === "string"
        ? new Date(options.now)
        : new Date();
  if (Number.isNaN(referenceDate.getTime())) {
    throw new Error(`invalid --now timestamp: "${String(options.now)}"`);
  }
  const referenceNowMs = referenceDate.getTime();

  const tagMatchers = keepTagged.map((tag) => ({ tag, match: compileFilterMatcher(tag) }));
  const keepManifest = loadKeepManifestEntries(canonicalRoot);

  const candidates: ScannedCandidate[] = [];
  const skipped: SkippedEntry[] = [];
  const guardEvents: GuardEvent[] = [];
  let scannedEntries = 0;

  const visitDir = (currentDir: string): void => {
    const entries = readdirSync(currentDir).toSorted();
    for (const entryName of entries) {
      scannedEntries++;
      if (!entryName || entryName === "." || entryName === ".." || entryName.includes("/") || entryName.includes("\\") || entryName.includes("\0")) {
        guardEvents.push({
          kind: "invalid_entry_name",
          path: join(currentDir, entryName),
          relativePath: entryName,
          message: `Rejected unsafe directory entry name "${entryName}".`,
        });
        continue;
      }

      const entryPath = join(currentDir, entryName);
      const relPath = relative(canonicalRoot, entryPath).replaceAll("\\", "/");

      if (entryName.startsWith(".")) {
        skipped.push({
          relativePath: relPath,
          reason: "hidden_entry",
          detail: "Hidden dotfile/dotdir is never pruned.",
        });
        continue;
      }

      const st = lstatSync(entryPath);
      if (st.isSymbolicLink()) {
        guardEvents.push({
          kind: "symlink_rejected",
          path: entryPath,
          relativePath: relPath,
          message: `Refused to follow or prune symbolic link "${relPath}".`,
        });
        skipped.push({
          relativePath: relPath,
          reason: "symlink_rejected",
          detail: "Symbolic link blocked by directory-confinement guard.",
        });
        continue;
      }

      if (st.isDirectory()) {
        if (!recursive) continue;
        const realSub = realpathSync(entryPath);
        if (!isStrictlyConfinedPath(realSub, canonicalRoot)) {
          guardEvents.push({
            kind: "escape_rejected",
            path: entryPath,
            relativePath: relPath,
            message: `Refused to descend outside confined root into "${realSub}".`,
          });
          skipped.push({
            relativePath: relPath,
            reason: "escape_rejected",
            detail: "Directory resolved outside confined root.",
          });
          continue;
        }
        visitDir(realSub);
        continue;
      }

      if (!st.isFile()) {
        skipped.push({
          relativePath: relPath,
          reason: "non_regular_file",
          detail: "Non-regular file is skipped.",
        });
        continue;
      }

      const realFile = realpathSync(entryPath);
      if (!isStrictlyConfinedPath(realFile, canonicalRoot)) {
        guardEvents.push({
          kind: "escape_rejected",
          path: entryPath,
          relativePath: relPath,
          message: `Refused to touch file resolving outside confined root: "${realFile}".`,
        });
        skipped.push({
          relativePath: relPath,
          reason: "escape_rejected",
          detail: "File resolved outside confined root.",
        });
        continue;
      }

      const ext = extname(entryName).toLowerCase();
      if (PROTECTED_JSON_FILENAMES.has(entryName.toLowerCase())) {
        skipped.push({
          relativePath: relPath,
          reason: "protected_config_file",
          detail: "Protected repository/config JSON file is never pruned.",
        });
        continue;
      }

      if (ext !== ".jsonl" && !(includeJson && ext === ".json")) {
        skipped.push({
          relativePath: relPath,
          reason: "non_run_extension",
          detail: `File extension "${ext || "(none)"}" is outside saved-run scope.`,
        });
        continue;
      }

      const runs = tryLoadRunFile(realFile, ext);
      if (!runs) {
        skipped.push({
          relativePath: relPath,
          reason: "not_a_run_file",
          detail: "File is empty or does not contain valid saved eval run records.",
        });
        continue;
      }

      // Extract newest timestamp across runs -> filename -> mtime
      let timestampMs: number | null = null;
      let timestampOrigin: TimestampOrigin = "mtime";
      for (const r of runs) {
        if (r.recordedAt) {
          const parsed = Date.parse(r.recordedAt);
          if (!Number.isNaN(parsed) && (timestampMs === null || parsed > timestampMs)) {
            timestampMs = parsed;
            timestampOrigin = "recordedAt";
          }
        }
      }
      if (timestampMs === null) {
        const fromName = extractFilenameTimestampMs(entryName);
        if (fromName !== null) {
          timestampMs = fromName;
          timestampOrigin = "filename";
        }
      }
      if (timestampMs === null) {
        timestampMs = Math.floor(st.mtimeMs);
        timestampOrigin = "mtime";
      }

      candidates.push({
        fullPath: realFile,
        relativePath: relPath,
        fileName: entryName,
        sizeBytes: st.size,
        runs,
        timestampMs,
        timestampOrigin,
      });
    }
  };

  visitDir(canonicalRoot);

  // Sort newest-first deterministically
  candidates.sort((a, b) => b.timestampMs - a.timestampMs || b.relativePath.localeCompare(a.relativePath));

  const kept: PruneEntryDecision[] = [];
  const plannedPrune: Array<{ candidate: ScannedCandidate; decision: PruneEntryDecision }> = [];

  for (let idx = 0; idx < candidates.length; idx++) {
    const c = candidates[idx]!;
    const reasons: string[] = [];

    if (idx < keepLatest) {
      reasons.push(`keep_latest:${idx + 1}/${keepLatest}`);
    }

    if (keepDays !== null) {
      const ageMs = referenceNowMs - c.timestampMs;
      if (ageMs <= keepDays * 86_400_000) {
        reasons.push(`within_keep_days:${keepDays}d`);
      }
    }

    if (
      baselines.some(
        (b) =>
          b === c.relativePath ||
          b === c.fileName ||
          resolve(canonicalRoot, b) === c.fullPath,
      )
    ) {
      reasons.push("explicit_baseline");
    }

    if (keepManifest.has(c.relativePath) || keepManifest.has(c.fileName)) {
      reasons.push("keep_manifest");
    }

    if (keepBaselines && BUILTIN_BASELINE_RE.test(c.fileName)) {
      reasons.push("baseline_name");
    }

    for (const { tag, match } of tagMatchers) {
      const matchesName = match(c.fileName) || match(c.relativePath);
      const matchesMeta = c.runs.some(
        (r) =>
          (r.variant !== undefined && match(r.variant)) ||
          (r.commit !== undefined && match(r.commit)),
      );
      if (matchesName || matchesMeta) {
        reasons.push(`tagged:${tag}`);
      }
    }

    const baseDecision: PruneEntryDecision = {
      relativePath: c.relativePath,
      sizeBytes: c.sizeBytes,
      runCount: c.runs.length,
      timestamp: new Date(c.timestampMs).toISOString(),
      timestampMs: c.timestampMs,
      timestampOrigin: c.timestampOrigin,
      action: reasons.length > 0 ? "keep" : dryRun ? "would_prune" : "prune",
      reasons: reasons.length > 0 ? reasons : ["expired_retention"],
    };

    if (reasons.length > 0) {
      kept.push(baseDecision);
    } else {
      plannedPrune.push({ candidate: c, decision: baseDecision });
    }
  }

  let abortedByCircuitBreaker = false;
  if (maxDelete !== null && plannedPrune.length > maxDelete) {
    abortedByCircuitBreaker = true;
    guardEvents.push({
      kind: "max_delete_exceeded",
      path: canonicalRoot,
      relativePath: ".",
      message: `Planned deletion of ${plannedPrune.length} file(s) exceeds --max-delete=${maxDelete}; aborted without deleting any files.`,
    });
  }

  const pruned: PruneEntryDecision[] = [];
  let bytesFreed = 0;
  let wouldFreeBytes = 0;

  for (const { candidate, decision } of plannedPrune) {
    if (dryRun || abortedByCircuitBreaker) {
      const dryDecision: PruneEntryDecision = { ...decision, action: "would_prune" };
      pruned.push(dryDecision);
      wouldFreeBytes += candidate.sizeBytes;
      continue;
    }

    // Pre-unlink TOCTOU & confinement guard re-check
    try {
      const preLstat = lstatSync(candidate.fullPath);
      const preParentReal = realpathSync(dirname(candidate.fullPath));
      const preFileReal = realpathSync(candidate.fullPath);
      if (
        preLstat.isSymbolicLink() ||
        !preLstat.isFile() ||
        !isParentConfined(preParentReal, canonicalRoot) ||
        !isStrictlyConfinedPath(preFileReal, canonicalRoot)
      ) {
        guardEvents.push({
          kind: "pre_unlink_guard_blocked",
          path: candidate.fullPath,
          relativePath: candidate.relativePath,
          message: `Pre-unlink confinement check failed for "${candidate.relativePath}"; skipped deletion.`,
        });
        skipped.push({
          relativePath: candidate.relativePath,
          reason: "pre_unlink_guard_blocked",
          detail: "Blocked by pre-unlink symlink/confinement guard.",
        });
        continue;
      }

      unlinkSync(candidate.fullPath);
      pruned.push({ ...decision, action: "prune" });
      bytesFreed += candidate.sizeBytes;
    } catch (err) {
      guardEvents.push({
        kind: "pre_unlink_guard_blocked",
        path: candidate.fullPath,
        relativePath: candidate.relativePath,
        message: `Failed to safely unlink "${candidate.relativePath}": ${err instanceof Error ? err.message : String(err)}`,
      });
      skipped.push({
        relativePath: candidate.relativePath,
        reason: "pre_unlink_guard_blocked",
        detail: "Unlink failed or blocked.",
      });
    }
  }

  const symlinkGuardCount = guardEvents.filter(
    (g) => g.kind === "symlink_rejected" || g.kind === "escape_rejected" || g.kind === "pre_unlink_guard_blocked",
  ).length;

  return {
    schemaVersion: 1,
    rootDir,
    canonicalRoot,
    dryRun,
    abortedByCircuitBreaker,
    policy: {
      keepLatest,
      keepDays,
      keepBaselines,
      keepTagged,
      baselines,
      recursive,
      includeJson,
      maxDelete,
      referenceNow: referenceDate.toISOString(),
    },
    summary: {
      scannedEntries,
      candidateRunFiles: candidates.length,
      keptCount: kept.length,
      prunedCount: pruned.filter((p) => p.action === "prune").length,
      wouldPruneCount: pruned.filter((p) => p.action === "would_prune").length,
      skippedCount: skipped.length,
      symlinkGuardCount,
      guardEventCount: guardEvents.length,
      bytesFreed,
      wouldFreeBytes,
    },
    kept,
    pruned,
    skipped,
    guardEvents,
  };
}

export function formatPruneReportText(report: PruneRunsReport): string {
  const s = report.summary;
  const modeTag = report.abortedByCircuitBreaker
    ? "ABORTED"
    : report.dryRun
      ? "DRY-RUN"
      : "APPLIED";
  const lines: string[] = [
    `prune-runs [${modeTag}] dir=${report.rootDir} candidates=${s.candidateRunFiles} kept=${s.keptCount} pruned=${s.prunedCount} would_prune=${s.wouldPruneCount} guards=${s.guardEventCount} bytes_freed=${s.bytesFreed}`,
  ];

  if (report.kept.length > 0) {
    lines.push("", "Kept:");
    for (const k of report.kept) {
      lines.push(`  - ${k.relativePath} (${k.timestamp}, ${k.runCount} runs) [${k.reasons.join(", ")}]`);
    }
  }

  if (report.pruned.length > 0) {
    lines.push("", report.dryRun || report.abortedByCircuitBreaker ? "Would prune:" : "Pruned:");
    for (const p of report.pruned) {
      lines.push(`  - ${p.relativePath} (${p.timestamp}, ${p.sizeBytes} bytes) [${p.reasons.join(", ")}]`);
    }
  }

  if (report.guardEvents.length > 0) {
    lines.push("", "Guard events:");
    for (const g of report.guardEvents) {
      lines.push(`  ! [${g.kind}] ${g.relativePath}: ${g.message}`);
    }
  }

  return lines.join("\n");
}

export function formatPruneReportMarkdown(report: PruneRunsReport): string {
  const s = report.summary;
  const modeTag = report.abortedByCircuitBreaker
    ? "ABORTED"
    : report.dryRun
      ? "DRY-RUN"
      : "APPLIED";
  const lines: string[] = [
    "# Saved-Run Retention Prune Report",
    "",
    `- **Mode:** \`${modeTag}\``,
    `- **Directory:** \`${report.rootDir}\``,
    `- **Policy:** keep-latest=${report.policy.keepLatest}, keep-days=${report.policy.keepDays ?? "none"}, keep-baselines=${report.policy.keepBaselines}`,
    `- **Summary:** ${s.candidateRunFiles} run file(s), ${s.keptCount} kept, ${s.prunedCount} pruned, ${s.wouldPruneCount} would prune, ${s.guardEventCount} guard event(s)`,
    "",
    "| Action | File | Timestamp | Runs | Size (B) | Reasons |",
    "| --- | --- | --- | --- | --- | --- |",
  ];

  for (const k of report.kept) {
    lines.push(
      `| keep | \`${k.relativePath}\` | ${k.timestamp} | ${k.runCount} | ${k.sizeBytes} | ${k.reasons.join(", ")} |`,
    );
  }
  for (const p of report.pruned) {
    lines.push(
      `| ${p.action} | \`${p.relativePath}\` | ${p.timestamp} | ${p.runCount} | ${p.sizeBytes} | ${p.reasons.join(", ")} |`,
    );
  }

  if (report.guardEvents.length > 0) {
    lines.push("", "## Guard Events", "");
    for (const g of report.guardEvents) {
      lines.push(`- **\`${g.kind}\`** (\`${g.relativePath}\`): ${g.message}`);
    }
  }

  return lines.join("\n");
}

export const PRUNE_RUNS_USAGE = [
  "Usage:",
  "  bun test/prune.ts [dir] [options]",
  "",
  "Options:",
  "  --dir <path>            Directory of saved eval runs to prune (default: test/results)",
  "  --keep-latest <n>       Keep the newest N run files (default: 5)",
  "  --keep-days <n>         Keep run files newer than N days",
  "  --keep-tagged <tags>    Comma-separated tags/patterns protecting matching filenames or variants (repeatable)",
  "  --baseline <file>       Explicit baseline filename or relative path to protect (repeatable)",
  "  --no-keep-baselines     Disable built-in baseline/golden/release filename protection",
  "  --recursive             Recursively scan real subdirectories inside the confined root",
  "  --include-json          Also prune v2 merged .json run reports (never touches config/lock files)",
  "  --max-delete <n>        Circuit breaker: abort without deleting if more than N files would be pruned",
  "  --now <iso>             Reference ISO timestamp for deterministic --keep-days calculations",
  "  --dry-run               Preview retention decisions without deleting any files",
  "  --fail-on-guard         Exit 1 if any symlink or confinement guard event occurred",
  "  --format <fmt>          Output format: text | markdown | md | json (default: text)",
  "  --out <path>            Write report output to file",
  "  -h, --help              Show this help message",
].join("\n");

export type ParsedPruneRunsCli =
  | { mode: "help" }
  | {
      mode: "run";
      dir: string;
      keepLatest: number;
      keepDays: number | null;
      keepTagged: string[];
      keepBaselines: boolean;
      baselines: string[];
      recursive: boolean;
      includeJson: boolean;
      maxDelete: number | null;
      now?: string;
      dryRun: boolean;
      failOnGuard: boolean;
      format: PruneOutputFormat;
      out?: string;
    };

export function parsePruneRunsCliArgs(argv: string[], defaultDir = join(DEFAULT_TEST_DIR, "results")): ParsedPruneRunsCli {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        dir: { type: "string" },
        "keep-latest": { type: "string", default: "5" },
        "keep-days": { type: "string" },
        "keep-tagged": { type: "string", multiple: true },
        baseline: { type: "string", multiple: true },
        "no-keep-baselines": { type: "boolean", default: false },
        recursive: { type: "boolean", default: false },
        "include-json": { type: "boolean", default: false },
        "max-delete": { type: "string" },
        now: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        "fail-on-guard": { type: "boolean", default: false },
        format: { type: "string", default: "text" },
        out: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new Error(`${String(err)}\n\n${PRUNE_RUNS_USAGE}`, { cause: err });
  }

  const values = parsed.values as {
    dir?: string;
    "keep-latest"?: string;
    "keep-days"?: string;
    "keep-tagged"?: string[];
    baseline?: string[];
    "no-keep-baselines"?: boolean;
    recursive?: boolean;
    "include-json"?: boolean;
    "max-delete"?: string;
    now?: string;
    "dry-run"?: boolean;
    "fail-on-guard"?: boolean;
    format?: string;
    out?: string;
    help?: boolean;
  };

  if (values.help) return { mode: "help" };

  const rawKeepLatest = (values["keep-latest"] ?? "5").trim();
  if (!/^\d+$/.test(rawKeepLatest)) {
    throw new Error(`--keep-latest must be a non-negative integer, got "${values["keep-latest"]}"`);
  }
  const keepLatest = Number(rawKeepLatest);

  let keepDays: number | null = null;
  if (values["keep-days"] !== undefined) {
    const num = Number(values["keep-days"]);
    if (!Number.isFinite(num) || num < 0) {
      throw new Error(`--keep-days must be a non-negative number, got "${values["keep-days"]}"`);
    }
    keepDays = num;
  }

  let maxDelete: number | null = null;
  if (values["max-delete"] !== undefined) {
    const rawMax = values["max-delete"].trim();
    if (!/^\d+$/.test(rawMax)) {
      throw new Error(`--max-delete must be a non-negative integer, got "${values["max-delete"]}"`);
    }
    maxDelete = Number(rawMax);
  }

  const keepTagged: string[] = [];
  for (const item of values["keep-tagged"] ?? []) {
    for (const part of item.split(",")) {
      const cleaned = part.trim();
      if (cleaned && !keepTagged.includes(cleaned)) keepTagged.push(cleaned);
    }
  }

  const baselines = (values.baseline ?? []).map((b) => b.trim()).filter(Boolean);

  const rawFormat = (values.format ?? "text").trim().toLowerCase();
  let format: PruneOutputFormat;
  if (rawFormat === "text") format = "text";
  else if (rawFormat === "md" || rawFormat === "markdown") format = "markdown";
  else if (rawFormat === "json") format = "json";
  else {
    throw new Error(`invalid --format "${values.format}" (expected text, markdown, md, or json)`);
  }

  const positionalDir = parsed.positionals[0]?.trim();
  const dir = values.dir?.trim() || positionalDir || defaultDir;

  return {
    mode: "run",
    dir,
    keepLatest,
    keepDays,
    keepTagged,
    keepBaselines: !values["no-keep-baselines"],
    baselines,
    recursive: Boolean(values.recursive),
    includeJson: Boolean(values["include-json"]),
    maxDelete,
    ...(values.now?.trim() ? { now: values.now.trim() } : {}),
    dryRun: Boolean(values["dry-run"]),
    failOnGuard: Boolean(values["fail-on-guard"]),
    format,
    ...(values.out?.trim() ? { out: values.out.trim() } : {}),
  };
}

export async function runPruneRunsCli(argv: string[], testDir = DEFAULT_TEST_DIR): Promise<number> {
  let parsed: ParsedPruneRunsCli;
  try {
    parsed = parsePruneRunsCliArgs(argv, join(testDir, "results"));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return PRUNE_EXIT.USAGE_ERROR;
  }

  if (parsed.mode === "help") {
    console.log(PRUNE_RUNS_USAGE);
    return PRUNE_EXIT.OK;
  }

  let report: PruneRunsReport;
  try {
    report = pruneSavedRuns({
      dir: parsed.dir,
      keepLatest: parsed.keepLatest,
      keepDays: parsed.keepDays,
      keepTagged: parsed.keepTagged,
      keepBaselines: parsed.keepBaselines,
      baselines: parsed.baselines,
      recursive: parsed.recursive,
      includeJson: parsed.includeJson,
      maxDelete: parsed.maxDelete,
      dryRun: parsed.dryRun,
      now: parsed.now,
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return PRUNE_EXIT.USAGE_ERROR;
  }

  const rendered =
    parsed.format === "json"
      ? JSON.stringify(report, null, 2)
      : parsed.format === "markdown"
        ? formatPruneReportMarkdown(report)
        : formatPruneReportText(report);

  if (parsed.out) {
    const outPath = resolve(parsed.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, rendered + "\n", "utf8");
  } else {
    console.log(rendered);
  }

  if (report.abortedByCircuitBreaker) {
    return PRUNE_EXIT.GUARD_VIOLATION;
  }
  if (parsed.failOnGuard && report.summary.guardEventCount > 0) {
    return PRUNE_EXIT.GUARD_VIOLATION;
  }
  return PRUNE_EXIT.OK;
}

if (import.meta.main) {
  process.exit(await runPruneRunsCli(Bun.argv.slice(2)));
}
