import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_TEST_DIR } from "./lib.ts";

const REPO_ROOT = resolve(DEFAULT_TEST_DIR, "..");
const PRECHECK_MAIN = join(REPO_ROOT, "templates/precheck-main-moved.sh");
const PRECHECK_PR = join(REPO_ROOT, "templates/precheck-pr-review.sh");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runCmd(cmd: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}) {
  const proc = Bun.spawnSync(cmd, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function git(cwd: string, ...args: string[]) {
  const res = runCmd(["git", ...args], {
    cwd,
    env: {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.code}): ${res.stderr}`);
  }
  return res.stdout.trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      chmodSync(join(dir, "clone/.small-you/state"), 0o755);
    } catch {
      // Ignore if path does not exist.
    }
    try {
      chmodSync(join(dir, "state/pr-review-heads.txt"), 0o644);
    } catch {
      // Ignore if path does not exist.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("templates/precheck-main-moved.sh", () => {
  test("triggers on first run, skips unchanged main, and triggers again after new commit", () => {
    const base = makeTempDir("small-you-main-");
    const remote = join(base, "remote.git");
    const seed = join(base, "seed");
    const clone = join(base, "clone");

    mkdirSync(remote);
    git(remote, "init", "--bare", "--initial-branch=main");

    mkdirSync(seed);
    git(seed, "init", "--initial-branch=main");
    git(seed, "remote", "add", "origin", remote);
    writeFileSync(join(seed, "README.md"), "hello\n");
    git(seed, "add", "README.md");
    git(seed, "commit", "-m", "initial");
    git(seed, "push", "-u", "origin", "main");
    const sha1 = git(seed, "rev-parse", "HEAD");

    git(base, "clone", "--branch", "main", remote, clone);
    const smallYouDir = join(clone, ".small-you");
    mkdirSync(smallYouDir, { recursive: true });
    const script = join(smallYouDir, "precheck-main-moved.sh");
    copyFileSync(PRECHECK_MAIN, script);
    chmodSync(script, 0o755);

    // First run: unseen main -> exit 0 and record SHA.
    const r1 = runCmd([script], { cwd: clone });
    expect(r1.code).toBe(0);
    expect(readFileSync(join(smallYouDir, "state/last-main.txt"), "utf8").trim()).toBe(sha1);

    // Second run with no changes -> exit 1 (skip).
    const r2 = runCmd([script], { cwd: clone });
    expect(r2.code).toBe(1);

    // Push a new commit on main -> exit 0 and update state file.
    writeFileSync(join(seed, "README.md"), "updated\n");
    git(seed, "add", "README.md");
    git(seed, "commit", "-m", "second");
    git(seed, "push", "origin", "main");
    const sha2 = git(seed, "rev-parse", "HEAD");

    const r3 = runCmd([script], { cwd: clone });
    expect(r3.code).toBe(0);
    expect(readFileSync(join(smallYouDir, "state/last-main.txt"), "utf8").trim()).toBe(sha2);
  });

  test("works in a single-branch clone of another branch and exits 2 on state write failure", () => {
    const base = makeTempDir("small-you-single-");
    const remote = join(base, "remote.git");
    const seed = join(base, "seed");
    const clone = join(base, "clone");

    mkdirSync(remote);
    git(remote, "init", "--bare", "--initial-branch=main");

    mkdirSync(seed);
    git(seed, "init", "--initial-branch=main");
    git(seed, "remote", "add", "origin", remote);
    writeFileSync(join(seed, "a.txt"), "1\n");
    git(seed, "add", "a.txt");
    git(seed, "commit", "-m", "init");
    git(seed, "push", "-u", "origin", "main");
    git(seed, "checkout", "-b", "feature");
    writeFileSync(join(seed, "b.txt"), "2\n");
    git(seed, "add", "b.txt");
    git(seed, "commit", "-m", "feat");
    git(seed, "push", "-u", "origin", "feature");

    git(base, "clone", "--single-branch", "--branch", "feature", remote, clone);
    const smallYouDir = join(clone, ".small-you");
    mkdirSync(smallYouDir, { recursive: true });
    const script = join(smallYouDir, "precheck-main-moved.sh");
    copyFileSync(PRECHECK_MAIN, script);
    chmodSync(script, 0o755);

    // Single-branch clone only tracked feature, yet FETCH_HEAD still detects origin/main cleanly.
    const r1 = runCmd([script], { cwd: clone });
    expect(r1.code).toBe(0);

    // Missing remote exits 2.
    const rBadRemote = runCmd([script], { cwd: clone, env: { SMALL_YOU_REMOTE: "nonexistent" } });
    expect(rBadRemote.code).toBe(2);

    // Read-only state dir exits 2 instead of silently exiting 0.
    rmSync(join(smallYouDir, "state/last-main.txt"));
    chmodSync(join(smallYouDir, "state"), 0o555);
    const rReadOnly = runCmd([script], { cwd: clone });
    expect(rReadOnly.code).toBe(2);
  });

  test("supports --dry-run, custom --state-file / SMALL_YOU_STATE_FILE, CRLF state normalization, and flag validation", () => {
    const base = makeTempDir("small-you-main-dry-");
    const remote = join(base, "remote.git");
    const seed = join(base, "seed");
    const clone = join(base, "clone");

    mkdirSync(remote);
    git(remote, "init", "--bare", "--initial-branch=main");

    mkdirSync(seed);
    git(seed, "init", "--initial-branch=main");
    git(seed, "remote", "add", "origin", remote);
    writeFileSync(join(seed, "README.md"), "v1\n");
    git(seed, "add", "README.md");
    git(seed, "commit", "-m", "v1");
    git(seed, "push", "-u", "origin", "main");
    const sha1 = git(seed, "rev-parse", "HEAD");

    git(base, "clone", "--branch", "main", remote, clone);
    const smallYouDir = join(clone, ".small-you");
    mkdirSync(smallYouDir, { recursive: true });
    const script = join(smallYouDir, "precheck-main-moved.sh");
    copyFileSync(PRECHECK_MAIN, script);
    chmodSync(script, 0o755);

    // --help exits 0 without touching state.
    const help = runCmd([script, "--help"], { cwd: clone });
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("--dry-run");
    expect(existsSync(join(smallYouDir, "state"))).toBe(false);

    // Unknown flag or missing --state-file exits 2.
    expect(runCmd([script, "--unknown"], { cwd: clone }).code).toBe(2);
    expect(runCmd([script, "--state-file"], { cwd: clone }).code).toBe(2);

    // First --dry-run triggers (exit 0) without creating state dir or file.
    const dry1 = runCmd([script, "--dry-run"], { cwd: clone });
    expect(dry1.code).toBe(0);
    expect(dry1.stdout).toContain(`dry-run: trigger origin/main moved to ${sha1}`);
    expect(existsSync(join(smallYouDir, "state/last-main.txt"))).toBe(false);

    // Custom relative --state-file creates parent directories deterministically.
    const customRel = "custom-state/nested/main.sha";
    const runCustom = runCmd([script, "--state-file", customRel], { cwd: clone });
    expect(runCustom.code).toBe(0);
    expect(readFileSync(join(clone, customRel), "utf8")).toBe(`${sha1}\n`);

    // CRLF + extra whitespace in state file still matches deterministically on dry-run skip.
    writeFileSync(join(clone, customRel), `  ${sha1}  \r\n\r\n`);
    const drySkip = runCmd([script, "--dry-run"], {
      cwd: clone,
      env: { SMALL_YOU_STATE_FILE: customRel },
    });
    expect(drySkip.code).toBe(1);
    expect(drySkip.stdout).toContain(`dry-run: skip origin/main unchanged at ${sha1}`);

    // Push a second commit: --dry-run reports trigger without overwriting stored sha1.
    writeFileSync(join(seed, "README.md"), "v2\n");
    git(seed, "add", "README.md");
    git(seed, "commit", "-m", "v2");
    git(seed, "push", "origin", "main");
    const sha2 = git(seed, "rev-parse", "HEAD");

    const dryMove = runCmd([script, "-n", `--state-file=${join(clone, customRel)}`], { cwd: clone });
    expect(dryMove.code).toBe(0);
    expect(dryMove.stdout).toContain(sha2);
    expect(readFileSync(join(clone, customRel), "utf8")).toContain(sha1);
  });
});

function setupPrSandbox(ghScript: string) {
  const dir = makeTempDir("small-you-pr-");
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const ghPath = join(binDir, "gh");
  writeFileSync(ghPath, `#!/usr/bin/env bash\n${ghScript}\n`);
  chmodSync(ghPath, 0o755);

  const script = join(dir, "precheck-pr-review.sh");
  copyFileSync(PRECHECK_PR, script);
  chmodSync(script, 0o755);

  const env = { PATH: `${binDir}:${process.env.PATH ?? ""}` };
  return { dir, script, env };
}

describe("templates/precheck-pr-review.sh", () => {

  test("exits 0 for unseen teammate PR, 1 once reviewed, and 0 again when head SHA changes", () => {
    const { dir, script, env } = setupPrSandbox(`
if [ "$1" = "api" ]; then
  printf 'alice\\n'
  exit 0
fi
if [ "$1" = "pr" ]; then
  if [ "\${MOCK_PHASE:-1}" = "1" ]; then
    printf '12 sha111\\n'
  else
    printf '12 sha222\\n'
  fi
  exit 0
fi
exit 2
`);

    expect(runCmd([script], { cwd: dir, env }).code).toBe(0);

    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(join(dir, "state/pr-review-heads.txt"), "12 sha111\n");
    expect(runCmd([script], { cwd: dir, env }).code).toBe(1);

    expect(runCmd([script], { cwd: dir, env: { ...env, MOCK_PHASE: "2" } }).code).toBe(0);
  });

  test("skips when no PRs remain, and exits 2 on empty login, gh failure, or unreadable state file", () => {
    const emptyPrs = setupPrSandbox(`
if [ "$1" = "api" ]; then printf 'alice\\n'; exit 0; fi
if [ "$1" = "pr" ]; then exit 0; fi
exit 2
`);
    expect(runCmd([emptyPrs.script], { cwd: emptyPrs.dir, env: emptyPrs.env }).code).toBe(1);

    // Empty login must exit 2 rather than matching own PRs.
    const emptyLogin = setupPrSandbox(`
if [ "$1" = "api" ]; then printf '\\n'; exit 0; fi
if [ "$1" = "pr" ]; then printf '99 sha999\\n'; exit 0; fi
exit 2
`);
    expect(runCmd([emptyLogin.script], { cwd: emptyLogin.dir, env: emptyLogin.env }).code).toBe(2);

    // Failing gh exits 2.
    const failingGh = setupPrSandbox("exit 1");
    expect(runCmd([failingGh.script], { cwd: failingGh.dir, env: failingGh.env }).code).toBe(2);

    // Unreadable reviewed file exits 2 rather than treating grep error as unseen PR.
    const unreadable = setupPrSandbox(`
if [ "$1" = "api" ]; then printf 'alice\\n'; exit 0; fi
if [ "$1" = "pr" ]; then printf '12 sha111\\n'; exit 0; fi
exit 2
`);
    mkdirSync(join(unreadable.dir, "state"), { recursive: true });
    writeFileSync(join(unreadable.dir, "state/pr-review-heads.txt"), "12 sha111\n");
    chmodSync(join(unreadable.dir, "state/pr-review-heads.txt"), 0o000);
    expect(runCmd([unreadable.script], { cwd: unreadable.dir, env: unreadable.env }).code).toBe(2);
  });

  test("supports --dry-run deterministic PR ordering, --record atomic sorted state, CRLF state, and validation", () => {
    const { dir, script, env } = setupPrSandbox(`
if [ "$1" = "api" ]; then
  printf 'alice\\n'
  exit 0
fi
if [ "$1" = "pr" ]; then
  printf '42 sha42\\n7 sha07\\n19 sha19\\n'
  exit 0
fi
exit 2
`);

    // --help exits 0 and bad args / invalid limit exit 2.
    const help = runCmd([script, "--help"], { cwd: dir, env });
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("--dry-run");
    expect(runCmd([script, "--bogus"], { cwd: dir, env }).code).toBe(2);
    expect(runCmd([script], { cwd: dir, env: { ...env, SMALL_YOU_PR_LIMIT: "0" } }).code).toBe(2);
    expect(runCmd([script], { cwd: dir, env: { ...env, SMALL_YOU_PR_LIMIT: "abc" } }).code).toBe(2);

    const customState = join(dir, "custom/heads.txt");

    // --dry-run sorts open PRs numerically so PR 7 is deterministically first and does not create state.
    const dryFirst = runCmd([script, "--dry-run", "--state-file", customState], { cwd: dir, env });
    expect(dryFirst.code).toBe(0);
    expect(dryFirst.stdout.trim()).toBe("dry-run: trigger 7 sha07");
    expect(existsSync(customState)).toBe(false);

    // --record with --dry-run previews without writing.
    const dryRec = runCmd([script, "--dry-run", "--state-file", customState, "--record", "7 sha07"], { cwd: dir, env });
    expect(dryRec.code).toBe(0);
    expect(dryRec.stdout).toContain("dry-run: record 7 sha07");
    expect(existsSync(customState)).toBe(false);

    // Invalid --record format exits 2.
    expect(runCmd([script, "--state-file", customState, "--record", "not-valid"], { cwd: dir, env }).code).toBe(2);

    // --record writes sorted, deduplicated entries atomically.
    expect(runCmd([script, "--state-file", customState, "--record", "42 sha42"], { cwd: dir, env }).code).toBe(0);
    expect(runCmd([script, "--state-file", customState, "--record", "7 sha07"], { cwd: dir, env }).code).toBe(0);
    expect(runCmd([script, "--state-file", customState, "--record", "7 sha07"], { cwd: dir, env }).code).toBe(0);
    expect(readFileSync(customState, "utf8")).toBe("7 sha07\n42 sha42\n");

    // Next --dry-run reports PR 19 as the sole remaining unreviewed PR.
    const dryNext = runCmd([script, "--dry-run"], {
      cwd: dir,
      env: { ...env, SMALL_YOU_STATE_FILE: customState },
    });
    expect(dryNext.code).toBe(0);
    expect(dryNext.stdout.trim()).toBe("dry-run: trigger 19 sha19");

    // Write CRLF + extra spaces including PR 19 -> --dry-run skips cleanly (exit 1).
    writeFileSync(customState, "42   sha42\r\n7 sha07 \r\n19 sha19\r\n");
    const drySkip = runCmd([script, "-n", `--state-file=${customState}`], { cwd: dir, env });
    expect(drySkip.code).toBe(1);
    expect(drySkip.stdout.trim()).toBe("dry-run: skip no unreviewed PRs");
  });
});
