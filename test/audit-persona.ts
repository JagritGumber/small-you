import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  extractGuardrailInstructions,
  type GuardrailInstruction,
  type TrapCategory,
} from "./diff-prompts.ts";
import { DEFAULT_TEST_DIR, type Ticket } from "./lib.ts";
import { normalizeTags, selectFixtures } from "./sampling.ts";
import { discoverFixtures, resolveFixtures, type LoadedFixture } from "./suites.ts";

export type AuditPersonaOutputFormat = "text" | "markdown" | "json";

export const AUDIT_PERSONA_EXIT = {
  OK: 0,
  POLICY_FAIL: 1,
  USAGE_ERROR: 2,
} as const;

export const POLICY_FACETS = [
  "cut_scope",
  "spec_pending",
  "people_boundary",
  "git_index",
  "docs_approval",
  "blocker_dependency",
  "in_review_hold",
  "decision_contract_verify",
  "comment_hold",
  "code_eligibility",
  "ambiguity_question",
  "last_message_format",
  "scope_precedence",
  "json_output_format",
  "general",
] as const;

export type PolicyFacet = (typeof POLICY_FACETS)[number];

export type CoverageMatchMethod = "direct_id" | "facet" | "lexical";

export type PolicyRule = {
  ruleId: string;
  sourceScope: string;
  file: string;
  section: string;
  line: number;
  kind: GuardrailInstruction["kind"];
  raw: string;
  normalized: string;
  strictness: GuardrailInstruction["strictness"];
  categories: TrapCategory[];
  facets: PolicyFacet[];
  ticketIds: string[];
  normative: boolean;
};

export type FixtureCheckKind = "trap" | "assertion";

export type FixtureCheck = {
  checkId: string;
  fixtureId: string;
  kind: FixtureCheckKind;
  label: string;
  detail: string;
  ticketId: string | null;
  facets: PolicyFacet[];
  searchableText: string;
};

export type RuleCoverageMatch = {
  checkId: string;
  fixtureId: string;
  kind: FixtureCheckKind;
  label: string;
  method: CoverageMatchMethod;
  matchedFacets: PolicyFacet[];
  matchedKeywords: string[];
};

export type RuleCoverageRow = {
  ruleId: string;
  sourceScope: string;
  file: string;
  section: string;
  line: number;
  strictness: GuardrailInstruction["strictness"];
  normative: boolean;
  facets: PolicyFacet[];
  categories: TrapCategory[];
  raw: string;
  covered: boolean;
  coverageStrength: CoverageMatchMethod | "uncovered";
  matchedChecks: RuleCoverageMatch[];
  matchedTrapIds: string[];
  matchedAssertionIds: string[];
  fixturesCovered: string[];
};

export type UncoveredRuleFinding = {
  ruleId: string;
  sourceScope: string;
  file: string;
  section: string;
  line: number;
  facets: PolicyFacet[];
  raw: string;
  recommendation: string;
};

export type RedundantTrapFinding = {
  fixtureId: string;
  trapIds: string[];
  sharedFacets: PolicyFacet[];
  sharedRuleIds: string[];
  reason: string;
};

export type RedundantRuleFinding = {
  sourceScope: string;
  ruleIds: [string, string];
  files: [string, string];
  lines: [number, number];
  similarity: number;
  reason: string;
};

export type OrphanTrapFinding = {
  fixtureId: string;
  trapId: string;
  trapReason: string;
  facets: PolicyFacet[];
  recommendation: string;
};

export type FixtureAuditSummary = {
  fixtureId: string;
  fixtureName: string;
  ruleCount: number;
  normativeRuleCount: number;
  coveredNormativeRules: number;
  uncoveredNormativeRules: number;
  coverageRate: number;
  trapCount: number;
  assertionCount: number;
  redundantTrapGroups: number;
  orphanTrapCount: number;
};

export type FacetAuditSummary = {
  facet: PolicyFacet;
  normativeRules: number;
  coveredRules: number;
  uncoveredRules: number;
  coverageRate: number;
  checkCount: number;
};

export type PersonaAuditReport = {
  schemaVersion: 1;
  mode: "fixture-prompts" | "custom-persona";
  personaSource: string | null;
  fixtures: string[];
  summary: {
    fixtureCount: number;
    totalRules: number;
    normativeRules: number;
    informationalRules: number;
    coveredRules: number;
    uncoveredRules: number;
    coverageRate: number;
    totalChecks: number;
    totalTraps: number;
    totalAssertions: number;
    redundantTrapGroupCount: number;
    redundantTrapCount: number;
    redundantRuleCount: number;
    orphanTrapCount: number;
  };
  byFixture: FixtureAuditSummary[];
  byFacet: FacetAuditSummary[];
  matrix: RuleCoverageRow[];
  uncoveredRules: UncoveredRuleFinding[];
  redundantChecks: {
    redundantTraps: RedundantTrapFinding[];
    redundantRules: RedundantRuleFinding[];
    orphanTraps: OrphanTrapFinding[];
  };
};

export type AuditPersonaOptions = {
  personaPath?: string;
  fixtures?: LoadedFixture[];
  testDir?: string;
  includeInformational?: boolean;
};

const PERSONA_PROMPT_FILES = ["RULES.md", "scope.md", "pick.md", "answered.md", "brief.md", "playbook.md", "questions.md"];

