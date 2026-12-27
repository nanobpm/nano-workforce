// nano-workforce — classify a failed merge-stage rebase and bound its retries (issue #1700).
//
// Repeated "could not resolve the conflict" escalations used to share one generic answer — retry — but
// the failures behind them had different causes: a job no worker ever leased, a legacy merge loop whose
// instance carried no repository envelope (every attempt exited in seconds without a workspace), a
// transient provider failure, work already superseded on the base, and genuine content conflicts. A
// plain retry fixes only the transient case; for the rest it re-runs the same failure.
//
// This module is the ONE classifier, retry decision and operator question for a failed rebase:
//
//   • `classifyRebaseFailure` reads the worker evidence (the agent's status/summary/question, whether
//     the job was ever activated, whether the instance carries a repository envelope) into a category.
//   • `rebaseFailureKey` fingerprints the failure by PR, head, base, category and normalized evidence;
//     `decideRebaseFailure` counts attempts per fingerprint (resetting on any material change) and allows
//     an automatic retry only where one can help: a transient failure (bounded), and a missing workspace
//     whose settings can be rebuilt (once). Everything else escalates with the recovery it needs.
//   • `rebaseFailureQuestion` reports the category, the last attempt, the conflicting paths and the
//     worker outcome to the operator.
//
// It never closes a suspected duplicate, discards changes or bypasses repository history policy: those
// stay operator decisions, which the question names. The pr.rebase-failure worker
// (workers/rebase-failure/worker.ts) gathers the evidence; merge-loop.bpmn routes on its decision.
// It complements the review-round workspace-fault handling of issue #1548 (app/workspaceFault.ts),
// whose missing-workspace pattern it reuses.

import { createHash } from "node:crypto";
import { isWorkspaceFaultText } from "./workspaceFault.ts";

export type RebaseFailureCategory =
  | "never-activated"
  | "missing-workspace"
  | "transient"
  | "superseded"
  | "policy-refusal"
  | "content-conflict"
  | "unknown";

/** Automatic retries allowed for one unchanged transient-failure fingerprint. */
export const TRANSIENT_RETRY_MAX = 2;

/** The fixed lead-in of every {@link rebaseFailureQuestion}. */
export const REBASE_FAILURE_QUESTION_PREFIX = "Rebase failed:";

export interface RebaseFailureEvidence {
  /** The rebase agent's reported status (`blocked`, …), or null when it reported none. */
  status: string | null;
  summary: string | null;
  question: string | null;
  /** True when the attempt ended on the agent SLA boundary rather than a result. */
  slaElapsed: boolean;
  /** Whether the poller saw a worker lease the rebase job: true / false / null (unknown — no ledger row). */
  activated: boolean | null;
  /** Whether the merge-loop instance carries a repository envelope (`io.nanobpm.agentTask`). */
  hasEnvelope: boolean;
  /** The raw stderr of the agent's failed `git push` (its `remote:` lines and `! [remote rejected]`
   * refs), when it captured one (issue #1845). Classified structurally before any free-text heuristic. */
  pushStderr?: string | null;
}

const TRANSIENT_RE =
  /\b((?:http(?:\/\d(?:\.\d)?)?|status|error|code|returned)[:\s]+5\d\d|5\d\d (?:error|server error|internal server error)|internal server error|bad gateway|service unavailable|gateway time-?out|rate limit|secondary rate|econnreset|etimedout|eai_again|socket hang up|could not resolve host|connection (reset|refused|timed out)|network (error|is unreachable)|temporar(il)?y (unavailable|failure)|try again later|timed? ?out)\b/i;
const SUPERSEDED_RE =
  /\b(superseded|already (merged|landed|applied|present|in (the )?base|on (the )?base)|duplicate of|duplicates? (pr|pull request)|no longer needed|changes are already|nothing left to (rebase|apply)|empty after (the )?rebase)\b/i;
const CONFLICT_RE = /\bconflict/i;
// A negated mention ("with no conflicts", "without any conflicts", "conflict-free") says the opposite.
// A failed-resolution sentence ("No conflicts could be resolved", "no conflicts were resolved") reports
// unresolved conflicts, so the negation strip must leave it intact.
const NEGATED_CONFLICT_RE =
  /\b(?:no|without(?: any)?|zero|0)\s+conflicts?(?:\s+markers?)?\b(?!\s+(?:could|can(?:not)?|couldn't|can't|were|was|have|has|had|got|are|is|be)(?:\s+(?:not|never|be|been|automatically))*\s+resolv\w*)|\bconflict-free\b/gi;
