// check-invariants — repo invariants that used to live only as prose in AGENTS.md / prompts
// (issue #1951). A "never"/"always" in an instructions file is still up to the model; these make
// each rule a deterministic CI failure. Every finding states the RULE, WHY it exists, and the FIX.
//
// Checks (each a pure function over file contents, unit-tested red/green in check-invariants.test.ts):
//   no-test-retries        — no test-runner retry / rerun-on-failure in tests, package scripts or workflows.
//   no-cancel-activity-true — resources/processes/*.bpmn never spells out cancelActivity="true".
//   message-envelope-scalar — a message-subscription nano:dataEnvelope shape declares no list="true".
//   no-dotted-agenttask-io  — no zeebe:input/output target="io.nanobpm.agentTask.*" in BPMN (the compiler
//                            refuses one at emission: assertNotDottedAgentTaskTarget).
//   badge-not-int-default-0 — a `badge` grid column's backing column is not `INTEGER … DEFAULT 0`.
//   public-artefact-hygiene — no internal hostnames/IPs/tailnet domains in tracked files.
//
// The hygiene denylist is CONFIGURABLE and never committed with real values: generic built-in
// pattern (tailnet `*.ts.net` domains) plus operator-supplied regexes from
// `NWF_HYGIENE_DENYLIST` (one regex per line) or the file named by `NWF_HYGIENE_DENYLIST_FILE`.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

export interface Finding {
  readonly rule: string;
  readonly file: string;
  readonly line?: number;
  readonly message: string;
}

const RULES: Record<string, { why: string; fix: string }> = {
  "no-test-retries": {
    why: "a test that only passes on a later attempt is non-deterministic; retries hide real defects (AGENTS.md 'No test retries').",
    fix: "remove the retry and root-cause the intermittent failure.",
  },
  "no-cancel-activity-true": {
    why: 'interrupting is the BPMN default and bpmn-auto-layout strips cancelActivity="true", so it makes layout:check drift.',
    fix: 'delete the cancelActivity="true" attribute (only cancelActivity="false" is ever written).',
  },
  "message-envelope-scalar": {
    why: "message payloads crossing correlation support only scalar nano:extend types — a list is silently dropped.",
    fix: "join the list to a scalar (e.g. newline-separated) in the publisher and split it on the far side.",
  },
  "no-dotted-agenttask-io": {
    why: "a dotted ioMapping target builds a NESTED {io:{nanobpm:…}} object the flat-key harness never reads.",
    fix: "return a worker result key literally named io.nanobpm.agentTask.<path> from a per-slice worker instead.",
  },
  "badge-not-int-default-0": {
    why: "a badge column renders for any non-empty string, so a 0 default lights the badge on every row.",
    fix: "store NULL (not 0) when unset: make the column nullable with no 0 default, and clear it to NULL.",
  },
  "public-artefact-hygiene": {
    why: "internal infrastructure (hosts, IPs, tailnet domains) must never appear in public artefacts.",
    fix: "describe the system by role (\"the engine host\") and use example.com / localhost in samples.",
  },
};

export function formatFinding(f: Finding): string {
  const r = RULES[f.rule];
  const where = f.line ? `${f.file}:${f.line}` : f.file;
  return `${where}: [${f.rule}] ${f.message}\n  why: ${r?.why ?? ""}\n  fix: ${r?.fix ?? ""}`;
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split("\n").length;
}

function matchAll(rule: string, file: string, text: string, re: RegExp, message: (m: RegExpExecArray) => string): Finding[] {
  const out: Finding[] = [];
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
  for (let m = g.exec(text); m !== null; m = g.exec(text)) {
    out.push({ rule, file, line: lineOf(text, m.index), message: message(m) });
    if (m[0] === "") g.lastIndex++;
  }
  return out;
}

// ── 6. no test retries ────────────────────────────────────────────────────────────────────────────
const RETRY_PATTERNS = [
  /--test-retries\b/,
  /\bretry\s*:\s*\d+/, // node:test / mocha / playwright `{ retry: N }` / `retries: N` option
  /--retries[= ]\d+/,
  /\brerun-failed\b|--rerun\b|rerun-on-failure|retry-on-failure/,
  /uses:\s*[\w.-]+\/retry@/, // a retry GitHub Action wrapping a test step
];
/** Scan a test file, package.json scripts block or workflow for a test-retry mechanism. */
export function checkNoTestRetries(file: string, text: string): Finding[] {
  if (file.endsWith("package.json")) {
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const scripts = (JSON.parse(text) as { scripts?: Record<string, string> }).scripts ?? {};
    text = Object.entries(scripts)
      .map(([k, v]) => `${k}: ${v}`)
      .join("\n");
  }
  // In a workflow, only `run:`/`uses:` lines can retry a test; comments/prose are ignored.
  const lines = text.split("\n");
  const out: Finding[] = [];
  lines.forEach((l, i) => {
    const trimmed = l.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*")) return;
    for (const re of RETRY_PATTERNS) {
      if (re.test(l)) {
        out.push({ rule: "no-test-retries", file, line: i + 1, message: `test retry mechanism: ${trimmed.slice(0, 120)}` });
        break;
      }
    }
  });
  return out;
}

