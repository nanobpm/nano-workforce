// pr.rebase-failure — classify a failed merge-stage rebase and decide whether retrying can help
// (issue #1700).
//
// merge-loop.bpmn routes every failed rebase here before it escalates: an agent that could not resolve
// the conflict, an agent SLA that elapsed, and an exhausted rebase budget. The worker gathers the
// evidence (the agent's reported outcome, the activation ledger, the instance's repository envelope,
// the PR's current head and base), classifies it (app/rebaseFailure.ts), and either:
//
//   • retries — `rebaseFailureAction = "retry"`, for a bounded transient failure, or for a legacy
//     instance with no repository envelope whose settings it rebuilds here ONCE (the rebuilt envelope is
//     returned as result variables, which reach the next senior:rebase job); or
//   • escalates — `rebaseFailureAction = "escalate"` with `rebaseFailureQuestion`, which the merge
//     escalation tasks use as the question: the category, last attempt, conflicting paths, worker
//     outcome and the recovery it needs.
//
// The per-fingerprint attempt ledger rides the `rebaseFailureLedger` process variable, so an unchanged
// failure is recognised across operator retries and any material change (head, base, cause, evidence)
// resets it. This task declares no output mappings: its result variables land in process scope.

import type { AppJobHandler } from "@nanobpm/urban";
import { getAgentJobActivation, lastActivatedWorker } from "../../app/agentActivationLedger.ts";
import { ForkUnservableError, mergeAgentEnvelopeVars } from "../../app/forkPr.ts";
import { fetchBranchHead, fetchPrHead } from "../../app/github.ts";
import { classifyGithubError, describeGithubFailure, retryingGithubWorker } from "../../app/githubTransient.ts";
import {
  classifyRebaseFailure,
  conflictPathsOf,
  decideRebaseFailure,
  parseLedger,
  rebaseFailureKey,
  rebaseFailureQuestion,
} from "../../app/rebaseFailure.ts";
import { AGENT_TASK_NS, agentTaskVarsFromJson, collectAgentTaskEnvelope } from "../../app/repoEnvelope.ts";

const REBASE_JOB_TYPE = "senior:rebase";

type Vars = Record<string, unknown>;
type PrHead = Awaited<ReturnType<typeof fetchPrHead>>;

