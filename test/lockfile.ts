import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_TEST_DIR } from "./lib.ts";
import { DEFAULT_FIXTURE_ID } from "./suites.ts";

export const DEFAULT_LOCKFILE_REL_PATH = "test/fixtures.lock.json";

export const LOCKFILE_EXIT = {
  OK: 0,
  DRIFT: 1,
  USAGE_ERROR: 2,
} as const;

export type LockfileCategory = "template" | "fixture" | "prompt";
export type LockfileOutputFormat = "text" | "markdown" | "json";

export type LockfileEntry = {
  path: string;
  category: LockfileCategory;
  fixtureId: string | null;
  bytes: number;
  sha256: string;
};

export type FixtureDigestSummary = {
  id: string;
  files: number;
  digest: string;
};

export type FixtureLockfile = {
  schemaVersion: 1;
  algorithm: "sha256";
  eolNormalized: true;
  rootDigest: string;
  templatesDigest: string;
  summary: {
    totalFiles: number;
    templateFiles: number;
    fixtureCount: number;
  };
  fixtures: Record<string, FixtureDigestSummary>;
  entries: LockfileEntry[];
};

export type ModifiedLockEntry = {
  path: string;
  expectedSha256: string;
  actualSha256: string;
};

export type LockfileVerifyReport = {
  schemaVersion: 1;
  ok: boolean;
  lockfilePath: string;
  checkedFiles: number;
  expectedRootDigest: string;
  actualRootDigest: string;
  added: string[];
  removed: string[];
  modified: ModifiedLockEntry[];
  digestMismatches: string[];
};

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;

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

function collectFilesSorted(dirPath: string, out: string[]): void {
  if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) return;
  const names = readdirSync(dirPath).toSorted(compareCodepoint);
  for (const name of names) {
    if (name === ".DS_Store") continue;
    const full = join(dirPath, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      collectFilesSorted(full, out);
    } else if (st.isFile()) {
      out.push(full);
    }
  }
}

function classifyLockedPath(relPosix: string): { category: LockfileCategory; fixtureId: string | null } {
  if (relPosix.startsWith("templates/")) {
    return { category: "template", fixtureId: null };
  }
  if (relPosix.startsWith("test/small-you/")) {
    return { category: "prompt", fixtureId: DEFAULT_FIXTURE_ID };
  }
  if (relPosix.startsWith("test/fixture/")) {
    return { category: "fixture", fixtureId: DEFAULT_FIXTURE_ID };
  }
  const suiteMatch = relPosix.match(/^test\/fixtures\/([^/]+)\/(.*)$/);
  if (suiteMatch?.[1]) {
    const fixtureId = suiteMatch[1];
    const rest = suiteMatch[2] ?? "";
    const category: LockfileCategory = rest.startsWith("prompts/") ? "prompt" : "fixture";
    return { category, fixtureId };
  }
  return { category: "fixture", fixtureId: null };
}

function hashEntriesCanonical(entries: readonly LockfileEntry[]): string {
  const payload = entries
    .map((e) => `${e.path}\0${e.category}\0${e.fixtureId ?? ""}\0${e.bytes}\0${e.sha256}\n`)
    .join("");
  return sha256Hex(payload);
}

export function defaultRepoRoot(): string {
  return resolve(dirname(DEFAULT_TEST_DIR));
}

export function generateFixtureLockfile(repoRoot = defaultRepoRoot()): FixtureLockfile {
  const resolvedRoot = resolve(repoRoot);
  const rootsToScan = [
    join(resolvedRoot, "templates"),
    join(resolvedRoot, "test/small-you"),
    join(resolvedRoot, "test/fixture"),
    join(resolvedRoot, "test/fixtures"),
  ];

  const filePaths: string[] = [];
  for (const dir of rootsToScan) {
    collectFilesSorted(dir, filePaths);
  }

  const entries: LockfileEntry[] = [];
  for (const fullPath of filePaths) {
    const relPosix = relative(resolvedRoot, fullPath).replaceAll("\\", "/");
    const rawText = readFileSync(fullPath, "utf8");
    const normalized = rawText.replace(/\r\n/g, "\n");
    const { category, fixtureId } = classifyLockedPath(relPosix);
    entries.push({
      path: relPosix,
      category,
      fixtureId,
      bytes: Buffer.byteLength(normalized, "utf8"),
      sha256: sha256Hex(normalized),
    });
  }

  const sortedEntries = entries.toSorted((a, b) => compareCodepoint(a.path, b.path));

  const templateEntries = sortedEntries.filter((e) => e.category === "template");
  const templatesDigest = hashEntriesCanonical(templateEntries);

  const fixtureGroups = new Map<string, LockfileEntry[]>();
  for (const entry of sortedEntries) {
    if (!entry.fixtureId) continue;
    let list = fixtureGroups.get(entry.fixtureId);
    if (!list) {
      list = [];
      fixtureGroups.set(entry.fixtureId, list);
    }
    list.push(entry);
  }

  const fixtures: Record<string, FixtureDigestSummary> = {};
  const fixtureIds = [...fixtureGroups.keys()].toSorted(compareCodepoint);
  for (const id of fixtureIds) {
    const group = fixtureGroups.get(id)!;
    fixtures[id] = {
      id,
      files: group.length,
      digest: hashEntriesCanonical(group),
    };
  }

  const rootDigest = hashEntriesCanonical(sortedEntries);

  return {
    schemaVersion: 1,
    algorithm: "sha256",
    eolNormalized: true,
    rootDigest,
    templatesDigest,
    summary: {
      totalFiles: sortedEntries.length,
      templateFiles: templateEntries.length,
      fixtureCount: fixtureIds.length,
    },
    fixtures,
    entries: sortedEntries,
  };
}

