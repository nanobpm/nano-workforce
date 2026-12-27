// nano-workforce — the agent FRICTION SWEEP (issue #1073): the one canonical module behind
// `resources/processes/friction-sweep.bpmn`.
//
// When opted in, every `NANO_FRICTION_INTERVAL` (default 12h, started by the poller) the sweep
// reads what agents did since the last sweep (engine records + engine-stored
// agent transcripts ONLY — never a host's worker logs) and turns the friction it finds (failed and
// retried tool calls, permission blocks, bash timeouts, missing generated facades, repeated commands,
// failed/timed-out jobs, incidents, escalations) into deduplicated, evidence-backed issues in a
// separate repo (`NANO_FRICTION_REPO` — unset means the sweep is OFF; issue #1100).
//
// Three stages, three owners (no stage is duplicated anywhere else):
//   1. COLLECT (`pr.friction-collect` → {@link collectFriction}) — deterministic host code. Reads the
//      window `(watermark, now]`, extracts typed signals, REDACTS them, persists signals + a bounded
//      digest + the advanced watermark in ONE transaction (compare-and-swap on the watermark), and
//      hands ONLY the bounded redacted digest onward. Raw transcripts never leave this module.
//   2. ANALYSE (`senior:friction-analyst`, resources/prompts/friction-analyst.md) — an agent clusters
//      the signals into root causes and proposes findings with a fix surface + target repo.
//   3. FILE (`pr.friction-file` → {@link fileFindings}) — deterministic host code. Dedupes by
//      fingerprint against the open `friction` issues, applies the occurrence/run thresholds, and
//      opens or comments. The agent never writes to GitHub itself.

import { createHash } from "node:crypto";
import type { AgentHistoryRecord, AgentInstanceSummary, DataLayer, EngineClient } from "@nanobpm/urban";
import {
  AGENT_HISTORY_COMMIT_STATUSES,
  AGENT_HISTORY_PAGE_SIZE,
  type ReadBudget,
  readAgentHistory,
  readBudget,
  readPaged,
} from "./agentHistoryRead.ts";
import { publicBaseUrl } from "./blackboard.ts";
import { readEnvOr } from "./contracts.ts";
import { runGh, useGh } from "./github.ts";
import { githubFetch } from "./githubTransient.ts";
import { parsePr } from "./prParse.ts";
import { isoDurationToMs } from "./reviewWait.ts";
import { serialSync, serialTx } from "./serialTx.ts";

/** The friction-sweep BPMN process id (resources/processes/friction-sweep.bpmn). */
export const FRICTION_PROCESS_ID = "friction-sweep";
/** The analyst agent's job type. */
export const FRICTION_ANALYST_JOB_TYPE = "senior:friction-analyst";
/** The operator summary user task's element id (a Tasks-inbox kind, app/userTasks.ts). */
export const FRICTION_SUMMARY_ELEMENT = "friction-summary";
/** The `.form` the summary user task renders. */
export const FRICTION_SUMMARY_FORM = "friction-summary";
/** The label every filed finding carries — and the label the dedupe read filters on. */
export const FRICTION_LABEL = "friction";
/** How far back the FIRST sweep looks (no watermark yet): the engine retains transcripts for 24h. */
export const FIRST_SWEEP_LOOKBACK_MS = 24 * 60 * 60 * 1000;
/** The singleton watermark row id. */
const WATERMARK_ID = "sweep";
/** The agent-instance search is eventually consistent (zero wait): a completion can become visible
 *  only AFTER a sweep committed host `now` as the watermark. Each sweep therefore re-reads this much
 *  overlap before the watermark; the stable signal ids (dedup against `friction_signals`) stop the
 *  overlap from double-counting anything an earlier sweep already recorded (issue #1074 review). */
export const SWEEP_OVERLAP_MS = 60 * 60 * 1000;

/** The fix surfaces a finding may name (issue #1073 "Classification"). */
export const FIX_SURFACES = ["AGENTS.md", "prompt", "skill", "permission-rule", "worker-config", "missing-tool"] as const;
export type FixSurface = (typeof FIX_SURFACES)[number];

/** The signal kinds the collector extracts. One per detectable friction class. */
export const SIGNAL_KINDS = [
  "tool_error",
  "permission_block",
  "timeout",
  "missing_generated",
  "repeated_command",
  "failed_job",
  "incident",
  "escalation",
  // Issue #1101: friction an agent reported ITSELF in its result's optional `friction` array.
  "self_reported",
] as const;
export type SignalKind = (typeof SIGNAL_KINDS)[number];

export interface FrictionConfig {
  repo: string;
  minOccurrences: number;
  minRuns: number;
  digestMaxChars: number;
  /** Singleton lease expiry (ms). */
  leaseMs: number;
  /** Clean runs swept since a fix's deploy before it is verified (issue #1382). */
  verifyRuns: number;
}

