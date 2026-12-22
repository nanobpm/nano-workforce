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
  /** The affected (closing-keyword) issue number. */
  issue: number;
  /** The affected issue's repository (`owner/name`) when it is not the PR's own; resolved to the PR's
   *  repository by the router, so the fingerprint always names a fully-qualified issue. */
  repo?: string;
  /** The undelivered remainder, in prose. */
  remainder: string;
  /** Material scope evidence items (acceptance criteria / deliverables left undelivered). */
  evidence: string[];
}

const REPO_RE = /^[\w.-]+\/[\w.-]+$/u;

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
  const rawRepo = own(vars, "scopeRulingRepo");
  const repo = typeof rawRepo === "string" && rawRepo.trim() !== "" ? rawRepo.trim() : undefined;
  // A malformed repo is not silently dropped onto the PR's repo (that would name the wrong issue).
  if (repo !== undefined && !REPO_RE.test(repo)) return undefined;
  return { issue, remainder, evidence: splitEvidence(own(vars, "scopeRulingEvidence")), ...(repo ? { repo: repo.toLowerCase() } : {}) };
}

// Words that carry no material scope ANYWHERE: articles and auxiliaries. Everything else is material by
// default (a modifier like `pending` in "Export pending invoices", or `deferred` in "Support deferred
// constraints", changes the deliverable). Deferral PHRASING is dropped only where it is phrasing: a
// deferral verb after an auxiliary/adverb ("is deferred", "has been postponed", "still deferred") or
// trailing its clause ("CLI deferred", "export left for later"). Negation is NOT dropped — it is
// canonicalised to `not` and kept in its clause, so "CLI is not deferred; migration is deferred" never
// collides with the swapped scope. A backtick-quoted literal (`pending`) is never dropped.
const FILLER = new Set(["a", "an", "the", "is", "are", "was", "were", "be", "been", "being", "has", "have", "had", "will", "would", "should"]);
const DEFERRAL = new Set(["deferred", "defer", "defers", "deferring", "postponed", "postpone", "punted", "delayed"]);
/** Adverbs that are wording only when they qualify a deferral verb ("still deferred"). */
const DEFERRAL_ADVERB = new Set(["still", "currently", "now", "yet", "also"]);
/** Words that are deferral phrasing only at the END of a clause ("left for later", "until a follow-up"). */
const DEFERRAL_TAIL = new Set([...DEFERRAL, ...DEFERRAL_ADVERB, "left", "for", "until", "to", "later", "follow-up", "followup", "undelivered", "outstanding", "remaining", "pending", "missing"]);
/** Tokens that make a trailing run deferral PHRASING. Without one, a trailing `pending` / `missing` /
 *  `for` / `to` is a material modifier ("export pending" ≠ "export", "migrate to" ≠ "migrate"), so it is
 *  kept (issue #1786: stripping it unconditionally collided distinct deliverables). */
const DEFERRAL_ANCHOR = new Set([...DEFERRAL, "later", "follow-up", "followup", "undelivered"]);
/** Trailing-run words that are pure connectors ("left for", "until"), never material modifiers. */
const DEFERRAL_CONNECTOR = new Set([...DEFERRAL_ADVERB, "left", "for", "until", "to"]);
const NEGATION = new Set(["not", "no", "never", "isnt", "arent", "wasnt", "werent", "wont", "isn't", "aren't", "wasn't", "weren't", "won't", "n't"]);
/** Prefix marking a token that came from a backtick-quoted literal (never filler). */
const LITERAL = "\u2063";

function normText(s: string): string {
  // Only Markdown EMPHASIS asterisks are formatting (`**cli**`, `*cli*`); a literal `*` (`src/*.ts`,
  // `int*`) is material and kept. Backticks are formatting too, but the words they quote are literals:
  // mark them so the filler/deferral rules never drop a quoted identifier.
  return s
    .normalize("NFKC")
    .replace(/[\u2063\u2064]/gu, "")
    .toLowerCase()
    .replace(/\*\*(?=\S)([^*]*?\S)\*\*/gu, "$1")
    .replace(/(^|[\s(])\*(?=[^\s*])([^*]*?[^\s*])\*(?=$|[\s).,;:!?])/gu, "$1$2")
    .replace(/`([^`]*)`/gu, (_m, inner: string) => inner.replace(/(^|\s)(?=\S)/gu, `$1${LITERAL}`))
    .replace(/[`"“”]/gu, "")
    .replace(/[‘’]/gu, "'");
}

