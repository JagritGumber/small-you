#!/usr/bin/env bun
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_TEST_DIR, type Run } from "./lib.ts";
import {
  DEFAULT_LOCKFILE_REL_PATH,
  defaultRepoRoot,
  generateFixtureLockfile,
  validateLockfileSchema,
  type FixtureLockfile,
} from "./lockfile.ts";
import { normalizeRunRecord, parseAndMigrateJsonl } from "./schema.ts";
import { DEFAULT_FIXTURE_ID } from "./suites.ts";

export type PackRunsOutputFormat = "text" | "markdown" | "json";
export type PackedArtifactFormat = "jsonl" | "json";

export const PACK_RUNS_EXIT = {
  OK: 0,
  VERIFY_FAIL: 1,
  USAGE_ERROR: 2,
} as const;

export type PackedRunArtifact = {
  relativePath: string;
  format: PackedArtifactFormat;
  bytes: number;
  sha256: string;
  runCount: number;
  fixtures: string[];
  models: string[];
  content: string;
};

export type PackedLockfileAnchor = {
  relativePath: string;
  schemaVersion: 1;
  algorithm: "sha256";
  rootDigest: string;
  templatesDigest: string;
  totalFiles: number;
  fixtureCount: number;
};

export type RunArtifactBundle = {
  schemaVersion: 1;
  algorithm: "sha256";
  eolNormalized: true;
  bundleDigest: string;
  lockfile: PackedLockfileAnchor;
  summary: {
    artifactCount: number;
    totalRuns: number;
    totalBytes: number;
    fixtures: string[];
    models: string[];
  };
  artifacts: PackedRunArtifact[];
};

export type PackRunsOptions = {
  targets: readonly string[];
  rootDir?: string;
  lockfilePath?: string;
  verifyLiveLockfile?: boolean;
};

export type VerifyBundleOptions = {
  rootDir?: string;
  lockfilePath?: string;
  checkLiveLockfile?: boolean;
  checkDiskFiles?: boolean;
};

export type BundleVerifyIssue = {
  code:
    | "SCHEMA_INVALID"
    | "UNSAFE_RELATIVE_PATH"
    | "DUPLICATE_ARTIFACT_PATH"
    | "ARTIFACT_BYTES_MISMATCH"
    | "ARTIFACT_SHA256_MISMATCH"
    | "ARTIFACT_PARSE_ERROR"
    | "ARTIFACT_RUN_COUNT_MISMATCH"
    | "BUNDLE_DIGEST_MISMATCH"
    | "SUMMARY_MISMATCH"
    | "LOCKFILE_ROOT_MISMATCH"
    | "DISK_FILE_GUARD_ERROR"
    | "DISK_FILE_MISSING"
    | "DISK_FILE_MISMATCH";
  artifact?: string;
  message: string;
};

export type VerifyBundleReport = {
  schemaVersion: 1;
  ok: boolean;
  bundlePath: string;
  bundleDigest: string | null;
  expectedBundleDigest: string | null;
  lockfileRootDigest: string | null;
  checkedArtifacts: number;
  totalRuns: number;
  issues: BundleVerifyIssue[];
};

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function compareCodepoint(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeEol(content: string): string {
  return content.replace(/\r\n/g, "\n");
}

export function assertSafeBundleRelPath(relPath: string): void {
  if (!relPath || !relPath.trim()) {
    throw new Error("artifact relativePath cannot be empty");
  }
  if (relPath.includes("\0")) {
    throw new Error(`unsafe relativePath "${relPath}": null bytes are forbidden`);
  }
  if (relPath.includes("\\")) {
    throw new Error(`unsafe relativePath "${relPath}": backslashes are forbidden`);
  }
  if (relPath.startsWith("/") || /^[A-Za-z]:/.test(relPath)) {
    throw new Error(`unsafe relativePath "${relPath}": absolute paths are forbidden`);
  }
  const parts = relPath.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") {
      throw new Error(`unsafe relativePath "${relPath}": traversal or empty path segments are forbidden`);
    }
  }
}

export function resolveCanonicalRoot(rootDir: string): string {
  if (rootDir.includes("\0")) {
    throw new Error("rootDir cannot contain null bytes");
  }
  const resolved = resolve(rootDir);
  if (!existsSync(resolved)) {
    throw new Error(`root directory does not exist: ${resolved}`);
  }
  const lst = lstatSync(resolved);
  if (lst.isSymbolicLink()) {
    throw new Error(`root directory cannot be a symlink: ${resolved}`);
  }
  if (!lst.isDirectory()) {
    throw new Error(`root path is not a directory: ${resolved}`);
  }
  return realpathSync(resolved);
}