// The host refused the result on repository policy (protected branch, rulesets, signing, force-push
// ban). Generic policy terms (signed commits, linear history) need refusal context: a satisfied
// policy ("rebased with signed commits") is not a refusal. A retry repeats it and the policy is never bypassed: an operator must decide.
const POLICY_RE =
  /\b(GH00[6-9]|GH01\d|repository rule violations?|hook declined|cannot (?:update|force-push to|delete) this protected (?:ref|branch)|changes must be made through a pull request|required status checks? "?[^"\n]*"? (?:is|are) expected|approving reviews? (?:is|are) required|force[- ]push(?:es|ing)? (?:is |are )?(?:not allowed|disabled|forbidden|prohibited|blocked)|(?:must|required? to|requires?|need(?:s|ed)?|missing|without|not|unverified|unsigned)(?:\s+\w+){0,2}?\s*(?:verified|signed)? ?(?:signatures?|signed commits?)|(?:verified|signed) (?:signatures?|commits?) (?:are |is )?(?:required|missing)|(?:commits?|pushes?) (?:must|need(?:s)? to|are required to|is required to) be (?:signed|verified)|(?:requires?|must (?:have|maintain)|violat\w*|non-?)\s*(?:a )?linear history)\b/i;

// A bare "protected branch" / "branch protection" mention is descriptive ("rebased onto protected branch
// main") unless the same line/sentence carries refusal context (issue #1826 widened this from a `;`-clause:
// an agent often writes "protected branch main; push … refused the update"). A network refusal ("connection refused") is not a
// policy refusal, so it never counts as context.
const PROTECTED_BRANCH_RE = /\b(?:protected branch|branch protection)\b/i;
const REFUSAL_RE =
  /\b(?:refus\w*|reject\w*|declin\w*|denied|den(?:y|ies)|block\w*|prevent\w*|violat\w*|forbid\w*|prohibit\w*|not (?:allowed|permitted)|cannot|can't|failed to (?:update|push))\b/i;
// A weak verb immediately explained by a cause ("cannot push because of branch protection") stays a refusal.
// A network cause ("cannot push because connection refused") is still the network error's symptom.
const WEAK_REFUSAL_RE =
  /\b(?:cannot|can't|failed to (?:update|push))\b((?:\s+[\w-]+){0,2}\s+(?:because|due to|owing to|as a result of)\b[^,;]*)?/gi;
function stripWeakRefusals(p: string): string {
  return p.replace(WEAK_REFUSAL_RE, (m: string, cause: string | undefined) =>
    cause !== undefined && !TRANSIENT_RE.test(cause) ? m : (cause ?? ""),
  );
}
function protectedBranchRefusal(text: string): boolean {
  return text
    .split(/\n|\.\s/)
    // A weak refusal verb ("cannot push", "failed to push") beside a network error is that error's
    // symptom, not a policy refusal: only an explicit refusal (refused/rejected/denied…) counts then.
    // Scoped to the `;`-separated clause carrying the network error (commas do not split: "failed to push,
    // connection refused" is one failure), and an explicitly causal weak verb ("Cannot push because of
    // branch protection, a later fetch failed: HTTP 503") keeps its refusal.
    .map((c) =>
      c
        .split(/(?<=;)/)
        .map((p) => (TRANSIENT_RE.test(p) ? stripWeakRefusals(p) : p))
        .join(""),
    )
    .map((c) => c.replace(/\bconnection (?:refused|reset|timed out)\b/gi, ""))
    .some((c) => PROTECTED_BRANCH_RE.test(c) && REFUSAL_RE.test(c));
}

// Structured `git push` stderr (issue #1845). GitHub reports a policy refusal as `remote: error: GH00x`
// lines and git as a `! [remote rejected] <ref> (<reason>)` line: these are machine-emitted, so they are
// classified exactly instead of through prose heuristics. A transport failure never reaches the remote,
// so it shows as a `fatal: unable to access …` / connection error with no remote verdict at all.
const PUSH_POLICY_RE =
  /^\s*(?:remote:\s*error:\s*GH0\d\d\b|remote:\s*error:.*\b(?:protected branch|repository rule violations?|ruleset)\b|!\s*\[remote rejected\][^\n]*\((?:protected branch hook declined|pre-receive hook declined|[^)]*\b(?:rule|protected|bypass|signature|signed)\b[^)]*)\))/im;
