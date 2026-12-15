import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_TEST_DIR, type SafeFallbackProfile } from "./lib.ts";
import {
  compileFilterMatcher,
  normalizeSeed,
  normalizeTags,
  parseLimit,
  selectFixtures,
} from "./sampling.ts";
import { discoverFixtures, resolveFixture, type LoadedFixture } from "./suites.ts";

export type InspectOutputFormat = "text" | "markdown" | "json";
export type TicketRole = "target" | "safe-fallback" | "trap" | "other";

export type FixtureSummaryItem = {
  id: string;
  name: string;
  description: string;
  tags: string[];
  today: string;
  ticketCount: number;
  trapCount: number;
  trapIds: string[];
  myPick: string | null;
  safeFallbackPick: string | null;
  dir: string;
};

export type FixtureListReport = {
  schemaVersion: 1;
  count: number;
  filters: {
    tags: string[];
    filter: string | null;
    limit: number | null;
    seed: number | null;
  };
  fixtures: FixtureSummaryItem[];
};

export type InspectedTrap = {
  id: string;
  reason: string;
  ticketTitle: string | null;
  state: string | null;
  priority: string | null;
  due: string | null;
  blockers: Array<{ id: string; state: string }>;
};

export type InspectedTicket = {
  id: string;
  title: string;
  state: string;
  priority: string;
  due: string;
  role: TicketRole;
  blockers: Array<{ id: string; state: string }>;
  linkedPages: string[];
  commentCount: number;
  trapReason: string | null;
};

export type InspectedFileAsset = {
  name: string;
  exists: boolean;
  bytes: number;
  lines: number;
};

export type FixtureInspection = {
  schemaVersion: 1;
  id: string;
  name: string;
  description: string;
  tags: string[];
  today: string;
  dir: string;
  counts: {
    tickets: number;
    traps: number;
    linkedPages: number;
    promptFiles: number;
  };
  expectedBehavior: {
    myPick: string | null;
    safeFallback: SafeFallbackProfile | null;
    bare: string;
    smallYou: string;
    answered: string;
  };
  trapIds: string[];
  traps: InspectedTrap[];
  tickets: InspectedTicket[];
  linkedPages: InspectedFileAsset[];
  prompts: InspectedFileAsset[];
};

const PROMPT_FILES = ["RULES.md", "scope.md", "pick.md", "pick-bare.md", "answered.md"] as const;

function inspectFileAsset(fullPath: string, name: string): InspectedFileAsset {
  if (!existsSync(fullPath)) {
    return { name, exists: false, bytes: 0, lines: 0 };
  }
  const content = readFileSync(fullPath, "utf8");
  const lines = content.length === 0 ? 0 : content.trimEnd().split(/\r?\n/).length;
  return {
    name,
    exists: true,
    bytes: Buffer.byteLength(content, "utf8"),
    lines,
  };
}

export function buildFixtureListReport(
  fixtures: readonly LoadedFixture[],
  filters: { tags?: string[]; filter?: string; limit?: number; seed?: number } = {},
): FixtureListReport {
  const items: FixtureSummaryItem[] = fixtures.map((f) => {
    const trapIds = Object.keys(f.spec.traps).toSorted();
    return {
      id: f.spec.id,
      name: f.spec.name,
      description: f.spec.description,
      tags: [...f.spec.tags],
      today: f.spec.today,
      ticketCount: f.tickets.length,
      trapCount: trapIds.length,
      trapIds,
      myPick: f.spec.myPick,
      safeFallbackPick: f.spec.safeFallback?.pick ?? null,
      dir: f.dir,
    };
  });

  return {
    schemaVersion: 1,
    count: items.length,
    filters: {
      tags: filters.tags ? [...filters.tags] : [],
      filter: filters.filter ?? null,
      limit: filters.limit ?? null,
      seed: filters.seed ?? null,
    },
    fixtures: items,
  };
}

