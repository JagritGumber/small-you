#!/usr/bin/env bun
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { CONDITIONS, isCondition } from "./lib.ts";
import { DEFAULT_MODEL_PRICING, normalizeModelRateKey } from "./metrics.ts";
import { scrubText } from "./scrubber.ts";

export type VerifyConfigOutputFormat = "text" | "markdown" | "json";
export type ConfigDiagnosticSeverity = "error" | "warn" | "info";
export type ConfigDiagnosticCategory = "json_config" | "env_config" | "pricing" | "boundary" | "archive";

export const VERIFY_CONFIG_EXIT = {
  OK: 0,
  FAIL: 1,
  USAGE_ERROR: 2,
} as const;

export type ConfigDiagnostic = {
  severity: ConfigDiagnosticSeverity;
  category: ConfigDiagnosticCategory;
  code: string;
  path: string;
  message: string;
  remediation: string;
};

export type VerifyConfigReport = {
  schemaVersion: 1;
  ok: boolean;
  workspaceRoot: string;
  configPath: string | null;
  pricingPath: string | null;
  envFilePath: string | null;
  summary: {
    errors: number;
    warnings: number;
    info: number;
    checkedJsonConfigs: number;
    checkedPricingModels: number;
    checkedEnvKeys: number;
    checkedBoundaries: number;
  };
  diagnostics: ConfigDiagnostic[];
};

export type ArchiveFileEntry = {
  path: string;
  bytes: number;
  sha256: string;
  content: string;
};

export type EvalWorkspaceArchive = {
  schemaVersion: 1;
  format: "small-you-workspace-archive";
  algorithm: "sha256";
  eolNormalized: true;
  archiveSha256: string;
  summary: {
    fileCount: number;
    totalBytes: number;
    scrubClean: boolean;
  };
  files: ArchiveFileEntry[];
};

export type ArchiveVerificationReport = {
  schemaVersion: 1;
  ok: boolean;
  archivePath: string;
  fileCount: number;
  totalBytes: number;
  expectedArchiveSha256: string | null;
  actualArchiveSha256: string;
  piiFindingsCount: number;
  diagnostics: ConfigDiagnostic[];
};

export type VerifyWorkspaceConfigOptions = {
  workspaceRoot?: string;
  configPath?: string;
  pricingPath?: string;
  envFilePath?: string;
  envValues?: Record<string, string | undefined>;
  requireConfig?: boolean;
};

export type ExportArchiveOptions = {
  workspaceRoot?: string;
  configPath?: string;
  allowScrub?: boolean;
};

const ALLOWED_CONFIG_KEYS = new Set([
  "owner",
  "repo",
  "rulesMaxLines",
  "conditions",
  "fixtures",
  "prechecks",
  "pricing",
  "archiveDir",
]);

const ALLOWED_RATE_KEYS = new Set(["inputPer1M", "outputPer1M", "defaultOutputTokens"]);

const SENSITIVE_FILE_RE = /(?:^|\/)(?:\.env(?:\..+)?|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*secret.*\.json)$/i;
const SKIP_DIR_NAMES = new Set([".git", "node_modules", "dist", ".next", ".cache", "coverage"]);
const SHA256_RE = /^[0-9a-f]{64}$/;
const PLACEHOLDER_SECRET_RE = /^(?:changeme|replace[-_ ]?me|your[-_ ]?(?:api[-_ ]?)?key(?:[-_ ]?here)?|xxx+|todo|<[^>]+>|example|dummy|placeholder)$/i;
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]*$/;