export function assertConfinedNoSymlinkPath(
  candidatePath: string,
  canonicalRoot: string,
  allowRoot = false,
): { realPath: string; relPosix: string } {
  if (candidatePath.includes("\0")) {
    throw new Error("path cannot contain null bytes");
  }
  const absCandidate = resolve(candidatePath);
  const normRoot = canonicalRoot.endsWith(sep) ? canonicalRoot.slice(0, -1) : canonicalRoot;

  if (absCandidate !== normRoot && !absCandidate.startsWith(normRoot + sep)) {
    throw new Error(`path escape rejected: "${candidatePath}" is outside confined root "${normRoot}"`);
  }
  if (absCandidate === normRoot && !allowRoot) {
    throw new Error(`target path cannot equal confined root "${normRoot}"`);
  }

  const relFromRoot = relative(normRoot, absCandidate);
  if (relFromRoot.startsWith("..") || isAbsolute(relFromRoot)) {
    throw new Error(`path escape rejected: "${candidatePath}" resolves outside "${normRoot}"`);
  }

  // Walk every path segment from canonicalRoot downward and reject symlinks.
  const segments = relFromRoot ? relFromRoot.split(sep).filter(Boolean) : [];
  let cursor = normRoot;
  for (const seg of segments) {
    cursor = join(cursor, seg);
    if (!existsSync(cursor)) {
      throw new Error(`path does not exist: ${cursor}`);
    }
    const st = lstatSync(cursor);
    if (st.isSymbolicLink()) {
      throw new Error(`symlink rejected under confined root: ${cursor}`);
    }
  }

  const realPath = realpathSync(absCandidate);
  if (realPath !== normRoot && !realPath.startsWith(normRoot + sep)) {
    throw new Error(`real path escape rejected: "${realPath}" is outside "${normRoot}"`);
  }
  const relPosix = relative(normRoot, realPath).replaceAll("\\", "/");
  if (relPosix) {
    assertSafeBundleRelPath(relPosix);
  }
  return { realPath, relPosix };
}

export function assertSafeOutputPath(outPath: string): string {
  if (outPath.includes("\0")) {
    throw new Error("output path cannot contain null bytes");
  }
  const resolved = resolve(outPath);
  if (existsSync(resolved)) {
    const st = lstatSync(resolved);
    if (st.isSymbolicLink()) {
      throw new Error(`refusing to write through symlink output path: ${resolved}`);
    }
    if (st.isDirectory()) {
      throw new Error(`output path is a directory: ${resolved}`);
    }
  }
  return resolved;
}

export function parseRunArtifactContent(
  content: string,
  format: PackedArtifactFormat,
  sourceLabel: string,
): Run[] {
  const trimmed = content.trim();
  if (!trimmed) {
    throw new Error(`${sourceLabel}: run artifact is empty`);
  }

  if (format === "jsonl") {
    const parsed = parseAndMigrateJsonl(content, {
      sourceLabel,
      strict: false,
      allowPartial: false,
    });
    if (parsed.runs.length === 0) {
      throw new Error(`${sourceLabel}: contains 0 run records`);
    }
    return parsed.runs;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`${sourceLabel}: invalid JSON (${err instanceof Error ? err.message : String(err)})`, {
      cause: err,
    });
  }

  let rawRuns: unknown[] = [];
  if (Array.isArray(parsedJson)) {
    rawRuns = parsedJson;
  } else if (isPlainObject(parsedJson) && Array.isArray(parsedJson.runs)) {
    rawRuns = parsedJson.runs;
  } else if (isPlainObject(parsedJson) && typeof parsedJson.model === "string" && typeof parsedJson.condition === "string") {
    rawRuns = [parsedJson];
  } else {
    throw new Error(`${sourceLabel}: expected JSON array of runs, single run object, or report object with "runs" array`);
  }

  if (rawRuns.length === 0) {
    throw new Error(`${sourceLabel}: contains 0 run records`);
  }

  const runs: Run[] = [];
  for (let i = 0; i < rawRuns.length; i++) {
    const normalized = normalizeRunRecord(rawRuns[i], { line: i + 1, sourceLabel });
    runs.push(normalized.run);
  }
  return runs;
}

export function computeBundleDigest(
  lockfile: PackedLockfileAnchor,
  artifacts: readonly PackedRunArtifact[],
): string {
  const header = `schemaVersion=1\0algorithm=sha256\0lockfileRoot=${lockfile.rootDigest}\0templatesDigest=${lockfile.templatesDigest}\n`;
  const rows = artifacts
    .map((a) => `${a.relativePath}\0${a.format}\0${a.runCount}\0${a.bytes}\0${a.sha256}\n`)
    .join("");
  return sha256Hex(header + rows);
}