/** One clause as an ORDERED token sequence: articles/auxiliaries and deferral phrasing dropped,
 *  negation canonicalised, every other token (short identifiers like `ui`/`db` and numbers included)
 *  kept in order. */
function clauseKey(clause: string): string {
  // Comparison operators and `%` are MATERIAL (`latency < 100 ms` vs `> 100 ms`): canonicalise them to
  // spaced standalone tokens so spacing is wording-only but a changed operator changes the key.
  const spaced = clause
    // Symbol spacing splits a token; a backtick-quoted literal must stay literal in EVERY piece
    // (`$a` → `$` `a`, never a bare filler `a`), so the literal marker is re-applied per piece.
    .split(/(\s+)/u)
    // The marker may follow punctuation within the word (`(\`$a\`)`), so literal provenance starts AT the
    // marker, not only at a word start.
    .map((w) => {
      const at = w.indexOf(LITERAL);
      if (at < 0) return w;
      return w.slice(0, at) + w.slice(at).replace(/(<=|>=|!=|==|<>|=>|&&|\|\||<|>|=|%|~|\^|\$|&|\||@|≤|≥|≠)/gu, ` ${LITERAL}$1 ${LITERAL}`);
    })
    .join("")
    .replace(/≤/gu, "<=")
    .replace(/≥/gu, ">=")
    .replace(/≠/gu, "!=")
    .replace(/(<=|>=|!=|==|<>|=>|&&|\|\||<|>|=|%|~|\^|\$|&|\||@)/gu, " $1 ")
    // A digit-grouping comma (`1,000`) is part of the number, not a separator (`1,000` ≠ `1 000`).
    .replace(/(\p{N}),(?=\p{N})/gu, "$1\u2064");
  // `+` is an identifier character (C vs C++), as are `#`, `/`, `.`, `_`, `'`, `-`, and a literal `*`.
  const raws: { t: string; lit: boolean }[] = [];
  for (const raw0 of spaced.split(/\s+|[^\p{L}\p{N}/#._'+*<>=!%~^$&|@\u2063\u2064-]+/u)) {
    const lit = raw0.includes(LITERAL);
    // A leading minus or decimal point before a digit is a SIGN / fraction (`>= -10`, `.5`, `-.5`), not
    // formatting: keep it.
    const t = raw0.replaceAll(LITERAL, "").replace(/^(?:[_']|\.(?![\p{N}\p{L}])|-(?!\.?\p{N}))+|[._'-]+$/gu, "");
    if (t !== "") raws.push({ t, lit });
  }
  const phrasing = (i: number) => !raws[i].lit && (FILLER.has(raws[i].t) || DEFERRAL_ADVERB.has(raws[i].t));
  // `drop` marks qualified deferral phrasing removed from the key but still visible to the trailing-run
  // anchor check, so "is deferred for now" ≡ "deferred for now".
  const toks: { t: string; lit: boolean; drop?: boolean }[] = [];
  for (let i = 0; i < raws.length; i++) {
    const { t, lit } = raws[i];
    if (!lit && FILLER.has(t)) continue;
    // A deferral verb qualified by an auxiliary/adverb ("is deferred", "has been postponed", "still
    // deferred") is phrasing; a bare one mid-clause ("support deferred constraints") is a material modifier.
    if (!lit && DEFERRAL.has(t) && i > 0 && phrasing(i - 1)) {
      toks.push({ t, lit, drop: true });
      continue;
    }
    // An adverb directly qualifying a deferral verb ("still deferred") is phrasing too.
    if (!lit && DEFERRAL_ADVERB.has(t) && raws[i + 1] && !raws[i + 1].lit && DEFERRAL.has(raws[i + 1].t)) continue;
    toks.push({ t: !lit && NEGATION.has(t) ? "not" : t, lit });
  }
  // Trailing deferral phrasing ("CLI deferred", "export left for later") — only a run that carries a
  // deferral ANCHOR is phrasing; an unanchored trailing `pending` / `to` stays material.
  let tail = toks.length;
  while (tail > 0 && !toks[tail - 1].lit && (toks[tail - 1].drop || DEFERRAL_TAIL.has(toks[tail - 1].t))) tail--;
  // Cut at the FIRST anchor (or qualified deferral), then drop only the connector words before it: a
  // material modifier preceding the deferral ("export pending is deferred") is kept.
  const anchor = toks.findIndex((x, j) => j >= tail && (x.drop || DEFERRAL_ANCHOR.has(x.t)));
  if (anchor >= 0) {
    let cut = anchor;
    while (cut > tail && DEFERRAL_CONNECTOR.has(toks[cut - 1].t)) cut--;
    toks.length = cut;
  }
  const out = toks.filter((x) => !x.drop).map((x) => x.t.replaceAll("\u2064", ","));
  return out.join(" ");
}

/** Clauses of a text. A text is first split into SENTENCES (`;`, `.`, `!`, `?`, newline);
 *  parentheticals (brackets, dashes) stay inside their sentence.
 *  A sentence without negation is further split on list commas and `and`/`while`/`but`/`plus`, so
 *  reordering list items is wording-only. A sentence that carries negation is kept WHOLE (ordered):
 *  a coordinated predicate shares its negation ("CLI and migration are not deferred"), and splitting it
 *  would detach the negation from all but one conjunct — so negated scope fails closed to order-sensitive. */
function clauses(text: string): string[] {
  const out: string[] = [];
  // Brackets and dashes are NOT sentence breaks: a parenthetical stays inside its sentence, so the sentence's
  // negation still governs it and merely adding parentheses is wording-only.
  for (const sentence of normText(text).split(/[;.!?\n]+(?:\s|$)|[;\n]/u)) {
    const whole = clauseKey(sentence);
    if (whole === "" || whole === "not") continue;
    if (whole.split(" ").includes("not")) {
      out.push(whole);
      continue;
    }
    // A colon label (`Windows: CLI and migration`) qualifies EVERY list item after it, so each split
    // item keeps its label — moving a deliverable between labels changes the key.
    const labelled = /^([^:]*\S)\s*:\s+(.*)$/su.exec(sentence);
    const label = labelled ? clauseKey(labelled[1]) : "";
    // A label that is pure deferral phrasing (`Deferred: …`) qualifies nothing: drop it, keep its body.
    const body = labelled ? labelled[2] : sentence;
    for (const part of body.split(/,+(?:\s|$)|\s(?:and|while|but|plus|as well as)\s/u)) {
      const k = clauseKey(part);
      if (k !== "") out.push(label !== "" && labelled ? `${label} : ${k}` : k);
    }
  }
  return out;
}

/** The MATERIAL scope items of a request: the normalised evidence items plus the remainder's clauses,
 *  each an ordered token sequence (filler words dropped, negation kept with its clause). Sorted and
 *  de-duplicated, so clause order, punctuation, casing, bullet style and deferral phrasing never change
 *  it — but a changed, added, removed, or negation-swapped deliverable does. */
export function materialItems(req: ScopeRulingRequest): string[] {
  const items = new Set<string>();
  // Untrusted markers are stripped first (as the rendered question does), so an appended marker never
  // changes the material identity of an otherwise identical remainder/evidence.
  for (const e of req.evidence) for (const c of clauses(stripScopeRulingMarkers(e).replace(/^\s*[-*•]\s+/u, ""))) items.add(`e:${c}`);
  for (const c of clauses(stripScopeRulingMarkers(req.remainder))) items.add(`r:${c}`);
  return [...items].sort();
}

/** What an approval is BOUND to beyond the material scope (issue #1786): the PR whose diff the ruling
 *  covers (its closing keyword lives in that PR's diff/body) and the decision asked. A ruling on one PR
 *  never replays onto another PR's diff, and a change to the decision question invalidates it. */
export interface ScopeRulingBinding {
  /** The PR the ruling covers, `owner/name#N` (case-insensitive). */
  pr?: string;
}

/** Material fingerprint of a request: decision version + bound PR + affected issue (repo-qualified) +
 *  material items. Each component is length-delimited (JSON), so no concatenation of distinct parts
 *  collides. */
export function scopeMaterialFingerprint(req: ScopeRulingRequest, binding: ScopeRulingBinding = {}): string {
  const issue = req.repo ? `${req.repo.toLowerCase()}#${req.issue}` : `${req.issue}`;
  const decision = createHash("sha256").update(canonicalScopeDecision("{issue}"), "utf8").digest("hex").slice(0, 16);
  return createHash("sha256")
    .update(JSON.stringify({ decision, pr: binding.pr?.trim().toLowerCase() ?? null, issue, items: materialItems(req) }), "utf8")
    .digest("hex")
    .slice(0, 32);
}

const MARKER_RE = /<!--\s*nwf:scope-ruling v=3 issue=(\d+) material=([0-9a-f]{8,64})\s*-->/u;
const ANY_MARKER_RE = /<!--\s*nwf:scope-ruling[^>]*-->/gu;

/** The hidden marker that carries a scope question's material identity. */
export function scopeRulingMarker(req: ScopeRulingRequest, binding: ScopeRulingBinding = {}): string {
  return `<!-- nwf:scope-ruling v=3 issue=${req.issue} material=${scopeMaterialFingerprint(req, binding)} -->`;
}

/** Remove any (possibly forged) scope-ruling marker from untrusted text. */
export function stripScopeRulingMarkers(text: string): string {
  // Strip until stable: a nested forgery (`<!-- nwf:scope-rul<!-- … -->ing … -->`) re-forms a marker
  // after a single pass.
  let prev: string;
  let out = text;
  do {
    prev = out;
    out = out.replace(ANY_MARKER_RE, "");
  } while (out !== prev);
  return out.trim();
}

/** Parse the marker from a scope escalation question. Only a question carrying the canonical
 *  `Scope integrity:` prefix is honoured. */
export function parseScopeRulingMarker(question: string | null | undefined): { issue: number; material: string } | undefined {
  if (typeof question !== "string" || !question.startsWith(SCOPE_ESCALATION_PREFIX)) return undefined;
  const m = MARKER_RE.exec(question);
  return m ? { issue: Number(m[1]), material: m[2] } : undefined;
}

/** Whether a question carries a scope-ruling marker this build does not support (e.g. a retired
 *  version, or a malformed one). Such a question is NOT markerless: falling back to its text key would
 *  let a ruling decided under a retired material identity carry into later rounds (issue #1794 review),
 *  so every ledger/fallback consumer must reject it. A genuinely markerless question returns false. */
export function hasUnsupportedScopeRulingMarker(question: string | null | undefined): boolean {
  if (typeof question !== "string") return false;
  return /<!--\s*nwf:scope-ruling[^>]*-->/u.test(question) && parseScopeRulingMarker(question) === undefined;
}

/** The adjudication fingerprint of a canonical scope question (material identity), or undefined for
 *  any other question (which keeps the #806 text fingerprint). */
export function scopeAdjudicationFingerprint(question: string | null | undefined): string | undefined {
  const m = parseScopeRulingMarker(question);
  return m ? `scope-ruling:${m.issue}:${m.material}` : undefined;
}

/** The ONE fixed decision question every scope ruling asks. The agent's own wording is never the
 *  question (opposite phrasings like "use Part of?" vs "keep Closes?" would share a material key, so an
 *  operator's "yes" could replay onto the opposite decision); it is shown only as context. Markers
 *  before `v=3` (issue #1786: unbound to the PR/decision, and keyed by a collision-prone normaliser) and
 *  before `v=2` (whose answers may have been to an ambiguous agent question) no longer parse, so those
 *  rulings are never replayed. */
export function canonicalScopeDecision(issueRef: string): string {
  return `may this PR keep its closing keyword for ${issueRef} (closing the issue) while the remainder below is undelivered? Answer yes to close it, or no to switch to a non-closing reference (e.g. "Part of").`;
}

/** Render the canonical scope-ruling escalation question: the `Scope integrity:` prefix, the fixed
 *  decision, the PR, the affected issue, the remainder and the material evidence, plus the material
 *  marker. `lead` is the agent's/classifier's own sentence — untrusted context only (any marker in it is
 *  stripped, a leading prefix is not doubled). */
export function scopeRulingQuestion(input: { repo: string; prNumber: number | undefined; prUrl?: string | null; lead?: string | null; req: ScopeRulingRequest }): string {
  // Always fingerprint a fully-qualified issue: a local #12 and a cross-repo x/y#12 never share a key.
  const req: ScopeRulingRequest = { ...input.req, repo: (input.req.repo ?? input.repo).toLowerCase() };
  const issueRef = `${req.repo}#${req.issue}`;
  let lead = stripScopeRulingMarkers(input.lead ?? "").replace(/\s+/gu, " ");
  if (lead.startsWith(SCOPE_ESCALATION_PREFIX)) lead = lead.slice(SCOPE_ESCALATION_PREFIX.length).trim();
  const pr = input.prUrl?.trim() || (input.prNumber !== undefined ? `${input.repo}#${input.prNumber}` : input.repo);
  const evidence = req.evidence.length > 0 ? req.evidence.map((e) => `  - ${stripScopeRulingMarkers(e)}`) : ["  - (none listed)"];
  return [
    `${SCOPE_ESCALATION_PREFIX}${canonicalScopeDecision(issueRef)}`,
    "",
    `- PR: ${pr}`,
    `- Affected issue: ${issueRef}`,
    `- Undelivered remainder: ${stripScopeRulingMarkers(req.remainder)}`,
    "- Material scope evidence:",
    ...evidence,
    ...(lead !== "" ? [`- Agent context (not the decision): ${lead}`] : []),
    "",
    "Only an operator answer is a ruling; it is reused for equivalent rounds and reopened if the remainder or evidence changes materially.",
    scopeRulingMarker(req, input.prNumber !== undefined ? { pr: `${input.repo}#${input.prNumber}` } : {}),
  ].join("\n");
}

/** One live scope ruling in the `scopeRulings` ledger (issue #1794). */
export interface ScopeRulingEntry {
  /** Ledger key: `scope-ruling:<issue>:<material>` for a canonical (marker-carrying) question, else a
   *  hash of the decided question text. One entry per key; a later answer to the same key replaces it. */
  key: string;
  /** Affected issue number, when the decided question carried a material marker. */
  issue: number | null;
  /** Material fingerprint, when the decided question carried a material marker. */
  material: string | null;
  answer: string;
  /** Provenance from the completer's auth identity (`operator` / `agent` / `unknown`), never text. */
  answeredBy: string;
  /** The exact scope question this answer decided. */
  question: string;
}

function isEntry(v: unknown): v is ScopeRulingEntry {
  if (v === null || typeof v !== "object") return false;
  const r: Record<string, unknown> = Object.fromEntries(Object.entries(v));
  return (
    typeof r.key === "string" &&
    typeof r.answer === "string" && typeof r.answeredBy === "string" && typeof r.question === "string" &&
    (r.issue === null || (typeof r.issue === "number" && Number.isInteger(r.issue) && r.issue > 0)) &&
    (r.material === null || typeof r.material === "string")
  );
}

/** Parse the `scopeRulings` ledger (a JSON-array string, so it rides a scalar envelope). A blank or
 *  malformed ledger is empty — never throws. */
export function parseScopeRulings(v: unknown): ScopeRulingEntry[] {
  if (typeof v !== "string" || v.trim() === "") return [];
  try {
    const parsed: unknown = JSON.parse(v);
    return Array.isArray(parsed) ? parsed.filter(isEntry) : [];
  } catch {
    return [];
  }
}

/** The ledger key of a decided scope question (see `ScopeRulingEntry.key`). */
export function scopeRulingKey(question: string): string {
  return scopeAdjudicationFingerprint(question) ?? `scope-question:${createHash("sha256").update(question.trim(), "utf8").digest("hex").slice(0, 32)}`;
}

/** Fold one answered scope escalation into the ledger: every live ruling is kept, keyed by affected
 *  issue + material fingerprint, so sequential rulings for two closing issues both reach the
 *  classifier (issue #1794) instead of the latest overwriting the earlier one. A re-answer of the same
 *  key replaces that entry. Returns the ledger as a JSON string, or undefined when there is nothing to add
 *  (no decided question or no answer). */
export function recordScopeRuling(prior: unknown, input: { question: string | null | undefined; answer: string | null | undefined; answeredBy: string | null | undefined }, opts: { replay?: boolean } = {}): string | undefined {
  const entries = parseScopeRulings(prior);
  const question = typeof input.question === "string" ? input.question.trim() : "";
  const answer = typeof input.answer === "string" ? input.answer.trim() : "";
  if (question === "" || answer === "" || hasUnsupportedScopeRulingMarker(question)) return undefined;
  const key = scopeRulingKey(question);
  // A REPLAY (a redelivered, already-retired answer) never overwrites a live entry for the same key: a
  // newer first-hand correction must not be silently restored to the older decision.
  if (opts.replay === true && entries.some((e) => e.key === key)) return undefined;
  const marker = parseScopeRulingMarker(question);
  const entry: ScopeRulingEntry = {
    key,
    issue: marker?.issue ?? null,
    material: marker?.material ?? null,
    answer,
    answeredBy: typeof input.answeredBy === "string" && input.answeredBy.trim() !== "" ? input.answeredBy.trim() : "unknown",
    question,
  };
  return JSON.stringify([...entries.filter((e) => e.key !== key), entry]);
}
