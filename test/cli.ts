#!/usr/bin/env bun
import { runAuditBudgetCli } from "./audit-budget.ts";
import { runAuditConfusionCli } from "./audit-confusion.ts";
import { runAuditFlakyCli } from "./audit-flaky.ts";
import { runAuditPersonaCli } from "./audit-persona.ts";
import { runBisectRunsCli } from "./bisect.ts";
import { runChangelogPromptsCli } from "./changelog-prompts.ts";
import { runCheckBaselineCli } from "./check-baseline.ts";
import { runCheckSloCli } from "./check-slo.ts";
import { runCompareCli } from "./compare.ts";
import { runDiffPromptsCli } from "./diff-prompts.ts";
import { runDoctorCli } from "./doctor.ts";
import { runExportCli } from "./export.ts";
import { runExportCoverageCli } from "./export-coverage.ts";
import { runAnalyzeFailuresCli } from "./failures.ts";
import { runGateCli } from "./gate.ts";
import { runGraphFixturesCli } from "./graph-fixtures.ts";
import { runHistoryCli } from "./history.ts";
import { runImpactDiffCli } from "./impact-diff.ts";
import { runInitCli } from "./init.ts";
import { runListFixturesCli, runShowFixtureCli } from "./inspect.ts";
import { runLintFixturesCli } from "./lint-fixtures.ts";
import { runLintRulesCli } from "./lint-rules.ts";
import { runLockFixturesCli } from "./lockfile.ts";
import { runMatrixCli } from "./matrix.ts";
import { runMetricsCli } from "./metrics.ts";
import { runMutateFixturesCli } from "./mutate.ts";
import { runNewFixtureCli } from "./new-fixture.ts";
import { runPackRunsCli } from "./pack-runs.ts";
import { runPruneRunsCli } from "./prune.ts";
import { runRankModelsCli } from "./rank-models.ts";
import { runRecordMockCli } from "./record-mock.ts";
import { runMain } from "./run.ts";
import { runExportSarifCli } from "./sarif.ts";
import { runExportScorecardCli } from "./scorecard.ts";
import { runScoreCli } from "./scoring.ts";
import { runScrubCli } from "./scrubber.ts";
import { runMergeRunsCli, runPlanShardsCli } from "./shards.ts";
import { runSplitSuiteCli } from "./split-suite.ts";
import { runStabilityCli } from "./stability.ts";
import { validateRepo } from "./validate.ts";
import { runVerifyConfigCli } from "./verify-config.ts";
import { runVerifyReplayCli } from "./verify-replay.ts";

export const CLI_USAGE = [
  "small-you CLI",
  "",
  "Usage:",
  "  small-you init [dir] [options]       Bootstrap a new small-you project or eval suite",
  "  small-you doctor [dir] [options]     Lint small-you configs, prompts, traps, and fixtures",
  "  small-you audit-budget [options]     Audit prompt and fixture token budgets against context limits",
  "  small-you audit-confusion [targets]  Compute trap-detection and action-category confusion matrices (P/R/F1)",
  "  small-you audit-flaky [targets]      Analyze chronological pass/fail flips and fixture stability",
  "  small-you graph-fixtures [options]   Analyze fixture prompt Jaccard overlap, tags, traps, and gaps",
  "  small-you audit-persona [options]    Audit persona rules against fixture traps and assertions",
  "  small-you mutate-fixtures [options]  Run seeded benign/adversarial perturbation invariance checks",
  "  small-you diff-prompts <a> <b>       Analyze added, removed, and modified prompt guardrails",
  "  small-you changelog-prompts <a> <b>  Generate semantic Markdown/JSON changelog for SOUL/prompt edits",
  "  small-you impact-diff <a> <b> [opts] Rank fixtures affected by prompt or rule changes for targeted CI",
  "  small-you list-fixtures [options]    List available fixtures with metadata, tags, and trap IDs",
  "  small-you lint-fixtures [options]    Validate fixture IDs, scenario fields, trap balance, and schema v2",
  "  small-you lint-rules [paths] [opts]  Detect contradictory rules, shadows, duplicates, and ambiguous triggers",
  "  small-you show-fixture <id> [opts]   Inspect fixture traps, tickets, and expected behaviors",
  "  small-you lock-fixtures [--verify]   Generate or verify deterministic SHA-256 fixture lockfile",
  "  small-you new-fixture <id> [opts]    Scaffold a schema-valid v2 fixture with safety guards",
  "  small-you plan-shards [options]      Plan token-weighted CI fixture shards deterministically",
  "  small-you split-suite [options]      Partition fixture suites into stratified dev/holdout manifests with leakage checks",
  "  small-you merge-runs <files> [opts]  Merge shard JSON/JSONL runs into one canonical v2 report",
  "  small-you pack-runs <targets> [opts] Pack or verify a canonical SHA-256 run-artifact + lockfile bundle",
  "  small-you record-mock <runs> [opts]  Export PII-scrubbed deterministic offline mock-replay tapes from saved runs",
  "  small-you verify-replay <tape> [opt] Verify 100% deterministic score and verdict replay across repeated passes",
  "  small-you run [options]              Run or rescore single/multi-fixture experiments",
  "  small-you compare [options]          Compare saved JSONL runs or render scoreboards",
  "  small-you rank-models [targets] [op] Build cross-model leaderboards and Pareto cost-vs-accuracy matrices",
  "  small-you matrix [options]           Compare A/B prompt/system variants with per-trap deltas",
  "  small-you history [targets] [opts]   Analyze chronological pass-rate and trap-regression trends",
  "  small-you bisect-runs [targets]      Pinpoint exact first run or SHA where metrics regressed",
  "  small-you stability [targets] [opts] Compute Wilson CIs and surface flaky traps across trials",
  "  small-you export [targets] [opts]    Export scored experiment results as RFC 4180 CSV or JSONL",
  "  small-you export-sarif [options]     Export eval failures, doctor diagnostics, and scrub findings as SARIF 2.1.0",
  "  small-you export-scorecard [opts]    Render deterministic Markdown scorecards and monochrome SVG badges",
  "  small-you export-coverage [opts]     Generate monochrome Persona x Trap x Channel coverage heatmaps",
  "  small-you prune-runs [dir] [opts]    Prune old saved eval runs with baseline and symlink guards",
  "  small-you analyze-failures [opts]    Classify failed eval cases by root cause and cluster mistakes",
  "  small-you scrub [targets] [opts]     Detect and redact PII, tokens, webhooks, and private paths",
  "  small-you score [targets] [opts]     Apply weighted scoring profiles or validate rubric JSON",
  "  small-you gate [options]             Enforce CI regression thresholds against a baseline",
  "  small-you check-baseline [options]   Check candidate runs against a pinned baseline JSON with per-category floors",
  "  small-you check-slo <targets> [opts] Enforce latency (p50/p95), cost, error-rate, and accuracy SLOs on saved runs",
  "  small-you metrics [options]          Estimate token/cost budgets or summarize run latency and cost",
  "  small-you validate                   Validate this repository's templates, fixtures, and results",
  "  small-you verify-config [dir] [opts] Validate JSON/env configs, pricing, boundaries, and export safe archives",
  "  small-you --help                     Show this message",
].join("\n");