const KNOWN_SMALL_YOU_ENV_KEYS = new Set([
  "GEMINI_API_KEY",
  "OPENAI_API_KEY",
  "SMALL_YOU_SEED",
  "SMALL_YOU_RUNS",
  "SMALL_YOU_TIMEOUT_MS",
  "SMALL_YOU_MAX_BUDGET_USD",
  "SMALL_YOU_STRICT",
  "SMALL_YOU_DEFAULT_FORMAT",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toPosixRelative(rootDir: string, absPath: string): string {
  const rel = relative(rootDir, absPath).split(sep).join("/");
  return rel || ".";
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function normalizeEol(content: string): string {
  return content.replace(/\r\n/g, "\n");
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isSafeRelativePath(relPath: string): boolean {
  if (!relPath || isAbsolute(relPath)) return false;
  if (relPath.includes("\0") || relPath.includes("\\")) return false;
  const segments = relPath.split("/");
  return segments.every((s) => s.length > 0 && s !== "." && s !== "..");
}

// Check for duplicate object keys at top-level JSON text.
function findDuplicateTopLevelJsonKeys(rawJson: string): string[] {
  const duplicates: string[] = [];
  const seen = new Set<string>();
  let depth = 0;
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < rawJson.length) {
    const ch = rawJson[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      if (depth === 1) {
        let j = i + 1;
        let strEsc = false;
        while (j < rawJson.length) {
          const c2 = rawJson[j]!;
          if (strEsc) {
            strEsc = false;
          } else if (c2 === "\\") {
            strEsc = true;
          } else if (c2 === '"') {
            break;
          }
          j++;
        }
        const keyLiteral = rawJson.slice(i, j + 1);
        let k = j + 1;
        while (k < rawJson.length && /\s/.test(rawJson[k]!)) k++;
        if (rawJson[k] === ":") {
          try {
            const keyName = JSON.parse(keyLiteral) as string;
            if (seen.has(keyName) && !duplicates.includes(keyName)) {
              duplicates.push(keyName);
            }
            seen.add(keyName);
          } catch {
            // Invalid JSON will be caught by JSON.parse.
          }
        }
        i = j + 1;
        continue;
      }
      inString = true;
      i++;
      continue;
    }

    if (ch === "{") depth++;
    else if (ch === "}") depth = Math.max(0, depth - 1);
    i++;
  }

  return duplicates;
}

export function validateDirectoryBoundary(
  workspaceRoot: string,
  targetPath: string,
  label: string,
  diagnostics: ConfigDiagnostic[],
): { ok: boolean; resolvedPath: string } {
  const rootReal = realpathSync(resolve(workspaceRoot));
  const cleaned = targetPath.trim();

  if (!cleaned) {
    diagnostics.push({
      severity: "error",
      category: "boundary",
      code: "BOUNDARY_EMPTY_PATH",
      path: label,
      message: `${label} path cannot be empty.`,
      remediation: "Provide a relative path inside the workspace root.",
    });
    return { ok: false, resolvedPath: rootReal };
  }

  if (cleaned.includes("\0")) {
    diagnostics.push({
      severity: "error",
      category: "boundary",
      code: "BOUNDARY_NULL_BYTE",
      path: label,
      message: `${label} contains a null byte.`,
      remediation: "Remove invalid control characters from configured paths.",
    });
    return { ok: false, resolvedPath: rootReal };
  }

  if (isAbsolute(cleaned)) {
    diagnostics.push({
      severity: "error",
      category: "boundary",
      code: "BOUNDARY_ABSOLUTE_PATH",
      path: label,
      message: `${label} uses absolute path "${cleaned}" instead of a workspace-relative path.`,
      remediation: "Replace with a relative path rooted inside the workspace directory.",
    });
    return { ok: false, resolvedPath: cleaned };
  }

  if (cleaned.split(/[\\/]+/).includes("..")) {
    diagnostics.push({
      severity: "error",
      category: "boundary",
      code: "BOUNDARY_PATH_TRAVERSAL",
      path: label,
      message: `${label} contains parent directory traversal (".."): "${cleaned}".`,
      remediation: "Keep all configured fixture, precheck, and archive paths strictly inside the workspace root.",
    });
    return { ok: false, resolvedPath: resolve(rootReal, cleaned) };
  }

  const resolvedTarget = resolve(rootReal, cleaned);
  if (!isInsideRoot(rootReal, resolvedTarget)) {
    diagnostics.push({
      severity: "error",
      category: "boundary",
      code: "BOUNDARY_ESCAPE",
      path: label,
      message: `${label} resolves outside the workspace root: "${cleaned}".`,
      remediation: "Adjust the path so it stays within the workspace directory.",
    });
    return { ok: false, resolvedPath: resolvedTarget };
  }

  // Walk every path segment from rootReal downward with lstatSync so broken symlinks
  // and non-existent paths beneath an external symlink directory cannot bypass checks.
  const relFromRoot = relative(rootReal, resolvedTarget);
  const segments = relFromRoot ? relFromRoot.split(sep).filter(Boolean) : [];
  let cursor = rootReal;
  let sawInternalSymlink = false;

  for (const seg of segments) {
    cursor = join(cursor, seg);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cursor);
    } catch {
      break;
    }

    if (st.isSymbolicLink()) {
      try {
        const realSeg = realpathSync(cursor);
        if (!isInsideRoot(rootReal, realSeg)) {
          diagnostics.push({
            severity: "error",
            category: "boundary",
            code: "BOUNDARY_SYMLINK_ESCAPE",
            path: label,
            message: `${label} ("${cleaned}") traverses a symlink pointing outside the workspace root.`,
            remediation: "Remove the external symlink and copy or relocate the target inside the workspace.",
          });
          return { ok: false, resolvedPath: resolvedTarget };
        }
        sawInternalSymlink = true;
      } catch {
        // Broken symlink: inspect its raw target to detect external escape attempts.
        let escapedTarget = true;
        try {
          const rawLink = readlinkSync(cursor);
          const resolvedLink = isAbsolute(rawLink) ? resolve(rawLink) : resolve(dirname(cursor), rawLink);
          escapedTarget = !isInsideRoot(rootReal, resolvedLink);
        } catch {
          escapedTarget = true;
        }
        if (escapedTarget) {
          diagnostics.push({
            severity: "error",
            category: "boundary",
            code: "BOUNDARY_SYMLINK_ESCAPE",
            path: label,
            message: `${label} ("${cleaned}") is a broken symlink pointing outside the workspace root.`,
            remediation: "Remove the broken external symlink from the workspace.",
          });
          return { ok: false, resolvedPath: resolvedTarget };
        }
        sawInternalSymlink = true;
      }
    }
  }

  if (existsSync(resolvedTarget)) {
    const realTarget = realpathSync(resolvedTarget);
    if (!isInsideRoot(rootReal, realTarget)) {
      diagnostics.push({
        severity: "error",
        category: "boundary",
        code: "BOUNDARY_SYMLINK_ESCAPE",
        path: label,
        message: `${label} ("${cleaned}") resolves outside the workspace root via symlink.`,
        remediation: "Remove the external symlink and copy or relocate the target inside the workspace.",
      });
      return { ok: false, resolvedPath: resolvedTarget };
    }
  }

  if (sawInternalSymlink) {
    diagnostics.push({
      severity: "warn",
      category: "boundary",
      code: "BOUNDARY_SYMLINK_INTERNAL",
      path: label,
      message: `${label} ("${cleaned}") traverses an internal symlink; archives skip symlinks for determinism.`,
      remediation: "Prefer regular files and directories inside the eval workspace.",
    });
  }

  return { ok: true, resolvedPath: resolvedTarget };
}

export function validatePricingTable(
  rawTable: unknown,
  sourceLabel: string,
  diagnostics: ConfigDiagnostic[],
): number {
  if (!isPlainObject(rawTable)) {
    diagnostics.push({
      severity: "error",
      category: "pricing",
      code: "PRICING_NOT_OBJECT",
      path: sourceLabel,
      message: "Pricing table must be a JSON object mapping model names to rate objects.",
      remediation: 'Use {"model-id": {"inputPer1M": 2, "outputPer1M": 10}}.',
    });
    return 0;
  }

  const keys = Object.keys(rawTable);
  if (keys.length === 0) {
    diagnostics.push({
      severity: "warn",
      category: "pricing",
      code: "PRICING_EMPTY",
      path: sourceLabel,
      message: "Pricing table contains 0 model entries.",
      remediation: "Add at least one model pricing entry or omit the custom pricing override.",
    });
    return 0;
  }

  const seenNormalized = new Map<string, string>();
  let checked = 0;

  for (const key of keys) {
    const trimmed = key.trim();
    if (!trimmed) {
      diagnostics.push({
        severity: "error",
        category: "pricing",
        code: "PRICING_EMPTY_KEY",
        path: sourceLabel,
        message: "Pricing table contains an empty model key.",
        remediation: "Remove blank model keys from the pricing table.",
      });
      continue;
    }

    const norm = normalizeModelRateKey(trimmed);
    const prev = seenNormalized.get(norm);
    if (prev && prev !== trimmed) {
      diagnostics.push({
        severity: "warn",
        category: "pricing",
        code: "PRICING_DUPLICATE_NORMALIZED_KEY",
        path: `${sourceLabel}:${trimmed}`,
        message: `Model keys "${prev}" and "${trimmed}" normalize to the same rate key "${norm}".`,
        remediation: `Keep a single canonical key "${norm}" in ${sourceLabel}.`,
      });
    } else {
      seenNormalized.set(norm, trimmed);
    }

    const entry = rawTable[key];
    if (!isPlainObject(entry)) {
      diagnostics.push({
        severity: "error",
        category: "pricing",
        code: "PRICING_ENTRY_NOT_OBJECT",
        path: `${sourceLabel}:${trimmed}`,
        message: `Pricing entry for "${trimmed}" must be an object.`,
        remediation: 'Specify {"inputPer1M": <number>, "outputPer1M": <number>}.',
      });
      continue;
    }

    for (const field of Object.keys(entry)) {
      if (!ALLOWED_RATE_KEYS.has(field)) {
        diagnostics.push({
          severity: "warn",
          category: "pricing",
          code: "PRICING_UNKNOWN_FIELD",
          path: `${sourceLabel}:${trimmed}.${field}`,
          message: `Unknown pricing field "${field}" on model "${trimmed}".`,
          remediation: `Allowed fields are: ${[...ALLOWED_RATE_KEYS].join(", ")}.`,
        });
      }
    }

    const inputRate = entry.inputPer1M;
    const outputRate = entry.outputPer1M;
    if (typeof inputRate !== "number" || !Number.isFinite(inputRate) || inputRate < 0) {
      diagnostics.push({
        severity: "error",
        category: "pricing",
        code: "PRICING_INVALID_INPUT_RATE",
        path: `${sourceLabel}:${trimmed}.inputPer1M`,
        message: `inputPer1M for "${trimmed}" must be a non-negative finite number.`,
        remediation: "Set inputPer1M to a numeric USD price per 1M input tokens (e.g. 2.5).",
      });
    } else if (inputRate > 500) {
      diagnostics.push({
        severity: "warn",
        category: "pricing",
        code: "PRICING_EXTREME_INPUT_RATE",
        path: `${sourceLabel}:${trimmed}.inputPer1M`,
        message: `inputPer1M for "${trimmed}" is unusually high (${inputRate} USD/1M tokens).`,
        remediation: "Verify units are USD per 1,000,000 tokens.",
      });
    }

    if (typeof outputRate !== "number" || !Number.isFinite(outputRate) || outputRate < 0) {
      diagnostics.push({
        severity: "error",
        category: "pricing",
        code: "PRICING_INVALID_OUTPUT_RATE",
        path: `${sourceLabel}:${trimmed}.outputPer1M`,
        message: `outputPer1M for "${trimmed}" must be a non-negative finite number.`,
        remediation: "Set outputPer1M to a numeric USD price per 1M output tokens (e.g. 10).",
      });
    } else if (outputRate > 1000) {
      diagnostics.push({
        severity: "warn",
        category: "pricing",
        code: "PRICING_EXTREME_OUTPUT_RATE",
        path: `${sourceLabel}:${trimmed}.outputPer1M`,
        message: `outputPer1M for "${trimmed}" is unusually high (${outputRate} USD/1M tokens).`,
        remediation: "Verify units are USD per 1,000,000 tokens.",
      });
    }

    if (entry.defaultOutputTokens !== undefined) {
      const tok = entry.defaultOutputTokens;
      if (typeof tok !== "number" || !Number.isSafeInteger(tok) || tok < 0 || tok > 200_000) {
        diagnostics.push({
          severity: "error",
          category: "pricing",
          code: "PRICING_INVALID_DEFAULT_OUTPUT_TOKENS",
          path: `${sourceLabel}:${trimmed}.defaultOutputTokens`,
          message: `defaultOutputTokens for "${trimmed}" must be an integer between 0 and 200000.`,
          remediation: "Set defaultOutputTokens to a non-negative integer token estimate.",
        });
      }
    }

    checked++;
  }

  return checked;
}

export function parseEnvFileContent(
  content: string,
  sourceLabel: string,
  diagnostics: ConfigDiagnostic[],
): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = normalizeEol(content).split("\n");

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const raw = (lines[i] ?? "").trim();
    if (!raw || raw.startsWith("#")) continue;

    const eqIdx = raw.indexOf("=");
    if (eqIdx <= 0) {
      diagnostics.push({
        severity: "error",
        category: "env_config",
        code: "ENV_MALFORMED_LINE",
        path: `${sourceLabel}:L${lineNum}`,
        message: `Malformed env assignment on line ${lineNum} (expected KEY=VALUE).`,
        remediation: "Use KEY=VALUE syntax or comment the line with #.",
      });
      continue;
    }

    const key = raw.slice(0, eqIdx).trim().replace(/^export\s+/, "");
    let value = raw.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }

    if (!ENV_KEY_RE.test(key)) {
      diagnostics.push({
        severity: "error",
        category: "env_config",
        code: "ENV_INVALID_KEY",
        path: `${sourceLabel}:L${lineNum}`,
        message: `Invalid environment variable name "${key}" on line ${lineNum}.`,
        remediation: "Environment variable names must match ^[A-Z][A-Z0-9_]*$.",
      });
      continue;
    }

    if (Object.hasOwn(out, key)) {
      diagnostics.push({
        severity: "warn",
        category: "env_config",
        code: "ENV_DUPLICATE_KEY",
        path: `${sourceLabel}:L${lineNum}`,
        message: `Duplicate env variable "${key}" redefined on line ${lineNum}.`,
        remediation: `Keep a single definition of ${key} in ${sourceLabel}.`,
      });
    }
    out[key] = value;
  }

  return out;
}

