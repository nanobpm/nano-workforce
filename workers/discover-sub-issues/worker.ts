// pr.discover-sub-issues — deterministic pre-plan sub-issue discovery (issue #1954).
//
// Collects the epic's open sub-issues (native GitHub `sub_issues` unioned with same-repo task-list
// `- [ ] #N` items) and their `Depends-on: #M` edges, and hands them to `senior:plan` as the modelled
// `adoptedTasks` variable plus a `subIssueBrief` appended to its prompt (app/subIssueDiscovery.ts).
import type { AppJobHandler } from "@nanobpm/urban";
import { githubRest } from "../../app/github.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { type AdoptedTask, discoverSubIssues } from "../../app/subIssueDiscovery.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

// Input typed off the model data envelope (`DiscoverSubIssuesIn` in plan-fanout.bpmn) — ADR 0040.
type In = WorkerInputs["pr.discover-sub-issues"];
interface Out extends Record<string, unknown> {
  adoptedTasks: AdoptedTask[];
  subIssueCount: number;
  subIssueBrief: string;
}

const handler: AppJobHandler<In, Out> = async (job, app) => {
  const { repo, issueNumber } = job.variables;
  const rest = githubRest("discover-sub-issues.rest", process.env.GITHUB_TOKEN ?? "");
  const d = await discoverSubIssues(rest, repo, issueNumber);
  app.log.info("discover-sub-issues", { repo, issueNumber, found: d.subIssueCount, adopted: d.adoptedTasks.length });
  return { adoptedTasks: d.adoptedTasks, subIssueCount: d.subIssueCount, subIssueBrief: d.subIssueBrief };
};

export default retryingGithubWorker(handler);
