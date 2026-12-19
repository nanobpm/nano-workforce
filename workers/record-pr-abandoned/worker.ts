// pr.record-pr-abandoned — persists a human's ABANDON of a PR convergence run whose repo-lock wait timed
// out (issue #1318). Sits on convergence-loop.bpmn's lock-drain abandon edge, after the lock is released
// and BEFORE the instance completes: otherwise the instance ends COMPLETED with its `pull_requests` row
// still live, and the run silently reads as in flight (or is folded to a success outcome), losing the
// operator's decision. The write is a guarded CAS on the exact incarnation (`pr_key` + `process_key`)
// and never touches a terminal row, so a reopened run is never clobbered and a retried job is idempotent.
import type { AppJobHandler } from "@nanobpm/urban";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["pr.record-pr-abandoned"];

/** The `outcome` an abandoned-at-the-lock PR run carries. */
export const PR_LOCK_ABANDONED_OUTCOME = "repo lock never drained (abandoned)";

const handler: AppJobHandler<In> = async (job, app) => {
  const prKey = job.variables.prKey;
  if (!prKey) {
    throw new Error("record-pr-abandoned: prKey missing — the convergence-loop.bpmn abandon edge's dataEnvelope has regressed");
  }
  if (job.processInstanceKey == null) {
    throw new Error("record-pr-abandoned: job has no processInstanceKey — cannot guard the incarnation");
  }
  const processKey = String(job.processInstanceKey);
  const res = await app.data
    .open()
    .exec(
      `UPDATE pull_requests SET status = 'abandoned', outcome = ?, updated_at = ? WHERE pr_key = ? AND CAST(process_key AS TEXT) = ? AND status NOT IN ('merged', 'abandoned')`,
      [PR_LOCK_ABANDONED_OUTCOME, new Date().toISOString(), prKey, processKey],
    );
  app.log.info("record-pr-abandoned", { prKey, changed: res?.changed ?? 0 });
  return {};
};

export default handler;