function positiveInt(raw: string, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** The sweep's opt-in switch AND target (issue #1100): the configured findings repo, or `null` when
 *  `NANO_FRICTION_REPO` is unset/blank — which means the sweep is OFF. There is deliberately no
 *  default: nwf is deployed by others, and a baked-in repo would file into one they don't own. */
export function frictionRepo(): string | null {
  const repo = readEnvOr("NANO_FRICTION_REPO").trim();
  return repo === "" ? null : repo;
}

const DEFAULT_FRICTION_INTERVAL = "PT12H";

/** The sweep cadence in ms (`NANO_FRICTION_INTERVAL`, default 12h), parsed through the ONE canonical
 *  ISO-8601 parser. An optional `R…/` cycle prefix is stripped; a malformed/zero value falls back to
 *  the default so the sweep can never free-run on every poll. */
export function frictionIntervalMs(): number {
  const raw = readEnvOr("NANO_FRICTION_INTERVAL", DEFAULT_FRICTION_INTERVAL).trim();
  const period = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  const ms = isoDurationToMs(period, DEFAULT_FRICTION_INTERVAL);
  return ms > 0 ? ms : isoDurationToMs(DEFAULT_FRICTION_INTERVAL, DEFAULT_FRICTION_INTERVAL);
}

const DEFAULT_FRICTION_MAX_LAG = "PT48H";

/** The bounded-lag ceiling in ms (`NANO_FRICTION_MAX_LAG`, default 48h, issue #2030): a watermark
 *  lagging `now` by more than this is skipped forward to `now − interval` before collecting, and the
 *  skipped range is recorded on the sweep row. A malformed/zero value falls back to the default. */
export function frictionMaxLagMs(): number {
  const ms = isoDurationToMs(readEnvOr("NANO_FRICTION_MAX_LAG", DEFAULT_FRICTION_MAX_LAG).trim(), DEFAULT_FRICTION_MAX_LAG);
  return ms > 0 ? ms : isoDurationToMs(DEFAULT_FRICTION_MAX_LAG, DEFAULT_FRICTION_MAX_LAG);
}

/** Pure (issue #2030): the range a lag-bounded sweep skips — `{ from: watermark, to: now − interval }`
 *  when the watermark lags `now` by more than `maxLagMs`, else null. */
export function lagSkipRange(
  watermark: string | null,
  now: Date,
  intervalMs: number = frictionIntervalMs(),
  maxLagMs: number = frictionMaxLagMs(),
): { from: string; to: string } | null {
  const lag = frictionLagMs(watermark, now);
  if (watermark === null || lag === null || lag <= maxLagMs) return null;
  const to = now.getTime() - intervalMs;
  if (to <= Date.parse(watermark)) return null;
  return { from: watermark, to: new Date(to).toISOString() };
}

/** Pure (issue #2030): the delay before the poller starts the next sweep — {@link BACKLOG_RESWEEP_MS}
 *  while the watermark is still backlogged, else the configured interval. */
export function nextSweepDelayMs(watermark: string | null, now: Date, intervalMs: number = frictionIntervalMs()): number {
  return isFrictionBacklogged(watermark, now, intervalMs) ? Math.min(BACKLOG_RESWEEP_MS, intervalMs) : intervalMs;
}

/** The sweep's configuration, read through the ONE typed env schema (app/contracts.ts). */
export function frictionConfig(): FrictionConfig {
  return {
    repo: frictionRepo() ?? "",
    minOccurrences: positiveInt(readEnvOr("NANO_FRICTION_MIN_OCCURRENCES"), 3),
    minRuns: positiveInt(readEnvOr("NANO_FRICTION_MIN_RUNS"), 2),
    digestMaxChars: positiveInt(readEnvOr("NANO_FRICTION_DIGEST_MAX_CHARS"), 24000),
    leaseMs: positiveInt(readEnvOr("NANO_FRICTION_LEASE_MS"), 6 * 60 * 60 * 1000),
    verifyRuns: positiveInt(readEnvOr("NANO_FRICTION_VERIFY_RUNS"), 20),
  };
}

// ── Redaction ────────────────────────────────────────────────────────────────────────────────────

const REDACTIONS: readonly [RegExp, string][] = [
  // GitHub tokens (classic + fine-grained + app/user/server tokens).
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED:github-token]"],
  // Common vendor keys.
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED:api-key]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED:aws-key]"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "[REDACTED:google-key]"],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, "[REDACTED:npm-token]"],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, "[REDACTED:gitlab-token]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED:slack-token]"],
  // JWTs.
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED:jwt]"],
  // PEM private keys.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED:private-key]"],
  // Bearer / Basic auth headers.
  [/\b(authorization["']?\s*[:=]\s*["']?)(?:bearer|basic|token)\s+[^\s"']+/gi, "$1[REDACTED]"],
  [/\bbearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer [REDACTED]"],
  // Credentials embedded in URLs.
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, "$1[REDACTED]@"],
  // KEY=value / "key": "value" for secret-looking names.
  [
    /(["']?)\b((?:[A-Z0-9_-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API[-_]?KEY|PRIVATE[-_]?KEY|CREDENTIALS?|AUTH(?:ORIZATION)?(?![A-Z]))[A-Z0-9_-]*)|(?:[A-Z0-9_-]*[-_])?KEY)\1(\s*[=:]\s*)(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[^\s"',;}]+)/gi,
    "$1$2$1$3[REDACTED]",
  ],
  // netrc-style `password <value>` / `passwd <value>` (fail closed: the next word is always masked).
  [/\b(password|passwd)([ \t]+)(?!\[REDACTED)[^\s]+/gi, "$1$2[REDACTED]"],
  // CLI secrets passed as a SEPARATE argument: `--token abc`, `--api-key abc`, `--client-secret abc`,
  // `--password-file x`. Keeps the flag, masks the value (fail closed: any secret-named flag).
  [
    /(^|[\s"'(=])(--?[A-Za-z0-9_-]*(?:token|secret|password|passwd|api[-_]key|credential)[A-Za-z0-9_-]*)([ \t]+)(?!\[REDACTED)(?!-)(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[^\s"']+)/gi,
    "$1$2$3[REDACTED]",
  ],
  // curl `-u user:pass` / `--user user:pass` (attached `-uuser:pass` too): the whole pair is masked.
  [/(\bcurl\b[^\n|;&]*?\s(?:-u[ \t]*|--user(?:[ \t]+|=)))(?!\[REDACTED)(?:"[^"\n]*"|'[^'\n]*'|[^\s"']+)/gi, "$1[REDACTED]"],
  // mysql / mysqldump / psql `-p value` or `-pvalue` (scoped to those commands: `-p` is a port elsewhere).
  [/(\b(?:mysql|mysqldump|psql)\b[^\n|;&]*?\s-p)([ \t]*)(?!\[REDACTED)(?!-)([^\s"']+)/gi, "$1$2[REDACTED]"],
  // Home-directory paths leak the operator's username.
  [/\/(Users|home)\/[^/\s"']+/g, "/$1/[user]"],
];

/** Strip secrets (tokens, keys, credentials, auth headers) and usernames-in-paths from `text`. Every
 *  excerpt and digest passes through this before it is persisted, handed to the analyst, or filed. */
export function redact(text: string): string {
  let out = text;
  for (const [re, rep] of REDACTIONS) out = out.replace(re, rep);
  return redactHighEntropy(out);
}

/** Minimum length and Shannon entropy (bits/char) for the fallback high-entropy rule (issue #1082). */
const HIGH_ENTROPY_MIN_LEN = 24;
const HIGH_ENTROPY_MIN_BITS = 4.0;

function shannonBits(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/** True when a letter segment reads like a word: >=4 letters, contains a vowel and no run of 4+
 *  consonants. Random base64 letter runs ("Xkqwzrtp") fail the vowel/consonant shape. */
function isWordSeg(seg: string): boolean {
  return seg.length >= 4 && /^[A-Za-z]+$/.test(seg) && /[aeiouy]/i.test(seg) && !/[^aeiouy]{4,}/i.test(seg);
}

/** True when `core` is made mostly of dictionary-like word segments (camelCase identifiers,
 *  SCREAMING_SNAKE env keys, branch names): split on `_-/+`, digit runs and case boundaries, then
 *  require >=60% of characters in word-shaped segments (isWordSeg) and no long word-less letter
 *  segment. Random tokens flip case/digits every couple of characters and their letter runs are
 *  not word-shaped, so letter-run coverage alone cannot exempt them. */
function isWordLike(core: string): boolean {
  const segs = core.match(/[A-Z]{2,}(?![a-z])|[A-Z]?[a-z]+|[A-Z]|[0-9]+/g) ?? [];
  let wordChars = 0;
  for (const seg of segs) {
    if (isWordSeg(seg)) wordChars += seg.length;
    else if (seg.length >= 4 && /^[A-Za-z]+$/.test(seg)) return false;
  }
  const alnum = core.replace(/[^A-Za-z0-9]/g, "").length;
  return alnum > 0 && wordChars / alnum >= 0.6;
}

/** A path segment is path-like when it has no mixed upper/lower/digit token shape or reads as words. */
function isPathSeg(seg: string): boolean {
  if (seg.length === 0 || /[+=]/.test(seg)) return false;
  // Pure digits and single-case segments are path-like. A short segment is path-like only when it
  // does not mix character classes (a capitalised word, or one case plus digits); any segment mixing
  // upper and lower case otherwise must read as words, so a token cannot split its character classes
  // across slash segments (however short) to dodge redaction.
  if (seg.length < 4) return /^(?:[A-Z]?[a-z]*|[a-z0-9]*|[A-Z0-9]*)$/.test(seg);
  if (/^[0-9]+$/.test(seg) || !/[A-Z]/.test(seg) || !/[a-z]/.test(seg)) return true;
  return isWordLike(seg);
}

/** Fallback for unknown vendor token formats: mask long base64/base64url-ish runs that mix upper,
 *  lower and digits with high Shannon entropy. Hex (git SHAs, sha256, `cmd:<hash>` fingerprints) and
 *  UUIDs (any casing) are exempt, keeping grouping identifiers intact. Path context is
 *  recognised structurally, not by segment length: a slash run is a path only when every segment is
 *  path-like and at least one segment reads as a word, and a run followed by a file extension (`.json`) that sits in a directory keeps its
 *  filename. Lower-cased text (fingerprints after normaliseMessage) has no upper case, so the
 *  redact() fixed point is stable. */
export function redactHighEntropy(text: string): string {
  return text.replace(/(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{24,}={0,2}(?![A-Za-z0-9+/_=-])/g, (run, offset: number, whole: string) => {
    const core = run.replace(/=+$/, "");
    if (core.length < HIGH_ENTROPY_MIN_LEN) return run;
    if (!/[A-Z]/.test(core) || !/[a-z]/.test(core) || !/[0-9]/.test(core)) return run;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(run)) return run;
    if (run === core && core.includes("/") && core.split("/").every(isPathSeg) && core.split("/").some(isWordSeg)) return run;
    // A filename component: inside a directory (slash in the run or just before it) and followed by
    // a lowercase extension.
    const after = whole.slice(offset + run.length);
    const before = whole.slice(0, offset);
    if (run === core && /^\.[a-z][a-z0-9]{0,5}(?![A-Za-z0-9])/.test(after) && (core.includes("/") || /\/$/.test(before))) return run;
    // Padding marks an encoded value, never an identifier: only unpadded runs may read as words.
    if (run === core && isWordLike(core)) return run;
    return shannonBits(core) >= HIGH_ENTROPY_MIN_BITS ? "[REDACTED:high-entropy]" : run;
  });
}

const HOME_PREFIX = /(^|[^\w.~/-]|file:\/\/)(?:\/(?:users|home)\/(?:\[user\]|[^/\s"'<>]+)|\/root(?=\/)|~(?=\/))/g;
const WORKTREE_ROOT = /<home>(?:\/[^/\s"']+)*?\/(?:[^/\s"']*worktrees?\/[^/\s"']+|agent-runs\/(?:[^/\s"']+\/)*?workspace)(?=\/|[\s"']|$)/g;

/** Normalise a message into a grouping fingerprint: redacted, lower-cased, volatile tokens (numbers,
 *  hex ids, quoted strings, absolute paths) collapsed so the same friction across runs groups together. */
export function normaliseMessage(text: string): string {
  let out = redact(text)
    .toLowerCase()
    // Home-directory worktrees (issue #1420): the same error from two checkouts must group, so the
    // home prefix (`/Users/[user]`, `/home/[user]`, `/root`, `~`) folds to `<home>` and a worktree
    // root under it (`…-worktrees/<name>`, `worktrees/<name>`, an agent-run `…/workspace`) folds
    // to `<worktree>`, keeping only the repo-relative tail.
    .replace(HOME_PREFIX, "$1<home>")
    .replace(WORKTREE_ROOT, "<worktree>")
    // A home path outside a recognised worktree is as location-specific as any other absolute path,
    // so it collapses to the same `<path>` placeholder (issue #1382); only a worktree root keeps its
    // repo-relative tail, which is identical across checkouts.
    .replace(/<home>(?:\/[^\s"'(),:\]]*)?/g, "<path>")
    // Every other absolute path (after the home/worktree folds) collapses too (issue #1382), so one error doesn't split by worktree.
    // Only a path at a token start: a URL's `//host/…` (preceded by `:`) is left alone.
    .replace(/(?<=^|[\s"'(=,[])\/[^\s"'(),:\]]+/g, "<path>")
    .replace(/\b[0-9a-f]{7,}\b/g, "<hex>")
    .replace(/\d+/g, "<n>")
    .replace(/"[^"\n]{0,200}"|'[^'\n]{0,200}'/g, "<str>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
  // Lower-casing turns placeholders (`[REDACTED]`) into text a later redact() pass rewrites, so a
  // fingerprint would change on its way through the digest and never recount. Settle it to a
  // fixed point of redact() so the identifier the analyst copies is the one stored.
  for (let i = 0; i < 4; i++) {
    const next = redact(out);
    if (next === out) break;
    out = next;
  }
  return out;
}

/** A short excerpt around `index` in `text`, redacted and single-lined. */
export function excerptAround(text: string, index: number, radius = 160): string {
  // Redact the UNCHANGED whole text first, then window: slicing first could cut a secret's
  // recognisable prefix so it escapes every REDACTIONS pattern, and inserting an anchor marker before
  // redaction could interrupt credential syntax (e.g. inside a quoted secret value) so the redactor
  // masks only part of it (issue #1074 review). The anchor is mapped by redacting the prefix alone —
  // only the window position depends on it; the emitted text is always the fully redacted input.
  const red = redact(text);
  const at = Math.max(0, Math.min(text.length, index));
  const pos = Math.min(red.length, redact(text.slice(0, at)).length);
  let start = Math.max(0, pos - radius);
  let end = Math.min(red.length, pos + radius);
  // Never cut through a redaction placeholder (keeps a "[REDACTED…]" marker whole).
  const ph = /\[[A-Z_-]*REDACTED[^\]]*\]/g;
  for (const m of red.matchAll(ph)) {
    const a = m.index ?? 0;
    const b = a + m[0].length;
    if (a < start && b > start) start = a;
    if (a < end && b > end) end = b;
  }
  const body = red.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${body}${end < red.length ? "…" : ""}`;
}

// ── Signal extraction ────────────────────────────────────────────────────────────────────────────

export interface FrictionSignal {
  /** Stable id: `<kind>:<source key>[:<n>]`. */
  id: string;
  kind: SignalKind;
  /** The agent-instance / job / incident / escalation key the signal came from. */
  runKey: string;
  runUrl: string | null;
  fingerprint: string;
  excerpt: string;
  /** When the signal really happened (issue #1382), ISO; null when the source carries no time. */
  occurredAt?: string | null;
  /** When this app first collected the signal (its stored `created_at`), ISO; the age fallback for a
   *  signal without `occurredAt` (issue #1831), so fresh overflow is never aged by a historical window. */
  firstSeenAt?: string | null;
}

/** Normalise a source timestamp to a canonical ISO instant (so SQL string comparison orders it), or null. */
export function isoOrNull(ts: string | null | undefined): string | null {
  if (!ts) return null;
  const t = Date.parse(ts);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Ordered classifiers for one tool-result text; the FIRST match wins so a permission block is not
 *  also counted as a generic tool error. */
const TOOL_RESULT_CLASSIFIERS: readonly { kind: SignalKind; re: RegExp }[] = [
  { kind: "permission_block", re: /blocked by nano-coder permissions/i },
  { kind: "missing_generated", re: /ERR_MODULE_NOT_FOUND[^\n]*nano-generated|nano-generated[^\n]*ERR_MODULE_NOT_FOUND/ },
  { kind: "timeout", re: /\b(?:timed out|timeout(?:ed)? after|ETIMEDOUT|killed after \d+|SIGTERM)\b/i },
  {
    kind: "tool_error",
    re: /\b(?:exit code:? [1-9]\d*|exited with (?:code )?[1-9]\d*|command failed|ENOENT|EACCES|permission denied|no such file or directory|Error:|error\[|fatal:)/i,
  },
];

const SECRET_KEY = /(?:TOKEN|SECRET|PASSWORD|PASSWD|API[-_]?KEY|PRIVATE[-_]?KEY|CREDENTIAL|AUTHORIZATION|AUTH(?![a-z])|(?:^|[-_])KEY$)/i;

/** Redact a structured value BEFORE it is serialised (issue #1074 review): JSON-encoding first escapes
 *  quotes (`PASSWORD="x"` → `PASSWORD=\"x\"`), which the text redactor cannot see through. Every string
 *  leaf is redacted raw and every secret-named key's value is masked whole. Deterministic, so identical
 *  inputs still serialise identically (exact repeated-command grouping is preserved). */
export function redactStructured(value: unknown): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactStructured);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) ? "[REDACTED]" : redactStructured(v);
    return out;
  }
  return value;
}

/** The ONE serialiser for structured transcript data: sanitise first, then stringify. */
export function serialiseRedacted(value: unknown): string {
  return JSON.stringify(redactStructured(value)) ?? "";
}

function recordText(rec: AgentHistoryRecord): string {
  return rec.content
    .map((b) => (typeof b.text === "string" ? b.text : b.object !== undefined ? serialiseRedacted(b.object) : ""))
    .filter((t) => t !== "")
    .join("\n");
}

/** Harness-injected text that is NOT the tool's output (issue #1818): nano-coder appends
 *  `<system-reminder>…</system-reminder>` blocks (e.g. echoed memory notes) and redaction notices to a
 *  tool result. Classifying them as tool output mis-files a memory note mentioning "Permission denied"
 *  as a sandbox signal, so strip them before classifying and excerpting. An unterminated block is
 *  stripped to the end of the text (the harness appends it last). */
const INJECTED_BLOCKS: readonly RegExp[] = [
  /<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/gi,
  // A notice is one whole bracketed line; its body may itself contain brackets (the producer's
  // notice ends "…list it in [secrets] allow.]"), so match any non-newline run to the LAST `]`.
  /^[ \t]*\[[^\n]*\bredact(?:ed|ion)\b[^\n]*\bnano-coder\b[^\n]*\][ \t]*$/gim,
  /^[ \t]*\[[^\n]*\bnano-coder\b[^\n]*\bredact(?:ed|ion)\b[^\n]*\][ \t]*$/gim,
];

export function stripInjectedNotes(text: string): string {
  let out = text;
  for (const re of INJECTED_BLOCKS) out = out.replace(re, "");
  return out.replace(/\n{3,}/g, "\n\n").trimEnd();
}

/** Classify one tool-result text into a signal kind (or `null` when it carries no friction). */
export function classifyToolResult(text: string): { kind: SignalKind; index: number } | null {
  for (const { kind, re } of TOOL_RESULT_CLASSIFIERS) {
    const m = re.exec(text);
    if (m) return { kind, index: m.index };
  }
  return null;
}

/** How many identical tool calls in one run count as a "repeated command" (a check run again and again). */
export const REPEAT_THRESHOLD = 3;

export interface RunExtraction {
  signals: FrictionSignal[];
  tokens: number;
  turns: number;
}

/** Extract every friction signal from one agent run's history. Pure — the unit-tested core. */
export function extractRunSignals(runKey: string, runUrl: string | null, records: readonly AgentHistoryRecord[]): RunExtraction {
  const signals: FrictionSignal[] = [];
  // Ids derive from a STABLE identity (the history item key, or a hash of the exact command), never an
  // ordinal: after a transcript prefix expires an ordinal shifts, so a new signal could inherit an id a
  // prior sweep already recorded and be discarded as a duplicate (issue #1074 review).
  const push = (kind: SignalKind, identity: string, fingerprint: string, excerpt: string, occurredAt: string | null) => {
    signals.push({ id: `${kind}:${runKey}:${identity}`, kind, runKey, runUrl, fingerprint, excerpt, occurredAt });
  };
  const callCounts = new Map<string, { count: number; label: string; last: string | null }>();
  let tokens = 0;
  const iterations = new Set<number>();
  for (const rec of records) {
    iterations.add(rec.loopIteration);
    if (rec.metrics) tokens += (rec.metrics.inputTokens ?? 0) + (rec.metrics.outputTokens ?? 0);
    if (rec.role === "TOOL_RESULT") {
      // Redact the WHOLE result before classifying: an anchor inside a quoted secret would otherwise
      // slice off the credential syntax and leak the value into the fingerprint (#1074 review).
      const text = redact(stripInjectedNotes(recordText(rec)));
      const hit = classifyToolResult(text);
      if (hit) {
        const line = text.slice(hit.index).split("\n")[0] ?? "";
        push(hit.kind, rec.historyItemKey, normaliseMessage(line), excerptAround(text, hit.index), isoOrNull(rec.producedAt));
      }
    }
    // Only ASSISTANT records issue calls; a TOOL_RESULT's `toolCalls` merely references the originating
    // tool (null arguments), so counting it would group unrelated commands into a false repeat.
    if (rec.role !== "ASSISTANT") continue;
    for (const call of rec.toolCalls) {
      const key = `${call.toolName} ${serialiseRedacted(call.arguments)}`;
      const prev = callCounts.get(key);
      const at = isoOrNull(rec.producedAt);
      const last = prev?.last && (!at || prev.last > at) ? prev.last : at;
      callCounts.set(key, { count: (prev?.count ?? 0) + 1, label: key, last });
    }
  }
  for (const [key, { count, label, last }] of callCounts) {
    if (count < REPEAT_THRESHOLD) continue;
    // Group by the EXACT redacted command identity (hashed), never a normalised label: normalising
    // collapses distinct commands (`npm test` vs `curl …`) into one `{<str>:<str>}` group.
    const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
    // The repeat "happened" at its last occurrence. Its id carries that instant, so a re-read of the
    // same transcript dedupes while a later repetition in a following sweep is a NEW signal (issue #1382).
    push("repeated_command", last ? `${hash}@${last}` : hash, `cmd:${hash}`, redact(`${count}× ${label}`).slice(0, 300), last);
  }
  return { signals, tokens, turns: iterations.size };
}

/** Every engine commit status a friction sweep reads (issue #1095). The engine defaults a history
 *  search without a `commitStatus` to COMMITTED only, which hides an in-flight run's PENDING records
 *  and a superseded attempt's DISCARDED ones — exactly where friction (a failed/expired attempt) lives.
 *  Each record keeps its unique `historyItemKey`, so signal ids stay idempotent per
 *  (sweep_key, fingerprint, run_key) across statuses and re-reads. */
export const HISTORY_COMMIT_STATUSES = AGENT_HISTORY_COMMIT_STATUSES;
/** Page size for the paged history read. */
export const HISTORY_PAGE_SIZE = AGENT_HISTORY_PAGE_SIZE;
/** Default per-sweep byte budget for history read across ALL runs (bounds a sweep's memory/time). */
export const HISTORY_SWEEP_BYTE_CAP = 8 * 1024 * 1024;

/** A mutable per-sweep read budget shared by every `fetchRunHistory` call in one sweep. */
export type HistoryBudget = ReadBudget;

export function historyBudget(bytes: number = HISTORY_SWEEP_BYTE_CAP): HistoryBudget {
  return readBudget({ bytes });
}

/** Read one run's history across PENDING, DISCARDED and COMMITTED via the shared bounded reader
 *  ({@link readAgentHistory}, issue #1553), following the page cursor until exhausted or the sweep's
 *  byte `budget` runs out. Records are de-duplicated by their unique `historyItemKey`. */
export async function fetchRunHistory(
  engine: EngineClient,
  agentInstanceKey: string,
  budget: HistoryBudget = historyBudget(),
): Promise<AgentHistoryRecord[]> {
  return (await readAgentHistory(engine, agentInstanceKey, { budget })).items;
}

/** The instant an agent run last moved, used to place it in a window. Selected by `lastUpdatedDate`
 *  REGARDLESS of status: waiting for a long run to settle would let the engine's 24h transcript
 *  retention expire its early records before the first read. Stable signal ids dedupe re-reads. */
function runInstant(run: AgentInstanceSummary): string | null {
  return run.lastUpdatedDate ?? run.completionDate ?? null;
}

function inWindow(ts: string | null | undefined, start: string, end: string): boolean {
  if (!ts) return false;
  const t = Date.parse(ts);
  return Number.isFinite(t) && t > Date.parse(start) && t <= Date.parse(end);
}

// ── Self-reported friction (issue #1101) ─────────────────────────────────────────────────────────

/** The result key every `senior:*` agent MAY set in its canonical result (`AGENT_RESULT_FILE` /
 *  `report_outcome`). One shape for every job type — no per-job variant. */
export const AGENT_FRICTION_RESULT_KEY = "friction";

/** One self-reported friction note: time the agent lost fighting the environment, docs or tooling. */
export interface AgentFrictionNote {
  what: string;
  turnsLost?: number;
  surface: FixSurface;
  suggestedFix?: string;
  targetRepo?: string;
}

const NOTE_TEXT_MAX = 600;

function isFixSurface(v: unknown): v is FixSurface {
  return typeof v === "string" && FIX_SURFACES.some((s) => s === v);
}

function optText(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? redact(v.trim()).slice(0, NOTE_TEXT_MAX) : undefined;
}

/** Validate an agent result's optional `friction` value (an array, or a JSON-encoded array). Absent /
 *  null / blank is the common case and yields no notes; malformed entries (no `what`, unknown
 *  `surface`) are dropped and counted. Every text field is REDACTED here, before anything stores it. */
export function parseFrictionNotes(raw: unknown): { notes: AgentFrictionNote[]; malformed: number } {
  let list: unknown = raw;
  if (raw == null) return { notes: [], malformed: 0 };
  if (typeof raw === "string") {
    if (raw.trim() === "") return { notes: [], malformed: 0 };
    try {
      list = JSON.parse(raw);
    } catch {
      return { notes: [], malformed: 1 };
    }
  }
  if (list == null) return { notes: [], malformed: 0 };
  if (!Array.isArray(list)) return { notes: [], malformed: 1 };
  const notes: AgentFrictionNote[] = [];
  let malformed = 0;
  for (const item of list) {
    const what = isRecord(item) ? optText(item.what) : undefined;
    if (!isRecord(item) || !what || !isFixSurface(item.surface)) {
      malformed++;
      continue;
    }
    const note: AgentFrictionNote = { what, surface: item.surface };
    const turns = Number(item.turnsLost);
    if (item.turnsLost != null && Number.isFinite(turns) && turns >= 0) note.turnsLost = Math.round(turns);
    const fix = optText(item.suggestedFix);
    if (fix) note.suggestedFix = fix;
    // A repo hint is stored verbatim, so it must pass the redactor UNCHANGED: a credential-shaped
    // component (e.g. `ghp_…/repo`) would otherwise persist a secret — discard rather than store it.
    const repoRaw = typeof item.targetRepo === "string" ? item.targetRepo.trim() : "";
    const repo = /^[\w.-]+\/[\w.-]+$/.test(repoRaw) && redact(repoRaw) === repoRaw ? repoRaw : undefined;
    if (repo) note.targetRepo = repo;
    notes.push(note);
  }
  return { notes, malformed };
}

/** The job fields {@link captureFrictionFromJob} reads: the run linkage plus the propagated variables. */
export interface FrictionJob {
  processInstanceKey?: string | number | null;
  /** Optional: the Urban nanosdk adapter does not supply it, so `jobKey` is the always-present linkage. */
  elementInstanceKey?: string | number | null;
  jobKey?: string | number | null;
  variables?: unknown;
}

/** Capture the self-reported `friction` notes visible to a job (the agent's result key, propagated
 *  verbatim as a process variable) into `friction_self_reports`, redacted, with run linkage. Called by
 *  the record worker that follows each agent task, so capture is event-driven (no polling). Idempotent:
 *  the row id hashes (processInstanceKey, note), so a later record worker of the same run that still
 *  sees the same variable inserts nothing. Best-effort — never throws. Returns rows inserted. */
export async function captureFrictionFromJob(data: DataLayer, job: FrictionJob, now: Date = new Date()): Promise<number> {
  try {
    const raw = isRecord(job.variables) ? job.variables[AGENT_FRICTION_RESULT_KEY] : undefined;
    const { notes } = parseFrictionNotes(raw);
    if (notes.length === 0) return 0;
    const pik = job.processInstanceKey != null && String(job.processInstanceKey) !== "" ? String(job.processInstanceKey) : null;
    const scope = job.elementInstanceKey != null ? String(job.elementInstanceKey) : null;
    const jobKey = job.jobKey != null && String(job.jobKey) !== "" ? String(job.jobKey) : null;
    const at = now.toISOString();
    let inserted = 0;
    await serialTx(data.open(), async (t) => {
      for (const n of notes) {
        const id = createHash("sha256")
          .update(JSON.stringify([pik ?? "", n.what, n.surface, n.turnsLost ?? null, n.suggestedFix ?? null, n.targetRepo ?? null]))
          .digest("hex")
          .slice(0, 24);
        const res = await t.exec(
          `INSERT OR IGNORE INTO friction_self_reports (id, process_instance_key, scope_key, job_key, what, surface, turns_lost,
             suggested_fix, target_repo, captured_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [id, pik, scope, jobKey, n.what, n.surface, n.turnsLost ?? null, n.suggestedFix ?? null, n.targetRepo ?? null, at],
        );
        inserted += res.changed;
      }
    });
    return inserted;
  } catch (err) {
    console.warn("[friction] self-report capture failed", err);
    return 0;
  }
}

interface SelfReportRow {
  id: string;
  process_instance_key: string | null;
  what: string;
  surface: string;
  turns_lost: number | null;
  suggested_fix: string | null;
  target_repo: string | null;
  captured_at: string;
}

/** The `self_reported` signals for the reports captured in `(start, end]`. */
export function selfReportedSignals(data: DataLayer, start: string, end: string, baseUrl: string): FrictionSignal[] {
  const rows = data
    .source()
    .db.all<SelfReportRow>(
      "SELECT id, process_instance_key, what, surface, turns_lost, suggested_fix, target_repo, captured_at FROM friction_self_reports WHERE captured_at > ? AND captured_at <= ? ORDER BY captured_at, id",
      [start, end],
    );
  return rows.map((r) => {
    const parts = [`[${r.surface}] ${r.what}`];
    if (r.turns_lost != null) parts.push(`(~${r.turns_lost} turns lost)`);
    if (r.suggested_fix) parts.push(`— suggested fix: ${r.suggested_fix}`);
    if (r.target_repo) parts.push(`(repo ${r.target_repo})`);
    return {
      id: `self_reported:${r.id}`,
      kind: "self_reported" as const,
      runKey: canonicalRunKey(r.process_instance_key, `self:${r.id}`),
      runUrl: r.process_instance_key ? cockpitUrlFor(baseUrl, r.process_instance_key) : null,
      fingerprint: `${r.surface}:${normaliseMessage(r.what).slice(0, 120)}`,
      excerpt: redact(parts.join(" ")).replace(/\s+/g, " ").slice(0, 400),
      // The record worker captures the note as soon as the agent's job completes, so the capture
      // instant is the time of the agent's result (issue #1382).
      occurredAt: isoOrNull(r.captured_at),
    };
  });
}

// ── Persistence ──────────────────────────────────────────────────────────────────────────────────

export interface FrictionSweepRow {
  sweep_key: string;
  window_start: string;
  window_end: string;
  status: string;
  runs_swept: number;
  signal_count: number;
  tool_error_count: number;
  permission_block_count: number;
  timeout_count: number;
  missing_generated_count: number;
  repeated_command_count: number;
  failed_job_count: number;
  incident_count: number;
  escalation_count: number;
  tokens_total: number;
  digest: string | null;
  /** Why the filing stage failed (`markFailed`) — kept apart from `digest` so the findings survive. */
  error: string | null;
  /** The analyst findings (redacted JSON) a FAILED filing kept for durable replay (issue #1078). */
  findings?: string | null;
  /** How many times a failed filing has been replayed (bounded by {@link MAX_FILING_REPLAYS}). */
  replay_attempts?: number;
  created_issues: string | null;
  updated_issues: string | null;
  created_count: number;
  updated_count: number;
  skipped_count: number;
  created_at: string;
  updated_at: string;
  /** The FRESH window start this sweep read (issue #1831); `window_start` is the analysis start,
   *  which reaches back to adopted carried/stranded work. Null on rows predating the column. */
  fresh_window_start?: string | null;
  /** Carried signals this sweep aged out instead of re-carrying them (issue #1831). */
  carry_expired?: number;
  /** Issue #2030: the range a lag-bounded sweep skipped unanalysed (null when none). */
  skipped_from?: string | null;
  skipped_to?: string | null;
  /** The aged-out signals collapsed per `kind · fingerprint` (one `N× header` line each). */
  carry_expired_detail?: string | null;
}

export const frictionSweeps = (data: DataLayer) => data.table<FrictionSweepRow>("friction_sweeps", "sweep_key");

/** The current watermark (exclusive lower bound of the next window), or `null` before the first sweep. */
export function readWatermark(data: DataLayer): string | null {
  const rows = data.source().db.all<{ watermark: string }>("SELECT watermark FROM friction_watermark WHERE id = ?", [WATERMARK_ID]);
  return rows[0]?.watermark ?? null;
}

/** The friction sweep's catch-up state for `/status` (`nwf status`, issue #1831): the watermark (the
 *  last swept instant) and how far it lags `now` — null before the first sweep. */
export function frictionSweepLag(
  data: DataLayer,
  now: Date,
): { watermark: string | null; lagMs: number | null; lastSkipped: { from: string; to: string; at: string } | null } {
  // Advisory: a read failure must never break `/status`, so it degrades to "unknown".
  let watermark: string | null = null;
  let lastSkipped: { from: string; to: string; at: string } | null = null;
  try {
    watermark = readWatermark(data);
    const row = data
      .source()
      .db.all<{ from: string; to: string; at: string }>(
        "SELECT skipped_from AS \"from\", skipped_to AS \"to\", created_at AS at FROM friction_sweeps WHERE skipped_from IS NOT NULL ORDER BY created_at DESC LIMIT 1",
      )[0];
    lastSkipped = row ? { from: row.from, to: row.to, at: row.at } : null;
  } catch {
    return { watermark: null, lagMs: null, lastSkipped: null };
  }
  return { watermark, lagMs: frictionLagMs(watermark, now), lastSkipped };
}

// ── GitHub (findings repo) ───────────────────────────────────────────────────────────────────────

export interface FrictionIssue {
  number: number;
  url: string;
  title: string;
  body: string;
  /** `open`/`closed` — only populated by `listIssuesPage` (state=all); open-only listings omit it. */
  state?: string;
  /** GitHub's close reason (`completed`, `not_planned`, …) for a closed issue. */
  stateReason?: string | null;
  /** The issue author's login and repo association — provenance for a marker-based dedupe. */
  author?: string;
  authorAssociation?: string;
}

/** The narrow GitHub surface the sweep needs — injectable so tests stub it. */
export interface FrictionGithub {
  listOpenIssues(repo: string, label: string): Promise<FrictionIssue[]>;
  /** One page (1-based, 100 per page) of `label` issues in ANY state — open and closed — so a
   *  closed finding's fingerprint still dedupes. `more` is true when a further page may exist. */
  listIssuesPage(repo: string, label: string, page: number): Promise<{ issues: FrictionIssue[]; more: boolean }>;
  reopen(repo: string, issueNumber: number): Promise<void>;
  /** One issue's current state (null when it does not exist) — read before a fix-check state change. */
  getIssue(repo: string, issueNumber: number): Promise<FrictionIssue | null>;
  /** Close an issue as completed (issue #1382 verified fix). */
  close(repo: string, issueNumber: number): Promise<void>;
  /** One page (100) of issues of any state/label created or updated at or after `since` — a complete,
   *  paginated dedupe scan for a just-filed issue. `more` is true when a further page may exist. */
  listIssuesSincePage(repo: string, since: string, page: number): Promise<{ issues: FrictionIssue[]; more: boolean }>;
  createIssue(repo: string, issue: { title: string; body: string; labels: string[] }): Promise<{ number: number; url: string }>;
  comment(repo: string, issueNumber: number, body: string): Promise<{ url: string }>;
  /** Every comment on an issue (id + body), paginated — used to find a marked comment before posting. */
  listComments(repo: string, issueNumber: number): Promise<{ id: number; body: string }[]>;
  /** Replace an existing issue comment's body. */
  updateComment(repo: string, commentId: number, body: string): Promise<void>;
  /** Replace an issue's body. */
  updateIssueBody(repo: string, issueNumber: number, body: string): Promise<void>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function toIssue(v: unknown): FrictionIssue | null {
  if (!isRecord(v) || typeof v.number !== "number") return null;
  if (isRecord(v.pull_request)) return null; // the issues API also lists PRs
  return {
    number: v.number,
    url: typeof v.html_url === "string" ? v.html_url : "",
    title: typeof v.title === "string" ? v.title : "",
    body: typeof v.body === "string" ? v.body : "",
    state: typeof v.state === "string" ? v.state : undefined,
    stateReason: typeof v.state_reason === "string" ? v.state_reason : null,
    author: isRecord(v.user) && typeof v.user.login === "string" ? v.user.login : undefined,
    authorAssociation: typeof v.author_association === "string" ? v.author_association : undefined,
  };
}

/** Safety bound on pages drained for fingerprint dedupe (100 issues each). Hitting it with more
 *  pages still pending makes the dedupe index incomplete, so the sweep refuses to write (fail closed)
 *  rather than risk duplicating an issue that lives on an unscanned page. */
export const ISSUE_PAGE_CAP = 500;

/** The production GitHub transport: the host `gh` CLI when present (the operator's own login reaches
 *  the private findings repo), else REST with `GITHUB_TOKEN` — the same selection app/github.ts uses. */
/** Deadline for one friction-transport call — shared by the gh branch and the REST branch (request
 *  AND body read), so a stalled GitHub response can never wedge the awaiting poller pass. */
export const FRICTION_GITHUB_TIMEOUT_MS = 60_000;

export function githubRestApi(
  token: string,
  timeoutMs: number = FRICTION_GITHUB_TIMEOUT_MS,
): (method: string, path: string, body?: Record<string, unknown>) => Promise<unknown> {
  return async (method: string, path: string, body?: Record<string, unknown>): Promise<unknown> => {
    if (await useGh()) {
      const args = ["api", "-X", method, path];
      for (const [k, v] of Object.entries(body ?? {})) {
        if (Array.isArray(v)) for (const item of v) args.push("-f", `${k}[]=${String(item)}`);
        else args.push("-f", `${k}=${String(v)}`);
      }
      const out = await runGh(args, { site: "friction.friction-github", timeoutMs });
      return out.trim() === "" ? null : JSON.parse(out);
    }
    if (!token) throw new Error("friction sweep: no GitHub transport (no gh CLI and no GITHUB_TOKEN)");
    // One signal spans the request and the body read: fetch's signal also aborts the body stream.
    const signal = AbortSignal.timeout(timeoutMs);
    const r = await githubFetch(`https://api.github.com/${path}`, {
      site: "friction.friction-github",
      method,
      signal,
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) throw new Error(`GitHub ${method} ${path} → ${r.status}`);
    return r.status === 204 ? null : await r.json();
  };
}

/** The friction sweep's typed GitHub surface over {@link githubRestApi}. */
export function frictionGithub(token: string): FrictionGithub {
  const api = githubRestApi(token);
  return {
    async listOpenIssues(repo, label) {
      const out: FrictionIssue[] = [];
      for (let page = 1; page <= 20; page++) {
        const res = await api("GET", `repos/${repo}/issues?state=open&labels=${encodeURIComponent(label)}&per_page=100&page=${page}`);
        const rows = Array.isArray(res) ? res : [];
        for (const r of rows) {
          const issue = toIssue(r);
          if (issue) out.push(issue);
        }
        if (rows.length < 100) break;
      }
      return out;
    },
    async listIssuesSincePage(repo, since, page) {
      const res = await api("GET", `repos/${repo}/issues?state=all&since=${encodeURIComponent(since)}&per_page=100&page=${page}`);
      if (!Array.isArray(res)) throw new Error(`GitHub issues list for ${repo} returned a non-array`);
      const issues: FrictionIssue[] = [];
      for (const r of res) {
        const issue = toIssue(r);
        if (issue) issues.push(issue);
      }
      return { issues, more: res.length >= 100 };
    },
    async listIssuesPage(repo, label, page) {
      const res = await api("GET", `repos/${repo}/issues?state=all&labels=${encodeURIComponent(label)}&per_page=100&page=${page}`);
      const rows = Array.isArray(res) ? res : [];
      const issues: FrictionIssue[] = [];
      for (const r of rows) {
        const issue = toIssue(r);
        if (issue) issues.push(issue);
      }
      return { issues, more: rows.length >= 100 };
    },
    async updateIssueBody(repo, issueNumber, body) {
      await api("PATCH", `repos/${repo}/issues/${issueNumber}`, { body });
    },
    async getIssue(repo, issueNumber) {
      return toIssue(await api("GET", `repos/${repo}/issues/${issueNumber}`));
    },
    async reopen(repo, issueNumber) {
      await api("PATCH", `repos/${repo}/issues/${issueNumber}`, { state: "open" });
    },
    async close(repo, issueNumber) {
      await api("PATCH", `repos/${repo}/issues/${issueNumber}`, { state: "closed", state_reason: "completed" });
    },
    async createIssue(repo, issue) {
      const res = await api("POST", `repos/${repo}/issues`, { title: issue.title, body: issue.body, labels: issue.labels });
      const parsed = toIssue(res);
      if (!parsed) throw new Error(`GitHub create issue on ${repo} returned no issue`);
      return { number: parsed.number, url: parsed.url };
    },
    async comment(repo, issueNumber, body) {
      const res = await api("POST", `repos/${repo}/issues/${issueNumber}/comments`, { body });
      return { url: isRecord(res) && typeof res.html_url === "string" ? res.html_url : `https://github.com/${repo}/issues/${issueNumber}` };
    },
    async listComments(repo, issueNumber) {
      const out: { id: number; body: string }[] = [];
      for (let page = 1; page <= 50; page++) {
        const res = await api("GET", `repos/${repo}/issues/${issueNumber}/comments?per_page=100&page=${page}`);
        if (!Array.isArray(res)) throw new Error(`GitHub comments list for ${repo}#${issueNumber} returned a non-array`);
        for (const r of res) {
          if (isRecord(r) && typeof r.id === "number") out.push({ id: r.id, body: typeof r.body === "string" ? r.body : "" });
        }
        if (res.length < 100) return out;
      }
      // Fail closed: an unread page may hold the marked comment, and posting anyway could duplicate it.
      throw new Error(`GitHub comments list for ${repo}#${issueNumber} exceeds the page cap`);
    },
    async updateComment(repo, commentId, body) {
      await api("PATCH", `repos/${repo}/issues/comments/${commentId}`, { body });
    },
  };
}

/** The hidden marker identifying one fix-check notification (fix revision + event), so a retried or
 *  recovered check updates its earlier comment instead of posting a duplicate (issue #1382). The
 *  revision is hashed so operator-supplied version text can never break out of the HTML comment. */
export function fixNotificationMarker(fix: { issue_number: number; version: string; deployed_at: string }, event: string): string {
  const rev = createHash("sha256").update(`${fix.issue_number}\n${fix.version}\n${fix.deployed_at}`).digest("hex").slice(0, 16);
  return `<!-- nano-friction-fix: ${event} ${rev} -->`;
}

/** The hidden marker a filed finding carries, so a later sweep dedupes by fingerprint, not by title. */
export function fingerprintMarker(fingerprint: string): string {
  return `<!-- nano-friction-fingerprint: ${fingerprint} -->`;
}

/** The hidden per-sweep marker every issue / recurrence comment a sweep posts carries (issue #1077).
 *  A replayed `pr.friction-file` job (same sweep key) reconciles against it before posting, so a
 *  retry after a partial write never re-posts the same issue or comment. */
export function sweepMarker(sweepKey: string): string {
  return `<!-- nano-friction-sweep: ${sweepKey.replace(/[^A-Za-z0-9_.:-]/g, "")} -->`;
}

/** The redaction-proof dedupe marker: the sha256 of the UNREDACTED fingerprint, written outside the
 *  redacted body so a replay (whose kept findings were redacted) still finds the issue (issue #1078). */
export function fingerprintShaMarker(sha: string): string {
  return `<!-- nano-friction-fingerprint-sha: ${sha} -->`;
}

/** Parse the {@link fingerprintShaMarker} digest out of an issue body (`null` when absent). */
export function parseFingerprintShaMarker(body: string): string | null {
  const m = /<!-- nano-friction-fingerprint-sha: ([0-9a-f]{64}) -->/.exec(body);
  return m ? (m[1] ?? null) : null;
}

/** Parse the fingerprint marker out of a filed finding's body (`null` when absent). */
export function parseFingerprintMarker(body: string): string | null {
  const m = /<!-- nano-friction-fingerprint: ([a-z0-9][a-z0-9-]*) -->/.exec(body);
  return m ? (m[1] ?? null) : null;
}

/** Canonicalise an analyst-supplied fingerprint to a stable slug. */
export function canonicalFingerprint(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

// ── Collect ──────────────────────────────────────────────────────────────────────────────────────

export interface CollectDeps {
  data: DataLayer;
  engine: EngineClient;
  /** The sweep's process-instance key — the idempotency key for a retried collect job. */
  sweepKey: string;
  now: Date;
  config: FrictionConfig;
  /** Best-effort read of the open findings (for the analyst's dedupe context). */
  github?: FrictionGithub;
  /** Base for per-run links (`NANO_WORKFORCE_BASE_URL`). */
  baseUrl: string;
  log?: { warn(msg: string, meta?: Record<string, unknown>): void; info?(msg: string, meta?: Record<string, unknown>): void };
  /** Per-sweep history byte cap (default {@link HISTORY_SWEEP_BYTE_CAP}). */
  historyByteCap?: number;
  /** Clock read at COMMIT time for the lease-expiry fence (default `() => new Date()`). `now` is the
   *  sweep's start instant; a collect that outlives its lease must be judged against the commit-time
   *  clock, not the captured start, or an expired-but-not-yet-taken-over lease still writes. */
  clock?: () => Date;
  /** Fencing token (issue #1075): the lease holder this collect runs under — the sweep's
   *  process-instance key. When set, the commit transaction re-checks INSIDE the transaction that
   *  this holder still holds the unexpired singleton lease, and persists nothing (`superseded`)
   *  otherwise, so a sweep whose lease expired and was taken over can never write shared state
   *  (watermark, swept-run ledger, signals) after its successor acquired it. */
  fence?: string;
}

export interface CollectResult {
  /** `collected` (signals found), `noop` (nothing new in the window), or `superseded` (a concurrent
   *  sweep won the watermark CAS — nothing persisted). */
  status: "collected" | "noop" | "superseded";
  windowStart: string;
  windowEnd: string;
  runsSwept: number;
  signalCount: number;
  digest: string;
  openFindings: string[];
  /** The fresh window start (the prior watermark) — `windowStart` is the analysis start (issue #1831). */
  freshStart?: string;
  /** The oldest carried/stranded signal this sweep adopted, or null when it adopted none (issue #1831). */
  carriedFrom?: string | null;
  /** Carried signals aged out by this sweep ({@link CARRY_MAX_AGE_MS}). */
  carryExpired?: number;
  /** Issue #2030: the range this sweep skipped because the backlog exceeded the lag bound. */
  skipped?: { from: string; to: string } | null;
}

/** A BROWSER-facing link to a run: the Cockpit page focused on the owning process instance. Never the
 *  protected history JSON endpoint, which 401s on navigation when a hook secret is configured. */
/** The ONE canonical Cockpit link: the app SHELL's hash route (`/#/cockpit/<process>[/agent/<agent>]`),
 *  app-relative so it survives a gateway prefix. Never `/app/pages/cockpit` — that is Urban's JSON
 *  page-schema endpoint, so a link to it shows JSON instead of opening the Cockpit. */
export function cockpitShellPath(processInstanceKey: string, agentInstanceKey?: string | null): string {
  const base = `/#/cockpit/${encodeURIComponent(processInstanceKey)}`;
  return agentInstanceKey ? `${base}/agent/${encodeURIComponent(agentInstanceKey)}` : base;
}

export function cockpitUrlFor(baseUrl: string, processInstanceKey: string): string {
  return `${baseUrl}${cockpitShellPath(processInstanceKey)}`;
}

/** The ONE canonical run identity every signal source counts distinct runs by: the owning process
 *  instance (`pi:<key>`), falling back to the source record's own key only when none is known. */
export function canonicalRunKey(processInstanceKey: string | number | null | undefined, fallback: string): string {
  const k = processInstanceKey == null ? "" : String(processInstanceKey).trim();
  return k ? `pi:${k}` : fallback;
}

function countByKind(signals: readonly FrictionSignal[]): Record<SignalKind, number> {
  const out = Object.fromEntries(SIGNAL_KINDS.map((k) => [k, 0]));
  for (const s of signals) out[s.kind] = (out[s.kind] ?? 0) + 1;
  // biome-ignore lint/plugin: Object.fromEntries widens the literal key set; every SignalKind is seeded above
  return out as Record<SignalKind, number>;
}

interface RunSummary {
  runKey: string;
  /** Internal: ids of this run's signals (for the post-dedup recount); not rendered. */
  signalIds?: Set<string>;
  /** Internal: read only through the overlap before the watermark. */
  overlapOnly?: boolean;
  elementId: string;
  tokens: number;
  turns: number;
  signals: number;
}

/** Build the bounded, redacted digest the analyst reads: per-kind counts, signals grouped by
 *  fingerprint (occurrences, distinct runs, a few excerpts + run links), then per-run summaries. Over
 *  `maxChars` it first drops to one excerpt per group, then truncates. */
export function buildDigest(
  window: { start: string; end: string; fresh?: string | null },
  signals: readonly FrictionSignal[],
  runs: readonly RunSummary[],
  maxChars: number,
  priority?: ReadonlySet<string>,
): string {
  const render = (excerptsPerGroup: number): string => {
    const counts = countByKind(signals);
    const lines: string[] = [
      `# Friction digest ${sweepWindowLabel(window)}`,
      "",
      `Runs swept: ${runs.length}. Signals: ${signals.length}.`,
      `Counts: ${SIGNAL_KINDS.map((k) => `${k}=${counts[k]}`).join(", ")}`,
      "",
      "## Signal groups (kind · fingerprint · occurrences · distinct runs)",
    ];
    const groups = new Map<string, FrictionSignal[]>();
    for (const s of signals) {
      const key = `${s.kind}\u0000${s.fingerprint}`;
      const g = groups.get(key) ?? [];
      g.push(s);
      groups.set(key, g);
    }
    // Priority groups (adopted stranded work, issue #1623 review) render FIRST, so truncation drops
    // fresh groups — which stay recorded in this sweep — before the stranded work it adopts.
    const isPriority = (g: FrictionSignal[]): number => (priority && g.some((s) => priority.has(s.id)) ? 1 : 0);
    const ordered = [...groups.values()].sort((a, b) => isPriority(b) - isPriority(a) || b.length - a.length);
    for (const g of ordered) {
      const head = g[0];
      if (!head) continue;
      const distinct = new Set(g.map((s) => s.runKey)).size;
      lines.push("", `${groupHeader(head)} · ${g.length}× · ${distinct} run(s)`);
      for (const s of g.slice(0, excerptsPerGroup)) {
        lines.push(oneLine(`- run ${s.runKey}${s.runUrl ? ` (${s.runUrl})` : ""}: ${s.excerpt}`));
      }
    }
    if (runs.length > 0) {
      lines.push("", "## Runs (agent instance · element · turns · tokens · signals)");
      for (const r of runs) lines.push(`- ${r.runKey} · ${r.elementId} · ${r.turns} · ${r.tokens} · ${r.signals}`);
    }
    return lines.join("\n");
  };
  let digest = redact(render(3));
  if (digest.length > maxChars) digest = redact(render(1));
  if (digest.length > maxChars) {
    // Progress guarantee (issue #1623 review): the cut never lands inside the FIRST group (the
    // priority/stranded one), even when that group alone exceeds the budget — otherwise an oversized
    // stranded group is held on every collect and its source never leaves `unanalysed`.
    const firstHeader = digest.indexOf("\n### ");
    const headingEnd = firstHeader < 0 ? -1 : digest.indexOf("\n", firstHeader + 1);
    const excerptEnd = headingEnd < 0 ? -1 : digest.indexOf("\n", headingEnd + 1);
    // The first group's excerpt line ending at EOF (one oversized group, no run summaries) makes the
    // whole digest that group: return it uncut rather than cutting INSIDE it (floor 0 would hold it forever).
    const floor = firstHeader < 0 ? 0 : excerptEnd < 0 ? digest.length : excerptEnd + 1;
    if (floor >= digest.length) return digest;
    digest = `${digest.slice(0, Math.max(floor, maxChars - 32))}${TRUNCATION_SUFFIX}`;
  }
  return digest;
}

/** Collapse every whitespace run (embedded newlines included) to one space, so a rendered digest line
 *  can never span lines and fool the line-based completeness check in {@link digestOmittedIds}. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ");
}

/** The marker {@link buildDigest} appends when it cuts the digest. */
const TRUNCATION_SUFFIX = "\n…[digest truncated]";

/** Whether {@link buildDigest} would truncate (omit signal groups/runs) for these inputs. */
export function digestTruncates(
  window: { start: string; end: string },
  signals: readonly FrictionSignal[],
  runs: readonly RunSummary[],
  maxChars: number,
): boolean {
  return buildDigest(window, signals, runs, maxChars).endsWith(TRUNCATION_SUFFIX);
}

/** The header {@link buildDigest} renders for a signal's group. */
function groupHeader(s: FrictionSignal): string {
  return oneLine(`### ${s.kind} · \`${s.fingerprint}\``);
}

/**
 * Ids of `signals` whose group {@link buildDigest} (with the same `priority`) does NOT fully render —
 * i.e. the analyst would never see them (issue #1623 review: adopted stranded work must not be hidden).
 */
export function digestOmittedIds(
  window: { start: string; end: string; fresh?: string | null },
  signals: readonly FrictionSignal[],
  runs: readonly RunSummary[],
  maxChars: number,
  priority?: ReadonlySet<string>,
): Set<string> {
  const rendered = buildDigest(window, signals, runs, maxChars, priority);
  // Only the text BEFORE the appended truncation suffix was rendered: the suffix's own leading newline
  // must never count as terminating a cut group (issue #1623 review).
  const cut = rendered.endsWith(TRUNCATION_SUFFIX);
  const digest = cut ? rendered.slice(0, -TRUNCATION_SUFFIX.length) : rendered;
  const shown = (s: FrictionSignal): boolean => {
    const header = redact(groupHeader(s));
    // Match the heading only at the START of a line (issue #1623 review): an earlier group's excerpt
    // that merely CONTAINS this heading's text must never make an omitted group count as shown.
    const prefix = `${header} · `;
    const at = digest.startsWith(prefix) ? 0 : (() => {
      const i = digest.indexOf(`\n${prefix}`);
      return i < 0 ? -1 : i + 1;
    })();
    if (at < 0) return false;
    if (!cut) return true;
    // A group is shown only when it is COMPLETE in the rendered text: its heading line AND its first
    // excerpt line both end with a newline before the cut (a group ends at the blank line before the next).
    const headingEnd = digest.indexOf("\n", at);
    return headingEnd >= 0 && digest.indexOf("\n", headingEnd + 1) >= 0;
  };
  return new Set(signals.filter((s) => !shown(s)).map((s) => s.id));
}

/** Render the open friction issues as the analyst's dedupe context (`#N [fingerprint] title`). */
function openFindingLines(issues: readonly FrictionIssue[]): string[] {
  return issues.map((i) => `#${i.number} [${parseFingerprintMarker(i.body) ?? "no-fingerprint"}] ${i.title}`);
}

/** `searchJobs`/`searchIncidents` still read ONE server page (the Urban adapter pages only the
 *  agent-instance/history searches so far). A result that fills a page may have been truncated:
 *  say so loudly (follow-up #1460). Agent instances are read per window — see {@link listWindowAgentInstances}. */
export const ENGINE_DEFAULT_PAGE_SIZE = 100;
function warnIfFullPage(log: CollectDeps["log"], what: string, n: number): void {
  if (n >= ENGINE_DEFAULT_PAGE_SIZE) {
    log?.warn(`friction collect: ${what} search returned a full page (${n}); results beyond it may be omitted`, { what, count: n });
  }
}

/** Agent-run `keys` already fully read by an earlier sweep (`friction_swept_runs`), mapped to the
 *  run instant they were read at. A run whose CURRENT instant differs has gained history since. */
export function sweptRunKeys(data: DataLayer, keys: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const db = data.source().db;
  for (let i = 0; i < keys.length; i += 500) {
    const chunk = keys.slice(i, i + 500);
    const rows = db.all<{ run_key: string; run_instant: string }>(
      `SELECT run_key, run_instant FROM friction_swept_runs WHERE run_key IN (${chunk.map(() => "?").join(", ")})`,
      chunk,
    );
    for (const r of rows) out.set(r.run_key, r.run_instant);
  }
  return out;
}

/** The subset of `ids` already persisted in `friction_signals` (by any earlier sweep). */
export function recordedSignalIds(data: DataLayer, ids: readonly string[]): Set<string> {
  const out = new Set<string>();
  const db = data.source().db;
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const marks = chunk.map(() => "?").join(", ");
    // Aged-out ids (issue #1831) stay fenced via their tombstone, so a still-listed record is never re-collected.
    const rows = db.all<{ id: string }>(`SELECT id FROM friction_signals WHERE id IN (${marks}) UNION SELECT id FROM friction_expired_signals WHERE id IN (${marks})`, [...chunk, ...chunk]);
    for (const r of rows) out.add(r.id);
  }
  return out;
}

/** Collect one sweep window. Idempotent: a retried job with the same `sweepKey` returns the stored
 *  result without re-reading; a failure before the commit leaves the watermark untouched (the window
 *  is re-swept next time); a concurrent sweep that loses the watermark CAS persists nothing. */
/** Page size for the agent-instance read. */
export const AGENT_INSTANCE_PAGE_SIZE = 100;

/** Hard ceiling on agent-instance pages one collect may read (issue #1491). A window holding more
 *  runs than this is read oldest-first up to the ceiling and the watermark is clamped to the last
 *  listed run, so the rest is swept next time — a collect can never walk the engine's whole history. */
export const AGENT_INSTANCE_MAX_PAGES = 20;
/** Issue #1831: while the watermark lags `now` by more than the sweep interval plus this, the sweep is BACKLOGGED and reads
 *  {@link BACKLOG_PAGE_MULTIPLIER}× the page budget so it catches up faster than real time; once
 *  caught up it returns to {@link AGENT_INSTANCE_MAX_PAGES}. */
export const BACKLOG_LAG_MS = 6 * 60 * 60 * 1000;
export const BACKLOG_PAGE_MULTIPLIER = 4;
/** Issue #2030: while still backlogged after a sweep, the poller starts the next one this soon
 *  instead of waiting a whole `NANO_FRICTION_INTERVAL`. */
export const BACKLOG_RESWEEP_MS = 10 * 60 * 1000;
/** Issue #1831: a carried/stranded signal older than this (by `occurred_at`, else its sweep's window
 *  start) is AGED OUT instead of re-carried, so the `#carry` chain drains and the analysis start
 *  advances. What was dropped is recorded on the sweep row (`carry_expired*`), collapsed per group. */
export const CARRY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Issue #1837: how long an aged-out tombstone (`friction_expired_signals`) is retained. Older rows are
 *  pruned in the collect transaction — EXCEPT any whose `occurred_at` is after the earliest deploy of a
 *  still-watched fix (pending/verified), which the regression check may still need. */
export const FRICTION_EXPIRED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** SQL (one param: the retention horizon) pruning tombstones past retention and outside every watched
 *  fix's regression look-back (`occurred_at > deployed_at`). */
export const PRUNE_EXPIRED_SIGNALS =
  "DELETE FROM friction_expired_signals WHERE expired_at <= ? AND (occurred_at IS NULL OR NOT EXISTS (SELECT 1 FROM friction_fixes f WHERE f.status IN ('pending', 'verified') AND friction_expired_signals.occurred_at > f.deployed_at))";

/** Pure: the page budget for the new-region listing — enlarged while the watermark lags (#1831). */
export function newRegionMaxPages(priorWatermark: string | null, now: Date, intervalMs: number = frictionIntervalMs()): number {
  return newRegionBudget(priorWatermark, now, intervalMs).maxPages;
}

/** Pure: whether the sweep is backlogged — the watermark lags `now` by more than one interval plus
 *  {@link BACKLOG_LAG_MS} (#1831). Relative to the cadence: at the default 12h interval every sweep
 *  sees ~12h of lag, which is normal. */
export function isFrictionBacklogged(priorWatermark: string | null, now: Date, intervalMs: number = frictionIntervalMs()): boolean {
  const lag = frictionLagMs(priorWatermark, now);
  return lag !== null && lag > intervalMs + BACKLOG_LAG_MS;
}

/** Pure: the page AND byte budget for the new-region listing. Issue #1952: a backlogged sweep scales
 *  BOTH ceilings by {@link BACKLOG_PAGE_MULTIPLIER} — scaling only pages left the byte cap binding
 *  (~30 KB summaries fill 32 MiB in ~11 pages), so the sweep never caught up. */
export function newRegionBudget(
  priorWatermark: string | null,
  now: Date,
  intervalMs: number = frictionIntervalMs(),
  historyByteCap: number = HISTORY_SWEEP_BYTE_CAP,
): { maxPages: number; maxBytes: number; historyBytes: number } {
  // Issue #2030: the history byte cap scales too, or it becomes the binding limit once pages do.
  const factor = isFrictionBacklogged(priorWatermark, now, intervalMs) ? BACKLOG_PAGE_MULTIPLIER : 1;
  return { maxPages: AGENT_INSTANCE_MAX_PAGES * factor, maxBytes: AGENT_INSTANCE_BYTE_CAP * factor, historyBytes: historyByteCap * factor };
}

/** Pure: how far the sweep watermark trails `now` (ms, never negative), or null before the first sweep. */
export function frictionLagMs(watermark: string | null, now: Date): number | null {
  if (watermark === null) return null;
  const at = Date.parse(watermark);
  return Number.isFinite(at) ? Math.max(0, now.getTime() - at) : null;
}

/** Pure: split stranded signals into those still young enough to carry and those aged out (#1831).
 *  A signal's age is its `occurredAt`, else its `firstSeenAt` (when it was first collected), else
 *  `fallbackStart` (its sweep's window start). */
export function splitExpiredCarry(
  signals: readonly FrictionSignal[],
  fallbackStart: string,
  cutoffIso: string,
): { kept: FrictionSignal[]; expired: FrictionSignal[] } {
  const kept: FrictionSignal[] = [];
  const expired: FrictionSignal[] = [];
  const cutoff = Date.parse(cutoffIso);
  for (const s of signals) {
    const at = Date.parse(s.occurredAt ?? s.firstSeenAt ?? fallbackStart);
    (Number.isFinite(at) && at < cutoff ? expired : kept).push(s);
  }
  return { kept, expired };
}

/** Pure: aged-out signals collapsed to one `N× kind · fingerprint` line per group, largest first. */
export function collapseExpired(expired: readonly FrictionSignal[]): string {
  const groups = new Map<string, { head: FrictionSignal; n: number }>();
  for (const s of expired) {
    const key = `${s.kind}\u0000${s.fingerprint}`;
    const g = groups.get(key);
    if (g) g.n++;
    else groups.set(key, { head: s, n: 1 });
  }
  return [...groups.values()]
    .sort((a, b) => b.n - a.n)
    .map((g) => `${g.n}× ${groupHeader(g.head)}`)
    .join("\n");
}

/** Pure: the ONE wording of a sweep's window (#1831) — the fresh window and, when the analysis reached
 *  back to carried work, where that carried work starts. */
export function sweepWindowLabel(w: { start: string; end: string; fresh?: string | null }): string {
  return w.fresh && w.fresh !== w.start ? `new window ${w.fresh} → ${w.end}; carried from ${w.start}` : `${w.start} → ${w.end}`;
}

/** Hard ceiling on agent-instance summary bytes one collect may read (issue #1491). It is a
 *  stop-after-threshold bound charged per whole response envelope (items + cursor/metadata): the
 *  page that crosses it is read in full, so a listing may overshoot it by at most one page (#1585). */
export const AGENT_INSTANCE_BYTE_CAP = 32 * 1024 * 1024;
/** Page ceiling for the late-visible overlap listing behind the watermark (budgeted apart from the
 *  new region so already-swept overlap rows can never starve forward progress — #1499 review). */
export const AGENT_INSTANCE_OVERLAP_MAX_PAGES = 5;
/** The result of {@link listWindowAgentInstances}. */
export interface WindowAgentInstances {
  runs: AgentInstanceSummary[];
  /** Pages requested from the engine. */
  pages: number;
  /** Bytes read: the engine's transport-measured `responseBytes` per page (wire size, SDK retries
   *  included — #1536) when the client measures it, else the JSON size of each WHOLE response
   *  envelope (items + page cursor/metadata), e.g. for in-memory/testkit clients. */
  bytes: number;
  /** True when the page/byte ceiling stopped the read before the window was exhausted: runs after
   *  `lastInstant` may be unread. */
  truncated: boolean;
  /** The newest in-window run instant read (null when none). */
  lastInstant: string | null;
  /** True when the listing was truncated while every in-window row read shares ONE timestamp: a
   *  tie at least as large as the ceiling. Every page is charged against the budget (#1499 review,
   *  operator decision), so such a tie cannot be paged past without a durable cursor (out of scope);
   *  the caller logs it loudly so an operator sees the stall. */
  tieStall: boolean;
  /** Cursor to resume a truncated listing of the SAME window from (null when complete). */
  resumeAfter: string | null;
}

/** The agent instances whose run instant falls in `(readStart, windowEnd]` — ONLY that window, never
 *  the engine's whole history (issue #1491: an unfiltered walk of ~22k instances at ~20 KB each pinned
 *  the gateway). The window is a SERVER-SIDE `lastUpdatedDate` filter, sorted oldest-first, read
 *  through the paged seam with a hard page and byte ceiling. Paging also stops as soon as a page
 *  reaches past `windowEnd`, so an engine that ignores the filter is still bounded. De-duplicated by
 *  `agentInstanceKey` so a page-boundary overlap never double-counts. */
export async function listWindowAgentInstances(
  engine: Pick<EngineClient, "searchAgentInstancesPage">,
  window: { readStart: string; windowEnd: string },
  limits: { maxPages?: number; maxBytes?: number; startAfter?: string } = {},
): Promise<WindowAgentInstances> {
  const endMs = Date.parse(window.windowEnd);
  let lastInstant: string | null = null;
  let firstInstant: string | null = null;
  const read = await readPaged<AgentInstanceSummary>({
    fetchPage: (after) =>
      engine.searchAgentInstancesPage({
        filter: { lastUpdatedDate: { $gt: window.readStart, $lte: window.windowEnd } },
        sort: [{ field: "lastUpdatedDate", order: "ASC" }],
        page: after === undefined ? { limit: AGENT_INSTANCE_PAGE_SIZE } : { limit: AGENT_INSTANCE_PAGE_SIZE, after },
      }),
    key: (run) => run.agentInstanceKey,
    // EVERY page read is charged against the page and byte budget, already-swept or not: the engine
    // read is the cost this ceiling bounds (#1499 review).
    budget: readBudget({ bytes: limits.maxBytes ?? AGENT_INSTANCE_BYTE_CAP, pages: limits.maxPages ?? AGENT_INSTANCE_MAX_PAGES }),
    charge: "page",
    onDuplicate: "replace",
    ...(limits.startAfter === undefined ? {} : { startAfter: limits.startAfter }),
    classify: (run) => {
      const instant = runInstant(run);
      const past = instant !== null && Date.parse(instant) > endMs;
      if (!inWindow(instant, window.readStart, window.windowEnd)) return past ? "stop" : "skip";
      if (instant !== null && firstInstant === null) firstInstant = instant;
      if (instant !== null && (lastInstant === null || Date.parse(instant) > Date.parse(lastInstant))) lastInstant = instant;
      return "keep";
    },
  });
  const { pages, bytes } = read;
  const truncated = read.stop === "budget";
  const runs = read.items;
  const tieStall = truncated && firstInstant !== null && lastInstant !== null && Date.parse(firstInstant) === Date.parse(lastInstant);
  const resumeAfter = truncated ? (read.resumeAfter ?? null) : null;
  return { runs, pages, bytes, truncated, lastInstant, tieStall, resumeAfter };
}

/** In-progress collects, scoped per data layer then by sweep key (issue #1536) — the durable sweep
 *  row is per database, so two app instances in one process never share a claim. A re-activated collect job (e.g. its lease timed
 *  out while the first attempt is still reading) joins the in-flight attempt and replays its result
 *  instead of re-reading the window. Released when the attempt settles, so a failure is retried. */
const inFlightByData = new WeakMap<DataLayer, Map<string, Promise<CollectResult>>>();

export function collectFriction(deps: CollectDeps): Promise<CollectResult> {
  let inFlightCollects = inFlightByData.get(deps.data);
  if (!inFlightCollects) {
    inFlightCollects = new Map();
    inFlightByData.set(deps.data, inFlightCollects);
  }
  const claims = inFlightCollects;
  const running = inFlightCollects.get(deps.sweepKey);
  if (running) {
    deps.log?.info?.("friction collect: sweep already in progress — waiting for it instead of re-reading", { sweepKey: deps.sweepKey });
    return running;
  }
  const attempt = collectFrictionOnce(deps).finally(() => {
    if (claims.get(deps.sweepKey) === attempt) claims.delete(deps.sweepKey);
  });
  inFlightCollects.set(deps.sweepKey, attempt);
  return attempt;
}

/** Sweeps whose analysis never finished (issue #1623), excluding `sweepKey` itself: released
 *  `unanalysed` (the analyst SLA elapsed), or still `collected` but INACTIVE — no unexpired lease held
 *  by it at `nowIso` (released before the `unanalysed` marker existed, or its lease expired before
 *  its release step ran). A `collected` sweep still holding the lease is a live analyst: never adopted,
 *  and with no lease row at all (no sweep ever leased) liveness is unknown, so nothing `collected` is. */
export function strandedSweeps(data: DataLayer, sweepKey: string, nowIso: string): FrictionSweepRow[] {
  const db = data.source().db;
  return strandedRows((sql, params) => db.all<FrictionSweepRow>(sql, params), sweepKey, nowIso);
}

/** The ONE stranded-sweep query, shared by the read and the in-commit revalidation. */
function strandedRows(query: (sql: string, params: unknown[]) => FrictionSweepRow[], sweepKey: string, nowIso: string): FrictionSweepRow[] {
  return query(
      `SELECT * FROM friction_sweeps WHERE sweep_key <> ? AND (status = 'unanalysed' OR (status = 'collected'
         AND EXISTS (SELECT 1 FROM friction_sweep_lock l WHERE l.id = ? AND (l.holder IS NULL OR l.holder <> friction_sweeps.sweep_key OR l.expires_at <= ?))))
       ORDER BY created_at, sweep_key`,
      [sweepKey, LEASE_ID, nowIso],
    );
}

function strandedSignals(data: DataLayer, sweepKeys: readonly string[]): FrictionSignal[] {
  const rows = data
    .source()
    .db.all<{ id: string; kind: SignalKind; run_key: string; run_url: string | null; fingerprint: string; excerpt: string; occurred_at: string | null; created_at: string | null }>(
      `SELECT id, kind, run_key, run_url, fingerprint, excerpt, occurred_at, created_at FROM friction_signals WHERE sweep_key IN (${sweepKeys.map(() => "?").join(",")}) ORDER BY id`,
      [...sweepKeys],
    );
  return rows.map((r) => ({ id: r.id, kind: r.kind, runKey: r.run_key, runUrl: r.run_url, fingerprint: r.fingerprint, excerpt: r.excerpt, occurredAt: r.occurred_at, firstSeenAt: r.created_at }));
}

async function collectFrictionOnce(deps: CollectDeps): Promise<CollectResult> {
  const { data, engine, sweepKey, config } = deps;
  const existing = await frictionSweeps(data).get(sweepKey);
  if (existing) {
    return {
      // An outage-only collection stored signals but an empty digest: replay it as a noop too.
      status: existing.signal_count > 0 && (existing.digest ?? "") !== "" ? "collected" : "noop",
      windowStart: existing.window_start,
      windowEnd: existing.window_end,
      runsSwept: existing.runs_swept,
      signalCount: existing.signal_count,
      digest: existing.digest ?? "",
      openFindings: [],
    };
  }
  const priorWatermark = readWatermark(data);
  const intervalMs = frictionIntervalMs();
  // Issue #2030: a watermark lagging past the bound skips forward (recorded on the sweep row) so the
  // sweep analyses recent work instead of chasing a backlog it can never drain.
  const skipped = lagSkipRange(priorWatermark, deps.now, intervalMs);
  if (skipped) deps.log?.warn("friction collect: backlog exceeded the lag bound — skipping forward", { from: skipped.from, to: skipped.to });
  const effectiveWatermark = skipped ? skipped.to : priorWatermark;
  let windowEnd = deps.now.toISOString();
  const windowStart = effectiveWatermark ?? new Date(deps.now.getTime() - FIRST_SWEEP_LOOKBACK_MS).toISOString();
  // The READ window reaches SWEEP_OVERLAP_MS behind the watermark (late-visible completions).
  const readStart = effectiveWatermark === null ? windowStart : new Date(Date.parse(effectiveWatermark) - SWEEP_OVERLAP_MS).toISOString();

  // ── Read (no writes yet: any throw here leaves the watermark where it was). ──
  const signals: FrictionSignal[] = [];
  const runs: RunSummary[] = [];
  const regionBudget = newRegionBudget(effectiveWatermark, deps.now, intervalMs, deps.historyByteCap ?? HISTORY_SWEEP_BYTE_CAP);
  const budget = historyBudget(regionBudget.historyBytes);
  // Two separately-budgeted listings (#1499 review): the NEW region (watermark, windowEnd] and the
  // late-visible OVERLAP (readStart, watermark]. Already-swept overlap rows can never consume the new
  // region's page budget, so a window over the ceiling always makes forward progress next sweep.
  // Issue #1831: a backlogged sweep reads a larger page budget so it catches up faster than real time.
  const listed = await listWindowAgentInstances(engine, { readStart: windowStart, windowEnd }, { maxPages: regionBudget.maxPages, maxBytes: regionBudget.maxBytes });
  const overlap =
    readStart === windowStart
      ? null
      : await listWindowAgentInstances(engine, { readStart, windowEnd: windowStart }, { maxPages: AGENT_INSTANCE_OVERLAP_MAX_PAGES });
  deps.log?.info?.("friction collect: agent instances read", {
    pages: listed.pages + (overlap?.pages ?? 0),
    bytes: listed.bytes + (overlap?.bytes ?? 0),
    runs: listed.runs.length + (overlap?.runs.length ?? 0),
    truncated: listed.truncated,
  });
  if (listed.truncated) {
    deps.log?.warn("friction collect: agent-instance page/byte ceiling reached — later runs swept next time", {
      pages: listed.pages,
      bytes: listed.bytes,
      lastInstant: listed.lastInstant,
    });
  }
  for (const [region, l] of [["new", listed], ["overlap", overlap]] as const) {
    if (!l?.tieStall) continue;
    // Loud by design (#1499 operator decision): a single-timestamp tie at least as large as the page
    // ceiling cannot be paged past without a durable cursor, which is out of scope. Every page is
    // still charged against the budget, so the cost stays bounded; this flags the stall.
    deps.log?.warn("friction collect: STALLED — a timestamp tie fills the whole page ceiling; runs past it are not swept until it clears", {
      region,
      tieInstant: l.lastInstant,
      pages: l.pages,
      runs: l.runs.length,
    });
  }
  if (overlap?.truncated) {
    deps.log?.warn("friction collect: overlap listing ceiling reached — some late-visible runs may be missed", {
      pages: overlap.pages,
      lastInstant: overlap.lastInstant,
    });
  }
  const allRuns = [...new Map([...(overlap?.runs ?? []), ...listed.runs].map((r) => [r.agentInstanceKey, r])).values()];
  // Read every run in (readStart, windowEnd] that the per-run ledger (`friction_swept_runs`) does not
  // already hold, OLDEST-FIRST. Already-swept runs cost no budget (no overlap starvation), and a
  // late-visible overlap run or a timestamp tie left unread by the byte cap stays a candidate: it is
  // never recorded in the ledger, and the watermark never advances past it (#1098 review).
  const swept = sweptRunKeys(data, allRuns.map((r) => r.agentInstanceKey));
  const byInstant = (a: AgentInstanceSummary, b: AgentInstanceSummary) =>
    Date.parse(runInstant(a) ?? "") - Date.parse(runInstant(b) ?? "");
  // Issue #1382: each run's own START instant (engine creationDate), canonicalised for SQL ordering.
  const startedAt = new Map(allRuns.map((r) => [r.agentInstanceKey, isoOrNull(r.creationDate ?? null)]));
  const candidates = allRuns
    // Skip a ledgered run only while its instant is unchanged: an active run that gained history
    // since it was swept is re-read (earlier signals are deduped by id below) — #1098 review.
    .filter((run) => swept.get(run.agentInstanceKey) !== (runInstant(run) ?? windowEnd) && inWindow(runInstant(run), readStart, windowEnd))
    .sort(byInstant);
  // `truncated`: the history was cut by the byte cap, so the run is ledgered (never re-read) but does
  // NOT count as a clean run toward fix verification — an unread covered error could hide beyond the cap.
  const fullyRead: { key: string; instant: string; truncated?: boolean }[] = [];
  let firstUnread: string | null = null;
  for (const [i, run] of candidates.entries()) {
    const instant = runInstant(run) ?? windowEnd;
    const history = await fetchRunHistory(engine, run.agentInstanceKey, budget);
    if (budget.exhausted) {
      if (fullyRead.length === 0) {
        // Degenerate: the oldest unswept run alone exceeds the cap. Leaving it unread would wedge every
        // future sweep on it, so keep its truncated signals and record it as swept.
        deps.log?.warn("friction collect: a single run's history exceeds the byte cap — collected truncated", {
          run: run.agentInstanceKey,
        });
        pushRun(run, instant, history);
        fullyRead.push({ key: run.agentInstanceKey, instant, truncated: true });
        // Every LATER candidate is still unread: clamp the watermark to the next one so it is never
        // skipped past (#1098 adversarial review).
        const next = candidates[i + 1];
        if (next) firstUnread = runInstant(next) ?? windowEnd;
      } else {
        // Drop the partial read; this run and every later one stay unread for the next sweep.
        firstUnread = instant;
      }
      break;
    }
    pushRun(run, instant, history);
    fullyRead.push({ key: run.agentInstanceKey, instant });
  }
  if (listed.truncated) {
    // The listing ceiling left runs after (and possibly AT — a page can split a timestamp tie) the
    // last listed instant unread: clamp strictly before it so the tie is re-listed next sweep (the
    // ledger skips the already-swept ones). Degenerate: a single instant filling the whole ceiling
    // can only progress by passing it.
    let ceiling = listed.lastInstant === null ? windowStart : listed.lastInstant;
    if (listed.lastInstant !== null && Date.parse(listed.lastInstant) - 1 <= Date.parse(windowStart)) {
      deps.log?.warn("friction collect: one instant fills the listing ceiling — advancing past it", { lastInstant: listed.lastInstant });
      ceiling = new Date(Date.parse(listed.lastInstant) + 1).toISOString();
    }
    if (firstUnread === null || Date.parse(ceiling) < Date.parse(firstUnread)) firstUnread = ceiling;
  }
  if (firstUnread !== null) {
    // Never advance past an unread run (but never rewind below the prior watermark either: the
    // ledger, not the watermark, carries progress through timestamp ties and overlap runs).
    const clamped = Date.parse(firstUnread) - 1;
    windowEnd = new Date(Math.max(Date.parse(windowStart), Math.min(Date.parse(windowEnd), clamped))).toISOString();
  }
  function pushRun(run: AgentInstanceSummary, instant: string | null, history: AgentHistoryRecord[]): void {
    const ex = extractRunSignals(run.agentInstanceKey, cockpitUrlFor(deps.baseUrl, run.processInstanceKey), history);
    const metricTokens = run.metrics ? run.metrics.inputTokens + run.metrics.outputTokens : 0;
    // Count runs by the CANONICAL run identity (the owning process instance) shared with failed-job and
    // incident signals; the signal id keeps the source-record key for dedup (issue #1074 review).
    const canonical = canonicalRunKey(run.processInstanceKey, run.agentInstanceKey);
    const runSignals = ex.signals.map((s) => ({ ...s, runKey: canonical }));
    signals.push(...runSignals);
    runs.push({
      overlapOnly: !inWindow(instant, windowStart, windowEnd),
      signalIds: new Set(runSignals.map((s) => s.id)),
      runKey: run.agentInstanceKey,
      elementId: run.elementId ?? "?",
      tokens: ex.tokens || metricTokens,
      turns: ex.turns,
      signals: ex.signals.length,
    });
  }
  if (firstUnread !== null) {
    deps.log?.warn("friction collect: history byte cap reached — unread runs re-swept next time", {
      cap: regionBudget.historyBytes,
      windowEnd,
    });
  }
  // Engine-wide records carry no timestamp, so they are windowed by "not yet recorded" — the stable
  // signal id is the fence that stops a still-listed job/incident from being counted twice.
  const seen = new Set(
    data.source().db.all<{ id: string }>("SELECT id FROM friction_signals WHERE kind IN ('failed_job','incident') UNION SELECT id FROM friction_expired_signals WHERE kind IN ('failed_job','incident')").map((r) => r.id),
  );
  for (const state of ["FAILED", "TIMED_OUT"]) {
    const jobs = await engine.searchJobs({ state });
    warnIfFullPage(deps.log, `jobs (${state})`, jobs.length);
    for (const job of jobs) {
      const id = `failed_job:${job.jobKey}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const what = state === "TIMED_OUT" ? "lease expired (job timed out)" : `job failed (retries left: ${job.retries ?? "?"})`;
      signals.push({
        id,
        kind: "failed_job",
        runKey: canonicalRunKey(job.processInstanceKey, `job:${job.jobKey}`),
        runUrl: job.processInstanceKey ? cockpitUrlFor(deps.baseUrl, String(job.processInstanceKey)) : null,
        fingerprint: normaliseMessage(`${job.type} ${state.toLowerCase()}`),
        excerpt: redact(`${job.type} @ ${job.elementId ?? "?"} (instance ${job.processInstanceKey}): ${what}`),
        // A timed-out job's lease lapsed at its deadline; a failed job carries no time (issue #1382).
        occurredAt: state === "TIMED_OUT" ? isoOrNull(job.deadline) : null,
      });
    }
  }
  // ACTIVE *and* RESOLVED: an incident raised and resolved between two sweeps is still friction, and
  // incidents carry no timestamp to window on — the recorded-id fence (`seen`) stops a re-count.
  const incidents: Awaited<ReturnType<EngineClient["searchIncidents"]>>[number][] = [];
  for (const state of ["ACTIVE", "RESOLVED"] as const) {
    const page = await engine.searchIncidents({ state });
    warnIfFullPage(deps.log, `incidents (${state})`, page.length);
    incidents.push(...page);
  }
  for (const inc of incidents) {
    const id = `incident:${inc.incidentKey}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const msg = `${inc.errorType ?? "INCIDENT"} ${inc.errorMessage ?? ""}`;
    signals.push({
      id,
      kind: "incident",
      runKey: canonicalRunKey(inc.processInstanceKey, `incident:${inc.incidentKey}`),
      runUrl: inc.processInstanceKey ? cockpitUrlFor(deps.baseUrl, String(inc.processInstanceKey)) : null,
      fingerprint: normaliseMessage(msg),
      excerpt: redact(`${inc.elementId ?? "?"} (instance ${inc.processInstanceKey}): ${msg}`).slice(0, 400),
      occurredAt: null, // the engine reports no incident time
    });
  }
  const db = data.source().db;
  const escalationRows = [
    ...db
      .all<{ id: number; question: string | null; at: string; subject: string | null; pik: string | null }>(
        "SELECT e.id, e.question, e.asked_at AS at, e.pr_key AS subject, p.process_key AS pik FROM escalations e LEFT JOIN pull_requests p ON p.pr_key = e.pr_key WHERE e.asked_at > ? AND e.asked_at <= ?",
        [windowStart, windowEnd],
      )
      .map((r) => ({ ...r, src: "pr" })),
    ...db
      .all<{ id: number; question: string | null; at: string; subject: string | null; pik: string | null }>(
        "SELECT e.id, e.question, e.created_at AS at, e.feature_key AS subject, f.process_key AS pik FROM feature_escalations e LEFT JOIN feature_runs f ON f.feature_key = e.feature_key WHERE e.created_at > ? AND e.created_at <= ?",
        [windowStart, windowEnd],
      )
      .map((r) => ({ ...r, src: "feature" })),
  ];
  for (const e of escalationRows) {
    const q = e.question ?? "";
    signals.push({
      id: `escalation:${e.src}:${e.id}`,
      kind: "escalation",
      // The ONE canonical run identity (the subject's owning process instance), so an escalation and
      // the transcript/job/incident signals of the same execution count as ONE run (issue #1074
      // review). Fallback: the run SUBJECT (pr_key / feature_key), then the escalation's own id.
      runKey: canonicalRunKey(e.pik, e.subject ? `${e.src}:${e.subject}` : `${e.src}-escalation:${e.id}`),
      runUrl: escalationSubjectUrl(e.subject),
      fingerprint: normaliseMessage(q.split("\n")[0] ?? q),
      excerpt: redact(e.subject ? `[${e.subject}] ${q}` : q).replace(/\s+/g, " ").slice(0, 400),
      occurredAt: isoOrNull(e.at),
    });
  }

  // Agent self-reports (issue #1101), captured by the record workers with run linkage. Read through the overlap
  // like the transcripts; the recorded-id fence below drops anything an earlier sweep counted.
  signals.push(...selfReportedSignals(data, readStart, windowEnd, deps.baseUrl));

  // Drop every signal an EARLIER sweep already recorded (issue #1074 review): an agent swept while
  // IDLE re-qualifies once its parent ends and supplies `completionDate`, and its transcript signals
  // would otherwise re-enter this window's digest + counts (the INSERT OR IGNORE below only fences the
  // rows, not the aggregation). Filtering here — before buildDigest/countByKind — fences all three.
  const recorded = recordedSignalIds(data, signals.map((s) => s.id));
  if (recorded.size > 0) {
    const fresh = signals.filter((s) => !recorded.has(s.id));
    signals.length = 0;
    signals.push(...fresh);
    for (const r of runs) r.signals = fresh.filter((s) => r.signalIds?.has(s.id)).length;
  }
  // Issue #1623: resume analysis of sweeps an analyst SLA released `unanalysed` (no findings): adopt their
  // signals into this sweep (re-keyed at commit) so this sweep's analyst sees them and their
  // post-deploy recurrences stop holding fix verification pending until the next deploy.
  // A run re-read only through the overlap that yielded nothing new was already swept: drop it.
  for (let i = runs.length - 1; i >= 0; i--) if (runs[i]?.overlapOnly && runs[i]?.signals === 0) runs.splice(i, 1);

  // Outage signals are stored (below) but never shown to the analyst: its findings' evidence can then
  // only cite the same eligible (non-outage) records the filing recount uses (issue #1382 review).
  const outages = listOutages(data);
  // Adopt stranded sweeps oldest-first (issue #1623 review). The OLDEST stranded sweep is ALWAYS
  // adopted, even when fresh signals already fill the digest budget: otherwise a steady stream of
  // fresh signals starves it forever and its fixes stay pending. Each LATER stranded sweep is adopted
  // only while the digest still renders every group untruncated (an adopted sweep is marked `resumed`,
  // so an unseen group would be lost); one that would overflow is skipped (`continue`, not `break`) so
  // a smaller later sweep can still fit, and it stays stranded for the next collect — which in turn
  // always adopts the then-oldest, so every stranded sweep is adopted within a bounded number of collects.
  const stranded: FrictionSweepRow[] = [];
  const strandedIds = new Set<string>();
  // Issue #1831: carried work older than CARRY_MAX_AGE_MS is aged out, not re-carried, so the chain drains.
  const expired: FrictionSignal[] = [];
  const carryCutoff = new Date(deps.now.getTime() - CARRY_MAX_AGE_MS).toISOString();
  const fallbackStartOf = new Map<string, string>();
  for (const candidate of strandedSweeps(data, sweepKey, deps.now.toISOString())) {
    const split = splitExpiredCarry(strandedSignals(data, [candidate.sweep_key]), candidate.window_start, carryCutoff);
    const more = split.kept;
    const trial = [...signals, ...more];
    const trialEligible = trial.filter((s) => !inOutage(s.occurredAt, outages));
    const start = [...stranded, candidate].reduce((min, r) => (r.window_start < min ? r.window_start : min), windowStart);
    if (stranded.length > 0 && digestTruncates({ start, end: windowEnd }, trialEligible, runs, config.digestMaxChars)) continue;
    stranded.push(candidate);
    signals.push(...more);
    expired.push(...split.expired);
    for (const s of more) {
      strandedIds.add(s.id);
      fallbackStartOf.set(s.id, candidate.window_start);
    }
  }
  // Reserve the digest for adopted stranded work (issue #1623 review): its groups render first, and any
  // stranded signal the digest STILL cannot show (the oldest sweep alone overflowing the budget) is NOT
  // moved — it stays on its stranded sweep, which is then left `unanalysed` (partially drained) for a
  // later collect instead of being marked `resumed` with work the analyst never saw.
  const held = new Set<string>();
  let carried: FrictionSignal[] = [];
  // The analysis start reaches back only to the oldest adopted signal the digest SHOWS (issue #1831),
  // so it advances as the carry drains; `windowStart` stays the read/watermark bound.
  const analysisStartOf = (shown: readonly FrictionSignal[]): string => {
    let from: string | null = null;
    for (const s of shown) {
      if (!strandedIds.has(s.id)) continue;
      const at = s.occurredAt ?? s.firstSeenAt ?? fallbackStartOf.get(s.id) ?? windowStart;
      if (from === null || at < from) from = at;
    }
    return from !== null && from < windowStart ? from : windowStart;
  };
  // Gate on ADOPTION (`stranded`), not on surviving stranded ids: when every adopted signal aged out,
  // fresh overflow must still be carried instead of being stored on this sweep (issue #1831 review).
  if (stranded.length > 0) {
    // Omission is judged with the SAME window metadata the final digest renders (issue #1831 review):
    // the "new window …; carried from …" heading is longer, so a group a shorter preview accepted could
    // be cut. Each pass removes ≥1 omitted signal, so this terminates; it stops once nothing is omitted.
    for (;;) {
      const preview = signals.filter((s) => !inOutage(s.occurredAt, outages));
      const omitted = digestOmittedIds({ start: analysisStartOf(signals), end: windowEnd, fresh: windowStart }, preview, runs, config.digestMaxChars, strandedIds);
      if (omitted.size === 0) break;
      // Stranded work the digest cannot show stays on its stranded sweep (left `unanalysed`); fresh
      // groups pushed out by the stranded priority are carried on their own `unanalysed` sweep (below).
      for (const id of omitted) if (strandedIds.has(id)) held.add(id);
      carried = [...carried, ...signals.filter((s) => omitted.has(s.id) && !strandedIds.has(s.id))];
      const kept = signals.filter((s) => !omitted.has(s.id));
      signals.length = 0;
      signals.push(...kept);
    }
  }
  const eligible = signals.filter((s) => !inOutage(s.occurredAt, outages));
  const analysisStart = analysisStartOf(signals);
  const carriedFrom: string | null = analysisStart < windowStart ? analysisStart : null;
  const digest =
    eligible.length > 0 ? buildDigest({ start: analysisStart, end: windowEnd, fresh: windowStart }, eligible, runs, config.digestMaxChars, strandedIds) : "";
  let openFindings: string[] = [];
  if (signals.length > 0 && deps.github) {
    try {
      openFindings = openFindingLines(await deps.github.listOpenIssues(config.repo, FRICTION_LABEL));
    } catch (err) {
      // Advisory only: the FILE stage re-reads the open findings authoritatively before any write.
      deps.log?.warn("friction collect: could not list open findings (analyst gets no dedupe context)", { error: String(err) });
    }
  }

  // ── Commit: signals + sweep row + watermark CAS, atomically. ──
  const counts = countByKind(signals);
  const at = deps.now.toISOString();
  // Outage-only signals are stored for audit but give the analyst nothing: treat as a noop so the
  // fix check runs now instead of launching an analyst with an empty digest (issue #1382 review).
  const status: CollectResult["status"] = eligible.length > 0 ? "collected" : "noop";
  // The commit runs SYNCHRONOUSLY on the raw connection (issue #1075 review): the async gateway `tx`
  // awaits its callback on a SHARED connection without serialization, so an `acquireLease` takeover
  // landing at any `await` after the fence check would join this very transaction and the stale sweep
  // would keep writing. With no `await` between BEGIN and COMMIT, nothing can interleave — the fence
  // check and every guarded write are one uninterruptible critical section.
  const superseded = await syncTx(data.source().db, (t) => {
    if (deps.fence !== undefined && !leaseFenceHolds(t, deps.fence, (deps.clock ?? (() => new Date()))().toISOString())) return true; // lease lost — persist nothing
    // Revalidate the adopted sweeps INSIDE the commit (issue #1623 review): an expired holder's
    // in-flight filing can `markFailed` one while this collect awaited GitHub. Moving its signals then
    // would strip a `failed` sweep's replay recount. The digest and counts were built from `stranded`,
    // so any drift persists nothing (a later sweep re-collects from the unchanged watermark).
    if (stranded.length > 0) {
      const still = new Set(strandedRows((sql, params) => t.query<FrictionSweepRow>(sql, params), sweepKey, deps.now.toISOString()).map((r) => r.sweep_key));
      if (stranded.some((r) => !still.has(r.sweep_key))) return true;
    }
    const cas =
      priorWatermark === null
        ? t.exec("INSERT OR IGNORE INTO friction_watermark (id, watermark, updated_at) VALUES (?, ?, ?)", [WATERMARK_ID, windowEnd, at])
        : t.exec("UPDATE friction_watermark SET watermark = ?, updated_at = ? WHERE id = ? AND watermark = ?", [
            windowEnd,
            at,
            WATERMARK_ID,
            priorWatermark,
          ]);
    if (cas.changed !== 1) return true; // a concurrent sweep claimed this window — persist nothing
    for (const r of fullyRead) {
      t.exec(`INSERT INTO friction_swept_runs (run_key, run_instant, sweep_key, swept_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(run_key) DO UPDATE SET run_instant = excluded.run_instant, sweep_key = excluded.sweep_key, swept_at = excluded.swept_at`, [
        r.key,
        r.instant,
        sweepKey,
        at,
      ]);
    }
    // Issue #1382: one row per distinct agent run, first-seen time — the fix-verification run budget.
    // Populated from every run whose history was read (`fullyRead`, including a clean run first seen
    // through the overlap and so dropped from `runs`) plus every signal-bearing run; INSERT OR IGNORE
    // keeps re-reads from inflating the count.
    // A truncated (byte-capped) history is excluded: it was not fully read, so it cannot vouch for a clean run.
    const truncated = new Set(fullyRead.filter((r) => r.truncated).map((r) => r.key));
    // Every candidate NOT fully read this sweep (deferred by the byte cap) also loses any earlier
    // entry: a deferred re-read may carry new covered errors nobody has read yet (#1382 review).
    const readKeys = new Set(fullyRead.map((r) => r.key));
    for (const c of candidates) {
      if (!readKeys.has(c.agentInstanceKey)) t.exec("DELETE FROM friction_run_log WHERE run_key = ?", [c.agentInstanceKey]);
    }
    for (const key of new Set([...fullyRead.map((r) => r.key), ...runs.map((r) => r.runKey)])) {
      if (truncated.has(key)) {
        // Revoke an earlier entry too: a re-read that is now truncated may hide a new covered error
        // past the cap, so the run no longer vouches for a fix until a later sweep reads it in full.
        t.exec("DELETE FROM friction_run_log WHERE run_key = ?", [key]);
        continue;
      }
      t.exec("INSERT OR IGNORE INTO friction_run_log (run_key, first_seen_at, started_at) VALUES (?, ?, ?)", [key, at, startedAt.get(key) ?? null]);
    }
    // Prune ledger rows the next sweep's read window can no longer reach.
    const horizon = new Date(Date.parse(windowEnd) - SWEEP_OVERLAP_MS).toISOString();
    t.exec("DELETE FROM friction_swept_runs WHERE run_instant <= ?", [horizon]);
    // Bound tombstone retention (#1837) in the same transaction.
    t.exec(PRUNE_EXPIRED_SIGNALS, [new Date(Date.parse(at) - FRICTION_EXPIRED_RETENTION_MS).toISOString()]);
    // Aged-out carried signals (#1831) are dropped (recorded, collapsed, on this sweep row below), but
    // their ids stay a durable dedupe fence (a tombstone) so a still-listed job/incident is not re-collected.
    for (const s of expired) {
      t.exec(
        "INSERT OR IGNORE INTO friction_expired_signals (id, kind, sweep_key, expired_at, fingerprint, run_key, run_url, occurred_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [s.id, s.kind, sweepKey, at, s.fingerprint, s.runKey, s.runUrl, s.occurredAt ?? null],
      );
      t.exec("DELETE FROM friction_signals WHERE id = ?", [s.id]);
    }
    const heldIds = [...held];
    const notHeld = heldIds.length > 0 ? ` AND id NOT IN (${heldIds.map(() => "?").join(", ")})` : "";
    for (const r of stranded) {
      t.exec(`UPDATE friction_signals SET sweep_key = ? WHERE sweep_key = ?${notHeld}`, [sweepKey, r.sweep_key, ...heldIds]);
      // A sweep with signals the digest could not show is only partially drained: it stays stranded.
      if (t.query<{ n: number }>("SELECT COUNT(*) AS n FROM friction_signals WHERE sweep_key = ?", [r.sweep_key])[0]?.n) {
        // Durable ownership (issue #1623 review): this collect now owns the sweep's recovery. Release it
        // `unanalysed` with the partial-adoption marker so a late outcome from its expired holder can
        // never finalize it (`filed`/`failed`) and hide its unseen signals from recovery and the fix check.
        t.exec("UPDATE friction_sweeps SET status = 'unanalysed', error = ?, updated_at = ? WHERE sweep_key = ? AND status IN ('unanalysed', 'collected')", [
          `${PARTIALLY_ADOPTED} ${sweepKey}`,
          at,
          r.sweep_key,
        ]);
        continue;
      }
      t.exec("UPDATE friction_sweeps SET status = 'resumed', error = ?, updated_at = ? WHERE sweep_key = ? AND status IN ('unanalysed', 'collected')", [
        `analysis resumed by sweep ${sweepKey}`,
        at,
        r.sweep_key,
      ]);
    }
    if (carried.length > 0) {
      // The carry sweep is `unanalysed` from birth with the partial-adoption marker: the next collect
      // adopts it (oldest-first) and no holder outcome can ever finalize it.
      const carryKey = `${sweepKey}#carry`;
      t.exec(
        `INSERT OR IGNORE INTO friction_sweeps (sweep_key, window_start, window_end, status, runs_swept, signal_count, error, created_at, updated_at)
         VALUES (?, ?, ?, 'unanalysed', 0, ?, ?, ?, ?)`,
        [carryKey, carried.reduce((min, s) => (s.occurredAt && s.occurredAt < min ? s.occurredAt : min), windowStart), windowEnd, carried.length, `${PARTIALLY_ADOPTED} ${sweepKey}`, at, at],
      );
      for (const s of carried) {
        t.exec(
          "INSERT OR IGNORE INTO friction_signals (id, sweep_key, kind, run_key, run_url, fingerprint, excerpt, created_at, occurred_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [s.id, carryKey, s.kind, s.runKey, s.runUrl, s.fingerprint, s.excerpt, s.firstSeenAt ?? at, s.occurredAt ?? null],
        );
      }
    }
    for (const s of signals) {
      t.exec(
        "INSERT OR IGNORE INTO friction_signals (id, sweep_key, kind, run_key, run_url, fingerprint, excerpt, created_at, occurred_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [s.id, sweepKey, s.kind, s.runKey, s.runUrl, s.fingerprint, s.excerpt, at, s.occurredAt ?? null],
      );
    }
    t.exec(
      `INSERT INTO friction_sweeps (sweep_key, window_start, window_end, status, runs_swept, signal_count,
         tool_error_count, permission_block_count, timeout_count, missing_generated_count, repeated_command_count,
         failed_job_count, incident_count, escalation_count, self_reported_count, tokens_total, digest, created_at, updated_at, listing_truncated,
         fresh_window_start, carry_expired, carry_expired_detail, skipped_from, skipped_to)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sweepKey,
        analysisStart,
        windowEnd,
        status,
        runs.length,
        signals.length,
        counts.tool_error,
        counts.permission_block,
        counts.timeout,
        counts.missing_generated,
        counts.repeated_command,
        counts.failed_job,
        counts.incident,
        counts.escalation,
        counts.self_reported,
        runs.reduce((n, r) => n + r.tokens, 0),
        digest || null,
        at,
        at,
        // An incomplete listing (page/byte ceiling) may hide an UPDATED run whose earlier run-log
        // entry was not revoked: withhold clean-run verification until a complete sweep (#1382 review).
        // Either listing counts: an updated run beyond the OVERLAP cap is just as unread (#1382 review).
        listed.truncated || overlap?.truncated ? 1 : null,
        windowStart,
        expired.length,
        expired.length > 0 ? collapseExpired(expired) : null,
        skipped?.from ?? null,
        skipped?.to ?? null,
      ],
    );
    return false;
  });
  if (superseded) return { status: "superseded", windowStart, windowEnd, runsSwept: 0, signalCount: 0, digest: "", openFindings: [] };
  if (expired.length > 0) deps.log?.info?.("friction collect: aged out carried signals", { sweepKey, expired: expired.length });
  return {
    status,
    windowStart: analysisStart,
    windowEnd,
    runsSwept: runs.length,
    signalCount: signals.length,
    digest,
    openFindings,
    freshStart: windowStart,
    carriedFrom,
    carryExpired: expired.length,
    skipped,
  };
}

// ── File ─────────────────────────────────────────────────────────────────────────────────────────

/** One analyst-proposed finding (the `FrictionFinding` shape in friction-sweep.bpmn). */
export interface FrictionFinding {
  fingerprint: string;
  title: string;
  occurrences: number;
  runs: number;
  fixSurface: string;
  targetRepo: string;
  evidence: string;
  proposedFix: string;
  existingIssue?: number | null;
  /** The digest signal-group fingerprints this finding covers; the filer recounts them host-side. */
  signalFingerprints?: string[];
  /** sha256 of the fingerprint the ORIGINAL (failed) filing used (issue #1078). Kept findings are
   *  stored redacted, which can change the fingerprint; replay matches filed issues by this digest
   *  too (hex survives redaction), so a partial failure never yields a duplicate issue. */
  filedFingerprintSha?: string;
}

/** The digest replay uses to recognise a fingerprint across redaction/normalisation (issue #1078). */
export function fingerprintSha(fingerprint: string): string {
  return createHash("sha256").update(fingerprint).digest("hex");
}

/** Coerce the analyst's `findings` (an array, or a JSON-encoded array) into typed findings; malformed
 *  entries are dropped (and counted as skipped by the filer). */
export function parseFindings(raw: unknown, opts: { trusted?: boolean } = {}): { findings: FrictionFinding[]; malformed: number } {
  let list: unknown = raw;
  if (typeof raw === "string") {
    try {
      list = raw.trim() === "" ? [] : JSON.parse(raw);
    } catch {
      return { findings: [], malformed: 1 };
    }
  }
  if (!Array.isArray(list)) return { findings: [], malformed: list == null ? 0 : 1 };
  const findings: FrictionFinding[] = [];
  let malformed = 0;
  for (const item of list) {
    if (!isRecord(item)) {
      malformed++;
      continue;
    }
    const str = (k: string) => (typeof item[k] === "string" ? String(item[k]).trim() : "");
    const num = (k: string) => (typeof item[k] === "number" && Number.isFinite(item[k]) ? Number(item[k]) : Number(item[k]) || 0);
    const fingerprint = canonicalFingerprint(str("fingerprint"));
    const title = str("title");
    const fixSurface = str("fixSurface");
    const targetRepo = str("targetRepo");
    if (!fingerprint || !title || !FIX_SURFACES.some((s) => s === fixSurface) || !/^[\w.-]+\/[\w.-]+$/.test(targetRepo)) {
      malformed++;
      continue;
    }
    const existing = num("existingIssue");
    findings.push({
      fingerprint,
      title,
      occurrences: num("occurrences"),
      runs: num("runs"),
      fixSurface,
      targetRepo,
      evidence: str("evidence"),
      proposedFix: str("proposedFix"),
      existingIssue: existing > 0 ? existing : null,
      signalFingerprints: Array.isArray(item.signalFingerprints)
        ? item.signalFingerprints.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim())
        : [],
      // Host-computed by markFailed; honoured ONLY from trusted replay records — an analyst-supplied
      // value could otherwise redirect a finding onto an unrelated existing issue.
      ...(opts.trusted && /^[0-9a-f]{64}$/.test(str("filedFingerprintSha")) ? { filedFingerprintSha: str("filedFingerprintSha") } : {}),
    });
  }
  return { findings, malformed };
}

export interface FileDeps {
  github: FrictionGithub;
  config: FrictionConfig;
  window: { start: string; end: string };
  /** Host-side recount of the persisted signals behind `signalFingerprints` (this sweep's
   *  `friction_signals`): occurrences = matching rows, runs = distinct `run_key`. The filing threshold
   *  uses the SMALLER of this and the analyst's figure, so an inflated agent count never files. */
  observed: (signalFingerprints: readonly string[]) => { occurrences: number; runs: number };
  /** Whether this sweep still holds the singleton lease. Re-checked immediately before EVERY GitHub
   *  write: an expired holder whose successor took over must not file too (duplicate issues). */
  leaseHeld: () => boolean;
  /** Host-built evidence links (the `run_url` of each persisted signal behind `signalFingerprints`),
   *  deduplicated — appended to every issue body / recurrence comment, never left to the analyst. */
  evidenceLinks: (signalFingerprints: readonly string[]) => string[];
  /** Issue #1382: the range of real times of the counted signals (printed in bodies/comments). */
  occurredRange?: (signalFingerprints: readonly string[]) => { first: string; last: string } | null;
  /** Issue #1382: issues already covering any of these signal fingerprints (recurrence by overlap). */
  issuesForSignals?: (signalFingerprints: readonly string[]) => number[];
  /** Issue #1382: persist the signal fingerprints an issue covers. `created` marks coverage of an
   *  issue THIS filing just created on GitHub: that is a committed fact, not a lease-scoped decision,
   *  so it is recorded unfenced — otherwise a create that outlives lease loss strands the issue with
   *  no coverage and a successor's reworded finding would file a duplicate (issue #1623 review). */
  recordIssueSignals?: (issueNumber: number, signalFingerprints: readonly string[], created?: boolean) => Promise<void>;
  /** Issue #1382: whether the issue is marked fixed — its recurrences are then judged by {@link checkFixes}. */
  hasFix?: (issueNumber: number) => boolean;
  /** The sweep's stable key (its process instance key). When set, every write carries
   *  {@link sweepMarker} and is reconciled against GitHub first, making a replayed job idempotent. */
  sweepKey?: string;
  /** A pass-local dedupe index cache shared across several {@link fileFindings} calls (the replay
   *  pass): the friction-issue listing is drained once and kept current with every create/reopen, so
   *  N replays cost one listing scan, not N. Omitted → a fresh scan per call. */
  issueIndex?: { value?: FrictionIssueIndex };
}

/** The fingerprint dedupe index over every friction issue (open or closed). */
export interface FrictionIssueIndex {
  byFp: Map<string, FrictionIssue>;
  bySha: Map<string, FrictionIssue>;
  /** Every friction issue by number (issue #1382: recurrence by signal overlap). */
  byNumber: Map<number, FrictionIssue>;
}

function indexIssue(index: FrictionIssueIndex, issue: FrictionIssue): void {
  index.byNumber.set(issue.number, issue);
  const fp = parseFingerprintMarker(issue.body);
  // The redaction-proof digest marker wins; a legacy issue without one falls back to its slug.
  const sha = parseFingerprintShaMarker(issue.body) ?? (fp ? fingerprintSha(fp) : null);
  if (fp) {
    const prev = index.byFp.get(fp);
    // Prefer an open issue carrying the marker over a closed one.
    if (!prev || (prev.state === "closed" && issue.state !== "closed")) index.byFp.set(fp, issue);
  }
  if (!sha) return;
  const prevSha = index.bySha.get(sha);
  if (!prevSha || (prevSha.state === "closed" && issue.state !== "closed")) index.bySha.set(sha, issue);
}

/** Drain the friction-issue listing into a dedupe index; throws (fail closed) when incomplete. */
async function loadIssueIndex(github: FrictionGithub, repo: string): Promise<FrictionIssueIndex> {
  const index: FrictionIssueIndex = { byFp: new Map(), bySha: new Map(), byNumber: new Map() };
  for (let page = 1; page <= ISSUE_PAGE_CAP; page++) {
    const { issues, more } = await github.listIssuesPage(repo, FRICTION_LABEL, page);
    for (const issue of issues) indexIssue(index, issue);
    if (!more) return index;
  }
  throw new Error(`friction sweep: more than ${ISSUE_PAGE_CAP} pages of ${FRICTION_LABEL} issues — dedupe index incomplete, refusing to write`);
}

/** Thrown when the sweep lost its lease mid-filing: the worker stops and reports `failed`. */
export class LeaseLostError extends Error {}

/** SQL predicate (over `friction_signals`) that is true unless the signal's real time falls inside an
 *  operator-declared outage window (issue #1382). A signal with no known time is never excluded. Such
 *  signals stay persisted; they just don't count toward thresholds, recurrence, reopening or regressions. */
export const OUTSIDE_OUTAGE =
  "NOT EXISTS (SELECT 1 FROM friction_outages o WHERE friction_signals.occurred_at IS NOT NULL AND friction_signals.occurred_at >= o.start_at AND friction_signals.occurred_at <= o.end_at)";

/** Fix-check evidence (issue #1831 review): live signals UNION the aged-out carry tombstones, aliased as
 *  `friction_signals` so {@link OUTSIDE_OUTAGE} applies. Expiry drops a signal from analysis, never from
 *  the regression / unclassified-evidence checks; `expired = 1` marks a tombstone (never classified). */
export const FIX_EVIDENCE =
  "(SELECT fingerprint, run_key, run_url, occurred_at, sweep_key, 0 AS expired FROM friction_signals UNION ALL SELECT fingerprint, run_key, run_url, occurred_at, sweep_key, 1 AS expired FROM friction_expired_signals) AS friction_signals";

export interface FrictionOutage {
  id: number;
  start_at: string;
  end_at: string;
  reason: string;
  created_at: string;
}

/** Declare an outage window `[start, end]` (issue #1382). Returns the stored row, or an error string. */
export async function addOutage(data: DataLayer, input: { start: unknown; end: unknown; reason: unknown }, now: Date = new Date()): Promise<FrictionOutage | string> {
  const start = typeof input.start === "string" ? isoOrNull(input.start) : null;
  const end = typeof input.end === "string" ? isoOrNull(input.end) : null;
  const reason = typeof input.reason === "string" ? redact(input.reason.trim()).slice(0, 500) : "";
  if (!start || !end) return "`start` and `end` must be ISO-8601 instants";
  if (end < start) return "`end` must not be before `start`";
  if (reason === "") return "`reason` is required";
  const at = now.toISOString();
  // Queued via syncTx: an unqueued write on the shared connection could join another handler's
  // suspended transaction and be undone by its rollback after this API already reported success.
  await syncTx(data.source().db, (t) => t.exec("INSERT INTO friction_outages (start_at, end_at, reason, created_at) VALUES (?, ?, ?, ?)", [start, end, reason, at]));
  const row = data.source().db.all<FrictionOutage>("SELECT * FROM friction_outages WHERE start_at = ? AND end_at = ? AND created_at = ? ORDER BY id DESC LIMIT 1", [start, end, at])[0];
  return row ?? "outage not stored";
}

/** Every declared outage window, oldest first. */
export function listOutages(data: DataLayer): FrictionOutage[] {
  return data.source().db.all<FrictionOutage>("SELECT * FROM friction_outages ORDER BY start_at, id");
}

/** Whether `ts` falls inside any of `outages` (pure; mirrors {@link OUTSIDE_OUTAGE}). */
export function inOutage(ts: string | null | undefined, outages: readonly Pick<FrictionOutage, "start_at" | "end_at">[]): boolean {
  const t = isoOrNull(ts);
  return t !== null && outages.some((o) => t >= o.start_at && t <= o.end_at);
}

/** The range of real times of this sweep's counted (non-outage) signals behind `signalFingerprints`. */
export function signalTimeRange(data: DataLayer, sweepKey: string, signalFingerprints: readonly string[]): { first: string; last: string } | null {
  const fps = [...new Set(signalFingerprints)].slice(0, 200);
  if (sweepKey === "" || fps.length === 0) return null;
  const row = data
    .source()
    .db.all<{ a: string | null; b: string | null }>(
      `SELECT MIN(occurred_at) AS a, MAX(occurred_at) AS b FROM friction_signals WHERE sweep_key = ? AND fingerprint IN (${fps.map(() => "?").join(", ")}) AND occurred_at IS NOT NULL AND ${OUTSIDE_OUTAGE}`,
      [sweepKey, ...fps],
    )[0];
  return row?.a && row.b ? { first: row.a, last: row.b } : null;
}

/** Render a real-time range compactly: `2026-12-17 03:42–03:48Z` on one day, else both full instants. */
export function formatOccurred(range: { first: string; last: string } | null | undefined): string | null {
  if (!range) return null;
  const a = range.first.slice(0, 16).replace("T", " ");
  const b = range.last.slice(0, 16).replace("T", " ");
  if (a === b) return `${a}Z`;
  return a.slice(0, 10) === b.slice(0, 10) ? `${a}–${b.slice(11)}Z` : `${a}Z – ${b}Z`;
}

// ── Issue ↔ signal coverage and fix checks (issue #1382) ─────────────────────────────────────────

/** Persist the signal fingerprints a filed issue covers (idempotent). */
export async function recordIssueSignals(
  data: DataLayer,
  repo: string,
  issueNumber: number,
  signalFingerprints: readonly string[],
  now: Date | (() => Date) = () => new Date(),
  holder?: string,
): Promise<void> {
  const fps = [...new Set(signalFingerprints.filter((f) => f !== ""))].slice(0, 200);
  if (fps.length === 0) return;
  const clock = typeof now === "function" ? now : () => now;
  // Synchronous critical section (issue #1382 review): `acquireLease` writes outside the `serialTx`
  // queue, so an async transaction could let a takeover interleave at an `await` between the fence
  // check and the inserts. With no await between BEGIN and COMMIT nothing can interleave.
  await syncTx(data.source().db, (t) => {
    // Read the clock INSIDE the queued callback (issue #1382 review): an instant captured before the
    // queue wait would let a lease that expired while this write was queued still pass the fence.
    const at = clock().toISOString();
    // An expired or superseded sweep must not alter shared overlap/regression state.
    if (holder !== undefined && !leaseFenceHolds(t, holder, at)) throw new LeaseLostError("friction sweep lease lost before recording issue coverage");
    for (const fp of fps) {
      t.exec("INSERT OR IGNORE INTO friction_issue_signals (repo, issue_number, fingerprint, created_at) VALUES (?, ?, ?, ?)", [repo, issueNumber, fp, at]);
    }
  });
}

/** Issues in `repo` that cover any of `signalFingerprints`, most-overlapping first. */
export function issuesCoveringSignals(data: DataLayer, repo: string, signalFingerprints: readonly string[]): number[] {
  const fps = [...new Set(signalFingerprints)].slice(0, 200);
  if (fps.length === 0) return [];
  return data
    .source()
    .db.all<{ n: number }>(
      `SELECT issue_number AS n FROM friction_issue_signals WHERE repo = ? AND fingerprint IN (${fps.map(() => "?").join(", ")}) GROUP BY issue_number ORDER BY COUNT(*) DESC, issue_number`,
      [repo, ...fps],
    )
    .map((r) => Number(r.n));
}

export interface FrictionFix {
  repo: string;
  issue_number: number;
  version: string;
  deployed_at: string;
  status: string;
  checked_at: string | null;
  created_at: string;
  /** Bumped on every (re-)mark (issue #1604): checkFixes compare-and-sets on it around each write. */
  revision: number;
}

/** Mark an issue "fixed in <version>, deployed at T" (issue #1382). Re-marking resets the check. */
export async function markFixed(
  data: DataLayer,
  input: { repo: string; issue: unknown; version: unknown; deployedAt: unknown },
  now: Date = new Date(),
): Promise<FrictionFix | string> {
  const issue = Number(input.issue);
  const version = typeof input.version === "string" ? input.version.trim().slice(0, 100) : "";
  const deployedAt = typeof input.deployedAt === "string" ? isoOrNull(input.deployedAt) : null;
  if (!/^[\w.-]+\/[\w.-]+$/.test(input.repo)) return "no friction repo (`repo` or NANO_FRICTION_REPO)";
  if (!Number.isInteger(issue) || issue <= 0) return "`issue` must be a positive issue number";
  if (version === "") return "`version` is required";
  if (!deployedAt) return "`deployedAt` must be an ISO-8601 instant";
  // Without coverage a fix can never be judged (no signal to watch, verification stays pending
  // forever): reject it with an actionable error instead of silently accepting it.
  const covered = data.source().db.all<{ n: number }>("SELECT COUNT(*) AS n FROM friction_issue_signals WHERE repo = ? AND issue_number = ?", [input.repo, issue])[0];
  if (Number(covered?.n ?? 0) === 0) {
    return `issue #${issue} has no recorded signal coverage (filed before coverage tracking, or not a friction-filed issue); it cannot be fix-checked`;
  }
  const at = now.toISOString();
  // Queued via syncTx (see addOutage): never joins another handler's open transaction.
  await syncTx(data.source().db, (t) =>
    t.exec(
    `INSERT INTO friction_fixes (repo, issue_number, version, deployed_at, status, checked_at, created_at) VALUES (?, ?, ?, ?, 'pending', NULL, ?)
     ON CONFLICT(repo, issue_number) DO UPDATE SET version = excluded.version, deployed_at = excluded.deployed_at, status = 'pending', checked_at = NULL, revision = friction_fixes.revision + 1`,
    [input.repo, issue, version, deployedAt, at],
    ),
  );
  return fixFor(data, input.repo, issue) ?? "fix not stored";
}

export function fixFor(data: DataLayer, repo: string, issueNumber: number): FrictionFix | null {
  return data.source().db.all<FrictionFix>("SELECT * FROM friction_fixes WHERE repo = ? AND issue_number = ?", [repo, issueNumber])[0] ?? null;
}

export interface FixCheckDeps {
  data: DataLayer;
  github: Pick<FrictionGithub, "comment" | "listComments" | "updateComment" | "reopen" | "close" | "getIssue">;
  repo: string;
  /** Clean runs needed since the deploy before a fix counts as verified. */
  verifyRuns: number;
  leaseHeld: () => boolean;
  now: Date;
  /** Whether clean-run verification may close a fix this pass (default true). False when the current
   *  sweep's collection failed: the run log may be stale, so only regressions are judged (#1526). */
  allowVerify?: boolean;
}

export interface FixCheckResult {
  regressed: number[];
  verified: number[];
  pending: number[];
}

/** A GitHub error meaning the issue itself is gone (deleted → 404, transferred/removed → 410). */
export function isMissingIssueError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /(?:\bHTTP |→ )(?:404|410)\b|\bNot Found\b|\bGone\b/.test(msg);
}

/** Check every pending fix in `repo` (issue #1382). A covered signal that occurred after the deploy
 *  (outside any outage) is a regression: reopen with the evidence. Otherwise, once `verifyRuns` runs
 *  have been swept since the deploy, post a verified comment and close as completed. Signals that
 *  occurred at or before the deploy never count. A fix whose issue covers no signal stays pending. */
export function checkFixes(deps: FixCheckDeps): Promise<FixCheckResult> {
  // Serialized per data layer: two reactivated collect jobs sharing one sweep lease must not both read
  // an empty notification ledger/comment list before either posts (duplicate comments, #1382 review).
  const key = deps.data.source().db;
  const prev = fixCheckChains.get(key) ?? Promise.resolve();
  const run = prev.then(
    () => checkFixesNow(deps),
    () => checkFixesNow(deps),
  );
  fixCheckChains.set(
    key,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

const fixCheckChains = new WeakMap<object, Promise<void>>();

async function checkFixesNow(deps: FixCheckDeps): Promise<FixCheckResult> {
  const { data, repo } = deps;
  const out: FixCheckResult = { regressed: [], verified: [], pending: [] };
  const db = data.source().db;
  const fixes = db.all<FrictionFix>("SELECT * FROM friction_fixes WHERE repo = ? AND status IN ('pending', 'verified') ORDER BY issue_number", [repo]);
  const at = deps.now.toISOString();
  // Fence every GitHub action and status write by the fix revision this check read: an operator who
  // re-marks the issue mid-check (new version/deploy, status reset to pending) must not have the stale
  // verdict consume the new check. The revision (issue #1604) catches a re-mark that repeats the same
  // version and deploy time, which the other columns cannot distinguish.
  // Residual window (issue #1692): a re-mark landing while the GitHub close/reopen request itself is
  // in flight cannot be fenced by a local compare-and-set. It is bounded: the stale verdict's status
  // write then misses (revision changed), so it records nothing further, and the next pass re-judges
  // the new revision — closing only an open issue, reopening only one closed as completed — which
  // reconciles the issue state (covered by the #1692 tests in frictionFixCheck.test.ts).
  const current = (fix: FrictionFix): boolean => {
    const cur = fixFor(data, repo, fix.issue_number);
    return !!cur && cur.revision === fix.revision && cur.version === fix.version && cur.deployed_at === fix.deployed_at && cur.status === fix.status;
  };
  const write = async (fix: FrictionFix, status: string): Promise<boolean> => {
    // Queued via syncTx (see addOutage) so the status write commits on its own.
    const r = await syncTx(db, (t) =>
      t.exec("UPDATE friction_fixes SET status = ?, checked_at = ? WHERE repo = ? AND issue_number = ? AND version = ? AND deployed_at = ? AND status = ? AND revision = ?", [
        status,
        at,
        repo,
        fix.issue_number,
        fix.version,
        fix.deployed_at,
        fix.status,
        fix.revision,
      ]),
    );
    return r.changed === 1;
  };
  const latestListingTruncated = (): boolean =>
    db.all<{ t: number | null }>("SELECT listing_truncated AS t FROM friction_sweeps WHERE status <> 'skipped' ORDER BY window_end DESC, created_at DESC LIMIT 1")[0]?.t === 1;
  // Any sweep whose signals were never classified into issue coverage: a failed filing that kept its
  // findings (awaiting replay), OR a sweep still `collected` because the analyst never answered (the
  // agent-SLA timeout releases the lease with no findings recorded), OR a carried signal that aged out
  // before any analysis (its tombstone, #1831). All leave post-deploy signals
  // that may be a fix's regression under a new fingerprint, so either withholds verification.
  const unresolvedFailedFilingSince = (deployedAt: string): boolean =>
    db.all<{ n: number }>(
      `SELECT COUNT(*) AS n FROM ${FIX_EVIDENCE} WHERE (expired = 1 OR sweep_key IN (SELECT sweep_key FROM friction_sweeps WHERE (status = 'failed' AND findings IS NOT NULL AND findings <> '') OR status IN ('collected', 'unanalysed'))) AND occurred_at IS NOT NULL AND occurred_at > ? AND ${OUTSIDE_OUTAGE}`,
      [deployedAt],
    )[0]?.n > 0;
  type Verdict = { kind: "pending" } | { kind: "regressed"; hits: { occurred_at: string; run_url: string | null; run_key: string }[] } | { kind: "verified"; swept: number };
  // Eligibility is re-derived from the DB on every call — before notifying AND again right before the
  // state change — never cached from a first read (a signal landing mid-check flips the verdict).
  const evaluate = (fix: FrictionFix): Verdict => {
    const fps = db
      .all<{ fingerprint: string }>("SELECT fingerprint FROM friction_issue_signals WHERE repo = ? AND issue_number = ?", [repo, fix.issue_number])
      .map((r) => r.fingerprint);
    if (fps.length === 0) return { kind: "pending" };
    const marks = fps.map(() => "?").join(", ");
    const hits = db.all<{ occurred_at: string; run_url: string | null; run_key: string }>(
      `SELECT occurred_at, run_url, run_key FROM ${FIX_EVIDENCE} WHERE fingerprint IN (${marks}) AND occurred_at IS NOT NULL AND occurred_at > ? AND ${OUTSIDE_OUTAGE} ORDER BY occurred_at`,
      [...fps, fix.deployed_at],
    );
    if (hits.length > 0) return { kind: "regressed", hits };
    // A verified fix is still watched for regressions, but never re-verified.
    if (fix.status === "verified") return { kind: "pending" };
    // Issue #1526: the current sweep did not collect successfully, so unread recurrences may exist.
    if (deps.allowVerify === false) return { kind: "pending" };
    // Issue #1526: a failed filing's (or an unanalysed collected sweep's) post-deploy signals have no
    // issue coverage yet, so they may be this fix's regression. Withhold verification until resolved.
    if (unresolvedFailedFilingSince(fix.deployed_at)) return { kind: "pending" };
    // The latest sweep's agent-instance listing hit its ceiling: a run updated past it may still hold
    // a stale run-log entry, so clean-run verification waits for a complete listing (regressions above
    // are still judged).
    if (latestListingTruncated()) return { kind: "pending" };
    // Count DISTINCT agent runs that STARTED after the deploy: a re-read of one ongoing run must not
    // consume the verification budget, and a run started before the deploy (even if first swept
    // after it) ran the old code, so it never vouches for the fix. An unknown start never counts.
    // Issue #2030 review: a lag skip after the deploy left an unanalysed gap that may hold a
    // recurrence, so the clean-run baseline restarts at the end of the newest such gap.
    const gapEnd = db.all<{ to: string | null }>("SELECT MAX(skipped_to) AS \"to\" FROM friction_sweeps WHERE skipped_to IS NOT NULL AND skipped_to > ?", [fix.deployed_at])[0]?.to ?? null;
    const baseline = gapEnd ?? fix.deployed_at;
    const swept = Number(
      db.all<{ n: number | null }>("SELECT COUNT(*) AS n FROM friction_run_log WHERE started_at IS NOT NULL AND started_at > ?", [baseline])[0]?.n ?? 0,
    );
    return swept < deps.verifyRuns ? { kind: "pending" } : { kind: "verified", swept };
  };
  // Notifications are deduped by (fix revision, event): a retried check never comments twice.
  const notified = (fix: FrictionFix, event: string): boolean =>
    db.all<{ n: number }>(
      "SELECT COUNT(*) AS n FROM friction_fix_notifications WHERE repo = ? AND issue_number = ? AND version = ? AND deployed_at = ? AND event = ?",
      [repo, fix.issue_number, fix.version, fix.deployed_at, event],
    )[0]?.n === 1;
  // `stillDue` re-derives the verdict after every await, so an outage declared (or a covered signal
  // persisted) while GitHub is answering never publishes a stale notification.
  const notify = async (fix: FrictionFix, event: string, body: string, stillDue: () => boolean): Promise<boolean> => {
    if (notified(fix, event)) return true;
    if (!deps.leaseHeld()) throw new LeaseLostError(`friction sweep lease lost before posting a ${event} comment`);
    if (!current(fix)) return false;
    // Idempotent on GitHub too: a crash between the POST and the ledger insert must not duplicate the
    // comment on recovery, so a comment already carrying this revision's marker is updated instead.
    const marker = fixNotificationMarker(fix, event);
    const marked = `${body}\n${marker}`;
    const existing = (await deps.github.listComments(repo, fix.issue_number)).find((c) => c.body.includes(marker));
    if (!deps.leaseHeld()) throw new LeaseLostError(`friction sweep lease lost before posting a ${event} comment`);
    if (!current(fix) || !stillDue()) return false;
    if (existing) await deps.github.updateComment(repo, existing.id, marked);
    else await deps.github.comment(repo, fix.issue_number, marked);
    await syncTx(db, (t) =>
      t.exec("INSERT OR IGNORE INTO friction_fix_notifications (repo, issue_number, version, deployed_at, event, notified_at) VALUES (?, ?, ?, ?, ?, ?)", [
        repo,
        fix.issue_number,
        fix.version,
        fix.deployed_at,
        event,
        at,
      ]),
    );
    return true;
  };
  const checkOne = async (fix: FrictionFix): Promise<void> => {
    const verdict = evaluate(fix);
    if (verdict.kind === "regressed") {
      const { hits } = verdict;
      const runs = new Set(hits.map((h) => h.run_key)).size;
      const range = formatOccurred({ first: hits[0]?.occurred_at ?? "", last: hits[hits.length - 1]?.occurred_at ?? "" });
      const body = redact(
        [
          `Regression: ${hits.length} occurrence(s) across ${runs} run(s) since ${fix.version} was deployed at ${fix.deployed_at}, occurred ${range}.`,
          ...evidenceSection(hits.map((h) => h.run_url ?? "")),
          "",
          "<!-- nano-friction-regression -->",
        ].join("\n"),
      );
      // stillDue compares the whole verdict (the hit snapshot the body cites), not just its kind: an
      // outage excluding one of several hits keeps the verdict `regressed` but invalidates the body.
      const snapshot = JSON.stringify(verdict);
      if (!(await notify(fix, "regressed", body, () => JSON.stringify(evaluate(fix)) === snapshot))) return;
      // Preserve the state found: reopen only an issue still closed as completed (the shipped fix),
      // never one a human closed otherwise or already reopened. Lease, revision and eligibility are
      // re-checked AFTER the GET, immediately before the state change (the GET is an await).
      const issue = await deps.github.getIssue(repo, fix.issue_number);
      if (!deps.leaseHeld()) throw new LeaseLostError("friction sweep lease lost before reopening a regressed fix");
      if (!current(fix) || evaluate(fix).kind !== "regressed") return;
      if (issue?.state === "closed" && issue.stateReason === "completed") await deps.github.reopen(repo, fix.issue_number);
      if (await write(fix, "regressed")) out.regressed.push(fix.issue_number);
      return;
    }
    if (verdict.kind === "pending") {
      if (fix.status === "verified") return;
      await write(fix, fix.status);
      out.pending.push(fix.issue_number);
      return;
    }
    const { swept } = verdict;
    const body = `verified: 0 occurrences across ${swept} runs since ${fix.version} deployed (${fix.deployed_at}).\n\n<!-- nano-friction-verified -->`;
    const snapshot = JSON.stringify(verdict);
    if (!(await notify(fix, "verified", body, () => JSON.stringify(evaluate(fix)) === snapshot))) return;
    // Preserve the state found: close only an issue that is still open. Re-check lease, revision and
    // eligibility after the GET, immediately before the state change.
    const issue = await deps.github.getIssue(repo, fix.issue_number);
    if (!deps.leaseHeld()) throw new LeaseLostError("friction sweep lease lost before closing a verified fix");
    if (!current(fix) || evaluate(fix).kind !== "verified") return;
    if (issue?.state === "open") await deps.github.close(repo, fix.issue_number);
    if (await write(fix, "verified")) out.verified.push(fix.issue_number);
  };
  for (const fix of fixes) {
    try {
      await checkOne(fix);
    } catch (e) {
      // A deleted/transferred issue must not wedge every later fix behind it: skip it and keep
      // checking the rest. Lease loss (and any other failure) still aborts the sweep.
      if (e instanceof LeaseLostError || !isMissingIssueError(e)) throw e;
    }
  }
  return out;
}

/** Cap on host-built evidence links per issue/comment. */
export const MAX_EVIDENCE_LINKS = 10;

/** The distinct `run_url`s of this sweep's signals behind `signalFingerprints` (capped). */
export function signalRunUrls(data: DataLayer, sweepKey: string, signalFingerprints: readonly string[]): string[] {
  const fps = [...new Set(signalFingerprints)].slice(0, 200);
  if (sweepKey === "" || fps.length === 0) return [];
  return data
    .source()
    .db.all<{ u: string }>(
      `SELECT DISTINCT run_url AS u FROM friction_signals WHERE sweep_key = ? AND fingerprint IN (${fps.map(() => "?").join(", ")}) AND ${OUTSIDE_OUTAGE} AND run_url IS NOT NULL AND run_url <> '' ORDER BY run_url LIMIT ?`,
      [sweepKey, ...fps, MAX_EVIDENCE_LINKS],
    )
    .map((r) => String(r.u));
}

/** The synchronous statement surface the commit critical section uses (mirrors the gateway's
 *  `exec`/`query` shape so the guarded SQL reads the same). */
interface SyncTx {
  exec(sql: string, params?: unknown[]): { changed: number };
  query<T extends object>(sql: string, params?: unknown[]): T[];
}

/** Run `fn` in one SQLite transaction with NO await between BEGIN and COMMIT, so no other task on the
 *  shared connection (e.g. a lease takeover) can interleave its statements into it. */
function syncTx<R>(db: ReturnType<DataLayer["source"]>["db"], fn: (t: SyncTx) => R): Promise<R> {
  // Queued on the shared `serialTx` coordinator so it never BEGINs inside another handler's open,
  // awaiting transaction; the body still runs with no await between BEGIN and COMMIT.
  return serialSync(() => syncTxNow(db, fn));
}

function syncTxNow<R>(db: ReturnType<DataLayer["source"]>["db"], fn: (t: SyncTx) => R): R {
  const t: SyncTx = {
    exec: (sql, params) => ({ changed: db.run(sql, params).changes }),
    query: <T extends object>(sql: string, params?: unknown[]) => db.all<T>(sql, params),
  };
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn(t);
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** The fencing check (issue #1075), evaluated inside the SAME synchronous transaction as the write it
 *  guards: does `holder` still hold the unexpired singleton lease at `nowIso`? */
function leaseFenceHolds(t: SyncTx, holder: string, nowIso: string): boolean {
  if (holder === "") return false;
  return t.query<{ ok: number }>("SELECT 1 AS ok FROM friction_sweep_lock WHERE id = ? AND holder = ? AND expires_at > ?", [LEASE_ID, holder, nowIso]).length > 0;
}

/** Whether `holder` holds the sweep lease right now (unexpired). */
export function leaseHeldBy(data: DataLayer, holder: string, now: Date): boolean {
  const cur = readLease(data);
  return holder !== "" && cur?.holder === holder && !!cur.expires_at && Date.parse(cur.expires_at) > now.getTime();
}

function evidenceSection(links: readonly string[]): string[] {
  const uniq = [...new Set(links.filter((l) => /^https?:\/\//.test(l)))].slice(0, MAX_EVIDENCE_LINKS);
  return uniq.length === 0 ? [] : ["", "## Evidence runs", ...uniq.map((l) => `- ${l}`)];
}

/** Recount `signalFingerprints` from this sweep's persisted `friction_signals`. */
export function observedSignalCounts(data: DataLayer, sweepKey: string, signalFingerprints: readonly string[]): { occurrences: number; runs: number } {
  const fps = [...new Set(signalFingerprints)].slice(0, 200);
  if (sweepKey === "" || fps.length === 0) return { occurrences: 0, runs: 0 };
  const row = data
    .source()
    .db.all<{ n: number; r: number }>(
      `SELECT COUNT(*) AS n, COUNT(DISTINCT run_key) AS r FROM friction_signals WHERE sweep_key = ? AND fingerprint IN (${fps.map(() => "?").join(", ")}) AND ${OUTSIDE_OUTAGE}`,
      [sweepKey, ...fps],
    )[0];
  return { occurrences: Number(row?.n ?? 0), runs: Number(row?.r ?? 0) };
}

export interface FileResult {
  created: string[];
  updated: string[];
  skipped: number;
}

function observedWhen(window: { start: string; end: string }, occurred: string | null): string {
  return occurred ? `occurred ${occurred} (sweep window ${window.start} → ${window.end})` : `window ${window.start} → ${window.end}`;
}

function issueBody(f: FrictionFinding, window: { start: string; end: string }, links: readonly string[], marker: string | null, occurred: string | null = null): string {
  // The dedupe markers are appended AFTER redaction: they are computed from the stable, unredacted
  // fingerprint (as a digest, so no raw text leaks) and the sweep key, so redaction can never alter
  // or strip them — a replay must always find the issue it already filed (issue #1078).
  const markers = [fingerprintShaMarker(f.filedFingerprintSha ?? fingerprintSha(f.fingerprint)), ...(marker ? [marker] : [])];
  return `${markers.join("\n")}\n${redact(
    [
      fingerprintMarker(f.fingerprint),
      `**Fix surface:** ${f.fixSurface}  `,
      `**Target repo:** ${f.targetRepo}  `,
      `**Observed:** ${f.occurrences} occurrence(s) across ${f.runs} run(s), ${observedWhen(window, occurred)}`,
      "",
      "## Evidence",
      f.evidence || "_(none supplied)_",
      ...evidenceSection(links),
      "",
      "## Proposed fix",
      f.proposedFix || "_(none supplied)_",
      "",
      "_Filed by the nano-workforce friction sweep (nanobpm/nano-workforce#1073)._",
    ].join("\n"),
  )}`;
}

function recurrenceComment(f: FrictionFinding, window: { start: string; end: string }, links: readonly string[], marker: string | null, occurred: string | null = null): string {
  return `${marker ? `${marker}\n` : ""}${redact(
    [
      occurred
        ? `Seen again: ${f.occurrences} occurrence(s) across ${f.runs} run(s), occurred ${occurred} (sweep window ${window.start} → ${window.end}).`
        : `Seen again: ${f.occurrences} occurrence(s) across ${f.runs} run(s) in ${window.start} → ${window.end}.`,
      "",
      f.evidence || "_(no new evidence supplied)_",
      ...evidenceSection(links),
    ].join("\n"),
  )}`;
}

/** File the analyst's findings. Dedupes by fingerprint against the open `friction` issues (a match
 *  gets a recurrence comment, never a second issue), applies the occurrence/run thresholds to NEW
 *  findings, and makes NO GitHub call at all when there is nothing to file. */
export async function fileFindings(deps: FileDeps, findingsIn: readonly FrictionFinding[], malformed = 0): Promise<FileResult> {
  const result: FileResult = { created: [], updated: [], skipped: malformed };
  if (findingsIn.length === 0) return result;
  // Merge duplicates within this batch (same fingerprint) before touching GitHub.
  const byFp = new Map<string, FrictionFinding>();
  for (const f of findingsIn) {
    // Key by the preserved original digest: distinct originals can redact to one replay slug, and a
    // slug key would silently drop the second finding (issue #1078).
    const key = f.filedFingerprintSha ?? fingerprintSha(f.fingerprint);
    const prev = byFp.get(key);
    if (prev) {
      prev.occurrences += f.occurrences;
      // Sum, not max: merged findings usually cite DIFFERENT runs, and max() collapses N single-run
      // findings to 1. The sum is only an upper bound — the host recount below (COUNT DISTINCT
      // run_key) caps it to the true distinct-run figure, so shared runs never overcount.
      prev.runs += f.runs;
      prev.evidence = [prev.evidence, f.evidence].filter(Boolean).join("\n");
      prev.existingIssue = prev.existingIssue ?? f.existingIssue;
      prev.filedFingerprintSha = prev.filedFingerprintSha ?? f.filedFingerprintSha;
      prev.signalFingerprints = [...new Set([...(prev.signalFingerprints ?? []), ...(f.signalFingerprints ?? [])])];
    } else byFp.set(key, { ...f });
  }
  // Dedupe against EVERY friction issue, open or closed: a closed finding that recurs must get a
  // recurrence comment (and a reopen when it was closed as completed), never a duplicate issue.
  // A shared pass-local cache is reused (and kept current below) so a replay pass scans once.
  const index = deps.issueIndex?.value ?? (await loadIssueIndex(deps.github, deps.config.repo));
  if (deps.issueIndex) deps.issueIndex.value = index;
  const openByFp = index.byFp;
  const openBySha = index.bySha;
  const byNumber = index.byNumber;
  const marker = deps.sweepKey ? sweepMarker(deps.sweepKey) : null;
  for (const f of byFp.values()) {
    // Match by fingerprint only: an agent-supplied `existingIssue` is untrusted — a stale or wrong
    // number would attach evidence to an unrelated finding and bypass the new-finding thresholds.
    // A replay also matches the ORIGINAL filing's fingerprint (by digest) — redaction of the kept
    // findings may have changed it, and a missed match would open a duplicate issue (issue #1078).
    // A stored original digest is authoritative: never fall back to the (possibly redacted, shared)
    // slug, or a different original that redacted to the same slug would update an unrelated issue.
    // Fall back to signal-fingerprint overlap with an issue filed earlier (issue #1382), so a reworded
    // slug still lands on the issue that covers the same signals.
    // Only fingerprints this sweep actually observed may drive overlap matching and coverage writes:
    // an unobserved one would select (and extend) an unrelated issue (issue #1382 review).
    const fps = (f.signalFingerprints ?? []).filter((fp) => deps.observed([fp]).runs > 0);
    const match =
      (f.filedFingerprintSha ? openBySha.get(f.filedFingerprintSha) : (openBySha.get(fingerprintSha(f.fingerprint)) ?? openByFp.get(f.fingerprint))) ??
      (deps.issuesForSignals?.(fps) ?? []).map((n) => byNumber.get(n)).find((i): i is FrictionIssue => i !== undefined);
    // Never trust the analyst's counts alone: take the smaller of its figure and the host recount —
    // for recurrences too, and skip one the persisted signals do not support at all.
    const seen = deps.observed(fps);
    f.occurrences = Math.min(f.occurrences, seen.occurrences);
    f.runs = Math.min(f.runs, seen.runs);
    const matchUrl = match ? match.url || `https://github.com/${deps.config.repo}/issues/${match.number}` : "";
    // Write-replay reconcile (issue #1077): this sweep already opened the issue on an earlier attempt.
    if (match && marker && match.body.includes(marker)) {
      // Persist coverage before returning (the original create's coverage write may have failed, or
      // a sibling finding overlaps this issue) — fenced by the live lease (issue #1382 review).
      if (!deps.leaseHeld()) throw new LeaseLostError("friction sweep lease lost before recording issue coverage");
      await deps.recordIssueSignals?.(match.number, fps);
      // Dedupe: a sibling finding overlapping an issue this sweep already counted must not count it twice.
      if (!result.created.includes(matchUrl)) result.created.push(matchUrl);
      continue;
    }
    if (match) {
      if (f.occurrences < 1 || f.runs < 1) {
        result.skipped++;
        continue;
      }
      if (!deps.leaseHeld()) throw new LeaseLostError("friction sweep lease lost before recording issue coverage");
      await deps.recordIssueSignals?.(match.number, fps);
      // A fixed issue's recurrences are judged mechanically by checkFixes against the deploy time:
      // signals from before the deploy must never comment on or reopen it.
      if (deps.hasFix?.(match.number)) {
        result.skipped++;
        continue;
      }
      // Re-derive eligibility after every await, right before each GitHub write: an outage declared
      // or a fix recorded while GitHub is answering (issue #1607) can exclude every cited signal or hand
      // the issue to checkFixes, and a stale view must never comment on or reopen the issue.
      const stillEligible = (): boolean => {
        if (deps.hasFix?.(match.number)) return false;
        const now = deps.observed(fps);
        f.occurrences = Math.min(f.occurrences, now.occurrences);
        f.runs = Math.min(f.runs, now.runs);
        return f.occurrences >= 1 && f.runs >= 1;
      };
      const alreadyCommented = marker !== null && (await deps.github.listComments(deps.config.repo, match.number)).some((c) => c.body.includes(marker));
      if (!stillEligible()) {
        result.skipped++;
        continue;
      }
      if (!alreadyCommented) {
        if (!deps.leaseHeld()) throw new LeaseLostError("friction sweep lease lost before posting a recurrence comment");
        await deps.github.comment(deps.config.repo, match.number, recurrenceComment(f, deps.window, deps.evidenceLinks(fps), marker, formatOccurred(deps.occurredRange?.(fps))));
      }
      // A fix that was shipped (closed as completed) has regressed → reopen. Never reopen a
      // `not_planned` close: the operator decided not to act; the comment records the recurrence.
      if (match.state === "closed" && match.stateReason === "completed" && stillEligible()) {
        if (!deps.leaseHeld()) throw new LeaseLostError("friction sweep lease lost before reopening an issue");
        await deps.github.reopen(deps.config.repo, match.number);
        match.state = "open";
        match.stateReason = null;
      }
      result.updated.push(matchUrl);
      continue;
    }
    if (f.occurrences < deps.config.minOccurrences || f.runs < deps.config.minRuns) {
      result.skipped++;
      continue;
    }
    if (!deps.leaseHeld()) throw new LeaseLostError("friction sweep lease lost before creating an issue");
    const title = redact(f.title).slice(0, 200);
    const body = issueBody(f, deps.window, deps.evidenceLinks(fps), marker, formatOccurred(deps.occurredRange?.(fps)));
    const made = await deps.github.createIssue(deps.config.repo, { title, body, labels: [FRICTION_LABEL] });
    await deps.recordIssueSignals?.(made.number, fps, true);
    // Keep the index current so a later finding/replay dedupes against this new issue (by marker or signal overlap).
    indexIssue(index, { number: made.number, url: made.url, title, body, state: "open", stateReason: null });
    result.created.push(made.url || `https://github.com/${deps.config.repo}/issues/${made.number}`);
  }
  return result;
}

/** Error prefix marking a sweep only partially drained by stranded-work adoption (issue #1623 review). */
const PARTIALLY_ADOPTED = "partially adopted by sweep";
/** The ONE guard for a holder's late terminal write (filed/failed): never over an adopted (`resumed`)
 *  sweep, nor over a partially adopted one whose remaining signals a later collect owns. */
const LATE_OUTCOME_WRITABLE = `status <> 'resumed' AND NOT (status = 'unanalysed' AND COALESCE(error, '') LIKE '${PARTIALLY_ADOPTED}%')`;

/** Persist the filing outcome onto the sweep row (status → `filed`). Idempotent overwrite (never of a `resumed` sweep). */
export async function recordFiled(data: DataLayer, sweepKey: string, res: FileResult, at: string): Promise<void> {
  // Guarded atomically like markFailed: a late outcome never overwrites an adopted (`resumed`) sweep.
  await syncTx(data.source().db, (t) =>
    t.exec(
      `UPDATE friction_sweeps SET status = 'filed', created_issues = ?, updated_issues = ?, created_count = ?, updated_count = ?, skipped_count = ?, updated_at = ? WHERE sweep_key = ? AND ${LATE_OUTCOME_WRITABLE}`,
      [res.created.join("\n") || null, res.updated.join("\n") || null, res.created.length, res.updated.length, res.skipped, at, sweepKey],
    ),
  );
  // One row per issue link so the Friction page can render each as a clickable grid link (detail
  // fields are plain text). Idempotent: a redelivered record writes the same keys.
  const db = data.source().db;
  for (const [action, urls] of [["opened", res.created], ["updated", res.updated]] as const) {
    for (const url of urls) {
      db.run("INSERT OR IGNORE INTO friction_filings (sweep_key, action, issue_url, created_at) VALUES (?, ?, ?, ?)", [sweepKey, action, url, at]);
    }
  }
}

/** The operator summary (markdown) the `friction-summary` user task renders: the window, what was
 *  swept, and a clickable link to every issue opened or updated. */
export function summaryMarkdown(
  sweep: Pick<FrictionSweepRow, "window_start" | "window_end" | "runs_swept" | "signal_count" | "fresh_window_start" | "carry_expired" | "skipped_from" | "skipped_to">,
  res: FileResult,
  baseUrl: string,
): string {
  const lines = [
    `**Friction sweep** ${sweepWindowLabel({ start: sweep.window_start, end: sweep.window_end, fresh: sweep.fresh_window_start })}`,
    "",
    `Swept ${sweep.runs_swept} agent run(s); ${sweep.signal_count} friction signal(s).`,
    ...(sweep.carry_expired ? [`Aged out ${sweep.carry_expired} carried signal(s) older than ${CARRY_MAX_AGE_MS / 3_600_000}h (not re-analysed).`] : []),
    ...(sweep.skipped_from && sweep.skipped_to
      ? [`Skipped ${sweep.skipped_from} → ${sweep.skipped_to}: backlog exceeded ${Math.round(frictionMaxLagMs() / 3_600_000)}h (not analysed).`]
      : []),
    "",
    `**Opened (${res.created.length})**`,
    ...(res.created.length > 0 ? res.created.map((u) => `- [${u}](${u})`) : ["- none"]),
    "",
    `**Updated (${res.updated.length})**`,
    ...(res.updated.length > 0 ? res.updated.map((u) => `- [${u}](${u})`) : ["- none"]),
    "",
    `Below threshold / malformed (not filed): ${res.skipped}.`,
    "",
    `Trend: [Friction page](${baseUrl}/app/pages/friction)`,
  ];
  return lines.join("\n");
}

/** The summary for a persisted sweep row — the Tasks-inbox "Decision context" of its summary task,
 *  the ONE renderer of the summary wording (the form itself is static and links the Friction page). */
export function frictionSweepSummary(row: FrictionSweepRow, baseUrl: string): string {
  const split = (v: string | null) => (v ? v.split("\n").filter((s) => s !== "") : []);
  return summaryMarkdown(row, { created: split(row.created_issues), updated: split(row.updated_issues), skipped: row.skipped_count }, baseUrl);
}

/** Pure: a navigable GitHub link for an escalation subject key (`owner/repo#N`), or null. GitHub
 *  redirects `/issues/N` to the PR when N is a PR, so one form covers PR and feature subjects. */
export function escalationSubjectUrl(subject: string | null): string | null {
  const p = parsePr(subject);
  return p ? `https://github.com/${p.repo}/issues/${p.number}` : null;
}

/** The summary task's auto-close window (the `PT24H` boundary in friction-sweep.bpmn) plus slack. */
export const FRICTION_SUMMARY_SCAN_MS = 48 * 60 * 60 * 1000;

/** Pure: whether a sweep row can still hold an open summary task — filed within the scan window. The
 *  bpmn boundary auto-closes it 24h after filing, so older sweeps need no engine round trip. */
export function frictionSummaryMayBeOpen(row: Pick<FrictionSweepRow, "status" | "updated_at">, nowIso: string): boolean {
  if (row.status !== "filed") return false;
  // Measured from FILING (`updated_at`, stamped by recordFiled), not window_end: a slow analyst may
  // file long after collection, and the 24h boundary starts at filing.
  const end = Date.parse(row.updated_at);
  const now = Date.parse(nowIso);
  return Number.isFinite(end) && Number.isFinite(now) && now - end <= FRICTION_SUMMARY_SCAN_MS;
}

/** The ONE minter of the friction sweep's app links (per-run history links in the digest, the
 *  Friction page link, the summary's page link) — display-only, classified in AGENT_FACING_URLS. */
export function frictionAppBaseUrl(): string {
  return publicBaseUrl();
}

// ── Singleton lease ──────────────────────────────────────────────────────────────────────────────

const LEASE_ID = "sweep";

interface LeaseRow {
  holder: string | null;
  expires_at: string | null;
}

function readLease(data: DataLayer): LeaseRow | null {
  return data.source().db.all<LeaseRow>("SELECT holder, expires_at FROM friction_sweep_lock WHERE id = ?", [LEASE_ID])[0] ?? null;
}

/** Whether `processInstanceKey` is still a running instance. Fail-closed: an unreadable engine counts
 *  as live (the new firing skips; the lease's own expiry still bounds the wait). */
async function instanceLive(engine: EngineClient, processInstanceKey: string): Promise<boolean> {
  try {
    const found = await engine.searchProcessInstances({ processInstanceKeys: [processInstanceKey] });
    return found.some((i) => i.processInstanceKey === processInstanceKey && i.state === "ACTIVE");
  } catch {
    return true;
  }
}

export interface LeaseResult {
  acquired: boolean;
  /** The instance holding the lease when it was NOT acquired. */
  heldBy: string | null;
}

/** Take the singleton sweep lease for `holder` with one atomic conditional write. Re-entrant for the
 *  same holder (a retried job). A lease held by another instance is taken over only when it has
 *  expired or its holder is no longer running (crashed / cancelled); otherwise the caller must skip. */
export async function acquireLease(data: DataLayer, engine: EngineClient, holder: string, now: Date, leaseMs: number): Promise<LeaseResult> {
  const at = now.toISOString();
  const expires = new Date(now.getTime() + leaseMs).toISOString();
  const cur = readLease(data);
  if (cur?.holder && cur.holder !== holder) {
    const expired = !cur.expires_at || Date.parse(cur.expires_at) <= now.getTime();
    if (!expired && (await instanceLive(engine, cur.holder))) return { acquired: false, heldBy: cur.holder };
  }
  const db = data.open();
  const res =
    cur === null
      ? await db.exec("INSERT OR IGNORE INTO friction_sweep_lock (id, holder, expires_at, acquired_at, updated_at) VALUES (?, ?, ?, ?, ?)", [
          LEASE_ID,
          holder,
          expires,
          at,
          at,
        ])
      : await db.exec(
          "UPDATE friction_sweep_lock SET holder = ?, expires_at = ?, acquired_at = ?, updated_at = ? WHERE id = ? AND holder IS ? AND expires_at IS ?",
          [holder, expires, at, at, LEASE_ID, cur.holder, cur.expires_at],
        );
  if (res.changed === 1) return { acquired: true, heldBy: null };
  // Lost a race with a concurrent acquirer: report who holds it now.
  const after = readLease(data);
  return after?.holder === holder ? { acquired: true, heldBy: null } : { acquired: false, heldBy: after?.holder ?? null };
}

/** Release the lease iff `holder` still holds it (a taken-over holder can never free its successor). */
export async function releaseLease(data: DataLayer, holder: string, now: Date): Promise<boolean> {
  // Queued via syncTx so an unrelated handler's rollback on the shared connection cannot undo it.
  const res = await syncTx(data.source().db, (t) =>
    t.exec("UPDATE friction_sweep_lock SET holder = NULL, expires_at = NULL, updated_at = ? WHERE id = ? AND holder = ?", [now.toISOString(), LEASE_ID, holder]),
  );
  return res.changed === 1;
}

/** The current lease holder (null when free) — for tests and the page. */
export function leaseHolder(data: DataLayer): string | null {
  return readLease(data)?.holder ?? null;
}

/** Whether a sweep holds an UNEXPIRED lease at `now` (issue #2030 review): an expired holder is
 *  takeover-eligible in {@link acquireLease}, so it must not delay a prompt re-sweep either. */
export function leaseLive(data: DataLayer, now: Date): boolean {
  const cur = readLease(data);
  return !!cur?.holder && !!cur.expires_at && Date.parse(cur.expires_at) > now.getTime();
}

/** Record a skipped firing ("sweep already running") as its own sweep row, so the Friction page shows it. */
export async function recordSkipped(data: DataLayer, sweepKey: string, heldBy: string | null, now: Date): Promise<void> {
  const at = now.toISOString();
  await syncTx(data.source().db, (t) =>
    t.exec(
      "INSERT OR IGNORE INTO friction_sweeps (sweep_key, window_start, window_end, status, runs_swept, signal_count, digest, created_at, updated_at) VALUES (?, ?, ?, 'skipped', 0, 0, ?, ?, ?)",
      [sweepKey, at, at, `skipped: sweep already running${heldBy ? ` (held by ${heldBy})` : ""}`, at, at],
    ),
  );
}

/** Mark a sweep row `failed` (the filing step errored after collection). When `findings` are given
 *  they are kept (redacted) so {@link replayFailedFilings} can re-file them later (issue #1078). */
export async function markFailed(data: DataLayer, sweepKey: string, error: string, now: Date, findings?: readonly FrictionFinding[]): Promise<void> {
  // Queued via syncTx (never joining another handler's open, awaiting transaction on the shared
  // connection, whose rollback would discard the failed status and the kept findings).
  const err = redact(`failed: ${error}`).slice(0, 2000);
  // Record each finding's ORIGINAL fingerprint digest before redaction can alter it (issue #1078).
  const kept =
    findings && findings.length > 0
      ? serialiseRedacted(findings.map((f) => ({ ...f, filedFingerprintSha: f.filedFingerprintSha ?? fingerprintSha(f.fingerprint) })))
      : null;
  await syncTx(data.source().db, (t) =>
    // Never overwrite an adopted (`resumed`) sweep (issue #1623 review): an expired holder's
    // in-flight filing can settle after a successor moved its signals away.
    t.exec(`UPDATE friction_sweeps SET status = 'failed', error = ?, findings = COALESCE(?, findings), updated_at = ? WHERE sweep_key = ? AND ${LATE_OUTCOME_WRITABLE}`, [
      err,
      kept,
      now.toISOString(),
      sweepKey,
    ]),
  );
}

/** How many times one failed sweep's filing is replayed before it is left `failed` for an operator. */
export const MAX_FILING_REPLAYS = 5;

/** Failed sweeps still eligible for replay (kept findings, attempts below the cap), oldest first. */
export function replayableSweeps(data: DataLayer, excludeKey = ""): FrictionSweepRow[] {
  return data
    .source()
    .db.all<FrictionSweepRow>(
      "SELECT * FROM friction_sweeps WHERE status = 'failed' AND findings IS NOT NULL AND findings <> '' AND replay_attempts < ? AND sweep_key <> ? ORDER BY created_at, sweep_key",
      [MAX_FILING_REPLAYS, excludeKey],
    );
}

export interface ReplayDeps {
  github: FrictionGithub;
  config: FrictionConfig;
  /** Whether the REPLAYING sweep still holds the singleton lease (re-checked before every write). */
  leaseHeld: () => boolean;
}

export interface ReplayResult {
  replayed: string[];
  failed: string[];
}

/** Durable replay of failed filings (issue #1078): re-file every failed sweep's kept findings under
 *  ITS OWN sweep key, so the per-sweep markers reconcile anything the failed attempt already wrote
 *  (issue #1077) — a replay never duplicates an issue or a comment. Run by the lease-holding sweep
 *  in its release step (every outcome, incl. no-op sweeps). Success marks the old sweep `filed`; failure bumps `replay_attempts`. A lost
 *  lease stops the pass immediately (the successor replays instead). */
/** The sweep's release step (issue #1073/#1078), shared by EVERY outcome — filed, no-op (no new
 *  signals), failed, analyst SLA: while `holder` still holds the lease, replay earlier failed filings
 *  (best-effort), THEN run the canonical fix check (issue #1526 — after the replay persisted any
 *  failed filing's issue coverage, so a replayed post-deploy recurrence is judged a regression rather
 *  than the fix being closed as verified), then release the lease. Returns whether the lease was released. */
export async function replayAndRelease(
  data: DataLayer,
  holder: string,
  deps: Omit<ReplayDeps, "leaseHeld">,
  now: () => Date,
  onReplay: (r: ReplayResult | { error: string }) => void = () => {},
  onFixes: (r: FixCheckResult | { error: string }) => void = () => {},
): Promise<boolean> {
  if (holder === "") return false;
  const leaseHeld = (): boolean => leaseHeldBy(data, holder, now());
  if (leaseHeld()) {
    try {
      const r = await replayFailedFilings(data, { ...deps, leaseHeld }, now(), holder, holder, now);
      if (r.replayed.length + r.failed.length > 0) onReplay(r);
    } catch (err) {
      onReplay({ error: String(err) });
    }
  }
  if (leaseHeld()) {
    // Issue #1623: a sweep still `collected` at release never got findings (the analyst SLA elapsed):
    // mark it `unanalysed` so the next sweep's collect adopts its signals and re-runs the analysis.
    await syncTx(data.source().db, (t) => {
      if (!leaseHeld()) return;
      t.exec("UPDATE friction_sweeps SET status = 'unanalysed', updated_at = ? WHERE sweep_key = ? AND status = 'collected'", [now().toISOString(), holder]);
    });
  }
  if (leaseHeld()) {
    try {
      // Verification needs THIS sweep's successful collection: a failed read commits no sweep row and
      // leaves stale run-log entries, so a new recurrence may be unread (regressions are still judged).
      const collected =
        data.source().db.all<{ n: number }>("SELECT COUNT(*) AS n FROM friction_sweeps WHERE sweep_key = ? AND status <> 'skipped'", [holder])[0]?.n > 0;
      const fixes = await checkFixes({ data, github: deps.github, repo: deps.config.repo, verifyRuns: deps.config.verifyRuns, leaseHeld, now: now(), allowVerify: collected });
      if (fixes.regressed.length + fixes.verified.length > 0) onFixes(fixes);
    } catch (err) {
      // A failed fix check is retried by the next sweep's release step.
      onFixes({ error: String(err) });
    }
  }
  return releaseLease(data, holder, now());
}

/** Synchronous success bookkeeping for a replay (mirrors {@link recordFiled}); callers fence it. */
function recordReplayFiled(db: SyncTx, sweepKey: string, res: FileResult, at: string): void {
  db.exec(
    "UPDATE friction_sweeps SET status = 'filed', error = NULL, replay_attempts = replay_attempts + 1, created_issues = ?, updated_issues = ?, created_count = ?, updated_count = ?, skipped_count = ?, updated_at = ? WHERE sweep_key = ?",
    [res.created.join("\n") || null, res.updated.join("\n") || null, res.created.length, res.updated.length, res.skipped, at, sweepKey],
  );
  for (const [action, urls] of [["opened", res.created], ["updated", res.updated]] as const) {
    for (const url of urls) {
      db.exec("INSERT OR IGNORE INTO friction_filings (sweep_key, action, issue_url, created_at) VALUES (?, ?, ?, ?)", [sweepKey, action, url, at]);
    }
  }
}

export async function replayFailedFilings(data: DataLayer, deps: ReplayDeps, now: Date, excludeKey = "", holder?: string, clock: () => Date = () => now): Promise<ReplayResult> {
  const out: ReplayResult = { replayed: [], failed: [] };
  // One dedupe scan per pass, not per replayed sweep (kept current with every create/reopen).
  const issueIndex: { value?: FrictionIssueIndex } = {};
  for (const row of replayableSweeps(data, excludeKey)) {
    if (!deps.leaseHeld()) break;
    const { findings, malformed } = parseFindings(row.findings ?? "", { trusted: true });
    const key = row.sweep_key;
    try {
      const res = await fileFindings(
        {
          github: deps.github,
          config: deps.config,
          window: { start: row.window_start, end: row.window_end },
          observed: (fps) => observedSignalCounts(data, key, fps),
          leaseHeld: deps.leaseHeld,
          evidenceLinks: (fps) => signalRunUrls(data, key, fps),
          occurredRange: (fps) => signalTimeRange(data, key, fps),
          issuesForSignals: (fps) => issuesCoveringSignals(data, deps.config.repo, fps),
          // Fence coverage writes with the REPLAYING holder, not the failed sweep's key.
          recordIssueSignals: (n, fps, created) => recordIssueSignals(data, deps.config.repo, n, fps, clock, created ? undefined : holder),
          hasFix: (n) => fixFor(data, deps.config.repo, n) !== null,
          sweepKey: key,
          issueIndex,
        },
        findings,
        malformed,
      );
      // Fence the bookkeeping INSIDE a queued synchronous transaction (syncTx): the lease re-check and
      // the writes are one critical section that never joins another handler's open, awaiting
      // transaction on the shared connection (whose rollback would silently discard them).
      const held = await syncTx(data.source().db, (t) => {
        if (!deps.leaseHeld()) return false;
        recordReplayFiled(t, key, res, now.toISOString());
        return true;
      });
      if (!held) break;
      out.replayed.push(key);
    } catch (err) {
      // Lease loss is not a filing failure: it must not consume a replay attempt (the successor
      // replays instead), and an expired holder writes nothing.
      if (err instanceof LeaseLostError) break;
      // A failed replay may have committed a GitHub write whose response was lost (e.g. createIssue
      // landed, then a 502): the cached index no longer mirrors GitHub, so drop it and let the next
      // replay re-list and reconcile instead of filing a duplicate.
      issueIndex.value = undefined;
      const held = await syncTx(data.source().db, (t) => {
        if (!deps.leaseHeld()) return false;
        t.exec("UPDATE friction_sweeps SET error = ?, replay_attempts = replay_attempts + 1, updated_at = ? WHERE sweep_key = ?", [
          redact(`failed (replay): ${String(err)}`).slice(0, 2000),
          now.toISOString(),
          key,
        ]);
        return true;
      });
      if (!held) break;
      out.failed.push(key);
    }
  }
  return out;
}