// `fatal: unable to access` / `Could not read from remote repository` alone are NOT transport evidence:
// git prints them for permanent access failures too (any non-retryable HTTP 4xx — 401/403/404/413…, SSH publickey denial; 408/429 stay retryable), so only an
// explicit network symptom or a retryable 5xx counts, and an access denial is never retried (returns null).
const PUSH_ACCESS_DENIED_RE =
  /\b(?:permission denied|returned error: 4(?!08|29)\d\d|(?:RPC failed; )?HTTP 4(?!08|29)\d\d|authentication failed|repository not found|write access to repository not granted|access denied|invalid username or (?:password|token))\b/i;
const PUSH_TRANSIENT_RE =
  /^\s*(?:fatal:\s*the remote end hung up unexpectedly|error:\s*RPC failed|ssh: connect to host)|\b(?:could not resolve host|connection (?:reset|refused|timed out)|returned error: (?:5\d\d|408|429)|HTTP (?:408|429)|operation timed out|early EOF)\b/im;

/** Classify a captured `git push` stderr: `policy-refusal` for a remote policy verdict, `transient` for
 * a transport failure, or null when it carries no recognised structured signal (the caller falls back
 * to the free-text heuristics). A policy verdict wins: it came from the server, so the push got through. */
export function classifyPushStderr(stderr: string | null | undefined): "policy-refusal" | "transient" | null {
  if (typeof stderr !== "string" || stderr.trim() === "") return null;
  if (PUSH_POLICY_RE.test(stderr)) return "policy-refusal";
  if (PUSH_ACCESS_DENIED_RE.test(stderr)) return null;
  if (PUSH_TRANSIENT_RE.test(stderr)) return "transient";
  return null;
}

/** Classify one failed rebase attempt from the worker evidence. Order matters: an attempt that never
 * reached a worker, or ran without a workspace, says nothing about the branch content. */
export function classifyRebaseFailure(e: RebaseFailureEvidence): RebaseFailureCategory {
  const text = [e.summary, e.question].filter((t): t is string => typeof t === "string").join("\n");
  if (e.slaElapsed && e.activated === false) return "never-activated";
  if (!e.hasEnvelope || isWorkspaceFaultText(text)) return "missing-workspace";
  const pushed = classifyPushStderr(e.pushStderr);
  if (pushed !== null) return pushed;
  if (SUPERSEDED_RE.test(text)) return "superseded";
  if (conflictPathsOf(text).length > 0) return "content-conflict";
  if (POLICY_RE.test(text) || protectedBranchRefusal(text)) return "policy-refusal";
  if (TRANSIENT_RE.test(text)) return "transient";
  if (CONFLICT_RE.test(text.replace(NEGATED_CONFLICT_RE, ""))) return "content-conflict";
  return "unknown";
}

/** The conflicting paths the agent reported (git's `CONFLICT (…): Merge conflict in <path>` and
 * `both modified: <path>` lines), sorted and de-duplicated. */
