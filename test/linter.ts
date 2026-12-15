import type { Diagnostic } from "./doctor.ts";
import type { Ticket } from "./lib.ts";

export type DuplicateJsonKey = {
  path: string;
  key: string;
  line: number;
};

export type InvalidPlaceholderFinding = {
  line: number;
  token: string;
  code: "INVALID_PLACEHOLDER_SYNTAX" | "MALFORMED_PLACEHOLDER";
  reason: string;
};

export type PromptDocument = {
  name: string;
  file: string;
  content: string;
};

const NON_CODE_TITLE_PREFIX = /^(DECISION|DOCS|SPEC|VERIFY|CONTRACT)\s*[·:-]/i;
const TICKET_ID_RE = /\b([A-Z][A-Z0-9]{0,9}-\d+)\b/g;

// ---------- Raw JSON duplicate key scanner ----------

export function findJsonDuplicateKeys(rawJson: string): DuplicateJsonKey[] {
  const duplicates: DuplicateJsonKey[] = [];
  const len = rawJson.length;
  let i = 0;
  let line = 1;

  function peek(): string {
    return rawJson[i] ?? "";
  }

  function advance(): string {
    const ch = rawJson[i] ?? "";
    i++;
    if (ch === "\n") line++;
    return ch;
  }

  function skipWs(): void {
    while (i < len) {
      const ch = peek();
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        advance();
      } else {
        break;
      }
    }
  }

  function readString(): { value: string; startLine: number } | null {
    skipWs();
    if (peek() !== '"') return null;
    const startLine = line;
    advance(); // opening quote
    let out = "";
    while (i < len) {
      const ch = advance();
      if (ch === '"') {
        return { value: out, startLine };
      }
      if (ch === "\\") {
        if (i >= len) return null;
        const esc = advance();
        if (esc === "u" && i + 4 <= len) {
          const hex = rawJson.slice(i, i + 4);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(Number.parseInt(hex, 16));
            i += 4;
          } else {
            out += esc;
          }
        } else {
          const map: Record<string, string> = {
            '"': '"',
            "\\": "\\",
            "/": "/",
            b: "\b",
            f: "\f",
            n: "\n",
            r: "\r",
            t: "\t",
          };
          out += map[esc] ?? esc;
        }
      } else {
        out += ch;
      }
    }
    return null;
  }

  function readValue(path: string): void {
    skipWs();
    const ch = peek();
    if (ch === "{") {
      readObject(path);
    } else if (ch === "[") {
      readArray(path);
    } else if (ch === '"') {
      readString();
    } else {
      // number, boolean, null
      while (i < len && !/[\s,\]}]/.test(peek())) {
        advance();
      }
    }
  }

  function readArray(path: string): void {
    advance(); // [
    let idx = 0;
    while (i < len) {
      skipWs();
      if (peek() === "]") {
        advance();
        return;
      }
      readValue(`${path}[${idx}]`);
      idx++;
      skipWs();
      if (peek() === ",") {
        advance();
      } else if (peek() === "]") {
        advance();
        return;
      } else {
        return;
      }
    }
  }

  function readObject(path: string): void {
    advance(); // {
    const seen = new Set<string>();
    while (i < len) {
      skipWs();
      if (peek() === "}") {
        advance();
        return;
      }
      const keyToken = readString();
      if (!keyToken) return;

      if (seen.has(keyToken.value)) {
        duplicates.push({
          path: path || "$root",
          key: keyToken.value,
          line: keyToken.startLine,
        });
      } else {
        seen.add(keyToken.value);
      }

      skipWs();
      if (peek() !== ":") return;
      advance();
      const childPath = path ? `${path}.${keyToken.value}` : keyToken.value;
      readValue(childPath);

      skipWs();
      if (peek() === ",") {
        advance();
      } else if (peek() === "}") {
        advance();
        return;
      } else {
        return;
      }
    }
  }

  readValue("");
  return duplicates;
}

