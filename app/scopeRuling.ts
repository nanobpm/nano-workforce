// Canonical operator scope rulings (issue #1704).
//
// The same closing-scope question ("may this PR close #N while <remainder> is deferred?") recurred
// round after round on a PR because agents asked it as FREE-FORM wait-answer questions: those
// completions never set `scopeAnswer` / `scopeAnsweredBy` (only the scope-integrity gate's own
// escalation does — `scopePending`), so the scope classifier never saw a ruling, and the free-form
// wording changed every round so the #806 adjudication memory (keyed by the question's TEXT
// fingerprint) never matched either.
//
// This module is the ONE typed route for a closing-scope question:
//   • an agent (review round, or the scope classifier itself) reports the TYPED request
//     `scopeRulingIssue` / `scopeRulingRemainder` / `scopeRulingEvidence` instead of free text;
//   • `pr.persist-escalation` renders it as a canonical `Scope integrity:` escalation carrying a
//     machine-readable MATERIAL marker and sets `scopePending`, so the answer flows through the
//     existing provenance path (`record-answer` derives `scopeAnsweredBy` from the completion's auth
//     identity — never from text);
//   • the durable adjudication store keys such a question by its MATERIAL scope (PR + affected issue
//     + material evidence), not its wording, so an operator ruling is reused across equivalent rounds
//     and reopened only when the remainder/evidence materially changes or a different issue is named.
// Only operator (human) rulings are ever replayed onto a scope escalation (`mayAutoReplayAdjudication`).
import { createHash } from "node:crypto";
import { SCOPE_ESCALATION_PREFIX } from "./scopeDecision.ts";

/** A typed closing-scope ruling request. */
export interface ScopeRulingRequest {
  /** The affected (closing-keyword) issue number, in the PR's repository. */
  issue: number;
  /** The undelivered remainder, in prose. */
  remainder: string;
  /** Material scope evidence items (acceptance criteria / deliverables left undelivered). */
  evidence: string[];
}

function own(vars: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(vars, key)?.value;
}

function positiveInt(v: unknown): number | undefined {
  const n = typeof v === "string" && /^\s*#?\d+\s*$/u.test(v) ? Number(v.replace("#", "")) : v;
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : undefined;
}

/** Split newline-separated evidence (a scalar, so it can ride a data envelope) into trimmed items. */
export function splitEvidence(v: unknown): string[] {
  if (typeof v !== "string") return [];
  return v
    .split(/\r?\n/u)
    .map((l) => l.replace(/^\s*[-*]\s+/u, "").trim())
    .filter((l) => l !== "");
}

/** Parse the typed request from job variables, or undefined when absent/invalid (a request needs a
 *  valid issue number and a non-blank remainder). */
export function parseScopeRulingRequest(vars: object): ScopeRulingRequest | undefined {
  const issue = positiveInt(own(vars, "scopeRulingIssue"));
  const rawRemainder = own(vars, "scopeRulingRemainder");
  const remainder = typeof rawRemainder === "string" ? rawRemainder.trim() : "";
  if (issue === undefined || remainder === "") return undefined;
  return { issue, remainder, evidence: splitEvidence(own(vars, "scopeRulingEvidence")) };
}

const STOP = new Set(["the", "and", "for", "with", "that", "this", "from", "into", "not", "are", "was", "will", "still", "only", "also", "remaining", "remainder", "deferred", "undelivered", "missing", "part", "half"]);

