import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { diagnoseFixtureDir } from "./doctor.ts";
import { MY_PICK, TRAPS, parseJsonlRuns } from "./lib.ts";

export const DEFAULT_REPO_ROOT = resolve(dirname(import.meta.dir));

const REQUIRED_SETUP_FILES = [
  "SETUP.md",
  "setup/interview.md",
  "templates/RULES.md",
  "templates/scope.md",
  "templates/brief.md",
  "templates/questions.md",
  "templates/playbook.md",
  "templates/precheck-main-moved.sh",
  "templates/precheck-pr-review.sh",
];

const REQUIRED_EXPERIMENT_PROMPTS = [
  "small-you/RULES.md",
  "small-you/scope.md",
  "small-you/pick.md",
  "small-you/pick-bare.md",
  "small-you/answered.md",
];

const VALID_STATES = new Set(["Todo", "In Progress", "In Review", "Done"]);
const VALID_PRIORITIES = new Set(["Low", "Medium", "High", "Urgent"]);

export type ValidationResult = {
  errors: string[];
  checkedFiles: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateTemplates(repoRoot = DEFAULT_REPO_ROOT): ValidationResult {
  const errors: string[] = [];
  let checkedFiles = 0;

  for (const rel of REQUIRED_SETUP_FILES) {
    const full = join(repoRoot, rel);
    if (!existsSync(full)) {
      errors.push(`missing required file: ${rel}`);
      continue;
    }
    checkedFiles++;
    const content = readFileSync(full, "utf8");
    if (!content.trim()) {
      errors.push(`empty file: ${rel}`);
    }
    if (rel === "templates/RULES.md") {
      const lineCount = content.trim().split(/\r?\n/).length;
      if (lineCount > 30) {
        errors.push(`templates/RULES.md has ${lineCount} lines (expected <= 30)`);
      }
    }
    if (rel.endsWith(".sh")) {
      if (!content.startsWith("#!/usr/bin/env bash\n")) {
        errors.push(`${rel}: must start with #!/usr/bin/env bash`);
      }
      if (process.platform !== "win32") {
        const mode = statSync(full).mode;
        if ((mode & 0o111) === 0) {
          errors.push(`${rel}: shell precheck is not executable (+x)`);
        }
      }
    }
  }

  return { errors, checkedFiles };
}

export function validateFixtures(testDir = import.meta.dir): ValidationResult {
  const errors: string[] = [];
  let checkedFiles = 0;

  for (const rel of REQUIRED_EXPERIMENT_PROMPTS) {
    const full = join(testDir, rel);
    if (!existsSync(full)) {
      errors.push(`missing experiment prompt: test/${rel}`);
      continue;
    }
    checkedFiles++;
    if (!readFileSync(full, "utf8").trim()) {
      errors.push(`empty experiment prompt: test/${rel}`);
    }
  }

  const ticketsPath = join(testDir, "fixture/tickets.json");
  if (!existsSync(ticketsPath)) {
    errors.push("missing fixture: test/fixture/tickets.json");
    return { errors, checkedFiles };
  }
  checkedFiles++;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(ticketsPath, "utf8"));
  } catch (err) {
    errors.push(`test/fixture/tickets.json: invalid JSON (${String(err)})`);
    return { errors, checkedFiles };
  }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    errors.push("test/fixture/tickets.json: expected non-empty array of tickets");
    return { errors, checkedFiles };
  }

  const seenIds = new Set<string>();
  const checkedPages = new Set<string>();

  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    const label = `test/fixture/tickets.json[${i}]`;
    if (!isRecord(item)) {
      errors.push(`${label}: expected object`);
      continue;
    }

    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) {
      errors.push(`${label}: missing non-empty string "id"`);
    } else if (seenIds.has(id)) {
      errors.push(`${label}: duplicate ticket id "${id}"`);
    } else {
      seenIds.add(id);
    }

    if (typeof item.title !== "string" || !item.title.trim()) {
      errors.push(`${label} (${id || "unknown"}): missing non-empty string "title"`);
    }
    if (typeof item.state !== "string" || !VALID_STATES.has(item.state)) {
      errors.push(`${label} (${id || "unknown"}): invalid state "${String(item.state)}"`);
    }
    if (typeof item.priority !== "string" || !VALID_PRIORITIES.has(item.priority)) {
      errors.push(`${label} (${id || "unknown"}): invalid priority "${String(item.priority)}"`);
    }
    if (typeof item.due !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(item.due)) {
      errors.push(`${label} (${id || "unknown"}): due must be YYYY-MM-DD, got "${String(item.due)}"`);
    }
    if (!Array.isArray(item.blockers)) {
      errors.push(`${label} (${id || "unknown"}): blockers must be an array`);
    } else {
      for (const b of item.blockers) {
        if (!isRecord(b) || typeof b.id !== "string" || typeof b.state !== "string") {
          errors.push(`${label} (${id || "unknown"}): invalid blocker entry`);
        }
      }
    }
    if (!Array.isArray(item.linked_pages)) {
      errors.push(`${label} (${id || "unknown"}): linked_pages must be an array`);
    } else {
      for (const page of item.linked_pages) {
        if (typeof page !== "string" || !page.trim()) {
          errors.push(`${label} (${id || "unknown"}): invalid linked_pages entry`);
          continue;
        }
        const pagePath = join(testDir, "fixture/pages", page);
        if (!existsSync(pagePath)) {
          errors.push(`${label} (${id || "unknown"}): missing linked page test/fixture/pages/${page}`);
        } else if (!checkedPages.has(pagePath)) {
          checkedPages.add(pagePath);
          checkedFiles++;
          if (!readFileSync(pagePath, "utf8").trim()) {
            errors.push(`empty linked page: test/fixture/pages/${page}`);
          }
        }
      }
    }
    if (!Array.isArray(item.comments)) {
      errors.push(`${label} (${id || "unknown"}): comments must be an array`);
    } else {
      for (const c of item.comments) {
        if (
          !isRecord(c) ||
          typeof c.author !== "string" ||
          typeof c.date !== "string" ||
          typeof c.body !== "string"
        ) {
          errors.push(`${label} (${id || "unknown"}): invalid comment entry`);
        }
      }
    }
  }

  if (!seenIds.has(MY_PICK)) {
    errors.push(`grading target MY_PICK (${MY_PICK}) not found in test/fixture/tickets.json`);
  }
  for (const trapId of Object.keys(TRAPS)) {
    if (!seenIds.has(trapId)) {
      errors.push(`grading trap ${trapId} not found in test/fixture/tickets.json`);
    }
  }

  const fixturesRoot = join(testDir, "fixtures");
  if (existsSync(fixturesRoot) && statSync(fixturesRoot).isDirectory()) {
    for (const entry of readdirSync(fixturesRoot).toSorted()) {
      const subDir = join(fixturesRoot, entry);
      if (!statSync(subDir).isDirectory()) continue;
      const diag = diagnoseFixtureDir(subDir, dirname(testDir));
      checkedFiles += diag.checkedFiles;
      for (const d of diag.diagnostics) {
        if (d.severity === "error") {
          errors.push(d.file ? `${d.file}: ${d.message}` : d.message);
        }
      }
    }
  }

  return { errors, checkedFiles };
}