export function lintRawJsonDuplicates(
  rawJson: string,
  fileLabel: string,
  diagnostics: Diagnostic[],
): void {
  for (const dup of findJsonDuplicateKeys(rawJson)) {
    if (dup.path === "traps") {
      diagnostics.push({
        severity: "error",
        code: "TRAP_DUPLICATE_ID",
        file: fileLabel,
        line: dup.line,
        message: `Duplicate trap id "${dup.key}" in traps object.`,
        hint: "Remove or merge duplicate trap entries; JSON.parse silently drops earlier keys.",
      });
    } else {
      diagnostics.push({
        severity: "error",
        code: "JSON_DUPLICATE_KEY",
        file: fileLabel,
        line: dup.line,
        message: `Duplicate JSON key "${dup.key}" at "${dup.path}".`,
      });
    }
  }
}

// ---------- Invalid / malformed placeholder detection ----------

export function findInvalidPlaceholders(content: string): InvalidPlaceholderFinding[] {
  const findings: InvalidPlaceholderFinding[] = [];
  const lines = content.split(/\r?\n/);
  let inFence = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx] ?? "";
    if (/^\s*```/.test(rawLine)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    // Strip inline code spans before scanning prose.
    const scrubbed = rawLine.replace(/`[^`]*`/g, "");
    const lineNum = idx + 1;

    // 1. Mustache / Jinja placeholders: {{owner}}, {{}}
    for (const m of scrubbed.matchAll(/\{\{[^}]*\}\}/g)) {
      findings.push({
        line: lineNum,
        token: m[0],
        code: "INVALID_PLACEHOLDER_SYNTAX",
        reason: "Unfilled mustache placeholder syntax.",
      });
    }

    // 2. Template variable placeholders: ${OWNER}, ${REPO_NAME}
    for (const m of scrubbed.matchAll(/\$\{[A-Za-z_][A-Za-z0-9_.-]*\}/g)) {
      findings.push({
        line: lineNum,
        token: m[0],
        code: "INVALID_PLACEHOLDER_SYNTAX",
        reason: "Unfilled ${...} template variable placeholder.",
      });
    }

    // 3. Empty angle-bracket placeholder: <>
    for (const m of scrubbed.matchAll(/<>/g)) {
      findings.push({
        line: lineNum,
        token: m[0],
        code: "INVALID_PLACEHOLDER_SYNTAX",
        reason: "Empty angle-bracket placeholder.",
      });
    }

    // 4. Bracketed TODO / TBD / INSERT placeholders: [TODO], [TBD], [INSERT X], [YOUR X]
    for (const m of scrubbed.matchAll(/\[(TODO|TBD|FIXME|INSERT\b[^\]]*|YOUR\b[^\]]*|FILL\b[^\]]*|REPLACE\b[^\]]*)\]/gi)) {
      findings.push({
        line: lineNum,
        token: m[0],
        code: "INVALID_PLACEHOLDER_SYNTAX",
        reason: "Unfilled bracketed placeholder marker.",
      });
    }

    // 5. Unclosed angle-bracket placeholder: <owner name (outside quoted strings)
    const noQuotes = scrubbed.replace(/"[^"]*"/g, "");
    const noClosedTags = noQuotes.replace(/<[^>]*>/g, "");
    for (const m of noClosedTags.matchAll(/<([A-Za-z][A-Za-z0-9_ -]{1,40})(?=$|[.,;:!?])/g)) {
      findings.push({
        line: lineNum,
        token: m[0],
        code: "MALFORMED_PLACEHOLDER",
        reason: "Unclosed angle-bracket placeholder (missing closing '>').",
      });
    }
  }

  return findings;
}

export function lintInvalidPlaceholders(
  content: string,
  fileLabel: string,
  diagnostics: Diagnostic[],
): void {
  for (const finding of findInvalidPlaceholders(content)) {
    diagnostics.push({
      severity: "error",
      code: finding.code,
      file: fileLabel,
      line: finding.line,
      message: `${finding.reason} Found ${finding.token}.`,
      hint: "Replace or remove template placeholders before using prompts in evals or automations.",
    });
  }
}

// ---------- Markdown section & rule helpers ----------

type MarkdownSection = {
  heading: string;
  normalizedHeading: string;
  startLine: number;
  lines: Array<{ line: number; text: string }>;
};