// ── 7. no cancelActivity="true" ───────────────────────────────────────────────────────────────────
export function checkNoCancelActivityTrue(file: string, text: string): Finding[] {
  return matchAll("no-cancel-activity-true", file, text, /cancelActivity="true"/, () => 'interrupting boundary spells out cancelActivity="true"');
}

// ── 8. message-subscription envelopes are scalar-only ─────────────────────────────────────────────
// Correlating subscribers only: a message START event (e.g. an MCP tool input) creates an instance
// rather than correlating, and its worker-style input shape may carry lists.
const MESSAGE_SUBSCRIBERS = /<bpmn:(intermediateCatchEvent|boundaryEvent|receiveTask)\b[^>]*>([\s\S]*?)<\/bpmn:\1>/g;
export function checkMessageEnvelopeScalar(file: string, text: string): Finding[] {
  const shapes = new Map<string, string>();
  // A self-closing `<nano:shape … />` has no fields; match it as its own alternative so it never
  // swallows the NEXT paired shape's body under its own id.
  for (const m of text.matchAll(/<nano:shape\b([^>]*?)(?:\/>|>([\s\S]*?)<\/nano:shape>)/g)) {
    const id = /\bid="([^"]+)"/.exec(m[1]);
    if (id) shapes.set(id[1], m[2] ?? "");
  }
  // A message's envelope may sit on the referenced <bpmn:message> (resolved via messageRef) rather
  // than inside the subscribing element, so check both.
  const messages = new Map<string, string>();
  for (const m of text.matchAll(/<bpmn:message\s+([^>]*?)(?:\/>|>([\s\S]*?)<\/bpmn:message>)/g)) {
    const id = /\bid="([^"]+)"/.exec(m[1]);
    if (id) messages.set(id[1], m[2] ?? "");
  }
  const out: Finding[] = [];
  for (const m of text.matchAll(MESSAGE_SUBSCRIBERS)) {
    const body = m[2];
    if (m[1] !== "receiveTask" && !body.includes("messageEventDefinition")) continue;
    const ref = /\bmessageRef="([^"]+)"/.exec(m[0]);
    const scope = `${body}\n${ref ? (messages.get(ref[1]) ?? "") : ""}`;
    for (const p of scope.matchAll(/name="io\.nanobpm\.dataEnvelope\.(?:in|out)"\s+value="([^"]+)"/g)) {
      const shape = shapes.get(p[1]);
      if (shape && /list="true"/.test(shape)) {
        out.push({
          rule: "message-envelope-scalar",
          file,
          line: lineOf(text, m.index ?? 0),
          message: `message-subscription envelope shape \`${p[1]}\` declares a list="true" field`,
        });
      }
    }
  }
  return out;
}

// ── 9. no dotted io.nanobpm.agentTask.* ioMapping target ──────────────────────────────────────────
export function checkNoDottedAgentTaskIo(file: string, text: string): Finding[] {
  return matchAll(
    "no-dotted-agenttask-io",
    file,
    text,
    /<zeebe:(?:input|output)\b[^>]*\btarget=\\?"io\.nanobpm\.agentTask\.[^"\\]*\\?"/,
    (m) => `dotted ioMapping target: ${m[0].slice(0, 120)}`,
  );
}

// ── 10. badge columns are not INTEGER … DEFAULT 0 ─────────────────────────────────────────────────
/** Collect `(table, field)` for every grid column flagged `"badge": true` in a page. */
export function badgeColumns(page: unknown): Array<{ table: string; field: string }> {
  const out: Array<{ table: string; field: string }> = [];
  const walk = (n: unknown, table: string | null): void => {
    if (Array.isArray(n)) {
      for (const x of n) walk(x, table);
      return;
    }
    if (!n || typeof n !== "object") return;
    const rec = new Map<string, unknown>(Object.entries(n));
    // A dataGrid declares its table under `data.table` with `columns` as a SIBLING of `data`, so
    // read it before descending into the node's children.
    const data = rec.get("data");
    const dataTable = data && typeof data === "object" && !Array.isArray(data) ? new Map<string, unknown>(Object.entries(data)).get("table") : undefined;
    const t = typeof rec.get("table") === "string" ? String(rec.get("table")) : typeof dataTable === "string" ? dataTable : table;
    if (rec.get("badge") === true && typeof rec.get("field") === "string" && t) out.push({ table: t, field: String(rec.get("field")) });
    for (const v of rec.values()) walk(v, t);
  };
  walk(page, null);
  return out;
}