export interface RebaseFailureDeps {
  fetchHead: (repo: string, prNumber: number) => Promise<PrHead>;
  fetchBaseSha: (repo: string, baseRef: string) => Promise<string | null>;
  activation: (
    app: Parameters<AppJobHandler<Vars>>[1],
    pik: string,
  ) => Promise<{ activated: boolean | null; activatedAt: string | null }>;
  lastWorker: (app: Parameters<AppJobHandler<Vars>>[1], pik: string) => Promise<string | undefined>;
  now: () => number;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

/** Does the instance carry a repository envelope? Read through the canonical collector so the
 * whole-object, JSON-string and dotted-key representations are all recognised. */
export function hasRepoEnvelope(vars: Vars): boolean {
  const env = collectAgentTaskEnvelope(vars);
  const repo = env.repository;
  return repo !== null && typeof repo === "object";
}

/** The question for a rebase budget that ran out before a new attempt: there is no fresh failure to
 * classify, and the previous attempt's outcome (possibly a success) is not evidence of one. */
export function budgetExhaustedQuestion(prKey: string, rebaseRound: number | null, rebaseMax: number | null): string {
  const used = rebaseRound === null || rebaseMax === null ? "" : ` (${rebaseRound} of ${rebaseMax} used)`;
  return `Rebase budget exhausted: ${prKey} needs another rebase onto its base, but its automatic rebase attempts are used up${used}, so no new attempt was made. Bring the branch up to date with its base (or reply with resolution instructions for the rebase agent), then reply to retry.`;
}

/** Publish a rebuilt envelope under BOTH representations the harness reads. The harness deep-merges
 * dotted `io.nanobpm.agentTask.*` keys OVER the whole object, so a stale dotted key (an old clone
 * timeout, repository URL, …) would override the rebuilt value: re-publish every rebuilt leaf as a
 * dotted key, and blank any existing dotted key the rebuild no longer sets. */
export function republishEnvelope(current: Record<string, unknown>, rebuilt: Record<string, unknown>): Record<string, unknown> {
  const whole = rebuilt[AGENT_TASK_NS];
  if (whole === undefined) return rebuilt;
  const out = agentTaskVarsFromJson(JSON.stringify(whole));
  if (Object.keys(out).length === 0) return rebuilt;
  for (const key of Object.keys(current)) {
    if (key.startsWith(`${AGENT_TASK_NS}.`) && !(key in out)) out[key] = "";
  }
  return out;
}

/** Issue #899: a replay that followed a dead-end-base retarget escalates with the dead-end context, so
 * the operator sees WHY the loop rebased and what manual recovery it needs. */
export function withDeadEndContext(v: Vars, question: string): string {
  const oldBase = str(v.deadEndBase);
  if (oldBase === null) return question;
  return (
    `Dead-end base: this PR's base '${oldBase}' had already merged, so the merge loop retargeted it to the default branch ` +
    `and tried to replay only its own commits onto the default branch, but that replay failed. ` +
    `Replay the commits by hand from refs fetched from the BASE repository (never origin, which is the contributor's fork in a fork PR): ` +
    `git remote add nano-base https://github.com/<repo>.git; git fetch nano-base <default>; ` +
    `git rebase --onto refs/remotes/nano-base/<default> <fork point from '${oldBase}'> — then reply to retry.\n\n${question}`
  );
}

/** Issue #899: the budget-exhausted edge (no new attempt ran) for a PR mid dead-end recovery. The
 * operator still needs the old-base recovery context, but must not be told a replay ran and failed. */
export function deadEndNoAttemptQuestion(v: Vars, question: string | null): string | null {
  const oldBase = str(v.deadEndBase);
  if (oldBase === null) return question;
  const head =
    `Dead-end base: this PR's base '${oldBase}' had already merged, so the merge loop retargeted it to the default branch ` +
    `and needs to replay only its own commits onto the default branch, but its automatic rebase budget is used up, so no new replay ran. ` +
    `Replay the commits by hand from refs fetched from the BASE repository (never origin, which is the contributor's fork in a fork PR): ` +
    `git remote add nano-base https://github.com/<repo>.git; git fetch nano-base <default>; ` +
    `git rebase --onto refs/remotes/nano-base/<default> <fork point from '${oldBase}'> — then reply to retry.`;
  return question === null ? head : `${head}\n\n${question}`;
}

export function makeHandler(deps: RebaseFailureDeps): AppJobHandler<Vars> {
  return async (job, app) => {
    const v: Vars = job.variables;
    const pik = job.processInstanceKey != null ? String(job.processInstanceKey) : "";
    const prKey = str(v.prKey) ?? "";
    const repo = str(v.repo) ?? "";
    const prNumber = typeof v.prNumber === "number" ? v.prNumber : Number(v.prNumber);
    const slaElapsed = v.agentSlaJobType === REBASE_JOB_TYPE;
    const status = slaElapsed ? null : str(v.rebaseLastStatus);
    const summary = slaElapsed ? null : str(v.rebaseLastSummary);
    const question = slaElapsed ? null : str(v.rebaseLastQuestion);
    const pushStderr = slaElapsed ? null : str(v.rebaseLastPushStderr);
    // Only a just-finished attempt (agent verdict or SLA) is a failure to classify. Reaching here on the
    // budget-exhausted edge means no new attempt ran: the last attempt's fields are stale (it may even
    // have succeeded before the base moved again), so report the exhausted budget instead.
    const attempted = slaElapsed || v.rebaseOutcome === "escalate-attempt" || v.rebaseOutcome === "escalate-conflict";
    if (!attempted) {
      const round = typeof v.rebaseRound === "number" ? v.rebaseRound : null;
      const max = typeof v.rebaseMax === "number" ? v.rebaseMax : null;
      return {
        rebaseFailureAction: "escalate",
        rebaseFailureCategory: null,
        rebaseFailureQuestion: deadEndNoAttemptQuestion(v, round === 0 ? null : budgetExhaustedQuestion(prKey, round, max)),
        agentSlaJobType: null,
      };
    }

    let head: PrHead = null;
    try {
      head = await deps.fetchHead(repo, prNumber);
    } catch (err) {
      // Best-effort: an unreadable head is reported as unknown in the question rather than failing the
      // classification (the escalation still reaches the operator).
      console.warn(`[rebase-failure] ${prKey} head fetch: ${describeGithubFailure(classifyGithubError(err))}`);
    }
    const baseRef = head?.baseRef ?? null;
    let baseSha: string | null = null;
    if (baseRef) {
      try {
        baseSha = await deps.fetchBaseSha(repo, baseRef);
      } catch (err) {
        console.warn(`[rebase-failure] ${prKey} base fetch: ${describeGithubFailure(classifyGithubError(err))}`);
      }
    }
    const act = await deps.activation(app, pik);
    const hasEnvelope = hasRepoEnvelope(v);
    const category = classifyRebaseFailure({ status, summary, question, pushStderr, slaElapsed, activated: act.activated, hasEnvelope });
    const paths = conflictPathsOf(summary, question);

    // Rebuild the repository settings only where it is safe: the head branch resolves and the PR is not
    // a fork the loop can't push to. Otherwise the escalation names the recovery.
    let rebuilt: Record<string, unknown> = {};
    let rebuildRefusal: string | null = null;
    if (category === "missing-workspace" && head?.headRef) {
      try {
        rebuilt = republishEnvelope(v, mergeAgentEnvelopeVars(repo, prNumber, head));
      } catch (err) {
        if (!(err instanceof ForkUnservableError)) throw err;
        rebuilt = {};
        rebuildRefusal = err.message;
      }
    }
    const rebaseRound = typeof v.rebaseRound === "number" ? v.rebaseRound : null;
    const rebaseMax = typeof v.rebaseMax === "number" ? v.rebaseMax : null;
    const key = rebaseFailureKey({
      prKey,
      headSha: head?.headSha ?? null,
      baseSha,
      category,
      paths,
      // Whether the envelope was present is NOT evidence: rebuilding it must not reset the
      // count, or a rebuilt-but-still-failing workspace would be rebuilt forever.
      evidence: [status ?? "", summary ?? "", question ?? "", pushStderr ?? "", slaElapsed ? "sla" : ""].join("\n"),
    });
    const decision = decideRebaseFailure({
      key,
      category,
      previous: parseLedger(v.rebaseFailureLedger),
      canRebuildEnvelope: Object.keys(rebuilt).length > 0,
      // A retry re-enters SP_rebase directly (not via gw-rebase), so the round budget is enforced here.
      budgetLeft: rebaseRound === null || rebaseMax === null ? true : rebaseRound < rebaseMax,
    });
    const ledger = JSON.stringify(decision.ledger);
    if (decision.action === "retry") {
      return {
        rebaseFailureAction: "retry",
        rebaseFailureCategory: category,
        rebaseFailureLedger: ledger,
        rebaseFailureQuestion: null,
        // The retry re-enters the rebase directly: clear the SLA marker so the next outcome is read fresh.
        agentSlaJobType: null,
        ...(decision.rebuildEnvelope ? rebuilt : {}),
      };
    }
    // A never-activated attempt has no worker of its own: the ledger's last worker belongs to an earlier attempt.
    const neverActivated = act.activated === false;
    const worker = neverActivated ? null : ((await deps.lastWorker(app, pik)) ?? null);
    const durationSeconds = !neverActivated && act.activatedAt !== null ? Math.max(0, Math.round((deps.now() - Date.parse(act.activatedAt)) / 1000)) : null;
    return {
      rebaseFailureAction: "escalate",
      rebaseFailureCategory: category,
      rebaseFailureLedger: ledger,
      // Clear the SLA marker so the escalation sink keeps this classified question instead of
      // replacing it with its generic SLA one.
      agentSlaJobType: null,
      rebaseFailureQuestion: withDeadEndContext(v, rebaseFailureQuestion({
        prKey,
        category,
        decision,
        headSha: head?.headSha ?? null,
        baseRef,
        baseSha,
        paths,
        status,
        summary,
        question,
        rebuild:
          rebuildRefusal !== null
            ? { performed: false, refusal: rebuildRefusal }
            : decision.ledger.rebuiltEnvelope
              ? { performed: true }
              : null,
        slaElapsed,
        activated: act.activated,
        worker,
        durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : null,
        conflictStrategy: str(v.conflictStrategy),
      })),
    };
  };
}

const token = () => process.env.GITHUB_TOKEN ?? "";

const handler = makeHandler({
  fetchHead: (repo, n) => fetchPrHead(repo, n, token(), { timeoutMs: 30_000 }),
  fetchBaseSha: (repo, ref) => fetchBranchHead(repo, ref, token()),
  activation: async (app, pik) => {
    if (pik === "") return { activated: null, activatedAt: null };
    const row = await getAgentJobActivation(app.data, pik, REBASE_JOB_TYPE);
    if (!row) return { activated: null, activatedAt: null };
    return { activated: row.activated_at !== null, activatedAt: row.activated_at };
  },
  lastWorker: (app, pik) => lastActivatedWorker(app.data, pik, [REBASE_JOB_TYPE]),
  now: () => Date.now(),
});
export default retryingGithubWorker(handler);