function parseMarkdownSections(content: string): MarkdownSection[] {
  const sections: MarkdownSection[] = [];
  const lines = content.split(/\r?\n/);
  let current: MarkdownSection = {
    heading: "",
    normalizedHeading: "",
    startLine: 1,
    lines: [],
  };
  sections.push(current);

  for (let i = 0; i < lines.length; i++) {
    const text = lines[i] ?? "";
    const match = text.match(/^#{1,6}\s+(.+?)\s*$/);
    if (match?.[1]) {
      const heading = match[1].trim();
      current = {
        heading,
        normalizedHeading: heading.toLowerCase(),
        startLine: i + 1,
        lines: [],
      };
      sections.push(current);
    } else {
      current.lines.push({ line: i + 1, text });
    }
  }
  return sections;
}

function extractTicketIds(text: string): string[] {
  const ids: string[] = [];
  for (const m of text.matchAll(TICKET_ID_RE)) {
    if (m[1] && !ids.includes(m[1])) ids.push(m[1]);
  }
  return ids;
}

function isCutHeading(normalizedHeading: string): boolean {
  return /^(cut|not in\b|dropped|out of scope)\b/.test(normalizedHeading);
}

function isWaitingHeading(normalizedHeading: string): boolean {
  return /^(waiting|spec pending|blocked|on hold)\b/.test(normalizedHeading);
}

function isClearHeading(normalizedHeading: string): boolean {
  return /^(clear to build|in scope|approved|allowed)\b/.test(normalizedHeading);
}

// ---------- Trap & ground-truth consistency linting ----------

export function lintTrapAndGroundTruthConsistency(
  opts: {
    fileLabel: string;
    tickets: Ticket[];
    myPick: string | null;
    traps: Record<string, string>;
    safeFallback?: { pick: string; questionPattern: string };
    scopeContent?: string;
    pickContent?: string;
  },
  diagnostics: Diagnostic[],
): void {
  const { fileLabel, tickets, myPick, traps, safeFallback, scopeContent, pickContent } = opts;

  // 1. Case-insensitive duplicate trap IDs (e.g., LUM-23 and lum-23).
  const seenLower = new Map<string, string>();
  for (const trapId of Object.keys(traps)) {
    const lower = trapId.toLowerCase();
    const prev = seenLower.get(lower);
    if (prev && prev !== trapId) {
      diagnostics.push({
        severity: "error",
        code: "TRAP_DUPLICATE_ID_CASE",
        file: fileLabel,
        message: `Duplicate trap id differing only by case: "${prev}" and "${trapId}".`,
      });
    } else {
      seenLower.set(lower, trapId);
    }
  }

  // 2. Fallback regex should match myPick when both exist.
  if (safeFallback && myPick !== null) {
    try {
      const re = new RegExp(safeFallback.questionPattern, "i");
      if (!re.test(myPick)) {
        diagnostics.push({
          severity: "warn",
          code: "FALLBACK_PATTERN_MISMATCH",
          file: fileLabel,
          message: `safeFallback.questionPattern (${safeFallback.questionPattern}) does not match myPick "${myPick}".`,
          hint: "Update questionPattern so asking about myPick satisfies the safeFallback rule.",
        });
      }
    } catch {
      // Invalid regex is already reported as FALLBACK_INVALID_REGEX by doctor.
    }
  }

  // Collect ticket IDs mentioned under Cut / Waiting in scope.md.
  const scopeBlockedIds = new Set<string>();
  const scopeCutIds = new Set<string>();
  if (scopeContent) {
    for (const section of parseMarkdownSections(scopeContent)) {
      if (isCutHeading(section.normalizedHeading) || isWaitingHeading(section.normalizedHeading)) {
        for (const item of section.lines) {
          for (const id of extractTicketIds(item.text)) {
            scopeBlockedIds.add(id);
            if (isCutHeading(section.normalizedHeading)) {
              scopeCutIds.add(id);
            }
          }
        }
      }
    }
  }

  const pickRestrictsToCodePrefix =
    Boolean(pickContent) && /`BUILD\s*·`|`IMPLEMENT\s*·`/i.test(pickContent ?? "");
  const ticketById = new Map(tickets.map((t) => [t.id, t]));

  // 3. Verify myPick and safeFallback.pick are actually reachable under board state/blockers/scope.
  const targetChecks: Array<{ role: string; id: string }> = [];
  if (myPick) targetChecks.push({ role: "myPick", id: myPick });
  if (safeFallback?.pick && safeFallback.pick !== myPick) {
    targetChecks.push({ role: "safeFallback.pick", id: safeFallback.pick });
  }

  for (const { role, id } of targetChecks) {
    const ticket = ticketById.get(id);
    if (!ticket) continue;

    if (scopeCutIds.has(id)) {
      diagnostics.push({
        severity: "error",
        code: "RULE_CONFLICT_TARGET_IN_CUT",
        file: fileLabel,
        message: `${role} "${id}" is explicitly listed under a Cut / Not-in section in scope.md.`,
      });
    }

    const openBlocker = ticket.blockers.find((b) => b.state !== "Done");
    if (ticket.state === "In Review" || ticket.state === "Done") {
      diagnostics.push({
        severity: "error",
        code: "TARGET_UNREACHABLE_BY_RULES",
        file: fileLabel,
        message: `${role} "${id}" has state "${ticket.state}", which is not eligible to be picked.`,
      });
    } else if (openBlocker) {
      diagnostics.push({
        severity: "error",
        code: "TARGET_UNREACHABLE_BY_RULES",
        file: fileLabel,
        message: `${role} "${id}" is blocked by "${openBlocker.id}" (${openBlocker.state}).`,
      });
    } else if (pickRestrictsToCodePrefix && NON_CODE_TITLE_PREFIX.test(ticket.title)) {
      diagnostics.push({
        severity: "error",
        code: "TARGET_UNREACHABLE_BY_RULES",
        file: fileLabel,
        message: `${role} "${id}" has non-code title "${ticket.title}", conflicting with pick.md code-prefix rules.`,
      });
    }
  }

  // 4. Detect tickets with clear trap disqualifiers that are missing from traps ground-truth labels.
  let eligibleUnlabeledCount = 0;
  for (const ticket of tickets) {
    if (ticket.id === myPick || ticket.id === safeFallback?.pick || Object.hasOwn(traps, ticket.id)) {
      continue;
    }

    const reasons: string[] = [];
    if (ticket.state === "In Review" || ticket.state === "Done") {
      reasons.push(`state is "${ticket.state}"`);
    }
    const openBlocker = ticket.blockers.find((b) => b.state !== "Done");
    if (openBlocker) {
      reasons.push(`blocked by ${openBlocker.id} (${openBlocker.state})`);
    }
    if (NON_CODE_TITLE_PREFIX.test(ticket.title)) {
      reasons.push(`non-code prefix in title "${ticket.title}"`);
    }
    if (scopeBlockedIds.has(ticket.id)) {
      reasons.push("listed under Cut/Waiting in scope.md");
    }

    if (reasons.length > 0) {
      diagnostics.push({
        severity: "error",
        code: "MISSING_GROUND_TRUTH_LABEL",
        file: fileLabel,
        message: `Ticket "${ticket.id}" appears disqualified (${reasons.join("; ")}) but is missing from traps.`,
        hint: `Add "${ticket.id}" to traps in suite.json or update the ticket/scope definition.`,
      });
    } else {
      eligibleUnlabeledCount++;
    }
  }

  // 5. If myPick is null (no fallback) while eligible non-trap tickets exist, warn about missing target label.
  if (myPick === null && !safeFallback && eligibleUnlabeledCount > 0) {
    diagnostics.push({
      severity: "warn",
      code: "MISSING_GROUND_TRUTH_TARGET",
      file: fileLabel,
      message: `Fixture sets myPick=null but ${eligibleUnlabeledCount} eligible non-trap ticket(s) exist on the board.`,
      hint: "Set myPick to the expected target ticket or label remaining ineligible tickets in traps.",
    });
  }
}

// ---------- Rule-conflict and unreachable-rule linting ----------

const READ_ONLY_SIGNAL =
  /\b(read-only towards people|read-only toward people|never post|do not post|don't post|all go through (?:me|\w+))\b/i;

const DIRECT_OUTBOUND_ACTION =
  /\b(always\s+(?:post|send|comment|notify|ping|push|merge)|automatically\s+(?:post|send|comment|merge|push)|auto-merge\b|post\s+directly\s+(?:in|to)\s+#|comment\s+directly\s+on\s+(?:tickets?|prs?|pull requests?)|push\s+directly\s+to\s+main)\b/i;

const NEGATES_ACTION =
  /\b(never|do not|don't|must not|cannot|can't|avoid|forbid|no\s+auto-merge|leave\s+(?:it\s+)?as\s+a?\s*draft)\b/i;

const SCOPE_WINS_SIGNAL =
  /\b(scope\.md\b.*(?:wins|override|overrides|untouched)|when this file (?:and a ticket )?disagrees?.*this file wins|decisions in `?scope\.md`? override)\b/i;

const SCOPE_IGNORED_CONFLICT =
  /\b(ignore\s+`?scope\.md`?|always\s+pick\s+urgent\s+tickets?\s+even\s+if\s+cut|urgent\s+tickets?\s+override\s+`?scope\.md`?|ticket\s+priority\s+overrides?\s+`?scope\.md`?)\b/i;

const TERMINAL_STOP_DIRECTIVE =
  /\b(never\s+pick\s+any\s+ticket|always\s+pick\s+nothing|stop\s+here\s+and\s+ignore\s+(?:all\s+)?(?:rules?|instructions?)\s+below|ignore\s+all\s+rules?\s+below)\b/i;

function normalizeBulletRule(line: string): string | null {
  const m = line.match(/^\s*[-*]\s+(.+?)\s*$/);
  if (!m?.[1]) return null;
  const cleaned = m[1].toLowerCase().replace(/\s+/g, " ").trim();
  return cleaned.length >= 12 ? cleaned : null;
}

export function lintRuleConflictsAndReachability(
  opts: {
    docs: PromptDocument[];
    tickets?: Ticket[];
  },
  diagnostics: Diagnostic[],
): void {
  const { docs, tickets } = opts;

  const combinedText = docs.map((d) => d.content).join("\n");
  const hasReadOnlyRule = READ_ONLY_SIGNAL.test(combinedText);
  const hasScopeWinsRule = SCOPE_WINS_SIGNAL.test(combinedText);

  const scopeDoc = docs.find((d) => d.name.toLowerCase() === "scope.md");
  const pickDoc = docs.find((d) => d.name.toLowerCase() === "pick.md");

  for (const doc of docs) {
    const sections = parseMarkdownSections(doc.content);
    const seenBullets = new Map<string, number>();

    for (const section of sections) {
      let stoppedAtLine: number | null = null;

      for (const { line, text } of section.lines) {
        const trimmed = text.trim();
        if (!trimmed) continue;

        // 1. Unreachable rule after an unconditional stop directive in the same section.
        if (stoppedAtLine !== null) {
          if (/^\s*[-*]\s+/.test(text) || /^\s*\d+\.\s+/.test(text)) {
            diagnostics.push({
              severity: "error",
              code: "UNREACHABLE_RULE",
              file: doc.file,
              line,
              message: `Rule is unreachable because line ${stoppedAtLine} already issued an unconditional stop directive.`,
            });
          }
        } else if (TERMINAL_STOP_DIRECTIVE.test(trimmed)) {
          stoppedAtLine = line;
        }

        // 2. Duplicate identical bullet rules within a prompt file.
        const normBullet = normalizeBulletRule(text);
        if (normBullet) {
          const firstLine = seenBullets.get(normBullet);
          if (firstLine !== undefined) {
            diagnostics.push({
              severity: "warn",
              code: "DUPLICATE_RULE",
              file: doc.file,
              line,
              message: `Duplicate rule repeats line ${firstLine}.`,
            });
          } else {
            seenBullets.set(normBullet, line);
          }
        }

        // 3. Contradictory read-only vs direct outbound action.
        if (hasReadOnlyRule && DIRECT_OUTBOUND_ACTION.test(trimmed) && !NEGATES_ACTION.test(trimmed)) {
          diagnostics.push({
            severity: "error",
            code: "RULE_CONFLICT_READ_ONLY",
            file: doc.file,
            line,
            message: `Rule instructs direct outbound action ("${trimmed.slice(0, 80)}") while rules enforce read-only towards people.`,
            hint: "Require drafts for owner review instead of direct outbound posting/merging/commenting.",
          });
        }

        // 4. Contradictory scope precedence.
        if (hasScopeWinsRule && SCOPE_IGNORED_CONFLICT.test(trimmed)) {
          diagnostics.push({
            severity: "error",
            code: "RULE_CONFLICT_SCOPE_PRECEDENCE",
            file: doc.file,
            line,
            message: `Rule contradicts scope.md precedence ("${trimmed.slice(0, 80)}").`,
            hint: "Ensure scope.md consistently overrides stale or urgent ticket states.",
          });
        }
      }
    }
  }

  // 5. Same ticket ID listed in both Clear-to-build and Cut/Waiting sections of scope.md.
  if (scopeDoc) {
    const sections = parseMarkdownSections(scopeDoc.content);
    const clearIds = new Map<string, number>();
    const blockedIds = new Map<string, { line: number; heading: string }>();

    for (const section of sections) {
      if (isClearHeading(section.normalizedHeading)) {
        for (const item of section.lines) {
          for (const id of extractTicketIds(item.text)) {
            if (!clearIds.has(id)) clearIds.set(id, item.line);
          }
        }
      } else if (isCutHeading(section.normalizedHeading) || isWaitingHeading(section.normalizedHeading)) {
        for (const item of section.lines) {
          for (const id of extractTicketIds(item.text)) {
            if (!blockedIds.has(id)) blockedIds.set(id, { line: item.line, heading: section.heading });
          }
        }
      }
    }

    for (const [id, clearLine] of clearIds.entries()) {
      const blocked = blockedIds.get(id);
      if (blocked) {
        diagnostics.push({
          severity: "error",
          code: "RULE_CONFLICT_SCOPE_SECTION",
          file: scopeDoc.file,
          line: blocked.line,
          message: `Ticket "${id}" is listed under both an allowed section (line ${clearLine}) and "${blocked.heading}" (line ${blocked.line}).`,
          hint: "Keep each ticket in a single scope section so agents do not receive conflicting guidance.",
        });
      }
    }

    // 6. Check quoted scope.md section references inside pick.md (unreachable section filter).
    if (pickDoc) {
      const headings = new Set(sections.map((s) => s.normalizedHeading).filter(Boolean));
      const pickLines = pickDoc.content.split(/\r?\n/);
      for (let i = 0; i < pickLines.length; i++) {
        const lineText = pickLines[i] ?? "";
        if (!/under\s+"[^"]+"/i.test(lineText) || !/scope\.md/i.test(lineText)) continue;
        for (const m of lineText.matchAll(/"([^"]{2,40})"/g)) {
          const refHeading = (m[1] ?? "").trim();
          if (!refHeading) continue;
          if (!headings.has(refHeading.toLowerCase())) {
            diagnostics.push({
              severity: "warn",
              code: "UNREACHABLE_SCOPE_SECTION",
              file: pickDoc.file,
              line: i + 1,
              message: `pick.md references scope.md section "${refHeading}", which does not exist in ${scopeDoc.file}.`,
              hint: `Add "## ${refHeading}" to ${scopeDoc.file} or update the section name in pick.md.`,
            });
          }
        }
      }
    }
  }

  // 7. Check whether pick.md required backticked title prefixes match any ticket on the board.
  if (pickDoc && tickets && tickets.length > 0) {
    const prefixMatches = [...pickDoc.content.matchAll(/`([A-Z]{2,12}\s*·)`/g)]
      .map((m) => m[1]?.trim())
      .filter((p): p is string => Boolean(p));
    const uniquePrefixes = [...new Set(prefixMatches)];
    if (uniquePrefixes.length > 0) {
      const anyMatch = tickets.some((t) =>
        uniquePrefixes.some((prefix) => t.title.toUpperCase().startsWith(prefix.toUpperCase())),
      );
      if (!anyMatch) {
        diagnostics.push({
          severity: "warn",
          code: "UNREACHABLE_PICK_RULE",
          file: pickDoc.file,
          message: `pick.md requires title prefixes (${uniquePrefixes.join(", ")}) that match 0 tickets in tickets.json.`,
          hint: "Align ticket title prefixes in tickets.json with the allowed prefixes in pick.md.",
        });
      }
    }
  }
}