function normItem(s: string): string {
  return s
    .normalize("NFC")
    .toLowerCase()
    .replace(/^\s*[-*•]\s+/u, "")
    .replace(/[`*_"'“”‘’]/gu, "")
    .replace(/[.,;:!?)\]]+$/u, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/** The MATERIAL scope items of a request: the normalised evidence items when given (the material
 *  contract) plus the distinct content words of the remainder (numeric tokens at any length). Issue/PR refs and code spans in the
 *  remainder are always included. Sorted and de-duplicated, so reordering, punctuation, casing, and
 *  bullet style never change it — only adding/removing/changing a material item does. */
export function materialItems(req: ScopeRulingRequest): string[] {
  const items = new Set<string>();
  for (const m of req.remainder.matchAll(/(?:[\w.-]+\/[\w.-]+)?#\d+|`[^`]+`/gu)) items.add(normItem(m[0]));
  // Evidence items AND the remainder's content words are both material: evidence alone would let an
  // added remainder deliverable ("… and database migration deferred") keep the old key and replay a
  // stale ruling. Numeric tokens are kept at any length ("2" vs "9 harnesses" must differ).
  for (const e of req.evidence.map(normItem)) if (e !== "") items.add(e);
  for (const w of normItem(req.remainder).split(/[^\p{L}\p{N}/#._-]+/u)) {
    const t = w.replace(/^[._-]+|[._-]+$/gu, "");
    if (t === "" || STOP.has(t)) continue;
    if (t.length >= 3 || /\p{N}/u.test(t)) items.add(t);
  }
  return [...items].sort();
}

/** Material fingerprint of a request: issue + material items. Wording-only edits keep it stable. */
export function scopeMaterialFingerprint(req: ScopeRulingRequest): string {
  return createHash("sha256")
    .update(`issue:${req.issue}\n${materialItems(req).join("\n")}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}

const MARKER_RE = /<!--\s*nwf:scope-ruling issue=(\d+) material=([0-9a-f]{8,64})\s*-->/u;
const ANY_MARKER_RE = /<!--\s*nwf:scope-ruling[^>]*-->/gu;

/** The hidden marker that carries a scope question's material identity. */
export function scopeRulingMarker(req: ScopeRulingRequest): string {
  return `<!-- nwf:scope-ruling issue=${req.issue} material=${scopeMaterialFingerprint(req)} -->`;
}

/** Remove any (possibly forged) scope-ruling marker from untrusted text. */
export function stripScopeRulingMarkers(text: string): string {
  return text.replace(ANY_MARKER_RE, "").trim();
}

/** Parse the marker from a scope escalation question. Only a question carrying the canonical
 *  `Scope integrity:` prefix is honoured. */
export function parseScopeRulingMarker(question: string | null | undefined): { issue: number; material: string } | undefined {
  if (typeof question !== "string" || !question.startsWith(SCOPE_ESCALATION_PREFIX)) return undefined;
  const m = MARKER_RE.exec(question);
  return m ? { issue: Number(m[1]), material: m[2] } : undefined;
}

/** The adjudication fingerprint of a canonical scope question (material identity), or undefined for
 *  any other question (which keeps the #806 text fingerprint). */
export function scopeAdjudicationFingerprint(question: string | null | undefined): string | undefined {
  const m = parseScopeRulingMarker(question);
  return m ? `scope-ruling:${m.issue}:${m.material}` : undefined;
}

/** Render the canonical scope-ruling escalation question: the `Scope integrity:` prefix, the PR, the
 *  affected issue, the remainder and the material evidence, plus the material marker. `lead` is the
 *  agent's/classifier's own sentence (untrusted: any marker in it is stripped, and a leading prefix is
 *  not doubled). */
export function scopeRulingQuestion(input: { repo: string; prNumber: number | undefined; prUrl?: string | null; lead?: string | null; req: ScopeRulingRequest }): string {
  const { req } = input;
  let lead = stripScopeRulingMarkers(input.lead ?? "");
  if (lead.startsWith(SCOPE_ESCALATION_PREFIX)) lead = lead.slice(SCOPE_ESCALATION_PREFIX.length).trim();
  if (lead === "") lead = `may this PR close ${input.repo}#${req.issue} while the remainder below is undelivered?`;
  const pr = input.prUrl?.trim() || (input.prNumber !== undefined ? `${input.repo}#${input.prNumber}` : input.repo);
  const evidence = req.evidence.length > 0 ? req.evidence.map((e) => `  - ${stripScopeRulingMarkers(e)}`) : ["  - (none listed)"];
  return [
    `${SCOPE_ESCALATION_PREFIX}${lead}`,
    "",
    `- PR: ${pr}`,
    `- Affected issue: ${input.repo}#${req.issue}`,
    `- Undelivered remainder: ${stripScopeRulingMarkers(req.remainder)}`,
    "- Material scope evidence:",
    ...evidence,
    "",
    "Only an operator answer is a ruling; it is reused for equivalent rounds and reopened if the remainder or evidence changes materially.",
    scopeRulingMarker(req),
  ].join("\n");
}
