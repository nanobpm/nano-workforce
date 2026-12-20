// pr.mark-merged — the PR has landed (directly or via the merge queue). Record the terminal
// `merged` state; the merge audit trail is written by pr.merge, so this only closes the row out.
//
// Verify-before-terminal (issue #1221): every path into this task (direct merge, `merge-landed`,
// the landed-probe) converges here, so this is the ONE gate that refuses to record `merged` for a
// PR GitHub still reports as not merged. A definite "not merged" read throws — an engine incident
// on the merge loop (retryable once the PR really lands) instead of a silently orphaned open PR.
// An UNREADABLE state (transport hiccup / no transport) ALSO refuses (issue #1222): `merged` is
// written only on explicit GitHub confirmation. The incident is retryable, so a blip only delays.
import type { AppJobHandler } from "@nanobpm/urban";
import { confirmMergedOnGitHub } from "../../app/github.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { recordMergeVerified } from "../../app/mergedTruth.ts";
import { parsePr } from "../../app/prParse.ts";
import { releasePrRunLock } from "../../app/repoLockStore.ts";
import { maybeStartRetro } from "../../app/retro.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

// Input typed off the model data envelope (`MarkMergedIn` in merge-loop.bpmn) — ADR 0040.
type In = WorkerInputs["pr.mark-merged"];

export type ConfirmMerged = (repo: string, number: number, token: string) => Promise<boolean | null>;

export function makeHandler(confirm: ConfirmMerged = confirmMergedOnGitHub): AppJobHandler<In> {
  return async (job, app) => {
    const prKey = job.variables.prKey;
    const pr = parsePr(prKey);
    if (pr !== null) {
      const confirmed = await confirm(pr.repo, pr.number, process.env.GITHUB_TOKEN ?? "");
      if (confirmed !== true) {
        throw new Error(
          `refusing to mark ${prKey} merged: GitHub does not confirm it MERGED with a mergedAt (read: ${String(confirmed)}; issues #1221/#1222). ` +
            "Retry this incident once the PR has actually landed.",
        );
      }
    }
    const now = new Date().toISOString();
    if (pr !== null) await recordMergeVerified(app.data, prKey, now);
    await app.data.table("pull_requests", "pr_key").update(prKey, {
      status: "merged",
      merged_at: now,
      updated_at: now,
    });

    // If this PR was the last of its epic to land, kick off the retrospective. Best-effort: a
    // failure here (or no epic) must never fail marking the PR merged — the retro is advisory.
    await maybeStartRetro(app.data, app.engine, prKey, app.log);

    // The PR run's terminal edge (issue #1316): free the repo lock it carried from the convergence
    // loop into the merge stage, and grant the next waiter. Idempotent (no row → no-op).
    await releasePrRunLock(app.data, app.engine, prKey);

    return {};
  };
}

const handler = makeHandler();
export default retryingGithubWorker(handler);
