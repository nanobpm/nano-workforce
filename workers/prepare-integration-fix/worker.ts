// pr.prepare-integration-fix — resolve the branch an automatic trial-merge fix is pushed to (issue
// #1998): the owning PR's head, or the wave's epic base. It emits the agent's repository envelope and
// the branch head BEFORE the fix, which `pr.record-integration-fix` compares against. Anything it
// cannot resolve safely is a refusal with a reason, never a failed job: the human decision is next.
import type { AppJobHandler } from "@nanobpm/urban";
import { fetchBranchHead, fetchDefaultBranch, fetchPrHead, isEpicBranch } from "../../app/github.ts";
import { classifyGithubError, retryingGithubWorker } from "../../app/githubTransient.ts";
import { parsePr } from "../../app/prParse.ts";
import { repoEnvelopeVars } from "../../app/repoEnvelope.ts";
import { EPIC_BASE_TARGET } from "../../app/trialRemediation.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["pr.prepare-integration-fix"];

export interface PrepareDeps {
  readonly prHead: typeof fetchPrHead;
  readonly branchHead: typeof fetchBranchHead;
  readonly defaultBranch: typeof fetchDefaultBranch;
}

class Refusal extends Error {}

async function resolveBranch(vars: In, deps: PrepareDeps, token: string): Promise<{ branch: string; baseRef: string | null; sha: string }> {
  const repo = vars.trialFixRepo;
  let branch: string;
  let baseRef: string | null = null;
  if (vars.trialFixTarget === EPIC_BASE_TARGET) {
    if (!vars.baseBranch || !isEpicBranch(vars.baseBranch)) throw new Refusal("the wave's base is not an epic/* branch");
    // An epic branch may be the repo default (`confirmDefaultBase`): never repair the default branch.
    // The default is also the workspace's distinct upstream base, so the provisioner pushes the fix
    // to the epic branch itself instead of redirecting a create that names its own base.
    const def = await deps.defaultBranch(repo, token);
    if (!def) throw new Refusal(`the default branch of ${repo} could not be read`);
    if (def === vars.baseBranch) throw new Refusal(`the wave's base ${vars.baseBranch} is the default branch`);
    branch = vars.baseBranch;
    baseRef = def;
  } else {
    const pr = parsePr(vars.trialFixTarget);
    if (pr === null) throw new Refusal(`"${vars.trialFixTarget}" is not a pull request`);
    const head = await deps.prHead(repo, pr.number, token);
    if (!head?.headRef) throw new Refusal(`the head of ${pr.prKey} could not be read`);
    if (head.headRepo?.toLowerCase() !== repo.toLowerCase()) throw new Refusal(`${pr.prKey} comes from another repository`);
    if (!head.headDefaultBranch?.trim()) throw new Refusal(`the default branch of ${repo} could not be read`);
    if (head.headRef === head.headDefaultBranch) throw new Refusal(`${pr.prKey} is opened from the default branch`);
    branch = head.headRef;
    baseRef = head.baseRef;
  }
  const sha = await deps.branchHead(repo, branch, token);
  if (sha === null) throw new Refusal(`branch ${branch} could not be read`);
  return { branch, baseRef, sha };
}

export function makeHandler(deps: PrepareDeps): AppJobHandler<In, Record<string, unknown>> {
  return async (job, app) => {
    const vars = job.variables;
    try {
      const { branch, baseRef, sha } = await resolveBranch(vars, deps, process.env.GITHUB_TOKEN ?? "");
      const envelope = repoEnvelopeVars(vars.trialFixRepo, branch, baseRef, null, branch);
      if (Object.keys(envelope).length === 0) throw new Refusal(`no workspace can be provisioned for ${vars.trialFixRepo}`);
      return {
        ...envelope,
        trialFixReady: true,
        trialFixRefusal: null,
        trialFixBranch: branch,
        trialFixHeadBefore: sha,
        trialFixBrief: [
          "\n\n---\n\n## This fix",
          `- Class: \`${vars.trialFixClass}\``,
          `- Target: \`${vars.trialFixTarget}\` in \`${vars.trialFixRepo}\``,
          `- Branch to fix: \`${branch}\``,
          `- Wave base: \`${vars.baseBranch ?? baseRef ?? "the default branch"}\``,
          `\nTrial-merge findings:\n\n${vars.trialFixFindings ?? "(none reported)"}`,
        ].join("\n"),
      };
    } catch (err) {
      const reason = err instanceof Refusal ? err.message : `GitHub could not be read (${classifyGithubError(err).cause})`;
      app.log.warn("prepare-integration-fix: no automatic fix", { target: vars.trialFixTarget, err: String(err) });
      return { trialFixReady: false, trialFixRefusal: reason, trialFixBranch: null, trialFixHeadBefore: null };
    }
  };
}

export default retryingGithubWorker(makeHandler({ prHead: fetchPrHead, branchHead: fetchBranchHead, defaultBranch: fetchDefaultBranch }));
