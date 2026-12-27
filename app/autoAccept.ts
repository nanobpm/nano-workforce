// Opt-in auto-accept of residual review findings after N rounds (issue #1133).
//
// A PR convergence run can go through several rounds of 🔵 "Needs a closer look" Copilot verdicts. Each
// one parks on a human assessment (issue #1037, app/humanAssessment.ts), and the operator usually
// accepts and files a follow-up issue for the residue by hand. This module lets a run (or a repo)
// OPT IN to doing that automatically once the PR has had N rounds:
//   1. file a follow-up issue quoting the residual findings verbatim, linked to the PR;
//   2. post `nano-assessment: accept <sha7>` on the PR, linking the follow-up;
//   3. continue to merge (the converge-gate clears the verdict and records an `assessment-accepted`
//      merge-audit row for the head, which the merge backstop already honours);
//   4. dispatch the follow-up only after the PR has merged (`pollAutoAcceptFollowUps`).
//
// It NEVER auto-accepts (a classifier step, recorded per head in `auto_accept_decisions`):
//   • findings classified as a security leak, or as replica-divergence / determinism risk;
//   • a head with a failing (or unreadable) required check;
//   • a finding the run's issue explicitly scopes in (a `nano-scope-in: <term>` line on the issue).
//
// OFF by default: no policy row and no repo descriptor key ⇒ the #1037 human assessment is unchanged.

import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { DEFERRED_LABEL, DEFERRED_LABEL_COLOR, DEFERRED_LABEL_DESCRIPTION, defaultDeferredGithub, deferredFollowUpBody, recordDeferredFollowUp } from "./deferredFollowUp.ts";
import { derivePlanDelivery } from "./deliveryPasses.ts";
import { startFeature } from "./feature.ts";
import { withFeatureLaunchLock } from "./featureLaunchLock.ts";
import { type FeatureReadiness, issueDependencyReadiness } from "./featureReadiness.ts";
import { type FollowUpDispatchDeps, persistFollowUp, runFollowUpDispatches } from "./followUpDispatch.ts";
import { clearFollowUpPolicy, followUpParent } from "./followUps.ts";
import { frictionGithub } from "./friction.ts";
import { assessmentAcceptMarker, autoAcceptCommentMarker, reviewBodyHash, reviewBodyToken } from "./humanAssessment.ts";
import { parseIssue } from "./issueParse.ts";
import { listIssueComments } from "./issuePrLink.ts";
import { AUTO_ACCEPT_NOTE_MARKER, isTrustedAuthor, NANO_AGENT_COMMENT_MARKER } from "./operatorFeedback.ts";
import { inboundPlanDeps, plans, plansTracking } from "./plan.ts";
import { withEpicGate } from "./planLowering.ts";
import { parsePr } from "./prParse.ts";
import { reviewHeadToken } from "./reviewWait.ts";
import { serialSync } from "./serialTx.ts";

/** Upper bound on the opt-in round threshold (mirrors the convergence `maxRounds` clamp). */
export const MAX_AUTO_ACCEPT_ROUNDS = 100;

// The hidden marker on the app-owned auto-accept PR comment lives with the feedback derivation that
// exempts it (`isRunOwnComment`), so the comment never reads as unacknowledged operator feedback.
export { AUTO_ACCEPT_NOTE_MARKER };

/** The hidden marker on a filed follow-up issue, keyed by PR and head (dedupe + provenance). */
export function followUpMarker(prKey: string, head: string): string {
  return `<!-- nwf:auto-accept-followup ${prKey}@${head} -->`;
}

/** Pure: validate a per-run `autoAcceptAfterRounds` request value. `undefined` = not supplied;
 *  a non-integer / out-of-range value is an error message (the start doors 400 on it). `0` = off. */
export function parseAutoAcceptAfterRounds(v: unknown): { value: number | undefined } | { error: string } {
  if (v === undefined || v === null) return { value: undefined };
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > MAX_AUTO_ACCEPT_ROUNDS) {
    return { error: `autoAcceptAfterRounds must be an integer between 0 and ${MAX_AUTO_ACCEPT_ROUNDS} (0 = off)` };
  }
  return { value: v };
}

/** Pure: the effective threshold — the per-run setting wins (including an explicit 0 = off), else the
 *  repo default, else off. Returns null when auto-accept is off. */
export function resolveAutoAcceptAfterRounds(run: number | null | undefined, repo: number | null | undefined): number | null {
  const pick = typeof run === "number" ? run : typeof repo === "number" ? repo : null;
  return pick !== null && Number.isInteger(pick) && pick > 0 ? pick : null;
}

export type EscalationCategory = "security" | "divergence" | "failing-check" | "scoped-in" | "below-threshold" | "superseded" | "other-review";

export interface AutoAcceptClassification {
  decision: "accept" | "escalate";
  category: EscalationCategory | null;
  reason: string;
}

// The security net is deliberately a broad SENSITIVE-SURFACE net, not a list of attack names: any
// finding that so much as touches credentials, authn/authz, access to other principals' data, data
// exposure, or crypto escalates. A paraphrase ("the password is written to the public log",
// "unauthenticated users can read other customers' records") names the surface even when it names no
// attack, so matching the surface fails CLOSED on wording the net's author did not anticipate. A false
// escalation costs one human look; a false accept authorises a merge.
const SECURITY_RE = new RegExp(
  "\\b(?:" +
    [
      // attack / weakness vocabulary
      "security|insecure\\w*|vulnerab\\w*|exploit\\w*|attack\\w*|malicious|injection|injectable|xss|csrf|ssrf|rce|xxe|path traversal|" +
        "unsaniti[sz]\\w*|saniti[sz]\\w*|escap(?:e|ed|ing) (?:html|sql|shell)|tamper\\w*|spoof\\w*|forg(?:e|ed|ery)|replay attacks?",
      // secrets / credentials
      "secrets?|credentials?|passwords?|passphrases?|passwd|api[- ]?keys?|private keys?|tokens?|bearer|cookies?|sessions?|" +
        "certificates?|signing keys?|hmac|salt(?:ed)?",
      // authn / authz / access
      "auth\\w*|unauth\\w*|log(?:in|on)s?|permissions?|privileges?|roles?|rbac|acls?|access(?:ible)?|" +
        "allowlist\\w*|denylist\\w*|impersonat\\w*|trust(?:ed)?",
      // data exposure / privacy
      "leak\\w*|expos\\w*|disclos\\w*|reveal\\w*|public(?:ly)?|world[- ]readable|plain ?text|cleartext|unencrypted|" +
        "privacy|private|personal(?:ly)?|pii|gdpr|sensitive|confidential\\w*|(?:other|another) (?:users?|customers?|tenants?|accounts?)|" +
        "cross[- ]tenant|multi[- ]tenant\\w*|customers?'? (?:data|records?)",
      // crypto
      "encrypt\\w*|decrypt\\w*|crypt\\w*|tls|ssl|https? downgrade|signature\\w*",
      // isolation / code execution on the host
      "sandbox\\w*|jail\\w*|breakout|container escapes?|escap(?:e|es|ed|ing) (?:the |its )?(?:sandbox|container|jail|chroot|vm)|" +
        "chroot|seccomp|arbitrary (?:code|commands?|shell)|(?:remote )?code execution|command execution|execut\\w* (?:arbitrary|untrusted)|" +
        "shell commands? on the host|on the host|host (?:filesystem|commands?|shell)|setuid|suid|root shell|escalat\\w* privileges?",
    ].join("|") +
    ")\\b",
  "i",
);
const DIVERGENCE_RE =
  /\b(?:replicas?|replicat\w*|diverge\w*|divergen\w*|determinis\w*|non-?determinis\w*|nondeterminis\w*|race conditions?|consensus|split[- ]brain)\b/i;

