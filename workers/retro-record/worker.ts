// pr.retro-record — final step of the `retro` process. Persist the `senior:retro` agent's result
// into `plan_retros` (016_plan_retro.sql): the outcome status, the promotion PR it opened on the
// target repo (if any), the learning count it distilled, and its summary/report. Advisory only —
// this gates no control flow; it exists so the epic surface can show what the retro concluded.
//
// The agentTask runner hoists the agent's result-JSON keys (`status`, `pr`, `summary`) into
// top-level process variables (same as pr.record-plan-review reads `job.variables.approved`), and
// exposes the raw transcript under the `io.nanobpm.agentResult` envelope's `.output`.
import type { AppJobHandler } from "@nanobpm/urban";
import { captureFrictionFromJob } from "../../app/friction.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { recordRetro } from "../../app/retro.ts";
import { parseProcessObservations, recordRetroObservations } from "../../app/retroObservations.ts";
import { withAgentResult } from "../../app/supervisorPushBridge.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

const AGENT_RESULT_KEY = "io.nanobpm.agentResult";

// Input typed off the model data envelope (`RetroRecordIn` in retro.bpmn) — ADR 0040.
type In = WorkerInputs["pr.retro-record"];

function asStr(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

// Issue #1199: a `filed` result with no PR but a reported promotion branch is a PENDING-PR filed
// result (the supervisor pushes the branch after the round; `pr.retro-promote-pr` opens/adopts the PR,
// and may still find none yet). It stays `filed` — never downgraded to `skipped` — so the promotion
// stays visible for human review. A `filed` claim with neither a PR nor a branch is still `skipped`.
function asStatus(v: unknown, hasPr: boolean, hasBranch: boolean): "filed" | "skipped" | "blocked" {
  const s = asStr(v);
  if (s === "filed" || s === "skipped" || s === "blocked") {
    if (s === "filed" && !hasPr && !hasBranch) return "skipped";
    return s;
  }
  return hasPr ? "filed" : "skipped";
}

const handler: AppJobHandler<In> = async (job, app) => {
  // Issue #1101: capture the preceding agent's self-reported `friction` result notes (idempotent, best-effort).
  await captureFrictionFromJob(app.data, job);
  const planKey = job.variables.planKey;

  const rawPrKey = asStr(job.variables.pr);
  // Default to "filed" only when a PR is present; otherwise the agent decided not to file.
  const branch = asStr(job.variables.retroBranch);
  const status = asStatus(job.variables.status, rawPrKey !== null, branch !== null);
  const prKey = status === "filed" ? rawPrKey : null;
  const baseSummary = asStr(job.variables.summary);
  const summary = status === "filed" && !prKey && branch
    ? `${baseSummary ? `${baseSummary} ` : ""}(promotion PR pending on branch ${branch})`
    : baseSummary;

  // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
  const env = (job.variables as Record<string, unknown>)[AGENT_RESULT_KEY] as { output?: unknown } | undefined;
  const report = typeof env?.output === "string" ? env.output : null;

  await recordRetro(app.data, planKey, {
    status,
    prKey,
    learnings: typeof job.variables.retroLearnings === "number" ? job.variables.retroLearnings : 0,
    summary,
    report,
  });

  // Issue #85: the optional feed-forward of typed within-epic process hypotheses (absent-safe).
  // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
  const observations = parseProcessObservations((job.variables as Record<string, unknown>).processObservations);
  await recordRetroObservations(app.data, planKey, observations);

  app.log.info(`retro-record: ${planKey} — status=${status}${prKey ? ` pr=${prKey}` : branch && status === "filed" ? ` pr=pending(${branch})` : ""}${observations.length ? ` observations=${observations.length}` : ""}`);
  return {};
};

export default retryingGithubWorker(withAgentResult(handler));
