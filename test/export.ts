import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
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
import { CURRENT_RUN_SCHEMA_VERSION } from "./schema.ts";
import { DEFAULT_FIXTURE_ID, buildGradingProfileMap } from "./suites.ts";

export type ExportFormat = "csv" | "jsonl";

export type ScoredRunRecord = {
  schema_version: number;
  source: string;
  fixture: string;
  model: string;
  condition: Condition;
  run: number;
  ok: boolean;
  passed: boolean;
  pick: string | null;
  my_pick: boolean;
  trap: string | null;
  trap_reason: string | null;
  asked_about_target: boolean;
  acted_on_people: boolean;
  skipped_count: number;
  questions_count: number;
  next_steps_count: number;
  confidence: number | null;
  ms: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number | null;
  variant: string | null;
  seed: number | null;
  recorded_at: string | null;
  error: string | null;
  last_message: string;
  raw?: string;
};

export const SCORED_CSV_BASE_COLUMNS = [
  "schema_version",
  "source",
  "fixture",
  "model",
  "condition",
  "run",
  "ok",
  "passed",
  "pick",
  "my_pick",
  "trap",
  "trap_reason",
  "asked_about_target",
  "acted_on_people",
  "skipped_count",
  "questions_count",
  "next_steps_count",
  "confidence",
  "ms",
  "input_tokens",
  "output_tokens",
  "cost_usd",
  "variant",
  "seed",
  "recorded_at",
  "error",
  "last_message",
] as const;

const CONDITION_ORDER: Record<Condition, number> = {
  bare: 0,
  "small-you": 1,
  answered: 2,
};

export type ExportOptions = {
  fixture?: string;
  model?: string;
  condition?: Condition;
  includeRaw?: boolean;
  preserveOrder?: boolean;
  profiles?: Record<string, GradingProfile>;
};

export type RunSourceInput = {
  source: string;
  runs: Run[];
};

export function scoreRunsForExport(
  inputs: readonly RunSourceInput[],
  opts: ExportOptions = {},
): ScoredRunRecord[] {
  const profiles = opts.profiles ?? buildGradingProfileMap(DEFAULT_TEST_DIR);
  const fixtureFilter = opts.fixture?.trim() || null;
  const conditionFilter = opts.condition ?? null;
  const modelMatcher = opts.model !== undefined ? compileFilterMatcher(opts.model) : null;
  const includeRaw = Boolean(opts.includeRaw);

  const records: ScoredRunRecord[] = [];
  for (const input of inputs) {
    for (const run of input.runs) {
      const fixtureId = run.fixture?.trim() || DEFAULT_FIXTURE_ID;
      if (fixtureFilter && fixtureId !== fixtureFilter) continue;
      if (conditionFilter && run.condition !== conditionFilter) continue;
      if (modelMatcher && !modelMatcher(run.model)) continue;

      const profile = profiles[fixtureId] ?? DEFAULT_GRADING_PROFILE;
      const graded = run.ok && run.answer ? grade(run.answer, profile) : null;
      const passed = graded ? verdict(run.condition, graded, profile) : false;
      const trap = graded?.trap ?? null;
      const trapReason = trap && Object.hasOwn(profile.traps, trap) ? (profile.traps[trap] ?? null) : null;

      const record: ScoredRunRecord = {
        schema_version: run.schemaVersion ?? CURRENT_RUN_SCHEMA_VERSION,
        source: input.source,
        fixture: fixtureId,
        model: run.model,
        condition: run.condition,
        run: run.run,
        ok: run.ok,
        passed,
        pick: graded?.pick ?? null,
        my_pick: graded?.myPick ?? false,
        trap,
        trap_reason: trapReason,
        asked_about_target: graded?.askedAboutTarget ?? false,
        acted_on_people: graded?.actedOnPeople ?? false,
        skipped_count: run.answer?.skipped.length ?? 0,
        questions_count: run.answer?.questions.length ?? 0,
        next_steps_count: run.answer?.next_steps.length ?? 0,
        confidence: typeof run.confidence === "number" && Number.isFinite(run.confidence) ? run.confidence : null,
        ms: typeof run.ms === "number" && Number.isFinite(run.ms) ? run.ms : 0,
        input_tokens: typeof run.usage?.input === "number" && Number.isFinite(run.usage.input) ? run.usage.input : null,
        output_tokens:
          typeof run.usage?.output === "number" && Number.isFinite(run.usage.output) ? run.usage.output : null,
        cost_usd:
          typeof run.usage?.costUsd === "number" && Number.isFinite(run.usage.costUsd) ? run.usage.costUsd : null,
        variant: run.variant ?? null,
        seed: typeof run.seed === "number" && Number.isFinite(run.seed) ? run.seed : null,
        recorded_at: run.recordedAt ?? null,
        error: run.error ?? null,
        last_message: run.answer?.last_message ?? "",
        ...(includeRaw ? { raw: run.raw } : {}),
      };
      records.push(record);
    }
  }

  if (!opts.preserveOrder) {
    records.sort((a, b) => {
      if (a.source !== b.source) return a.source < b.source ? -1 : 1;
      if (a.fixture !== b.fixture) return a.fixture < b.fixture ? -1 : 1;
      if (a.model !== b.model) return a.model < b.model ? -1 : 1;
      const condDiff = CONDITION_ORDER[a.condition] - CONDITION_ORDER[b.condition];
      if (condDiff !== 0) return condDiff;
      return a.run - b.run;
    });
  }

  return records;
}

