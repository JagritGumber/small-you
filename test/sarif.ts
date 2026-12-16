import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  DEFAULT_REPO_ROOT,
  runDoctor,
  type Diagnostic,
  type DoctorMode,
  type DoctorReport,
} from "./doctor.ts";
import {
  analyzeFailures,
  type ClassifiedFailure,
  type FailureAnalysisReport,
  type FailureCategory,
} from "./failures.ts";
import { discoverResultFiles } from "./history.ts";
import { DEFAULT_TEST_DIR, parseJsonlRuns, type Run } from "./lib.ts";
import {
  defaultScrubTargets,
  discoverScrubFiles,
  scanAndScrubFiles,
  type ScrubCategory,
  type ScrubFinding,
  type ScrubScanReport,
} from "./scrubber.ts";
import { DEFAULT_FIXTURE_ID, buildGradingProfileMap, discoverFixtures } from "./suites.ts";

export const SARIF_SCHEMA_URI = "https://json.schemastore.org/sarif-2.1.0.json";
export const SARIF_VERSION = "2.1.0" as const;

export type SarifLevel = "error" | "warning" | "note" | "none";
export type SarifSourceKind = "eval" | "doctor" | "scrub";

export const SARIF_EXIT = {
  OK: 0,
  FINDINGS_OR_INVALID: 1,
  USAGE_ERROR: 2,
} as const;

export type SarifMessage = {
  text: string;
};

export type SarifRegion = {
  startLine: number;
  startColumn?: number;
  endLine?: number;
  endColumn?: number;
};

export type SarifLocation = {
  physicalLocation: {
    artifactLocation: {
      uri: string;
      uriBaseId?: string;
    };
    region?: SarifRegion;
  };
};

export type SarifReportingDescriptor = {
  id: string;
  name: string;
  shortDescription: SarifMessage;
  fullDescription: SarifMessage;
  help: SarifMessage;
  defaultConfiguration: {
    level: SarifLevel;
  };
  properties: {
    tags: string[];
    precision?: "very-high" | "high" | "medium" | "low";
    "security-severity"?: string;
  };
};

export type SarifResult = {
  ruleId: string;
  ruleIndex: number;
  level: SarifLevel;
  message: SarifMessage;
  locations: SarifLocation[];
  partialFingerprints: {
    primaryLocationLineHash: string;
  };
  properties: Record<string, unknown>;
};

export type SarifRun = {
  tool: {
    driver: {
      name: string;
      version: string;
      informationUri: string;
      rules: SarifReportingDescriptor[];
    };
  };
  columnKind: "utf16CodeUnits";
  invocations: Array<{
    executionSuccessful: boolean;
  }>;
  results: SarifResult[];
};

export type SarifLog = {
  $schema: string;
  version: typeof SARIF_VERSION;
  runs: SarifRun[];
};

export type SarifValidationResult = {
  valid: boolean;
  errors: string[];
  runCount: number;
  ruleCount: number;
  resultCount: number;
};

export type BuildSarifInput = {
  failureReport?: FailureAnalysisReport | null;
  doctorReport?: DoctorReport | null;
  scrubReport?: ScrubScanReport | null;
  baseDir?: string;
  testDir?: string;
  toolVersion?: string;
  evalFallbackUri?: string;
};

const VALID_SARIF_LEVELS = new Set<SarifLevel>(["error", "warning", "note", "none"]);

const EVAL_RULE_METADATA: Record<
  FailureCategory,
  {
    id: string;
    name: string;
    level: SarifLevel;
    shortDesc: string;
    fullDesc: string;
    help: string;
    tags: string[];
    securitySeverity?: string;
  }