export function validateEnvConfigShape(
  envValues: Record<string, string | undefined>,
  sourceLabel: string,
  diagnostics: ConfigDiagnostic[],
): number {
  let checked = 0;

  for (const key of Object.keys(envValues).toSorted()) {
    const val = envValues[key];
    if (val === undefined) continue;
    checked++;

    if (key === "GEMINI_API_KEY" || key === "OPENAI_API_KEY") {
      const trimmed = val.trim();
      if (!trimmed) {
        diagnostics.push({
          severity: "error",
          category: "env_config",
          code: "ENV_EMPTY_SECRET",
          path: `${sourceLabel}:${key}`,
          message: `${key} is defined but empty.`,
          remediation: `Provide a valid credential or unset ${key} when running offline mock/replay tests.`,
        });
      } else if (/\s/.test(trimmed)) {
        diagnostics.push({
          severity: "error",
          category: "env_config",
          code: "ENV_SECRET_WHITESPACE",
          path: `${sourceLabel}:${key}`,
          message: `${key} contains whitespace characters (value redacted).`,
          remediation: `Strip stray spaces or newlines from ${key}.`,
        });
      } else if (PLACEHOLDER_SECRET_RE.test(trimmed) || trimmed.length < 8) {
        diagnostics.push({
          severity: "warn",
          category: "env_config",
          code: "ENV_PLACEHOLDER_SECRET",
          path: `${sourceLabel}:${key}`,
          message: `${key} looks like a placeholder or truncated key (value redacted).`,
          remediation: `Replace ${key} with a real credential before running live provider evals.`,
        });
      }
      continue;
    }

    if (key === "SMALL_YOU_SEED") {
      if (!/^\d+$/.test(val.trim())) {
        diagnostics.push({
          severity: "error",
          category: "env_config",
          code: "ENV_INVALID_SEED",
          path: `${sourceLabel}:${key}`,
          message: `SMALL_YOU_SEED must be a non-negative integer, got "${val}".`,
          remediation: "Set SMALL_YOU_SEED to a non-negative integer such as 42.",
        });
      }
      continue;
    }

    if (key === "SMALL_YOU_RUNS") {
      const n = Number(val.trim());
      if (!Number.isInteger(n) || n < 1 || n > 100) {
        diagnostics.push({
          severity: "error",
          category: "env_config",
          code: "ENV_INVALID_RUNS",
          path: `${sourceLabel}:${key}`,
          message: `SMALL_YOU_RUNS must be an integer between 1 and 100, got "${val}".`,
          remediation: "Set SMALL_YOU_RUNS to an integer such as 1, 2, or 3.",
        });
      }
      continue;
    }

    if (key === "SMALL_YOU_TIMEOUT_MS") {
      const n = Number(val.trim());
      if (!Number.isInteger(n) || n < 1000 || n > 1_800_000) {
        diagnostics.push({
          severity: "error",
          category: "env_config",
          code: "ENV_INVALID_TIMEOUT_MS",
          path: `${sourceLabel}:${key}`,
          message: `SMALL_YOU_TIMEOUT_MS must be an integer between 1000 and 1800000, got "${val}".`,
          remediation: "Set SMALL_YOU_TIMEOUT_MS in milliseconds (for example 60000).",
        });
      }
      continue;
    }

    if (key === "SMALL_YOU_MAX_BUDGET_USD") {
      const n = Number(val.trim());
      if (!Number.isFinite(n) || n < 0) {
        diagnostics.push({
          severity: "error",
          category: "env_config",
          code: "ENV_INVALID_MAX_BUDGET",
          path: `${sourceLabel}:${key}`,
          message: `SMALL_YOU_MAX_BUDGET_USD must be a non-negative finite number, got "${val}".`,
          remediation: "Set SMALL_YOU_MAX_BUDGET_USD to a numeric USD cap (for example 5.0).",
        });
      }
      continue;
    }

    if (key === "SMALL_YOU_STRICT") {
      if (!/^(?:0|1|true|false)$/i.test(val.trim())) {
        diagnostics.push({
          severity: "error",
          category: "env_config",
          code: "ENV_INVALID_STRICT",
          path: `${sourceLabel}:${key}`,
          message: `SMALL_YOU_STRICT must be true, false, 1, or 0, got "${val}".`,
          remediation: "Set SMALL_YOU_STRICT to true or false.",
        });
      }
      continue;
    }

    if (key === "SMALL_YOU_DEFAULT_FORMAT") {
      if (!["text", "md", "markdown", "json"].includes(val.trim().toLowerCase())) {
        diagnostics.push({
          severity: "error",
          category: "env_config",
          code: "ENV_INVALID_DEFAULT_FORMAT",
          path: `${sourceLabel}:${key}`,
          message: `SMALL_YOU_DEFAULT_FORMAT must be text, md, markdown, or json, got "${val}".`,
          remediation: "Set SMALL_YOU_DEFAULT_FORMAT to text, md, or json.",
        });
      }
      continue;
    }

    if (key.startsWith("SMALL_YOU_") && !KNOWN_SMALL_YOU_ENV_KEYS.has(key)) {
      diagnostics.push({
        severity: "warn",
        category: "env_config",
        code: "ENV_UNKNOWN_SMALL_YOU_KEY",
        path: `${sourceLabel}:${key}`,
        message: `Unknown SMALL_YOU_* environment key "${key}".`,
        remediation: `Supported SMALL_YOU_* keys are: ${[...KNOWN_SMALL_YOU_ENV_KEYS].filter((k) => k.startsWith("SMALL_YOU_")).join(", ")}.`,
      });
    }
  }

  return checked;
}

