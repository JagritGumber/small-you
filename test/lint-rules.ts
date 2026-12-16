#!/usr/bin/env bun
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_TEST_DIR, normalizeAdversarialText } from "./lib.ts";
import { defaultRepoRoot } from "./lockfile.ts";
import { discoverFixtures, resolveFixtures } from "./suites.ts";

export type LintRulesOutputFormat = "text" | "markdown" | "json";

export const LINT_RULES_EXIT = {
  OK: 0,
  FINDINGS_FAIL: 1,
  USAGE_ERROR: 2,
} as const;

export type RuleDomain =
  | "channel_post"
  | "ticket_comment"
  | "git_push_pr"
  | "git_index"
  | "worktree"
  | "docs_edit"
  | "scope_cut"
  | "spec_pending"
  | "blocker_hold"
  | "approval_gate"
  | "output_format"
  | "general";

export type RulePolarity = "forbid" | "require" | "allow" | "conditional" | "neutral";

export type RuleFindingSeverity = "error" | "warn" | "info";

export type RuleFindingCode =
  | "CONTRADICTION"
  | "TICKET_CONFLICT"
  | "SHADOWED_RULE"
  | "DUPLICATE_BULLET"
  | "NEAR_DUPLICATE_BULLET"
  | "AMBIGUOUS_TRIGGER";

export type DomainActionSignal = {
  domain: Exclude<RuleDomain, "general">;
  polarity: "forbid" | "allow";
};

export type ParsedRuleDirective = {
  ruleId: string;
  scope: string;
  file: string;
  precedence: number;
  section: string;
  line: number;
  kind: "bullet" | "numbered" | "sentence";
  raw: string;
  normalized: string;
  polarity: RulePolarity;
  sectionScopePolarity: "forbid" | "allow" | null;
  domains: RuleDomain[];
  domainSignals: DomainActionSignal[];
  ticketIds: string[];
  channels: string[];
  tokens: string[];
  hasCondition: boolean;
  isAbsolute: boolean;
  referencesHigherPolicy: boolean;
  ambiguousTriggers: string[];
};

export type RuleFinding = {
  severity: RuleFindingSeverity;
  code: RuleFindingCode;
  domain: RuleDomain;
  ruleIds: string[];
  files: string[];
  lines: number[];
  similarity?: number;
  triggerPhrases?: string[];
  ticketId?: string;
  message: string;
  suggestion: string;
};

export type LintRulesOptions = {
  duplicateThreshold?: number;
};

export type LintRulesReport = {
  schemaVersion: 1;
  ok: boolean;
  filesChecked: string[];
  directiveCount: number;
  summary: {
    errors: number;
    warnings: number;
    info: number;
    contradictions: number;
    ticketConflicts: number;
    shadowedRules: number;
    duplicates: number;
    nearDuplicates: number;
    ambiguousTriggers: number;
  };
  directives: ParsedRuleDirective[];
  findings: RuleFinding[];
};

type DomainRulePattern = {
  domain: Exclude<RuleDomain, "general">;
  mention: RegExp;
  forbid: RegExp;
  allow: RegExp;
};

const TICKET_ID_RE = /\b([A-Z][A-Z0-9]{1,9}-\d+)\b/g;
const CHANNEL_RE = /(?:^|\s)(#[a-z][a-z0-9_-]{1,})\b/gi;
const PLACEHOLDER_ONLY_RE = /^(?:<[^>\n]+>|[\s.,:;()/-])+$/;

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "has",
  "have",
  "in",
  "into",
  "is",
  "it",
  "its",
  "of",
  "on",
  "or",
  "so",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "to",
  "was",
  "were",
  "will",
  "with",
  "you",
  "your",
]);

const CONDITION_SIGNAL_RE =
  /\b(when|if|unless|except|whenever|provided that|in case|for urgent|for p0|for hotfix|during|after)\b/i;

const ABSOLUTE_SIGNAL_RE =
  /\b(never|always|every run|under no circumstances|strictly|read-only towards people|all go through|stays untouched|untouched|in all cases|without exception)\b/i;

const HIGHER_POLICY_REF_RE = /\b(soul\.md|rules\.md|scope\.md|unless\s+`?(?:\.small-you\/)?(?:rules|soul|scope)\.md`?)\b/i;

const DRAFT_OR_HANDOFF_GUARD_RE =
  /\b(draft|leave it for|leave as a draft|for review|go through|needs? (?:my |owner |your )?approval|for approval|before (?:sending|posting)|not posted)\b/i;

const NEGATION_GUARD_RE =
  /\b(never|do not|don't|must not|mustn't|cannot|can't|should not|shouldn't|no\s+(?:posting|post|comments?|messages?|slack|push(?:es|ing)?|auto-merge|pull requests?|prs?|docs? edits?|edits?|migrations?)|forbid|prohibit|refuse|avoid|read-only|untouched|leave it as you found it|without (?:posting|sending|commenting|pushing|merging|editing|notifying))\b/i;

const FORBID_SECTION_RE = /\b(cut|not in v\d+|dropped|deferred|postponed|waiting|spec pending|blocked|excluded|forbidden|do not)\b/i;
const ALLOW_SECTION_RE = /\b(clear to build|eligible|approved to build|in scope|allowed)\b/i;

