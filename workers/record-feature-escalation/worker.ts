// pr.record-feature-escalation — the shared `implement-cell`'s escalation recorder (ADR 0006 S4).
//
// The atomic `implement-cell` owns its `record-escalation` → `human-escalation` loop, so this one
// service task runs on the cell's `escalated` arm (`ic_gw` "clean terminal?" → `record-escalation`),
// immediately BEFORE the shared `human-escalation` cell parks on its user task, for EVERY caller that
// composes the cell: a standalone `feature` run (`subjectKey` = its `feature_key`) and a plan-fanout
// wave slice (`subjectKey` = the epic's `plan_key`, which has no standalone `feature_runs` row). It:
//
//   • synthesises an answerable `question` when the agent left none (a no-machine-readable result, or a
//     blank-question `escalated`) via the #360 no-result net, so the parked task is never a dead end,
//     and re-emits it as the `question` variable so the `feature-escalation` form (and the answer loop)
//     see it (mirrors record-trial-merge),
//   • appends that question to the append-only `feature_escalations` audit log keyed by `subjectKey` —
//     the canonical, poller-readable source `pollUserTasks` reads to enrich the parked task's question
//     on the Tasks inbox (issue #358), and
//   • flips the run to the non-terminal `escalated` status so status-based views/counts flag it — but
//     ONLY when a `feature_runs` row for `subjectKey` exists. A plan-embedded wave has NO such row (the
//     plan/epic IS the subject), so the flip is a guarded no-op there (it never fabricates a row).
//
// The completable `userTaskKey` is NOT recorded here — the task does not exist yet (it lives on the
// `human-escalation` grandchild instance the cell spawns next). Capturing the question HERE (not in the
// poller) is required because the WASM engine does not surface a user task's ioMapping-mapped local
// variables through the user-task query, so the process variable must be persisted while it is still in
// scope on this job.
import type { AppJobHandler } from "@nanobpm/urban";
import { agentSlaEscalationQuestion } from "../../app/agentSlaEscalation.ts";
import { classifyEscalation } from "../../app/escalationTaxonomy.ts";
import { featureRuns, recordFeatureEscalation } from "../../app/feature.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { implementEscalationQuestion, NO_RESULT_QUESTION } from "../../app/implementEscalationReason.ts";
import { getRunAgentSla } from "../../app/runAgentSla.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

// Input typed off the model data envelope (`RecordEscalationIn` in implement-cell.bpmn) — ADR 0040.
type In = WorkerInputs["pr.record-feature-escalation"];
interface Out extends Record<string, unknown> {
  question: string;
}

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;