/** Pure: the terms an issue explicitly scopes in — every `nano-scope-in: <term>` line (case-insensitive,
 *  line-start, not quoted). A residual finding mentioning one of them must still escalate. */
/** Pure: the first sensitive-surface (security) term in `text`, or null. The ONE host-side security
 *  screen — shared by the residual-findings classifier and the closer-look assessor (#1398), so an
 *  agent-supplied label can never talk a security concern past it. */
export function securityTermIn(text: string): string | null {
  return SECURITY_RE.exec(text)?.[0] ?? null;
}

export function scopedInTerms(issueTexts: readonly string[]): string[] {
  const out: string[] = [];
  for (const text of issueTexts) {
    for (const line of text.split(/\r?\n/)) {
      const m = /^nano-scope-in:[ \t]*(.+?)[ \t]*$/i.exec(line);
      if (m && m[1].trim() !== "") out.push(m[1].trim());
    }
  }
  return out;
}

/** Pure: the classifier step. Decides whether the residual findings (the head-current review body) may
 *  be auto-accepted at `round` under threshold `afterRounds`. Fails CLOSED: an unknown check state is a
 *  failing check. Order is fixed so the recorded category is deterministic. */
export function classifyResidualFindings(input: {
  findings: string;
  round: number | null | undefined;
  afterRounds: number;
  /** Failing required checks on the head; -1 / null = unreadable (treated as failing). */
  failingChecks: number | null;
  failingCheckNames?: readonly string[];
  /** Bodies + comments of the issues the PR closes (for `nano-scope-in:` lines). */
  issueTexts: readonly string[];
  /** True when the PR metadata or any closing issue's body/comments could not be read: the scope-in
   *  check cannot be evaluated, so it fails closed. */
  issueTextsUnreadable?: boolean;
}): AutoAcceptClassification {
  const round = typeof input.round === "number" ? input.round : 0;
  if (round < input.afterRounds) {
    return {
      decision: "escalate",
      category: "below-threshold",
      reason: `round ${round} has not reached the auto-accept threshold of ${input.afterRounds} round(s)`,
    };
  }
  const sec = securityTermIn(input.findings);
  if (sec) {
    return { decision: "escalate", category: "security", reason: `findings mention a security concern ("${sec}") — never auto-accepted` };
  }
  const div = DIVERGENCE_RE.exec(input.findings);
  if (div) {
    return {
      decision: "escalate",
      category: "divergence",
      reason: `findings mention a replica-divergence / determinism risk ("${div[0]}") — never auto-accepted`,
    };
  }
  if (input.failingChecks === null || input.failingChecks !== 0) {
    const names = (input.failingCheckNames ?? []).join(", ");
    return {
      decision: "escalate",
      category: "failing-check",
      reason:
        input.failingChecks === null || input.failingChecks < 0
          ? "the head's required checks could not be read — never auto-accepted (fail closed)"
          : `the head has ${input.failingChecks} failing required check(s)${names ? ` (${names})` : ""} — never auto-accepted`,
    };
  }
  if (input.issueTextsUnreadable === true) {
    return {
      decision: "escalate",
      category: "scoped-in",
      reason: "the run's issue text could not be read, so its nano-scope-in terms are unknown — never auto-accepted (fail closed)",
    };
  }
  const lower = input.findings.toLowerCase();
  const scoped = scopedInTerms(input.issueTexts).find((t) => lower.includes(t.toLowerCase()));
  if (scoped !== undefined) {
    return { decision: "escalate", category: "scoped-in", reason: `the run's issue explicitly scopes in "${scoped}" — never auto-accepted` };
  }
  return { decision: "accept", category: null, reason: `round ${round} ≥ ${input.afterRounds}: residual findings auto-accepted` };
}

/** Pure: the follow-up issue filed for an auto-accepted head. Quotes the findings verbatim + the head sha. */
/** The generated follow-up title's fixed prefix (also a provenance check on adoption). */
export const FOLLOW_UP_TITLE_PREFIX = "Follow-up: residual review findings from ";

export function followUpIssue(args: { prKey: string; prUrl: string; head: string; round: number; findings: string }): {
  title: string;
  body: string;
} {
  const sha7 = args.head.slice(0, 7);
  const quoted = args.findings
    .trim()
    .split(/\r?\n/)
    .map((l) => `> ${l}`)
    .join("\n");
  return {
    title: `${FOLLOW_UP_TITLE_PREFIX}${args.prKey} (${sha7})`,
    body: deferredFollowUpBody({
      prUrl: args.prUrl,
      head: args.head,
      summary: `Residual review findings on ${args.prKey} (head \`${args.head}\`) — quoted verbatim below.`,
      reason:
        `Auto-accepted after ${args.round} assessment round(s) by the closer-look round cap ` +
        `(opt-in \`autoAcceptAfterRounds\`, issue https://github.com/nanobpm/nano-workforce/issues/1133). ` +
        `This follow-up is dispatched only after ${args.prKey} has merged, so the fix works on code that is on the base branch.`,
      extra: `${followUpMarker(args.prKey, args.head)}\n\n## Findings (verbatim, head-current review)\n\n${quoted}`,
    }),
  };
}

/** Pure: the PR comment recording the acceptance. Line 1 is the canonical `nano-assessment: accept <sha7>`. The
 *  text grants nothing on its own: readers honour it only through the host's decision row, bound to the
 *  current review body (issue #2045), so it is attributed to the agent, never to the posting human. */
export function autoAcceptComment(args: { prKey: string; head: string; followUpUrl: string; round: number; afterRounds: number }): string {
  return (
    `${assessmentAcceptMarker(args.head.slice(0, 7))}\n` +
    `${AUTO_ACCEPT_NOTE_MARKER}\n` +
    `${autoAcceptCommentMarker(args.prKey, args.head)}\n` +
    `Auto-accepted after ${args.round} assessment round(s) (threshold ${args.afterRounds}). ` +
    `The residual findings are tracked in ${args.followUpUrl}, which is dispatched after this PR merges.\n` +
    NANO_AGENT_COMMENT_MARKER
  );
}

