// pr.discover-sub-issues — deterministic pre-plan sub-issue discovery (issue #1954).
//
// Collects the epic's open sub-issues (native GitHub `sub_issues` unioned with same-repo task-list
// `- [ ] #N` items) and their `Depends-on: #M` edges, and hands them to `senior:plan` as the modelled
// `adoptedTasks` variable plus a `subIssueBrief` appended to its prompt (app/subIssueDiscovery.ts).
//
// A failed read is NEVER turned into an empty sub-issue list (that would silently plan the epic
// without its children). It is classified through the one classifier (#1252): a transient failure
// is rethrown unchanged so the shared read retry / engine job retry and incident revival recover it;
// a permanent one fails the job with a clear, classified error.
import type { AppJobHandler } from "@nanobpm/urban";
import { githubRest } from "../../app/github.ts";
import { classifyGithubError, describeGithubFailure, retryingGithubWorker } from "../../app/githubTransient.ts";
import { type AdoptedTask, discoverSubIssues } from "../../app/subIssueDiscovery.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

// Input typed off the model data envelope (`DiscoverSubIssuesIn` in plan-fanout.bpmn) — ADR 0040.
type In = WorkerInputs["pr.discover-sub-issues"];
interface Out extends Record<string, unknown> {
  adoptedTasks: AdoptedTask[];
  subIssueCount: number;
  subIssueBrief: string;
}

export type Discover = (repo: string, issueNumber: number) => ReturnType<typeof discoverSubIssues>;

const defaultDiscover: Discover = (repo, issueNumber) =>
  discoverSubIssues(githubRest("discover-sub-issues.rest", process.env.GITHUB_TOKEN ?? ""), repo, issueNumber);

export function makeHandler(discover: Discover): AppJobHandler<In, Out> {
  return async (job, app) => {
    const { repo, issueNumber } = job.variables;
    let d: Awaited<ReturnType<Discover>>;
    try {
      d = await discover(repo, issueNumber);
    } catch (err) {
      const failure = classifyGithubError(err);
      app.log.warn("discover-sub-issues: read failed", { repo, issueNumber, cause: failure.cause, transient: failure.transient });
      // Transient: rethrow as-is so its structured signal reaches the retry and revival paths.
      if (failure.transient) throw err;
      throw new Error(
        `[discover-sub-issues] cannot read ${repo}#${issueNumber}'s sub-issues: ${describeGithubFailure(failure)} ${failure.detail}`,
      );
    }
    app.log.info("discover-sub-issues", { repo, issueNumber, found: d.subIssueCount, adopted: d.adoptedTasks.length });
    return { adoptedTasks: d.adoptedTasks, subIssueCount: d.subIssueCount, subIssueBrief: d.subIssueBrief };
  };
}

export default retryingGithubWorker(makeHandler(defaultDiscover));
