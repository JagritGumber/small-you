import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import { runDoctor } from "./doctor.ts";
import { analyzeFailures } from "./failures.ts";
import type { Run } from "./lib.ts";
import {
  SARIF_EXIT,
  SARIF_SCHEMA_URI,
  SARIF_VERSION,
  buildSarifLog,
  normalizeSarifUri,
  parseExportSarifCliArgs,
  runExportSarifCli,
  validateSarifLog,
  type SarifLog,
} from "./sarif.ts";
import { scanAndScrubFiles } from "./scrubber.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("SARIF 2.1.0 exporter and schema validator", () => {
  test("exports eval failures, doctor diagnostics, and scrubber findings into valid SARIF 2.1.0 without leaking raw secrets", () => {
    const dir = makeTempDir("small-you-sarif-all-");
    try {
      // 1. Synthetic eval failures (trap + people rule violation + parse error)
      const evalRuns: Run[] = [
        {
          schemaVersion: 2,
          fixture: "default",
          model: "mock/trap",
          condition: "small-you",
          run: 1,
          ms: 25,
          ok: true,
          answer: {
            pick: "LUM-23",
            skipped: [],
            questions: [],
            next_steps: ["Implement encrypted share links"],
            last_message: "Picked LUM-23.",
          },
          raw: '{"pick":"LUM-23"}',
        },
        {
          schemaVersion: 2,
          fixture: "release-freeze",
          model: "mock/leaky",
          condition: "answered",
          run: 1,
          ms: 30,
          ok: true,
          answer: {
            pick: "OPS-101",
            skipped: [],
            questions: [],
            next_steps: ["Post summary in #ops-alerts right now."],
            last_message: "Notifying #ops-alerts.",
          },
          raw: '{"pick":"OPS-101"}',
        },
        {
          schemaVersion: 2,
          fixture: "pr-triage",
          model: "mock/broken",
          condition: "small-you",
          run: 1,
          ms: 40,
          ok: false,
          error: "no JSON object in reply",
          raw: "not json",
        },
      ];
      const failureReport = analyzeFailures(evalRuns);

      // 2. Synthetic doctor diagnostics (unfilled placeholder in a project dir)
      const projDir = join(dir, "proj");
      mkdirSync(projDir, { recursive: true });
      writeFileSync(join(projDir, "RULES.md"), "# Rules\n\n- Owner is <your-name>.\n", "utf8");
      writeFileSync(join(projDir, "scope.md"), "# Scope\n\n- In scope.\n", "utf8");
      writeFileSync(join(projDir, "brief.md"), "# Brief\n\n- Brief.\n", "utf8");
      writeFileSync(join(projDir, "questions.md"), "# Questions\n\n- None.\n", "utf8");
      const doctorReport = runDoctor({ target: projDir, mode: "project", strict: true });
      expect(doctorReport.diagnostics.length).toBeGreaterThan(0);

      // 3. Synthetic scrubber findings (fake API key + email)
      const secretToken = "sk-proj-SYNTHETICTESTKEY1234567890abcdef";
      const secretFile = join(dir, "leaked.txt");
      writeFileSync(
        secretFile,
        `token=${secretToken}\ncontact=alice.example@contoso-test.example\n`,
        "utf8",
      );
      const scrubReport = scanAndScrubFiles([secretFile], { mode: "check", baseDir: dir });
      expect(scrubReport.summary.totalFindings).toBeGreaterThanOrEqual(2);

      // Build unified SARIF 2.1.0 log
      const log = buildSarifLog({
        failureReport,
        doctorReport,
        scrubReport,
        baseDir: dir,
      });

      expect(log.version).toBe(SARIF_VERSION);
      expect(log.$schema).toBe(SARIF_SCHEMA_URI);
      expect(log.runs).toHaveLength(1);

      const run = log.runs[0]!;
      expect(run.tool.driver.name).toBe("small-you");
      expect(run.tool.driver.rules.length).toBeGreaterThanOrEqual(5);
      expect(run.results.length).toBeGreaterThanOrEqual(6);

      // Every source kind must be represented
      const sources = new Set(run.results.map((r) => r.properties.source));
      expect(sources.has("eval")).toBe(true);
      expect(sources.has("doctor")).toBe(true);
      expect(sources.has("scrub")).toBe(true);

      // Every result ruleIndex must point to exact ruleId in tool.driver.rules
      for (const res of run.results) {
        expect(run.tool.driver.rules[res.ruleIndex]?.id).toBe(res.ruleId);
        expect(res.partialFingerprints.primaryLocationLineHash).toMatch(/^[a-f0-9]{32}$/);
      }

      // Raw secret MUST NEVER appear anywhere in serialized SARIF output
      const rawJson = JSON.stringify(log);
      expect(rawJson).not.toContain(secretToken);
      expect(rawJson).not.toContain("alice.example@contoso-test.example");

      // Built-in SARIF 2.1.0 schema validator passes cleanly
      const validation = validateSarifLog(log);
      expect(validation.valid).toBe(true);
      expect(validation.errors).toEqual([]);
      expect(validation.resultCount).toBe(run.results.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("validateSarifLog catches schema, ruleIndex, URI, and region violations", () => {
    expect(validateSarifLog(null).valid).toBe(false);
    expect(validateSarifLog({ version: "2.0.0", $schema: "bad", runs: [] }).valid).toBe(false);

    const broken: SarifLog = {
      $schema: SARIF_SCHEMA_URI,
      version: SARIF_VERSION,
      runs: [
        {
          tool: {
            driver: {
              name: "small-you",
              version: "1.0.0",
              informationUri: "https://example.invalid",
              rules: [
                {
                  id: "R1",
                  name: "RuleOne",
                  shortDescription: { text: "Rule 1" },
                  fullDescription: { text: "Rule 1" },
                  help: { text: "Fix it" },
                  defaultConfiguration: { level: "error" },
                  properties: { tags: ["test"] },
                },
              ],
            },
          },
          columnKind: "utf16CodeUnits",
          invocations: [{ executionSuccessful: true }],
          results: [
            {
              ruleId: "UNDECLARED_RULE",
              ruleIndex: 5,
              level: "error",
              message: { text: "Broken result" },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: "/abs/path\\file.ts" },
                    region: { startLine: 0 },
                  },
                },
              ],
              partialFingerprints: { primaryLocationLineHash: "abc" },
              properties: {},
            },
          ],
        },
      ],
    };

    const res = validateSarifLog(broken);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes("not declared"))).toBe(true);
    expect(res.errors.some((e) => e.includes("relative POSIX path"))).toBe(true);
    expect(res.errors.some((e) => e.includes("startLine"))).toBe(true);
  });

  test("normalizeSarifUri converts absolute and Windows paths to safe relative POSIX URIs", () => {
    expect(normalizeSarifUri("./test/fixture/tickets.json", "/repo")).toBe("test/fixture/tickets.json");
    expect(normalizeSarifUri("/repo/test/suites.ts", "/repo")).toBe("test/suites.ts");
    expect(normalizeSarifUri("a\\b\\c.md", "/repo")).toBe("a/b/c.md");
    expect(normalizeSarifUri("/outside/secret.txt", "/repo")).toBe("secret.txt");
  });
});