// ── Per-key serialization ───────────────────────────────────────────────────────────────────────

const keyLocks = new Map<string, Promise<unknown>>();

/** Test seam: drop every held per-key lock, as a host restart does (the map is process memory).
 *  Crash/restart tests that abandon a pass mid-lock in the same Node process call this on "reboot". */
export function resetKeyLocksForRestart(): void {
  keyLocks.clear();
}

/** The ONE lock key every write of a (PR, head)'s auto-accept decision serializes on. */
export function autoAcceptLockKey(prKey: string, head: string): string {
  return `auto-accept:${prKey}@${head}`;
}

/** The ONE lock key policy init (set/clear) serializes on for a subject. Lower-cased because the
 *  `auto_accept_policies.subject_key` column is `COLLATE NOCASE` (migration 159): case-variant
 *  subjects share one row, so they must share one lock too. */
export function autoAcceptPolicyLockKey(subjectKey: string): string {
  return `auto-accept-policy:${subjectKey.toLowerCase()}`;
}

/** Run `fn` exclusively per `key` within this process: overlapping callers for the same key queue
 *  behind each other (a rejection releases the lock for the next caller). Used to serialize the
 *  read→classify→effects sequence of an acceptance per (PR, head), and policy init with admission. */
export async function withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = keyLocks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  keyLocks.set(key, tail);
  try {
    return await run;
  } finally {
    if (keyLocks.get(key) === tail) keyLocks.delete(key);
  }
}

// ── Persistence ─────────────────────────────────────────────────────────────────────────────────

/** Clear a subject's per-run opt-in (a NEW run admitted without `autoAcceptAfterRounds` must not
 *  inherit a previous run's threshold). */
export async function clearAutoAcceptPolicy(data: DataLayer, subjectKey: string): Promise<void> {
  // The key column is `COLLATE NOCASE` (migration 159), so `subject_key = ?` matches every case variant.
  await data.table("auto_accept_policies", "subject_key").delete(subjectKey);
}

/** Fresh-run policy reset shared by EVERY admission door (HTTP, MCP, unmanaged-PR adoption — issue
 *  #1259 review): a NEW run admitted without per-run overrides gets the repository defaults for both
 *  the auto-accept threshold and the follow-up policy. Call it under `autoAcceptPolicyLockKey`. */
export async function clearFreshRunPolicies(data: DataLayer, subjectKey: string): Promise<void> {
  await clearAutoAcceptPolicy(data, subjectKey);
  await clearFollowUpPolicy(data, subjectKey);
}

/** Record (upsert) a per-run opt-in for a subject key (PR or issue `owner/repo#N`). */
export function setAutoAcceptPolicy(data: DataLayer, subjectKey: string, afterRounds: number): void {
  data
    .source()
    .db.run(
      "INSERT INTO auto_accept_policies (subject_key, after_rounds, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(subject_key) DO UPDATE SET after_rounds = excluded.after_rounds, updated_at = excluded.updated_at, " +
        "pending = NULL, prior_after_rounds = NULL, prior_present = NULL",
      [subjectKey, afterRounds, new Date().toISOString()],
    );
}

/** The per-run opt-in for the first subject key that has one (PR key first, then the linked/lineage issues).
 *  A row still PENDING (an admission crashed mid-init, issue #1139) reads as `0` — explicitly off, which
 *  also overrides any repo default: an interrupted init fails CLOSED, never as an inherited threshold. */
export function readAutoAcceptPolicy(data: DataLayer, subjectKeys: readonly string[]): number | null {
  for (const key of subjectKeys) {
    const row = data
      .source()
      // Repo owner/name are case-insensitive on GitHub, so `Org/Repo#12` and `org/repo#12` are one subject.
      .db.all<{ after_rounds: number; pending: number | null }>(
        "SELECT after_rounds, pending FROM auto_accept_policies WHERE subject_key = ? COLLATE NOCASE ORDER BY updated_at DESC",
        [key],
      )[0];
    if (row) return Number(row.pending ?? 0) === 1 ? 0 : Number(row.after_rounds);
  }
  return null;
}

interface PolicyRow {
  subject_key: string;
  after_rounds: number;
  updated_at: string;
  pending?: number | null;
  prior_after_rounds?: number | null;
  prior_present?: number | null;
}

export async function admitWithAutoAcceptPolicy<R>(
  data: DataLayer,
  subjectKey: string,
  requested: number | undefined,
  admit: () => Promise<R>,
  isNewRun: (result: R) => boolean,
): Promise<{ result: R; before: number | null }> {
  return withKeyLock(autoAcceptPolicyLockKey(subjectKey), () => admitWithAutoAcceptPolicyHeld(data, subjectKey, requested, admit, isNewRun));
}

/** {@link admitWithAutoAcceptPolicy} for a caller that ALREADY holds `autoAcceptPolicyLockKey(subjectKey)`
 *  (Adopt resolves the tracked identity under it); `withKeyLock` is not re-entrant. */
export async function admitWithAutoAcceptPolicyHeld<R>(
  data: DataLayer,
  subjectKey: string,
  requested: number | undefined,
  admit: () => Promise<R>,
  isNewRun: (result: R) => boolean,
): Promise<{ result: R; before: number | null }> {
  // Every journal/finalize write runs as its OWN synchronous critical section on the process-wide
  // transaction queue (`serialSync`), so it can never join — and be rolled back with — another
  // handler's suspended `serialTx` transaction (issue #1139 review). The prior-policy read and the
  // journal write share ONE section; `admit()` runs OUTSIDE any transaction, after the journal commits.
  const db = data.source().db;
  const nowIso = () => new Date().toISOString();
  const prior = await serialSync(() => {
    const row = db.all<PolicyRow>("SELECT * FROM auto_accept_policies WHERE subject_key = ? COLLATE NOCASE", [subjectKey])[0] ?? null;
    const present = row !== null;
    // A row still PENDING is an AMBIGUOUS crash: recover it as explicitly OFF (see readCommittedPolicy).
    const value = row === null ? null : Number(row.pending ?? 0) === 1 ? 0 : Number(row.after_rounds);
    const key = row?.subject_key ?? subjectKey;
    // 1. JOURNAL: one write flips the row to pending (read as OFF) and records the committed prior.
    db.run(
      "INSERT INTO auto_accept_policies (subject_key, after_rounds, updated_at, pending, prior_after_rounds, prior_present) " +
        "VALUES (?, 0, ?, 1, ?, ?) ON CONFLICT(subject_key) DO UPDATE SET after_rounds = 0, updated_at = excluded.updated_at, " +
        "pending = 1, prior_after_rounds = excluded.prior_after_rounds, prior_present = excluded.prior_present",
      [key, nowIso(), value, present ? 1 : 0],
    );
    return { key, present, value };
  });
  const commitSync = (value: number) =>
    db.run(
      "UPDATE auto_accept_policies SET after_rounds = ?, updated_at = ?, pending = NULL, prior_after_rounds = NULL, prior_present = NULL WHERE subject_key = ?",
      [value, nowIso(), prior.key],
    );
  const deleteSync = () => db.run("DELETE FROM auto_accept_policies WHERE subject_key = ?", [prior.key]);
  const restorePriorSync = () => {
    if (prior.present && prior.value !== null) commitSync(prior.value);
    else deleteSync();
  };
  let result: R;
  try {
    result = await admit();
  } catch (err) {
    await serialSync(restorePriorSync);
    throw err;
  }
  // 3. FINALIZE: one queued write commits the outcome.
  await serialSync(() => {
    if (requested !== undefined) commitSync(requested);
    else if (isNewRun(result)) deleteSync();
    else restorePriorSync();
  });
  return { result, before: prior.value };
}

