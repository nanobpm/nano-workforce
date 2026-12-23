// Post-push PR create/adopt for a compiled delivery-graph agent cell (issue #1201).
//
// A compiled `agent` cell that must hand a PR onward (a `converge`/`merge` completion policy, or a
// downstream consumer binding its `pr` emit) gates its completion on a non-null `pr`. But the sandboxed
// agent cannot push its fresh branch (nanobpm/nano-coder#339) — the supervisor pushes AFTER the agent
// completes — so the agent cannot open the PR itself and returns `pr: null`. Unlike the implement-cell
// (`pr.reconcile-implement`), the compiled cell had no post-push reconciliation, so it escalated even
// after a successful supervisor push.
//
// This module is that reconciliation, lowered by `deliveryGraphCompiler.ts` as `<el>_prr` between the
// friction capture and the producer gate. It REUSES the implement-cell reconcile's canonical pieces —
// the adoptable-PR verdict (`classifyAdoptablePrs`), the claimed-completion and false-auth-escalation predicates — over the
// cell's run-scoped `feat/<node.id>` branch (which the runner resolves, the same branch the harness cut).
// Never worse than before: every unknown (lookup failure, ambiguity, missing inputs) passes the agent's
// result through unchanged, so the producer gate escalates exactly as it did pre-#1201.
import { isFalseAuthEscalation } from "./authFaultEscalation.ts";
import { AGENT_SKIPPED_STATUS, AGENT_TERMINAL_SUCCESS_STATUSES } from "./deliveryGraphCompiler.ts";
import { hasAnswerableQuestion } from "./escalationTaxonomy.ts";
import type { BranchLookup, ComparisonLookup, OpenPrLookup, PrCreator } from "./featureReconcile.ts";
import { RECOVERED_DRAFT_MARKER } from "./github.ts";
import { isClaimedCompletion } from "./implementEscalationReason.ts";
import { classifyAdoptablePrs } from "./implementReconcile.ts";
import { parsePr } from "./prParse.ts";

export interface DeliveryPrReconcileInput {
  /** The cell's effective `owner/repo` (runner-resolved; blank on a repoless run). */
  repo: unknown;
  /** The cell's effective base branch (runner-resolved). */
  base: unknown;
  /** The cell's run-scoped isolation branch `feat/<node.id>[-<runhash>]` (runner-resolved). */
  branch: unknown;
  nodeId: unknown;
  status: unknown;
  question: unknown;
  pr: unknown;
  /** The supervisor's push outcome for THIS job (`supervisorPush(job.variables).pushed`, read from the
   *  supervisor-owned harness envelope). An auth-only escalation is overridden ONLY when this is a literal
   *  `true` — otherwise a failed current push could adopt an earlier attempt's PR on the reused branch. */
  supervisorPushed?: boolean;
  /** `true` when an operator Continue on the cell's producer-contract escalation re-entered this
   *  reconcile (the node-unique `contractContinued` flag). The operator resolved the status/goal, so an
   *  EXISTING open PR from the cell's branch is adopted even for a `blocked`-style result — adopt-only:
   *  no PR is ever opened on a Continue (issue #1201 review). */
  continued?: boolean;
}

export interface DeliveryPrReconcileResult {
  reconciled: boolean;
  /** The agent's `pr`, or the adopted/opened `owner/repo#N`. */
  pr: string | null;
  /** The agent's `status` passed through VERBATIM (type included — a rejected `false`/`0` must never
   *  become an accepted absence), or `opened` when reconciled. */
  status: unknown;
  /** The agent's `question`, cleared when reconciled (the delivery answered it). */
  question: string | null;
  evidence: string | null;
  /** A thrown GitHub failure, for the worker to classify (transient → retry the job). */
  lookupError?: unknown;
}

