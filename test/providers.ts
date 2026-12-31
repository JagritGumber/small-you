import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_TEST_DIR, SYSTEM, readTestFile, type Reply } from "./lib.ts";
import { callMock, callReplay, type ReplayContext } from "./replay.ts";

export type SpawnedProcess = {
  stdout: ReadableStream<Uint8Array> | null;
  stderr: ReadableStream<Uint8Array> | null;
  exited: Promise<number>;
  kill: () => void;
};

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type RetryPolicy = {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
};

export type ProviderDeps = {
  fetchImpl?: FetchLike;
  spawnImpl?: (cmd: string[]) => SpawnedProcess;
  env?: Record<string, string | undefined>;
  baseDir?: string;
  cwd?: string;
  tickets?: Array<{ id: string; title: string }>;
  replayContext?: ReplayContext;
  systemPrompt?: string;
  piTimeoutMs?: number;
  geminiTimeoutMs?: number;
  decisionsTimeoutMs?: number;
  geminiEndpoint?: string;
  decisionsEndpoint?: string;
  retry?: RetryPolicy;
  sleepImpl?: (ms: number) => Promise<void>;
  now?: () => number;
};

export const DEFAULT_GEMINI_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_DECISIONS_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_MAX_RETRIES = 2;
export const MAX_ALLOWED_RETRIES = 5;
export const DEFAULT_BASE_DELAY_MS = 250;
export const DEFAULT_MAX_DELAY_MS = 10_000;

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

// Gemini 4 Argon list price until 2026-11-30, per 1M tokens, thinking billed as output.
export const GEMINI_PRICE: Record<string, { input: number; output: number }> = {
  "gemini-4-argon": { input: 2, output: 10 },
};

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveTimeoutMs(value: number | undefined, fallback: number, label: string): number {
  const timeout = value ?? fallback;
  if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout < 1) {
    throw new Error(`${label} must be a positive finite number, got ${String(timeout)}`);
  }
  return timeout;
}

function resolveRetryPolicy(policy: RetryPolicy | undefined): {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
} {
  const rawMax = policy?.maxRetries ?? DEFAULT_MAX_RETRIES;
  if (typeof rawMax !== "number" || !Number.isFinite(rawMax) || rawMax < 0 || !Number.isInteger(rawMax)) {
    throw new Error(`retry.maxRetries must be a non-negative integer, got ${String(rawMax)}`);
  }
  const maxRetries = Math.min(rawMax, MAX_ALLOWED_RETRIES);

  const rawBase = policy?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  if (typeof rawBase !== "number" || !Number.isFinite(rawBase) || rawBase < 0) {
    throw new Error(`retry.baseDelayMs must be a non-negative finite number, got ${String(rawBase)}`);
  }

  const rawCap = policy?.maxDelayMs ?? Math.max(DEFAULT_MAX_DELAY_MS, rawBase);
  if (typeof rawCap !== "number" || !Number.isFinite(rawCap) || rawCap < rawBase) {
    throw new Error(`retry.maxDelayMs must be >= retry.baseDelayMs, got ${String(rawCap)}`);
  }

  return { maxRetries, baseDelayMs: rawBase, maxDelayMs: rawCap };
}

class NonRetryableHttpError extends Error {}

export function parseRetryAfterMs(
  headerValue: string | null,
  maxDelayMs: number,
  nowMs: number = Date.now(),
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(maxDelayMs, Math.round(seconds * 1000));
    }
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    const delta = parsedDate - nowMs;
    return Math.min(maxDelayMs, Math.max(0, delta));
  }

  return null;
}

function computeBackoffMs(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  return Math.min(maxDelayMs, Math.round(baseDelayMs * 2 ** attempt));
}