export interface AutoAcceptDecisionRow {
  pr_key: string;
  head_sha: string;
  round: number | null;
  after_rounds: number | null;
  decision: string;
  category: string | null;
  reason: string;
  base_branch: string | null;
  followup_issue: string | null;
  followup_url: string | null;
  comment_posted: number;
  /** Hash of the review body the decision was made on; null on a pre-#2045 row. */
  review_hash: string | null;
  dispatched_at: string | null;
  created_at: string;
}

export function readAutoAcceptDecision(data: DataLayer, prKey: string, head: string): AutoAcceptDecisionRow | null {
  return (
    data
      .source()
      .db.all<AutoAcceptDecisionRow>("SELECT * FROM auto_accept_decisions WHERE pr_key = ? AND head_sha = ?", [prKey, head])[0] ?? null
  );
}

/** Record the classifier decision for a head. A FULLY APPLIED `accept` (comment posted) is final; an
 *  `escalate` or a still-pending `accept` row is refreshed, so a later round that crosses the threshold
 *  can still accept and a pending accept whose inputs turned unsafe is downgraded. The follow-up
 *  identifiers are never overwritten (dedupe across a downgrade + re-accept). */
export function recordAutoAcceptDecision(
  data: DataLayer,
  row: { prKey: string; head: string; round: number | null; afterRounds: number; baseBranch: string | null; reviewHash: string } & AutoAcceptClassification,
): void {
  data
    .source()
    .db.run(
      "INSERT INTO auto_accept_decisions (pr_key, head_sha, round, after_rounds, decision, category, reason, base_branch, review_hash, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(pr_key, head_sha) DO UPDATE SET round = excluded.round, " +
        "after_rounds = excluded.after_rounds, decision = excluded.decision, category = excluded.category, reason = excluded.reason, review_hash = excluded.review_hash, " +
        "base_branch = COALESCE(excluded.base_branch, auto_accept_decisions.base_branch) " +
        // A fully applied acceptance (comment posted) is final; a pending one may be downgraded.
        "WHERE auto_accept_decisions.decision != 'accept' OR auto_accept_decisions.comment_posted != 1",
      [row.prKey, row.head, row.round, row.afterRounds, row.decision, row.category, row.reason, row.baseBranch, row.reviewHash, new Date().toISOString()],
    );
}

// ── The effectful step the converge-gate runs ───────────────────────────────────────────────────

/** The GitHub side effects auto-accept needs (injectable for tests). */
export interface AutoAcceptGithub {
  createIssue(repo: string, issue: { title: string; body: string }): Promise<{ number: number; url: string }>;
  comment(repo: string, number: number, body: string): Promise<void>;
  /** A previously filed issue whose body contains `marker` (crash-recovery dedupe), else null. Scans
   *  EVERY issue created/updated at or after `since` (the decision row's creation — a follow-up can't
   *  predate it). Must THROW when absence cannot be established (read failure or page cap). */
  findIssueByMarker(repo: string, marker: string, since: string): Promise<{ number: number; url: string } | null>;
  /** Is a trusted-author PR comment carrying `marker` already on the PR? Must THROW when the comment
   *  list cannot be read (absence unknown ⇒ never risk a duplicate post). */
  hasCommentWithMarker(repo: string, number: number, marker: string): Promise<boolean>;
  /** Rewrite a reused follow-up's body so it quotes the findings actually being accepted. */
  updateIssueBody(repo: string, number: number, body: string): Promise<void>;
  /** Ensure an adopted/reused follow-up carries the `deferred-from-review` label (idempotent). A
   *  follow-up filed before the label existed would otherwise stay invisible to the release gate. */
  labelFollowUp(repo: string, number: number): Promise<void>;
}

/** Pure: may a listed issue be adopted as this (PR, head)'s follow-up? It must carry the marker, be
 *  authored by a trusted (owner/member/collaborator, non-bot) login, and bear the generated title. */
export function isAdoptableFollowUp(
  issue: { body: string; title?: string; author?: string; authorAssociation?: string },
  marker: string,
): boolean {
  return (
    issue.body.includes(marker) &&
    (issue.title ?? "").startsWith(FOLLOW_UP_TITLE_PREFIX) &&
    isTrustedAuthor(issue.authorAssociation, issue.author)
  );
}

/** Pure: the issue number out of a stored `owner/repo#N` follow-up key (null when unparseable). */
export function followUpNumber(key: string | null | undefined): number | null {
  return parsePr(key)?.number ?? null;
}

/** Reconcile a PENDING acceptance whose `nano-assessment: accept` comment is already on the PR (the
 *  comment landed but its response was lost, or the worker died before stamping it): stamp
 *  `comment_posted = 1` so the post-merge follow-up dispatch sees the decision as applied. Only an
 *  accept row that already carries its follow-up is stamped. */
export function reconcileAcceptCommentPosted(data: DataLayer, prKey: string, head: string): void {
  data
    .source()
    .db.run(
      "UPDATE auto_accept_decisions SET comment_posted = 1 WHERE pr_key = ? AND head_sha = ? AND decision = 'accept' " +
        "AND followup_url IS NOT NULL AND comment_posted != 1",
      [prKey, head],
    );
}

/** A PENDING acceptance whose comment is already on the PR is an APPLIED one (the post landed, its response
 *  or the stamp was lost): stamp it, so no later delivery re-binds that per-head comment to another review
 *  (issue #2045). Every writer of a head's decision calls this first, under `autoAcceptLockKey`. Throws when
 *  the comments cannot be read: the caller must then leave the pending row as it is. */