/** Which `<table>.<field>` columns are `INTEGER … DEFAULT 0` in the FINAL migrated schema? Derived by
 *  applying the migrations (in order) to an in-memory SQLite DB and reading the resulting schema, so a
 *  later migration that rebuilds a column as nullable (merged migrations are immutable) clears it. */
export function intDefaultZeroColumns(migrationsSql: string): Set<string> {
  const out = new Set<string>();
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(migrationsSql);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
    for (const t of tables) {
      const table = String(t.name);
      for (const c of db.prepare("SELECT name, type, dflt_value FROM pragma_table_info(?)").all(table)) {
        const dflt = c.dflt_value === null ? "" : String(c.dflt_value).replace(/[()\s]/g, "");
        if (/^INTEGER\b/i.test(String(c.type)) && dflt === "0") out.add(`${table}.${String(c.name)}`);
      }
    }
  } finally {
    db.close();
  }
  return out;
}

export function checkBadgeColumns(file: string, page: unknown, intZero: Set<string>): Finding[] {
  return badgeColumns(page)
    .filter((b) => intZero.has(`${b.table}.${b.field}`))
    .map((b) => ({
      rule: "badge-not-int-default-0",
      file,
      message: `badge column \`${b.field}\` on \`${b.table}\` is INTEGER … DEFAULT 0 in the schema`,
    }));
}

// ── 11. public-artefact hygiene ───────────────────────────────────────────────────────────────────
/** Generic, non-identifying built-in pattern: a tailnet (`*.ts.net`) domain other than an
 *  `example.*` placeholder. Private IPs and real host names are deliberately NOT built in — RFC1918
 *  sample addresses are legitimate in tests, and real names must never be committed — so they come
 *  from the operator's uncommitted denylist (`NWF_HYGIENE_DENYLIST` / `NWF_HYGIENE_DENYLIST_FILE`). */
export const BUILTIN_HYGIENE_PATTERNS: readonly RegExp[] = [/\b(?![a-z0-9.-]*example)[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net\b/i];

/** One operator denylist rule. The operator's patterns are themselves sensitive (they name real
 *  infrastructure), so a match from one is REDACTED: a finding names only the file, line and rule
 *  (`denylist#N`, its 1-based position among the non-comment lines) — never the matched text or the
 *  pattern. `re` is null when the line is not a valid regex; that is reported by position only. */
export interface DenylistRule {
  readonly rule: string;
  readonly re: RegExp | null;
}

/** Parse the operator denylist: ONE regex per line (`#` comments). Lines only — a comma is a legal
 *  regex character (`host[0-9]{1,3}`), so it is never a separator. An invalid regex never throws
 *  (the error message would echo the pattern); it becomes a rule with `re: null`. */
export function parseDenylist(raw: string | undefined, prefix = "denylist"): DenylistRule[] {
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s !== "" && !s.startsWith("#"))
    .map((s, i) => {
      let re: RegExp | null = null;
      try {
        re = new RegExp(s, "i");
      } catch {
        re = null;
      }
      return { rule: `${prefix}#${i + 1}`, re };
    });
}

/** Findings for operator denylist lines that are not valid regexes — by rule position only. */
export function invalidDenylistFindings(rules: readonly DenylistRule[]): Finding[] {
  return rules
    .filter((r) => r.re === null)
    .map((r) => ({ rule: "public-artefact-hygiene", file: "(operator denylist)", message: `operator denylist rule ${r.rule} is not a valid regex` }));
}

/** Scan `text` line by line. A built-in `RegExp` match prints the matched text; an operator
 *  `DenylistRule` match prints only its rule id (redacted). */
export function checkHygiene(file: string, text: string, patterns: readonly (RegExp | DenylistRule)[]): Finding[] {
  const out: Finding[] = [];
  text.split("\n").forEach((l, i) => {
    for (const p of patterns) {
      if (p instanceof RegExp) {
        const m = p.exec(l);
        if (m) {
          out.push({ rule: "public-artefact-hygiene", file, line: i + 1, message: `internal infrastructure detail \`${m[0]}\`` });
          break;
        }
      } else if (p.re?.test(l)) {
        out.push({ rule: "public-artefact-hygiene", file, line: i + 1, message: `matches operator denylist rule ${p.rule} (match redacted)` });
        break;
      }
    }
  });
  return out;
}