export function serializeFixtureLockfile(lockfile: FixtureLockfile): string {
  return JSON.stringify(lockfile, null, 2) + "\n";
}

export function validateLockfileSchema(raw: unknown, sourceLabel = "fixtures.lock.json"): {
  valid: boolean;
  errors: string[];
  lockfile: FixtureLockfile | null;
} {
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { valid: false, errors: [`${sourceLabel}: expected JSON object`], lockfile: null };
  }
  if (raw.schemaVersion !== 1) {
    errors.push(`${sourceLabel}: schemaVersion must be 1`);
  }
  if (raw.algorithm !== "sha256") {
    errors.push(`${sourceLabel}: algorithm must be "sha256"`);
  }
  if (raw.eolNormalized !== true) {
    errors.push(`${sourceLabel}: eolNormalized must be true`);
  }
  if (typeof raw.rootDigest !== "string" || !SHA256_HEX_REGEX.test(raw.rootDigest)) {
    errors.push(`${sourceLabel}: invalid rootDigest`);
  }
  if (typeof raw.templatesDigest !== "string" || !SHA256_HEX_REGEX.test(raw.templatesDigest)) {
    errors.push(`${sourceLabel}: invalid templatesDigest`);
  }
  if (!isPlainObject(raw.fixtures)) {
    errors.push(`${sourceLabel}: fixtures must be an object`);
  }
  if (!Array.isArray(raw.entries)) {
    errors.push(`${sourceLabel}: entries must be an array`);
  } else {
    const seen = new Set<string>();
    for (let i = 0; i < raw.entries.length; i++) {
      const e = raw.entries[i];
      if (!isPlainObject(e)) {
        errors.push(`${sourceLabel}: entries[${i}] must be an object`);
        continue;
      }
      if (typeof e.path !== "string" || !e.path.trim()) {
        errors.push(`${sourceLabel}: entries[${i}].path must be a non-empty string`);
      } else if (seen.has(e.path)) {
        errors.push(`${sourceLabel}: duplicate entry path "${e.path}"`);
      } else {
        seen.add(e.path);
      }
      if (e.category !== "template" && e.category !== "fixture" && e.category !== "prompt") {
        errors.push(`${sourceLabel}: entries[${i}].category is invalid`);
      }
      if (e.fixtureId !== null && (typeof e.fixtureId !== "string" || !e.fixtureId.trim())) {
        errors.push(`${sourceLabel}: entries[${i}].fixtureId must be string or null`);
      }
      if (typeof e.bytes !== "number" || !Number.isSafeInteger(e.bytes) || e.bytes < 0) {
        errors.push(`${sourceLabel}: entries[${i}].bytes must be a non-negative integer`);
      }
      if (typeof e.sha256 !== "string" || !SHA256_HEX_REGEX.test(e.sha256)) {
        errors.push(`${sourceLabel}: entries[${i}].sha256 must be a 64-char hex sha256 digest`);
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors, lockfile: null };
  }
  return { valid: true, errors: [], lockfile: raw as FixtureLockfile };
}

