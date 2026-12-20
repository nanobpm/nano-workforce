// pr.deps-check — the merge loop's dependency pre-check (issue #1367). Runs on EVERY entry to the
// dependency wait. When no recorded dependency is pending, the loop skips `gw-deps-wait` and goes
// straight to `arm-merge`, so a PR with no dependencies never parks on a `deps-cleared` message only
// the poller can publish (a merge loop once sat ~13h at `wait-deps` on a green PR with none). When a
// dependency IS pending, `depsBlockedOn` names it on the instance, so the wait is visible.
//
// Fail closed: an absent row, a row owned by another run, a failed GitHub read (reported as pending by
// `firstPendingDependency`, or thrown), a row not yet in `waiting_deps` (finalize's handoff write), or a parked repo-lock hold that cannot be taken back all route to the
// wait, where the poller's canonical dependency pass (and its periodic engine-side reconcile) decide.
import type { AppJobHandler, DataLayer } from "@nanobpm/urban";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { firstPendingDependency, withDependencyLock } from "../../app/overlapOrdering.ts";
import { reacquireParkedPrRunLock } from "../../app/repoLockStore.ts";
import { requireVariables } from "../../app/requiredVariables.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["pr.deps-check"];

export interface DepsCheckResult {
  depsPending: boolean;
  depsBlockedOn: string | null;
}

export interface DepsCheckDeps {
  firstPending: (data: DataLayer, prKey: string, token: string) => Promise<string | null>;
  reacquire: (data: DataLayer, prKey: string, expect: { status: string; processKey: string | number | null | undefined }) => Promise<boolean>;
}

/** Decide whether the merge loop must wait for dependencies. */
export async function checkDependencies(
  data: DataLayer,
  prKey: string,
  owner: string,
  token: string,
  deps: DepsCheckDeps,
): Promise<DepsCheckResult> {
  return withDependencyLock(prKey, async () => {
    const row = (await data.table("pull_requests", "pr_key").find({ pr_key: prKey }))[0];
    if (!row) return { depsPending: true, depsBlockedOn: null };
    const rowOwner = row.process_key == null ? "" : String(row.process_key).trim();
    // Ownership fence (#1745 review): bypass only when the row names THIS run. A null/blank owner (or a
    // blank job key) is unproven ownership — arming the merge then leaves `waiting_merge` ownerless, which
    // the poller treats as a dead owner and hands back to convergence. Wait instead; the dependency
    // pass's reconcile repairs ownership.
    if (rowOwner === "" || owner === "" || rowOwner !== owner) return { depsPending: true, depsBlockedOn: null };
    // Handoff fence (#1745 review): finalize starts this loop and only THEN writes `waiting_deps`. If we
    // armed the merge before that write landed, finalize's unconditional write would overwrite the
    // advanced `waiting_merge` stage. Bypass only once the row is in the dependency stage; any other
    // status waits, where the poller's dependency pass releases it.
    if (String(row.status ?? "") !== "waiting_deps") return { depsPending: true, depsBlockedOn: null };
    let pending: string | null;
    try {
      pending = await deps.firstPending(data, prKey, token);
    } catch {
      // A failed GitHub read must not strand the job before the wait's subscription/timer exist.
      return { depsPending: true, depsBlockedOn: null };
    }
    if (pending !== null) return { depsPending: true, depsBlockedOn: pending };
    if (!(await deps.reacquire(data, prKey, { status: String(row.status ?? ""), processKey: row.process_key == null ? null : String(row.process_key) }))) {
      return { depsPending: true, depsBlockedOn: null };
    }
    return { depsPending: false, depsBlockedOn: null };
  });
}

export function makeHandler(deps: DepsCheckDeps): AppJobHandler<In> {
  return async (job, app) => {
    requireVariables("pr.deps-check", job.variables, ["prKey"]);
    const prKey = job.variables.prKey;
    const owner = String(job.processInstanceKey ?? "");
    const result = await checkDependencies(app.data, prKey, owner, process.env.GITHUB_TOKEN ?? "", deps);
    app.log("info", `deps-check: ${prKey} -> ${result.depsPending ? `wait${result.depsBlockedOn ? ` on ${result.depsBlockedOn}` : ""}` : "no dependency pending"}`, { prKey, ...result });
    return { ...result };
  };
}

export default retryingGithubWorker(
  makeHandler({
    firstPending: (data, prKey, token) => firstPendingDependency(data, prKey, token),
    reacquire: (data, prKey, expect) => reacquireParkedPrRunLock(data, null, prKey, undefined, expect),
  }),
);