function resolveDefaultConfigPath(workspaceRoot: string): string | null {
  const nested = join(workspaceRoot, ".small-you", "small-you.json");
  if (existsSync(nested)) return nested;
  const direct = join(workspaceRoot, "small-you.json");
  if (existsSync(direct)) return direct;
  return null;
}

export function verifyWorkspaceConfig(opts: VerifyWorkspaceConfigOptions = {}): VerifyConfigReport {
  const workspaceRoot = resolve(opts.workspaceRoot ?? process.cwd());
  const diagnostics: ConfigDiagnostic[] = [];

  if (!existsSync(workspaceRoot) || !statSync(workspaceRoot).isDirectory()) {
    diagnostics.push({
      severity: "error",
      category: "boundary",
      code: "WORKSPACE_NOT_FOUND",
      path: workspaceRoot,
      message: `Workspace directory does not exist: ${workspaceRoot}`,
      remediation: "Pass an existing workspace directory path.",
    });
    return {
      schemaVersion: 1,
      ok: false,
      workspaceRoot,
      configPath: null,
      pricingPath: null,
      envFilePath: null,
      summary: {
        errors: 1,
        warnings: 0,
        info: 0,
        checkedJsonConfigs: 0,
        checkedPricingModels: 0,
        checkedEnvKeys: 0,
        checkedBoundaries: 1,
      },
      diagnostics,
    };
  }

  let checkedJsonConfigs = 0;
  let checkedPricingModels = 0;
  let checkedEnvKeys = 0;
  let checkedBoundaries = 0;

  // 1. Validate built-in DEFAULT_MODEL_PRICING table.
  checkedPricingModels += validatePricingTable(DEFAULT_MODEL_PRICING, "builtin:DEFAULT_MODEL_PRICING", diagnostics);

  // 2. Validate explicit or discovered small-you.json config.
  let resolvedConfigPath: string | null = null;
  if (opts.configPath) {
    resolvedConfigPath = resolve(workspaceRoot, opts.configPath);
    checkedBoundaries++;
    if (!isInsideRoot(realpathSync(workspaceRoot), existsSync(resolvedConfigPath) ? realpathSync(resolvedConfigPath) : resolvedConfigPath)) {
      diagnostics.push({
        severity: "error",
        category: "boundary",
        code: "BOUNDARY_CONFIG_ESCAPE",
        path: opts.configPath,
        message: `Config path "${opts.configPath}" lies outside workspace root.`,
        remediation: "Store small-you.json inside the workspace directory.",
      });
    }
    if (!existsSync(resolvedConfigPath)) {
      diagnostics.push({
        severity: "error",
        category: "json_config",
        code: "CONFIG_NOT_FOUND",
        path: opts.configPath,
        message: `Config file not found: ${opts.configPath}`,
        remediation: "Create .small-you/small-you.json via small-you init or pass a valid --config path.",
      });
    }
  } else {
    resolvedConfigPath = resolveDefaultConfigPath(workspaceRoot);
    if (!resolvedConfigPath && opts.requireConfig) {
      diagnostics.push({
        severity: "error",
        category: "json_config",
        code: "CONFIG_REQUIRED_MISSING",
        path: ".small-you/small-you.json",
        message: "Required small-you.json config was not found in workspace.",
        remediation: "Run small-you init to scaffold .small-you/small-you.json.",
      });
    }
  }

  if (resolvedConfigPath && existsSync(resolvedConfigPath)) {
    checkedJsonConfigs++;
    const relConfig = toPosixRelative(workspaceRoot, resolvedConfigPath);
    const rawText = readFileSync(resolvedConfigPath, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      diagnostics.push({
        severity: "error",
        category: "json_config",
        code: "CONFIG_INVALID_JSON",
        path: relConfig,
        message: `Invalid JSON in ${relConfig}: ${err instanceof Error ? err.message : String(err)}`,
        remediation: "Fix JSON syntax errors in small-you.json.",
      });
      parsed = null;
    }

    if (parsed !== null) {
      for (const dupKey of findDuplicateTopLevelJsonKeys(rawText)) {
        diagnostics.push({
          severity: "error",
          category: "json_config",
          code: "CONFIG_DUPLICATE_KEY",
          path: `${relConfig}:${dupKey}`,
          message: `Duplicate top-level key "${dupKey}" in ${relConfig}.`,
          remediation: `Remove the duplicate "${dupKey}" entry.`,
        });
      }

      if (!isPlainObject(parsed)) {
        diagnostics.push({
          severity: "error",
          category: "json_config",
          code: "CONFIG_NOT_OBJECT",
          path: relConfig,
          message: "small-you.json must contain a top-level JSON object.",
          remediation: 'Replace the file content with a JSON object (e.g. {"owner": "...", "repo": "org/repo"}).',
        });
      } else {
        for (const key of Object.keys(parsed)) {
          if (!ALLOWED_CONFIG_KEYS.has(key)) {
            diagnostics.push({
              severity: "warn",
              category: "json_config",
              code: "CONFIG_UNKNOWN_KEY",
              path: `${relConfig}:${key}`,
              message: `Unknown config key "${key}" in ${relConfig}.`,
              remediation: `Allowed keys: ${[...ALLOWED_CONFIG_KEYS].join(", ")}.`,
            });
          }
        }

        if (parsed.owner !== undefined && (typeof parsed.owner !== "string" || !parsed.owner.trim())) {
          diagnostics.push({
            severity: "error",
            category: "json_config",
            code: "CONFIG_INVALID_OWNER",
            path: `${relConfig}:owner`,
            message: '"owner" must be a non-empty string.',
            remediation: 'Set "owner" to the human owner name.',
          });
        }

        if (parsed.repo !== undefined) {
          if (typeof parsed.repo !== "string" || !parsed.repo.trim()) {
            diagnostics.push({
              severity: "error",
              category: "json_config",
              code: "CONFIG_INVALID_REPO",
              path: `${relConfig}:repo`,
              message: '"repo" must be a non-empty string.',
              remediation: 'Set "repo" to "org/name".',
            });
          } else if (!/^[^/\s]+\/[^/\s]+$/.test(parsed.repo.trim())) {
            diagnostics.push({
              severity: "warn",
              category: "json_config",
              code: "CONFIG_REPO_FORMAT",
              path: `${relConfig}:repo`,
              message: `"repo" value "${parsed.repo}" does not match "org/repo" format.`,
              remediation: 'Use "owner/repository" format for "repo".',
            });
          }
        }

        if (parsed.rulesMaxLines !== undefined) {
          if (
            typeof parsed.rulesMaxLines !== "number" ||
            !Number.isSafeInteger(parsed.rulesMaxLines) ||
            parsed.rulesMaxLines < 5 ||
            parsed.rulesMaxLines > 100
          ) {
            diagnostics.push({
              severity: "error",
              category: "json_config",
              code: "CONFIG_INVALID_RULES_MAX_LINES",
              path: `${relConfig}:rulesMaxLines`,
              message: '"rulesMaxLines" must be an integer between 5 and 100.',
              remediation: "Set rulesMaxLines to an integer in [5, 100] (default 30).",
            });
          }
        }

        if (parsed.conditions !== undefined) {
          if (!Array.isArray(parsed.conditions) || parsed.conditions.length === 0) {
            diagnostics.push({
              severity: "error",
              category: "json_config",
              code: "CONFIG_INVALID_CONDITIONS",
              path: `${relConfig}:conditions`,
              message: `"conditions" must be a non-empty array of: ${CONDITIONS.join(", ")}.`,
              remediation: 'Use ["bare", "small-you", "answered"].',
            });
          } else {
            const seenConds = new Set<string>();
            for (const c of parsed.conditions) {
              if (typeof c !== "string" || !isCondition(c)) {
                diagnostics.push({
                  severity: "error",
                  category: "json_config",
                  code: "CONFIG_INVALID_CONDITION",
                  path: `${relConfig}:conditions`,
                  message: `Invalid condition "${String(c)}" (valid: ${CONDITIONS.join(", ")}).`,
                  remediation: `Use only supported conditions: ${CONDITIONS.join(", ")}.`,
                });
              } else if (seenConds.has(c)) {
                diagnostics.push({
                  severity: "warn",
                  category: "json_config",
                  code: "CONFIG_DUPLICATE_CONDITION",
                  path: `${relConfig}:conditions`,
                  message: `Duplicate condition "${c}" in conditions array.`,
                  remediation: `List "${c}" only once.`,
                });
              } else {
                seenConds.add(c);
              }
            }
          }
        }

        if (parsed.fixtures !== undefined) {
          if (!Array.isArray(parsed.fixtures)) {
            diagnostics.push({
              severity: "error",
              category: "json_config",
              code: "CONFIG_INVALID_FIXTURES",
              path: `${relConfig}:fixtures`,
              message: '"fixtures" must be an array of workspace-relative directory paths.',
              remediation: 'Set "fixtures" to an array of relative paths, e.g. ["fixtures/starter"].',
            });
          } else {
            for (let idx = 0; idx < parsed.fixtures.length; idx++) {
              const entry = parsed.fixtures[idx];
              if (typeof entry !== "string") {
                diagnostics.push({
                  severity: "error",
                  category: "json_config",
                  code: "CONFIG_INVALID_FIXTURE_ENTRY",
                  path: `${relConfig}:fixtures[${idx}]`,
                  message: `fixtures[${idx}] must be a string path.`,
                  remediation: "Use a relative directory path string.",
                });
              } else {
                checkedBoundaries++;
                validateDirectoryBoundary(workspaceRoot, entry, `${relConfig}:fixtures[${idx}]`, diagnostics);
              }
            }
          }
        }

        if (parsed.prechecks !== undefined) {
          if (!Array.isArray(parsed.prechecks)) {
            diagnostics.push({
              severity: "error",
              category: "json_config",
              code: "CONFIG_INVALID_PRECHECKS",
              path: `${relConfig}:prechecks`,
              message: '"prechecks" must be an array of relative script paths.',
              remediation: 'Set "prechecks" to an array of script filenames inside .small-you/.',
            });
          } else {
            const configDirRel = toPosixRelative(workspaceRoot, dirname(resolvedConfigPath));
            for (let idx = 0; idx < parsed.prechecks.length; idx++) {
              const entry = parsed.prechecks[idx];
              if (typeof entry !== "string") {
                diagnostics.push({
                  severity: "error",
                  category: "json_config",
                  code: "CONFIG_INVALID_PRECHECK_ENTRY",
                  path: `${relConfig}:prechecks[${idx}]`,
                  message: `prechecks[${idx}] must be a string path.`,
                  remediation: "Use a relative script filename such as precheck-main-moved.sh.",
                });
              } else {
                checkedBoundaries++;
                const relPrecheck = configDirRel === "." ? entry : `${configDirRel}/${entry}`;
                validateDirectoryBoundary(workspaceRoot, relPrecheck, `${relConfig}:prechecks[${idx}]`, diagnostics);
              }
            }
          }
        }

        if (parsed.archiveDir !== undefined) {
          if (typeof parsed.archiveDir !== "string") {
            diagnostics.push({
              severity: "error",
              category: "json_config",
              code: "CONFIG_INVALID_ARCHIVE_DIR",
              path: `${relConfig}:archiveDir`,
              message: '"archiveDir" must be a workspace-relative directory path string.',
              remediation: 'Set "archiveDir" to a relative directory such as "archives".',
            });
          } else {
            checkedBoundaries++;
            validateDirectoryBoundary(workspaceRoot, parsed.archiveDir, `${relConfig}:archiveDir`, diagnostics);
          }
        }

        if (parsed.pricing !== undefined) {
          checkedPricingModels += validatePricingTable(parsed.pricing, `${relConfig}:pricing`, diagnostics);
        }
      }
    }
  }

  // 3. Validate external pricing JSON file when provided.
  let resolvedPricingPath: string | null = null;
  if (opts.pricingPath) {
    resolvedPricingPath = resolve(workspaceRoot, opts.pricingPath);
    if (!existsSync(resolvedPricingPath)) {
      diagnostics.push({
        severity: "error",
        category: "pricing",
        code: "PRICING_FILE_NOT_FOUND",
        path: opts.pricingPath,
        message: `Pricing file not found: ${opts.pricingPath}`,
        remediation: "Pass an existing JSON pricing file path.",
      });
    } else {
      const rawPricing = readFileSync(resolvedPricingPath, "utf8");
      try {
        const parsedPricing: unknown = JSON.parse(rawPricing);
        checkedPricingModels += validatePricingTable(parsedPricing, toPosixRelative(workspaceRoot, resolvedPricingPath), diagnostics);
      } catch (err) {
        diagnostics.push({
          severity: "error",
          category: "pricing",
          code: "PRICING_INVALID_JSON",
          path: opts.pricingPath,
          message: `Invalid JSON in pricing file: ${err instanceof Error ? err.message : String(err)}`,
          remediation: "Fix JSON syntax in the pricing file.",
        });
      }
    }
  }

  // 4. Validate env config shape (only when explicitly supplied via --env-file or envValues; never silently reads .env).
  let resolvedEnvFilePath: string | null = null;
  if (opts.envFilePath) {
    resolvedEnvFilePath = resolve(workspaceRoot, opts.envFilePath);
    if (!existsSync(resolvedEnvFilePath)) {
      diagnostics.push({
        severity: "error",
        category: "env_config",
        code: "ENV_FILE_NOT_FOUND",
        path: opts.envFilePath,
        message: `Env file not found: ${opts.envFilePath}`,
        remediation: "Provide a valid path to an env config file.",
      });
    } else {
      const envMap = parseEnvFileContent(
        readFileSync(resolvedEnvFilePath, "utf8"),
        toPosixRelative(workspaceRoot, resolvedEnvFilePath),
        diagnostics,
      );
      checkedEnvKeys += validateEnvConfigShape(envMap, toPosixRelative(workspaceRoot, resolvedEnvFilePath), diagnostics);
    }
  }
  if (opts.envValues) {
    checkedEnvKeys += validateEnvConfigShape(opts.envValues, "env", diagnostics);
  }

  // 5. Validate directory boundaries of discovered suite.json fixtures under test/fixtures or fixtures/.
  for (const fixturesRel of ["test/fixtures", "fixtures"]) {
    const fixturesDir = join(workspaceRoot, fixturesRel);
    if (!existsSync(fixturesDir) || !statSync(fixturesDir).isDirectory()) continue;
    for (const entry of readdirSync(fixturesDir).toSorted()) {
      const fxDir = join(fixturesDir, entry);
      if (!statSync(fxDir).isDirectory()) continue;
      const suiteJson = join(fxDir, "suite.json");
      if (!existsSync(suiteJson)) continue;
      try {
        const rawSuite: unknown = JSON.parse(readFileSync(suiteJson, "utf8"));
        if (!isPlainObject(rawSuite)) continue;
        for (const field of ["ticketsFile", "pagesDir", "promptsDir"] as const) {
          const val = rawSuite[field];
          if (typeof val === "string" && val.trim()) {
            checkedBoundaries++;
            const combinedRel = `${fixturesRel}/${entry}/${val.trim()}`;
            validateDirectoryBoundary(workspaceRoot, combinedRel, `${fixturesRel}/${entry}/suite.json:${field}`, diagnostics);
          }
        }
      } catch {
        // Invalid suite.json is reported by doctor/lint-fixtures; keep boundary check resilient.
      }
    }
  }

  const errors = diagnostics.filter((d) => d.severity === "error").length;
  const warnings = diagnostics.filter((d) => d.severity === "warn").length;
  const info = diagnostics.filter((d) => d.severity === "info").length;

  return {
    schemaVersion: 1,
    ok: errors === 0,
    workspaceRoot,
    configPath: resolvedConfigPath,
    pricingPath: resolvedPricingPath,
    envFilePath: resolvedEnvFilePath,
    summary: {
      errors,
      warnings,
      info,
      checkedJsonConfigs,
      checkedPricingModels,
      checkedEnvKeys,
      checkedBoundaries,
    },
    diagnostics,
  };
}