export function verifyFixtureLockfile(
  expected: FixtureLockfile,
  actual: FixtureLockfile,
  lockfilePath = DEFAULT_LOCKFILE_REL_PATH,
): LockfileVerifyReport {
  const expectedMap = new Map(expected.entries.map((e) => [e.path, e]));
  const actualMap = new Map(actual.entries.map((e) => [e.path, e]));

  const added: string[] = [];
  const removed: string[] = [];
  const modified: ModifiedLockEntry[] = [];
  const digestMismatches: string[] = [];

  for (const [path, actualEntry] of actualMap) {
    const expEntry = expectedMap.get(path);
    if (!expEntry) {
      added.push(path);
    } else if (
      expEntry.sha256 !== actualEntry.sha256 ||
      expEntry.bytes !== actualEntry.bytes ||
      expEntry.category !== actualEntry.category ||
      expEntry.fixtureId !== actualEntry.fixtureId
    ) {
      modified.push({
        path,
        expectedSha256: expEntry.sha256,
        actualSha256: actualEntry.sha256,
      });
    }
  }

  for (const path of expectedMap.keys()) {
    if (!actualMap.has(path)) {
      removed.push(path);
    }
  }

  if (expected.rootDigest !== actual.rootDigest) {
    digestMismatches.push(`rootDigest mismatch: expected ${expected.rootDigest}, actual ${actual.rootDigest}`);
  }
  if (expected.templatesDigest !== actual.templatesDigest) {
    digestMismatches.push(
      `templatesDigest mismatch: expected ${expected.templatesDigest}, actual ${actual.templatesDigest}`,
    );
  }

  const allFixtureIds = new Set([...Object.keys(expected.fixtures), ...Object.keys(actual.fixtures)]);
  for (const id of [...allFixtureIds].toSorted(compareCodepoint)) {
    const expF = expected.fixtures[id];
    const actF = actual.fixtures[id];
    if (!expF || !actF || expF.digest !== actF.digest || expF.files !== actF.files) {
      digestMismatches.push(
        `fixture "${id}" digest mismatch: expected ${expF?.digest ?? "missing"}, actual ${actF?.digest ?? "missing"}`,
      );
    }
  }

  const sortedAdded = added.toSorted(compareCodepoint);
  const sortedRemoved = removed.toSorted(compareCodepoint);
  const sortedModified = modified.toSorted((a, b) => compareCodepoint(a.path, b.path));

  const ok =
    sortedAdded.length === 0 &&
    sortedRemoved.length === 0 &&
    sortedModified.length === 0 &&
    digestMismatches.length === 0;

  return {
    schemaVersion: 1,
    ok,
    lockfilePath,
    checkedFiles: actual.entries.length,
    expectedRootDigest: expected.rootDigest,
    actualRootDigest: actual.rootDigest,
    added: sortedAdded,
    removed: sortedRemoved,
    modified: sortedModified,
    digestMismatches,
  };
}

export function formatLockfileVerifyText(report: LockfileVerifyReport): string {
  const status = report.ok ? "VERIFIED" : "DRIFT";
  const lines = [
    `lock-fixtures [${status}] files=${report.checkedFiles} root=${report.actualRootDigest.slice(0, 12)} added=${report.added.length} removed=${report.removed.length} modified=${report.modified.length}`,
  ];
  for (const p of report.added) lines.push(`  + added: ${p}`);
  for (const p of report.removed) lines.push(`  - removed: ${p}`);
  for (const m of report.modified) {
    lines.push(`  ~ modified: ${m.path} (${m.expectedSha256.slice(0, 12)} -> ${m.actualSha256.slice(0, 12)})`);
  }
  for (const d of report.digestMismatches) {
    lines.push(`  ! ${d}`);
  }
  return lines.join("\n");
}

export function formatLockfileVerifyMarkdown(report: LockfileVerifyReport): string {
  const lines: string[] = [];
  lines.push("# Fixture Lockfile Verification");
  lines.push("");
  lines.push(`- Status: **${report.ok ? "VERIFIED" : "DRIFT DETECTED"}** | Checked files: ${report.checkedFiles}`);
  lines.push(`- Expected root SHA-256: \`${report.expectedRootDigest}\``);
  lines.push(`- Actual root SHA-256: \`${report.actualRootDigest}\``);
  if (!report.ok) {
    lines.push("");
    lines.push("## Drift Details");
    lines.push("");
    for (const p of report.added) lines.push(`- Added: \`${p}\``);
    for (const p of report.removed) lines.push(`- Removed: \`${p}\``);
    for (const m of report.modified) {
      lines.push(`- Modified: \`${m.path}\` (\`${m.expectedSha256.slice(0, 12)}\` -> \`${m.actualSha256.slice(0, 12)}\`)`);
    }
    for (const d of report.digestMismatches) lines.push(`- ${d}`);
  }
  return lines.join("\n");
}

export const LOCK_FIXTURES_USAGE = [
  "Usage:",
  "  bun test/lockfile.ts [--lockfile <path>] [--root <repo-root>] [--stdout] [--format text|md|json]",
  "  bun test/lockfile.ts --verify [--lockfile <path>] [--root <repo-root>] [--format text|md|json]",
  "  bun test/lockfile.ts --help",
].join("\n");