export async function settleLandedAcceptance(data: DataLayer, github: Pick<AutoAcceptGithub, "hasCommentWithMarker">, pr: { prKey: string; repo: string; prNumber: number; head: string }): Promise<void> {
  const row = readAutoAcceptDecision(data, pr.prKey, pr.head);
  // The comment is posted only after the follow-up is recorded, so without one it cannot exist.
  if (row?.decision !== "accept" || Number(row.comment_posted) === 1 || row.followup_url === null) return;
  if (!(await github.hasCommentWithMarker(pr.repo, pr.prNumber, autoAcceptCommentMarker(pr.prKey, pr.head)))) return;
  await serialSync(() => reconcileAcceptCommentPosted(data, pr.prKey, pr.head));
}

/** Pages (100 issues each) the follow-up marker scan drains before failing closed. */
export const MARKER_SCAN_PAGE_CAP = 20;

/** Pure: the `since` bound for the marker scan — the decision row's creation, minus a clock-skew margin. */
export function markerScanSince(createdAt: string | null | undefined): string {
  const t = createdAt ? Date.parse(createdAt) : Number.NaN;
  return Number.isFinite(t) ? new Date(t - 10 * 60_000).toISOString() : "1970-01-01T00:00:00.000Z";
}

export function defaultAutoAcceptGithub(token: string): AutoAcceptGithub {
  const gh = frictionGithub(token);
  const deferred = defaultDeferredGithub(token);
  return {
    // Every deferred follow-up carries the `deferred-from-review` label, created on demand (#1359).
    createIssue: async (repo, issue) => {
      await deferred.ensureLabel(repo, { name: DEFERRED_LABEL, color: DEFERRED_LABEL_COLOR, description: DEFERRED_LABEL_DESCRIPTION });
      return gh.createIssue(repo, { ...issue, labels: [DEFERRED_LABEL] });
    },
    comment: async (repo, number, body) => {
      await gh.comment(repo, number, body);
    },
    updateIssueBody: (repo, number, body) => gh.updateIssueBody(repo, number, body),
    labelFollowUp: async (repo, number) => {
      await deferred.ensureLabel(repo, { name: DEFERRED_LABEL, color: DEFERRED_LABEL_COLOR, description: DEFERRED_LABEL_DESCRIPTION });
      await deferred.addLabels(repo, number, [DEFERRED_LABEL]);
    },
    async hasCommentWithMarker(repo, number, marker) {
      const comments = await listIssueComments(repo, number, token);
      if (comments === null) throw new Error(`auto-accept comment dedupe: cannot read comments on ${repo}#${number}`);
      return comments.some((c) => c.body.includes(marker) && isTrustedAuthor(c.association, c.login));
    },
    async findIssueByMarker(repo, marker, since) {
      for (let page = 1; page <= MARKER_SCAN_PAGE_CAP; page++) {
        const { issues, more } = await gh.listIssuesSincePage(repo, since, page);
        // Provenance: marker possession is NOT authorisation — anyone who can open an issue can paste
        // the marker. Only an issue filed by a trusted author (the operator credentials that file the
        // follow-up are a repo owner/member/collaborator) carrying the generated title is adopted.
        const hit = issues.find((i) => isAdoptableFollowUp(i, marker));
        if (hit) return { number: hit.number, url: hit.url };
        if (!more) return null;
      }
      throw new Error(`auto-accept follow-up dedupe: more than ${MARKER_SCAN_PAGE_CAP} pages of issues since ${since} — cannot establish absence`);
    },
  };
}

/** Everything the converge-gate knows when a head is parked on a human assessment. */
export interface AutoAcceptContext {
  prKey: string;
  repo: string;
  prNumber: number;
  head: string;
  round: number | null | undefined;
  findings: string;
  afterRounds: number;
  failingChecks: number | null;
  failingCheckNames?: readonly string[];
  issueTexts: readonly string[];
  issueTextsUnreadable?: boolean;
  baseBranch: string | null;
  /** Compare-and-set fence (issue #1139): true while the delivering job still owns the run (its process
   *  instance is the PR row's owner) AND the PR's live head is still `head`. Re-checked immediately
   *  before EACH external effect (filing the follow-up, posting the acceptance): a superseded job or a
   *  pushed-over head never authorises an auto-accept. Absent ⇒ current (unit fixtures). */
  stillCurrent?: () => Promise<boolean>;
}

/** The result for a job whose run/head moved under it: no effect, nothing recorded. */
export const SUPERSEDED_AUTO_ACCEPT: AutoAcceptClassification = {
  decision: "escalate",
  category: "superseded",
  reason: "the job was superseded (the run's owner or the PR head changed) — a superseded job never authorises an auto-accept",
};

/** The result for a head whose completed acceptance was decided on a different (or, before issue #2045,
 *  unrecorded) review: it cannot cover the current one, and its row is never re-bound. */
export const UNBOUND_AUTO_ACCEPT: AutoAcceptClassification = {
  decision: "escalate",
  category: "other-review",
  reason: "this head was already auto-accepted for a different or unknown review, which cannot cover the current one",
};

/** Classify, record, and — on accept — file the follow-up, post the acceptance comment, and stamp the
 *  `assessment-accepted` merge-audit row the merge backstop honours. Idempotent per (PR, head): a
 *  redelivered job reuses the recorded follow-up instead of filing a second one. */
export async function applyAutoAccept(
  data: DataLayer,
  github: AutoAcceptGithub,
  ctx: AutoAcceptContext,
): Promise<AutoAcceptClassification & { followUpUrl: string | null }> {
  // Overlapping deliveries for the same (PR, head) must not both pass the marker lookup and file two
  // follow-ups: serialize the whole read → classify → effects sequence, re-reading the decision row
  // after the lock is acquired (the second delivery then sees the first one's issue / posted comment).
  return withKeyLock(autoAcceptLockKey(ctx.prKey, ctx.head), () => applyAutoAcceptExclusive(data, github, ctx));
}

