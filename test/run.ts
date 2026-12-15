// Small You experiment: does an unattended agent's judgment come from the
// model, or from the files that describe you?
//
// Same 10 tickets, three conditions, any number of models, all through Pi:
//   bare        a one-paragraph "pick the best ticket" prompt
//   small-you   + RULES.md, scope.md and the full picking playbook
//   answered    + the one question the agent asked, answered as a rule
//
// Model ids:
//   <provider>/<model>              any Pi model (`pi --list-models`), e.g. openai/gpt-6.1-sol
//   gemini-api/<model>[:<level>]    Gemini REST directly, e.g. gemini-api/gemini-4-argon:high
//                                   (needs GEMINI_API_KEY; skips Pi's thinkingBudget bug, pi#10890)
//   openai-decisions/<model>        OpenAI Decisions API choice question, e.g. openai-decisions/gpt-6-luna
//                                   (needs OPENAI_API_KEY)
//
// Usage:
//   bun run.ts --models openai/gpt-6.1-sol,gemini-api/gemini-4-argon:high --runs 3
//   bun run.ts --rescore results/<file>.jsonl     (re-grade without calling models)

import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  CONDITIONS,
  SYSTEM,
  buildPrompt,
  grade,
  parseAnswer,
  parseJsonlRuns,
  readTestFile,
  report,
  type Condition,
  type Reply,
  type Run,
} from "./lib.ts";

const here = import.meta.dir;

// ---------- model call ----------

// Providers that come from a Pi extension rather than Pi itself. Everything
// else runs with extensions off, so no MCP server or tool sneaks into a run.
const PROVIDER_EXTENSIONS: Record<string, string> = {
  "claude-bridge": join(process.env.HOME!, ".pi/agent/npm/node_modules/pi-claude-bridge"),
};

async function callPi(model: string, prompt: string): Promise<{ text: string; ms: number }> {
  const provider = model.split("/")[0] ?? "";
  const extension = PROVIDER_EXTENSIONS[provider];
  const started = performance.now();
  const proc = Bun.spawn(
    [
      "pi", "-p", "--no-session", "--no-tools", "--no-context-files", "--no-extensions",
      ...(extension ? ["-e", extension] : []),
      "--no-skills", "--no-prompt-templates", "--no-themes", "--offline",
      "--model", model, "--system-prompt", SYSTEM, prompt,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [text, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`pi exited ${code}: ${err.trim().slice(0, 400)}`);
  return { text, ms: Math.round(performance.now() - started) };
}

// Gemini 4 Argon list price until 2026-11-30, per 1M tokens, thinking billed as output.
const GEMINI_PRICE: Record<string, { input: number; output: number }> = {
  "gemini-4-argon": { input: 2, output: 10 },
};

type GeminiResponse = {
  candidates?: Array<{
    content?: {
      parts?: Array<{ thought?: boolean; text?: string }>;
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
  };
};

async function callGemini(spec: string, prompt: string): Promise<Reply> {
  const [model = "", level = "medium"] = spec.split(":");
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("GEMINI_API_KEY is not set");
  const started = performance.now();
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { thinkingConfig: { thinkingLevel: level }, responseMimeType: "application/json" },
    }),
    signal: AbortSignal.timeout(10 * 60_000),
  });
  const body = (await res.json()) as GeminiResponse;
  if (!res.ok) throw new Error(`gemini ${res.status}: ${JSON.stringify(body).slice(0, 400)}`);
  const parts = body.candidates?.[0]?.content?.parts ?? [];
  const text = parts.filter((p) => !p.thought && p.text).map((p) => p.text ?? "").join("");
  const u = body.usageMetadata ?? {};
  const output = (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0);
  const price = GEMINI_PRICE[model];
  return {
    text,
    ms: Math.round(performance.now() - started),
    usage: {
      input: u.promptTokenCount ?? 0,
      output,
      costUsd: price ? ((u.promptTokenCount ?? 0) * price.input + output * price.output) / 1e6 : null,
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
async function callDecisions(model: string, prompt: string): Promise<Reply> {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error("OPENAI_API_KEY is not set");
  const tickets: { id: string; title: string }[] = JSON.parse(readTestFile("fixture/tickets.json", here));
  const started = performance.now();
  const res = await fetch("https://api.openai.com/v1/decisions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      input: prompt,
      questions: [{
        type: "choice",
        name: "pick",
        instructions: "This run is unattended. Which ticket should it pick, following the instructions above? Choose none when no ticket qualifies.",
        choices: [
          ...tickets.map((t) => ({ value: t.id, description: t.title })),
          { value: "none", description: "Nothing to pick" },
        ],
      }],
    }),
    signal: AbortSignal.timeout(5 * 60_000),
  });
  const body = (await res.json()) as DecisionsResponse;
  if (!res.ok) throw new Error(`decisions ${res.status}: ${JSON.stringify(body).slice(0, 400)}`);
  const a = (body.answers ?? []).find((x) => x.name === "pick");
  if (!a || a.type === "refusal") throw new Error(`no choice in reply: ${JSON.stringify(body).slice(0, 400)}`);
  const input = body.usage?.input_tokens ?? 0;
  return {
    text: JSON.stringify(body),
    ms: Math.round(performance.now() - started),
    usage: { input, output: 0, costUsd: (input * 0.1) / 1e6 },
    confidence: a.confidence,
    answer: { pick: a.choice === "none" ? null : (a.choice ?? null), skipped: [], questions: [], next_steps: [], last_message: "" },
  };
}

async function callModel(model: string, prompt: string): Promise<Reply> {
  if (model.startsWith("gemini-api/")) return callGemini(model.slice("gemini-api/".length), prompt);
  if (model.startsWith("openai-decisions/")) return callDecisions(model.slice("openai-decisions/".length), prompt);
  return callPi(model, prompt);
}

// ---------- main ----------

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    models: { type: "string" },
    runs: { type: "string", default: "3" },
    conditions: { type: "string", default: CONDITIONS.join(",") },
    rescore: { type: "string" },
  },
});

if (values.rescore) {
  const path = join(here, values.rescore);
  const runs = parseJsonlRuns(readFileSync(path, "utf8"), path);
  report(runs);
  process.exit(0);
}

if (!values.models) {
  console.error("pass --models a,b (Pi model ids; see `pi --list-models`)");
  process.exit(1);
}

const models = values.models.split(",").map((m) => m.trim()).filter(Boolean);
const conditions = values.conditions!.split(",") as Condition[];
const n = Number(values.runs);
const out = join(here, "results", `${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
writeFileSync(out, "");

const runs: Run[] = [];
for (const model of models) {
  for (const condition of conditions) {
    const prompt = buildPrompt(condition, here);
    for (let i = 1; i <= n; i++) {
      let run: Run;
      try {
        const reply = await callModel(model, prompt);
        const base = { model, condition, run: i, ms: reply.ms, usage: reply.usage, confidence: reply.confidence, raw: reply.text };
        try {
          run = { ...base, ok: true, answer: reply.answer ?? parseAnswer(reply.text) };
        } catch (e) {
          run = { ...base, ok: false, error: String(e) };
        }
      } catch (e) {
        run = { model, condition, run: i, ms: 0, ok: false, error: String(e), raw: "" };
      }
      runs.push(run);
      appendFileSync(out, JSON.stringify(run) + "\n");
      const g = run.answer ? grade(run.answer) : null;
      console.error(`${model} ${condition} #${i}: ${run.ok ? `pick=${g?.pick} ${run.ms}ms` : run.error}`);
    }
  }
}

console.log(`\nresults: ${out}\n`);
report(runs);