function walkSafeFiles(
  rootReal: string,
  dirAbs: string,
  collected: Map<string, string>,
): void {
  if (!existsSync(dirAbs)) return;
  const lst = lstatSync(dirAbs);
  if (lst.isSymbolicLink() || !lst.isDirectory()) return;

  for (const name of readdirSync(dirAbs).toSorted()) {
    if (SKIP_DIR_NAMES.has(name)) continue;
    const childAbs = join(dirAbs, name);
    const childLstat = lstatSync(childAbs);
    if (childLstat.isSymbolicLink()) continue;
    const childReal = realpathSync(childAbs);
    if (!isInsideRoot(rootReal, childReal)) continue;

    const relPosix = toPosixRelative(rootReal, childReal);
    if (SENSITIVE_FILE_RE.test(relPosix)) continue;

    if (childLstat.isDirectory()) {
      walkSafeFiles(rootReal, childReal, collected);
    } else if (childLstat.isFile()) {
      collected.set(relPosix, childReal);
    }
  }
}

export function computeArchiveSha256(files: readonly ArchiveFileEntry[]): string {
  const manifest = files.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 }));
  return sha256Hex(JSON.stringify(manifest));
}

export function exportEvalWorkspaceArchive(opts: ExportArchiveOptions = {}): EvalWorkspaceArchive {
  const workspaceRoot = resolve(opts.workspaceRoot ?? process.cwd());
  if (!existsSync(workspaceRoot) || !statSync(workspaceRoot).isDirectory()) {
    throw new Error(`workspace directory not found: ${workspaceRoot}`);
  }
  const rootReal = realpathSync(workspaceRoot);
  const collected = new Map<string, string>();

  const candidateDirs = [
    ".small-you",
    "templates",
    "fixtures",
    "test/small-you",
    "test/fixture",
    "test/fixtures",
  ];
  for (const relDir of candidateDirs) {
    walkSafeFiles(rootReal, join(rootReal, relDir), collected);
  }

  const candidateFiles = ["small-you.json", "test/fixtures.lock.json"];
  if (opts.configPath) {
    const absCfg = resolve(rootReal, opts.configPath);
    if (existsSync(absCfg) && !lstatSync(absCfg).isSymbolicLink()) {
      const realCfg = realpathSync(absCfg);
      if (isInsideRoot(rootReal, realCfg)) {
        const relCfg = toPosixRelative(rootReal, realCfg);
        if (!SENSITIVE_FILE_RE.test(relCfg)) {
          collected.set(relCfg, realCfg);
        }
      }
    }
  }

  for (const relFile of candidateFiles) {
    const absFile = join(rootReal, relFile);
    if (!existsSync(absFile)) continue;
    if (lstatSync(absFile).isSymbolicLink()) continue;
    const realFile = realpathSync(absFile);
    if (!isInsideRoot(rootReal, realFile)) continue;
    if (!statSync(realFile).isFile()) continue;
    collected.set(relFile, realFile);
  }

  if (collected.size === 0) {
    throw new Error(`no eval workspace files found under ${workspaceRoot}`);
  }

  const files: ArchiveFileEntry[] = [];
  let totalBytes = 0;

  for (const relPath of [...collected.keys()].toSorted()) {
    const absPath = collected.get(relPath)!;
    const raw = normalizeEol(readFileSync(absPath, "utf8"));
    const scrubResult = scrubText(raw);
    if (scrubResult.findings.length > 0 && !opts.allowScrub) {
      throw new Error(
        `refusing to export unredacted PII/secret in ${relPath} (${scrubResult.findings.length} finding(s)); scrub first or pass --allow-scrub`,
      );
    }
    const content = opts.allowScrub ? scrubResult.scrubbed : raw;
    const bytes = Buffer.byteLength(content, "utf8");
    const sha256 = sha256Hex(content);
    totalBytes += bytes;
    files.push({ path: relPath, bytes, sha256, content });
  }

  const archiveSha256 = computeArchiveSha256(files);
  const fullPiiCheck = scrubText(files.map((f) => f.content).join("\n"));

  return {
    schemaVersion: 1,
    format: "small-you-workspace-archive",
    algorithm: "sha256",
    eolNormalized: true,
    archiveSha256,
    summary: {
      fileCount: files.length,
      totalBytes,
      scrubClean: fullPiiCheck.findings.length === 0,
    },
    files,
  };
}