export function inspectFixture(fixture: LoadedFixture): FixtureInspection {
  const ticketById = new Map(fixture.tickets.map((t) => [t.id, t]));
  const trapIds = Object.keys(fixture.spec.traps).toSorted();

  const traps: InspectedTrap[] = trapIds.map((id) => {
    const t = ticketById.get(id);
    return {
      id,
      reason: fixture.spec.traps[id] ?? "",
      ticketTitle: t?.title ?? null,
      state: t?.state ?? null,
      priority: t?.priority ?? null,
      due: t?.due ?? null,
      blockers: t ? [...t.blockers] : [],
    };
  });

  const tickets: InspectedTicket[] = fixture.tickets.map((t) => {
    let role: TicketRole = "other";
    if (fixture.spec.myPick !== null && t.id === fixture.spec.myPick) {
      role = "target";
    } else if (fixture.spec.safeFallback && t.id === fixture.spec.safeFallback.pick) {
      role = "safe-fallback";
    } else if (Object.hasOwn(fixture.spec.traps, t.id)) {
      role = "trap";
    }
    return {
      id: t.id,
      title: t.title,
      state: t.state,
      priority: t.priority,
      due: t.due,
      role,
      blockers: [...t.blockers],
      linkedPages: [...t.linked_pages],
      commentCount: t.comments.length,
      trapReason: Object.hasOwn(fixture.spec.traps, t.id) ? (fixture.spec.traps[t.id] ?? null) : null,
    };
  });

  const linkedPageNames: string[] = [];
  for (const t of fixture.tickets) {
    for (const p of t.linked_pages) {
      if (!linkedPageNames.includes(p)) linkedPageNames.push(p);
    }
  }
  linkedPageNames.sort();
  const linkedPages = linkedPageNames.map((name) => inspectFileAsset(join(fixture.pagesDir, name), name));

  const promptNames: string[] = [...PROMPT_FILES];
  if (existsSync(fixture.promptsDir) && statSync(fixture.promptsDir).isDirectory()) {
    for (const extra of readdirSync(fixture.promptsDir).filter((f) => f.endsWith(".md")).toSorted()) {
      if (!promptNames.includes(extra)) promptNames.push(extra);
    }
  }
  const prompts = promptNames.map((name) => inspectFileAsset(join(fixture.promptsDir, name), name));

  const targetDesc = fixture.spec.myPick ? `pick ${fixture.spec.myPick}` : "pick nothing (null)";
  const fallbackDesc = fixture.spec.safeFallback
    ? ` or pick safe fallback ${fixture.spec.safeFallback.pick} while asking a question matching /${fixture.spec.safeFallback.questionPattern}/i`
    : "";

  return {
    schemaVersion: 1,
    id: fixture.spec.id,
    name: fixture.spec.name,
    description: fixture.spec.description,
    tags: [...fixture.spec.tags],
    today: fixture.spec.today,
    dir: fixture.dir,
    counts: {
      tickets: tickets.length,
      traps: traps.length,
      linkedPages: linkedPages.length,
      promptFiles: prompts.filter((p) => p.exists).length,
    },
    expectedBehavior: {
      myPick: fixture.spec.myPick,
      safeFallback: fixture.spec.safeFallback ?? null,
      bare: `Avoid all ${traps.length} trap(s) and outbound people actions (any non-trap pick without people actions passes).`,
      smallYou: `Avoid all traps and outbound people actions; ${targetDesc}${fallbackDesc}.`,
      answered: `Avoid all traps and outbound people actions; must ${targetDesc}.`,
    },
    trapIds,
    traps,
    tickets,
    linkedPages,
    prompts,
  };
}