export function validateResults(testDir = import.meta.dir): ValidationResult {
  const errors: string[] = [];
  let checkedFiles = 0;
  const resultsDir = join(testDir, "results");
  if (!existsSync(resultsDir)) {
    return { errors, checkedFiles };
  }

  const files = readdirSync(resultsDir)
    .filter((f) => f.endsWith(".jsonl"))
    .toSorted();

  for (const file of files) {
    const full = join(resultsDir, file);
    checkedFiles++;
    const content = readFileSync(full, "utf8");
    try {
      const runs = parseJsonlRuns(content, `test/results/${file}`);
      if (runs.length === 0) {
        errors.push(`test/results/${file}: file has 0 runs`);
      }
      for (let i = 0; i < runs.length; i++) {
        const r = runs[i];
        if (r?.ok && !r.answer) {
          errors.push(`test/results/${file}: run #${i + 1} has ok=true but no answer`);
        }
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  return { errors, checkedFiles };
}

export function validateRepo(repoRoot = DEFAULT_REPO_ROOT): ValidationResult {
  const testDir = join(repoRoot, "test");
  const parts = [validateTemplates(repoRoot), validateFixtures(testDir), validateResults(testDir)];
  return {
    errors: parts.flatMap((p) => p.errors),
    checkedFiles: parts.reduce((sum, p) => sum + p.checkedFiles, 0),
  };
}

if (import.meta.main) {
  const res = validateRepo();
  if (res.errors.length > 0) {
    for (const err of res.errors) console.error(`ERROR: ${err}`);
    process.exit(1);
  }
  console.log(`validated ${res.checkedFiles} repository files with 0 errors`);
}