async function applyAutoAcceptExclusive(
  data: DataLayer,
  github: AutoAcceptGithub,
  ctx: AutoAcceptContext,
): Promise<AutoAcceptClassification & { followUpUrl: string | null }> {
  await settleLandedAcceptance(data, github, ctx);
  const existing = readAutoAcceptDecision(data, ctx.prKey, ctx.head);
  const superseded = async () => ctx.stillCurrent !== undefined && !(await ctx.stillCurrent().catch(() => false));
  // A COMPLETED acceptance replay is still an authorisation (PR #1457 review): preserving the stored
  // decision must never let a delivery that has lost run ownership (or whose head moved) clear the
  // review block. Fence it exactly like the pending path below.
  const replay = existing?.decision === "accept" && Number(existing.comment_posted) === 1;
  if (replay && (await superseded())) {
    return { ...SUPERSEDED_AUTO_ACCEPT, followUpUrl: null };
  }
  const reviewHash = reviewBodyHash(ctx.findings);
  // The acceptance covers only the review it was decided on (issue #2045): a newer, different review on
  // the same commit escalates (assessor or human), and the recorded acceptance is left untouched.
  if (replay && existing.review_hash !== reviewHash) return { ...UNBOUND_AUTO_ACCEPT, followUpUrl: null };
  // Only a FULLY APPLIED acceptance (the `nano-assessment: accept` comment is on the PR) is final. A
  // PENDING one (recorded, but its comment is provably not on the PR, see above) is re-classified
  // against the CURRENT inputs on redelivery: a check that went red, a new scope-in line, or a new
  // security finding on the same head downgrades it to escalate. The follow-up identifiers already on
  // the row are kept, so a later re-accept reuses the same issue rather than filing a second one.
  const cls: AutoAcceptClassification = replay
      ? { decision: "accept", category: null, reason: existing.reason }
      : classifyResidualFindings({
          findings: ctx.findings,
          round: ctx.round,
          afterRounds: ctx.afterRounds,
          failingChecks: ctx.failingChecks,
          failingCheckNames: ctx.failingCheckNames,
          issueTexts: ctx.issueTexts,
          issueTextsUnreadable: ctx.issueTextsUnreadable,
        });
  // Every auto-accept ledger write goes through the serial queue, so none can join (and roll back
  // with) another handler's open transaction while a later queued stamp survives.
  await serialSync(() =>
    recordAutoAcceptDecision(data, {
      prKey: ctx.prKey,
      head: ctx.head,
      round: typeof ctx.round === "number" ? ctx.round : null,
      afterRounds: ctx.afterRounds,
      baseBranch: ctx.baseBranch,
      reviewHash,
      ...cls,
    }),
  );
  if (cls.decision !== "accept") return { ...cls, followUpUrl: null };

  let row = readAutoAcceptDecision(data, ctx.prKey, ctx.head);
  let followUpUrl = row?.followup_url ?? null;
  const round = typeof ctx.round === "number" ? ctx.round : ctx.afterRounds;
  const issue = followUpIssue({
    prKey: ctx.prKey,
    prUrl: `https://github.com/${ctx.repo}/pull/${ctx.prNumber}`,
    head: ctx.head,
    round,
    findings: ctx.findings,
  });
  // The queued write above can wait behind another transaction: re-fence before any external effect.
  if (await superseded()) return { ...SUPERSEDED_AUTO_ACCEPT, followUpUrl: null };
  if (followUpUrl === null) {
    // Crash-idempotent: an issue filed by an earlier delivery whose DB update never landed carries the
    // (PR, head) marker — reuse it rather than filing a duplicate. A failed lookup throws (fail closed:
    // the job retries) instead of risking a second follow-up.
    const found = await github.findIssueByMarker(ctx.repo, followUpMarker(ctx.prKey, ctx.head), markerScanSince(row?.created_at));
    // A reused issue may quote an earlier delivery's findings — bring it up to date (below).
    // Re-check the fence AFTER the (possibly paginated) marker lookup: a job superseded during it must
    // not file — or adopt — a follow-up for the superseded head.
    if (await superseded()) return { ...SUPERSEDED_AUTO_ACCEPT, followUpUrl: null };
    const made = found ?? (await github.createIssue(ctx.repo, issue));
    // An adopted issue may predate the label (or a crashed create) — reconcile it before recording.
    if (found !== null) await github.labelFollowUp(ctx.repo, found.number);
    followUpUrl = made.url || `https://github.com/${ctx.repo}/issues/${made.number}`;
    const url = followUpUrl;
    row = await serialSync(() => {
      data
        .source()
        .db.run("UPDATE auto_accept_decisions SET followup_issue = ?, followup_url = ? WHERE pr_key = ? AND head_sha = ?", [
          `${ctx.repo}#${made.number}`,
          url,
          ctx.prKey,
          ctx.head,
        ]);
      recordDeferredFollowUp(data.source().db, {
        repo: ctx.repo,
        number: made.number,
        url,
        title: issue.title,
        sourcePrUrl: `https://github.com/${ctx.repo}/pull/${ctx.prNumber}`,
        sourceSha7: ctx.head.slice(0, 7),
      });
      return readAutoAcceptDecision(data, ctx.prKey, ctx.head);
    });
    if (found !== null && row !== null && Number(row.comment_posted) !== 1) await github.updateIssueBody(ctx.repo, found.number, issue.body);
  } else if (row !== null && Number(row.comment_posted) !== 1) {
    // A PENDING acceptance re-classified on redelivery may be accepting a DIFFERENT review body on the
    // same head: reconcile the reused follow-up's quoted findings before the acceptance is posted.
    const n = followUpNumber(row.followup_issue);
    if (n !== null) {
      await github.updateIssueBody(ctx.repo, n, issue.body);
      await github.labelFollowUp(ctx.repo, n);
      // A pre-upgrade acceptance has a follow-up but no read-model row: surface it on the Deferred page.
      const url = followUpUrl;
      await serialSync(() =>
        recordDeferredFollowUp(data.source().db, {
          repo: ctx.repo,
          number: n,
          url,
          title: issue.title,
          sourcePrUrl: `https://github.com/${ctx.repo}/pull/${ctx.prNumber}`,
          sourceSha7: ctx.head.slice(0, 7),
        }),
      );
    }
  }
  if (row !== null && Number(row.comment_posted) !== 1) {
    // Comment-side dedupe: an earlier delivery's comment may have landed with its response lost (or
    // the worker died before stamping). Re-post only when the marker is provably absent.
    const alreadyPosted = await github.hasCommentWithMarker(ctx.repo, ctx.prNumber, autoAcceptCommentMarker(ctx.prKey, ctx.head));
    // CAS after the marker lookup, whether or not the comment exists: the fence is re-read AFTER every
    // GitHub await above, so a job superseded meanwhile neither posts nor records the acceptance.
    if (await superseded()) return { ...SUPERSEDED_AUTO_ACCEPT, followUpUrl: null };
    if (!alreadyPosted) {
      await github.comment(
        ctx.repo,
        ctx.prNumber,
        autoAcceptComment({ prKey: ctx.prKey, head: ctx.head, followUpUrl, round: row.round ?? ctx.afterRounds, afterRounds: ctx.afterRounds }),
      );
    }
    // Through the serial queue, so the stamp never joins (and rolls back with) another handler's open tx.
    await persistFollowUp(data, "UPDATE auto_accept_decisions SET comment_posted = 1 WHERE pr_key = ? AND head_sha = ? AND decision = 'accept'", [
      ctx.prKey,
      ctx.head,
    ]);
  }
  // The merge backstop (workers/merge/worker.ts) honours an `assessment-accepted` row for the head and
  // the exact review it covers (the trailing body token, issue #2045), so the accepted verdict does not
  // re-park at merge time.
  const merges = data.table("merges", "id");
  const prior = await merges.find({ pr_key: ctx.prKey }).catch(() => []);
  const token = reviewHeadToken(ctx.head);
  const bodyToken = reviewBodyToken(reviewHash);
  // THE authorisation fence, for every path (pending, comment already posted, completed replay): it runs
  // after the last queued write and read above, any of which can wait behind another transaction while
  // the owner or head moves. Add no wait between it and the record/return below (PR #2022 review).
  if (await superseded()) return { ...SUPERSEDED_AUTO_ACCEPT, followUpUrl: null };
  if (!prior.some((r) => String(r.outcome ?? "") === "assessment-accepted" && String(r.detail ?? "").includes(token) && String(r.detail ?? "").endsWith(bodyToken))) {
    await merges.insert({
      pr_key: ctx.prKey,
      outcome: "assessment-accepted",
      method: "auto-accept",
      detail: `auto-accepted the "Needs a closer look" verdict after ${row?.round ?? ctx.round} round(s); follow-up ${followUpUrl} ${token} ${bodyToken}`,
      at: new Date().toISOString(),
    });
  }
  return { ...cls, followUpUrl };
}