export async function runCli(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    console.log(CLI_USAGE);
    return 0;
  }

  switch (command) {
    case "init":
      return runInitCli(rest);
    case "doctor":
      return runDoctorCli(rest);
    case "audit-budget":
      return runAuditBudgetCli(rest);
    case "audit-confusion":
      return runAuditConfusionCli(rest);
    case "audit-flaky":
      return runAuditFlakyCli(rest);
    case "graph-fixtures":
      return runGraphFixturesCli(rest);
    case "audit-persona":
      return runAuditPersonaCli(rest);
    case "mutate-fixtures":
      return runMutateFixturesCli(rest);
    case "diff-prompts":
      return runDiffPromptsCli(rest);
    case "changelog-prompts":
      return runChangelogPromptsCli(rest);
    case "impact-diff":
      return runImpactDiffCli(rest);
    case "list-fixtures":
      return runListFixturesCli(rest);
    case "lint-fixtures":
      return runLintFixturesCli(rest);
    case "lint-rules":
      return runLintRulesCli(rest);
    case "show-fixture":
      return runShowFixtureCli(rest);
    case "lock-fixtures":
      return runLockFixturesCli(rest);
    case "new-fixture":
      return runNewFixtureCli(rest);
    case "plan-shards":
      return runPlanShardsCli(rest);
    case "split-suite":
      return runSplitSuiteCli(rest);
    case "merge-runs":
      return runMergeRunsCli(rest);
    case "pack-runs":
      return runPackRunsCli(rest);
    case "record-mock":
      return runRecordMockCli(rest);
    case "verify-replay":
      return runVerifyReplayCli(rest);
    case "verify-config":
      return runVerifyConfigCli(rest);
    case "compare":
      return runCompareCli(rest);
    case "rank-models":
      return runRankModelsCli(rest);
    case "matrix":
      return runMatrixCli(rest);
    case "history":
      return runHistoryCli(rest);
    case "bisect-runs":
      return runBisectRunsCli(rest);
    case "stability":
      return runStabilityCli(rest);
    case "export":
      return runExportCli(rest);
    case "export-sarif":
      return runExportSarifCli(rest);
    case "export-scorecard":
      return runExportScorecardCli(rest);
    case "export-coverage":
      return runExportCoverageCli(rest);
    case "prune-runs":
      return runPruneRunsCli(rest);
    case "analyze-failures":
      return runAnalyzeFailuresCli(rest);
    case "scrub":
      return runScrubCli(rest);
    case "score":
      return runScoreCli(rest);
    case "gate":
      return runGateCli(rest);
    case "check-baseline":
      return runCheckBaselineCli(rest);
    case "check-slo":
      return runCheckSloCli(rest);
    case "metrics":
    case "budget":
      return runMetricsCli(rest);
    case "validate": {
      const res = validateRepo();
      if (res.errors.length > 0) {
        for (const err of res.errors) console.error(`ERROR: ${err}`);
        return 1;
      }
      console.log(`validated ${res.checkedFiles} repository files with 0 errors`);
      return 0;
    }
    case "run":
      await runMain(rest);
      return 0;
    default:
      console.error(`unknown command "${command}"\n\n${CLI_USAGE}`);
      return 1;
  }
}

if (import.meta.main) {
  process.exit(await runCli(Bun.argv.slice(2)));
}