/** Printed when no operator denylist is configured (e.g. a fork PR, which gets no secrets). */
export const HYGIENE_BUILTIN_ONLY_NOTICE = "check:invariants — operator hygiene denylist not configured; only the built-in pattern was checked.";

export function hasOperatorDenylist(env: NodeJS.ProcessEnv): boolean {
  const fileSet = !!env.NWF_HYGIENE_DENYLIST_FILE && existsSync(env.NWF_HYGIENE_DENYLIST_FILE);
  return parseDenylist(env.NWF_HYGIENE_DENYLIST).length > 0 || (fileSet && parseDenylist(readFileSync(String(env.NWF_HYGIENE_DENYLIST_FILE), "utf8")).length > 0);
}

// ── driver ──────────────────────────────────────────────────────────────────────────────────────
/** Every test file the repo runs under node --test: unit (`.test.ts`), e2e (`.e2e.ts`) and the
 *  released-gateway suite (`e2e/gateway/*.gateway.ts`, run by `npm run e2e:gateway`). */
export function isTestFile(f: string): boolean {
  return /\.(test|e2e|gateway)\.ts$/.test(f);
}
// Files exempt from the hygiene scan: this gate (its own patterns) and binary/lock artefacts.
const HYGIENE_EXEMPT = [/^scripts\/check-invariants(\.test)?\.ts$/, /package-lock\.json$/, /\.(png|jpe?g|gif|webp|ico|woff2?|wasm|sqlite)$/i];

export function runAll(root: string, env: NodeJS.ProcessEnv = process.env): Finding[] {
  const tracked = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean);
  const read = (f: string): string => readFileSync(join(root, f), "utf8");
  const exists = (f: string): boolean => existsSync(join(root, f));
  const findings: Finding[] = [];

  for (const f of tracked.filter(exists)) {
    if (isTestFile(f) || /^\.github\/workflows\/.*\.ya?ml$/.test(f) || f === "package.json") {
      if (f !== "scripts/check-invariants.test.ts") findings.push(...checkNoTestRetries(f, read(f)));
    }
    if (/^resources\/processes\/.*\.bpmn$/.test(f)) {
      const t = read(f);
      findings.push(...checkNoCancelActivityTrue(f, t), ...checkMessageEnvelopeScalar(f, t), ...checkNoDottedAgentTaskIo(f, t));
    }
  }

  const migDir = join(root, "db", "migrations");
  const sql = existsSync(migDir)
    ? readdirSync(migDir)
        .filter((n) => n.endsWith(".sql"))
        .sort()
        .map((n) => readFileSync(join(migDir, n), "utf8"))
        .join("\n")
    : "";
  const intZero = intDefaultZeroColumns(sql);
  for (const f of tracked.filter((t) => /^pages\/.*\.page\.json$/.test(t) && exists(t))) {
    findings.push(...checkBadgeColumns(f, JSON.parse(read(f)), intZero));
  }

  const fileList = env.NWF_HYGIENE_DENYLIST_FILE && existsSync(env.NWF_HYGIENE_DENYLIST_FILE) ? readFileSync(env.NWF_HYGIENE_DENYLIST_FILE, "utf8") : "";
  const operator = [...parseDenylist(env.NWF_HYGIENE_DENYLIST, "denylist"), ...parseDenylist(fileList, "denylist-file")];
  findings.push(...invalidDenylistFindings(operator));
  const patterns = [...BUILTIN_HYGIENE_PATTERNS, ...operator];
  for (const f of tracked.filter(exists)) {
    if (HYGIENE_EXEMPT.some((re) => re.test(f))) continue;
    const t = read(f);
    if (t.includes("\u0000")) continue;
    findings.push(...checkHygiene(f, t, patterns));
  }
  return findings;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  // A fork PR has no secrets, so the operator denylist may be absent: say so, never fail on it.
  if (!hasOperatorDenylist(process.env)) console.log(HYGIENE_BUILTIN_ONLY_NOTICE);
  const findings = runAll(root);
  if (findings.length > 0) {
    console.error(`check:invariants — ${findings.length} violation(s):\n`);
    for (const f of findings) console.error(`${formatFinding(f)}\n`);
    process.exit(1);
  }
  console.log("check:invariants — all repo invariants hold.");
}