export interface DeliveryPrIo {
  listPrs: OpenPrLookup;
  branch: BranchLookup;
  compare: ComparisonLookup;
  createPr?: PrCreator;
  /** Resolves the repo's default branch when no explicit base was supplied (a supported dispatch mode:
   *  the harness then clones the default branch). */
  defaultBranch?: (repo: string, token: string) => Promise<string | null>;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

/** Whether the agent's result is one a post-push reconcile may complete: no PR yet, and EITHER a
 *  (claimed) completion / blank status, OR an escalation whose only ask is the GitHub auth fault the
 *  sandbox raises when it cannot push (the pushed branch on GitHub is then the proof of delivery). A
 *  genuine question or a reported non-completion (`blocked`, `failed`, …) is the agent's own decision. */
export function shouldReconcileDeliveryPr(status: unknown, question: unknown, pr: unknown, supervisorPushed?: boolean): boolean {
  if (str(pr) !== undefined) return false;
  // A `skipped` producer deliberately delivered nothing: it keeps its skip status and null facts, never
  // adopting/opening a PR from the reused run-scoped branch (an earlier attempt's work).
  if (str(status) === AGENT_SKIPPED_STATUS) return false;
  if (isFalseAuthEscalation({ question, supervisorPushed })) return true;
  if (hasAnswerableQuestion(typeof question === "string" ? question : null)) return false;
  // Only an absent/blank STRING status counts as "no status": a non-string (`false`, `0`) is a rejected
  // result, never reconciled into a success.
  if (status !== undefined && status !== null && typeof status !== "string") return false;
  const s = str(status);
  return s === undefined || (s !== AGENT_SKIPPED_STATUS && AGENT_TERMINAL_SUCCESS_STATUSES.includes(s)) || isClaimedCompletion(s);
}

export function deliveryPrTitle(nodeId: string): string {
  return `feat: delivery-graph node ${nodeId}`;
}

export function deliveryPrBody(nodeId: string, branch: string): string {
  return [
    `The delivery-graph agent node \`${nodeId}\` completed without a pull request: the sandboxed agent`,
    `cannot push its branch, so the supervisor pushed \`${branch}\` after the round and the cell's`,
    "post-push reconcile opened this PR from it (nanobpm/nano-workforce#1201).",
    "",
    // Shared nwf provenance marker: a recovery draft opened by nwf is never a human hold.
    RECOVERED_DRAFT_MARKER,
  ].join("\n");
}

export async function reconcileDeliveryPr(
  input: DeliveryPrReconcileInput,
  io: DeliveryPrIo,
  token: string,
): Promise<DeliveryPrReconcileResult> {
  // Issue #1189 review: an enrolled PR must live in the cell's checkout repository — the repository the
  // dispatch write-access check authorized (`convergeConnectorRepo`). An agent-reported PR in any other
  // (or an unparseable) repository is dropped, so the producer gate escalates instead of enrolling it.
  const reported = str(input.pr);
  const cellRepo = str(input.repo);
  if (reported !== undefined && cellRepo !== undefined && parsePr(reported)?.repo.toLowerCase() !== cellRepo.toLowerCase()) {
    return { reconciled: false, pr: null, status: input.status ?? null, question: str(input.question) ?? null, evidence: `reported PR ${reported} is not in the cell's repository ${cellRepo}` };
  }
  const pass: DeliveryPrReconcileResult = {
    reconciled: false,
    pr: str(input.pr) ?? null,
    status: input.status ?? null,
    question: str(input.question) ?? null,
    evidence: null,
  };
  // Operator Continue: adopt an existing remote PR (never open one) instead of re-opening the escalation.
  // Continue ALWAYS forces adopt-only — even when the status alone would qualify for full reconciliation.
  const adoptOnly = input.continued === true && str(input.pr) === undefined && str(input.status) !== AGENT_SKIPPED_STATUS;
  const full = !adoptOnly && input.continued !== true && shouldReconcileDeliveryPr(input.status, input.question, input.pr, input.supervisorPushed);
  if (!full && !adoptOnly) return pass;
  const repo = str(input.repo);
  let base = str(input.base);
  const branch = str(input.branch);
  const nodeId = str(input.nodeId) ?? "node";
  if (!repo || !branch) return { ...pass, evidence: "no repository/branch resolved for the cell" };
  const done = (n: number): DeliveryPrReconcileResult => ({ reconciled: true, pr: `${repo}#${n}`, status: "opened", question: null, evidence: null });
  // Every GitHub call (default-branch resolve, listing, branch, compare, create) shares ONE catch so any
  // thrown failure reaches the worker's transient-retry classification — never swallowed into an
  // escalation. A lost create response retried this way is adopted by the listing on the next attempt.
  try {
    if (!base && io.defaultBranch) base = str(await io.defaultBranch(repo, token));
    if (!base) return { ...pass, evidence: "no base branch resolved for the cell" };
    const prs = await io.listPrs(repo, branch, token);
    // A `null` listing is an unavailable transport, not a confirmed "no PR" — never open a duplicate.
    if (prs === null) return { ...pass, evidence: "GitHub transport unavailable" };
    const verdict = classifyAdoptablePrs(prs, base);
    if (verdict.kind === "one") return done(verdict.pr.number);
    if (verdict.kind === "ambiguous") {
      return { ...pass, evidence: `ambiguous: ${verdict.prs.length} open PRs from ${branch} into ${base}` };
    }
    if (adoptOnly) return { ...pass, evidence: `no open PR from ${branch} to adopt on Continue` };
    const head = await io.branch(repo, branch, token);
    if (!head) return { ...pass, evidence: `no PR and no pushed branch ${branch}` };
    // The branch is run-scoped (`runScopedBranch`), so it is owned by this cell — no commit-ref proof needed.
    const cmp = await io.compare(repo, base, branch, token);
    if (!cmp) return { ...pass, evidence: "GitHub transport unavailable" };
    if (cmp.aheadBy <= 0) return { ...pass, evidence: `${branch} is not ahead of ${base}` };
    if (!io.createPr) return { ...pass, evidence: `could not open a PR from ${branch}` };
    // Ready (not draft) only when the agent vouched for its work with a terminal-success status.
    const s = str(input.status);
    const draft = !(s !== undefined && AGENT_TERMINAL_SUCCESS_STATUSES.includes(s));
    const created = await io.createPr(repo, branch, base, deliveryPrTitle(nodeId), deliveryPrBody(nodeId, branch), draft, token);
    if (!created || !Number.isFinite(created.number) || created.number <= 0) return { ...pass, evidence: `could not open a PR from ${branch}` };
    return done(created.number);
  } catch (err) {
    return { ...pass, evidence: `GitHub call failed for ${branch}`, lookupError: err };
  }
}

/** The reconcile result fields that DIFFER from the agent's own result (issue #1201 review). The compiled
 *  `_prr` task maps no outputs, so only what the worker returns is written; returning an unchanged field
 *  would be an equal-value write that escapes the node-local seed toward the shared root and breaks node
 *  isolation. An unreconciled result therefore returns nothing at all. */
export function changedReconcileFields(
  input: { pr?: unknown; status?: unknown; question?: unknown },
  res: Pick<DeliveryPrReconcileResult, "pr" | "status" | "question">,
): Partial<Pick<DeliveryPrReconcileResult, "pr" | "status" | "question">> {
  const out: Partial<Pick<DeliveryPrReconcileResult, "pr" | "status" | "question">> = {};
  if (res.pr !== (input.pr ?? null)) out.pr = res.pr;
  if (res.status !== (input.status ?? null)) out.status = res.status;
  if (res.question !== (input.question ?? null)) out.question = res.question;
  return out;
}
