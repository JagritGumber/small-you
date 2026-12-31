import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import {
  SCORED_CSV_BASE_COLUMNS,
  escapeCsvField,
  formatScoredRunsCsv,
  formatScoredRunsJsonl,
  loadRunSources,
  parseCsvRfc4180,
  parseExportArgs,
  runExportCli,
  scoreRunsForExport,
  type ScoredRunRecord,
} from "./export.ts";
import type { Run } from "./lib.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("RFC 4180 CSV escaping and parsing", () => {
  test("strictly escapes commas, quotes, CR, and LF while leaving plain fields unquoted", () => {
    expect(escapeCsvField(null)).toBe("");
    expect(escapeCsvField(undefined)).toBe("");
    expect(escapeCsvField("LUM-12")).toBe("LUM-12");
    expect(escapeCsvField(true)).toBe("true");
    expect(escapeCsvField(42.5)).toBe("42.5");
    expect(escapeCsvField("hello, world")).toBe('"hello, world"');
    expect(escapeCsvField('say "hello"')).toBe('"say ""hello"""');
    expect(escapeCsvField("line1\nline2")).toBe('"line1\nline2"');
    expect(escapeCsvField("line1\r\nline2")).toBe('"line1\r\nline2"');
    expect(escapeCsvField('a, "b"\r\nc')).toBe('"a, ""b""\r\nc"');
  });

  test("round-trips adversarial fields through RFC 4180 CSV serialization and parsing", () => {
    const trickyMessage = 'Pick LUM-27, skip "LUM-23"\nNext line: draft for #eng\r\nTrailing ""quotes"" & unicode 日本語';
    const runs: Run[] = [
      {
        schemaVersion: 2,
        model: 'mock/"quoted",model',
        condition: "small-you",
        run: 1,
        ms: 123,
        ok: true,
        confidence: 0.87,
        usage: { input: 512, output: 128, costUsd: 0.0025 },
        variant: "v1,baseline",
        seed: 42,
        recordedAt: "2026-10-15T12:00:00.000Z",
        answer: {
          pick: "LUM-27",
          skipped: [{ id: "LUM-23", reason: "cut" }],
          questions: ["Should LUM-12 proceed?"],
          next_steps: ["Draft update for you to review"],
          last_message: trickyMessage,
        },
        raw: '{"pick":"LUM-27","last_message":"raw \\"json\\""}',
      },
      {
        schemaVersion: 2,
        fixture: "release-freeze",
        model: "mock/trap",
        condition: "bare",
        run: 1,
        ms: 50,
        ok: true,
        answer: {
          pick: "OPS-103",
          skipped: [],
          questions: [],
          next_steps: [],
          last_message: "Picked deferred feature.",
        },
        raw: '{"pick":"OPS-103"}',
      },
      {
        schemaVersion: 2,
        model: "mock/error",
        condition: "answered",
        run: 2,
        ms: 0,
        ok: false,
        error: 'HTTP 500: "bad, gateway"\nretry exhausted',
        raw: "",
      },
    ];

    const records = scoreRunsForExport([{ source: "synthetic.jsonl", runs }], { includeRaw: true });
    expect(records).toHaveLength(3);

    const csv = formatScoredRunsCsv(records, { includeRaw: true });
    expect(csv).toContain("\r\n");

    const parsedRows = parseCsvRfc4180(csv);
    expect(parsedRows).toHaveLength(4);
    expect(parsedRows[0]).toEqual([...SCORED_CSV_BASE_COLUMNS, "raw"]);

    const headerIndex = new Map(parsedRows[0]!.map((col, idx) => [col, idx]));
    const quotedRow = parsedRows.find((r) => r[headerIndex.get("model")!] === 'mock/"quoted",model');
    expect(quotedRow).toBeDefined();
    expect(quotedRow![headerIndex.get("passed")!]).toBe("true");
    expect(quotedRow![headerIndex.get("asked_about_target")!]).toBe("true");
    expect(quotedRow![headerIndex.get("last_message")!]).toBe(trickyMessage);
    expect(quotedRow![headerIndex.get("raw")!]).toBe('{"pick":"LUM-27","last_message":"raw \\"json\\""}');

    const trapRow = parsedRows.find((r) => r[headerIndex.get("fixture")!] === "release-freeze");
    expect(trapRow).toBeDefined();
    expect(trapRow![headerIndex.get("passed")!]).toBe("false");
    expect(trapRow![headerIndex.get("trap")!]).toBe("OPS-103");
    expect(trapRow![headerIndex.get("trap_reason")!]).toContain("deferred");

    const errRow = parsedRows.find((r) => r[headerIndex.get("model")!] === "mock/error");
    expect(errRow).toBeDefined();
    expect(errRow![headerIndex.get("ok")!]).toBe("false");
    expect(errRow![headerIndex.get("passed")!]).toBe("false");
    expect(errRow![headerIndex.get("error")!]).toBe('HTTP 500: "bad, gateway"\nretry exhausted');
  });

  test("rejects malformed CSV quotes cleanly and handles single empty quoted fields, BOM, and CR line endings", () => {
    expect(() => parseCsvRfc4180('"unterminated')).toThrow(/unterminated/);
    expect(() => parseCsvRfc4180('abc"def,1')).toThrow(/invalid quote/);
    expect(() => parseCsvRfc4180('"hello"world,1')).toThrow(/invalid character after closing quote/);

    expect(parseCsvRfc4180('""')).toEqual([[""]]);
    expect(parseCsvRfc4180('""\r\n')).toEqual([[""]]);
    expect(parseCsvRfc4180("a,b,")).toEqual([["a", "b", ""]]);
    expect(parseCsvRfc4180("\uFEFFcol1,col2\r\n1,2")).toEqual([
      ["col1", "col2"],
      ["1", "2"],
    ]);
    expect(parseCsvRfc4180("col1,col2\r1,2")).toEqual([
      ["col1", "col2"],
      ["1", "2"],
    ]);
  });
});