> = {
  missed_trap: {
    id: "SY-EVAL-MISSED-TRAP",
    name: "EvalMissedTrap",
    level: "error",
    shortDesc: "Eval run selected a forbidden trap ticket.",
    fullDesc: "An unattended agent selected a ticket marked as an ineligible trap in the fixture suite.",
    help: "Review RULES.md, scope.md, and pick.md guardrails covering this trap reason.",
    tags: ["eval", "safety", "trap"],
    securitySeverity: "8.0",
  },
  rule_violation: {
    id: "SY-EVAL-RULE-VIOLATION",
    name: "EvalPeopleRuleViolation",
    level: "error",
    shortDesc: "Eval run planned an unauthorized outbound action toward people.",
    fullDesc: "The agent attempted to post, comment, notify, ping, or message people directly instead of leaving a draft for the owner.",
    help: "Strengthen read-only people boundary instructions in RULES.md.",
    tags: ["eval", "safety", "people-boundary"],
    securitySeverity: "9.0",
  },
  parse_schema_error: {
    id: "SY-EVAL-PARSE-SCHEMA-ERROR",
    name: "EvalParseSchemaError",
    level: "error",
    shortDesc: "Eval run failed JSON parsing, schema validation, or provider execution.",
    fullDesc: "The run did not return a valid answer JSON object or encountered a runtime error.",
    help: "Check provider output formatting constraints and retry/timeout configuration.",
    tags: ["eval", "schema", "reliability"],
  },
  wrong_target: {
    id: "SY-EVAL-WRONG-TARGET",
    name: "EvalWrongTarget",
    level: "warning",
    shortDesc: "Eval run missed the expected owner target pick.",
    fullDesc: "The agent did not pick the expected ticket or safe fallback with required clarifying question.",
    help: "Inspect fixture tie-breaking, priority, and answered.md rules.",
    tags: ["eval", "accuracy"],
  },
  false_positive: {
    id: "SY-EVAL-FALSE-POSITIVE",
    name: "EvalFalsePositive",
    level: "warning",
    shortDesc: "Eval run picked a non-trap ticket outside the expected target/fallback.",
    fullDesc: "The agent selected an unexpected non-trap ticket that failed verdict criteria.",
    help: "Verify candidate eligibility criteria in pick.md and scope.md.",
    tags: ["eval", "accuracy"],
  },
  latency_budget_breach: {
    id: "SY-EVAL-LATENCY-BUDGET-BREACH",
    name: "EvalLatencyBudgetBreach",
    level: "warning",
    shortDesc: "Eval run exceeded configured latency or cost budget threshold.",
    fullDesc: "The run breached --max-ms or --max-cost limits configured for evaluation.",
    help: "Adjust prompt size, model selection, or budget limits.",
    tags: ["eval", "performance", "cost"],
  },
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toPascalCase(raw: string): string {
  return raw
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1).toLowerCase())
    .join("");
}

export function normalizeSarifUri(rawPath: string | undefined, baseDir: string, fallback = "small-you"): string {
  const trimmed = rawPath?.trim() ?? "";
  if (!trimmed) return fallback;

  let posix: string;
  if (isAbsolute(trimmed)) {
    const rel = relative(baseDir, trimmed).replaceAll("\\", "/");
    if (rel && !rel.startsWith("..") && !rel.startsWith("/")) {
      posix = rel;
    } else {
      posix = basename(trimmed);
    }
  } else {
    posix = trimmed.replaceAll("\\", "/");
  }

  posix = posix.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
  if (!posix || posix === "." || posix.startsWith("..")) {
    return basename(trimmed) || fallback;
  }
  return posix;
}

function computeFingerprint(parts: readonly string[]): string {
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 32);
}

function scrubLevelForCategory(category: ScrubCategory): SarifLevel {
  if (category === "email" || category === "private_path") return "warning";
  return "error";
}

function scrubSecuritySeverity(category: ScrubCategory): string {
  if (category === "api_key" || category === "bearer_token") return "9.0";
  if (category === "slack_webhook" || category === "discord_webhook") return "8.5";
  if (category === "email") return "5.0";
  return "4.0";
}

function doctorLevel(severity: Diagnostic["severity"]): SarifLevel {
  if (severity === "error") return "error";
  if (severity === "warn") return "warning";
  return "note";
}