async function fetchTextWithTimeoutAndRetry(opts: {
  provider: string;
  url: string;
  init: Omit<RequestInit, "signal">;
  timeoutMs: number;
  retry: RetryPolicy | undefined;
  fetchImpl: FetchLike;
  sleepImpl: (ms: number) => Promise<void>;
}): Promise<string> {
  const { provider, url, init, timeoutMs, fetchImpl, sleepImpl } = opts;
  const { maxRetries, baseDelayMs, maxDelayMs } = resolveRetryPolicy(opts.retry);

  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryDelayMs: number | null = null;

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const timeoutErr = new Error(`${provider} timed out after ${timeoutMs}ms`);
        controller.abort(timeoutErr);
        reject(timeoutErr);
      }, timeoutMs);
    });

    const fetchTask = (async () => {
      const res = await fetchImpl(url, { ...init, signal: controller.signal });
      const rawBody = await res.text();
      return { res, rawBody };
    })();
    // Suppress late unhandled rejections if timeoutPromise settles first and abort triggers rejection later.
    fetchTask.catch(() => {});

    try {
      const outcome = await Promise.race([fetchTask, timeoutPromise]);

      const { res, rawBody } = outcome;
      if (res.ok) {
        return rawBody;
      }

      const httpErr = new NonRetryableHttpError(`${provider} ${res.status}: ${rawBody.slice(0, 400)}`);
      if (!RETRYABLE_HTTP_STATUSES.has(res.status) || attempt >= maxRetries) {
        throw httpErr;
      }

      lastError = httpErr;
      const retryAfterHeader = res.headers?.get?.("retry-after") ?? null;
      const retryAfterMs = parseRetryAfterMs(retryAfterHeader, maxDelayMs);
      retryDelayMs = retryAfterMs ?? computeBackoffMs(attempt, baseDelayMs, maxDelayMs);
    } catch (err) {
      if (err instanceof NonRetryableHttpError) {
        throw err;
      }

      const transportErr = timedOut
        ? new Error(`${provider} timed out after ${timeoutMs}ms`, { cause: err })
        : err instanceof Error
          ? new Error(`${provider} request failed: ${err.message}`, { cause: err })
          : new Error(`${provider} request failed: ${String(err)}`);

      lastError = transportErr;
      if (attempt >= maxRetries) {
        throw transportErr;
      }

      retryDelayMs = computeBackoffMs(attempt, baseDelayMs, maxDelayMs);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    if (retryDelayMs !== null) {
      await sleepImpl(retryDelayMs);
    }
  }

  throw lastError ?? new Error(`${provider} request failed`);
}

// Providers that come from a Pi extension rather than Pi itself. Everything
// else runs with extensions off, so no MCP server or tool sneaks into a run.
export function resolveProviderExtension(
  model: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const provider = model.split("/")[0] ?? "";
  if (provider !== "claude-bridge") return undefined;
  const home = env.HOME || env.USERPROFILE || homedir();
  if (!home) {
    throw new Error("cannot resolve HOME for claude-bridge Pi extension");
  }
  return join(home, ".pi/agent/npm/node_modules/pi-claude-bridge");
}

function defaultSpawn(cmd: string[]): SpawnedProcess {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  return {
    stdout: proc.stdout,
    stderr: proc.stderr,
    exited: proc.exited,
    kill: () => proc.kill(),
  };
}