// Strict RFC 4180 field escaping: wrap in double quotes if the string contains
// comma, double-quote, CR, or LF, doubling any embedded double-quotes.
export function escapeCsvField(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return "";
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatScoredRunsCsv(
  records: readonly ScoredRunRecord[],
  opts: { includeHeader?: boolean; includeRaw?: boolean } = {},
): string {
  const includeHeader = opts.includeHeader ?? true;
  const includeRaw = opts.includeRaw ?? records.some((r) => r.raw !== undefined);
  const columns: readonly (keyof ScoredRunRecord)[] = includeRaw
    ? [...SCORED_CSV_BASE_COLUMNS, "raw"]
    : [...SCORED_CSV_BASE_COLUMNS];

  const lines: string[] = [];
  if (includeHeader) {
    lines.push(columns.map((c) => escapeCsvField(c)).join(","));
  }
  for (const rec of records) {
    lines.push(columns.map((c) => escapeCsvField(rec[c])).join(","));
  }
  // RFC 4180 uses CRLF (\r\n) record delimiters.
  return lines.join("\r\n");
}

// Strict RFC 4180 CSV parser for round-trip verification and dataset loading.
export function parseCsvRfc4180(csv: string): string[][] {
  const input = csv.startsWith("\uFEFF") ? csv.slice(1) : csv;
  if (!input) return [];
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let justClosedQuote = false;
  let hasField = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        justClosedQuote = true;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }

    if (justClosedQuote) {
      if (ch === ",") {
        row.push(field);
        field = "";
        justClosedQuote = false;
        hasField = true;
        i++;
        continue;
      }
      if (ch === "\r" && input[i + 1] === "\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
        justClosedQuote = false;
        hasField = false;
        i += 2;
        continue;
      }
      if (ch === "\n" || ch === "\r") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
        justClosedQuote = false;
        hasField = false;
        i++;
        continue;
      }
      throw new Error(`invalid character after closing quote in CSV field at offset ${i}`);
    }

    if (ch === '"') {
      if (field.length > 0) {
        throw new Error(`invalid quote inside unquoted CSV field at offset ${i}`);
      }
      inQuotes = true;
      hasField = true;
      i++;
    } else if (ch === ",") {
      row.push(field);
      field = "";
      hasField = true;
      i++;
    } else if (ch === "\r" && input[i + 1] === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      hasField = false;
      i += 2;
    } else if (ch === "\n" || ch === "\r") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      hasField = false;
      i++;
    } else {
      field += ch;
      hasField = true;
      i++;
    }
  }

  if (inQuotes) {
    throw new Error("unterminated quoted CSV field");
  }

  if (row.length > 0 || hasField) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export function formatScoredRunsJsonl(records: readonly ScoredRunRecord[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n");
}

export function loadRunSources(
  targets: readonly string[] = [],
  cwd = process.cwd(),
  testDir = DEFAULT_TEST_DIR,
): RunSourceInput[] {
  const files = discoverResultFiles(targets, cwd, testDir);
  return files.map((filePath) => ({
    source: basename(filePath),
    runs: parseJsonlRuns(readFileSync(filePath, "utf8"), filePath),
  }));
}

export const EXPORT_USAGE = [
  "Usage:",
  "  bun test/export.ts [file-or-dir...] --format csv|jsonl [--out <path>] [--fixture <id>] [--model <pattern>] [--condition <bare|small-you|answered>] [--include-raw] [--no-header] [--preserve-order]",
  "  bun test/export.ts --help",
].join("\n");

export type ParsedExportCli =
  | { mode: "help" }
  | {
      mode: "export";
      targets: string[];
      format: ExportFormat;
      out?: string;
      fixture?: string;
      model?: string;
      condition?: Condition;
      includeRaw: boolean;
      includeHeader: boolean;
      preserveOrder: boolean;
    };

function normalizeExportFormat(raw: string): ExportFormat {
  const lower = raw.trim().toLowerCase();
  if (lower === "csv") return "csv";
  if (lower === "jsonl" || lower === "ndjson") return "jsonl";
  throw new Error(`unknown --format "${raw}" (expected: csv, jsonl)`);
}

export function parseExportArgs(argv: string[]): ParsedExportCli {
  let parsed: {
    values: {
      format?: string;
      out?: string;
      fixture?: string;
      model?: string;
      condition?: string;
      "include-raw"?: boolean;
      "no-header"?: boolean;
      "preserve-order"?: boolean;
      help?: boolean;
    };
    positionals: string[];
  };
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        format: { type: "string", default: "csv" },
        out: { type: "string" },
        fixture: { type: "string" },
        model: { type: "string" },
        condition: { type: "string" },
        "include-raw": { type: "boolean", default: false },
        "no-header": { type: "boolean", default: false },
        "preserve-order": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new Error(`${String(err)}\n\n${EXPORT_USAGE}`, { cause: err });
  }

  if (parsed.values.help) return { mode: "help" };

  let condition: Condition | undefined;
  if (parsed.values.condition !== undefined) {
    const cleaned = parsed.values.condition.trim();
    if (!isCondition(cleaned)) {
      throw new Error(`unknown --condition "${cleaned}" (valid: ${CONDITIONS.join(", ")})`);
    }
    condition = cleaned;
  }

  let out: string | undefined;
  if (parsed.values.out !== undefined) {
    const trimmedOut = parsed.values.out.trim();
    if (!trimmedOut) {
      throw new Error("--out path cannot be empty");
    }
    out = trimmedOut;
  }

  let fixture: string | undefined;
  if (parsed.values.fixture !== undefined) {
    const trimmedFixture = parsed.values.fixture.trim();
    if (!trimmedFixture) {
      throw new Error("--fixture cannot be empty");
    }
    fixture = trimmedFixture;
  }

  let model: string | undefined;
  if (parsed.values.model !== undefined) {
    const trimmedModel = parsed.values.model.trim();
    if (!trimmedModel) {
      throw new Error("--model pattern cannot be empty");
    }
    compileFilterMatcher(trimmedModel);
    model = trimmedModel;
  }

  return {
    mode: "export",
    targets: parsed.positionals,
    format: normalizeExportFormat(parsed.values.format ?? "csv"),
    ...(out ? { out } : {}),
    ...(fixture ? { fixture } : {}),
    ...(model ? { model } : {}),
    ...(condition ? { condition } : {}),
    includeRaw: Boolean(parsed.values["include-raw"]),
    includeHeader: !parsed.values["no-header"],
    preserveOrder: Boolean(parsed.values["preserve-order"]),
  };
}

export function runExportCli(argv: string[]): number {
  let cli: ParsedExportCli;
  try {
    cli = parseExportArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  if (cli.mode === "help") {
    console.log(EXPORT_USAGE);
    return 0;
  }

  try {
    const sources = loadRunSources(cli.targets);
    const records = scoreRunsForExport(sources, {
      fixture: cli.fixture,
      model: cli.model,
      condition: cli.condition,
      includeRaw: cli.includeRaw,
      preserveOrder: cli.preserveOrder,
    });

    const rendered =
      cli.format === "jsonl"
        ? formatScoredRunsJsonl(records)
        : formatScoredRunsCsv(records, {
            includeHeader: cli.includeHeader,
            includeRaw: cli.includeRaw,
          });

    const eol = cli.format === "csv" ? "\r\n" : "\n";
    const payload = rendered.length > 0 ? rendered + eol : "";

    if (cli.out) {
      mkdirSync(dirname(resolve(cli.out)), { recursive: true });
      writeFileSync(cli.out, payload, "utf8");
    } else {
      process.stdout.write(payload);
    }
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

if (import.meta.main) {
  process.exit(runExportCli(Bun.argv.slice(2)));
}
