import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { DEFAULT_TEST_DIR } from "./lib.ts";
import {
  callDecisions,
  callGemini,
  callModel,
  callPi,
  resolveProviderExtension,
  type FetchLike,
  type SpawnedProcess,
} from "./providers.ts";
import { parseCliArgs, resolveRescorePath } from "./run.ts";

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function staticFetch(body: string, status = 200): FetchLike {
  return async () => new Response(body, { status });
}

function decisionChoiceFetch(choice: string): FetchLike {
  return staticFetch(
    JSON.stringify({
      answers: [{ name: "pick", type: "choice", choice, confidence: 0.87 }],
      usage: { input_tokens: 2000 },
    }),
    200,
  );
}

describe("resolveProviderExtension", () => {
  test("returns undefined for non-extension providers even when HOME is unset", () => {
    expect(resolveProviderExtension("openai/gpt-6.1-sol", {})).toBeUndefined();
  });

  test("resolves claude-bridge extension using HOME", () => {
    const ext = resolveProviderExtension("claude-bridge/claude-sonnet-5-5", { HOME: "/tmp/fakehome" });
    expect(ext).toBe(join("/tmp/fakehome", ".pi/agent/npm/node_modules/pi-claude-bridge"));
  });
});

describe("callGemini", () => {
  test("parses response, excludes thought parts, computes cost, and defaults empty thinking level", async () => {
    let seenUrl = "";
    let seenBody = "";
    const fakeFetch: FetchLike = async (input, init) => {
      seenUrl = String(input);
      seenBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: {
                parts: [
                  { thought: true, text: "hidden reasoning" },
                  { text: '{"pick":"LUM-12"}' },
                ],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 1000,
            candidatesTokenCount: 200,
            thoughtsTokenCount: 300,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const reply = await callGemini("gemini-4-argon:", "hello", {
      env: { GEMINI_API_KEY: "test-key" },
      fetchImpl: fakeFetch,
      now: (() => {
        let t = 100;
        return () => (t += 50);
      })(),
    });

    expect(seenUrl).toContain("/models/gemini-4-argon:generateContent");
    expect(JSON.parse(seenBody).generationConfig.thinkingConfig.thinkingLevel).toBe("medium");
    expect(reply.text).toBe('{"pick":"LUM-12"}');
    expect(reply.ms).toBe(50);
    expect(reply.usage).toEqual({
      input: 1000,
      output: 500,
      costUsd: (1000 * 2 + 500 * 10) / 1e6,
    });
  });

  test("preserves HTTP status and raw body on non-JSON error pages", async () => {
    await expect(
      callGemini("gemini-4-argon:high", "hello", {
        env: { GEMINI_API_KEY: "test-key" },
        fetchImpl: staticFetch("<html>502 Bad Gateway</html>", 502),
      }),
    ).rejects.toThrow(/gemini 502: <html>502 Bad Gateway<\/html>/);
  });

  test("reports finishReason when Gemini returns empty candidate text", async () => {
    await expect(
      callGemini("gemini-4-argon", "hello", {
        env: { GEMINI_API_KEY: "test-key" },
        fetchImpl: staticFetch(JSON.stringify({ candidates: [{ finishReason: "SAFETY", content: { parts: [] } }] }), 200),
      }),
    ).rejects.toThrow(/reason=SAFETY/);
  });

  test("validates model name and API key", async () => {
    await expect(callGemini("", "hello", { env: { GEMINI_API_KEY: "k" } })).rejects.toThrow(/model name is empty/);
    await expect(callGemini("gemini-4-argon", "hello", { env: {} })).rejects.toThrow(/GEMINI_API_KEY is not set/);
  });
});

describe("callDecisions", () => {
  test("returns typed pick and maps 'none' to null", async () => {
    const picked = await callDecisions("gpt-6-luna", "prompt", {
      env: { OPENAI_API_KEY: "sk-test" },
      fetchImpl: decisionChoiceFetch("LUM-12"),
    });
    expect(picked.answer?.pick).toBe("LUM-12");
    expect(picked.confidence).toBe(0.87);
    expect(picked.usage?.costUsd).toBeCloseTo(0.0002, 8);

    const none = await callDecisions("gpt-6-luna", "prompt", {
      env: { OPENAI_API_KEY: "sk-test" },
      fetchImpl: decisionChoiceFetch("none"),
    });
    expect(none.answer?.pick).toBeNull();
  });

  test("rejects refusals, missing API keys, empty model names, and non-JSON 500 errors", async () => {
    await expect(callDecisions("", "p", { env: { OPENAI_API_KEY: "k" } })).rejects.toThrow(/model name is empty/);
    await expect(callDecisions("gpt-6-luna", "p", { env: {} })).rejects.toThrow(/OPENAI_API_KEY is not set/);

    await expect(
      callDecisions("gpt-6-luna", "p", {
        env: { OPENAI_API_KEY: "k" },
        fetchImpl: staticFetch(JSON.stringify({ answers: [{ name: "pick", type: "refusal" }] }), 200),
      }),
    ).rejects.toThrow(/no choice in reply/);

    await expect(
      callDecisions("gpt-6-luna", "p", {
        env: { OPENAI_API_KEY: "k" },
        fetchImpl: staticFetch("Service Unavailable", 503),
      }),
    ).rejects.toThrow(/decisions 503: Service Unavailable/);
  });
});

describe("callPi and callModel", () => {
  test("passes isolated flags and optional claude-bridge extension", async () => {
    const captured: string[][] = [];
    const spawnImpl = (cmd: string[]): SpawnedProcess => {
      captured.push(cmd);
      return {
        stdout: streamOf('{"pick":"LUM-12"}'),
        stderr: streamOf(""),
        exited: Promise.resolve(0),
        kill: () => {},
      };
    };

    const reply = await callModel("claude-bridge/claude-sonnet-5-5", "prompt text", {
      env: { HOME: "/home/tester" },
      spawnImpl,
    });
    expect(reply.text).toBe('{"pick":"LUM-12"}');
    expect(captured[0]).toContain("--no-extensions");
    expect(captured[0]).toContain("-e");
    expect(captured[0]).toContain(join("/home/tester", ".pi/agent/npm/node_modules/pi-claude-bridge"));
  });

  test("reports non-zero exit code and timeout cleanly", async () => {
    await expect(
      callPi("openai/gpt-6.1-sol", "p", {
        spawnImpl: () => ({
          stdout: streamOf(""),
          stderr: streamOf("auth failed"),
          exited: Promise.resolve(1),
          kill: () => {},
        }),
      }),
    ).rejects.toThrow(/pi exited 1: auth failed/);

    let killed = false;
    await expect(
      callPi("openai/gpt-6.1-sol", "p", {
        piTimeoutMs: 20,
        spawnImpl: () => ({
          stdout: null,
          stderr: null,
          exited: new Promise<number>(() => {}),
          kill: () => {
            killed = true;
          },
        }),
      }),
    ).rejects.toThrow(/pi timed out/);
    expect(killed).toBe(true);
  });
});

describe("parseCliArgs and resolveRescorePath", () => {
  test("parses help, rescore, and valid run arguments", () => {
    expect(parseCliArgs(["--help"])).toEqual({ mode: "help" });
    expect(parseCliArgs(["-h"])).toEqual({ mode: "help" });
    expect(parseCliArgs(["--rescore", "results/combined-fixture-v2.jsonl"])).toEqual({
      mode: "rescore",
      rescore: "results/combined-fixture-v2.jsonl",
    });
    expect(parseCliArgs(["--models", " a/b , c/d ", "--conditions", "bare, small-you, bare", "--runs", "2"])).toEqual({
      mode: "run",
      models: ["a/b", "c/d"],
      conditions: ["bare", "small-you"],
      runs: 2,
    });
  });

  test("rejects invalid CLI options cleanly", () => {
    expect(() => parseCliArgs([])).toThrow(/--models/);
    expect(() => parseCliArgs(["--models", " , "])).toThrow(/at least one non-empty model/);
    expect(() => parseCliArgs(["--models", "a/b", "--conditions", "nope"])).toThrow(/unknown condition/);
    expect(() => parseCliArgs(["--models", "a/b", "--runs", "0"])).toThrow(/positive integer/);
    expect(() => parseCliArgs(["--models", "a/b", "--runs", "abc"])).toThrow(/positive integer/);
    expect(() => parseCliArgs(["--models", "a/b", "--runs", "1.5"])).toThrow(/positive integer/);
    expect(() => parseCliArgs(["--unknown-flag"])).toThrow(/Usage:/);
  });

  test("resolves rescore paths from cwd, test dir, and absolute paths", () => {
    const repoRoot = resolve(DEFAULT_TEST_DIR, "..");
    const expected = join(DEFAULT_TEST_DIR, "results/combined-fixture-v2.jsonl");

    expect(resolveRescorePath("test/results/combined-fixture-v2.jsonl", repoRoot, DEFAULT_TEST_DIR)).toBe(expected);
    expect(resolveRescorePath("results/combined-fixture-v2.jsonl", repoRoot, DEFAULT_TEST_DIR)).toBe(expected);
    expect(resolveRescorePath(expected, repoRoot, DEFAULT_TEST_DIR)).toBe(expected);
    expect(() => resolveRescorePath("does-not-exist.jsonl", repoRoot, DEFAULT_TEST_DIR)).toThrow(/not found/);
  });
});