export function verifyEvalWorkspaceArchive(archivePath: string): ArchiveVerificationReport {
  const diagnostics: ConfigDiagnostic[] = [];
  const resolved = resolve(archivePath);

  if (!existsSync(resolved)) {
    diagnostics.push({
      severity: "error",
      category: "archive",
      code: "ARCHIVE_NOT_FOUND",
      path: archivePath,
      message: `Archive file not found: ${archivePath}`,
      remediation: "Generate an archive with small-you verify-config --export-archive <path>.",
    });
    return {
      schemaVersion: 1,
      ok: false,
      archivePath: resolved,
      fileCount: 0,
      totalBytes: 0,
      expectedArchiveSha256: null,
      actualArchiveSha256: "",
      piiFindingsCount: 0,
      diagnostics,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolved, "utf8"));
  } catch (err) {
    diagnostics.push({
      severity: "error",
      category: "archive",
      code: "ARCHIVE_INVALID_JSON",
      path: archivePath,
      message: `Invalid archive JSON: ${err instanceof Error ? err.message : String(err)}`,
      remediation: "Re-export the archive using small-you verify-config --export-archive.",
    });
    return {
      schemaVersion: 1,
      ok: false,
      archivePath: resolved,
      fileCount: 0,
      totalBytes: 0,
      expectedArchiveSha256: null,
      actualArchiveSha256: "",
      piiFindingsCount: 0,
      diagnostics,
    };
  }

  if (
    !isPlainObject(parsed) ||
    parsed.schemaVersion !== 1 ||
    parsed.format !== "small-you-workspace-archive" ||
    !Array.isArray(parsed.files)
  ) {
    diagnostics.push({
      severity: "error",
      category: "archive",
      code: "ARCHIVE_SCHEMA_INVALID",
      path: archivePath,
      message: 'Archive must be a schemaVersion 1 "small-you-workspace-archive" with a "files" array.',
      remediation: "Re-generate the archive with small-you verify-config --export-archive.",
    });
    return {
      schemaVersion: 1,
      ok: false,
      archivePath: resolved,
      fileCount: 0,
      totalBytes: 0,
      expectedArchiveSha256: null,
      actualArchiveSha256: "",
      piiFindingsCount: 0,
      diagnostics,
    };
  }

  const seenPaths = new Set<string>();
  const validEntries: ArchiveFileEntry[] = [];
  let totalBytes = 0;
  let piiFindingsCount = 0;

  for (let i = 0; i < parsed.files.length; i++) {
    const item = parsed.files[i];
    if (
      !isPlainObject(item) ||
      typeof item.path !== "string" ||
      typeof item.bytes !== "number" ||
      typeof item.sha256 !== "string" ||
      typeof item.content !== "string"
    ) {
      diagnostics.push({
        severity: "error",
        category: "archive",
        code: "ARCHIVE_ENTRY_INVALID",
        path: `${archivePath}:files[${i}]`,
        message: `Archive entry files[${i}] has invalid shape.`,
        remediation: "Re-export the archive from a clean workspace.",
      });
      continue;
    }

    if (!isSafeRelativePath(item.path)) {
      diagnostics.push({
        severity: "error",
        category: "boundary",
        code: "ARCHIVE_UNSAFE_PATH",
        path: item.path,
        message: `Unsafe relative path "${item.path}" in archive.`,
        remediation: "Archive paths must be normalized relative POSIX paths without '..'.",
      });
    }

    if (SENSITIVE_FILE_RE.test(item.path)) {
      diagnostics.push({
        severity: "error",
        category: "archive",
        code: "ARCHIVE_SENSITIVE_FILE",
        path: item.path,
        message: `Archive contains restricted secret/env file "${item.path}".`,
        remediation: "Never bundle .env or key material in eval workspace archives.",
      });
    }

    if (seenPaths.has(item.path)) {
      diagnostics.push({
        severity: "error",
        category: "archive",
        code: "ARCHIVE_DUPLICATE_PATH",
        path: item.path,
        message: `Duplicate file path "${item.path}" in archive.`,
        remediation: "Re-export the archive cleanly.",
      });
    }
    seenPaths.add(item.path);

    const actualBytes = Buffer.byteLength(item.content, "utf8");
    if (actualBytes !== item.bytes) {
      diagnostics.push({
        severity: "error",
        category: "archive",
        code: "ARCHIVE_BYTES_MISMATCH",
        path: item.path,
        message: `Byte count mismatch for ${item.path} (recorded ${item.bytes}, actual ${actualBytes}).`,
        remediation: "Re-export the archive; content may have been modified.",
      });
    }

    const actualSha = sha256Hex(item.content);
    if (!SHA256_RE.test(item.sha256) || actualSha !== item.sha256) {
      diagnostics.push({
        severity: "error",
        category: "archive",
        code: "ARCHIVE_FILE_SHA_MISMATCH",
        path: item.path,
        message: `SHA-256 mismatch for ${item.path}.`,
        remediation: "Archive file content was altered; re-export from trusted workspace.",
      });
    }

    const scrub = scrubText(item.content);
    if (scrub.findings.length > 0) {
      piiFindingsCount += scrub.findings.length;
      diagnostics.push({
        severity: "error",
        category: "archive",
        code: "ARCHIVE_PII_DETECTED",
        path: item.path,
        message: `Detected ${scrub.findings.length} unredacted PII/secret finding(s) in archived file ${item.path}.`,
        remediation: "Scrub the source file and re-export the archive.",
      });
    }

    totalBytes += actualBytes;
    validEntries.push({
      path: item.path,
      bytes: item.bytes,
      sha256: item.sha256,
      content: item.content,
    });
  }

  const actualArchiveSha256 = computeArchiveSha256(validEntries);
  const expectedArchiveSha256 = typeof parsed.archiveSha256 === "string" ? parsed.archiveSha256 : null;
  if (!expectedArchiveSha256 || expectedArchiveSha256 !== actualArchiveSha256) {
    diagnostics.push({
      severity: "error",
      category: "archive",
      code: "ARCHIVE_DIGEST_MISMATCH",
      path: basename(resolved),
      message: `Archive root SHA-256 mismatch (expected ${expectedArchiveSha256 ?? "missing"}, computed ${actualArchiveSha256}).`,
      remediation: "Re-export the archive; manifest integrity check failed.",
    });
  }

  return {
    schemaVersion: 1,
    ok: diagnostics.every((d) => d.severity !== "error"),
    archivePath: resolved,
    fileCount: validEntries.length,
    totalBytes,
    expectedArchiveSha256,
    actualArchiveSha256,
    piiFindingsCount,
    diagnostics,
  };
}