function collectRunFilesFromTarget(
  targetToken: string,
  canonicalRoot: string,
  outFiles: Map<string, { realPath: string; relPosix: string; format: PackedArtifactFormat }>,
): void {
  const candidate = isAbsolute(targetToken) ? resolve(targetToken) : resolve(canonicalRoot, targetToken);
  const { realPath, relPosix } = assertConfinedNoSymlinkPath(candidate, canonicalRoot, true);
  const st = lstatSync(realPath);

  if (st.isFile()) {
    if (!relPosix) {
      throw new Error(`target "${targetToken}" resolved to root directory instead of a file`);
    }
    const ext = extname(realPath).toLowerCase();
    if (ext !== ".jsonl" && ext !== ".json") {
      throw new Error(`unsupported run artifact extension "${ext}" for "${relPosix}" (expected .jsonl or .json)`);
    }
    outFiles.set(relPosix, {
      realPath,
      relPosix,
      format: ext === ".jsonl" ? "jsonl" : "json",
    });
    return;
  }

  if (st.isDirectory()) {
    const walk = (dirPath: string) => {
      for (const name of readdirSync(dirPath).toSorted(compareCodepoint)) {
        if (name.startsWith(".")) continue;
        const full = join(dirPath, name);
        const childSt = lstatSync(full);
        if (childSt.isSymbolicLink()) {
          throw new Error(`symlink rejected inside target directory: ${full}`);
        }
        if (childSt.isDirectory()) {
          assertConfinedNoSymlinkPath(full, canonicalRoot, false);
          walk(full);
        } else if (childSt.isFile()) {
          const ext = extname(name).toLowerCase();
          if (ext !== ".jsonl" && ext !== ".json") continue;
          if (name === "fixtures.lock.json" || name === "suite.json" || name === "tickets.json") continue;
          const checked = assertConfinedNoSymlinkPath(full, canonicalRoot, false);
          outFiles.set(checked.relPosix, {
            realPath: checked.realPath,
            relPosix: checked.relPosix,
            format: ext === ".jsonl" ? "jsonl" : "json",
          });
        }
      }
    };
    walk(realPath);
    return;
  }

  throw new Error(`target is neither a regular file nor directory: ${targetToken}`);
}

