// pr.record-results — the wave loop has finished; finalize the plan (issue #20).
//
// PR enrollment now happens per wave in `pr.record-wave` (so later waves can declare earlier
// waves' PRs as dependencies), leaving this worker as the terminal finalizer: it summarizes the
// plan from `plan_tasks`. It reads no `results` — every task's outcome was already recorded by
// `record-wave` (opened / blocked) or `select-wave` (skipped).
//
// Two terminal outcomes:
//   • at least one PR opened → mark the plan `done` (dispatched to convergence).
//   • zero PRs opened → record a `failed` outcome for observability, then throw the non-retryable
//     `NO_WORK_DISPATCHED` BpmnError so the engine parks the instance on an incident instead of
//     completing green (issue #86). The `failed` status is terminal, so `startPlan` can re-plan it.

import type { AppJobHandler } from "@nanobpm/urban";
import { BpmnError } from "@nanobpm/urban";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { plans, planTasks } from "../../app/plan.ts";
import { lockRunKeyOf, releaseRepoLock } from "../../app/repoLockStore.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

// Input typed off the model data envelope (`RecordResultsIn` in plan-fanout.bpmn) — ADR 0040.
type In = WorkerInputs["pr.record-results"];

const handler: AppJobHandler<In> = async (job, app) => {
  const { planKey } = job.variables;
  const ts = new Date().toISOString();

  const rows = await planTasks(app.data).find({ plan_key: planKey });
  // Only KEYED opened rows count as dispatched (issue #1011): a keyless `opened` row has no PR to
  // converge, so it must reach the no-work guard, not be reported as success.
  const hasKey = (k: unknown): boolean => typeof k === "string" && k.trim() !== "";
  const opened = rows.filter((r) => r.status === "opened" && hasKey(r.pr_key)).length;
  // The trial-merge Abandon arm (issue #1007 review, round 3) reaches this finalizer having
  // enrolled its opened slices converge-ONLY (the operator's explicit merge opt-out for the wave)
  // — record that terminal outcome honestly rather than a generic "dispatched to convergence"
  // success. `trialAction` is the trial-merge decision variable; it is absent on every other path.
  // Legacy fallback: plan-fanout instances started on the previous model still carry the decision
  // as `action` (their RecordResultsIn supplied `action`). Prefer `trialAction`; honour `action`
  // only when `trialAction` is absent, until those in-flight instances drain.
  const vars: Record<string, unknown> = job.variables;
  const decision = vars.trialAction ?? vars.action;
  const abandoned = decision === "abandon";

  // Categorical no-work guard (issue #86): the epic reached its finalizer having opened ZERO PRs —
  // an empty plan (e.g. the planner agent could not persist its result), or every task
  // blocked/skipped. It accomplished nothing, so it must NOT complete green and masquerade as
  // success. Record a `failed` terminal outcome for observability (so the DB state matches the
  // parked incident and `startPlan` can re-plan it — `dispatched`/`done` would otherwise block a
  // restart), then raise a non-retryable BpmnError so the engine parks the instance on an incident
  // (no boundary catches `NO_WORK_DISPATCHED`) instead of completing the process. This backstops
  // any zero-work path regardless of the review outcome.
  if (opened === 0) {
    const outcome = rows.length === 0
      ? "no work dispatched — the planner produced no tasks"
      : "no work dispatched — every task was blocked or skipped";
    await plans(app.data).update(planKey, {
      status: "failed",
      outcome,
      updated_at: ts,
    });
    app.log.error(`record-results: ${planKey} finalized with 0 opened PRs`, {
      taskCount: rows.length,
    });
    // The incident parks the token BEFORE plan-fanout's `lock-release`, so free the plan's repo lock
    // here (process-bound, idempotent) — a failed plan with no work left must never keep blocking the
    // repo's queued waiters. The incident itself is preserved by the throw below.
    const repo = typeof job.variables.repo === "string" ? job.variables.repo.trim() : "";
    const runKey = lockRunKeyOf({ planKey });
    if (repo && runKey) {
      const processKey = job.processInstanceKey == null ? null : String(job.processInstanceKey);
      await releaseRepoLock(app.data, app.engine ?? null, { repo, runKey, processKey });
    }
    throw new BpmnError("NO_WORK_DISPATCHED", `${planKey}: ${outcome}`);
  }

  // The epic's terminal "Fleet dispatched" phase is no longer stamped here (S8, #542). While this
  // finalizer's token is ACTIVE the epic reads `Finalizing` from the live element-instance model
  // (`pollEpicPhase` → `deriveEpicPhaseLive`); the terminal `Dispatched` is then derived from this
  // `done` status by `pollEpicPhase` (`deriveTerminalEpicPhase`) — a completion marker with no live
  // token to read, so it is taken from the durable terminal status, not a fleeting ACTIVE token. The
  // failed/no-work path above likewise stamps no phase — its terminal signal is status + outcome, and
  // a `failed` epic is deliberately never labelled Dispatched.
  await plans(app.data).update(planKey, {
    status: "done",
    // An abandoned non-final wave reaches here with `gate_wave` still armed by record-wave
    // (hasMoreWaves) — clear the barrier marker so no poller pass publishes into a finished plan.
    gate_wave: null,
    outcome: abandoned
      ? `${opened} PR(s) enrolled converge-only — wave abandoned at the trial-merge gate (operator merge opt-out)`
      : `${opened} PR(s) dispatched to convergence`,
    updated_at: ts,
  });

  return {};
};

export default retryingGithubWorker(handler);