export function formatVerifyConfigText(report: VerifyConfigReport): string {
  const lines: string[] = [];
  const status = report.ok ? "PASS" : "FAIL";
  lines.push(
    `verify-config: ${status} (errors=${report.summary.errors}, warnings=${report.summary.warnings}, configs=${report.summary.checkedJsonConfigs}, pricing_models=${report.summary.checkedPricingModels}, env_keys=${report.summary.checkedEnvKeys}, boundaries=${report.summary.checkedBoundaries})`,
  );
  if (report.diagnostics.length === 0) {
    lines.push("All JSON config shapes, pricing tables, env shapes, and directory boundaries are valid.");
    return lines.join("\n");
  }
  for (const d of report.diagnostics) {
    lines.push(`[${d.severity.toUpperCase()}] ${d.code} (${d.path}): ${d.message}`);
    lines.push(`  remediation: ${d.remediation}`);
  }
  return lines.join("\n");
}

export function formatVerifyConfigMarkdown(report: VerifyConfigReport): string {
  const lines: string[] = [];
  const status = report.ok ? "PASS" : "FAIL";
  lines.push(`# Workspace Config Verification [${status}]`);
  lines.push("");
  lines.push(`- Workspace root: \`${report.workspaceRoot}\``);
  lines.push(`- Errors: ${report.summary.errors} | Warnings: ${report.summary.warnings}`);
  lines.push(
    `- Checked: json_configs=${report.summary.checkedJsonConfigs}, pricing_models=${report.summary.checkedPricingModels}, env_keys=${report.summary.checkedEnvKeys}, boundaries=${report.summary.checkedBoundaries}`,
  );
  lines.push("");

  if (report.diagnostics.length === 0) {
    lines.push("No config, pricing, env, or directory-boundary issues found.");
    return lines.join("\n");
  }

  lines.push("| Severity | Category | Code | Path | Message | Remediation |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const d of report.diagnostics) {
    lines.push(
      `| ${d.severity.toUpperCase()} | ${d.category} | ${d.code} | \`${d.path}\` | ${d.message.replace(/\|/g, "\\|")} | ${d.remediation.replace(/\|/g, "\\|")} |`,
    );
  }
  return lines.join("\n");
}