export type ParsedLockFixturesCli =
  | { mode: "help" }
  | {
      mode: "generate" | "verify";
      lockfile?: string;
      root?: string;
      stdout: boolean;
      format: LockfileOutputFormat;
    };

function normalizeFormat(raw: string): LockfileOutputFormat {
  const lower = raw.trim().toLowerCase();
  if (lower === "text" || lower === "table") return "text";
  if (lower === "md" || lower === "markdown") return "markdown";
  if (lower === "json") return "json";
  throw new Error(`unknown --format "${raw}" (expected: text, markdown, json)`);
}

export function parseLockFixturesArgs(argv: string[]): ParsedLockFixturesCli {
  let parsed: {
    values: {
      verify?: boolean;
      lockfile?: string;
      root?: string;
      stdout?: boolean;
      format?: string;
      help?: boolean;
    };
    positionals: string[];
  };
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        verify: { type: "boolean", default: false },
        lockfile: { type: "string" },
        root: { type: "string" },
        stdout: { type: "boolean", default: false },
        format: { type: "string", default: "text" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new Error(`${String(err)}\n\n${LOCK_FIXTURES_USAGE}`, { cause: err });
  }

  if (parsed.values.help) return { mode: "help" };
  if (parsed.positionals.length > 0) {
    throw new Error(`unexpected positional arguments: ${parsed.positionals.join(", ")}`);
  }

  return {
    mode: parsed.values.verify ? "verify" : "generate",
    lockfile: parsed.values.lockfile?.trim() || undefined,
    root: parsed.values.root?.trim() || undefined,
    stdout: Boolean(parsed.values.stdout),
    format: normalizeFormat(parsed.values.format ?? "text"),
  };
}

export function runLockFixturesCli(argv: string[]): number {
  let cli: ParsedLockFixturesCli;
  try {
    cli = parseLockFixturesArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return LOCKFILE_EXIT.USAGE_ERROR;
  }

  if (cli.mode === "help") {
    console.log(LOCK_FIXTURES_USAGE);
    return LOCKFILE_EXIT.OK;
  }

  const repoRoot = cli.root ? resolve(cli.root) : defaultRepoRoot();
  if (!existsSync(repoRoot)) {
    console.error(`repository root not found: ${repoRoot}`);
    return LOCKFILE_EXIT.USAGE_ERROR;
  }

  const lockfilePath = cli.lockfile
    ? isAbsolute(cli.lockfile)
      ? cli.lockfile
      : resolve(cli.lockfile)
    : join(repoRoot, DEFAULT_LOCKFILE_REL_PATH);

  const actual = generateFixtureLockfile(repoRoot);

  if (cli.mode === "verify") {
    if (!existsSync(lockfilePath)) {
      console.error(`lockfile not found: ${lockfilePath} (run lock-fixtures to generate it)`);
      return LOCKFILE_EXIT.USAGE_ERROR;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(lockfilePath, "utf8"));
    } catch (err) {
      console.error(`invalid lockfile JSON at ${lockfilePath}: ${String(err)}`);
      return LOCKFILE_EXIT.USAGE_ERROR;
    }
    const schemaCheck = validateLockfileSchema(raw, lockfilePath);
    if (!schemaCheck.valid || !schemaCheck.lockfile) {
      for (const err of schemaCheck.errors) console.error(`ERROR: ${err}`);
      return LOCKFILE_EXIT.DRIFT;
    }

    const report = verifyFixtureLockfile(schemaCheck.lockfile, actual, lockfilePath);
    const rendered =
      cli.format === "json"
        ? JSON.stringify(report, null, 2)
        : cli.format === "markdown"
          ? formatLockfileVerifyMarkdown(report)
          : formatLockfileVerifyText(report);
    console.log(rendered);
    return report.ok ? LOCKFILE_EXIT.OK : LOCKFILE_EXIT.DRIFT;
  }

  const serialized = serializeFixtureLockfile(actual);
  if (cli.stdout) {
    process.stdout.write(serialized);
    return LOCKFILE_EXIT.OK;
  }

  mkdirSync(dirname(lockfilePath), { recursive: true });
  writeFileSync(lockfilePath, serialized);
  if (cli.format === "json") {
    console.log(JSON.stringify(actual, null, 2));
  } else {
    console.log(
      `wrote ${lockfilePath} (${actual.summary.totalFiles} files, ${actual.summary.fixtureCount} fixtures, root=${actual.rootDigest.slice(0, 12)})`,
    );
  }
  return LOCKFILE_EXIT.OK;
}

if (import.meta.main) {
  process.exit(runLockFixturesCli(Bun.argv.slice(2)));
}