export function conflictPathsOf(...texts: unknown[]): string[] {
  const out = new Set<string>();
  for (const t of texts) {
    if (typeof t !== "string") continue;
    for (const m of t.matchAll(/^\s*CONFLICT \([^)]*\): Merge conflict in `?([^\s`]+?)`?$/gm)) {
      if (m[1]) out.add(m[1]);
    }
    for (const m of t.matchAll(/^\s*CONFLICT \([^)]*\/delete\): `?([^\s`]+?)`? deleted in /gm)) {
      if (m[1]) out.add(m[1]);
    }
    for (const m of t.matchAll(/^\s*both (?:modified|added|deleted):\s+`?([^\s`]+?)`?\s*$/gm)) {
      if (m[1]) out.add(m[1]);
    }
  }
  return [...out].sort();
}

/** Normalize evidence text so a re-run that reports the same failure fingerprints identically:
 * commit SHAs, numbers and timestamps vary between runs without changing the failure. */
export function normalizeEvidence(text: string): string {
  return text
    .toLowerCase()
    .replace(/\b[0-9a-f]{7,40}\b/g, "<sha>")
    .replace(/\d+/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();
}

export interface RebaseFailureKeyInput {
  prKey: string;
  headSha: string | null;
  baseSha: string | null;
  category: RebaseFailureCategory;
  paths: readonly string[];
  evidence: string;
}

/** The retry fingerprint: PR, head, base, category and the relevant evidence. Any change to one of
 * them is a material change that resets the attempt count. */
export function rebaseFailureKey(k: RebaseFailureKeyInput): string {
  const evidence = createHash("sha256")
    .update(`${k.paths.join("\n")}\u0000${normalizeEvidence(k.evidence)}`)
    .digest("hex")
    .slice(0, 16);
  return [k.prKey, k.headSha ?? "?", k.baseSha ?? "?", k.category, evidence].join("|");
}

/** The per-PR ledger carried across attempts in the `rebaseFailureLedger` process variable (JSON). */
export interface RebaseFailureLedger {
  key: string;
  attempts: number;
  rebuiltEnvelope: boolean;
}

export function parseLedger(raw: unknown): RebaseFailureLedger | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (v === null || typeof v !== "object") return null;
    const r: Record<string, unknown> = { ...v };
    if (typeof r.key !== "string" || typeof r.attempts !== "number") return null;
    return { key: r.key, attempts: r.attempts, rebuiltEnvelope: r.rebuiltEnvelope === true };
  } catch {
    return null;
  }
}

export interface RebaseFailureDecision {
  action: "retry" | "escalate";
  /** True when this retry must first rebuild the repository envelope. */
  rebuildEnvelope: boolean;
  /** Attempts seen for this exact fingerprint, including this one. */
  attempts: number;
  /** True when the fingerprint matches the previous attempt's (nothing material changed). */
  unchanged: boolean;
  /** True when a retry would have helped but the rebase-round budget is spent. */
  budgetExhausted: boolean;
  ledger: RebaseFailureLedger;
}

/** Decide whether to retry automatically. A retry is allowed only where it can help, and is bounded
 * by fingerprint: a transient failure up to {@link TRANSIENT_RETRY_MAX} times, a missing workspace once
 * after rebuilding its settings (only when they can be rebuilt). */
export function decideRebaseFailure(input: {
  key: string;
  category: RebaseFailureCategory;
  previous: RebaseFailureLedger | null;
  canRebuildEnvelope: boolean;
  /** False when the merge loop's rebase-round budget (`rebaseRound < rebaseMax`) is spent: a retry
   * re-enters the rebase directly, bypassing the budget gateway, so it is enforced here. */
  budgetLeft?: boolean;
}): RebaseFailureDecision {
  const unchanged = input.previous !== null && input.previous.key === input.key;
  const attempts = unchanged && input.previous ? input.previous.attempts + 1 : 1;
  const rebuiltBefore = unchanged && input.previous ? input.previous.rebuiltEnvelope : false;
  let action: "retry" | "escalate" = "escalate";
  let rebuildEnvelope = false;
  if (input.category === "transient" && attempts <= TRANSIENT_RETRY_MAX) action = "retry";
  if (input.category === "missing-workspace" && input.canRebuildEnvelope && !rebuiltBefore) {
    action = "retry";
    rebuildEnvelope = true;
  }
  const budgetExhausted = action === "retry" && input.budgetLeft === false;
  if (budgetExhausted) {
    action = "escalate";
    rebuildEnvelope = false;
  }
  return {
    action,
    rebuildEnvelope,
    budgetExhausted,
    attempts,
    unchanged,
    ledger: { key: input.key, attempts, rebuiltEnvelope: rebuiltBefore || rebuildEnvelope },
  };
}

/** The recovery each category needs — never an automatic close, discard or history rewrite. */
export function recoveryFor(category: RebaseFailureCategory, conflictStrategy: string | null): string {
  switch (category) {
    case "never-activated":
      return "No worker leased the senior:rebase job before its time budget ran out. Check that a worker host advertising senior:rebase is running and has capacity, then reply to retry.";
    case "missing-workspace":
      return "The rebase agent ran without a provisioned workspace (no repository settings reached the job, or the clone failed). The merge loop already rebuilt the repository settings once for this failure where it could. Check the worker host's clone of the PR head, or restart the merge stage for this PR, then reply to retry.";
    case "transient":
      return "The failure looks transient (provider or network error) and persisted through the automatic retries. Check the provider status, then reply to retry.";
    case "superseded":
      return "The agent reports that this PR's changes appear to be already on the base branch (superseded or duplicate). Verify that, and close the PR yourself if it is redundant — it was not closed automatically. Otherwise reply with guidance.";
    case "policy-refusal":
      return "The repository refused the result on policy (protected branch, ruleset, required signatures or a force-push ban). The policy was not bypassed. Decide whether to update the branch another way (for example with the merge strategy) or adjust the rule, then reply with guidance.";
    case "content-conflict":
      return `The branch has content conflicts the agent could not resolve. Resolve them on the branch using the repository's ${conflictStrategy === "rebase" ? "rebase" : "merge"} strategy (history policy is not bypassed), or reply with resolution guidance.`;
    default:
      return "The rebase agent gave no recognisable cause. Read its summary below and the PR, then resolve the conflict or reply with guidance.";
  }
}