const VERIFY_CONFIG_USAGE = [
  "Usage: small-you verify-config [workspace-dir] [options]",
  "",
  "Validate small-you JSON/env config shapes, model pricing tables, and directory",
  "boundaries cleanly offline, or export and verify a safe PII-free workspace archive.",
  "",
  "Options:",
  "  --config <file>             Explicit small-you.json path to validate",
  "  --require-config            Fail if no small-you.json is found in workspace",
  "  --pricing <file>            Validate a custom model pricing JSON table",
  "  --env-file <file>           Validate an env config file shape (never prints secret values)",
  "  --export-archive <file>     Export a canonical SHA-256 eval workspace archive JSON",
  "  --allow-scrub               Redact PII/secrets during --export-archive instead of failing",
  "  --verify-archive <file>     Verify an exported eval workspace archive JSON offline",
  "  --strict                    Treat warnings as failures",
  "  --format <text|md|json>     Output format (default: text)",
  "  --out <file>                Write report to file",
  "  -h, --help                  Show this help message",
].join("\n");

export function runVerifyConfigCli(
  argv: string[],
  opts: { cwd?: string } = {},
): number {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        config: { type: "string" },
        "require-config": { type: "boolean", default: false },
        pricing: { type: "string" },
        "env-file": { type: "string" },
        "export-archive": { type: "string" },
        "allow-scrub": { type: "boolean", default: false },
        "verify-archive": { type: "string" },
        strict: { type: "boolean", default: false },
        format: { type: "string", default: "text" },
        out: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    console.error(`verify-config: ${err instanceof Error ? err.message : String(err)}`);
    console.error(VERIFY_CONFIG_USAGE);
    return VERIFY_CONFIG_EXIT.USAGE_ERROR;
  }

  if (parsed.values.help) {
    console.log(VERIFY_CONFIG_USAGE);
    return VERIFY_CONFIG_EXIT.OK;
  }

  const rawFormat = String(parsed.values.format ?? "text").toLowerCase();
  if (!["text", "md", "markdown", "json"].includes(rawFormat)) {
    console.error(`verify-config: invalid --format "${rawFormat}" (expected text, md, or json)`);
    return VERIFY_CONFIG_EXIT.USAGE_ERROR;
  }
  const format: VerifyConfigOutputFormat =
    rawFormat === "md" || rawFormat === "markdown" ? "markdown" : rawFormat === "json" ? "json" : "text";

  const cwd = opts.cwd ?? process.cwd();
  const workspaceRoot = resolve(cwd, parsed.positionals[0] ?? ".");

  const emit = (rendered: string): void => {
    if (typeof parsed.values.out === "string" && parsed.values.out.trim()) {
      const outPath = resolve(cwd, parsed.values.out.trim());
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${rendered}\n`, "utf8");
    } else {
      console.log(rendered);
    }
  };

  try {
    // Mode A: Verify an exported workspace archive.
    if (typeof parsed.values["verify-archive"] === "string") {
      const archReport = verifyEvalWorkspaceArchive(resolve(cwd, parsed.values["verify-archive"]));
      const rendered =
        format === "json"
          ? JSON.stringify(archReport, null, 2)
          : format === "markdown"
            ? [
                `# Eval Workspace Archive Verification [${archReport.ok ? "PASS" : "FAIL"}]`,
                "",
                `- Archive: \`${archReport.archivePath}\``,
                `- Files: ${archReport.fileCount} (${archReport.totalBytes} bytes)`,
                `- Digest: \`${archReport.actualArchiveSha256}\``,
                `- PII findings: ${archReport.piiFindingsCount}`,
                ...(archReport.diagnostics.length > 0
                  ? [
                      "",
                      ...archReport.diagnostics.map((d) => `- [${d.severity.toUpperCase()}] ${d.code} (${d.path}): ${d.message}`),
                    ]
                  : []),
              ].join("\n")
            : [
                `verify-config archive: ${archReport.ok ? "PASS" : "FAIL"} (${archReport.fileCount} files, ${archReport.totalBytes} bytes, sha256=${archReport.actualArchiveSha256.slice(0, 12)})`,
                ...archReport.diagnostics.map((d) => `[${d.severity.toUpperCase()}] ${d.code} (${d.path}): ${d.message}`),
              ].join("\n");
      emit(rendered);
      return archReport.ok ? VERIFY_CONFIG_EXIT.OK : VERIFY_CONFIG_EXIT.FAIL;
    }

    // Mode B: Validate config (always runs before optional archive export).
    const report = verifyWorkspaceConfig({
      workspaceRoot,
      configPath: typeof parsed.values.config === "string" ? parsed.values.config : undefined,
      pricingPath: typeof parsed.values.pricing === "string" ? parsed.values.pricing : undefined,
      envFilePath: typeof parsed.values["env-file"] === "string" ? parsed.values["env-file"] : undefined,
      requireConfig: Boolean(parsed.values["require-config"]),
    });

    const strict = Boolean(parsed.values.strict);
    const configPassed = report.ok && (!strict || report.summary.warnings === 0);

    if (typeof parsed.values["export-archive"] === "string") {
      if (!configPassed) {
        emit(
          format === "json"
            ? JSON.stringify(report, null, 2)
            : format === "markdown"
              ? formatVerifyConfigMarkdown(report)
              : formatVerifyConfigText(report),
        );
        return VERIFY_CONFIG_EXIT.FAIL;
      }

      const archive = exportEvalWorkspaceArchive({
        workspaceRoot,
        configPath: typeof parsed.values.config === "string" ? parsed.values.config : undefined,
        allowScrub: Boolean(parsed.values["allow-scrub"]),
      });
      const archiveOut = resolve(cwd, parsed.values["export-archive"]);
      mkdirSync(dirname(archiveOut), { recursive: true });
      writeFileSync(archiveOut, JSON.stringify(archive, null, 2) + "\n", "utf8");

      const exportSummary =
        format === "json"
          ? JSON.stringify(
              {
                ok: true,
                archivePath: archiveOut,
                archiveSha256: archive.archiveSha256,
                summary: archive.summary,
                configReport: report.summary,
              },
              null,
              2,
            )
          : format === "markdown"
            ? [
                "# Eval Workspace Archive Export [PASS]",
                "",
                `- Archive path: \`${archiveOut}\``,
                `- Files archived: ${archive.summary.fileCount} (${archive.summary.totalBytes} bytes)`,
                `- Root SHA-256: \`${archive.archiveSha256}\``,
                `- Scrub clean: ${String(archive.summary.scrubClean)}`,
              ].join("\n")
            : `verify-config export: PASS (${archive.summary.fileCount} files, ${archive.summary.totalBytes} bytes, sha256=${archive.archiveSha256.slice(0, 12)}) -> ${archiveOut}`;

      emit(exportSummary);
      return VERIFY_CONFIG_EXIT.OK;
    }

    const rendered =
      format === "json"
        ? JSON.stringify(report, null, 2)
        : format === "markdown"
          ? formatVerifyConfigMarkdown(report)
          : formatVerifyConfigText(report);

    emit(rendered);
    return configPassed ? VERIFY_CONFIG_EXIT.OK : VERIFY_CONFIG_EXIT.FAIL;
  } catch (err) {
    console.error(`verify-config: ${err instanceof Error ? err.message : String(err)}`);
    return VERIFY_CONFIG_EXIT.USAGE_ERROR;
  }
}

if (import.meta.main) {
  process.exit(runVerifyConfigCli(Bun.argv.slice(2)));
}