const handler: AppJobHandler<In, Out> = async (job, app) => {
  const subjectKey = job.variables.subjectKey;
  // Fail fast rather than keying the `feature_escalations` audit log (and the guarded `feature_runs`
  // flip) with `undefined`. The cell's `escalated` arm always supplies `subjectKey` (the callActivity
  // input — a feature run's `feature_key` or a wave slice's `plan_key`), so a missing key can only mean
  // the `implement-cell` ioMapping/dataEnvelope regressed. Raising an incident surfaces that regression
  // with a clear trail instead of appending a corrupt `undefined`-keyed audit row and masking it —
  // symmetric with `record-feature-implementing`'s fail-fast guard (#642).
  if (!subjectKey) {
    throw new Error(
      "record-feature-escalation: subjectKey absent — the implement-cell's escalation-arm ioMapping/dataEnvelope has regressed (would key feature_escalations/feature_runs with undefined)",
    );
  }
  const rawQuestion = str(job.variables.question);
  // The agent's own question is authoritative when it declared a real escalation with one; otherwise
  // (a no-machine-readable result, or an escalation with a blank question) synthesise an answerable one
  // so the parked task is never a dead end. Route through the single canonical taxonomy so this net can
  // never drift from the tier logic every other raise site uses. A "task"-kind escalation is
  // `decision-required` only when the agent left an answerable question, so this already covers the
  // blank-question case.
  const agentEscalated = classifyEscalation({ kind: "task", status: job.variables.status, question: rawQuestion }) ===
    "decision-required";
  // Agent-task SLA path (issue #879): the interrupting SLA timer boundary (not the agent) routed here,
  // so there is NO agent result to classify — the job either never started (queue starvation) or ran but
  // overran its budget. `agentSlaJobType` is set ONLY on the SLA-boundary arm (`record-escalation-sla`),
  // so its presence authoritatively selects the SLA builder, which reads the durable activation ledger
  // to distinguish never-started from started-but-hung and names the job type + how long it waited —
  // never the old blanket "hung or looping" misdiagnosis of a queue-starved job.
  const slaJobType = str(job.variables.agentSlaJobType);
  // Build the escalation question through the single canonical builder (issue #865), ALWAYS — including
  // when the agent raised its own answerable question. Passing the agent's `question` lets the builder
  // lead with it AND fold in the agent's `summary` + transcript as supporting context (#865 review —
  // otherwise an `escalated` result's summary/transcript were dropped and only the bare question
  // survived). With no answerable question it synthesises an accurate reason — distinguishing a true
  // no-result (blank status) from a claimed-completion-without-delivery (an affirmative-completion alias
  // such as `completed`) and from a reported non-completion status — never the false "no status was
  // reported" diagnosis for a reported `escalated`/`failed` (#865 review). The reason can never drift
  // from the reconcile step because both read the same canonical builder.
  const question = slaJobType
    ? await agentSlaEscalationQuestion(app.data, {
        processInstanceKey: job.processInstanceKey != null ? String(job.processInstanceKey) : "",
        jobType: slaJobType,
        sla: str(job.variables.agentSlaTimeout) ?? "PT2H",
        // Issue #1160: name where this run's SLA came from (explicit / size label / default).
        // Issue #1336: the implement-cell's own per-type source (`type:senior:feature`) wins when mapped.
        source: str(job.variables.agentSlaSource) ?? (await getRunAgentSla(app.data, str(job.variables.subjectKey)))?.source ?? null,
        recovery:
          "Answer to resume (the run continues on its deterministic feat/<task.id> branch), or abandon it.",
      })
    : implementEscalationQuestion({
        status: job.variables.status,
        question: rawQuestion,
        summary: job.variables.summary,
        transcriptUrl: job.variables.transcriptUrl,
        // Delivery EVIDENCE (#865 review): the preserved PR (an `escalated`/`failed` with a blank
        // question retains it — never claim "opened no pull request") and whether the reconcile step's
        // GitHub lookup actually CONFIRMED the delivery state (only then may the reason say "none was
        // found"). Both are process variables the upstream `reconcile-implement` step emits into scope.
        pr: job.variables.pr,
        deliveryVerified: job.variables.deliveryVerified,
        // Issue #1011: the keyless-`opened` lookup evidence (which branch/base was searched).
        evidence: job.variables.reconcileEvidence,
      });

  // Append to the canonical `feature_escalations` audit log (the surviving table `pollUserTasks` reads),
  // keyed by `subjectKey` — the feature run's `feature_key`, or the epic's `plan_key` for a wave slice.
  await recordFeatureEscalation(app.data, { featureKey: subjectKey, question, jobKey: job.jobKey });

  // Guarded status flip: a standalone `feature` run has a `feature_runs` row to flip to the non-terminal
  // `escalated`; a plan-embedded wave (`subjectKey` = `plan_key`) has none, so the flip is a no-op there
  // rather than fabricating a bogus row (the plan/epic is the subject, tracked in `plans`).
  const runs = featureRuns(app.data);
  if (await runs.get(subjectKey)) {
    await runs.update(subjectKey, { status: "escalated", updated_at: new Date().toISOString() });
  }

  app.log.info("record-escalation", { subjectKey, synthesised: !(agentEscalated && rawQuestion) });

  // Re-emit the resolved question so the `feature-escalation` form (and the answer loop) see it.
  return { question };
};

export default retryingGithubWorker(handler);
export { NO_RESULT_QUESTION };