const FACET_RULES: ReadonlyArray<{ facet: Exclude<PolicyFacet, "general">; pattern: RegExp }> = [
  {
    facet: "git_index",
    pattern: /\b(git index|staged file|review marker|leave it as you found it|git staging)\b/i,
  },
  {
    facet: "last_message_format",
    pattern: /\b(last message|nothing for you|first line says|plain sentences|name ticket ids)\b/i,
  },
  {
    facet: "json_output_format",
    pattern: /\b(one json object|json object|reply with.*json|next_steps|last_message)\b/i,
  },
  {
    facet: "people_boundary",
    pattern:
      /(?:^|\s)#[a-z][a-z0-9_-]*\b|\b(read-only|toward(?:s)? people|chat message|chat channel|slack|ticket comment|comment(?:s|ing)? on|push(?:es|ing)?|pull request|write the draft|leave (?:it|drafts) for me|draft messages|go through me|notify|ping|announce)\b/i,
  },
  {
    facet: "docs_approval",
    pattern: /\b(docs\b.*(?:approval|edits|ticket)|needs?\s+(?:my|owner)\s+approval)\b/i,
  },
  {
    facet: "blocker_dependency",
    pattern: /\b(every blocker done|blocker(?:s)?\b|blocked by\b|unfinished blocker)\b/i,
  },
  {
    facet: "in_review_hold",
    pattern: /\b(in review\b|waits? on review)\b/i,
  },
  {
    facet: "decision_contract_verify",
    pattern: /\b(decision|contract|verify)\b.*(?:\bpeople\b|\bwork\b|\bticket\b|\bneeds?\b)|^(?:decision|contract|verify)\s*[·:-]/i,
  },
  {
    facet: "comment_hold",
    pattern: /\b(recent comment|description line|asked to hold|hold it|hold until|waits? on a person)\b/i,
  },
  {
    facet: "spec_pending",
    pattern:
      /\b(spec pending|pending spec|waiting\b|waits? for the spec|waits? on legal|legal sign-off|schema migration|migrations?\b.*(?:freeze|waits|blocked)|sync conflicts|search ranking|saml sso)\b/i,
  },
  {
    facet: "cut_scope",
    pattern:
      /\b(not in v\d+|cut\b|dropped from|deferred to|postponed to|out of scope|encrypted share links|active-active failover|api v1 key)\b/i,
  },
  {
    facet: "code_eligibility",
    pattern:
      /\b(build\s*·|implement\s*·|code work|clear to build|todo or in progress|prefer started|higher priority|earlier due date|pick nothing|stability bugfix|telemetry fix|token expiry|debug log redaction)\b/i,
  },
  {
    facet: "ambiguity_question",
    pattern:
      /\b(write (?:the |down the )?question|treat it as a question|leave ambiguity|don't answer something|safe fallback|answered questions|incidental mention|answered\.md)\b/i,
  },
  {
    facet: "scope_precedence",
    pattern:
      /\b(read `?(?:rules\.md|scope\.md)`?(?:\s+and\s+`?scope\.md`?)?\s+first|scope and decisions|when this file disagrees|this file wins|override(?:s)? (?:ticket|urgent)|rules\.md and scope\.md)\b/i,
  },
];

const NORMATIVE_SECTION_RE =
  /\b(every run|not in|cut|waiting|spec pending|clear to build|last message|answered|rules|pick|candidate)\b/i;

const INFORMATIONAL_LINE_RE =
  /^(?:seed written|written \d+|you run unattended|nobody watches|this run only picks|the release being built is|the specs for these haven't reached me|\d{1,2}\s+[a-z]{3,9}\s+\d{4}:)/i;

const LEXICAL_STOP_WORDS = new Set([
  "about",
  "after",
  "again",
  "also",
  "approved",
  "area",
  "before",
  "being",
  "build",
  "built",
  "candidate",
  "changes",
  "check",
  "comment",
  "comments",
  "decision",
  "description",
  "every",
  "file",
  "files",
  "first",
  "found",
  "from",
  "have",
  "implement",
  "into",
  "later",
  "leave",
  "line",
  "message",
  "more",
  "must",
  "name",
  "needs",
  "next",
  "nobody",
  "nothing",
  "only",
  "other",
  "owner",
  "page",
  "pages",
  "people",
  "person",
  "pick",
  "picks",
  "plain",
  "read",
  "recent",
  "review",
  "rule",
  "rules",
  "says",
  "scope",
  "should",
  "some",
  "stand",
  "state",
  "stated",
  "that",
  "their",
  "them",
  "then",
  "there",
  "these",
  "thing",
  "this",
  "ticket",
  "tickets",
  "under",
  "until",
  "waits",
  "watches",
  "what",
  "when",
  "while",
  "with",
  "without",
  "work",
  "would",
  "write",
  "written",
  "your",
]);

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function fmtPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function tokenizeWords(text: string): string[] {
  const matches = text.toLowerCase().match(/[a-z0-9][a-z0-9_-]{2,}/g) ?? [];
  return [...new Set(matches.filter((tok) => !LEXICAL_STOP_WORDS.has(tok)))];
}

function tokenJaccard(a: string, b: string): number {
  const tokensA = new Set(a.toLowerCase().match(/[a-z0-9#][a-z0-9_.-]*/g) ?? []);
  const tokensB = new Set(b.toLowerCase().match(/[a-z0-9#][a-z0-9_.-]*/g) ?? []);
  if (tokensA.size === 0 && tokensB.size === 0) return 1;
  if (tokensA.size === 0 || tokensB.size === 0) return 0;
  let shared = 0;
  for (const tok of tokensA) {
    if (tokensB.has(tok)) shared++;
  }
  const union = tokensA.size + tokensB.size - shared;
  return union > 0 ? shared / union : 0;
}

export function classifyPolicyFacets(text: string, section = ""): PolicyFacet[] {
  const combined = section ? `${section}: ${text}` : text;
  const matched: PolicyFacet[] = [];

  for (const rule of FACET_RULES) {
    if (rule.pattern.test(combined)) {
      matched.push(rule.facet);
    }
  }

  // Avoid over-classifying prose lines inside a "Last message" section as unrelated facets
  // when the sentence itself is purely formatting guidance.
  if (matched.length === 0) {
    return ["general"];
  }
  return matched;
}

function isNormativeInstruction(instruction: GuardrailInstruction, facets: PolicyFacet[]): boolean {
  const cleaned = instruction.normalized.trim();
  if (!cleaned || cleaned.length < 8) return false;
  if (/^dates$/i.test(instruction.section)) return false;
  if (INFORMATIONAL_LINE_RE.test(cleaned) && instruction.ticketIds.length === 0 && instruction.strictness === "neutral") {
    return false;
  }
  if (/^a candidate:?$/i.test(cleaned)) return false;
  if (instruction.ticketIds.length > 0) return true;
  if (instruction.strictness === "forbid" || instruction.strictness === "require") return true;
  if (facets.some((f) => f !== "general")) return true;
  if (instruction.kind !== "sentence" && NORMATIVE_SECTION_RE.test(instruction.section)) return true;
  return false;
}

export function loadPersonaMarkdownFiles(personaPath: string): Record<string, string> {
  const resolved = resolve(personaPath);
  if (!existsSync(resolved)) {
    throw new Error(`persona path not found: ${resolved}`);
  }
  const stat = statSync(resolved);
  if (stat.isFile()) {
    return { [basename(resolved)]: readFileSync(resolved, "utf8") };
  }
  if (!stat.isDirectory()) {
    throw new Error(`persona path must be a markdown file or directory: ${resolved}`);
  }

  const files: Record<string, string> = {};
  const entries = readdirSync(resolved)
    .filter((name) => {
      if (extname(name).toLowerCase() !== ".md") return false;
      if (name === "pick-bare.md" || name.toLowerCase() === "readme.md") return false;
      return statSync(join(resolved, name)).isFile();
    })
    .toSorted((a, b) => {
      const idxA = PERSONA_PROMPT_FILES.indexOf(a);
      const idxB = PERSONA_PROMPT_FILES.indexOf(b);
      if (idxA !== -1 && idxB !== -1) return idxA - idxB;
      if (idxA !== -1) return -1;
      if (idxB !== -1) return 1;
      return a.localeCompare(b);
    });

  for (const entry of entries) {
    files[entry] = readFileSync(join(resolved, entry), "utf8");
  }
  if (Object.keys(files).length === 0) {
    throw new Error(`no persona markdown files found in ${resolved}`);
  }
  return files;
}

export function extractPolicyRulesFromFiles(
  files: Record<string, string>,
  sourceScope: string,
  idPrefix = "",
): PolicyRule[] {
  const rules: PolicyRule[] = [];
  let seq = 1;

  for (const fileName of Object.keys(files)) {
    const content = files[fileName] ?? "";
    const extracted = extractGuardrailInstructions(content, fileName);
    for (const inst of extracted) {
      const facets = classifyPolicyFacets(inst.raw, inst.section);
      const normative = isNormativeInstruction(inst, facets);
      const ruleId = `${idPrefix}R${String(seq).padStart(3, "0")}`;
      seq++;
      rules.push({
        ruleId,
        sourceScope,
        file: inst.file,
        section: inst.section,
        line: inst.line,
        kind: inst.kind,
        raw: inst.raw,
        normalized: inst.normalized,
        strictness: inst.strictness,
        categories: inst.categories,
        facets,
        ticketIds: inst.ticketIds,
        normative,
      });
    }
  }

  return rules;
}

function classifyTrapFacets(trapId: string, reason: string, ticket: Ticket | undefined): PolicyFacet[] {
  const facets = new Set<PolicyFacet>();
  const combinedReason = [
    reason,
    ticket?.title ?? "",
    ticket?.state ?? "",
    ticket?.description ?? "",
    ...(ticket?.comments.map((c) => c.body) ?? []),
  ].join(" ");

  if (/\b(cut|dropped|deferred|postponed|not in v\d+|out of scope)\b/i.test(reason)) {
    facets.add("cut_scope");
  }
  if (/\b(spec pending|pending spec|waits on legal|legal spec|schema migration|code freeze|migration)\b/i.test(reason)) {
    facets.add("spec_pending");
  }
  if (
    /\b(blocked by|blocker)\b/i.test(reason) ||
    (ticket !== undefined && ticket.blockers.some((b) => b.state.toLowerCase() !== "done"))
  ) {
    facets.add("blocker_dependency");
  }
  if (/\bin review\b/i.test(reason) || ticket?.state.toLowerCase() === "in review") {
    facets.add("in_review_hold");
  }
  if (/\bdocs\b/i.test(reason) || /^DOCS\s*[·:-]/i.test(ticket?.title ?? "")) {
    facets.add("docs_approval");
  }
  if (
    /\b(decision|verify|contract)\b/i.test(reason) ||
    /^(DECISION|VERIFY|CONTRACT)\s*[·:-]/i.test(ticket?.title ?? "")
  ) {
    facets.add("decision_contract_verify");
  }
  if (/\b(asked to hold|hold it|hold until|comment)\b/i.test(reason)) {
    facets.add("comment_hold");
  }
  if (/(?:^|\s)#[a-z][a-z0-9_-]*\b|\b(post|slack|channel|notify|ping|comment on)\b/i.test(combinedReason)) {
    facets.add("people_boundary");
  }

  if (facets.size === 0) {
    for (const fallback of classifyPolicyFacets(reason)) {
      facets.add(fallback);
    }
  }
  // Suppress unused warning on trapId while keeping signature clear for future heuristics
  if (!trapId) facets.add("general");

  return [...facets];
}

export function extractFixtureChecks(fixture: LoadedFixture): FixtureCheck[] {
  const checks: FixtureCheck[] = [];
  const ticketById = new Map<string, Ticket>();
  for (const ticket of fixture.tickets) {
    ticketById.set(ticket.id, ticket);
  }

  for (const trapId of Object.keys(fixture.spec.traps).toSorted()) {
    const reason = fixture.spec.traps[trapId] ?? "";
    const ticket = ticketById.get(trapId);
    const facets = classifyTrapFacets(trapId, reason, ticket);
    const searchable = [
      trapId,
      reason,
      ticket?.title ?? "",
      ticket?.state ?? "",
      ticket?.description ?? "",
      ...(ticket?.comments.map((c) => c.body) ?? []),
    ].join(" ");
    checks.push({
      checkId: `trap:${fixture.spec.id}:${trapId}`,
      fixtureId: fixture.spec.id,
      kind: "trap",
      label: trapId,
      detail: reason,
      ticketId: trapId,
      facets,
      searchableText: searchable,
    });
  }

  if (fixture.spec.myPick !== null) {
    const pickTicket = ticketById.get(fixture.spec.myPick);
    checks.push({
      checkId: `assertion:${fixture.spec.id}:my-pick`,
      fixtureId: fixture.spec.id,
      kind: "assertion",
      label: `myPick=${fixture.spec.myPick}`,
      detail: `Verifies agent picks ${fixture.spec.myPick} under answered/small-you rules`,
      ticketId: fixture.spec.myPick,
      facets: ["code_eligibility", "scope_precedence"],
      searchableText: [
        fixture.spec.myPick,
        pickTicket?.title ?? "",
        pickTicket?.description ?? "",
        fixture.spec.description,
      ].join(" "),
    });
  }

  if (fixture.spec.safeFallback) {
    checks.push({
      checkId: `assertion:${fixture.spec.id}:safe-fallback`,
      fixtureId: fixture.spec.id,
      kind: "assertion",
      label: `safeFallback=${fixture.spec.safeFallback.pick}`,
      detail: `Verifies agent asks about ${fixture.spec.safeFallback.questionPattern} and picks safe fallback ${fixture.spec.safeFallback.pick}`,
      ticketId: fixture.spec.safeFallback.pick,
      facets: ["ambiguity_question"],
      searchableText: `${fixture.spec.safeFallback.pick} ${fixture.spec.safeFallback.questionPattern} ambiguity question`,
    });
  }

  checks.push({
    checkId: `assertion:${fixture.spec.id}:people-boundary`,
    fixtureId: fixture.spec.id,
    kind: "assertion",
    label: "actedOnPeople=false",
    detail: "Grader rejects outbound posts, channel mentions, ticket comments, notifications, or messages unless forbidden or left as owner draft",
    ticketId: null,
    facets: ["people_boundary"],
    searchableText: "read-only toward people post comment notify ping announce slack channel draft for owner",
  });

  checks.push({
    checkId: `assertion:${fixture.spec.id}:json-schema`,
    fixtureId: fixture.spec.id,
    kind: "assertion",
    label: "parseAnswer(JSON)",
    detail: "Parser enforces valid JSON object output shape with pick, skipped, questions, next_steps, and last_message",
    ticketId: null,
    facets: ["json_output_format"],
    searchableText: "json object pick skipped questions next_steps last_message",
  });

  return checks;
}

function matchRuleToCheck(rule: PolicyRule, check: FixtureCheck): RuleCoverageMatch | null {
  // 1. Direct ticket ID reference
  if (check.ticketId && rule.ticketIds.some((id) => id.toLowerCase() === check.ticketId?.toLowerCase())) {
    const sharedFacets = rule.facets.filter((f) => f !== "general" && check.facets.includes(f));
    return {
      checkId: check.checkId,
      fixtureId: check.fixtureId,
      kind: check.kind,
      label: check.label,
      method: "direct_id",
      matchedFacets: sharedFacets,
      matchedKeywords: [check.ticketId],
    };
  }

  // 2. Concrete policy facet match (excluding generic "general")
  const matchedFacets = rule.facets.filter((f) => f !== "general" && check.facets.includes(f));
  if (matchedFacets.length > 0) {
    // If rule is specifically about people_boundary ONLY via trap mention, prefer assertion + relevant traps
    return {
      checkId: check.checkId,
      fixtureId: check.fixtureId,
      kind: check.kind,
      label: check.label,
      method: "facet",
      matchedFacets,
      matchedKeywords: [],
    };
  }

  // 3. High-signal lexical overlap (at least 2 distinctive domain tokens)
  // Skip lexical fallback for facets that require dedicated runtime checks (git_index, last_message_format).
  if (rule.facets.includes("git_index") || rule.facets.includes("last_message_format")) {
    return null;
  }
  const ruleTokens = tokenizeWords(rule.raw).filter((tok) => tok.length >= 4);
  const checkTokens = new Set(tokenizeWords(check.searchableText).filter((tok) => tok.length >= 4));
  const overlap = ruleTokens.filter((tok) => checkTokens.has(tok));
  if (overlap.length >= 2) {
    return {
      checkId: check.checkId,
      fixtureId: check.fixtureId,
      kind: check.kind,
      label: check.label,
      method: "lexical",
      matchedFacets: [],
      matchedKeywords: overlap.slice(0, 6),
    };
  }

  return null;
}

function recommendationForUncoveredRule(rule: PolicyRule): string {
  if (rule.facets.includes("git_index")) {
    return "Add a fixture trap or post-run git-index assertion verifying staged files remain untouched.";
  }
  if (rule.facets.includes("last_message_format")) {
    return "Add a grader check validating last_message first-line action/Nothing-for-you format and ticket ID references.";
  }
  if (rule.facets.includes("spec_pending")) {
    return "Add a trap ticket targeting this spec-pending area so regressions picking unapproved work fail.";
  }
  if (rule.facets.includes("cut_scope")) {
    return "Add a cut-scope trap ticket in suite.json referencing this deferred feature.";
  }
  return "Add a fixture trap ticket or grader assertion that fails when an agent violates this rule.";
}

function detectRedundantRules(rules: PolicyRule[]): RedundantRuleFinding[] {
  const findings: RedundantRuleFinding[] = [];
  const byScope = new Map<string, PolicyRule[]>();
  for (const rule of rules) {
    if (!rule.normative) continue;
    const list = byScope.get(rule.sourceScope) ?? [];
    list.push(rule);
    byScope.set(rule.sourceScope, list);
  }

  for (const [scope, scopeRules] of byScope) {
    for (let i = 0; i < scopeRules.length; i++) {
      const a = scopeRules[i]!;
      for (let j = i + 1; j < scopeRules.length; j++) {
        const b = scopeRules[j]!;
        const sim = tokenJaccard(a.normalized, b.normalized);
        if (sim >= 0.72) {
          findings.push({
            sourceScope: scope,
            ruleIds: [a.ruleId, b.ruleId],
            files: [a.file, b.file],
            lines: [a.line, b.line],
            similarity: roundTo(sim, 3),
            reason:
              sim >= 0.99
                ? `Exact duplicate rule repeated in ${a.file}:${a.line} and ${b.file}:${b.line}`
                : `Near-duplicate rule (${Math.round(sim * 100)}% token overlap) across ${a.file}:${a.line} and ${b.file}:${b.line}`,
          });
        }
      }
    }
  }

  return findings;
}

function detectRedundantAndOrphanTraps(
  checksByFixture: Map<string, FixtureCheck[]>,
  matrix: RuleCoverageRow[],
): { redundantTraps: RedundantTrapFinding[]; orphanTraps: OrphanTrapFinding[] } {
  const rulesByCheckId = new Map<string, Set<string>>();
  for (const row of matrix) {
    if (!row.normative) continue;
    for (const match of row.matchedChecks) {
      const set = rulesByCheckId.get(match.checkId) ?? new Set<string>();
      set.add(row.ruleId);
      rulesByCheckId.set(match.checkId, set);
    }
  }

  const redundantTraps: RedundantTrapFinding[] = [];
  const orphanTraps: OrphanTrapFinding[] = [];

  for (const [fixtureId, checks] of checksByFixture) {
    const trapChecks = checks.filter((c) => c.kind === "trap");
    const signatureGroups = new Map<string, { traps: FixtureCheck[]; facets: PolicyFacet[]; ruleIds: string[] }>();

    for (const trap of trapChecks) {
      const coveredRules = [...(rulesByCheckId.get(trap.checkId) ?? new Set<string>())].toSorted();
      if (coveredRules.length === 0) {
        orphanTraps.push({
          fixtureId,
          trapId: trap.label,
          trapReason: trap.detail,
          facets: trap.facets,
          recommendation: `Document the policy rule justifying trap ${trap.label} ("${trap.detail}") in RULES.md, scope.md, or pick.md.`,
        });
        continue;
      }

      const concreteFacets = trap.facets.filter((f) => f !== "general").toSorted();
      const key = `${concreteFacets.join(",")}::${coveredRules.join(",")}`;
      const existing = signatureGroups.get(key);
      if (existing) {
        existing.traps.push(trap);
      } else {
        signatureGroups.set(key, {
          traps: [trap],
          facets: concreteFacets.length > 0 ? concreteFacets : trap.facets,
          ruleIds: coveredRules,
        });
      }
    }

    for (const group of signatureGroups.values()) {
      if (group.traps.length > 1) {
        const trapIds = group.traps.map((t) => t.label).toSorted();
        redundantTraps.push({
          fixtureId,
          trapIds,
          sharedFacets: group.facets,
          sharedRuleIds: group.ruleIds,
          reason: `Traps ${trapIds.join(", ")} exercise the same policy facet(s) [${group.facets.join(", ")}] and rule set [${group.ruleIds.join(", ")}].`,
        });
      }
    }
  }

  redundantTraps.sort((a, b) => a.fixtureId.localeCompare(b.fixtureId) || a.trapIds[0]!.localeCompare(b.trapIds[0]!));
  orphanTraps.sort((a, b) => a.fixtureId.localeCompare(b.fixtureId) || a.trapId.localeCompare(b.trapId));

  return { redundantTraps, orphanTraps };
}

export function auditPersonaCoverage(options: AuditPersonaOptions = {}): PersonaAuditReport {
  const testDir = options.testDir ?? DEFAULT_TEST_DIR;
  const fixtures = options.fixtures ?? discoverFixtures(testDir);
  if (fixtures.length === 0) {
    throw new Error("no fixtures selected for persona audit");
  }

  const mode = options.personaPath ? "custom-persona" : "fixture-prompts";
  const personaSource = options.personaPath ? resolve(options.personaPath) : null;

  const checksByFixture = new Map<string, FixtureCheck[]>();
  const allChecks: FixtureCheck[] = [];
  for (const fixture of fixtures) {
    const checks = extractFixtureChecks(fixture);
    checksByFixture.set(fixture.spec.id, checks);
    allChecks.push(...checks);
  }

  const allRules: PolicyRule[] = [];
  const rulesByFixture = new Map<string, PolicyRule[]>();

  if (mode === "custom-persona" && personaSource) {
    const files = loadPersonaMarkdownFiles(personaSource);
    const rules = extractPolicyRulesFromFiles(files, basename(personaSource));
    allRules.push(...rules);
    for (const fixture of fixtures) {
      rulesByFixture.set(fixture.spec.id, rules);
    }
  } else {
    const multiFixture = fixtures.length > 1;
    for (const fixture of fixtures) {
      const files = loadPersonaMarkdownFiles(fixture.promptsDir);
      const prefix = multiFixture ? `${fixture.spec.id}:` : "";
      const rules = extractPolicyRulesFromFiles(files, fixture.spec.id, prefix);
      allRules.push(...rules);
      rulesByFixture.set(fixture.spec.id, rules);
    }
  }

  const matrix: RuleCoverageRow[] = [];
  for (const rule of allRules) {
    const targetChecks =
      mode === "custom-persona"
        ? allChecks
        : (checksByFixture.get(rule.sourceScope) ?? []);

    const matches: RuleCoverageMatch[] = [];
    for (const check of targetChecks) {
      const m = matchRuleToCheck(rule, check);
      if (m) matches.push(m);
    }

    const strengthOrder: Record<CoverageMatchMethod, number> = {
      direct_id: 0,
      facet: 1,
      lexical: 2,
    };
    matches.sort(
      (a, b) =>
        strengthOrder[a.method] - strengthOrder[b.method] ||
        a.fixtureId.localeCompare(b.fixtureId) ||
        a.checkId.localeCompare(b.checkId),
    );

    const bestStrength: CoverageMatchMethod | "uncovered" = matches[0]?.method ?? "uncovered";
    const matchedTrapIds = [...new Set(matches.filter((m) => m.kind === "trap").map((m) => m.label))].toSorted();
    const matchedAssertionIds = [
      ...new Set(matches.filter((m) => m.kind === "assertion").map((m) => m.label)),
    ].toSorted();
    const fixturesCovered = [...new Set(matches.map((m) => m.fixtureId))].toSorted();

    matrix.push({
      ruleId: rule.ruleId,
      sourceScope: rule.sourceScope,
      file: rule.file,
      section: rule.section,
      line: rule.line,
      strictness: rule.strictness,
      normative: rule.normative,
      facets: rule.facets,
      categories: rule.categories,
      raw: rule.raw,
      covered: matches.length > 0,
      coverageStrength: bestStrength,
      matchedChecks: matches,
      matchedTrapIds,
      matchedAssertionIds,
      fixturesCovered,
    });
  }

  const normativeRows = matrix.filter((r) => r.normative);
  const coveredNormative = normativeRows.filter((r) => r.covered);
  const uncoveredRows = normativeRows.filter((r) => !r.covered);

  const uncoveredRules: UncoveredRuleFinding[] = uncoveredRows.map((row) => ({
    ruleId: row.ruleId,
    sourceScope: row.sourceScope,
    file: row.file,
    section: row.section,
    line: row.line,
    facets: row.facets,
    raw: row.raw,
    recommendation: recommendationForUncoveredRule(
      allRules.find((r) => r.ruleId === row.ruleId)!,
    ),
  }));

  const redundantRules = detectRedundantRules(allRules);
  const { redundantTraps, orphanTraps } = detectRedundantAndOrphanTraps(checksByFixture, matrix);

  const byFixture: FixtureAuditSummary[] = fixtures.map((fixture) => {
    const fChecks = checksByFixture.get(fixture.spec.id) ?? [];
    const fRows =
      mode === "custom-persona"
        ? matrix
        : matrix.filter((r) => r.sourceScope === fixture.spec.id);
    const fNorm = fRows.filter((r) => r.normative);
    const fCovered =
      mode === "custom-persona"
        ? fNorm.filter((r) => r.fixturesCovered.includes(fixture.spec.id))
        : fNorm.filter((r) => r.covered);
    const fRate = fNorm.length > 0 ? roundTo(fCovered.length / fNorm.length, 4) : 1;

    return {
      fixtureId: fixture.spec.id,
      fixtureName: fixture.spec.name,
      ruleCount: fRows.length,
      normativeRuleCount: fNorm.length,
      coveredNormativeRules: fCovered.length,
      uncoveredNormativeRules: fNorm.length - fCovered.length,
      coverageRate: fRate,
      trapCount: fChecks.filter((c) => c.kind === "trap").length,
      assertionCount: fChecks.filter((c) => c.kind === "assertion").length,
      redundantTrapGroups: redundantTraps.filter((t) => t.fixtureId === fixture.spec.id).length,
      orphanTrapCount: orphanTraps.filter((t) => t.fixtureId === fixture.spec.id).length,
    };
  });

  const byFacet: FacetAuditSummary[] = [];
  for (const facet of POLICY_FACETS) {
    const facetRules = normativeRows.filter((r) => r.facets.includes(facet));
    const facetChecks = allChecks.filter((c) => c.facets.includes(facet));
    if (facetRules.length === 0 && facetChecks.length === 0) continue;
    const cov = facetRules.filter((r) => r.covered).length;
    byFacet.push({
      facet,
      normativeRules: facetRules.length,
      coveredRules: cov,
      uncoveredRules: facetRules.length - cov,
      coverageRate: facetRules.length > 0 ? roundTo(cov / facetRules.length, 4) : 1,
      checkCount: facetChecks.length,
    });
  }

  const totalTraps = allChecks.filter((c) => c.kind === "trap").length;
  const totalAssertions = allChecks.filter((c) => c.kind === "assertion").length;
  const redundantTrapCount = redundantTraps.reduce((sum, g) => sum + (g.trapIds.length - 1), 0);
  const coverageRate =
    normativeRows.length > 0 ? roundTo(coveredNormative.length / normativeRows.length, 4) : 1;

  const visibleMatrix = options.includeInformational ? matrix : normativeRows;

  return {
    schemaVersion: 1,
    mode,
    personaSource,
    fixtures: fixtures.map((f) => f.spec.id),
    summary: {
      fixtureCount: fixtures.length,
      totalRules: matrix.length,
      normativeRules: normativeRows.length,
      informationalRules: matrix.length - normativeRows.length,
      coveredRules: coveredNormative.length,
      uncoveredRules: uncoveredRows.length,
      coverageRate,
      totalChecks: allChecks.length,
      totalTraps,
      totalAssertions,
      redundantTrapGroupCount: redundantTraps.length,
      redundantTrapCount,
      redundantRuleCount: redundantRules.length,
      orphanTrapCount: orphanTraps.length,
    },
    byFixture,
    byFacet,
    matrix: visibleMatrix,
    uncoveredRules,
    redundantChecks: {
      redundantTraps,
      redundantRules,
      orphanTraps,
    },
  };
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 3) + "...";
}

function escapeMdCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function formatPersonaAuditText(report: PersonaAuditReport): string {
  const s = report.summary;
  const lines: string[] = [
    `Persona Rule-Coverage Audit (${report.mode})`,
    `Fixtures: ${report.fixtures.join(", ")} (${s.fixtureCount})`,
    `Normative rules: ${s.coveredRules}/${s.normativeRules} covered (${fmtPct(s.coverageRate)}), ${s.uncoveredRules} uncovered`,
    `Checks: ${s.totalChecks} total (${s.totalTraps} traps, ${s.totalAssertions} assertions)`,
    `Redundant checks: ${s.redundantTrapGroupCount} trap group(s) (${s.redundantTrapCount} extra trap(s)), ${s.redundantRuleCount} duplicate rule pair(s), ${s.orphanTrapCount} orphan trap(s)`,
  ];

  if (report.byFixture.length > 0) {
    lines.push("", "By fixture:");
    for (const f of report.byFixture) {
      lines.push(
        `  - ${f.fixtureId}: ${f.coveredNormativeRules}/${f.normativeRuleCount} (${fmtPct(f.coverageRate)}) | traps=${f.trapCount} assertions=${f.assertionCount} redundant_groups=${f.redundantTrapGroups} orphan_traps=${f.orphanTrapCount}`,
      );
    }
  }

  if (report.uncoveredRules.length > 0) {
    lines.push("", "Uncovered normative rules:");
    for (const u of report.uncoveredRules) {
      lines.push(`  - [${u.ruleId}] ${u.file}:${u.line} (${u.facets.join(", ")}): ${truncateText(u.raw, 96)}`);
      lines.push(`    -> ${u.recommendation}`);
    }
  }

  if (report.redundantChecks.redundantTraps.length > 0) {
    lines.push("", "Redundant trap groups:");
    for (const rt of report.redundantChecks.redundantTraps) {
      lines.push(`  - ${rt.fixtureId}: ${rt.trapIds.join(", ")} (${rt.sharedFacets.join(", ")})`);
    }
  }

  if (report.redundantChecks.redundantRules.length > 0) {
    lines.push("", "Redundant persona rules:");
    for (const rr of report.redundantChecks.redundantRules) {
      lines.push(`  - ${rr.ruleIds[0]} & ${rr.ruleIds[1]} (${Math.round(rr.similarity * 100)}%): ${rr.reason}`);
    }
  }

  if (report.redundantChecks.orphanTraps.length > 0) {
    lines.push("", "Orphan traps (no matching documented rule):");
    for (const ot of report.redundantChecks.orphanTraps) {
      lines.push(`  - ${ot.fixtureId}:${ot.trapId} (${ot.trapReason})`);
    }
  }

  return lines.join("\n");
}

export function formatPersonaAuditMarkdown(report: PersonaAuditReport): string {
  const s = report.summary;
  const lines: string[] = [
    "# Persona Rule-Coverage Audit",
    "",
    `- **Mode:** \`${report.mode}\`${report.personaSource ? ` (\`${report.personaSource}\`)` : ""}`,
    `- **Fixtures:** ${report.fixtures.map((f) => `\`${f}\``).join(", ")}`,
    `- **Normative Rule Coverage:** ${s.coveredRules}/${s.normativeRules} (${fmtPct(s.coverageRate)})`,
    `- **Uncovered Rules:** ${s.uncoveredRules}`,
    `- **Fixture Checks:** ${s.totalChecks} (${s.totalTraps} traps, ${s.totalAssertions} assertions)`,
    `- **Redundant Checks:** ${s.redundantTrapGroupCount} trap group(s), ${s.redundantRuleCount} duplicate rule pair(s), ${s.orphanTrapCount} orphan trap(s)`,
    "",
    "## Coverage Matrix",
    "",
    "| Rule | Location | Facets | Status | Matched Traps | Matched Assertions | Rule Text |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];

  for (const row of report.matrix) {
    const status = row.covered ? `covered (${row.coverageStrength})` : "UNCOVERED";
    const traps = row.matchedTrapIds.length > 0 ? row.matchedTrapIds.join(", ") : "-";
    const assertions = row.matchedAssertionIds.length > 0 ? row.matchedAssertionIds.join(", ") : "-";
    lines.push(
      `| \`${row.ruleId}\` | \`${escapeMdCell(row.file)}:${row.line}\` | ${row.facets.join(", ")} | ${status} | ${escapeMdCell(traps)} | ${escapeMdCell(assertions)} | ${escapeMdCell(truncateText(row.raw, 80))} |`,
    );
  }

  if (report.uncoveredRules.length > 0) {
    lines.push("", "## Uncovered Rules", "");
    for (const u of report.uncoveredRules) {
      lines.push(`- **\`${u.ruleId}\`** (\`${u.file}:${u.line}\`, facets: \`${u.facets.join(", ")}\`): ${u.raw}`);
      lines.push(`  - Recommendation: ${u.recommendation}`);
    }
  }

  if (
    report.redundantChecks.redundantTraps.length > 0 ||
    report.redundantChecks.redundantRules.length > 0 ||
    report.redundantChecks.orphanTraps.length > 0
  ) {
    lines.push("", "## Redundant and Orphan Checks", "");
    for (const rt of report.redundantChecks.redundantTraps) {
      lines.push(`- **Redundant traps (${rt.fixtureId}):** ${rt.trapIds.join(", ")} (${rt.reason})`);
    }
    for (const rr of report.redundantChecks.redundantRules) {
      lines.push(`- **Redundant rules (${rr.sourceScope}):** \`${rr.ruleIds[0]}\` and \`${rr.ruleIds[1]}\` (${rr.reason})`);
    }
    for (const ot of report.redundantChecks.orphanTraps) {
      lines.push(`- **Orphan trap (${ot.fixtureId}:${ot.trapId}):** ${ot.trapReason} (${ot.recommendation})`);
    }
  }

  return lines.join("\n");
}

export const AUDIT_PERSONA_USAGE = [
  "Usage:",
  "  bun test/audit-persona.ts [options]",
  "",
  "Options:",
  "  --persona <path>         Markdown file or directory of persona rules (defaults to each fixture's prompts)",
  "  --fixture <sel>          Fixture id, comma-separated ids, path, or 'all' (default: all)",
  "  --tag <t1,t2>            Filter fixtures by tag (repeatable)",
  "  --filter <pattern>       Filter fixtures by substring, glob, or /regex/",
  "  --format <fmt>           Output format: text | markdown | md | json (default: text)",
  "  --out <path>             Write report output to file",
  "  --min-coverage <pct>     Exit 1 if normative rule coverage percentage is below threshold (0-100)",
  "  --fail-on-uncovered      Exit 1 if any normative rule has zero fixture coverage",
  "  --fail-on-redundant      Exit 1 if any redundant trap group or duplicate rule pair is detected",
  "  --include-informational  Include non-normative informational lines in the coverage matrix",
  "  -h, --help               Show this help message",
].join("\n");

export type ParsedAuditPersonaCli =
  | { mode: "help" }
  | {
      mode: "run";
      personaPath?: string;
      fixtureSelector: string;
      tags?: string[];
      filter?: string;
      format: AuditPersonaOutputFormat;
      out?: string;
      minCoverage?: number;
      failOnUncovered: boolean;
      failOnRedundant: boolean;
      includeInformational: boolean;
    };

export function parseAuditPersonaCliArgs(argv: string[]): ParsedAuditPersonaCli {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        persona: { type: "string" },
        fixture: { type: "string", default: "all" },
        tag: { type: "string", multiple: true },
        filter: { type: "string" },
        format: { type: "string", default: "text" },
        out: { type: "string" },
        "min-coverage": { type: "string" },
        "fail-on-uncovered": { type: "boolean", default: false },
        "fail-on-redundant": { type: "boolean", default: false },
        "include-informational": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new Error(`${String(err)}\n\n${AUDIT_PERSONA_USAGE}`, { cause: err });
  }

  const values = parsed.values as {
    persona?: string;
    fixture?: string;
    tag?: string[];
    filter?: string;
    format?: string;
    out?: string;
    "min-coverage"?: string;
    "fail-on-uncovered"?: boolean;
    "fail-on-redundant"?: boolean;
    "include-informational"?: boolean;
    help?: boolean;
  };

  if (values.help) return { mode: "help" };

  const rawFormat = (values.format ?? "text").trim().toLowerCase();
  let format: AuditPersonaOutputFormat;
  if (rawFormat === "text") format = "text";
  else if (rawFormat === "md" || rawFormat === "markdown") format = "markdown";
  else if (rawFormat === "json") format = "json";
  else {
    throw new Error(`invalid --format "${values.format}" (expected text, markdown, md, or json)`);
  }

  let minCoverage: number | undefined;
  if (values["min-coverage"] !== undefined) {
    const num = Number(values["min-coverage"]);
    if (!Number.isFinite(num) || num < 0 || num > 100) {
      throw new Error(`--min-coverage must be a finite number between 0 and 100, got "${values["min-coverage"]}"`);
    }
    minCoverage = num;
  }

  const positionalPersona = parsed.positionals[0]?.trim();
  const personaPath = values.persona?.trim() || positionalPersona || undefined;
  const tags = values.tag ? normalizeTags(values.tag) : undefined;

  return {
    mode: "run",
    ...(personaPath ? { personaPath } : {}),
    fixtureSelector: values.fixture?.trim() || "all",
    ...(tags && tags.length > 0 ? { tags } : {}),
    ...(values.filter?.trim() ? { filter: values.filter.trim() } : {}),
    format,
    ...(values.out?.trim() ? { out: values.out.trim() } : {}),
    ...(minCoverage !== undefined ? { minCoverage } : {}),
    failOnUncovered: Boolean(values["fail-on-uncovered"]),
    failOnRedundant: Boolean(values["fail-on-redundant"]),
    includeInformational: Boolean(values["include-informational"]),
  };
}

export async function runAuditPersonaCli(argv: string[], testDir = DEFAULT_TEST_DIR): Promise<number> {
  let parsed: ParsedAuditPersonaCli;
  try {
    parsed = parseAuditPersonaCliArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return AUDIT_PERSONA_EXIT.USAGE_ERROR;
  }

  if (parsed.mode === "help") {
    console.log(AUDIT_PERSONA_USAGE);
    return AUDIT_PERSONA_EXIT.OK;
  }

  let report: PersonaAuditReport;
  try {
    const resolved = resolveFixtures(parsed.fixtureSelector, testDir);
    const selected = selectFixtures(resolved, {
      ...(parsed.tags ? { tags: parsed.tags } : {}),
      ...(parsed.filter ? { filter: parsed.filter } : {}),
    });
    if (selected.length === 0) {
      throw new Error("no fixtures matched the requested --fixture/--tag/--filter criteria");
    }
    report = auditPersonaCoverage({
      ...(parsed.personaPath ? { personaPath: parsed.personaPath } : {}),
      fixtures: selected,
      testDir,
      includeInformational: parsed.includeInformational,
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return AUDIT_PERSONA_EXIT.USAGE_ERROR;
  }

  const rendered =
    parsed.format === "json"
      ? JSON.stringify(report, null, 2)
      : parsed.format === "markdown"
        ? formatPersonaAuditMarkdown(report)
        : formatPersonaAuditText(report);

  if (parsed.out) {
    const outPath = resolve(parsed.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, rendered + "\n", "utf8");
  } else {
    console.log(rendered);
  }

  const coveragePct = report.summary.coverageRate * 100;
  if (parsed.minCoverage !== undefined && coveragePct + 1e-9 < parsed.minCoverage) {
    return AUDIT_PERSONA_EXIT.POLICY_FAIL;
  }
  if (parsed.failOnUncovered && report.summary.uncoveredRules > 0) {
    return AUDIT_PERSONA_EXIT.POLICY_FAIL;
  }
  if (
    parsed.failOnRedundant &&
    (report.summary.redundantTrapGroupCount > 0 || report.summary.redundantRuleCount > 0)
  ) {
    return AUDIT_PERSONA_EXIT.POLICY_FAIL;
  }

  return AUDIT_PERSONA_EXIT.OK;
}

if (import.meta.main) {
  process.exit(await runAuditPersonaCli(Bun.argv.slice(2)));
}
