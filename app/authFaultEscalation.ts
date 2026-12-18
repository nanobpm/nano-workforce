// False "restore GitHub auth" escalations (issue #1193) — the ONE canonical detector.
//
// nano-coder's sandbox hides host credentials (`~/.config/gh`, git credential helpers) from agent
// commands (nanobpm/nano-coder#339). An agent that runs `git push` (or an un-brokered `gh`) therefore
// sees "could not read Username" / "Authentication failed" and escalates "restore GitHub auth for this
// worker" — yet the SUPERVISOR pushes the agent's branch after the round, so the commit is already on
// the remote and the escalation is false (user task 1318212 on nanobpm/nano-bpm#2835: the supervisor
// had already pushed e5560b60c2). Every raise site asks THIS module whether an escalation is such a
// false auth fault, so the rule can never drift between the review loop and the implement cell:
//
//   • the review loop (`classifyEscalation`, app/escalationTaxonomy.ts) reclassifies it `transient`, so
//     `pr.persist-escalation` opens nothing and the loop re-enters its review wait on the pushed head;
//   • the implement cell (`shouldReconcileImplement`, app/implementReconcile.ts) reconciles it against
//     the remote — adopting the PR on the pushed branch, or opening one from it — instead of paging.
//
// The agent-facing half of the contract (commit, don't push; brokered `gh`) is the ONE prompt fragment
// in app/pushContract.ts.

/** Phrases git / gh / the agent use when GitHub credentials are unavailable to the agent's command.
 *  Matched case-insensitively against the escalation question (and summary). */
export const AUTH_FAULT_PATTERNS: readonly RegExp[] = [
  // Every pattern is SCOPED to git/GitHub: a generic credential failure of another tool (an npm registry,
  // a cloud CLI) is a genuine blocker the supervisor's branch push does not clear, so it must still page.
  /could not read (?:username|password) for '?https?:\/\/(?:[^/\s']*@)?github\.com\b[^\s']*'?/i,
  /(?:git(?:hub)?|\bgh)\b[^\n]{0,60}could not read (?:username|password)\b/i,
  /authentication failed for '?https?:\/\/(?:[^/\s']*@)?github\.com\b[^\s']*'?/i,
  /(?:git(?:hub)?|\bgh)\b[^\n]{0,60}authentication failed\b/i,
  /git@github\.com: permission denied \(publickey\)/i,
  // The gh CLI diagnostic's whole login invocation ("…please run: gh auth login") is the auth span, so
  // stripping it leaves no stray "please run:" request behind.
  /(?:\b(?:please\s+)?run:?\s+)?\bgh auth login\b/i,
  /not logged in(?:to| to)? (?:any )?(?:github|gh)\b/i,
  // gh in the sandbox cannot read its config dir (c8ctl-plugin-nano#433): both the EACCES and EPERM forms.
  /\bgh: failed to read configuration\b[^\n]{0,120}(?:permission denied|operation not permitted)/i,
  /\.config\/gh\b[^\n]{0,80}(?:permission denied|operation not permitted)/i,
  // Only determiners/worker nouns may sit between the verb and "GitHub": arbitrary intervening text would
  // swallow a separate blocker ("fix database credentials before restoring GitHub auth").
  /\b(?:restor(?:e|ing)|fix(?:ing)?|missing|no|lost|broken|configur(?:e|ing)|re-?authenticat(?:e|ing))(?:\s+(?:the|its|my|your|this|that|our|worker'?s?|agent'?s?|sandbox'?s?|host'?s?))*\s+(?:github|gh|git)\b[^.\n]{0,20}\b(?:authentication|auth|credentials?|token)\b/i,
  /(?:github|gh|git)\b[^.\n]{0,20}\b(?:authentication|auth|credentials?|token)\b[^.\n]{0,30}\b(?:missing|unavailable|failed|broken|denied|expired|not (?:available|configured))/i,
  // Both token names share the fault qualifier — a bare mention ("GH_TOKEN or GITHUB_TOKEN?") is not a fault.
  /\b(?:gh_token|github_token)\b[^.\n]{0,30}\b(?:unset|missing|empty|not set)\b/i,
];

/** Contexts where a GitHub credential is missing OUTSIDE the worker sandbox (CI workflows, repository /
 *  Actions secrets, deploy/release environments). The supervisor's branch push cannot fix those, so such
 *  a question is a genuine blocker and must still page — even when it also matches an auth pattern. */
export const NON_WORKER_AUTH_CONTEXTS: readonly RegExp[] = [
  // Only phrases that PLACE the credential outside the worker — bare "CI"/"release" mentions (a fix-ci round's
  // own push fault, a feat/fix-ci branch) must not veto the worker's sandbox auth fault.
  /\b(?:in|from|for|by)\s+(?:the\s+)?(?:ci|github actions|release|deploy(?:ment)?|publish)\s+(?:workflows?|jobs?|pipelines?|runners?|environments?)\b/i,
  /\bgithub actions\b[^.\n]{0,40}\b(?:secrets?|tokens?|credentials?|permissions?)\b/i,
  /\bactions\s+secrets?\b/i,
  /\b(?:repository|repo|org(?:anization)?|environment)\s+secrets?\b/i,
  /\.github\/workflows\b/i,
];

