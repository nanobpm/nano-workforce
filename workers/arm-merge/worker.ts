// pr.arm-merge — arm the merge poller: park the PR in `waiting_merge` so the next poll pass
// evaluates its mergeability and correlates `merge-ready`. Reached both on entry to the merge
// stage (after dependencies clear) and after a human answers a merge escalation (re-check).
import type { AppJobHandler } from "@nanobpm/urban";
import { captureFrictionFromJob } from "../../app/friction.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { requireVariables } from "../../app/requiredVariables.ts";
import { endOpenMergeAuditWait } from "../../app/reviewWaitAudit.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

// Input typed off the model data envelope (`MergeArmIn` in merge-loop.bpmn) — ADR 0040.
type In = WorkerInputs["pr.arm-merge"];

const handler: AppJobHandler<In> = async (job, app) => {
  // Issue #1369: the merge loop's waits correlate on `prKey`; a null one fails here, by name, before
  // the poller is armed for a PR nothing can correlate.
  requireVariables("pr.arm-merge", job.variables, ["prKey"]);
  // Issue #1101: capture the preceding agent's self-reported `friction` result notes (idempotent, best-effort).
  await captureFrictionFromJob(app.data, job);
  const now = new Date().toISOString();
  const prKey = job.variables.prKey;
  // Ownership (PR #1673 review): a job from a run superseded by a resubmission never re-stages the
  // replacement run's PR nor ends its review wait — checked BEFORE the audit write, and the status write
  // re-checks the owner in the SAME statement so a resubmission landing in between cannot be overwritten.
  const jobKey = job.processInstanceKey == null ? "" : String(job.processInstanceKey);
  const row = (await app.data.table("pull_requests", "pr_key").find({ pr_key: prKey }))[0];
  const ownerKey = row?.process_key == null ? "" : String(row.process_key).trim();
  if (ownerKey !== "" && jobKey !== "" && ownerKey !== jobKey) return {};
  // Issue #1034: re-arming ends any open review wait. Close it in the audit trail so /status stops
  // deriving `waiting_review(<sha7>)` when the next poll writes no merge row (e.g. CI still pending).
  await endOpenMergeAuditWait(app.data, prKey, "arm-merge", "merge poller re-armed; review wait ended", now);
  const ownerFence = jobKey === "" ? "" : ` AND (TRIM(COALESCE("process_key", '')) = '' OR TRIM("process_key") = ?)`;
  await app.data
    .open()
    .exec(`UPDATE "pull_requests" SET "status" = 'waiting_merge', "updated_at" = ? WHERE "pr_key" = ?${ownerFence}`, [now, prKey, ...(jobKey === "" ? [] : [jobKey])]);
  return {};
};

export default retryingGithubWorker(handler);