function loadLockedAnchor(
  canonicalRoot: string,
  lockfileOption: string | undefined,
  verifyLive: boolean,
): { anchor: PackedLockfileAnchor; parsedLockfile: FixtureLockfile } {
  const lockCandidate = lockfileOption
    ? isAbsolute(lockfileOption)
      ? resolve(lockfileOption)
      : resolve(canonicalRoot, lockfileOption)
    : join(canonicalRoot, DEFAULT_LOCKFILE_REL_PATH);

  const { realPath, relPosix } = assertConfinedNoSymlinkPath(lockCandidate, canonicalRoot, false);
  const rawText = readFileSync(realPath, "utf8");
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`invalid lockfile JSON at ${relPosix}: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }

  const validation = validateLockfileSchema(parsedJson, relPosix);
  if (!validation.valid || !validation.lockfile) {
    throw new Error(`invalid fixture lockfile ${relPosix}: ${validation.errors.join("; ")}`);
  }

  const lock = validation.lockfile;
  if (verifyLive) {
    const live = generateFixtureLockfile(canonicalRoot);
    if (live.rootDigest !== lock.rootDigest || live.templatesDigest !== lock.templatesDigest) {
      throw new Error(
        `live fixture lockfile drift detected (lockfile root=${lock.rootDigest.slice(0, 12)}, live root=${live.rootDigest.slice(0, 12)})`,
      );
    }
  }

  return {
    parsedLockfile: lock,
    anchor: {
      relativePath: relPosix,
      schemaVersion: 1,
      algorithm: "sha256",
      rootDigest: lock.rootDigest,
      templatesDigest: lock.templatesDigest,
      totalFiles: lock.summary.totalFiles,
      fixtureCount: lock.summary.fixtureCount,
    },
  };
}

export function packRunArtifacts(options: PackRunsOptions): RunArtifactBundle {
  if (!options.targets || options.targets.length === 0) {
    throw new Error("pack-runs requires at least one saved run file or directory target");
  }

  const canonicalRoot = resolveCanonicalRoot(options.rootDir ?? defaultRepoRoot());
  const { anchor } = loadLockedAnchor(canonicalRoot, options.lockfilePath, Boolean(options.verifyLiveLockfile));

  const collected = new Map<string, { realPath: string; relPosix: string; format: PackedArtifactFormat }>();
  for (const target of options.targets) {
    collectRunFilesFromTarget(target, canonicalRoot, collected);
  }

  if (collected.size === 0) {
    throw new Error(`no valid .jsonl or .json run artifacts found in: ${options.targets.join(", ")}`);
  }

  const sortedPaths = [...collected.keys()].toSorted(compareCodepoint);
  const artifacts: PackedRunArtifact[] = [];
  const allFixtures = new Set<string>();
  const allModels = new Set<string>();
  let totalRuns = 0;
  let totalBytes = 0;

  for (const relPath of sortedPaths) {
    const entry = collected.get(relPath)!;
    const rawContent = readFileSync(entry.realPath, "utf8");
    const normalizedContent = normalizeEol(rawContent);
    const runs = parseRunArtifactContent(normalizedContent, entry.format, relPath);

    const fixtureSet = new Set<string>();
    const modelSet = new Set<string>();
    for (const r of runs) {
      const fid = r.fixture?.trim() || DEFAULT_FIXTURE_ID;
      fixtureSet.add(fid);
      allFixtures.add(fid);
      modelSet.add(r.model);
      allModels.add(r.model);
    }

    const bytes = Buffer.byteLength(normalizedContent, "utf8");
    const sha256 = sha256Hex(normalizedContent);

    artifacts.push({
      relativePath: relPath,
      format: entry.format,
      bytes,
      sha256,
      runCount: runs.length,
      fixtures: [...fixtureSet].toSorted(compareCodepoint),
      models: [...modelSet].toSorted(compareCodepoint),
      content: normalizedContent,
    });

    totalRuns += runs.length;
    totalBytes += bytes;
  }

  const bundleDigest = computeBundleDigest(anchor, artifacts);

  return {
    schemaVersion: 1,
    algorithm: "sha256",
    eolNormalized: true,
    bundleDigest,
    lockfile: anchor,
    summary: {
      artifactCount: artifacts.length,
      totalRuns,
      totalBytes,
      fixtures: [...allFixtures].toSorted(compareCodepoint),
      models: [...allModels].toSorted(compareCodepoint),
    },
    artifacts,
  };
}

export function serializeRunArtifactBundle(bundle: RunArtifactBundle): string {
  return JSON.stringify(bundle, null, 2) + "\n";
}

export function verifyRunArtifactBundle(
  rawBundle: unknown,
  bundleLabel = "bundle.json",
  options: VerifyBundleOptions = {},
): VerifyBundleReport {
  const issues: BundleVerifyIssue[] = [];

  if (!isPlainObject(rawBundle)) {
    issues.push({ code: "SCHEMA_INVALID", message: `${bundleLabel}: bundle root must be a JSON object` });
    return {
      schemaVersion: 1,
      ok: false,
      bundlePath: bundleLabel,
      bundleDigest: null,
      expectedBundleDigest: null,
      lockfileRootDigest: null,
      checkedArtifacts: 0,
      totalRuns: 0,
      issues,
    };
  }

  if (rawBundle.schemaVersion !== 1) {
    issues.push({ code: "SCHEMA_INVALID", message: `invalid schemaVersion: expected 1, got ${String(rawBundle.schemaVersion)}` });
  }
  if (rawBundle.algorithm !== "sha256") {
    issues.push({ code: "SCHEMA_INVALID", message: `invalid algorithm: expected "sha256", got ${String(rawBundle.algorithm)}` });
  }
  if (rawBundle.eolNormalized !== true) {
    issues.push({ code: "SCHEMA_INVALID", message: "eolNormalized must be true" });
  }

  const claimedBundleDigest =
    typeof rawBundle.bundleDigest === "string" && SHA256_HEX_RE.test(rawBundle.bundleDigest)
      ? rawBundle.bundleDigest
      : null;
  if (!claimedBundleDigest) {
    issues.push({ code: "SCHEMA_INVALID", message: "bundleDigest must be a 64-char lowercase hex sha256 digest" });
  }

  let anchor: PackedLockfileAnchor | null = null;
  if (!isPlainObject(rawBundle.lockfile)) {
    issues.push({ code: "SCHEMA_INVALID", message: "missing or invalid lockfile object" });
  } else {
    const lf = rawBundle.lockfile;
    const relPath = typeof lf.relativePath === "string" ? lf.relativePath : "";
    try {
      assertSafeBundleRelPath(relPath);
    } catch (err) {
      issues.push({
        code: "UNSAFE_RELATIVE_PATH",
        message: `lockfile.relativePath invalid: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    if (lf.schemaVersion !== 1 || lf.algorithm !== "sha256") {
      issues.push({ code: "SCHEMA_INVALID", message: "lockfile anchor must specify schemaVersion=1 and algorithm=sha256" });
    }
    if (typeof lf.rootDigest !== "string" || !SHA256_HEX_RE.test(lf.rootDigest)) {
      issues.push({ code: "SCHEMA_INVALID", message: "lockfile.rootDigest must be a valid sha256 hex digest" });
    }
    if (typeof lf.templatesDigest !== "string" || !SHA256_HEX_RE.test(lf.templatesDigest)) {
      issues.push({ code: "SCHEMA_INVALID", message: "lockfile.templatesDigest must be a valid sha256 hex digest" });
    }
    if (
      typeof lf.rootDigest === "string" &&
      SHA256_HEX_RE.test(lf.rootDigest) &&
      typeof lf.templatesDigest === "string" &&
      SHA256_HEX_RE.test(lf.templatesDigest)
    ) {
      anchor = {
        relativePath: relPath,
        schemaVersion: 1,
        algorithm: "sha256",
        rootDigest: lf.rootDigest,
        templatesDigest: lf.templatesDigest,
        totalFiles: typeof lf.totalFiles === "number" ? lf.totalFiles : 0,
        fixtureCount: typeof lf.fixtureCount === "number" ? lf.fixtureCount : 0,
      };
    }
  }

  const verifiedArtifacts: PackedRunArtifact[] = [];
  let totalRuns = 0;
  let totalBytes = 0;

  if (!Array.isArray(rawBundle.artifacts) || rawBundle.artifacts.length === 0) {
    issues.push({ code: "SCHEMA_INVALID", message: "artifacts must be a non-empty array" });
  } else {
    const seenPaths = new Set<string>();
    let prevPath: string | null = null;

    for (let i = 0; i < rawBundle.artifacts.length; i++) {
      const item = rawBundle.artifacts[i];
      if (!isPlainObject(item)) {
        issues.push({ code: "SCHEMA_INVALID", message: `artifacts[${i}] must be an object` });
        continue;
      }

      const relPath = typeof item.relativePath === "string" ? item.relativePath : "";
      try {
        assertSafeBundleRelPath(relPath);
      } catch (err) {
        issues.push({
          code: "UNSAFE_RELATIVE_PATH",
          artifact: relPath || `artifacts[${i}]`,
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      if (seenPaths.has(relPath)) {
        issues.push({
          code: "DUPLICATE_ARTIFACT_PATH",
          artifact: relPath,
          message: `duplicate artifact relativePath "${relPath}"`,
        });
        continue;
      }
      seenPaths.add(relPath);

      if (prevPath !== null && compareCodepoint(prevPath, relPath) > 0) {
        issues.push({
          code: "SCHEMA_INVALID",
          artifact: relPath,
          message: `artifacts are not canonically sorted ("${relPath}" appears after "${prevPath}")`,
        });
      }
      prevPath = relPath;

      const format = item.format;
      if (format !== "jsonl" && format !== "json") {
        issues.push({ code: "SCHEMA_INVALID", artifact: relPath, message: `invalid artifact format "${String(format)}"` });
        continue;
      }

      if (typeof item.content !== "string") {
        issues.push({ code: "SCHEMA_INVALID", artifact: relPath, message: "artifact content must be a string" });
        continue;
      }

      const actualBytes = Buffer.byteLength(item.content, "utf8");
      if (item.bytes !== actualBytes) {
        issues.push({
          code: "ARTIFACT_BYTES_MISMATCH",
          artifact: relPath,
          message: `bytes mismatch: claimed ${String(item.bytes)}, actual ${actualBytes}`,
        });
      }

      const actualSha = sha256Hex(item.content);
      if (typeof item.sha256 !== "string" || item.sha256 !== actualSha) {
        issues.push({
          code: "ARTIFACT_SHA256_MISMATCH",
          artifact: relPath,
          message: `sha256 mismatch: claimed ${String(item.sha256)}, actual ${actualSha}`,
        });
      }

      let parsedRuns: Run[] = [];
      try {
        parsedRuns = parseRunArtifactContent(item.content, format, relPath);
      } catch (err) {
        issues.push({
          code: "ARTIFACT_PARSE_ERROR",
          artifact: relPath,
          message: err instanceof Error ? err.message : String(err),
        });
      }

      if (parsedRuns.length > 0 && item.runCount !== parsedRuns.length) {
        issues.push({
          code: "ARTIFACT_RUN_COUNT_MISMATCH",
          artifact: relPath,
          message: `runCount mismatch: claimed ${String(item.runCount)}, parsed ${parsedRuns.length}`,
        });
      }

      totalRuns += parsedRuns.length;
      totalBytes += actualBytes;

      verifiedArtifacts.push({
        relativePath: relPath,
        format,
        bytes: actualBytes,
        sha256: actualSha,
        runCount: parsedRuns.length,
        fixtures: Array.isArray(item.fixtures) ? item.fixtures.filter((x): x is string => typeof x === "string") : [],
        models: Array.isArray(item.models) ? item.models.filter((x): x is string => typeof x === "string") : [],
        content: item.content,
      });
    }
  }

  let expectedBundleDigest: string | null = null;
  if (anchor && verifiedArtifacts.length > 0) {
    expectedBundleDigest = computeBundleDigest(anchor, verifiedArtifacts);
    if (claimedBundleDigest && claimedBundleDigest !== expectedBundleDigest) {
      issues.push({
        code: "BUNDLE_DIGEST_MISMATCH",
        message: `bundleDigest mismatch: claimed ${claimedBundleDigest}, computed ${expectedBundleDigest}`,
      });
    }
  }

  if (isPlainObject(rawBundle.summary)) {
    if (rawBundle.summary.artifactCount !== verifiedArtifacts.length) {
      issues.push({
        code: "SUMMARY_MISMATCH",
        message: `summary.artifactCount mismatch: claimed ${String(rawBundle.summary.artifactCount)}, actual ${verifiedArtifacts.length}`,
      });
    }
    if (rawBundle.summary.totalRuns !== totalRuns) {
      issues.push({
        code: "SUMMARY_MISMATCH",
        message: `summary.totalRuns mismatch: claimed ${String(rawBundle.summary.totalRuns)}, actual ${totalRuns}`,
      });
    }
    if (rawBundle.summary.totalBytes !== totalBytes) {
      issues.push({
        code: "SUMMARY_MISMATCH",
        message: `summary.totalBytes mismatch: claimed ${String(rawBundle.summary.totalBytes)}, actual ${totalBytes}`,
      });
    }
  } else {
    issues.push({ code: "SCHEMA_INVALID", message: "missing or invalid summary object" });
  }

  // Optional lockfile cross-check against pinned lockfile or live fixtures.
  if (anchor && (options.lockfilePath || options.checkLiveLockfile)) {
    try {
      const canonicalRoot = resolveCanonicalRoot(options.rootDir ?? defaultRepoRoot());
      if (options.lockfilePath) {
        const { anchor: expectedAnchor } = loadLockedAnchor(canonicalRoot, options.lockfilePath, false);
        if (
          expectedAnchor.rootDigest !== anchor.rootDigest ||
          expectedAnchor.templatesDigest !== anchor.templatesDigest
        ) {
          issues.push({
            code: "LOCKFILE_ROOT_MISMATCH",
            message: `bundle lockfile root ${anchor.rootDigest.slice(0, 12)} does not match ${expectedAnchor.relativePath} root ${expectedAnchor.rootDigest.slice(0, 12)}`,
          });
        }
      }
      if (options.checkLiveLockfile) {
        const live = generateFixtureLockfile(canonicalRoot);
        if (live.rootDigest !== anchor.rootDigest || live.templatesDigest !== anchor.templatesDigest) {
          issues.push({
            code: "LOCKFILE_ROOT_MISMATCH",
            message: `bundle lockfile root ${anchor.rootDigest.slice(0, 12)} does not match live fixture tree root ${live.rootDigest.slice(0, 12)}`,
          });
        }
      }
    } catch (err) {
      issues.push({
        code: "LOCKFILE_ROOT_MISMATCH",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Optional disk file verification with strict confinement guards.
  if (options.checkDiskFiles && verifiedArtifacts.length > 0) {
    try {
      const canonicalRoot = resolveCanonicalRoot(options.rootDir ?? defaultRepoRoot());
      for (const art of verifiedArtifacts) {
        const candidate = join(canonicalRoot, art.relativePath);
        if (!existsSync(candidate)) {
          issues.push({
            code: "DISK_FILE_MISSING",
            artifact: art.relativePath,
            message: `disk file not found under root: ${art.relativePath}`,
          });
          continue;
        }
        try {
          const { realPath } = assertConfinedNoSymlinkPath(candidate, canonicalRoot, false);
          if (!statSync(realPath).isFile()) {
            issues.push({
              code: "DISK_FILE_GUARD_ERROR",
              artifact: art.relativePath,
              message: `disk target is not a regular file: ${art.relativePath}`,
            });
            continue;
          }
          const diskNorm = normalizeEol(readFileSync(realPath, "utf8"));
          const diskSha = sha256Hex(diskNorm);
          if (diskSha !== art.sha256) {
            issues.push({
              code: "DISK_FILE_MISMATCH",
              artifact: art.relativePath,
              message: `disk sha256 ${diskSha.slice(0, 12)} differs from bundled sha256 ${art.sha256.slice(0, 12)}`,
            });
          }
        } catch (err) {
          issues.push({
            code: "DISK_FILE_GUARD_ERROR",
            artifact: art.relativePath,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } catch (err) {
      issues.push({
        code: "DISK_FILE_GUARD_ERROR",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    schemaVersion: 1,
    ok: issues.length === 0,
    bundlePath: bundleLabel,
    bundleDigest: claimedBundleDigest,
    expectedBundleDigest,
    lockfileRootDigest: anchor?.rootDigest ?? null,
    checkedArtifacts: verifiedArtifacts.length,
    totalRuns,
    issues,
  };
}

export function formatPackSummaryText(bundle: RunArtifactBundle, outPath: string | null): string {
  const lines = [
    `pack-runs [OK] artifacts=${bundle.summary.artifactCount} runs=${bundle.summary.totalRuns} bytes=${bundle.summary.totalBytes}`,
    `bundleDigest=${bundle.bundleDigest}`,
    `lockfileRoot=${bundle.lockfile.rootDigest} (${bundle.lockfile.relativePath})`,
  ];
  if (outPath) lines.push(`wrote=${outPath}`);
  for (const a of bundle.artifacts) {
    lines.push(`  - ${a.relativePath} (${a.format}, ${a.runCount} runs, ${a.bytes} bytes, sha256=${a.sha256.slice(0, 12)})`);
  }
  return lines.join("\n");
}

export function formatPackSummaryMarkdown(bundle: RunArtifactBundle, outPath: string | null): string {
  const lines = [
    "# Reproducible Run-Artifact Bundle",
    "",
    `- **Bundle SHA-256:** \`${bundle.bundleDigest}\``,
    `- **Fixture Lockfile Root:** \`${bundle.lockfile.rootDigest}\` (\`${bundle.lockfile.relativePath}\`)`,
    `- **Summary:** ${bundle.summary.artifactCount} artifact(s), ${bundle.summary.totalRuns} run(s), ${bundle.summary.totalBytes} bytes`,
    ...(outPath ? [`- **Output:** \`${outPath}\``] : []),
    "",
    "| Artifact | Format | Runs | Bytes | SHA-256 |",
    "| --- | --- | ---: | ---: | --- |",
  ];
  for (const a of bundle.artifacts) {
    lines.push(`| \`${a.relativePath}\` | ${a.format} | ${a.runCount} | ${a.bytes} | \`${a.sha256.slice(0, 16)}\` |`);
  }
  return lines.join("\n") + "\n";
}

export function formatVerifyReportText(report: VerifyBundleReport): string {
  const lines = [
    `pack-runs --verify [${report.ok ? "OK" : "FAIL"}] bundle=${report.bundlePath} artifacts=${report.checkedArtifacts} runs=${report.totalRuns} issues=${report.issues.length}`,
    `bundleDigest=${report.bundleDigest ?? "invalid"} lockfileRoot=${report.lockfileRootDigest ?? "invalid"}`,
  ];
  for (const issue of report.issues) {
    const scope = issue.artifact ? ` (${issue.artifact})` : "";
    lines.push(`  - [${issue.code}]${scope}: ${issue.message}`);
  }
  return lines.join("\n");
}

export function formatVerifyReportMarkdown(report: VerifyBundleReport): string {
  const lines = [
    `# Run-Artifact Bundle Verification [${report.ok ? "PASS" : "FAIL"}]`,
    "",
    `- **Bundle:** \`${report.bundlePath}\``,
    `- **Bundle SHA-256:** \`${report.bundleDigest ?? "invalid"}\``,
    `- **Fixture Lockfile Root:** \`${report.lockfileRootDigest ?? "invalid"}\``,
    `- **Checked:** ${report.checkedArtifacts} artifact(s), ${report.totalRuns} run(s), ${report.issues.length} issue(s)`,
  ];
  if (report.issues.length > 0) {
    lines.push("", "## Issues", "", "| Code | Artifact | Message |", "| --- | --- | --- |");
    for (const issue of report.issues) {
      lines.push(
        `| \`${issue.code}\` | ${issue.artifact ? `\`${issue.artifact}\`` : "-"} | ${issue.message.replace(/\|/g, "\\|")} |`,
      );
    }
  }
  return lines.join("\n") + "\n";
}

export const PACK_RUNS_USAGE = [
  "Usage:",
  "  small-you pack-runs <targets...> [options]           Pack saved run JSON/JSONL files + lockfile root into one canonical bundle",
  "  small-you pack-runs --verify <bundle.json> [options] Verify a packed run-artifact bundle's SHA-256 digests and lockfile root",
  "",
  "Options:",
  "  --verify <path>          Verify mode: path to bundle JSON to verify",
  "  --root <dir>             Confined workspace root for target resolution (default: repository root)",
  "  --lockfile <path>        Fixture lockfile path inside root (default: test/fixtures.lock.json)",
  "  --verify-lockfile        Verify lockfile root against live repository fixture tree",
  "  --check-files            In --verify mode, also verify bundled files still match files on disk under --root",
  "  --out <path>             Write canonical bundle JSON (pack mode) or verification report (verify mode)",
  "  --format <fmt>           Output format: text, md, markdown, json (default: text)",
  "  --help, -h               Show this help message",
].join("\n");

export type ParsedPackRunsCli =
  | { help: true }
  | {
      help: false;
      mode: "pack";
      targets: string[];
      rootDir: string;
      lockfilePath?: string;
      verifyLiveLockfile: boolean;
      outPath: string | null;
      format: PackRunsOutputFormat;
    }
  | {
      help: false;
      mode: "verify";
      bundlePath: string;
      rootDir: string;
      lockfilePath?: string;
      checkLiveLockfile: boolean;
      checkDiskFiles: boolean;
      outPath: string | null;
      format: PackRunsOutputFormat;
    };

function parseFormat(raw: string): PackRunsOutputFormat {
  const lowered = raw.trim().toLowerCase();
  if (lowered === "text") return "text";
  if (lowered === "md" || lowered === "markdown") return "markdown";
  if (lowered === "json") return "json";
  throw new Error(`invalid --format "${raw}" (expected text, md, markdown, or json)`);
}

export function parsePackRunsArgs(argv: string[]): ParsedPackRunsCli {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      verify: { type: "string" },
      root: { type: "string" },
      lockfile: { type: "string" },
      "verify-lockfile": { type: "boolean", default: false },
      "check-files": { type: "boolean", default: false },
      out: { type: "string" },
      format: { type: "string", default: "text" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) return { help: true };

  const format = parseFormat(values.format ?? "text");
  const rootDir = values.root ? resolve(values.root) : defaultRepoRoot();

  if (values.verify !== undefined) {
    if (!values.verify.trim()) {
      throw new Error("--verify requires a bundle JSON path");
    }
    return {
      help: false,
      mode: "verify",
      bundlePath: resolve(values.verify),
      rootDir,
      lockfilePath: values.lockfile,
      checkLiveLockfile: Boolean(values["verify-lockfile"]),
      checkDiskFiles: Boolean(values["check-files"]),
      outPath: values.out ? resolve(values.out) : null,
      format,
    };
  }

  const targets = positionals.length > 0 ? positionals : [join(DEFAULT_TEST_DIR, "results")];
  return {
    help: false,
    mode: "pack",
    targets,
    rootDir,
    lockfilePath: values.lockfile,
    verifyLiveLockfile: Boolean(values["verify-lockfile"]),
    outPath: values.out ? resolve(values.out) : null,
    format,
  };
}

export function runPackRunsCli(argv: string[]): number {
  let parsed: ParsedPackRunsCli;
  try {
    parsed = parsePackRunsArgs(argv);
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}\n\n${PACK_RUNS_USAGE}`);
    return PACK_RUNS_EXIT.USAGE_ERROR;
  }

  if (parsed.help) {
    console.log(PACK_RUNS_USAGE);
    return PACK_RUNS_EXIT.OK;
  }

  try {
    if (parsed.mode === "pack") {
      const bundle = packRunArtifacts({
        targets: parsed.targets,
        rootDir: parsed.rootDir,
        lockfilePath: parsed.lockfilePath,
        verifyLiveLockfile: parsed.verifyLiveLockfile,
      });

      const serialized = serializeRunArtifactBundle(bundle);
      if (parsed.outPath) {
        const safeOut = assertSafeOutputPath(parsed.outPath);
        mkdirSync(dirname(safeOut), { recursive: true });
        writeFileSync(safeOut, serialized, "utf8");

        const summaryText =
          parsed.format === "json"
            ? JSON.stringify(
                {
                  ok: true,
                  outPath: safeOut,
                  bundleDigest: bundle.bundleDigest,
                  lockfileRootDigest: bundle.lockfile.rootDigest,
                  summary: bundle.summary,
                },
                null,
                2,
              )
            : parsed.format === "markdown"
              ? formatPackSummaryMarkdown(bundle, safeOut).trimEnd()
              : formatPackSummaryText(bundle, safeOut);
        console.log(summaryText);
      } else if (parsed.format === "json") {
        console.log(serialized.trimEnd());
      } else if (parsed.format === "markdown") {
        console.log(formatPackSummaryMarkdown(bundle, null).trimEnd());
      } else {
        console.log(formatPackSummaryText(bundle, null));
      }
      return PACK_RUNS_EXIT.OK;
    }

    // Verify mode.
    if (!existsSync(parsed.bundlePath)) {
      throw new Error(`bundle file not found: ${parsed.bundlePath}`);
    }
    const st = lstatSync(parsed.bundlePath);
    if (st.isSymbolicLink()) {
      throw new Error(`refusing to verify symlinked bundle path: ${parsed.bundlePath}`);
    }
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(readFileSync(parsed.bundlePath, "utf8"));
    } catch (err) {
      throw new Error(`invalid bundle JSON: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }

    const report = verifyRunArtifactBundle(rawJson, basename(parsed.bundlePath), {
      rootDir: parsed.rootDir,
      lockfilePath: parsed.lockfilePath,
      checkLiveLockfile: parsed.checkLiveLockfile,
      checkDiskFiles: parsed.checkDiskFiles,
    });

    const rendered =
      parsed.format === "json"
        ? JSON.stringify(report, null, 2) + "\n"
        : parsed.format === "markdown"
          ? formatVerifyReportMarkdown(report)
          : formatVerifyReportText(report) + "\n";

    if (parsed.outPath) {
      const safeOut = assertSafeOutputPath(parsed.outPath);
      mkdirSync(dirname(safeOut), { recursive: true });
      writeFileSync(safeOut, rendered, "utf8");
    } else {
      console.log(rendered.trimEnd());
    }

    return report.ok ? PACK_RUNS_EXIT.OK : PACK_RUNS_EXIT.VERIFY_FAIL;
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    return PACK_RUNS_EXIT.USAGE_ERROR;
  }
}

if (import.meta.main) {
  process.exit(runPackRunsCli(Bun.argv.slice(2)));
}