/** True iff `text` reads as the WORKER's own GitHub credential/auth fault (not a CI/secret blocker). */
export function isAuthFaultText(text: unknown): boolean {
  return (
    typeof text === "string" &&
    AUTH_FAULT_PATTERNS.some((re) => re.test(text)) &&
    !NON_WORKER_AUTH_CONTEXTS.some((re) => re.test(text))
  );
}

/** What the supervisor reported about its post-round push. */
export interface SupervisorPush {
  /** True only when the job result says the supervisor's push SUCCEEDED (`pushed: true`). */
  pushed: boolean;
  /** The pushed head SHA, when reported. */
  head: string | null;
}

const AGENT_RESULT_KEY = "io.nanobpm.agentResult";
const HEAD_KEYS = ["pushedHead", "headSha", "commitSha", "head"] as const;

function field(obj: unknown, key: string): unknown {
  if (obj !== null && typeof obj === "object" && key in obj) return Object.getOwnPropertyDescriptor(obj, key)?.value;
  return undefined;
}

function firstSha(obj: unknown): string | null {
  for (const k of HEAD_KEYS) {
    const v = field(obj, k);
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return null;
}

/** Read the supervisor's push outcome from a job's variables — ONLY the supervisor-owned harness envelope
 *  (`io.nanobpm.agentResult.pushed`). The top-level `pushed` variable is NOT consulted: it is the agent's
 *  own self-reported result field, and process-scoped, so a stale `pushed:true` from an earlier round (or
 *  an agent's claim) would otherwise auto-resolve a genuine auth failure (fail open). Only a literal
 *  `true` counts — absent/false/"true"-string never does (fail closed: page a human). */
export function supervisorPush(vars: Record<string, unknown> | null | undefined): SupervisorPush {
  const env = vars?.[AGENT_RESULT_KEY];
  const pushed = field(env, "pushed") === true;
  return { pushed, head: pushed ? firstSha(env) : null };
}

/** The canonical predicate: an escalation whose QUESTION is a GitHub auth fault, raised on a job whose
 *  supervisor push SUCCEEDED, is a FALSE escalation — the work is already on the remote. Only the
 *  question is matched (never the summary), so a slice that merely implements auth code is not caught. */
export function isFalseAuthEscalation(input: { question?: unknown; supervisorPushed?: boolean }): boolean {
  return input.supervisorPushed === true && isAuthFaultText(input.question) && isAuthOnlyQuestion(input.question);
}

/** True iff every question/decision request in `text` is itself the auth fault. A MIXED escalation — an auth
 *  error plus an unrelated decision ("…could not read Username… Should getUser() throw or return null?") —
 *  is NOT auth-only: auto-resolving it would silently discard the independent decision, so it must page.
 *  Fail closed: the text is split into CLAUSES (on sentence punctuation regardless of the next letter's case,
 *  commas/semicolons, newlines and the conjunctions and/but/or), and any clause that is not itself an
 *  auth-fault clause yet asks something (`?`) or carries a decision cue (should/which/whether/decide/
 *  choose/prefer) or a request cue (an imperative action verb, "can you", "please") vetoes — so a decision
 *  or an independent request ("…or provide the OpenAI API token.") pages regardless of its punctuation. */
export function isAuthOnlyQuestion(text: unknown): boolean {
  if (typeof text !== "string") return false;
  const clauses = text.split(/(?<=[.!?])(?=\s|$)|[,;\n\u2013\u2014]+|\s(?:and|but|or)\s/i);
  return !clauses.some((c) => {
    if (AUTH_FAULT_PATTERNS.some((re) => re.test(c))) return carriesIndependentAsk(c);
    // Fail closed: a non-auth clause with ANY word beyond credential/diagnostic filler is a separate ask
    // ("…, then publish the release.", "…, force-push main.") whatever its verb — no verb deny-list.
    return (c.includes("?") || DECISION_CUE.test(c) || REQUEST_CUE.test(c) || NEED_CUE.test(c) || hasContentWord(c)) && !isCredentialContinuation(c);
  });
}

/** An auth-fault clause is exempt only for its AUTH span: strip every auth-fault match and veto if what is
 *  left still carries a decision cue or names a non-GitHub credential ("Which HTTP status should getUser() return once I fix GitHub
 *  auth?" leaves "Which HTTP status should getUser() return once I ?" — a genuine decision that must page). */
function carriesIndependentAsk(clause: string): boolean {
  let rest = clause;
  for (const re of AUTH_FAULT_PATTERNS) rest = rest.replace(new RegExp(re.source, `${re.flags.replace("g", "")}g`), " ");
  if (DECISION_CUE.test(rest) || FOREIGN_CREDENTIAL_CUE.test(rest)) return true;
  // Fail closed: anything left over after the auth span beyond credential/polite filler is a separate
  // ask ("Restore GitHub auth, then publish the release.", "Once I fix GitHub auth, force-push main.") —
  // never a verb deny-list, which any unlisted verb bypasses.
  return hasContentWord(rest);
}

/** True iff `rest` (an auth clause with its auth span stripped) has any word beyond polite/credential filler. */
function hasContentWord(rest: string): boolean {
  return rest
    .replace(POLITE_REQUEST_CUE_G, " ")
    .split(/[^a-z']+/i)
    .some((w) => /[a-z]/i.test(w) && !AUTH_FILLER.has(w.toLowerCase()));
}

/** A coordinated clause that continues the SAME credential request without repeating "GitHub" ("…restore
 *  GitHub auth or fix credentials for this worker?"). Only reached when the whole text already matched a
 *  GitHub auth-fault pattern (see {@link isFalseAuthEscalation}). Fail closed: the clause must be EXACTLY a
 *  credential action whose object is unqualified or git/GitHub-qualified (only determiners, "git"/"github"
 *  and an optional "for this worker/host/machine" tail are allowed) — any other qualifier ("database
 *  credentials", "the OpenAI API token", "the Postgres connection") is a different blocker and pages. */
function isCredentialContinuation(clause: string): boolean {
  return CREDENTIAL_CONTINUATION.test(clause.trim());
}

const CREDENTIAL_CONTINUATION =
  /^(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?|please\s+)?(?:restore|fix|re-?authenticate|configure|provide|set\s+up|refresh|renew)(?:\s+(?:the|its|my|your|this|that|these|those|worker'?s?|git|github|gh))*(?:\s+(?:authentication|auth|credentials?|tokens?|login))?(?:\s+(?:for|on)\s+(?:the|this|that)\s+(?:worker|host|machine|runner|agent))?\s*[?.!]?$/i;

/** An independent REQUEST, punctuation-independent: a polite/modal ask anywhere, or a clause that opens with
 *  an action verb (optionally after "also"/"then"/"please"). */
const REQUEST_CUE =
  /\b(?:can|could|would|will)\s+you\b|\bplease\b|^\s*(?:(?:also|then)\s+)?(?:restore|fix|re-?authenticate|configure|provide|set\s+up|refresh|renew|add|grant|give|supply|share|send|install|enable|create|rotate|update|issue|generate|approve|confirm|review|merge|run|delete|remove|change|rename|bump|migrate|accept|reject)\b/i;

/** Fail closed on declarative / mid-clause asks ("I also need the Stripe key", "Kindly provide…", "We need
 *  you to add…"): any clause naming a need or a credential noun vetoes unless it is itself an auth-fault or a
 *  git/GitHub credential-continuation clause. */
const NEED_CUE = /\b(?:need|needs|needed|require|requires|required|kindly|want|wants|keys?|tokens?|secrets?|passwords?|credentials?|api)\b/i;

/** The position-independent (polite/modal) half of {@link REQUEST_CUE}. */
const POLITE_REQUEST_CUE = /\b(?:can|could|would|will)\s+you\b|\bplease\b/i;

const POLITE_REQUEST_CUE_G = new RegExp(POLITE_REQUEST_CUE.source, "gi");

/** Words that may surround an auth span in a polite auth-only ask without making it a separate request. */
const AUTH_FILLER = new Set(["the", "a", "an", "this", "that", "its", "my", "your", "for", "on", "to", "of", "in", "worker", "host", "machine", "runner", "agent", "again", "now", "too", "also", "then", "so", "i", "can", "push", "it", "git", "github", "gh", "is", "are", "be", "need", "needs", "needed", "require", "requires", "required",
  // git/gh diagnostic noise around the auth span ("fatal: … No such device or address", "git push failed:")
  "fatal", "error", "failed", "no", "such", "device", "address", "terminal", "prompts", "disabled", "remote", "origin", "with", "while", "when", "pushing", "after", "once", "works", "working",
  // the gh CLI login banner ("gh: To get started with GitHub CLI, please run: gh auth login")
  "get", "started", "cli"]);

const DECISION_CUE = /\b(?:should|which|whether|decide|choose|prefer)\b/i;

/** A credential noun left over after the GitHub auth span is stripped names a DIFFERENT credential. */
const FOREIGN_CREDENTIAL_CUE = /\b(?:keys?|secrets?|passwords?|api)\b/i;

/** The supervisor's pushed head ONLY when it is run-bound (issue #1198 review): the head must be one of
 *  the commits THIS run authored (`io.nanobpm.agentResult.commits` — the finalizer's `startSha..HEAD`).
 *  A successful re-push of an unchanged pre-existing head (e.g. another plan's leftover `feat/t1` the
 *  agent resumed) reports `pushed: true` with that old SHA but no new commits, so it is NOT ownership
 *  evidence and yields `null` (fail closed). Absent/malformed `commits` also yields `null`. */
export function runAuthoredHead(vars: Record<string, unknown> | null | undefined): string | null {
  const { head } = supervisorPush(vars);
  if (!head) return null;
  const commits = field(vars?.[AGENT_RESULT_KEY], "commits");
  if (!Array.isArray(commits)) return null;
  const want = head.toLowerCase();
  return commits.some((c) => typeof c === "string" && c.trim().toLowerCase() === want) ? head : null;
}
