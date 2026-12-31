import { afterEach, describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { DEFAULT_TEST_DIR } from "./lib.ts";
import {
  MAX_ALLOWED_RETRIES,
  callDecisions,
  callGemini,
  callModel,
  callPi,
  parseRetryAfterMs,
  resolveProviderExtension,
  type FetchLike,
  type SpawnedProcess,
} from "./providers.ts";
import { parseCliArgs, resolveRescorePath } from "./run.ts";

const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(() => {
  while (servers.length > 0) {
    servers.pop()!.stop(true);
  }
});

function startMockServer(handler: (req: Request, attempt: number) => Response | Promise<Response>) {
  let count = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      count++;
      return handler(req, count);
    },
  });
  servers.push(server);
  return {
    url: `http://127.0.0.1:${server.port}`,
    getCount: () => count,
  };
}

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
        retry: { maxRetries: 0 },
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

  test("validates model name, API key, timeout, retry policy, and invalid JSON", async () => {
    await expect(callGemini("", "hello", { env: { GEMINI_API_KEY: "k" } })).rejects.toThrow(/model name is empty/);
    await expect(callGemini("gemini-4-argon", "hello", { env: {} })).rejects.toThrow(/GEMINI_API_KEY is not set/);
    await expect(
      callGemini("gemini-4-argon", "hello", { env: { GEMINI_API_KEY: "k" }, geminiTimeoutMs: 0 }),
    ).rejects.toThrow(/geminiTimeoutMs must be a positive/);
    await expect(
      callGemini("gemini-4-argon", "hello", { env: { GEMINI_API_KEY: "k" }, retry: { maxRetries: -1 } }),
    ).rejects.toThrow(/retry\.maxRetries/);
    await expect(
      callGemini("gemini-4-argon", "hello", {
        env: { GEMINI_API_KEY: "k" },
        fetchImpl: staticFetch("not-json", 200),
      }),
    ).rejects.toThrow(/gemini returned invalid JSON/);
  });

  test("retries transient 429/503 responses with Retry-After and stops immediately on 401 via local mock server", async () => {
    const delays: number[] = [];
    const mock = startMockServer((_req, attempt) => {
      if (attempt === 1) {
        return new Response("rate limited", { status: 429, headers: { "retry-after": "1" } });
      }
      if (attempt === 2) {
        return new Response("temporary outage", { status: 503 });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ finishReason: "STOP", content: { parts: [{ text: '{"pick":"LUM-12"}' }] } }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const reply = await callGemini("gemini-4-argon:high", "hello", {
      env: { GEMINI_API_KEY: "test-key" },
      geminiEndpoint: mock.url,
      retry: { maxRetries: 2, baseDelayMs: 50, maxDelayMs: 500 },
      sleepImpl: async (ms) => {
        delays.push(ms);
      },
    });
    expect(reply.text).toBe('{"pick":"LUM-12"}');
    expect(mock.getCount()).toBe(3);
    // Attempt 1 Retry-After=1s clamped to maxDelayMs=500; attempt 2 exponential backoff = 50 * 2^1 = 100.
    expect(delays).toEqual([500, 100]);

    const authMock = startMockServer(() => new Response("bad key", { status: 401 }));
    await expect(
      callGemini("gemini-4-argon", "hello", {
        env: { GEMINI_API_KEY: "bad" },
        geminiEndpoint: authMock.url,
        retry: { maxRetries: 3, baseDelayMs: 10 },
        sleepImpl: async () => {},
      }),
    ).rejects.toThrow(/gemini 401: bad key/);
    expect(authMock.getCount()).toBe(1);
  });

  test("aborts slow mock server with timeout guard and bounds retries", async () => {
    const slowMock = startMockServer(async () => {
      await new Promise((done) => setTimeout(done, 250));
      return new Response("too late", { status: 200 });
    });

    await expect(
      callGemini("gemini-4-argon", "hello", {
        env: { GEMINI_API_KEY: "k" },
        geminiEndpoint: slowMock.url,
        geminiTimeoutMs: 25,
        retry: { maxRetries: 1, baseDelayMs: 5 },
        sleepImpl: async () => {},
      }),
    ).rejects.toThrow(/gemini timed out after 25ms/);
    expect(slowMock.getCount()).toBe(2);

    // Excessive maxRetries is clamped to MAX_ALLOWED_RETRIES.
    let attempts = 0;
    await expect(
      callGemini("gemini-4-argon", "hello", {
        env: { GEMINI_API_KEY: "k" },
        fetchImpl: async () => {
          attempts++;
          return new Response("down", { status: 503 });
        },
        retry: { maxRetries: 99, baseDelayMs: 1 },
        sleepImpl: async () => {},
      }),
    ).rejects.toThrow(/gemini 503: down/);
    expect(attempts).toBe(MAX_ALLOWED_RETRIES + 1);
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
        retry: { maxRetries: 0 },
      }),
    ).rejects.toThrow(/decisions 503: Service Unavailable/);
  });

  test("retries transient 502 and network failures, fails fast on 403, and enforces timeout via local mock server", async () => {
    const flakyMock = startMockServer((_req, attempt) => {
      if (attempt === 1) {
        return new Response("upstream bad gateway", { status: 502 });
      }
      return new Response(
        JSON.stringify({
          answers: [{ name: "pick", type: "choice", choice: "LUM-12", confidence: 0.95 }],
          usage: { input_tokens: 1000 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const recovered = await callDecisions("gpt-6-luna", "prompt", {
      env: { OPENAI_API_KEY: "sk-test" },
      decisionsEndpoint: flakyMock.url,
      retry: { maxRetries: 2, baseDelayMs: 5 },
      sleepImpl: async () => {},
    });
    expect(recovered.answer?.pick).toBe("LUM-12");
    expect(flakyMock.getCount()).toBe(2);

    // Network transport error retries and recovers.
    let netAttempts = 0;
    const netRecovered = await callDecisions("gpt-6-luna", "prompt", {
      env: { OPENAI_API_KEY: "sk-test" },
      retry: { maxRetries: 1, baseDelayMs: 5 },
      sleepImpl: async () => {},
      fetchImpl: async () => {
        netAttempts++;
        if (netAttempts === 1) throw new TypeError("socket hang up");
        return new Response(
          JSON.stringify({
            answers: [{ name: "pick", type: "choice", choice: "LUM-27", confidence: 0.8 }],
            usage: { input_tokens: 500 },
          }),
          { status: 200 },
        );
      },
    });
    expect(netRecovered.answer?.pick).toBe("LUM-27");
    expect(netAttempts).toBe(2);

    // 403 Forbidden fails immediately without retrying.
    const forbiddenMock = startMockServer(() => new Response("forbidden", { status: 403 }));
    await expect(
      callDecisions("gpt-6-luna", "prompt", {
        env: { OPENAI_API_KEY: "sk-test" },
        decisionsEndpoint: forbiddenMock.url,
        retry: { maxRetries: 3, baseDelayMs: 5 },
        sleepImpl: async () => {},
      }),
    ).rejects.toThrow(/decisions 403: forbidden/);
    expect(forbiddenMock.getCount()).toBe(1);

    // Hanging mock server triggers timeout guard cleanly.
    const slowMock = startMockServer(async () => {
      await new Promise((done) => setTimeout(done, 250));
      return new Response("{}", { status: 200 });
    });
    await expect(
      callDecisions("gpt-6-luna", "prompt", {
        env: { OPENAI_API_KEY: "sk-test" },
        decisionsEndpoint: slowMock.url,
        decisionsTimeoutMs: 25,
        retry: { maxRetries: 0 },
      }),
    ).rejects.toThrow(/decisions timed out after 25ms/);
  });

  test("parses Retry-After seconds and HTTP dates deterministically and clamps to maxDelayMs", () => {
    expect(parseRetryAfterMs("2", 10_000)).toBe(2000);
    expect(parseRetryAfterMs("30", 5000)).toBe(5000);
    expect(parseRetryAfterMs("invalid", 5000)).toBeNull();
    expect(parseRetryAfterMs(null, 5000)).toBeNull();

    const baseNow = Date.parse("2026-10-14T12:00:00.000Z");
    expect(parseRetryAfterMs("Wed, 14 Oct 2026 12:00:03 GMT", 10_000, baseNow)).toBe(3000);
    expect(parseRetryAfterMs("Wed, 14 Oct 2026 12:05:00 GMT", 5000, baseNow)).toBe(5000);
    expect(parseRetryAfterMs("Wed, 14 Oct 2026 11:59:00 GMT", 5000, baseNow)).toBe(0);
  });

  test("retries transport errors even when message starts with provider prefix and does not catch sleepImpl failures", async () => {
    let attempts = 0;
    const recovered = await callGemini("gemini-4-argon", "hello", {
      env: { GEMINI_API_KEY: "k" },
      retry: { maxRetries: 1, baseDelayMs: 5 },
      sleepImpl: async () => {},
      fetchImpl: async () => {
        attempts++;
        if (attempts === 1) {
          throw new Error("gemini socket reset by peer");
        }
        return new Response(
          JSON.stringify({
            candidates: [{ finishReason: "STOP", content: { parts: [{ text: '{"pick":"LUM-12"}' }] } }],
          }),
          { status: 200 },
        );
      },
    });
    expect(attempts).toBe(2);
    expect(recovered.text).toBe('{"pick":"LUM-12"}');

    let sleepCalls = 0;
    await expect(
      callGemini("gemini-4-argon", "hello", {
        env: { GEMINI_API_KEY: "k" },
        retry: { maxRetries: 3, baseDelayMs: 5 },
        fetchImpl: async () => new Response("rate limited", { status: 429 }),
        sleepImpl: async () => {
          sleepCalls++;
          throw new Error("sleep aborted");
        },
      }),
    ).rejects.toThrow(/sleep aborted/);
    expect(sleepCalls).toBe(1);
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
