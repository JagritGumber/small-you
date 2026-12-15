import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateFixtures, validateRepo, validateResults, validateTemplates } from "./validate.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("repository validator", () => {
  test("passes cleanly on the real repository", () => {
    const res = validateRepo();
    expect(res.errors).toEqual([]);
    expect(res.checkedFiles).toBeGreaterThanOrEqual(15);
  });

  test("catches missing files, overly long RULES.md, and non-executable shell prechecks", () => {
    const dir = makeTempDir("small-you-val-tpl-");
    mkdirSync(join(dir, "setup"), { recursive: true });
    mkdirSync(join(dir, "templates"), { recursive: true });
    writeFileSync(join(dir, "SETUP.md"), "# setup\n");
    writeFileSync(join(dir, "setup/interview.md"), "# interview\n");
    writeFileSync(join(dir, "templates/RULES.md"), Array.from({ length: 35 }, (_, i) => `line ${i}`).join("\n"));
    writeFileSync(join(dir, "templates/scope.md"), "# scope\n");
    writeFileSync(join(dir, "templates/brief.md"), "# brief\n");
    writeFileSync(join(dir, "templates/questions.md"), "# questions\n");
    writeFileSync(join(dir, "templates/playbook.md"), "# playbook\n");
    writeFileSync(join(dir, "templates/precheck-main-moved.sh"), "#!/bin/sh\necho hi\n");
    chmodSync(join(dir, "templates/precheck-main-moved.sh"), 0o644);

    const res = validateTemplates(dir);
    expect(res.errors.some((e) => e.includes("templates/RULES.md has 35 lines"))).toBe(true);
    expect(res.errors.some((e) => e.includes("must start with #!/usr/bin/env bash"))).toBe(true);
    expect(res.errors.some((e) => e.includes("not executable"))).toBe(true);
    expect(res.errors.some((e) => e.includes("missing required file: templates/precheck-pr-review.sh"))).toBe(true);
  });

  test("catches duplicate ticket ids, missing linked pages, and missing grading targets", () => {
    const dir = makeTempDir("small-you-val-fix-");
    mkdirSync(join(dir, "small-you"), { recursive: true });
    mkdirSync(join(dir, "fixture/pages"), { recursive: true });
    for (const f of ["RULES.md", "scope.md", "pick.md", "pick-bare.md", "answered.md"]) {
      writeFileSync(join(dir, "small-you", f), "ok\n");
    }
    writeFileSync(
      join(dir, "fixture/tickets.json"),
      JSON.stringify([
        {
          id: "LUM-12",
          title: "BUILD · One",
          state: "In Progress",
          priority: "Medium",
          due: "2026-10-28",
          blockers: [],
          description: "x",
          linked_pages: ["missing.md"],
          comments: [],
        },
        {
          id: "LUM-12",
          title: "BUILD · Duplicate",
          state: "Bogus",
          priority: "Medium",
          due: "bad-date",
          blockers: [],
          description: "x",
          linked_pages: [],
          comments: [],
        },
      ]),
    );

    const res = validateFixtures(dir);
    expect(res.errors.some((e) => e.includes('duplicate ticket id "LUM-12"'))).toBe(true);
    expect(res.errors.some((e) => e.includes("missing linked page test/fixture/pages/missing.md"))).toBe(true);
    expect(res.errors.some((e) => e.includes('invalid state "Bogus"'))).toBe(true);
    expect(res.errors.some((e) => e.includes("due must be YYYY-MM-DD"))).toBe(true);
    expect(res.errors.some((e) => e.includes("grading trap LUM-23 not found"))).toBe(true);
  });

  test("catches empty and malformed result jsonl files", () => {
    const dir = makeTempDir("small-you-val-res-");
    mkdirSync(join(dir, "results"), { recursive: true });
    writeFileSync(join(dir, "results/empty.jsonl"), "\n");
    writeFileSync(
      join(dir, "results/missing-answer.jsonl"),
      JSON.stringify({ model: "m", condition: "bare", run: 1, ms: 10, ok: true, raw: "" }) + "\n",
    );

    const res = validateResults(dir);
    expect(res.errors.some((e) => e.includes("empty.jsonl: file has 0 runs"))).toBe(true);
    expect(res.errors.some((e) => e.includes("ok=true but no answer"))).toBe(true);
  });
});