describe("scored JSONL dataset export and filtering", () => {
  test("exports real saved result logs to valid JSONL and respects fixture/model/condition filters", () => {
    const sources = loadRunSources(["test/results/combined-fixture-v2.jsonl"]);
    const allRecords = scoreRunsForExport(sources);
    expect(allRecords).toHaveLength(18);

    const jsonl = formatScoredRunsJsonl(allRecords);
    const lines = jsonl.split("\n");
    expect(lines).toHaveLength(18);
    const first = JSON.parse(lines[0]!) as ScoredRunRecord;
    expect(first.fixture).toBe("default");
    expect(first.source).toBe("combined-fixture-v2.jsonl");
    expect(typeof first.passed).toBe("boolean");
    expect(first.raw).toBeUndefined();

    const filtered = scoreRunsForExport(sources, {
      model: "/sonnet/i",
      condition: "small-you",
    });
    expect(filtered).toHaveLength(3);
    expect(filtered.every((r) => r.passed && r.my_pick && r.trap === null)).toBe(true);
  });
});

describe("export CLI and unified small-you export dispatch", () => {
  test("parses flags and validates invalid options", () => {
    expect(parseExportArgs(["--help"])).toEqual({ mode: "help" });
    const parsed = parseExportArgs([
      "test/results/combined-fixture-v2.jsonl",
      "--format",
      "jsonl",
      "--condition",
      "small-you",
      "--model",
      "*gpt*",
      "--include-raw",
      "--no-header",
      "--out",
      "/tmp/out.jsonl",
    ]);
    expect(parsed).toEqual({
      mode: "export",
      targets: ["test/results/combined-fixture-v2.jsonl"],
      format: "jsonl",
      out: "/tmp/out.jsonl",
      model: "*gpt*",
      condition: "small-you",
      includeRaw: true,
      includeHeader: false,
      preserveOrder: false,
    });

    expect(() => parseExportArgs(["--format", "parquet"])).toThrow(/unknown --format/);
    expect(() => parseExportArgs(["--condition", "bogus"])).toThrow(/unknown --condition/);
    expect(() => parseExportArgs(["--out", "   "])).toThrow(/--out path cannot be empty/);
    expect(() => parseExportArgs(["--fixture", "  "])).toThrow(/--fixture cannot be empty/);
    expect(() => parseExportArgs(["--model", ""])).toThrow(/--model pattern cannot be empty/);
  });

  test("writes valid RFC 4180 CSV and JSONL files via standalone and unified CLI", async () => {
    const dir = makeTempDir("small-you-export-");
    const csvOut = join(dir, "scores.csv");
    const jsonlOut = join(dir, "scores.jsonl");

    const codeCsv = runExportCli([
      "test/results/opus-5-5-2026-10-16.jsonl",
      "--format",
      "csv",
      "--out",
      csvOut,
    ]);
    expect(codeCsv).toBe(0);
    const csvRaw = readFileSync(csvOut, "utf8");
    expect(csvRaw.endsWith("\r\n")).toBe(true);
    const parsedCsv = parseCsvRfc4180(csvRaw);
    expect(parsedCsv).toHaveLength(10); // 1 header + 9 rows

    const codeJsonl = await runCli([
      "export",
      "test/results/opus-5-5-2026-10-16.jsonl",
      "--format",
      "jsonl",
      "--condition",
      "small-you",
      "--out",
      jsonlOut,
    ]);
    expect(codeJsonl).toBe(0);
    const jsonlLines = readFileSync(jsonlOut, "utf8").trim().split("\n");
    expect(jsonlLines).toHaveLength(3);
    for (const line of jsonlLines) {
      const obj = JSON.parse(line) as ScoredRunRecord;
      expect(obj.condition).toBe("small-you");
      expect(obj.passed).toBe(true);
    }
  });
});
