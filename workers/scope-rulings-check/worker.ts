// pr.scope-rulings-check — re-check the live scope-ruling set at the convergence commit (issue #1821).
// The classifier decided against the view `pr.scope-rulings` rebuilt before it ran; an operator may
// correct or revoke a ruling (or an advisory may be revoked) while the loop waits for merge approval or
// between classification and the commit. This task re-derives the view through the SAME canonical loader
// and reports `scopeRulingsChanged` when the operator rulings or advisories differ from the ones the
// classifier saw, so the loop re-runs the rebuild + classification instead of committing convergence
// (and handing off to merge) on a stale ruling set.
import type { AppJobHandler } from "@nanobpm/urban";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";
import { loadLiveScopeRulings } from "../scope-rulings/worker.ts";

type In = WorkerInputs["pr.scope-rulings-check"];

interface Out extends Record<string, unknown> {
  scopeRulingsChanged: boolean;
}

function norm(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

/** Pure: whether the live view differs from the ruling set the classifier saw. */
export function scopeRulingsChanged(seen: { scopeRulings?: string | null; scopeAdvisories?: string | null }, live: { scopeRulings: string | null; scopeAdvisories: string | null }): boolean {
  return norm(seen.scopeRulings) !== norm(live.scopeRulings) || norm(seen.scopeAdvisories) !== norm(live.scopeAdvisories);
}

const handler: AppJobHandler<In, Out> = async (job, app) => {
  const { prKey, scopeRulings, scopeAdvisories } = job.variables;
  const live = await loadLiveScopeRulings(app.data, { prKey, scopeRulings });
  return { scopeRulingsChanged: scopeRulingsChanged({ scopeRulings, scopeAdvisories }, live) };
};

export default retryingGithubWorker(handler);