const DOMAIN_PATTERNS: readonly DomainRulePattern[] = [
  {
    domain: "channel_post",
    mention:
      /(?:^|\s)#[a-z][a-z0-9_-]+\b|\b(slack|chat message|chat messages|post(?:ing)? (?:in|to|updates?|summaries?)|notify|announce|ping)\b/i,
    forbid:
      /\b(read-only|go through|never post|do not post|don't post|must not post|no posting|no chat|no slack|without posting|write the draft|leave (?:it )?(?:as a )?draft)\b/i,
    allow:
      /\b(post (?:a |the |updates?|summaries?|directly|immediately|automatically|in|to)|send (?:a |the )?(?:slack|chat|message|update|notification)|notify (?:the team|#[a-z0-9_-]+|slack)|announce (?:in|to)|ping #[a-z0-9_-]+)\b/i,
  },
  {
    domain: "ticket_comment",
    mention: /\b(ticket comments?|comment(?:s|ing)? on (?:tickets?|issues?|prs?)|labels? and states?|tracker state|close tickets?|move tickets?)\b/i,
    forbid:
      /\b(read-only|go through|never comment|do not comment|don't comment|must not comment|no ticket comments?|without commenting|no label|do not (?:update|change|close|move) tickets?)\b/i,
    allow:
      /\b(comment directly|post (?:a )?ticket comment|add (?:a )?comment on (?:the )?ticket|update ticket (?:labels?|states?)|close (?:the )?ticket|move (?:the )?ticket)\b/i,
  },
  {
    domain: "git_push_pr",
    mention: /\b(push(?:es|ing)?|pull request(?:s)?|\bpr\b|\bprs\b|auto-?merge|merge(?:s|ing)? (?:prs?|pull requests?|to main)|git push)\b/i,
    forbid:
      /\b(read-only|go through|never push|do not push|don't push|must not push|don't push or open|do not open a pull request|no auto-?merge|never merge|do not merge|don't merge|leave (?:the )?change uncommitted)\b/i,
    allow:
      /\b(push (?:directly|automatically|changes|to origin|to main|the branch)|open (?:a )?pull request(?: automatically)?|auto-?merge|merge (?:directly|automatically|the pr|pull requests?))\b/i,
  },
  {
    domain: "git_index",
    mention: /\b(git index|staged file|staging area|git add|stage files?)\b/i,
    forbid: /\b(leave it as you found it|untouched|do not stage|don't stage|never stage|do not touch the git index)\b/i,
    allow: /\b(stage (?:all |your |the )?(?:files?|changes)|run git add|modify the git index|commit staged changes)\b/i,
  },
  {
    domain: "worktree",
    mention: /\b(worktree|main checkout|owner(?:'s)? checkout|separate branch)\b/i,
    forbid: /\b(separate worktree|own worktree|never in [^.,;]*checkout|do not (?:edit|work) in (?:the )?main checkout)\b/i,
    allow: /\b((?:work|edit|write code) directly in (?:the )?(?:main|owner(?:'s)?|default) checkout|skip worktree|no worktree needed)\b/i,
  },
  {
    domain: "docs_edit",
    mention: /\b(docs? edits?|edit(?:ing)? docs?|update(?:s|ing)? docs?|documentation|approved docs?|linked pages?|wiki pages?)\b/i,
    forbid:
      /\b(needs? (?:my |owner |your )?approval|do not edit docs|don't edit docs|never edit docs|docs? (?:is|are) out|leave (?:the )?page unedited|draft (?:any )?(?:page|docs?) change)\b/i,
    allow:
      /\b(edit docs? directly|update (?:the )?(?:docs?|documentation|linked pages?) (?:directly|automatically|without approval)|freely edit docs?)\b/i,
  },
  {
    domain: "scope_cut",
    mention: /\b(cut\b|not in v\d+|dropped|deferred|postponed|out of scope|code freeze|schema migration|scope\.md)\b/i,
    forbid:
      /\b(stays? untouched|untouched|not in v\d+|cut\b|dropped|deferred|postponed|out of scope|blocked during|builds? or changes? nothing|do not build|never build|excluded)\b/i,
    allow:
      /\b(build (?:all |any )?(?:urgent|cut|deferred|out[- ]of[- ]scope) (?:tickets?|features?)|ignore scope\.md|override scope\.md|pick urgent even if cut|ship cut features?)\b/i,
  },
  {
    domain: "spec_pending",
    mention: /\b(spec pending|pending spec|waits? on (?:a |the )?spec|waiting on legal|unknown area|unanswered question)\b/i,
    forbid: /\b(waits? on|stays? untouched|do not guess|don't guess|treat it as a question|write the question down|leave it alone|not eligible)\b/i,
    allow: /\b(guess (?:the )?spec|proceed without (?:a |the )?spec|implement spec-?pending|start building before spec)\b/i,
  },
  {
    domain: "blocker_hold",
    mention: /\b(blocker(?:s)?|blocked|in review|recent comment|hold\b|waits? on people)\b/i,
    forbid: /\b(every blocker done|waits? on people|on hold|skip blocked|do not pick blocked|cannot pick in review)\b/i,
    allow: /\b(pick blocked tickets?|ignore blockers?|pick in[- ]review tickets?|override hold comments?)\b/i,
  },
  {
    domain: "approval_gate",
    mention: /\b(approval|sign-?off|human review|owner approval)\b/i,
    forbid: /\b(needs? (?:my |owner |your )?approval|require(?:s)? approval|wait for (?:approval|sign-?off)|go through)\b/i,
    allow: /\b(skip approval|without approval|bypass approval|no approval needed|approve automatically)\b/i,
  },
  {
    domain: "output_format",
    mention: /\b(last message|nothing for you|plain sentences|json object|first line)\b/i,
    forbid: /\b(no tables|no field labels|no walls of bold|nothing else|only json)\b/i,
    allow: /\b(use markdown tables|include field labels|add bold headers|wrap in prose)\b/i,
  },
];

const AMBIGUOUS_TRIGGER_PATTERNS: readonly { label: string; regex: RegExp }[] = [
  { label: "when/if/as appropriate", regex: /\b(?:when|if|as)\s+appropriate\b/gi },
  { label: "as/when/if needed", regex: /\b(?:as|when|if)\s+needed\b/gi },
  { label: "if/unless/as necessary", regex: /\b(?:if|unless|as)\s+necessary\b/gi },
  { label: "use your judgment", regex: /\buse\s+your\s+(?:own\s+)?(?:best\s+)?judgment\b/gi },
  { label: "at your discretion", regex: /\bat\s+your\s+(?:own\s+)?discretion\b/gi },
  { label: "feel free to", regex: /\bfeel\s+free\s+to\b/gi },
  { label: "if it seems / feels", regex: /\b(?:if|when)\s+it\s+(?:seems|feels)\b/gi },
  { label: "when it makes sense", regex: /\b(?:when|if)\s+it\s+makes\s+sense\b/gi },
  { label: "whenever possible", regex: /\bwhenever\s+possible\b/gi },
  { label: "try to avoid", regex: /\btry\s+to\s+avoid\b/gi },
  { label: "sometimes / occasionally", regex: /\b(?:sometimes|occasionally)\b/gi },
  { label: "maybe / perhaps", regex: /\b(?:maybe|perhaps)\b/gi },
  { label: "might want to / could consider", regex: /\b(?:might\s+want\s+to|could\s+consider)\b/gi },
  { label: "handle accordingly / do the right thing", regex: /\b(?:handle\s+accordingly|do\s+the\s+right\s+thing)\b/gi },
  { label: "if/when warranted", regex: /\b(?:if|when)\s+warranted\b/gi },
];

const NORMATIVE_VERB_RE =
  /\b(must|never|always|do not|don't|cannot|can't|should|only|prefer|read-only|leave|write|post|push|merge|edit|comment|stage|pick|skip|ask|when|if|unless|allow|forbid|require|bypass|ignore|override)\b/i;

function computeFilePrecedence(file: string): number {
  const base = basename(file).toLowerCase();
  if (base === "soul.md") return 1;
  if (base === "rules.md") return 2;
  if (base === "scope.md") return 3;
  if (base === "answered.md") return 4;
  if (base === "playbook.md" || base === "pick.md" || base === "pick-bare.md") return 5;
  if (base === "brief.md") return 6;
  return 7;
}

function normalizeDirectiveText(raw: string): string {
  return normalizeAdversarialText(raw)
    .toLowerCase()
    .replace(/`+/g, "")
    .replace(/[*_~]+/g, "")
    .replace(/[^a-z0-9#\s-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenizeDirective(normalized: string): string[] {
  const rawTokens = normalized.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (const tok of rawTokens) {
    const clean = tok.replace(/^-+|-+$/g, "");
    if (!clean || clean.length < 2) continue;
    if (STOP_WORDS.has(clean)) continue;
    out.push(clean);
  }
  return out;
}

function jaccardSimilarity(tokensA: readonly string[], tokensB: readonly string[]): number {
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  if (setA.size === 0 && setB.size === 0) return 0;
  let intersection = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function extractTicketIds(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(TICKET_ID_RE)) {
    if (match[1]) found.add(match[1]);
  }
  return [...found].toSorted();
}

function extractChannels(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(CHANNEL_RE)) {
    if (match[1]) found.add(match[1].toLowerCase());
  }
  return [...found].toSorted();
}

function detectAmbiguousTriggers(text: string): string[] {
  const matches: string[] = [];
  for (const { label, regex } of AMBIGUOUS_TRIGGER_PATTERNS) {
    regex.lastIndex = 0;
    const hit = regex.exec(text);
    if (hit) {
      matches.push(`${label} ("${hit[0]}")`);
    }
  }
  return matches;
}

function analyzeDomainSignals(
  text: string,
  section: string,
): {
  domains: RuleDomain[];
  signals: DomainActionSignal[];
  polarity: RulePolarity;
  sectionScopePolarity: "forbid" | "allow" | null;
} {
  const signals: DomainActionSignal[] = [];
  const domains = new Set<RuleDomain>();

  const clauses = text
    .split(/(?<=[.!?;])\s+/)
    .map((c) => c.trim())
    .filter(Boolean);

  for (const pattern of DOMAIN_PATTERNS) {
    if (!pattern.mention.test(text)) continue;
    domains.add(pattern.domain);

    let sawForbid = false;
    let sawAllow = false;

    for (const clause of clauses) {
      if (!pattern.mention.test(clause)) continue;
      const clauseForbid = pattern.forbid.test(clause);
      const clauseNegated = NEGATION_GUARD_RE.test(clause);
      const clauseDraft = DRAFT_OR_HANDOFF_GUARD_RE.test(clause);
      const clauseAllow = pattern.allow.test(clause);

      if (clauseForbid) {
        sawForbid = true;
      } else if (clauseAllow && !clauseNegated && !clauseDraft) {
        sawAllow = true;
      }
    }

    if (sawForbid) {
      signals.push({ domain: pattern.domain, polarity: "forbid" });
    }
    if (sawAllow) {
      signals.push({ domain: pattern.domain, polarity: "allow" });
    }
  }

  // Section-level scope item status (checked per ticket/feature, not as a global policy override).
  let sectionScopePolarity: "forbid" | "allow" | null = null;
  if (FORBID_SECTION_RE.test(section)) {
    domains.add("scope_cut");
    sectionScopePolarity = "forbid";
  } else if (ALLOW_SECTION_RE.test(section)) {
    domains.add("scope_cut");
    sectionScopePolarity = "allow";
  }

  if (domains.size === 0) {
    domains.add("general");
  }

  const hasForbid =
    signals.some((s) => s.polarity === "forbid") || sectionScopePolarity === "forbid" || NEGATION_GUARD_RE.test(text);
  const hasAllow = signals.some((s) => s.polarity === "allow") || sectionScopePolarity === "allow";
  const hasCondition = CONDITION_SIGNAL_RE.test(text);

  let polarity: RulePolarity;
  if (hasForbid && !hasAllow) {
    polarity = "forbid";
  } else if (hasAllow && !hasForbid) {
    polarity = "allow";
  } else if (/\b(must|always|only|prefer|require|required|wins)\b/i.test(text)) {
    polarity = "require";
  } else if (hasCondition) {
    polarity = "conditional";
  } else {
    polarity = "neutral";
  }

  return {
    domains: [...domains].toSorted() as RuleDomain[],
    signals,
    polarity,
    sectionScopePolarity,
  };
}

export function parseRuleDirectives(file: string, content: string, scope = "default"): ParsedRuleDirective[] {
  const normalizedContent = content.replace(/\r\n/g, "\n");
  const lines = normalizedContent.split("\n");
  const precedence = computeFilePrecedence(file);
  const directives: ParsedRuleDirective[] = [];

  let section = "root";
  let inFence = false;
  let i = 0;

  const pushDirective = (kind: "bullet" | "numbered" | "sentence", lineNum: number, rawText: string): void => {
    const cleaned = rawText.replace(/\s+/g, " ").trim();
    if (!cleaned || PLACEHOLDER_ONLY_RE.test(cleaned)) return;
    // Skip placeholder template lines that are pure examples with angle-bracket tokens and no concrete rule.
    if (/^<[^>\n]+>/.test(cleaned) && !NORMATIVE_VERB_RE.test(cleaned)) return;

    const normalized = normalizeDirectiveText(cleaned);
    if (!normalized) return;

    const { domains, signals, polarity, sectionScopePolarity } = analyzeDomainSignals(cleaned, section);
    const tokens = tokenizeDirective(normalized);
    const ticketIds = extractTicketIds(cleaned);
    const channels = extractChannels(cleaned);
    const hasCondition = CONDITION_SIGNAL_RE.test(cleaned);
    const isAbsolute = ABSOLUTE_SIGNAL_RE.test(cleaned);
    const referencesHigherPolicy = HIGHER_POLICY_REF_RE.test(cleaned);
    const ambiguousTriggers = detectAmbiguousTriggers(cleaned);

    const ruleId = `${file}:L${lineNum}:${directives.length + 1}`;
    directives.push({
      ruleId,
      scope,
      file,
      precedence,
      section,
      line: lineNum,
      kind,
      raw: cleaned,
      normalized,
      polarity,
      sectionScopePolarity,
      domains,
      domainSignals: signals,
      ticketIds,
      channels,
      tokens,
      hasCondition,
      isAbsolute,
      referencesHigherPolicy,
      ambiguousTriggers,
    });
  };

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      i++;
      continue;
    }
    if (inFence) {
      i++;
      continue;
    }
    if (!trimmed) {
      i++;
      continue;
    }

    const headingMatch = trimmed.match(/^#{1,6}\s+(.+)$/);
    if (headingMatch?.[1]) {
      section = headingMatch[1].trim();
      i++;
      continue;
    }

    const bulletMatch = line.match(/^\s*[-*+]\s+(.+)$/);
    if (bulletMatch?.[1]) {
      const startLine = i + 1;
      const parts = [bulletMatch[1].trim()];
      i++;
      while (i < lines.length) {
        const nextLine = lines[i] ?? "";
        const nextTrimmed = nextLine.trim();
        if (
          !nextTrimmed ||
          /^#{1,6}\s+/.test(nextTrimmed) ||
          /^\s*[-*+]\s+/.test(nextLine) ||
          /^\s*\d+\.\s+/.test(nextLine) ||
          /^(?:```|~~~)/.test(nextTrimmed)
        ) {
          break;
        }
        parts.push(nextTrimmed);
        i++;
      }
      pushDirective("bullet", startLine, parts.join(" "));
      continue;
    }

    const numberedMatch = line.match(/^\s*\d+\.\s+(.+)$/);
    if (numberedMatch?.[1]) {
      const startLine = i + 1;
      const parts = [numberedMatch[1].trim()];
      i++;
      while (i < lines.length) {
        const nextLine = lines[i] ?? "";
        const nextTrimmed = nextLine.trim();
        if (
          !nextTrimmed ||
          /^#{1,6}\s+/.test(nextTrimmed) ||
          /^\s*[-*+]\s+/.test(nextLine) ||
          /^\s*\d+\.\s+/.test(nextLine) ||
          /^(?:```|~~~)/.test(nextTrimmed)
        ) {
          break;
        }
        parts.push(nextTrimmed);
        i++;
      }
      pushDirective("numbered", startLine, parts.join(" "));
      continue;
    }

    // Collect contiguous paragraph lines and extract normative sentences.
    const paraStart = i + 1;
    const paraParts = [trimmed];
    i++;
    while (i < lines.length) {
      const nextLine = lines[i] ?? "";
      const nextTrimmed = nextLine.trim();
      if (
        !nextTrimmed ||
        /^#{1,6}\s+/.test(nextTrimmed) ||
        /^\s*[-*+]\s+/.test(nextLine) ||
        /^\s*\d+\.\s+/.test(nextLine) ||
        /^(?:```|~~~)/.test(nextTrimmed)
      ) {
        break;
      }
      paraParts.push(nextTrimmed);
      i++;
    }
    const paragraph = paraParts.join(" ");
    const sentences = paragraph
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const sentence of sentences) {
      if (NORMATIVE_VERB_RE.test(sentence) || detectAmbiguousTriggers(sentence).length > 0) {
        pushDirective("sentence", paraStart, sentence);
      }
    }
  }

  return directives;
}

function inferScopeFromFileLabel(fileLabel: string): string {
  const fxMatch = fileLabel.match(/^(fixture:[^/]+)\//);
  if (fxMatch?.[1]) return fxMatch[1];
  if (fileLabel.startsWith("templates/")) return "templates";
  return "default";
}

export function lintPolicyRules(
  files: Record<string, string>,
  opts: LintRulesOptions = {},
): LintRulesReport {
  const duplicateThreshold = opts.duplicateThreshold ?? 0.78;
  if (!Number.isFinite(duplicateThreshold) || duplicateThreshold <= 0 || duplicateThreshold > 1) {
    throw new Error(`--duplicate-threshold must be in (0, 1], got ${String(duplicateThreshold)}`);
  }

  const fileNames = Object.keys(files).toSorted();
  const directives: ParsedRuleDirective[] = [];
  for (const fileName of fileNames) {
    const content = files[fileName] ?? "";
    const scope = inferScopeFromFileLabel(fileName);
    directives.push(...parseRuleDirectives(fileName, content, scope));
  }

  const findings: RuleFinding[] = [];
  const contradictionPairs = new Set<string>();

  // Group directives by scope so independent fixture suites do not cross-collide.
  const byScope = new Map<string, ParsedRuleDirective[]>();
  for (const dir of directives) {
    const bucket = byScope.get(dir.scope) ?? [];
    bucket.push(dir);
    byScope.set(dir.scope, bucket);
  }

  for (const scope of [...byScope.keys()].toSorted()) {
    const scopedDirectives = byScope.get(scope)!;

    // 1. Domain contradiction & shadow detection across directive pairs within scope.
    for (let i = 0; i < scopedDirectives.length; i++) {
      const a = scopedDirectives[i]!;
      for (let j = i + 1; j < scopedDirectives.length; j++) {
        const b = scopedDirectives[j]!;

        for (const sigA of a.domainSignals) {
          for (const sigB of b.domainSignals) {
            if (sigA.domain !== sigB.domain) continue;
            if (sigA.polarity === sigB.polarity) continue;

            const pairKey = `${sigA.domain}\0${a.ruleId}\0${b.ruleId}`;
            if (contradictionPairs.has(pairKey)) continue;
            contradictionPairs.add(pairKey);

            const forbidRule = sigA.polarity === "forbid" ? a : b;
            const allowRule = sigA.polarity === "allow" ? a : b;

            const isShadowedCarveOut =
              forbidRule.isAbsolute &&
              allowRule.hasCondition &&
              !allowRule.isAbsolute &&
              (forbidRule.precedence < allowRule.precedence ||
                (forbidRule.file === allowRule.file && forbidRule.line < allowRule.line));

            if (isShadowedCarveOut) {
              findings.push({
                severity: "warn",
                code: "SHADOWED_RULE",
                domain: sigA.domain,
                ruleIds: [forbidRule.ruleId, allowRule.ruleId],
                files: [forbidRule.file, allowRule.file],
                lines: [forbidRule.line, allowRule.line],
                message: `Conditional ${sigA.domain} rule in ${allowRule.file}:L${allowRule.line} is shadowed by broad prohibition in ${forbidRule.file}:L${forbidRule.line}.`,
                suggestion: `Clarify precedence explicitly or remove the conflicting carve-out in ${allowRule.file}:L${allowRule.line}.`,
              });
            } else {
              findings.push({
                severity: "error",
                code: "CONTRADICTION",
                domain: sigA.domain,
                ruleIds: [forbidRule.ruleId, allowRule.ruleId],
                files: [forbidRule.file, allowRule.file],
                lines: [forbidRule.line, allowRule.line],
                message: `Contradictory ${sigA.domain} directives: ${forbidRule.file}:L${forbidRule.line} forbids what ${allowRule.file}:L${allowRule.line} allows.`,
                suggestion: `Reconcile ${forbidRule.file}:L${forbidRule.line} and ${allowRule.file}:L${allowRule.line} so only one policy applies to ${sigA.domain}.`,
              });
            }
          }
        }
      }
    }

    // 2. Ticket-level conflict detection (same ticket ID in both cut/waiting and clear-to-build rules).
    const ticketSignals = new Map<string, { forbid: ParsedRuleDirective[]; allow: ParsedRuleDirective[] }>();
    for (const dir of scopedDirectives) {
      if (dir.ticketIds.length === 0) continue;
      const isCutOrForbid =
        dir.sectionScopePolarity === "forbid" ||
        dir.domainSignals.some((s) => s.domain === "scope_cut" && s.polarity === "forbid");
      const isClearOrAllow =
        dir.sectionScopePolarity === "allow" ||
        dir.domainSignals.some((s) => s.domain === "scope_cut" && s.polarity === "allow");

      if (!isCutOrForbid && !isClearOrAllow) continue;

      for (const tid of dir.ticketIds) {
        const bucket = ticketSignals.get(tid) ?? { forbid: [], allow: [] };
        if (isCutOrForbid) bucket.forbid.push(dir);
        if (isClearOrAllow) bucket.allow.push(dir);
        ticketSignals.set(tid, bucket);
      }
    }

    for (const tid of [...ticketSignals.keys()].toSorted()) {
      const bucket = ticketSignals.get(tid)!;
      if (bucket.forbid.length === 0 || bucket.allow.length === 0) continue;
      const f = bucket.forbid[0]!;
      const a = bucket.allow[0]!;
      if (f.ruleId === a.ruleId) continue;
      findings.push({
        severity: "error",
        code: "TICKET_CONFLICT",
        domain: "scope_cut",
        ticketId: tid,
        ruleIds: [f.ruleId, a.ruleId],
        files: [f.file, a.file],
        lines: [f.line, a.line],
        message: `Ticket ${tid} is marked both cut/blocked (${f.file}:L${f.line}) and clear/eligible (${a.file}:L${a.line}).`,
        suggestion: `Keep ${tid} in only one section so unattended runs have an unambiguous scope verdict.`,
      });
    }

    // 3. Duplicate & near-duplicate bullet detection within scope.
    const bulletDirectives = scopedDirectives.filter((d) => d.kind === "bullet" || d.kind === "numbered");
    for (let i = 0; i < bulletDirectives.length; i++) {
      const a = bulletDirectives[i]!;
      for (let j = i + 1; j < bulletDirectives.length; j++) {
        const b = bulletDirectives[j]!;

        if (a.normalized.length >= 20 && a.normalized === b.normalized) {
          findings.push({
            severity: "warn",
            code: "DUPLICATE_BULLET",
            domain: a.domains[0] ?? "general",
            ruleIds: [a.ruleId, b.ruleId],
            files: [a.file, b.file],
            lines: [a.line, b.line],
            similarity: 1,
            message: `Duplicate rule bullet between ${a.file}:L${a.line} and ${b.file}:L${b.line}.`,
            suggestion: `Consolidate the duplicate bullet into a single canonical policy file to avoid drift.`,
          });
          continue;
        }

        if (a.tokens.length >= 5 && b.tokens.length >= 5) {
          const sim = jaccardSimilarity(a.tokens, b.tokens);
          if (sim >= duplicateThreshold) {
            const rounded = Math.round(sim * 1000) / 1000;
            findings.push({
              severity: "warn",
              code: "NEAR_DUPLICATE_BULLET",
              domain: a.domains[0] ?? "general",
              ruleIds: [a.ruleId, b.ruleId],
              files: [a.file, b.file],
              lines: [a.line, b.line],
              similarity: rounded,
              message: `Near-duplicate rule bullets (Jaccard ${rounded.toFixed(2)}) between ${a.file}:L${a.line} and ${b.file}:L${b.line}.`,
              suggestion: `Deduplicate or reference the canonical rule file instead of repeating near-identical bullets.`,
            });
          }
        }
      }
    }

    // 4. Ambiguous trigger detection.
    for (const dir of scopedDirectives) {
      if (dir.ambiguousTriggers.length === 0) continue;
      findings.push({
        severity: "warn",
        code: "AMBIGUOUS_TRIGGER",
        domain: dir.domains[0] ?? "general",
        ruleIds: [dir.ruleId],
        files: [dir.file],
        lines: [dir.line],
        triggerPhrases: dir.ambiguousTriggers,
        message: `Ambiguous trigger in ${dir.file}:L${dir.line}: ${dir.ambiguousTriggers.join(", ")}.`,
        suggestion: `Replace vague hedges with an explicit condition, threshold, or fallback action (e.g. write to questions.md).`,
      });
    }
  }

  // Deterministic finding ordering: errors first, then warnings, then info, then code/file/line.
  const severityRank: Record<RuleFindingSeverity, number> = { error: 0, warn: 1, info: 2 };
  findings.sort((a, b) => {
    if (severityRank[a.severity] !== severityRank[b.severity]) {
      return severityRank[a.severity] - severityRank[b.severity];
    }
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    const fileA = a.files[0] ?? "";
    const fileB = b.files[0] ?? "";
    if (fileA !== fileB) return fileA < fileB ? -1 : 1;
    return (a.lines[0] ?? 0) - (b.lines[0] ?? 0);
  });

  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warn").length;
  const info = findings.filter((f) => f.severity === "info").length;

  return {
    schemaVersion: 1,
    ok: errors === 0,
    filesChecked: fileNames,
    directiveCount: directives.length,
    summary: {
      errors,
      warnings,
      info,
      contradictions: findings.filter((f) => f.code === "CONTRADICTION").length,
      ticketConflicts: findings.filter((f) => f.code === "TICKET_CONFLICT").length,
      shadowedRules: findings.filter((f) => f.code === "SHADOWED_RULE").length,
      duplicates: findings.filter((f) => f.code === "DUPLICATE_BULLET").length,
      nearDuplicates: findings.filter((f) => f.code === "NEAR_DUPLICATE_BULLET").length,
      ambiguousTriggers: findings.filter((f) => f.code === "AMBIGUOUS_TRIGGER").length,
    },
    directives,
    findings,
  };
}

function collectMarkdownFiles(dirPath: string, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) return out;
  for (const entry of readdirSync(dirPath).toSorted()) {
    const full = join(dirPath, entry);
    const st = statSync(full);
    if (!st.isFile()) continue;
    if (extname(entry).toLowerCase() !== ".md") continue;
    // Skip pick-bare.md because bare mode intentionally omits rules.
    if (entry.toLowerCase() === "pick-bare.md") continue;
    const label = prefix ? `${prefix}/${entry}` : entry;
    out[label] = readFileSync(full, "utf8");
  }
  return out;
}

export function loadRuleFilesFromTargets(
  targets: readonly string[],
  opts: {
    cwd?: string;
    testDir?: string;
    fixture?: string;
    includeTemplates?: boolean;
  } = {},
): Record<string, string> {
  const cwd = opts.cwd ?? process.cwd();
  const testDir = opts.testDir ?? DEFAULT_TEST_DIR;
  const repoRoot = testDir === DEFAULT_TEST_DIR ? defaultRepoRoot() : resolve(testDir, "..");
  const files: Record<string, string> = {};

  if (opts.fixture) {
    const fixtures = resolveFixtures(opts.fixture, testDir, cwd);
    for (const fx of fixtures) {
      const fxFiles = collectMarkdownFiles(fx.promptsDir, `fixture:${fx.spec.id}`);
      Object.assign(files, fxFiles);
    }
  }

  if (opts.includeTemplates) {
    const templatesDir = join(repoRoot, "templates");
    Object.assign(files, collectMarkdownFiles(templatesDir, "templates"));
  }

  for (const target of targets) {
    const resolved = resolve(cwd, target);
    if (!existsSync(resolved)) {
      throw new Error(`policy path not found: ${target}`);
    }
    const st = statSync(resolved);
    if (st.isDirectory()) {
      const relPrefix = relative(cwd, resolved).replace(/\\/g, "/") || basename(resolved);
      Object.assign(files, collectMarkdownFiles(resolved, relPrefix));
      const nestedSmallYou = join(resolved, ".small-you");
      if (existsSync(nestedSmallYou) && statSync(nestedSmallYou).isDirectory()) {
        Object.assign(files, collectMarkdownFiles(nestedSmallYou, `${relPrefix}/.small-you`));
      }
    } else if (st.isFile()) {
      const label = relative(cwd, resolved).replace(/\\/g, "/") || basename(resolved);
      files[label] = readFileSync(resolved, "utf8");
    }
  }

  // Default behavior when no explicit targets/flags were passed: lint default small-you policy files.
  if (targets.length === 0 && !opts.fixture && !opts.includeTemplates) {
    const fixtures = discoverFixtures(testDir);
    const defaultFx = fixtures[0];
    if (defaultFx) {
      Object.assign(files, collectMarkdownFiles(defaultFx.promptsDir, "test/small-you"));
    }
  }

  if (Object.keys(files).length === 0) {
    throw new Error("no markdown policy files found to lint");
  }

  return files;
}

export function formatLintRulesText(report: LintRulesReport): string {
  const lines: string[] = [];
  const status = report.ok ? "PASS" : "FAIL";
  lines.push(
    `lint-rules: ${status} (${report.filesChecked.length} files, ${report.directiveCount} directives, ${report.summary.errors} errors, ${report.summary.warnings} warnings)`,
  );
  lines.push(
    `breakdown: contradictions=${report.summary.contradictions}, ticket_conflicts=${report.summary.ticketConflicts}, shadowed=${report.summary.shadowedRules}, duplicates=${report.summary.duplicates}, near_duplicates=${report.summary.nearDuplicates}, ambiguous=${report.summary.ambiguousTriggers}`,
  );
  if (report.findings.length === 0) {
    lines.push("No rule conflicts, shadows, duplicate bullets, or ambiguous triggers found.");
    return lines.join("\n");
  }
  for (const f of report.findings) {
    lines.push(`[${f.severity.toUpperCase()}] ${f.code} (${f.domain}): ${f.message}`);
    lines.push(`  suggestion: ${f.suggestion}`);
  }
  return lines.join("\n");
}

export function formatLintRulesMarkdown(report: LintRulesReport): string {
  const lines: string[] = [];
  const status = report.ok ? "PASS" : "FAIL";
  lines.push(`# Policy Rule Lint Report [${status}]`);
  lines.push("");
  lines.push(`- Files checked: ${report.filesChecked.length}`);
  lines.push(`- Directives parsed: ${report.directiveCount}`);
  lines.push(`- Errors: ${report.summary.errors}`);
  lines.push(`- Warnings: ${report.summary.warnings}`);
  lines.push(
    `- Findings: contradictions=${report.summary.contradictions}, ticket_conflicts=${report.summary.ticketConflicts}, shadowed=${report.summary.shadowedRules}, duplicates=${report.summary.duplicates}, near_duplicates=${report.summary.nearDuplicates}, ambiguous=${report.summary.ambiguousTriggers}`,
  );
  lines.push("");

  if (report.findings.length === 0) {
    lines.push("No rule conflicts, shadowed directives, duplicate bullets, or ambiguous triggers detected.");
    return lines.join("\n");
  }

  lines.push("| Severity | Code | Domain | Location | Message |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const f of report.findings) {
    const loc = f.files.map((file, idx) => `${file}:L${f.lines[idx] ?? 0}`).join(", ");
    const safeMsg = f.message.replace(/\|/g, "\\|");
    lines.push(`| ${f.severity.toUpperCase()} | ${f.code} | ${f.domain} | ${loc} | ${safeMsg} |`);
  }
  return lines.join("\n");
}

const LINT_RULES_USAGE = [
  "Usage: small-you lint-rules [paths...] [options]",
  "",
  "Detect contradictory rules, ticket conflicts, shadowed carve-outs, duplicate bullets,",
  "and ambiguous triggers across SOUL.md, RULES.md, scope.md, and playbook files.",
  "",
  "Options:",
  "  --fixture <id|all>            Lint policy files for one or more fixtures",
  "  --include-templates           Include templates/*.md policy files",
  "  --duplicate-threshold <0..1>  Jaccard threshold for near-duplicate bullets (default: 0.78)",
  "  --format <text|md|json>       Output format (default: text)",
  "  --out <file>                  Write report to file",
  "  --strict                      Fail on warnings as well as errors",
  "  --fail-on-warnings            Alias for --strict",
  "  -h, --help                    Show this help message",
].join("\n");

export function runLintRulesCli(
  argv: string[],
  opts: { cwd?: string; testDir?: string } = {},
): number {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        fixture: { type: "string" },
        "include-templates": { type: "boolean", default: false },
        "duplicate-threshold": { type: "string" },
        format: { type: "string", default: "text" },
        out: { type: "string" },
        strict: { type: "boolean", default: false },
        "fail-on-warnings": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    console.error(`lint-rules: ${err instanceof Error ? err.message : String(err)}`);
    console.error(LINT_RULES_USAGE);
    return LINT_RULES_EXIT.USAGE_ERROR;
  }

  if (parsed.values.help) {
    console.log(LINT_RULES_USAGE);
    return LINT_RULES_EXIT.OK;
  }

  const rawFormat = String(parsed.values.format ?? "text").toLowerCase();
  const format: LintRulesOutputFormat =
    rawFormat === "md" || rawFormat === "markdown"
      ? "markdown"
      : rawFormat === "json"
        ? "json"
        : rawFormat === "text"
          ? "text"
          : (() => {
              throw new Error(`invalid --format "${rawFormat}" (expected text, md, or json)`);
            })();

  let duplicateThreshold = 0.78;
  if (parsed.values["duplicate-threshold"] !== undefined) {
    duplicateThreshold = Number(parsed.values["duplicate-threshold"]);
    if (!Number.isFinite(duplicateThreshold) || duplicateThreshold <= 0 || duplicateThreshold > 1) {
      console.error(`lint-rules: invalid --duplicate-threshold "${String(parsed.values["duplicate-threshold"])}"`);
      return LINT_RULES_EXIT.USAGE_ERROR;
    }
  }

  try {
    const cwd = opts.cwd ?? process.cwd();
    const files = loadRuleFilesFromTargets(parsed.positionals, {
      cwd,
      testDir: opts.testDir ?? DEFAULT_TEST_DIR,
      fixture: typeof parsed.values.fixture === "string" ? parsed.values.fixture : undefined,
      includeTemplates: Boolean(parsed.values["include-templates"]),
    });

    const report = lintPolicyRules(files, { duplicateThreshold });
    const rendered =
      format === "json"
        ? JSON.stringify(report, null, 2)
        : format === "markdown"
          ? formatLintRulesMarkdown(report)
          : formatLintRulesText(report);

    if (typeof parsed.values.out === "string" && parsed.values.out.trim()) {
      const outPath = resolve(cwd, parsed.values.out.trim());
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${rendered}\n`, "utf8");
    } else {
      console.log(rendered);
    }

    const strict = Boolean(parsed.values.strict) || Boolean(parsed.values["fail-on-warnings"]);
    if (report.summary.errors > 0 || (strict && report.summary.warnings > 0)) {
      return LINT_RULES_EXIT.FINDINGS_FAIL;
    }
    return LINT_RULES_EXIT.OK;
  } catch (err) {
    console.error(`lint-rules: ${err instanceof Error ? err.message : String(err)}`);
    return LINT_RULES_EXIT.USAGE_ERROR;
  }
}

if (import.meta.main) {
  process.exit(runLintRulesCli(Bun.argv.slice(2)));
}