// ── Post-merge dispatch (a poller pass) ─────────────────────────────────────────────────────────

export type { FollowUpDispatchDeps } from "./followUpDispatch.ts";

// The retry backoff lives with the ONE shared dispatch loop (app/followUps.ts, issue #1259).
export { followUpBackoffMs, MAX_FOLLOWUP_BACKOFF_MS } from "./followUpDispatch.ts";

/** Poller pass: dispatch every auto-accept follow-up whose PR has MERGED and that has not been
 *  dispatched yet. Best-effort per row; a failing start is retried with backoff on a later pass. */
export async function pollAutoAcceptFollowUps(data: DataLayer, deps: FollowUpDispatchDeps, now: Date = new Date()): Promise<number> {
  // Read the candidates through the serial queue: a bare read can see another handler's UNCOMMITTED
  // write (e.g. a `comment_posted = 1` that later rolls back) and dispatch an ineligible row.
  const rows = await serialSync(() =>
    data.source().db.all<{
      pr_key: string;
      head_sha: string;
      followup_issue: string;
      base_branch: string | null;
      merge_requested: number | null;
      pr_status: string | null;
      dispatch_attempts: number | null;
      dispatch_last_attempt_at: string | null;
      dispatch_claimed_at: string | null;
    }>(
      "SELECT d.pr_key, d.head_sha, d.followup_issue, d.base_branch, d.dispatch_attempts, d.dispatch_last_attempt_at, " +
        "d.dispatch_claimed_at, p.merge_requested, p.status AS pr_status FROM auto_accept_decisions d " +
        "JOIN pull_requests p ON p.pr_key = d.pr_key WHERE d.decision = 'accept' AND d.comment_posted = 1 " +
        "AND d.followup_issue IS NOT NULL AND d.dispatched_at IS NULL",
    ),
  );
  const at = now.toISOString();
  const where = "WHERE pr_key = ? AND head_sha = ?";
  // Issue #1259: the ONE replay-safe follow-up dispatch loop (shared with the harvested follow-ups).
  return runFollowUpDispatches(
    rows.map((r) => ({
      row: r,
      issueRef: r.followup_issue,
      label: `auto-accept follow-up ${r.followup_issue} (${r.pr_key})`,
      baseBranch: r.base_branch ?? "main",
      autoMerge: Number(r.merge_requested ?? 0) === 1,
      converge: true,
      // Issue #1409: the follow-up joins the epic its parent PR's run belongs to (if any).
      epicKey: followUpParent(data, r.pr_key, null, r.base_branch ?? null).epicKey,
      attempts: Number(r.dispatch_attempts ?? 0),
      lastAttemptAt: r.dispatch_last_attempt_at,
      claimedAt: r.dispatch_claimed_at,
    })),
    deps,
    {
      now,
      // Only a MERGED PR dispatches. A row the merge passes never mark merged (a review-only run parked
      // at `converged`, merged by the operator on GitHub) is reconciled against GitHub here.
      // (Only `converged` is probed: every other live status is advanced by the merge/review passes.)
      eligible: async (c) => c.row.pr_status === "merged" || (c.row.pr_status === "converged" && deps.isMerged !== undefined && (await deps.isMerged(c.row.pr_key))),
      // The SAME cross-ledger dedup as the harvested-follow-up dispatch (app/followUps.ts): an issue
      // another merged PR's run already started (harvested `followups` ledger, or another auto-accept
      // row) is never started again — e.g. PR A unmerged, PR B dispatches the issue, then A merges.
      skip: async (c) => autoAcceptAlreadyDispatched(data, c.issueRef, c.row.pr_key),
      // Durably retire an already-handled candidate WITHOUT starting it: stamp it dispatched (it was —
      // by the other run) and keep the reason visible, so no later pass reconsiders it.
      skipped: (c, reason) =>
        persistFollowUp(data, `UPDATE auto_accept_decisions SET dispatched_at = ?, dispatch_error = ? ${where}`, [at, `not started: ${reason}`, c.row.pr_key, c.row.head_sha]),
      claim: (c) => persistFollowUp(data, `UPDATE auto_accept_decisions SET dispatch_claimed_at = ? ${where}`, [at, c.row.pr_key, c.row.head_sha]),
      done: (c) => persistFollowUp(data, `UPDATE auto_accept_decisions SET dispatched_at = ? ${where}`, [at, c.row.pr_key, c.row.head_sha]),
      // Never parked: retried with exponential backoff; the last error stays visible on the row.
      failed: (c, msg) =>
        persistFollowUp(
          data,
          "UPDATE auto_accept_decisions SET dispatch_attempts = COALESCE(dispatch_attempts, 0) + 1, dispatch_error = ?, " +
            `dispatch_last_attempt_at = ? ${where}`,
          [msg, at, c.row.pr_key, c.row.head_sha],
        ),
    },
  );
}

/** Cross-ledger dedup for an auto-accept follow-up: the reason it was already started from ANOTHER PR
 *  (a harvested `followups` row that dispatched it, or another auto-accept row), else null. */
