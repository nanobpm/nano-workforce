// pr.record-integration-fix — decide whether an automatic trial-merge fix landed (issue #1998).
// `trialFixed` is true only when the agent reported `fixed` AND the branch head moved since
// `pr.prepare-integration-fix` read it, so an unpushed or imagined fix never reruns the trial.
// Otherwise the caller opens the human decision, whose question says what was tried.
import type { AppJobHandler } from "@nanobpm/urban";
import { agentSlaEscalationQuestion } from "../../app/agentSlaEscalation.ts";
import { captureFrictionFromJob } from "../../app/friction.ts";
import { fetchBranchHead } from "../../app/github.ts";
import { classifyGithubError, retryingGithubWorker } from "../../app/githubTransient.ts";
import { noteTrialFixOutcome } from "../../app/trialMerge.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["pr.record-integration-fix"];

interface Out extends Record<string, unknown> {
  trialFixed: boolean;
  trialFixSummary: string;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);

/** Why the attempt did not land, or `null` when the branch really gained the fix. */
async function failureOf(vars: In, branchHead: typeof fetchBranchHead): Promise<string | null> {
  if (vars.trialFixReady !== true) return `it was not started: ${str(vars.trialFixRefusal) ?? "the branch could not be resolved"}`;
  const said = [str(vars.trialFixAgentSummary), str(vars.trialFixQuestion)].filter(Boolean).join(" ");
  if (str(vars.trialFixStatus) !== "fixed") return `the agent could not fix it${said ? `: ${said}` : ""}`;
  const branch = str(vars.trialFixBranch);
  let head: string | null = null;
  let cause = "not-found";
  try {
    head = branch ? await branchHead(vars.trialFixRepo, branch, process.env.GITHUB_TOKEN ?? "") : null;
  } catch (err) {
    // Unreadable is not proof of a push: fall through to the human decision.
    cause = classifyGithubError(err).cause;
  }
  if (head === null) return `the agent reported a fix, but branch ${branch ?? "(unknown)"} could not be read (${cause})`;
  return head === vars.trialFixHeadBefore ? `the agent reported a fix, but branch ${branch} gained no commit` : null;
}

export function makeHandler(branchHead: typeof fetchBranchHead): AppJobHandler<In, Out> {
  return async (job, app) => {
    await captureFrictionFromJob(app.data, job);
    const vars = job.variables;
    const slaJobType = str(vars.agentSlaJobType);
    const failure = slaJobType
      ? await agentSlaEscalationQuestion(app.data, {
          processInstanceKey: String(job.processInstanceKey ?? ""),
          jobType: slaJobType,
          sla: str(vars.agentSlaTimeout) ?? "PT2H",
          recovery: "Decide the trial merge by hand.",
        })
      : await failureOf(vars, branchHead);
    const what = `Automatic fix (${vars.trialFixClass}, ${vars.trialFixTarget})`;
    if (failure === null) {
      return { trialFixed: true, trialFixSummary: `${what} was pushed: ${str(vars.trialFixAgentSummary) ?? "no summary"}` };
    }
    const trialFixSummary = `${what} did not land: ${failure}`;
    try {
      await noteTrialFixOutcome(app.data, vars.planKey, vars.trialFixWave, trialFixSummary);
    } catch (err) {
      app.log.error("record-integration-fix: audit note failed", { planKey: vars.planKey, err: String(err) });
    }
    return { trialFixed: false, trialFixSummary };
  };
}

export default retryingGithubWorker(makeHandler(fetchBranchHead));
