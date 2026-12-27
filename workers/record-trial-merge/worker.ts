// pr.record-trial-merge — persist the D3 trial-merge gate result and shape the BPMN gateway vars.
// Only `suite-failed` escalates. `clean` and textual `merge-conflict` proceed; D2/D6 own textual
// conflict ordering, while D3 owns clean-merge/combined-suite-red semantic conflicts. A `suite-failed`
// whose baseline shows every failing check was already red on a head alone (`inherited`, no
// `regressed`) proceeds too: the owning head's convergence loop fixes it (issue #129). A red trial the
// agent diagnosed as mechanical sets `trialMergeAutoFix`, once per wave: the model runs the
// `integration-fix` process before it asks a human (issue #1998).
import type { AppJobHandler } from "@nanobpm/urban";
import { agentSlaEscalationQuestion } from "../../app/agentSlaEscalation.ts";
import { captureFrictionFromJob } from "../../app/friction.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import {
  recordTrialMergeAudit,
  type TrialMergeResult,
  trialInheritedOnly,
  trialMergeDecision,
  trialMergeTaskId,
} from "../../app/trialMerge.ts";
import { trialRemediation } from "../../app/trialRemediation.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

// Input typed off the model data envelope (`RecordTrialMergeIn` in plan-fanout.bpmn) — ADR 0040.
// The `waveOpenHeads[]` array field is a `nano:reference` to the `RecordTrialMergeHead` shape, and
// `conflicts[]` / `failing[]` are scalar `list="true"` extends, so all three resolve from the model
// with no hand-written interface.
type In = WorkerInputs["pr.record-trial-merge"];
interface Out extends Record<string, unknown> {
  trialMergeRed: boolean;
  trialMergeAutoFix: boolean;
  question?: string;
  task?: { id: string; title: string };
  summary?: string;
}

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
const waveNo = (v: unknown): number => {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) && n >= 0 ? n : 0;
};
const safeJson = (v: unknown): string => {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
};

/** True only when the agent itself reported `suite-failed`; a missing/invalid result that
 *  {@link parseResult} maps to `suite-failed` never earns the inherited-only exception. */
const explicitSuiteFailed = (v: unknown): boolean => typeof v === "string" && v.trim() === "suite-failed";

/** JSON-encode a list, cut at an item boundary so the result fits `max` chars, naming how many
 *  items were left out instead of truncating mid-item. */
const cappedList = (items: unknown[], max: number): string => {
  const kept: unknown[] = [];
  for (const item of items) {
    const omitted = items.length - kept.length - 1;
    const next = safeJson([...kept, item]);
    const note = omitted > 0 ? ` (+${omitted} more)` : "";
    if (next.length + note.length > max && kept.length > 0) break;
    kept.push(item);
  }
  const left = items.length - kept.length;
  return `${safeJson(kept)}${left > 0 ? ` (+${left} more not shown)` : ""}`;
};

function parseResult(v: unknown): TrialMergeResult {
  const s = typeof v === "string" ? v.trim() : "";
  if (s === "clean" || s === "merge-conflict" || s === "suite-failed") return s;
  return "suite-failed";
}