export async function autoAcceptAlreadyDispatched(data: DataLayer, issueRef: string, prKey: string): Promise<string | null> {
  const db = data.source().db;
  const harvested = db.all<{ pr_key: string }>(
    "SELECT pr_key FROM followups WHERE issue_ref = ? COLLATE NOCASE AND status = 'dispatched' AND pr_key <> ? LIMIT 1",
    [issueRef, prKey],
  )[0];
  if (harvested) return `already dispatched from ${harvested.pr_key}`;
  const ledger = db.all<{ pr_key: string }>(
    "SELECT pr_key FROM auto_accept_decisions WHERE followup_issue = ? COLLATE NOCASE AND decision = 'accept' AND dispatched_at IS NOT NULL AND pr_key <> ? LIMIT 1",
    [issueRef, prKey],
  )[0];
  return ledger ? `already dispatched from ${ledger.pr_key}` : null;
}

/** Pure-ish: did a follow-up feature run for `issueRef` get an engine instance at/after `sinceIso`?
 *  `startFeature` stamps `updated_at` on every (re-)seed and installs `process_key` once the instance
 *  exists, so a row with a key and `updated_at >= since` is a run launched by (or after) the claim. */
export function followUpLaunchedSince(data: DataLayer, issueRef: string, sinceIso: string): boolean {
  const row = data
    .source()
    .db.all<{ process_key: string | null; updated_at: string | null; created_at: string | null; acknowledged_at: string | null; launched_at: string | null }>(
      "SELECT process_key, updated_at, created_at, acknowledged_at, launched_at FROM feature_runs WHERE feature_key = ?",
      [issueRef],
    )[0];
  if (!row || row.process_key == null) return false;
  const since = Date.parse(sinceIso);
  if (!Number.isFinite(since)) return false;
  // `launched_at` is the durable launch identity: written only by a (re-)seed, never by a dismissal,
  // so a run launched after the claim and later acknowledged still counts as that launch.
  if (row.launched_at != null) {
    const launched = Date.parse(row.launched_at);
    return Number.isFinite(launched) && launched >= since;
  }
  // Legacy row (seeded before `launched_at` existed): `updated_at` is mutable by a dismissal, so a
  // dismissed legacy row is conservatively never a launch.
  if (row.acknowledged_at != null) return false;
  const at = Math.max(Date.parse(row.updated_at ?? ""), Date.parse(row.created_at ?? ""));
  return Number.isFinite(since) && Number.isFinite(at) && at >= since;
}

/** Issue #1298: the epic a dispatched follow-up JOINS — its parent's epic only when that epic is
 *  finished: dispatched (`done`) AND delivered (`landed` — every slice PR and every previously joined
 *  follow-up merged; `done` alone is stamped at dispatch, while PRs still converge), so the follow-up lands as a new wave after the epic's last one. A running (or
 *  failed/abandoned, or unknown) epic is never joined: the follow-up runs standalone and stays linked
 *  to it through its ledger row. */
export async function followUpJoinsEpic(data: DataLayer, epicKey: string | null | undefined): Promise<string | null> {
  if (!epicKey) return null;
  const epic = await plansTracking(data).get(epicKey);
  if (epic?.derived_status !== "done") return null;
  const plan = await plans(data).get(epicKey);
  return plan && (await derivePlanDelivery(data, plan)) === "landed" ? epicKey : null;
}

/** The production follow-up starter: the canonical admission + `startFeature` (converge on). */
export function defaultFollowUpStarter(
  data: DataLayer,
  engine: EngineClient,
  admit: (repo: string, baseBranch: string) => Promise<string>,
  isMerged?: (prKey: string) => Promise<boolean>,
  // Issue #1147: the follow-up's declared prerequisites gate it exactly as at the HTTP/MCP doors.
  readinessFor: (issue: { repo: string; number: number; planKey: string }) => Promise<FeatureReadiness> = (issue) =>
    issueDependencyReadiness(issue, process.env.GITHUB_TOKEN ?? ""),
): FollowUpDispatchDeps {
  return {
    async start(issueRef, baseBranch, autoMerge, converge = true, epicKey = null) {
      const parsed = parseIssue(issueRef);
      if (!parsed) throw new Error(`auto-accept follow-up: unparseable issue ${issueRef}`);
      // Issue #1298 review: a member run may nominate its own epic's issue as a follow-up. The epic
      // cannot join itself, and holding its launch lock around `startFeature` (which takes the same
      // non-reentrant lock for that key) would deadlock, so a self-epic target is rejected outright.
      if (epicKey && parsed.planKey.toLowerCase() === epicKey.toLowerCase()) {
        throw new Error(`auto-accept follow-up ${issueRef}: is its own epic ${epicKey}`);
      }
      const own = await readinessFor(parsed);
      // Issue #1298 (operator ruling): a follow-up JOINS its epic only once the epic is finished, as a
      // new wave after the last one; it never joins a running epic's current wave. While the epic runs,
      // the follow-up runs standalone, linked to it through its ledger row (`followups.epic_key`).
      const base = await admit(parsed.repo, baseBranch);
      // The final join verdict and the membership write run under the epic's launch lock — the lock an
      // epic restart (`startPlan`) holds while it resets the epic to `planning` — so a restart can never
      // interleave between the verdict and the join and leave the follow-up in a running epic.
      const launch = async (): Promise<void> => {
      const joinEpic = await followUpJoinsEpic(data, epicKey);
      // Issue #1409: a follow-up joining an epic waits behind the epic's dependency gates too.
      const readiness = joinEpic ? withEpicGate(own, joinEpic, await inboundPlanDeps(data, joinEpic)) : own;
      // Admission + override cleanup are serialized under the SAME subject-keyed policy lock the
      // HTTP/MCP door holds, and the follow-up (a NEW run) admits through the ONE policy resolver
      // (issue #1139), so it never inherits a stale per-run threshold left on its issue key.
      await withKeyLock(autoAcceptPolicyLockKey(parsed.planKey), async () => {
      const { result } = await admitWithAutoAcceptPolicyHeld(
        data,
        parsed.planKey,
        undefined,
        () =>
          startFeature(data, engine, parsed, base, converge, autoMerge, null, {
            probes: readiness.probes,
            probeTimeout: readiness.probeTimeout,
            probePollEvery: readiness.probePollEvery,
          }, false, undefined, null, false, { epicKey: joinEpic }),
        (r) => r.outcome === "started",
      );
      if (result.outcome === "noop-terminal") throw new Error(`auto-accept follow-up ${issueRef}: no instance dispatched`);
      // A fresh run starts with no per-run overrides (the repo defaults apply), exactly like the
      // HTTP/MCP door — a settled earlier run's policy must not govern it. An adopted live run keeps its own.
      if (result.outcome === "started") {
        await clearFollowUpPolicy(data, parsed.planKey);
      }
      });
      };
      if (epicKey) await withFeatureLaunchLock(epicKey.toLowerCase(), launch);
      else await launch();
    },
    async launchedSince(issueRef, sinceIso) {
      const parsed = parseIssue(issueRef);
      return parsed !== null && followUpLaunchedSince(data, parsed.planKey, sinceIso);
    },
    isMerged,
  };
}
