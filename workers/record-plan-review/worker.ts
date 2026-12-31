// pr.record-plan-review — record one adversarial plan-review round and decide whether the
// fan-out proceeds or the planner revises (issue: gate the plan before dispatch).
//
// The `senior:plan-review` agent critiqued the levelized plan and emitted `{ approved, findings }`.
// This worker:
//   • reads the current epoch from the durable `planReviewEpoch` process variable (bumped by the
//     `plan-review-decision` user task each time a human answers a plan-review escalation) and
//     derives the current round from the append-only `plan_reviews` log for that epoch (no counter
//     variable), using the engine jobKey as an idempotency guard so a retried job reuses its row,
//   • records this round's verdict + findings,
//   • decides the loop: emits `planApproved` (reviewer said yes → the BPMN gateway proceeds to
//     `select-wave`) or, when unapproved, re-emits the findings as `planFindings` so a revise
//     round feeds the planner and loops back to `plan`.
//
// When the review-round cap is reached WITHOUT approval, this worker emits `planEscalated` so the
// BPMN parks on a human plan-review escalation rather than proceeding regardless or raising an
// unhandled incident. Proceeding used to dispatch an un-vetted plan and — when the plan was empty —
// let the whole epic complete GREEN having done nothing. A missing/ambiguous `approved` is treated
// as NOT approved (revise until the cap, then escalate).
//
// A disapproval with EMPTY findings is malformed (issue #623): plan-review.md REQUIRES findings when
// `approved` is false. Re-planning against a contentless disapproval gives the planner nothing to
// act on, so it re-emits the same plan and the loop spins (the plan↔plan-review livelock). This
// worker escalates such a verdict to a human immediately instead of burning re-plan rounds.

import type { AppJobHandler } from "@nanobpm/urban";
import { captureFrictionFromJob } from "../../app/friction.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import {
  MAX_PLAN_REVIEW_ROUNDS,
  planRoundsExhausted,
  recordPlanRound,
} from "../../app/plan.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

// Input typed off the model data envelope (`RecordPlanReviewIn` in plan-fanout.bpmn) — ADR 0040.
type In = WorkerInputs["pr.record-plan-review"];
interface Out extends Record<string, unknown> {
  planApproved: boolean;
  planEscalated: boolean;
  planFindings: string;
  planReviewEpoch: number;
  planReviewRound: number;
}

// Only an explicit boolean-true (or the string "true") approves; anything else — including a
// missing verdict — means revise. Bounded by the round cap, so this can't loop forever.
const isApproved = (v: unknown): boolean =>
  v === true || (typeof v === "string" && v.trim().toLowerCase() === "true");

export const str = (v: unknown): string => {
  if (typeof v === "string") return v;
  if (v == null) return "";
  // JSON.stringify can throw (BigInt, circular refs) or return undefined (functions/symbols).
  // Never let a bad variable fail the whole job — fall back to String(v).
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
};

const handler: AppJobHandler<In, Out> = async (job, app) => {
  // Issue #1101: capture the preceding agent's self-reported `friction` result notes (idempotent, best-effort).
  await captureFrictionFromJob(app.data, job);
  const planKey = job.variables.planKey;
  const approved = isApproved(job.variables.approved);
  const findings = str(job.variables.findings).trim();

  const recorded = await recordPlanRound(app.data, {
    planKey,
    epoch: job.variables.planReviewEpoch,
    approved,
    findings,
    jobKey: job.jobKey,
  });

  const round = recorded.round;
  const recordedEpoch = recorded.epoch;
  const roundApproved = recorded.approved === 1;
  const roundFindings = recorded.findings ?? "";

  if (roundApproved) {
    return {
      planApproved: true,
      planEscalated: false,
      planFindings: roundFindings,
      planReviewEpoch: recordedEpoch,
      planReviewRound: round,
    };
  }

  // Not approved this round. A disapproval with EMPTY findings is malformed (issue #623): per
  // resources/prompts/plan-review.md, findings are REQUIRED when `approved` is false. Re-planning
  // against a contentless disapproval gives the planner nothing to act on, so it re-emits the same
  // plan and the loop spins (plan↔plan-review livelock, esp. for an empty plan). Escalate to a human
  // immediately rather than burning re-plan rounds on a malformed verdict.
  if (roundFindings === "") {
    app.log.warn(`record-plan-review: ${planKey} not approved with EMPTY findings — malformed, escalating`, {
      epoch: recordedEpoch,
      round,
    });
    return {
      planApproved: false,
      planEscalated: true,
      planFindings: roundFindings,
      planReviewEpoch: recordedEpoch,
      planReviewRound: round,
    };
  }

  // Escalate once the per-epoch round cap is reached (issue #86): previously the fan-out PROCEEDED
  // regardless, dispatching an un-vetted plan. The round is 0-based, so `round + 1 >= cap` is the
  // last permitted round.
  if (planRoundsExhausted(round)) {
    app.log.warn(`record-plan-review: ${planKey} not approved after ${MAX_PLAN_REVIEW_ROUNDS} round(s)`, {
      epoch: recordedEpoch,
      round,
    });
    return {
      planApproved: false,
      planEscalated: true,
      planFindings: roundFindings,
      planReviewEpoch: recordedEpoch,
      planReviewRound: round,
    };
  }

  // Otherwise loop: the planner revises against this round's findings.
  app.log.info(`record-plan-review: ${planKey} epoch ${recordedEpoch} round ${round} — revise`, { approved: false });
  return {
    planApproved: false,
    planEscalated: false,
    planFindings: roundFindings,
    planReviewEpoch: recordedEpoch,
    planReviewRound: round,
  };
};

export default retryingGithubWorker(handler);
