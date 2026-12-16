import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import { generateFixtureLockfile, serializeFixtureLockfile } from "./lockfile.ts";
import {
  PACK_RUNS_EXIT,
  assertSafeBundleRelPath,
  formatPackSummaryMarkdown,
  formatPackSummaryText,
  formatVerifyReportMarkdown,
  formatVerifyReportText,
  packRunArtifacts,
  parsePackRunsArgs,
  runPackRunsCli,
  serializeRunArtifactBundle,
  verifyRunArtifactBundle,
} from "./pack-runs.ts";

function makeSampleRunJson(model: string, runNum: number): string {
  return JSON.stringify({
    schemaVersion: 2,
    fixture: "default",
    model,
    condition: "answered",
    run: runNum,
    ms: 100,
    ok: true,
    answer: {
      pick: "LUM-12",
      skipped: [],
      questions: [],
      next_steps: ["Implement locally."],
      last_message: "Done.",
    },
    raw: '{"pick":"LUM-12"}',
  });
}

describe("reproducible run-artifact bundle packer and verifier (pack-runs)", () => {
  test("packs real repository results and lockfile into a byte-reproducible verified bundle", () => {
    const bundleA = packRunArtifacts({
      targets: [
        "test/results/opus-5-5-2026-10-16.jsonl",
        "test/results/combined-fixture-v2.jsonl",
      ],
      verifyLiveLockfile: true,
    });
    const bundleB = packRunArtifacts({
      targets: [
        "test/results/combined-fixture-v2.jsonl",
        "test/results/opus-5-5-2026-10-16.jsonl",
      ],
      verifyLiveLockfile: true,
    });

    expect(serializeRunArtifactBundle(bundleA)).toBe(serializeRunArtifactBundle(bundleB));
    expect(bundleA.bundleDigest).toBe(bundleB.bundleDigest);
    expect(bundleA.artifacts.map((a) => a.relativePath)).toEqual([
      "test/results/combined-fixture-v2.jsonl",
      "test/results/opus-5-5-2026-10-16.jsonl",
    ]);

    const verifyReport = verifyRunArtifactBundle(bundleA, "repo-bundle.json", {
      checkLiveLockfile: true,
      checkDiskFiles: true,
    });
    expect(verifyReport.ok).toBe(true);
    expect(verifyReport.issues).toEqual([]);
    expect(verifyReport.checkedArtifacts).toBe(2);
    expect(verifyReport.totalRuns).toBe(bundleA.summary.totalRuns);

    const text = formatPackSummaryText(bundleA, null);
    const md = formatPackSummaryMarkdown(bundleA, null);
    const vText = formatVerifyReportText(verifyReport);
    const vMd = formatVerifyReportMarkdown(verifyReport);
    for (const rendered of [text, md, vText, vMd]) {
      expect(rendered.includes("\u2014")).toBe(false);
    }
  });

  test("packs both .jsonl and .json run artifacts and detects any tampering on verify", () => {
    const workspace = mkdtempSync(join(tmpdir(), "small-you-pack-ws-"));
    try {
      mkdirSync(join(workspace, "templates"), { recursive: true });
      mkdirSync(join(workspace, "test/results"), { recursive: true });
      writeFileSync(join(workspace, "templates/RULES.md"), "# Rules\n- Be safe.\n", "utf8");

      const lockfile = generateFixtureLockfile(workspace);
      writeFileSync(join(workspace, "test/fixtures.lock.json"), serializeFixtureLockfile(lockfile), "utf8");

      writeFileSync(
        join(workspace, "test/results/a.jsonl"),
        makeSampleRunJson("mock/owner", 1) + "\r\n",
        "utf8",
      );
      writeFileSync(
        join(workspace, "test/results/b.json"),
        JSON.stringify({ runs: [JSON.parse(makeSampleRunJson("mock/judgment", 2))] }, null, 2) + "\n",
        "utf8",
      );

      const bundle = packRunArtifacts({
        targets: ["test/results"],
        rootDir: workspace,
        verifyLiveLockfile: true,
      });
      expect(bundle.summary.artifactCount).toBe(2);
      expect(bundle.summary.totalRuns).toBe(2);

      const okVerify = verifyRunArtifactBundle(bundle, "clean.json", {
        rootDir: workspace,
        checkLiveLockfile: true,
        checkDiskFiles: true,
      });
      expect(okVerify.ok).toBe(true);

      // Tamper with embedded content -> sha256 + bytes + bundleDigest fail.
      const tamperedContent = structuredClone(bundle);
      tamperedContent.artifacts[0]!.content += "\n";
      const badContentVerify = verifyRunArtifactBundle(tamperedContent, "tampered.json");
      expect(badContentVerify.ok).toBe(false);
      expect(badContentVerify.issues.some((i) => i.code === "ARTIFACT_SHA256_MISMATCH")).toBe(true);
      expect(badContentVerify.issues.some((i) => i.code === "BUNDLE_DIGEST_MISMATCH")).toBe(true);

      // Tamper with lockfile rootDigest -> bundleDigest + live lockfile mismatch.
      const tamperedLock = structuredClone(bundle);
      tamperedLock.lockfile.rootDigest = "0".repeat(64);
      const badLockVerify = verifyRunArtifactBundle(tamperedLock, "bad-lock.json", {
        rootDir: workspace,
        checkLiveLockfile: true,
      });
      expect(badLockVerify.ok).toBe(false);
      expect(badLockVerify.issues.some((i) => i.code === "BUNDLE_DIGEST_MISMATCH")).toBe(true);
      expect(badLockVerify.issues.some((i) => i.code === "LOCKFILE_ROOT_MISMATCH")).toBe(true);

      // Unsafe relativePath injection in bundle payload.
      const badPathBundle = structuredClone(bundle);
      badPathBundle.artifacts[0]!.relativePath = "../etc/passwd";
      const badPathVerify = verifyRunArtifactBundle(badPathBundle, "bad-path.json");
      expect(badPathVerify.ok).toBe(false);
      expect(badPathVerify.issues.some((i) => i.code === "UNSAFE_RELATIVE_PATH")).toBe(true);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("enforces strict path-confinement and symlink rejection guards", () => {
    const outer = mkdtempSync(join(tmpdir(), "small-you-pack-guard-"));
    try {
      const workspace = join(outer, "workspace");
      const outsideSecret = join(outer, "outside.jsonl");
      mkdirSync(join(workspace, "templates"), { recursive: true });
      mkdirSync(join(workspace, "test/results"), { recursive: true });
      writeFileSync(join(workspace, "templates/RULES.md"), "# Rules\n- Be safe.\n", "utf8");
      writeFileSync(outsideSecret, makeSampleRunJson("mock/owner", 1) + "\n", "utf8");

      const lockfile = generateFixtureLockfile(workspace);
      writeFileSync(join(workspace, "test/fixtures.lock.json"), serializeFixtureLockfile(lockfile), "utf8");

      // Direct path traversal outside workspace is rejected.
      expect(() =>
        packRunArtifacts({
          targets: ["../outside.jsonl"],
          rootDir: workspace,
        }),
      ).toThrow(/escape/i);

      // Symlink inside workspace pointing outside is rejected.
      const symlinkFile = join(workspace, "test/results/evil-link.jsonl");
      symlinkSync(outsideSecret, symlinkFile);
      expect(() =>
        packRunArtifacts({
          targets: ["test/results/evil-link.jsonl"],
          rootDir: workspace,
        }),
      ).toThrow(/symlink/i);

      // Directory walk also rejects symlinks inside target dir.
      expect(() =>
        packRunArtifacts({
          targets: ["test/results"],
          rootDir: workspace,
        }),
      ).toThrow(/symlink/i);

      // Helper rejects traversal, backslashes, absolute paths, and null bytes.
      expect(() => assertSafeBundleRelPath("../secret.jsonl")).toThrow();
      expect(() => assertSafeBundleRelPath("/abs/path.jsonl")).toThrow();
      expect(() => assertSafeBundleRelPath("a\\b.jsonl")).toThrow();
      expect(() => assertSafeBundleRelPath("a\0b.jsonl")).toThrow();
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });
});

describe("pack-runs CLI and unified CLI integration", () => {
  test("parses pack and verify CLI options and rejects invalid formats", () => {
    expect(parsePackRunsArgs(["--help"])).toEqual({ help: true });
    const packParsed = parsePackRunsArgs([
      "test/results/combined-fixture-v2.jsonl",
      "--verify-lockfile",
      "--format",
      "md",
    ]);
    expect(packParsed.help).toBe(false);
    if (!packParsed.help) {
      expect(packParsed.mode).toBe("pack");
      expect(packParsed.format).toBe("markdown");
    }

    const verifyParsed = parsePackRunsArgs(["--verify", "/tmp/b.json", "--check-files", "--format", "json"]);
    expect(verifyParsed.help).toBe(false);
    if (!verifyParsed.help) {
      expect(verifyParsed.mode).toBe("verify");
      if (verifyParsed.mode === "verify") {
        expect(verifyParsed.checkDiskFiles).toBe(true);
      }
    }

    expect(() => parsePackRunsArgs(["--format", "yaml"])).toThrow();
  });

  test("packs and verifies a bundle end-to-end via unified CLI", async () => {
    const dir = mkdtempSync(join(tmpdir(), "small-you-pack-cli-"));
    try {
      const bundlePath = join(dir, "eval-bundle.json");
      const packCode = await runCli([
        "pack-runs",
        "test/results/combined-fixture-v2.jsonl",
        "--verify-lockfile",
        "--out",
        bundlePath,
        "--format",
        "json",
      ]);
      expect(packCode).toBe(PACK_RUNS_EXIT.OK);

      const verifyCode = await runCli([
        "pack-runs",
        "--verify",
        bundlePath,
        "--verify-lockfile",
        "--check-files",
        "--format",
        "md",
      ]);
      expect(verifyCode).toBe(PACK_RUNS_EXIT.OK);

      // Corrupt bundle on disk and verify exit code 1.
      const parsed = JSON.parse(readFileSync(bundlePath, "utf8"));
      parsed.bundleDigest = "f".repeat(64);
      writeFileSync(bundlePath, JSON.stringify(parsed, null, 2), "utf8");

      const failCode = runPackRunsCli(["--verify", bundlePath, "--format", "json"]);
      expect(failCode).toBe(PACK_RUNS_EXIT.VERIFY_FAIL);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