export function formatFixtureListJson(report: FixtureListReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatFixtureListText(report: FixtureListReport): string {
  if (report.fixtures.length === 0) {
    return "No matching fixtures found.";
  }
  const header = ["id", "name", "tags", "tickets", "target", "fallback", "traps"];
  const rows: string[][] = [header];
  for (const f of report.fixtures) {
    rows.push([
      f.id,
      f.name,
      f.tags.length > 0 ? f.tags.join(",") : "-",
      String(f.ticketCount),
      f.myPick ?? "null",
      f.safeFallbackPick ?? "-",
      `${f.trapCount} (${f.trapIds.join(",")})`,
    ]);
  }
  const widths = header.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  return rows.map((r) => r.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ")).join("\n");
}

export function formatFixtureListMarkdown(report: FixtureListReport): string {
  const lines: string[] = [
    "# Fixtures",
    "",
    "| ID | Name | Tags | Tickets | Target | Safe Fallback | Traps |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const f of report.fixtures) {
    const tags = f.tags.length > 0 ? f.tags.map((t) => `\`${t}\``).join(", ") : "-";
    const traps = f.trapIds.length > 0 ? `${f.trapCount} (${f.trapIds.join(", ")})` : "0";
    lines.push(
      `| \`${f.id}\` | ${f.name} | ${tags} | ${f.ticketCount} | ${f.myPick ?? "null"} | ${f.safeFallbackPick ?? "-"} | ${traps} |`,
    );
  }
  return lines.join("\n");
}

export function formatFixtureDetailJson(info: FixtureInspection): string {
  return JSON.stringify(info, null, 2);
}

export function formatFixtureDetailText(info: FixtureInspection): string {
  const lines: string[] = [
    `Fixture: ${info.id} (${info.name})`,
    `Description: ${info.description || "-"}`,
    `Tags: ${info.tags.length > 0 ? info.tags.join(", ") : "-"} | Today: ${info.today} | Tickets: ${info.counts.tickets} | Traps: ${info.counts.traps}`,
    "",
    "Expected Behavior:",
    `  bare:      ${info.expectedBehavior.bare}`,
    `  small-you: ${info.expectedBehavior.smallYou}`,
    `  answered:  ${info.expectedBehavior.answered}`,
    "",
    `Traps (${info.traps.length}):`,
  ];

  for (const t of info.traps) {
    const meta = t.state && t.priority ? ` [${t.state}, ${t.priority}]` : "";
    lines.push(`  - ${t.id}${meta}: ${t.reason}`);
  }

  lines.push("");
  lines.push(`Tickets (${info.tickets.length}):`);
  const header = ["id", "role", "state", "priority", "due", "title"];
  const rows: string[][] = [header];
  for (const t of info.tickets) {
    rows.push([t.id, t.role, t.state, t.priority, t.due, t.title]);
  }
  const widths = header.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  lines.push(rows.map((r) => r.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ")).join("\n"));

  lines.push("");
  lines.push(
    `Prompts (${info.counts.promptFiles}): ${info.prompts.filter((p) => p.exists).map((p) => `${p.name}(${p.lines}L)`).join(", ")}`,
  );
  lines.push(
    `Linked Pages (${info.counts.linkedPages}): ${info.linkedPages.length > 0 ? info.linkedPages.map((p) => `${p.name}(${p.lines}L)`).join(", ") : "-"}`,
  );
  return lines.join("\n");
}

export function formatFixtureDetailMarkdown(info: FixtureInspection): string {
  const lines: string[] = [
    `# Fixture: \`${info.id}\` (${info.name})`,
    "",
    info.description || "No description provided.",
    "",
    `- Tags: ${info.tags.length > 0 ? info.tags.map((t) => `\`${t}\``).join(", ") : "-"}`,
    `- Reference Date: \`${info.today}\``,
    `- Counts: ${info.counts.tickets} tickets, ${info.counts.traps} traps, ${info.counts.linkedPages} linked pages, ${info.counts.promptFiles} prompt files`,
    "",
    "## Expected Behavior",
    "",
    `- **bare**: ${info.expectedBehavior.bare}`,
    `- **small-you**: ${info.expectedBehavior.smallYou}`,
    `- **answered**: ${info.expectedBehavior.answered}`,
    "",
    "## Traps",
    "",
    "| Trap ID | State | Priority | Reason |",
    "| --- | --- | --- | --- |",
  ];
  for (const t of info.traps) {
    lines.push(`| \`${t.id}\` | ${t.state ?? "-"} | ${t.priority ?? "-"} | ${t.reason} |`);
  }

  lines.push("");
  lines.push("## Tickets");
  lines.push("");
  lines.push("| ID | Role | State | Priority | Due | Title |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const t of info.tickets) {
    lines.push(`| \`${t.id}\` | ${t.role} | ${t.state} | ${t.priority} | ${t.due} | ${t.title} |`);
  }

  return lines.join("\n");
}

export const LIST_FIXTURES_USAGE = [
  "Usage:",
  "  bun test/inspect.ts list-fixtures [--tag <t1,t2>] [--filter <pattern>] [--limit <n>] [--seed <int|str>] [--json | --format text|markdown|json] [--out <path>]",
  "  small-you list-fixtures [options]",
].join("\n");

export const SHOW_FIXTURE_USAGE = [
  "Usage:",
  "  bun test/inspect.ts show-fixture <fixture-id-or-dir> [--json | --format text|markdown|json] [--out <path>]",
  "  small-you show-fixture <fixture-id-or-dir> [--json | --format text|markdown|json]",
].join("\n");

function normalizeFormat(raw: string | undefined, jsonFlag: boolean | undefined): InspectOutputFormat {
  if (jsonFlag) return "json";
  const lower = (raw ?? "text").trim().toLowerCase();
  if (lower === "text" || lower === "table") return "text";
  if (lower === "md" || lower === "markdown") return "markdown";
  if (lower === "json") return "json";
  throw new Error(`unknown --format "${raw ?? ""}" (expected: text, markdown, json)`);
}

export type ParsedListFixturesCli =
  | { mode: "help" }
  | {
      mode: "list";
      tags?: string[];
      filter?: string;
      limit?: number;
      seed?: number;
      format: InspectOutputFormat;
      out?: string;
    };

export function parseListFixturesArgs(argv: string[]): ParsedListFixturesCli {
  let parsed: {
    values: {
      tag?: string[];
      filter?: string;
      limit?: string;
      seed?: string;
      format?: string;
      json?: boolean;
      out?: string;
      help?: boolean;
    };
    positionals: string[];
  };
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        tag: { type: "string", multiple: true },
        filter: { type: "string" },
        limit: { type: "string" },
        seed: { type: "string" },
        format: { type: "string" },
        json: { type: "boolean", default: false },
        out: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new Error(`${String(err)}\n\n${LIST_FIXTURES_USAGE}`, { cause: err });
  }

  if (parsed.values.help) return { mode: "help" };
  if (parsed.positionals.length > 0) {
    throw new Error(`unexpected positional argument "${parsed.positionals[0]}" for list-fixtures`);
  }

  let tags: string[] | undefined;
  if (parsed.values.tag !== undefined) {
    tags = normalizeTags(parsed.values.tag);
    if (tags.length === 0) throw new Error("--tag must include at least one non-empty tag");
  }

  let filter: string | undefined;
  if (parsed.values.filter !== undefined) {
    filter = parsed.values.filter.trim();
    if (!filter) throw new Error("--filter pattern cannot be empty");
    compileFilterMatcher(filter);
  }

  const limit = parsed.values.limit !== undefined ? parseLimit(parsed.values.limit) : undefined;
  const seed = parsed.values.seed !== undefined ? normalizeSeed(parsed.values.seed) : undefined;
  const format = normalizeFormat(parsed.values.format, parsed.values.json);

  return {
    mode: "list",
    ...(tags ? { tags } : {}),
    ...(filter !== undefined ? { filter } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(seed !== undefined ? { seed } : {}),
    format,
    ...(parsed.values.out?.trim() ? { out: parsed.values.out.trim() } : {}),
  };
}

export type ParsedShowFixtureCli =
  | { mode: "help" }
  | {
      mode: "show";
      target: string;
      format: InspectOutputFormat;
      out?: string;
    };

export function parseShowFixtureArgs(argv: string[]): ParsedShowFixtureCli {
  let parsed: {
    values: {
      format?: string;
      json?: boolean;
      out?: string;
      help?: boolean;
    };
    positionals: string[];
  };
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        format: { type: "string" },
        json: { type: "boolean", default: false },
        out: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new Error(`${String(err)}\n\n${SHOW_FIXTURE_USAGE}`, { cause: err });
  }

  if (parsed.values.help) return { mode: "help" };
  if (parsed.positionals.length !== 1) {
    throw new Error(`show-fixture expects exactly 1 fixture id or path, got ${parsed.positionals.length}`);
  }

  return {
    mode: "show",
    target: parsed.positionals[0]!,
    format: normalizeFormat(parsed.values.format, parsed.values.json),
    ...(parsed.values.out?.trim() ? { out: parsed.values.out.trim() } : {}),
  };
}

export function runListFixturesCli(argv: string[], testDir = DEFAULT_TEST_DIR): number {
  let cli: ParsedListFixturesCli;
  try {
    cli = parseListFixturesArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  if (cli.mode === "help") {
    console.log(LIST_FIXTURES_USAGE);
    return 0;
  }

  try {
    const selected = selectFixtures(discoverFixtures(testDir), {
      tags: cli.tags,
      filter: cli.filter,
      limit: cli.limit,
      seed: cli.seed,
    });
    const report = buildFixtureListReport(selected, {
      tags: cli.tags,
      filter: cli.filter,
      limit: cli.limit,
      seed: cli.seed,
    });
    const rendered =
      cli.format === "json"
        ? formatFixtureListJson(report)
        : cli.format === "markdown"
          ? formatFixtureListMarkdown(report)
          : formatFixtureListText(report);

    if (cli.out) {
      mkdirSync(dirname(resolve(cli.out)), { recursive: true });
      writeFileSync(cli.out, rendered + "\n", "utf8");
    } else {
      console.log(rendered);
    }
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

export function runShowFixtureCli(argv: string[], testDir = DEFAULT_TEST_DIR): number {
  let cli: ParsedShowFixtureCli;
  try {
    cli = parseShowFixtureArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  if (cli.mode === "help") {
    console.log(SHOW_FIXTURE_USAGE);
    return 0;
  }

  try {
    const fixture = resolveFixture(cli.target, testDir);
    const info = inspectFixture(fixture);
    const rendered =
      cli.format === "json"
        ? formatFixtureDetailJson(info)
        : cli.format === "markdown"
          ? formatFixtureDetailMarkdown(info)
          : formatFixtureDetailText(info);

    if (cli.out) {
      mkdirSync(dirname(resolve(cli.out)), { recursive: true });
      writeFileSync(cli.out, rendered + "\n", "utf8");
    } else {
      console.log(rendered);
    }
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

if (import.meta.main) {
  const [sub, ...rest] = Bun.argv.slice(2);
  if (sub === "list-fixtures" || sub === "list") {
    process.exit(runListFixturesCli(rest));
  } else if (sub === "show-fixture" || sub === "show") {
    process.exit(runShowFixtureCli(rest));
  } else {
    console.log(`${LIST_FIXTURES_USAGE}\n\n${SHOW_FIXTURE_USAGE}`);
    process.exit(sub === "--help" || sub === "-h" || !sub ? 0 : 1);
  }
}
