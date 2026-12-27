// pr.reconcile-implement — reconcile the implement-cell result from GitHub before escalating (issue #801).
//
// Runs on the shared `implement-cell`'s escalate arm (`ic_gw` "clean terminal?" → here), IMMEDIATELY
// before the human escalation, for EVERY caller that composes the cell: a standalone `feature` run and
// a plan-fanout wave slice. When the implement step returned no machine-readable `status` (a harness
// that opened a green PR but reported nothing — #796's implement-stage twin), it looks for an OPEN PR
// on the cell's deterministic `feat/<task.id>` branch and, when one exists, ADOPTS it — emitting
// `reconciled = true` (the `ic_reconcile_gw` gate routes straight to the cell's done end) plus
// `status = "opened"` and a `pr` key so the caller converges the adopted PR exactly as if the agent
// had reported it. Only when nothing is observable does it fall through (`reconciled = false`) to the
// human escalation as today.
//
// The decision + the injected GitHub read (`listPrsForHead`) live in the canonical, exhaustively
// tested `app/implementReconcile.ts` mirror — this handler is the thin engine seam. `taskId` is
// derived from the in-scope `task` process variable (`task.id`) — `implement-cell.bpmn` defines no
// `<zeebe:ioMapping>` input for this step; the engine populates `task` (and `subjectKey`, `status`,
// `pr`, `baseBranch`) from process scope. `pr` is passed through so the reconcile step's `pr` output
// never wipes a PR key the implement harness already set. `baseBranch` (the run's pinned base) is
// passed through so an open PR on the deterministic head branch is only adopted when it targets that
// base — never a stale/unrelated PR sharing the head branch but aimed at a different base.
// Issue #1138: when no PR exists but the slice branch was PUSHED ahead of base (an agent that crashed
// mid-implementation, or ended without a result), it opens a DRAFT PR from the branch and adopts it —
// never re-running the implementation (auto-retry) or escalating already-delivered work.
import type { AppJobHandler } from "@nanobpm/urban";
import { runAuthoredHead, supervisorPush } from "../../app/authFaultEscalation.ts";
import { captureFrictionFromJob } from "../../app/friction.ts";
import { compareCommits, createPullRequest, fetchBranchHead, listPrsForHead } from "../../app/github.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { type ReconcileImplementResult, reconcileImplement } from "../../app/implementReconcile.ts";
import { withAgentResult } from "../../app/supervisorPushBridge.ts";

interface In extends Record<string, unknown> {
  subjectKey?: unknown;
  task?: unknown;
  status?: unknown;
  pr?: unknown;
  baseBranch?: unknown;
  question?: unknown;
  summary?: unknown;
  implementRetried?: unknown;
  /** The branch the agent's result reported it pushed (issue #1011) — looked up before `feat/<task.id>`. */
  reportedBranch?: unknown;
  /** Recorded by `pr.slice-branch` at slice start (issue #1198): the slice branch was confirmed absent. */
  sliceBranchAbsentAtStart?: unknown;
}

/** The cell's deterministic branch is `feat/<task.id>`; `task` is the implement-cell's slice object.
 *  Read it defensively (the process variable is untyped at the engine seam). */
function taskId(task: unknown): unknown {
  if (task !== null && typeof task === "object" && "id" in task) return task.id;
  return undefined;
}

/** The harness reports the branch it pushed under the reserved `io.nanobpm.agentResult.branch`
 *  envelope (c8ctl default-branch output contract). Use it when the agent's own top-level `branch`
 *  is blank, so a pushed non-deterministic branch is still looked up before `feat/<task.id>`. */
export function resolveReportedBranch(vars: Record<string, unknown>): string | undefined {
  const top = vars.reportedBranch;
  if (typeof top === "string" && top.trim() !== "") return top.trim();
  const env = vars["io.nanobpm.agentResult"];
  if (env !== null && typeof env === "object" && "branch" in env) {
    const b = env.branch;
    if (typeof b === "string" && b.trim() !== "") return b.trim();
  }
  return undefined;
}

const handler: AppJobHandler<In, ReconcileImplementResult> = async (job, app) => {
  // Issue #1101: capture the preceding agent's self-reported `friction` result notes (idempotent, best-effort).
  await captureFrictionFromJob(app.data, job);
  const push = supervisorPush(job.variables);
  const res = await reconcileImplement(
    {
      status: job.variables.status,
      subjectKey: job.variables.subjectKey,
      taskId: taskId(job.variables.task),
      pr: job.variables.pr,
      baseBranch: job.variables.baseBranch,
      question: job.variables.question,
      summary: job.variables.summary,
      retried: job.variables.implementRetried,
      branch: resolveReportedBranch(job.variables),
      // Issue #1193: a false "restore GitHub auth" escalation (supervisor pushed) reconciles, not pages.
      supervisorPushed: push.pushed,
      // Issue #1198: the supervisor's pushed head proves per-run ownership of a plan-local slice branch.
      // Only a head THIS run authored counts — a re-push of an unchanged leftover head is not ownership.
      pushedHead: runAuthoredHead(job.variables),
      // ...and only when THIS run created the branch (confirmed absent at slice start) — fail closed.
      branchAbsentAtStart: job.variables.sliceBranchAbsentAtStart,
    },
    listPrsForHead,
    process.env.GITHUB_TOKEN ?? "",
    // Issue #1138: a pushed slice branch with no PR gets its (draft) PR opened and adopted.
    {
      branch: fetchBranchHead,
      compare: compareCommits,
      createPr: (repo, head, base, title, body, draft, token) => createPullRequest(repo, head, base, title, body, token, { draft }),
    },
  );
  app.log.info("reconcile-implement", {
    subjectKey: job.variables.subjectKey ?? null,
    reconciled: res.reconciled,
    retry: res.retry,
    pr: res.pr,
  });
  return res;
};

export default retryingGithubWorker(withAgentResult(handler));