export interface RebaseFailureReport {
  prKey: string;
  category: RebaseFailureCategory;
  decision: RebaseFailureDecision;
  headSha: string | null;
  baseRef: string | null;
  baseSha: string | null;
  paths: readonly string[];
  status: string | null;
  summary: string | null;
  /** The agent's reported decision question (the choices an operator must pick between). */
  question?: string | null;
  /** Whether the repository settings were rebuilt for this failure, or why the rebuild was refused. */
  rebuild?: { performed: true } | { performed: false; refusal: string } | null;
  slaElapsed: boolean;
  activated: boolean | null;
  worker: string | null;
  durationSeconds: number | null;
  conflictStrategy: string | null;
}

function short(sha: string | null): string {
  return sha ? sha.slice(0, 12) : "unknown";
}

/** The operator question for an escalated rebase failure. */
export function rebaseFailureQuestion(r: RebaseFailureReport): string {
  const outcome = r.slaElapsed
    ? r.activated === false
      ? "never activated (no worker leased the job)"
      : "time budget (SLA) elapsed before a result"
    : `reported ${r.status ?? "no status"}`;
  // A never-activated attempt ran nowhere: any worker/duration belongs to an earlier attempt.
  const ran = (r.activated === false ? [] : [
    r.worker ? `on worker ${r.worker}` : null,
    r.durationSeconds !== null ? `(activated ${r.durationSeconds}s before this check)` : null,
  ]).filter((s) => s !== null);
  const lines = [
    `${REBASE_FAILURE_QUESTION_PREFIX} ${r.category}. The automated rebase of ${r.prKey} did not bring the branch up to date with its base.`,
    `Last attempt: head ${short(r.headSha)} onto ${r.baseRef ?? "the base"} at ${short(r.baseSha)}; worker outcome: ${outcome}${ran.length > 0 ? ` ${ran.join(" ")}` : ""}.`,
    `Conflicting paths: ${r.paths.length > 0 ? r.paths.join(", ") : "none reported"}.`,
    r.decision.unchanged
      ? `This failure is unchanged across ${r.decision.attempts} attempts (same head, base, cause and evidence): a plain retry will repeat it.`
      : "This is the first attempt with this head, base and evidence.",
    r.decision.budgetExhausted
      ? "An automatic retry could help, but the merge loop's rebase-round budget is spent, so it was not attempted."
      : null,
    r.rebuild?.performed === true ? "The repository settings were rebuilt from the PR head for an earlier attempt." : null,
    r.rebuild && r.rebuild.performed === false
      ? `The repository settings could NOT be rebuilt: ${r.rebuild.refusal} Fix that first — re-checking the clone or restarting the merge stage will not help.`
      : null,
    `Recovery: ${recoveryFor(r.category, r.conflictStrategy)}`,
  ].filter((l): l is string => l !== null);
  const summary = typeof r.summary === "string" ? r.summary.trim() : "";
  if (summary !== "") lines.push(`Agent summary: ${summary.slice(0, 1500)}`);
  const question = typeof r.question === "string" ? r.question.trim() : "";
  if (question !== "" && question !== summary) lines.push(`Agent question (the decision needed): ${question.slice(0, 1500)}`);
  return lines.join("\n\n");
}