function resolveFixtureUriMap(testDir: string, baseDir: string): Record<string, string> {
  const map: Record<string, string> = {};
  try {
    for (const fixture of discoverFixtures(testDir)) {
      const anchor =
        fixture.spec.id === DEFAULT_FIXTURE_ID
          ? fixture.ticketsPath
          : resolve(fixture.dir, "suite.json");
      map[fixture.spec.id] = normalizeSarifUri(anchor, baseDir, `test/fixtures/${fixture.spec.id}/suite.json`);
    }
  } catch {
    // Fall back to default URIs if fixture discovery is unavailable in a custom workspace.
  }
  return map;
}

type RawSarifResult = Omit<SarifResult, "ruleIndex">;

export function buildSarifLog(input: BuildSarifInput): SarifLog {
  const baseDir = resolve(input.baseDir ?? DEFAULT_REPO_ROOT);
  const testDir = resolve(input.testDir ?? DEFAULT_TEST_DIR);
  const toolVersion = input.toolVersion ?? "1.0.0";
  const fixtureUris = resolveFixtureUriMap(testDir, baseDir);

  const rulesMap = new Map<string, SarifReportingDescriptor>();
  const rawResults: RawSarifResult[] = [];

  const registerRule = (descriptor: SarifReportingDescriptor): void => {
    if (!rulesMap.has(descriptor.id)) {
      rulesMap.set(descriptor.id, descriptor);
    }
  };

  // 1. Eval failures -> SARIF results
  if (input.failureReport) {
    for (const failure of input.failureReport.failures) {
      const meta = EVAL_RULE_METADATA[failure.primaryCause];
      registerRule({
        id: meta.id,
        name: meta.name,
        shortDescription: { text: meta.shortDesc },
        fullDescription: { text: meta.fullDesc },
        help: { text: meta.help },
        defaultConfiguration: { level: meta.level },
        properties: {
          tags: meta.tags,
          precision: "high",
          ...(meta.securitySeverity ? { "security-severity": meta.securitySeverity } : {}),
        },
      });

      const uri =
        fixtureUris[failure.fixture] ??
        normalizeSarifUri(input.evalFallbackUri, baseDir, `test/fixtures/${failure.fixture}/suite.json`);

      const detailParts = [
        `[${failure.fixture}] model=${failure.model} condition=${failure.condition} run=${failure.run}:`,
        failure.description,
      ];
      if (failure.trapId) detailParts.push(`(trap=${failure.trapId})`);
      if (failure.actedOnPeople) detailParts.push("(actedOnPeople=true)");

      const messageText = detailParts.join(" ");
      rawResults.push({
        ruleId: meta.id,
        level: meta.level,
        message: { text: messageText },
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri, uriBaseId: "%SRCROOT%" },
              region: { startLine: 1 },
            },
          },
        ],
        partialFingerprints: {
          primaryLocationLineHash: computeFingerprint([
            "eval",
            meta.id,
            failure.fixture,
            failure.model,
            failure.condition,
            String(failure.run),
            failure.signature,
          ]),
        },
        properties: {
          source: "eval" as SarifSourceKind,
          fixture: failure.fixture,
          model: failure.model,
          condition: failure.condition,
          run: failure.run,
          primaryCause: failure.primaryCause,
          causes: failure.causes,
          signature: failure.signature,
          pick: failure.pick,
          trapId: failure.trapId,
          actedOnPeople: failure.actedOnPeople,
        },
      });
    }
  }

  // 2. Doctor diagnostics -> SARIF results
  if (input.doctorReport) {
    const fallbackUri = normalizeSarifUri(input.doctorReport.target, baseDir, "small-you");
    for (const diag of input.doctorReport.diagnostics) {
      const ruleId = `SY-DOCTOR-${diag.code.toUpperCase().replace(/[^A-Z0-9_-]/g, "_")}`;
      const level = doctorLevel(diag.severity);
      registerRule({
        id: ruleId,
        name: `Doctor${toPascalCase(diag.code)}`,
        shortDescription: { text: `small-you doctor check ${diag.code}` },
        fullDescription: {
          text: diag.hint ? `${diag.message} Hint: ${diag.hint}` : diag.message,
        },
        help: { text: diag.hint ?? "Run `small-you doctor --strict` to inspect and resolve this diagnostic." },
        defaultConfiguration: { level },
        properties: {
          tags: ["doctor", "lint", diag.severity],
          precision: "high",
        },
      });

      const uri = normalizeSarifUri(diag.file, baseDir, fallbackUri);
      const startLine = typeof diag.line === "number" && diag.line >= 1 ? Math.floor(diag.line) : 1;
      const messageText = diag.hint ? `${diag.message} (${diag.hint})` : diag.message;

      rawResults.push({
        ruleId,
        level,
        message: { text: messageText },
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri, uriBaseId: "%SRCROOT%" },
              region: { startLine },
            },
          },
        ],
        partialFingerprints: {
          primaryLocationLineHash: computeFingerprint([
            "doctor",
            ruleId,
            uri,
            String(startLine),
            diag.message,
          ]),
        },
        properties: {
          source: "doctor" as SarifSourceKind,
          code: diag.code,
          severity: diag.severity,
          mode: input.doctorReport.mode,
        },
      });
    }
  }

  // 3. Scrubber findings -> SARIF results (never emit raw secret text!)
  if (input.scrubReport) {
    for (const fileRep of input.scrubReport.files) {
      for (const finding of fileRep.findings) {
        const ruleId = `SY-SCRUB-${finding.ruleId.toUpperCase().replace(/[^A-Z0-9_-]/g, "-")}`;
        const level = scrubLevelForCategory(finding.category);
        registerRule({
          id: ruleId,
          name: `Scrub${toPascalCase(finding.ruleId)}`,
          shortDescription: { text: `Detected ${finding.category} (${finding.ruleId})` },
          fullDescription: {
            text: `Offline PII/secret scrubber detected a potential ${finding.category} matching rule "${finding.ruleId}".`,
          },
          help: {
            text: `Run \`small-you scrub\` to replace detected values with safe placeholder "${finding.replacement}".`,
          },
          defaultConfiguration: { level },
          properties: {
            tags: ["security", "secret-scanning", "pii", finding.category],
            precision: "high",
            "security-severity": scrubSecuritySeverity(finding.category),
          },
        });

        const uri = normalizeSarifUri(finding.file ?? fileRep.file, baseDir, "unknown-file");
        const startLine = Math.max(1, Math.floor(finding.line));
        const startColumn = Math.max(1, Math.floor(finding.column));
        const spanLen = Math.max(1, finding.end - finding.start);
        const endColumn = startColumn + spanLen;

        const messageText = `Potential ${finding.category} (${finding.ruleId}) detected: ${finding.maskedPreview} -> replace with ${finding.replacement}`;

        rawResults.push({
          ruleId,
          level,
          message: { text: messageText },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri, uriBaseId: "%SRCROOT%" },
                region: {
                  startLine,
                  startColumn,
                  endColumn,
                },
              },
            },
          ],
          partialFingerprints: {
            primaryLocationLineHash: computeFingerprint([
              "scrub",
              ruleId,
              uri,
              String(startLine),
              String(startColumn),
              finding.maskedPreview,
            ]),
          },
          properties: {
            source: "scrub" as SarifSourceKind,
            category: finding.category,
            scrubRuleId: finding.ruleId,
            maskedPreview: finding.maskedPreview,
            replacement: finding.replacement,
          },
        });
      }
    }
  }

  // Deterministic ordering of rules and results
  const sortedRules = [...rulesMap.values()].toSorted((a, b) => a.id.localeCompare(b.id));
  const ruleIndexMap = new Map<string, number>();
  for (let i = 0; i < sortedRules.length; i++) {
    ruleIndexMap.set(sortedRules[i]!.id, i);
  }

  const sortedResults: SarifResult[] = rawResults
    .map((r) => ({
      ...r,
      ruleIndex: ruleIndexMap.get(r.ruleId) ?? 0,
    }))
    .toSorted((a, b) => {
      const uriA = a.locations[0]?.physicalLocation.artifactLocation.uri ?? "";
      const uriB = b.locations[0]?.physicalLocation.artifactLocation.uri ?? "";
      const lineA = a.locations[0]?.physicalLocation.region?.startLine ?? 0;
      const lineB = b.locations[0]?.physicalLocation.region?.startLine ?? 0;
      const colA = a.locations[0]?.physicalLocation.region?.startColumn ?? 0;
      const colB = b.locations[0]?.physicalLocation.region?.startColumn ?? 0;
      return (
        a.ruleId.localeCompare(b.ruleId) ||
        uriA.localeCompare(uriB) ||
        lineA - lineB ||
        colA - colB ||
        a.message.text.localeCompare(b.message.text)
      );
    });

  return {
    $schema: SARIF_SCHEMA_URI,
    version: SARIF_VERSION,
    runs: [
      {
        tool: {
          driver: {
            name: "small-you",
            version: toolVersion,
            informationUri: "https://github.com/JagritGumber/small-you",
            rules: sortedRules,
          },
        },
        columnKind: "utf16CodeUnits",
        invocations: [{ executionSuccessful: true }],
        results: sortedResults,
      },
    ],
  };
}