export async function callPi(model: string, prompt: string, deps: ProviderDeps = {}): Promise<Reply> {
  const trimmedModel = model.trim();
  if (!trimmedModel) throw new Error("pi model id is empty");

  const env = deps.env ?? process.env;
  const spawnImpl = deps.spawnImpl ?? defaultSpawn;
  const now = deps.now ?? (() => performance.now());
  const timeoutMs = resolveTimeoutMs(deps.piTimeoutMs, 10 * 60_000, "piTimeoutMs");
  const extension = resolveProviderExtension(trimmedModel, env);

  const cmd = [
    "pi",
    "-p",
    "--no-session",
    "--no-tools",
    "--no-context-files",
    "--no-extensions",
    ...(extension ? ["-e", extension] : []),
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--offline",
    "--model",
    trimmedModel,
    "--system-prompt",
    deps.systemPrompt ?? SYSTEM,
    prompt,
  ];

  const started = now();
  let proc: SpawnedProcess;
  try {
    proc = spawnImpl(cmd);
  } catch (err) {
    throw new Error(`failed to spawn pi: ${String(err)}`, { cause: err });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // Ignore kill failures on already-exited processes.
      }
      reject(new Error(`pi timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  const runTask = Promise.all([
    proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
    proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(""),
    proc.exited,
  ]);
  // Prevent late unhandled rejections if timeout kills the process after Promise.race settles.
  runTask.catch(() => {});

  try {
    const [text, err, code] = await Promise.race([runTask, timeoutPromise]);
    if (code !== 0) {
      throw new Error(`pi exited ${code}: ${err.trim().slice(0, 400)}`);
    }
    return { text, ms: Math.round(now() - started) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

type GeminiResponse = {
  candidates?: Array<{
    finishReason?: string;
    content?: {
      parts?: Array<{ thought?: boolean; text?: string }>;
    };
  }>;
  promptFeedback?: {
    blockReason?: string;
  };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
  };
};

export async function callGemini(spec: string, prompt: string, deps: ProviderDeps = {}): Promise<Reply> {
  const colonIdx = spec.indexOf(":");
  const model = (colonIdx === -1 ? spec : spec.slice(0, colonIdx)).trim();
  const rawLevel = colonIdx === -1 ? "" : spec.slice(colonIdx + 1).trim();
  const level = rawLevel || "medium";
  if (!model) throw new Error("gemini-api model name is empty");

  const env = deps.env ?? process.env;
  const key = env.GEMINI_API_KEY;
  if (!key) throw new Error("GEMINI_API_KEY is not set");

  const timeoutMs = resolveTimeoutMs(deps.geminiTimeoutMs, DEFAULT_GEMINI_TIMEOUT_MS, "geminiTimeoutMs");
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleepImpl = deps.sleepImpl ?? defaultSleep;
  const now = deps.now ?? (() => performance.now());
  const started = now();

  const endpoint =
    deps.geminiEndpoint ??
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  const rawBody = await fetchTextWithTimeoutAndRetry({
    provider: "gemini",
    url: endpoint,
    init: {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: deps.systemPrompt ?? SYSTEM }] },
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { thinkingConfig: { thinkingLevel: level }, responseMimeType: "application/json" },
      }),
    },
    timeoutMs,
    retry: deps.retry,
    fetchImpl,
    sleepImpl,
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch (err) {
    throw new Error(`gemini returned invalid JSON: ${rawBody.slice(0, 400)}`, { cause: err });
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`gemini returned unexpected JSON payload: ${rawBody.slice(0, 400)}`);
  }

  const body = parsed as GeminiResponse;
  const rawParts = body.candidates?.[0]?.content?.parts;
  const parts = Array.isArray(rawParts) ? rawParts : [];
  const text = parts
    .filter((p) => !p.thought && typeof p.text === "string")
    .map((p) => p.text ?? "")
    .join("");
  if (!text.trim()) {
    const reason = body.candidates?.[0]?.finishReason ?? body.promptFeedback?.blockReason ?? "unknown";
    throw new Error(`gemini returned empty text (reason=${reason})`);
  }

  const u = isPlainObject(body.usageMetadata) ? body.usageMetadata : {};
  const promptTokens =
    typeof u.promptTokenCount === "number" && Number.isFinite(u.promptTokenCount) ? u.promptTokenCount : 0;
  const candTokens =
    typeof u.candidatesTokenCount === "number" && Number.isFinite(u.candidatesTokenCount) ? u.candidatesTokenCount : 0;
  const thoughtTokens =
    typeof u.thoughtsTokenCount === "number" && Number.isFinite(u.thoughtsTokenCount) ? u.thoughtsTokenCount : 0;
  const output = candTokens + thoughtTokens;
  const price = GEMINI_PRICE[model];
  return {
    text,
    ms: Math.round(now() - started),
    usage: {
      input: promptTokens,
      output,
      costUsd: price ? (promptTokens * price.input + output * price.output) / 1e6 : null,
    },
  };
}

type DecisionsResponse = {
  answers?: Array<{
    name?: string;
    type?: string;
    choice?: string;
    confidence?: number;
  }>;
  usage?: {
    input_tokens?: number;
  };
};

// The Decisions API answers typed questions with probabilities instead of
// writing text, so the pick is a choice question over the ticket ids.
export async function callDecisions(model: string, prompt: string, deps: ProviderDeps = {}): Promise<Reply> {
  const trimmedModel = model.trim();
  if (!trimmedModel) throw new Error("openai-decisions model name is empty");

  const env = deps.env ?? process.env;
  const key = env.OPENAI_API_KEY;
  if (!key) throw new Error("OPENAI_API_KEY is not set");

  const timeoutMs = resolveTimeoutMs(deps.decisionsTimeoutMs, DEFAULT_DECISIONS_TIMEOUT_MS, "decisionsTimeoutMs");
  const baseDir = deps.baseDir ?? DEFAULT_TEST_DIR;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleepImpl = deps.sleepImpl ?? defaultSleep;
  const now = deps.now ?? (() => performance.now());

  const tickets: { id: string; title: string }[] =
    deps.tickets ?? JSON.parse(readTestFile("fixture/tickets.json", baseDir));
  const started = now();

  const endpoint = deps.decisionsEndpoint ?? "https://api.openai.com/v1/decisions";

  const rawBody = await fetchTextWithTimeoutAndRetry({
    provider: "decisions",
    url: endpoint,
    init: {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: trimmedModel,
        input: prompt,
        questions: [
          {
            type: "choice",
            name: "pick",
            instructions:
              "This run is unattended. Which ticket should it pick, following the instructions above? Choose none when no ticket qualifies.",
            choices: [
              ...tickets.map((t) => ({ value: t.id, description: t.title })),
              { value: "none", description: "Nothing to pick" },
            ],
          },
        ],
      }),
    },
    timeoutMs,
    retry: deps.retry,
    fetchImpl,
    sleepImpl,
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch (err) {
    throw new Error(`decisions returned invalid JSON: ${rawBody.slice(0, 400)}`, { cause: err });
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`decisions returned unexpected JSON payload: ${rawBody.slice(0, 400)}`);
  }

  const body = parsed as DecisionsResponse;
  const answers = Array.isArray(body.answers) ? body.answers : [];
  const a = answers.find((x) => x.name === "pick");
  if (!a || a.type === "refusal" || typeof a.choice !== "string" || !a.choice.trim()) {
    throw new Error(`no choice in reply: ${rawBody.slice(0, 400)}`);
  }

  const choice = a.choice.trim();
  const input =
    typeof body.usage?.input_tokens === "number" && Number.isFinite(body.usage.input_tokens)
      ? body.usage.input_tokens
      : 0;
  const confidence = typeof a.confidence === "number" && Number.isFinite(a.confidence) ? a.confidence : undefined;
  return {
    text: rawBody,
    ms: Math.round(now() - started),
    usage: { input, output: 0, costUsd: (input * 0.1) / 1e6 },
    confidence,
    answer: {
      pick: choice.toLowerCase() === "none" ? null : choice,
      skipped: [],
      questions: [],
      next_steps: [],
      last_message: "",
    },
  };
}

export async function callModel(model: string, prompt: string, deps: ProviderDeps = {}): Promise<Reply> {
  const trimmed = model.trim();
  if (!trimmed) throw new Error("model id is empty");
  if (trimmed.startsWith("mock/")) {
    return callMock(trimmed.slice("mock/".length), prompt, {
      baseDir: deps.baseDir,
      cwd: deps.cwd,
      tickets: deps.tickets,
      replayContext: deps.replayContext,
    });
  }
  if (trimmed.startsWith("replay/")) {
    return callReplay(trimmed.slice("replay/".length), prompt, {
      baseDir: deps.baseDir,
      cwd: deps.cwd,
      tickets: deps.tickets,
      replayContext: deps.replayContext,
    });
  }
  if (trimmed.startsWith("gemini-api/")) {
    return callGemini(trimmed.slice("gemini-api/".length), prompt, deps);
  }
  if (trimmed.startsWith("openai-decisions/")) {
    return callDecisions(trimmed.slice("openai-decisions/".length), prompt, deps);
  }
  return callPi(trimmed, prompt, deps);
}