const handler: AppJobHandler<In, Out> = async (job, app) => {
  // Issue #1101: capture the preceding agent's self-reported `friction` result notes (idempotent, best-effort).
  await captureFrictionFromJob(app.data, job);
  const planKey = job.variables.planKey;
  const wave = waveNo(job.variables.trialMergeWave ?? job.variables.currentWave);
  const result = parseResult(job.variables.result);
  // Agent-task SLA path (issue #879): the interrupting SLA timer boundary routed here with
  // `agentSlaJobType` set, so there is no agent result — build the accurate never-started-vs-hung
  // summary (named job type + wait duration) from the durable activation ledger instead of the old
  // blanket "hung or looping" wording. On every other caller (a real agent result, the plan-fanout D3
  // gate) `agentSlaJobType` is unset and the summary is derived from the agent's own `summary`/result.
  const slaJobType = str(job.variables.agentSlaJobType);
  const slaSummary = slaJobType
    ? await agentSlaEscalationQuestion(app.data, {
        processInstanceKey: job.processInstanceKey != null ? String(job.processInstanceKey) : "",
        jobType: slaJobType,
        sla: str(job.variables.agentSlaTimeout) ?? "PT2H",
        recovery: "Acknowledge to record the timeout, then decide whether to rerun the trial merge.",
      })
    : undefined;
  const summary = slaSummary ?? str(job.variables.summary) ??
    (result === "suite-failed" ? "Trial merge suite failed or returned no machine-readable result" : result);
  // Only an explicit, non-SLA `suite-failed` result may carry a baseline; a malformed result or a
  // timeout keeps escalating whatever stale or partial baseline fields are in scope.
  const baseline = !slaJobType && explicitSuiteFailed(job.variables.result)
    ? { failing: job.variables.failing, regressed: job.variables.regressed, inherited: job.variables.inherited, inheritedHeads: job.variables.inheritedHeads }
    : null;
  const inheritedOnly = trialInheritedOnly(result, baseline);
  const trialMergeRed = trialMergeDecision(result, baseline) === "escalate";
  const attemptedWave = job.variables.trialFixWave ?? null;
  const fix = trialMergeRed && baseline
    ? trialRemediation({
        remediation: job.variables.remediation,
        target: job.variables.remediationTarget,
        heads: job.variables.waveOpenHeads ?? [],
        repo: job.variables.repo,
        baseBranch: job.variables.baseBranch,
        wave,
        attemptedWave,
      })
    : null;
  const priorFix = attemptedWave === wave ? str(job.variables.trialFixSummary) : undefined;
  const legacyJobKey = Reflect.get(job, "key");
  const jobKey = job.jobKey ?? (legacyJobKey == null ? null : String(legacyJobKey));

  // Name the regressions first: they are what the human decides on. Inherited failures are context.
  // Built BEFORE the audit so the operator-facing summary the Tasks inbox reads carries them.
  let auditSummary = summary;
  let question: string | undefined;
  if (trialMergeRed) {
    const failingAll: unknown[] = Array.isArray(job.variables.failing) ? job.variables.failing : [];
    const regressedIn: unknown[] = Array.isArray(job.variables.regressed) ? job.variables.regressed : [];
    const inheritedIn: unknown[] = Array.isArray(job.variables.inherited) ? job.variables.inherited : [];
    const regressed = regressedIn.length > 0 ? regressedIn : failingAll;
    const key = (c: unknown): string => typeof c === "string" ? c : safeJson(c);
    const classified = new Set([...regressed, ...inheritedIn].map(key));
    const unclassifiedList = failingAll.filter((c) => !classified.has(key(c)));
    const failing = regressed.length > 0 ? ` Failing: ${cappedList(regressed, 1000)}` : "";
    const unclassified = unclassifiedList.length > 0
      ? ` Unclassified (treat as regressions): ${cappedList(unclassifiedList, 1000)}`
      : "";
    const inherited = inheritedIn.length > 0
      ? ` Inherited (already red on a head alone; not an integration conflict): ${cappedList(inheritedIn.map((c: unknown, i: number) => ({ check: c, heads: Array.isArray(job.variables.inheritedHeads) ? job.variables.inheritedHeads[i] ?? null : null })), 500)}`
      : "";
    auditSummary = `${summary}${failing}${unclassified}${inherited}${priorFix ? `\n\n${priorFix}` : ""}`;
    question = `${auditSummary}\n\nD3 needs a human decision: either the PR heads merged cleanly and the combined suite failed, or the trial-merge agent did not return a valid machine-readable result. Decide the design/infrastructure fix, update the PR heads if needed, then answer to rerun the trial merge; answer exactly "proceed" only to override and continue without rerunning.`;
  }

  try {
    await recordTrialMergeAudit(app.data, {
      planKey,
      wave,
      result,
      heads: job.variables.waveOpenHeads,
      conflicts: job.variables.conflicts,
      failing: job.variables.failing,
      summary: auditSummary,
      jobKey,
      resolved: inheritedOnly,
    });
  } catch (err) {
    app.log.error(`record-trial-merge: audit persist failed for ${planKey} wave ${wave}`, { err: String(err) });
  }

  // Clear every per-attempt agent output (verdict, coverage and baseline) in process scope so a
  // later attempt that omits one never reuses this attempt's value and skips escalation.
  const reset = { result: null, failing: null, regressed: null, inherited: null, inheritedHeads: null, remediation: null, remediationTarget: null };
  if (!trialMergeRed) return { trialMergeRed, trialMergeAutoFix: false, summary, ...reset };
  return {
    trialMergeRed,
    trialMergeAutoFix: fix !== null,
    ...(fix
      ? { trialFixWave: wave, trialFixRepo: fix.repo, trialFixClass: fix.class, trialFixTarget: fix.target, trialFixFindings: auditSummary, trialFixSummary: null }
      : {}),
    summary,
    ...reset,
    task: { id: trialMergeTaskId(wave), title: `Trial merge gate for wave ${wave}` },
    question,
  };
};

export default retryingGithubWorker(handler);
export { parseResult };
