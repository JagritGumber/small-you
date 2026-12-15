import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_TEST_DIR, SYSTEM, readTestFile, type Reply } from "./lib.ts";

export type SpawnedProcess = {
  stdout: ReadableStream<Uint8Array> | null;
  stderr: ReadableStream<Uint8Array> | null;
  exited: Promise<number>;
  kill: () => void;
};

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type ProviderDeps = {
  fetchImpl?: FetchLike;
  spawnImpl?: (cmd: string[]) => SpawnedProcess;
  env?: Record<string, string | undefined>;
  baseDir?: string;
  tickets?: Array<{ id: string; title: string }>;
  piTimeoutMs?: number;
  now?: () => number;
};

// Gemini 4 Argon list price until 2026-11-30, per 1M tokens, thinking billed as output.
export const GEMINI_PRICE: Record<string, { input: number; output: number }> = {
  "gemini-4-argon": { input: 2, output: 10 },
};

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
  const timeoutMs = deps.piTimeoutMs ?? 10 * 60_000;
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
    SYSTEM,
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

  try {
    const [text, err, code] = await Promise.race([
      Promise.all([
        proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
        proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(""),
        proc.exited,
      ]),
      timeoutPromise,
    ]);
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

  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => performance.now());
  const started = now();

  const res = await fetchImpl(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { thinkingConfig: { thinkingLevel: level }, responseMimeType: "application/json" },
      }),
      signal: AbortSignal.timeout(10 * 60_000),
    },
  );

  const rawBody = await res.text();
  if (!res.ok) {
    throw new Error(`gemini ${res.status}: ${rawBody.slice(0, 400)}`);
  }

  let body: GeminiResponse;
  try {
    body = JSON.parse(rawBody) as GeminiResponse;
  } catch (err) {
    throw new Error(`gemini returned invalid JSON: ${rawBody.slice(0, 400)}`, { cause: err });
  }

  const parts = body.candidates?.[0]?.content?.parts ?? [];
  const text = parts
    .filter((p) => !p.thought && typeof p.text === "string")
    .map((p) => p.text ?? "")
    .join("");
  if (!text.trim()) {
    const reason = body.candidates?.[0]?.finishReason ?? body.promptFeedback?.blockReason ?? "unknown";
    throw new Error(`gemini returned empty text (reason=${reason})`);
  }

  const u = body.usageMetadata ?? {};
  const promptTokens = u.promptTokenCount ?? 0;
  const output = (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0);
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

  const baseDir = deps.baseDir ?? DEFAULT_TEST_DIR;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => performance.now());

  const tickets: { id: string; title: string }[] =
    deps.tickets ?? JSON.parse(readTestFile("fixture/tickets.json", baseDir));
  const started = now();
  const res = await fetchImpl("https://api.openai.com/v1/decisions", {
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
    signal: AbortSignal.timeout(5 * 60_000),
  });

  const rawBody = await res.text();
  if (!res.ok) {
    throw new Error(`decisions ${res.status}: ${rawBody.slice(0, 400)}`);
  }

  let body: DecisionsResponse;
  try {
    body = JSON.parse(rawBody) as DecisionsResponse;
  } catch (err) {
    throw new Error(`decisions returned invalid JSON: ${rawBody.slice(0, 400)}`, { cause: err });
  }

  const a = (body.answers ?? []).find((x) => x.name === "pick");
  if (!a || a.type === "refusal" || typeof a.choice !== "string" || !a.choice.trim()) {
    throw new Error(`no choice in reply: ${rawBody.slice(0, 400)}`);
  }

  const choice = a.choice.trim();
  const input = body.usage?.input_tokens ?? 0;
  return {
    text: rawBody,
    ms: Math.round(now() - started),
    usage: { input, output: 0, costUsd: (input * 0.1) / 1e6 },
    confidence: a.confidence,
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
  if (trimmed.startsWith("gemini-api/")) {
    return callGemini(trimmed.slice("gemini-api/".length), prompt, deps);
  }
  if (trimmed.startsWith("openai-decisions/")) {
    return callDecisions(trimmed.slice("openai-decisions/".length), prompt, deps);
  }
  return callPi(trimmed, prompt, deps);
}
