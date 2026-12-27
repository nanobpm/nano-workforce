// pr.record-pr-abandoned — persists a human's ABANDON of a PR convergence run whose repo-lock wait timed
// out (issue #1318). Sits on convergence-loop.bpmn's lock-drain abandon edge, after the lock is released
// and BEFORE the instance completes: otherwise the instance ends COMPLETED with its `pull_requests` row
// still live, and the run silently reads as in flight (or is folded to a success outcome), losing the
// operator's decision. Every write is fenced on the exact live incarnation (`pr_key` + `process_key`,
// non-terminal per the canonical PR_TERMINAL_STATUSES), so a reopened run or any terminal outcome is
// never clobbered and a retried job is idempotent. Order mirrors abandonClosedPr: linked plan tasks
// FIRST, the intentional release next, the PR row LAST (its `abandoned` status is the completion marker).
import type { AppJobHandler, DataLayer } from "@nanobpm/urban";
import { ABANDONED_STATUS } from "../../app/abandon.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { sqlPrReleaseStore } from "../../app/orphanPrSweep.ts";
import { PR_TERMINAL_STATUSES } from "../../app/pullRequestReadModel.ts";
import { serialTx } from "../../app/serialTx.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["pr.record-pr-abandoned"];

/** The `outcome` an abandoned-at-the-lock PR run carries. */
export const PR_LOCK_ABANDONED_OUTCOME = "repo lock never drained (abandoned)";
/** The `outcome` of a PR run cancelled at the PR-claim lock warning (issue #1667). */
export const PR_CLAIM_CANCELLED_OUTCOME = "PR claimed by another login (cancelled)";

/** Pure: the outcome for the edge that recorded the abandon (`abandonReason`, a literal ioMapping). */
export function abandonOutcome(reason: unknown): string {
  return reason === "claim" ? PR_CLAIM_CANCELLED_OUTCOME : PR_LOCK_ABANDONED_OUTCOME;
}

/** The SQL fence: this incarnation's row exists and is not terminal. Params: prKey, processKey. */
const TERMINALS_SQL = PR_TERMINAL_STATUSES.map((s) => `'${s}'`).join(", ");
export const LIVE_INCARNATION_SQL = `EXISTS (SELECT 1 FROM pull_requests WHERE pr_key = ? AND CAST(process_key AS TEXT) = ? AND status NOT IN (${TERMINALS_SQL}))`;

/** Record the abandon of `prKey`'s run `processKey`: linked tasks, the intentional release, then the PR row.
 *  Returns the PR rows changed (0: the run is no longer this PR's live incarnation). Also used by the
 *  catch-up after a restore, for an abandon the backup does not have (issue #2041). */
export async function recordPrAbandoned(data: DataLayer, input: { prKey: string; processKey: string; claim: boolean; at: string }): Promise<number> {
  const { prKey, processKey, claim, at } = input;
  const outcome = claim ? PR_CLAIM_CANCELLED_OUTCOME : PR_LOCK_ABANDONED_OUTCOME;
  // One serialTx: the guarded read and every write commit atomically, and never join (and get rolled
  // back with) another handler's suspended transaction on the shared connection (app/serialTx.ts).
  return await serialTx(data.open(), async (q) => {
  const live = await q.query(`SELECT 1 AS live WHERE ${LIVE_INCARNATION_SQL}`, [prKey, processKey]);
  if (live.length === 0) {
    return 0;
  }
  // Linked plan tasks: terminalize (the plan_wave_tasks view only derives a replacement for merged PRs).
  await q.exec(`UPDATE plan_tasks SET status = ?, updated_at = ? WHERE pr_key = ? AND ${LIVE_INCARNATION_SQL}`, [
    ABANDONED_STATUS,
    at,
    prKey,
    prKey,
    processKey,
  ]);
  // The PR stays OPEN on GitHub on purpose: record an intentional release so the orphan-PR sweep does
  // not re-escalate it. A later `nwf converge` clears it through clearPrRelease.
  await sqlPrReleaseStore(q).release(prKey, `${claim ? "claim-cancel" : "lock-abandon"}:${processKey}`, "operator", outcome, at);
  const res = await q.exec(
    `UPDATE pull_requests SET status = ?, outcome = ?, updated_at = ? WHERE pr_key = ? AND CAST(process_key AS TEXT) = ? AND status NOT IN (${TERMINALS_SQL})`,
    [ABANDONED_STATUS, outcome, at, prKey, processKey],
  );
  return res?.changed ?? 0;
  });
}

const handler: AppJobHandler<In> = async (job, app) => {
  const prKey = job.variables.prKey;
  if (!prKey) {
    throw new Error("record-pr-abandoned: prKey missing — the convergence-loop.bpmn abandon edge's dataEnvelope has regressed");
  }
  if (job.processInstanceKey == null) {
    throw new Error("record-pr-abandoned: job has no processInstanceKey — cannot guard the incarnation");
  }
  const processKey = String(job.processInstanceKey);
  const changed = await recordPrAbandoned(app.data, { prKey, processKey, claim: job.variables.abandonReason === "claim", at: new Date().toISOString() });
  app.log.info("record-pr-abandoned", { prKey, changed });
  return {};
};

export default retryingGithubWorker(handler);