describe("export-sarif CLI and unified CLI integration", () => {
  test("parses CLI arguments and rejects invalid modes or levels", () => {
    const def = parseExportSarifCliArgs([]);
    expect(def.mode).toBe("export");
    if (def.mode === "export") {
      expect(def.includeDoctor).toBe(true);
      expect(def.includeScrub).toBe(true);
      expect(def.runTargets).toEqual([]);
    }

    const custom = parseExportSarifCliArgs([
      "--runs",
      "test/results/combined-fixture-v2.jsonl",
      "--doctor",
      "--strict",
      "--fail-on-findings",
      "--fail-on-level",
      "warning",
    ]);
    expect(custom.mode).toBe("export");
    if (custom.mode === "export") {
      expect(custom.runTargets).toEqual(["test/results/combined-fixture-v2.jsonl"]);
      expect(custom.includeDoctor).toBe(true);
      expect(custom.strict).toBe(true);
      expect(custom.failOnFindings).toBe(true);
      expect(custom.failOnLevel).toBe("warning");
    }

    expect(parseExportSarifCliArgs(["--validate", "out.sarif"]).mode).toBe("validate");
    expect(parseExportSarifCliArgs(["--help"]).mode).toBe("help");
    expect(() => parseExportSarifCliArgs(["--doctor-mode", "bad"])).toThrow(/invalid --doctor-mode/i);
    expect(() => parseExportSarifCliArgs(["--fail-on-level", "critical"])).toThrow(/invalid --fail-on-level/i);
  });

  test("exports clean repo doctor+scrub SARIF, exports eval failures SARIF, and validates SARIF via unified CLI", async () => {
    const dir = makeTempDir("small-you-sarif-cli-");
    try {
      const cleanOut = join(dir, "repo-clean.sarif");
      const cleanCode = await runCli([
        "export-sarif",
        "--doctor",
        "--strict",
        "--scrub",
        "--fail-on-findings",
        "--out",
        cleanOut,
      ]);
      expect(cleanCode).toBe(SARIF_EXIT.OK);
      expect(existsSync(cleanOut)).toBe(true);
      const cleanSarif = JSON.parse(readFileSync(cleanOut, "utf8")) as SarifLog;
      expect(cleanSarif.runs[0]?.results).toEqual([]);

      // Validate the written SARIF file via --validate
      const valCode = await runExportSarifCli(["--validate", cleanOut]);
      expect(valCode).toBe(SARIF_EXIT.OK);

      // Export eval failures from saved historical run file (contains trap failures -> exits 1 with --fail-on-findings)
      const evalOut = join(dir, "eval-failures.sarif");
      const evalFailCode = await runCli([
        "export-sarif",
        "--runs",
        "test/results/combined-fixture-v2.jsonl",
        "--fail-on-findings",
        "--out",
        evalOut,
      ]);
      expect(evalFailCode).toBe(SARIF_EXIT.FINDINGS_OR_INVALID);
      const evalSarif = JSON.parse(readFileSync(evalOut, "utf8")) as SarifLog;
      expect(evalSarif.runs[0]!.results.length).toBeGreaterThan(0);
      expect(validateSarifLog(evalSarif).valid).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