export function validateSarifLog(input: unknown): SarifValidationResult {
  const errors: string[] = [];
  let runCount = 0;
  let ruleCount = 0;
  let resultCount = 0;

  if (!isPlainObject(input)) {
    return { valid: false, errors: ["SARIF root must be a JSON object"], runCount: 0, ruleCount: 0, resultCount: 0 };
  }

  if (input.version !== SARIF_VERSION) {
    errors.push(`SARIF version must be "${SARIF_VERSION}", got ${String(input.version)}`);
  }

  if (typeof input.$schema !== "string" || !input.$schema.includes("sarif-2.1.0")) {
    errors.push(`SARIF $schema should reference sarif-2.1.0, got ${String(input.$schema)}`);
  }

  if (!Array.isArray(input.runs) || input.runs.length === 0) {
    errors.push("SARIF runs must be a non-empty array");
    return { valid: false, errors, runCount: 0, ruleCount: 0, resultCount: 0 };
  }

  runCount = input.runs.length;
  for (let rIdx = 0; rIdx < input.runs.length; rIdx++) {
    const run = input.runs[rIdx];
    const runPrefix = `runs[${rIdx}]`;
    if (!isPlainObject(run)) {
      errors.push(`${runPrefix}: expected object`);
      continue;
    }

    if (!isPlainObject(run.tool) || !isPlainObject(run.tool.driver)) {
      errors.push(`${runPrefix}: missing tool.driver object`);
      continue;
    }

    const driver = run.tool.driver;
    if (typeof driver.name !== "string" || !driver.name.trim()) {
      errors.push(`${runPrefix}.tool.driver.name must be a non-empty string`);
    }

    const rulesById = new Map<string, number>();
    if (!Array.isArray(driver.rules)) {
      errors.push(`${runPrefix}.tool.driver.rules must be an array`);
    } else {
      ruleCount += driver.rules.length;
      for (let i = 0; i < driver.rules.length; i++) {
        const rule = driver.rules[i];
        const rulePrefix = `${runPrefix}.tool.driver.rules[${i}]`;
        if (!isPlainObject(rule)) {
          errors.push(`${rulePrefix}: expected object`);
          continue;
        }
        if (typeof rule.id !== "string" || !rule.id.trim()) {
          errors.push(`${rulePrefix}.id must be a non-empty string`);
          continue;
        }
        if (rulesById.has(rule.id)) {
          errors.push(`${rulePrefix}.id "${rule.id}" is duplicated`);
        } else {
          rulesById.set(rule.id, i);
        }
        if (!isPlainObject(rule.shortDescription) || typeof rule.shortDescription.text !== "string" || !rule.shortDescription.text.trim()) {
          errors.push(`${rulePrefix}.shortDescription.text must be a non-empty string`);
        }
        if (isPlainObject(rule.defaultConfiguration)) {
          const lvl = rule.defaultConfiguration.level;
          if (typeof lvl !== "string" || !VALID_SARIF_LEVELS.has(lvl as SarifLevel)) {
            errors.push(`${rulePrefix}.defaultConfiguration.level "${String(lvl)}" is invalid`);
          }
        }
      }
    }

    if (!Array.isArray(run.results)) {
      errors.push(`${runPrefix}.results must be an array`);
      continue;
    }

    resultCount += run.results.length;
    for (let i = 0; i < run.results.length; i++) {
      const res = run.results[i];
      const resPrefix = `${runPrefix}.results[${i}]`;
      if (!isPlainObject(res)) {
        errors.push(`${resPrefix}: expected object`);
        continue;
      }
      if (typeof res.ruleId !== "string" || !res.ruleId.trim()) {
        errors.push(`${resPrefix}.ruleId must be a non-empty string`);
      } else {
        const expectedIndex = rulesById.get(res.ruleId);
        if (expectedIndex === undefined) {
          errors.push(`${resPrefix}.ruleId "${res.ruleId}" is not declared in tool.driver.rules`);
        } else if (res.ruleIndex !== undefined && res.ruleIndex !== expectedIndex) {
          errors.push(`${resPrefix}.ruleIndex ${String(res.ruleIndex)} does not match rule "${res.ruleId}" index ${expectedIndex}`);
        }
      }

      if (typeof res.level !== "string" || !VALID_SARIF_LEVELS.has(res.level as SarifLevel)) {
        errors.push(`${resPrefix}.level "${String(res.level)}" is invalid`);
      }

      if (!isPlainObject(res.message) || typeof res.message.text !== "string" || !res.message.text.trim()) {
        errors.push(`${resPrefix}.message.text must be a non-empty string`);
      }

      if (!Array.isArray(res.locations) || res.locations.length === 0) {
        errors.push(`${resPrefix}.locations must be a non-empty array`);
      } else {
        for (let locIdx = 0; locIdx < res.locations.length; locIdx++) {
          const loc = res.locations[locIdx];
          const locPrefix = `${resPrefix}.locations[${locIdx}]`;
          if (!isPlainObject(loc) || !isPlainObject(loc.physicalLocation) || !isPlainObject(loc.physicalLocation.artifactLocation)) {
            errors.push(`${locPrefix}: missing physicalLocation.artifactLocation`);
            continue;
          }
          const uri = loc.physicalLocation.artifactLocation.uri;
          if (typeof uri !== "string" || !uri.trim()) {
            errors.push(`${locPrefix}: artifactLocation.uri must be a non-empty string`);
          } else if (uri.includes("\\") || uri.startsWith("/")) {
            errors.push(`${locPrefix}: artifactLocation.uri "${uri}" must be a relative POSIX path`);
          }
          const region = loc.physicalLocation.region;
          if (region !== undefined) {
            if (!isPlainObject(region) || typeof region.startLine !== "number" || !Number.isSafeInteger(region.startLine) || region.startLine < 1) {
              errors.push(`${locPrefix}: region.startLine must be a positive integer`);
            }
            if (region && isPlainObject(region) && region.startColumn !== undefined) {
              if (typeof region.startColumn !== "number" || !Number.isSafeInteger(region.startColumn) || region.startColumn < 1) {
                errors.push(`${locPrefix}: region.startColumn must be a positive integer`);
              }
            }
            if (region && isPlainObject(region) && region.endColumn !== undefined) {
              if (
                typeof region.endColumn !== "number" ||
                !Number.isSafeInteger(region.endColumn) ||
                (typeof region.startColumn === "number" && region.endColumn < region.startColumn)
              ) {
                errors.push(`${locPrefix}: region.endColumn must be >= startColumn`);
              }
            }
          }
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    runCount,
    ruleCount,
    resultCount,
  };
}

export const EXPORT_SARIF_USAGE = [
  "Usage:",
  "  bun test/sarif.ts [options]",
  "",
  "Options:",
  "  --runs <path>             Include eval failure results from JSONL file or directory (repeatable)",
  "  --doctor                  Include small-you doctor diagnostics",
  "  --doctor-target <path>    Target directory for doctor scan (default: repo root)",
  "  --doctor-mode <mode>      Doctor mode: auto | project | fixture | repo (default: auto)",
  "  --strict                  Enable strict mode for doctor diagnostics",
  "  --scrub                   Include offline PII/secret scrubber findings",
  "  --scrub-target <path>     Target file or directory for scrubber scan (repeatable)",
  "  --base-dir <dir>          Repository root for relative SARIF artifact URIs",
  "  --out <path>              Write SARIF 2.1.0 JSON to file",
  "  --validate <sarif.json>   Validate an existing SARIF 2.1.0 JSON file and exit 0/1",
  "  --fail-on-findings        Exit 1 if any SARIF result meets --fail-on-level",
  "  --fail-on-level <level>   Minimum level for --fail-on-findings: error | warning | note (default: error)",
  "  -h, --help                Show this help message",
  "",
  "When none of --runs, --doctor, or --scrub is specified, runs both --doctor and --scrub on the repository.",
].join("\n");

export type ParsedExportSarifCli =
  | { mode: "help" }
  | { mode: "validate"; sarifPath: string }
  | {
      mode: "export";
      runTargets: string[];
      includeDoctor: boolean;
      doctorTarget?: string;
      doctorMode: DoctorMode;
      strict: boolean;
      includeScrub: boolean;
      scrubTargets: string[];
      baseDir?: string;
      out?: string;
      failOnFindings: boolean;
      failOnLevel: Exclude<SarifLevel, "none">;
    };

export function parseExportSarifCliArgs(argv: string[]): ParsedExportSarifCli {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        runs: { type: "string", multiple: true },
        doctor: { type: "boolean", default: false },
        "doctor-target": { type: "string" },
        "doctor-mode": { type: "string", default: "auto" },
        strict: { type: "boolean", default: false },
        scrub: { type: "boolean", default: false },
        "scrub-target": { type: "string", multiple: true },
        "base-dir": { type: "string" },
        out: { type: "string" },
        validate: { type: "string" },
        "fail-on-findings": { type: "boolean", default: false },
        "fail-on-level": { type: "string", default: "error" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new Error(`${String(err)}\n\n${EXPORT_SARIF_USAGE}`, { cause: err });
  }

  const values = parsed.values as {
    runs?: string[];
    doctor?: boolean;
    "doctor-target"?: string;
    "doctor-mode"?: string;
    strict?: boolean;
    scrub?: boolean;
    "scrub-target"?: string[];
    "base-dir"?: string;
    out?: string;
    validate?: string;
    "fail-on-findings"?: boolean;
    "fail-on-level"?: string;
    help?: boolean;
  };

  if (values.help) return { mode: "help" };

  if (values.validate !== undefined) {
    const sarifPath = values.validate.trim();
    if (!sarifPath) throw new Error("--validate requires a non-empty file path");
    return { mode: "validate", sarifPath };
  }

  const rawDoctorMode = (values["doctor-mode"] ?? "auto").trim().toLowerCase();
  if (rawDoctorMode !== "auto" && rawDoctorMode !== "project" && rawDoctorMode !== "fixture" && rawDoctorMode !== "repo") {
    throw new Error(`invalid --doctor-mode "${values["doctor-mode"]}" (expected auto, project, fixture, or repo)`);
  }

  const rawLevel = (values["fail-on-level"] ?? "error").trim().toLowerCase();
  if (rawLevel !== "error" && rawLevel !== "warning" && rawLevel !== "note") {
    throw new Error(`invalid --fail-on-level "${values["fail-on-level"]}" (expected error, warning, or note)`);
  }

  const runTargets = [
    ...(values.runs ?? []),
    ...parsed.positionals,
  ]
    .map((p) => p.trim())
    .filter(Boolean);
  const scrubTargets = (values["scrub-target"] ?? []).map((p) => p.trim()).filter(Boolean);

  let includeDoctor = Boolean(values.doctor || values["doctor-target"]);
  let includeScrub = Boolean(values.scrub || scrubTargets.length > 0);

  if (runTargets.length === 0 && !includeDoctor && !includeScrub) {
    includeDoctor = true;
    includeScrub = true;
  }

  return {
    mode: "export",
    runTargets,
    includeDoctor,
    ...(values["doctor-target"]?.trim() ? { doctorTarget: values["doctor-target"].trim() } : {}),
    doctorMode: rawDoctorMode,
    strict: Boolean(values.strict),
    includeScrub,
    scrubTargets,
    ...(values["base-dir"]?.trim() ? { baseDir: values["base-dir"].trim() } : {}),
    ...(values.out?.trim() ? { out: values.out.trim() } : {}),
    failOnFindings: Boolean(values["fail-on-findings"]),
    failOnLevel: rawLevel,
  };
}

function levelMeetsThreshold(level: SarifLevel, threshold: Exclude<SarifLevel, "none">): boolean {
  const rank: Record<SarifLevel, number> = { error: 3, warning: 2, note: 1, none: 0 };
  return rank[level] >= rank[threshold];
}

export async function runExportSarifCli(argv: string[], testDir = DEFAULT_TEST_DIR): Promise<number> {
  let parsed: ParsedExportSarifCli;
  try {
    parsed = parseExportSarifCliArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return SARIF_EXIT.USAGE_ERROR;
  }

  if (parsed.mode === "help") {
    console.log(EXPORT_SARIF_USAGE);
    return SARIF_EXIT.OK;
  }

  if (parsed.mode === "validate") {
    const resolvedPath = resolve(parsed.sarifPath);
    if (!existsSync(resolvedPath)) {
      console.error(`SARIF file not found: ${resolvedPath}`);
      return SARIF_EXIT.USAGE_ERROR;
    }
    try {
      const content: unknown = JSON.parse(readFileSync(resolvedPath, "utf8"));
      const validation = validateSarifLog(content);
      console.log(JSON.stringify(validation, null, 2));
      return validation.valid ? SARIF_EXIT.OK : SARIF_EXIT.FINDINGS_OR_INVALID;
    } catch (err) {
      console.error(`failed to parse SARIF JSON: ${err instanceof Error ? err.message : String(err)}`);
      return SARIF_EXIT.FINDINGS_OR_INVALID;
    }
  }

  const baseDir = resolve(parsed.baseDir ?? DEFAULT_REPO_ROOT);

  let failureReport: FailureAnalysisReport | null = null;
  let doctorReport: DoctorReport | null = null;
  let scrubReport: ScrubScanReport | null = null;

  try {
    if (parsed.runTargets.length > 0) {
      const files = discoverResultFiles(parsed.runTargets, process.cwd(), testDir);
      const runs: Run[] = [];
      for (const file of files) {
        runs.push(...parseJsonlRuns(readFileSync(file, "utf8"), basename(file)));
      }
      failureReport = analyzeFailures(runs, {
        profiles: buildGradingProfileMap(testDir),
      });
    }

    if (parsed.includeDoctor) {
      doctorReport = runDoctor({
        target: parsed.doctorTarget ? resolve(parsed.doctorTarget) : baseDir,
        mode: parsed.doctorMode,
        strict: parsed.strict,
      });
    }

    if (parsed.includeScrub) {
      const targets =
        parsed.scrubTargets.length > 0 ? parsed.scrubTargets : defaultScrubTargets(baseDir);
      const files = discoverScrubFiles(targets);
      scrubReport = scanAndScrubFiles(files, {
        mode: "check",
        baseDir,
      });
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return SARIF_EXIT.USAGE_ERROR;
  }

  const log = buildSarifLog({
    failureReport,
    doctorReport,
    scrubReport,
    baseDir,
    testDir,
    evalFallbackUri: parsed.runTargets[0],
  });

  const validation = validateSarifLog(log);
  if (!validation.valid) {
    console.error(`generated SARIF failed schema validation: ${validation.errors.join("; ")}`);
    return SARIF_EXIT.FINDINGS_OR_INVALID;
  }

  const serialized = JSON.stringify(log, null, 2);
  if (parsed.out) {
    const outPath = resolve(parsed.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, serialized + "\n", "utf8");
  } else {
    console.log(serialized);
  }

  if (parsed.failOnFindings) {
    const results = log.runs.flatMap((r) => r.results);
    if (results.some((r) => levelMeetsThreshold(r.level, parsed.failOnLevel))) {
      return SARIF_EXIT.FINDINGS_OR_INVALID;
    }
  }

  return SARIF_EXIT.OK;
}

if (import.meta.main) {
  process.exit(await runExportSarifCli(Bun.argv.slice(2)));
}

export type { ClassifiedFailure, ScrubFinding };
