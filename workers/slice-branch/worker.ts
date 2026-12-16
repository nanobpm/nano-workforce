// pr.slice-branch — stamp the implement-cell agent job's deterministic per-slice `branch.create`
// (issue #945).
//
// Runs as the FIRST step of the `implement-cell` process, i.e. inside each slice's OWN called process
// instance. That is what makes the value child-local: a worker result key is propagated to the root
// of the process instance the job belongs to, and every implement-cell call is a separate instance —
// so sibling slices of one plan-fanout wave can never overwrite one another's branch (a key emitted
// from the plan-fanout MI body would land on the shared epic root, where a sibling's prepare could
// clobber it while this slice waits at its capability barrier).
//
// The value rides a result key literally NAMED `io.nanobpm.agentTask.branch.create`, which the engine
// materialises as a FLAT dotted process variable the c8ctl harness's `collectEnvelopeFrom` deep-merges
// with the whole-object seed envelope. A `<zeebe:ioMapping>` dotted target canNOT do this (it builds a
// nested object the harness never reads). It is derived via the ONE canonical `sliceBranchCreate`, so
// the envelope, the prompt's `feat/<task.id>` instruction, and the reconcile lookup share one source;
// a retry (record-implementing → implement-task) stays in the same instance and re-reads the SAME
// value, so the durable WIP checkpoint restore matches.
//
// An implausible/missing `task.id` emits nothing (degrades to the agent cutting its own branch) rather
// than an unusable branch.create.
//
// Issue #1198: it also records `sliceBranchAbsentAtStart` — whether the slice branch was CONFIRMED absent
// on the remote before this run touched it. That is the "this run created the branch" half of the
// plan-local ownership proof `pr.reconcile-implement` requires; any unknown (no repo, lookup failure)
// records `false` (fail closed). Runs once per implement-cell instance, so a retry keeps the original.
import type { AppJobHandler } from "@nanobpm/urban";
import { fetchBranchHeadStrict } from "../../app/github.ts";
import { classifyGithubError } from "../../app/githubTransient.ts";
import { parsePr } from "../../app/prParse.ts";
import { AGENT_TASK_BRANCH_CREATE_VAR, sliceBranchCreate } from "../../app/repoEnvelope.ts";

interface In {
  task?: unknown;
  subjectKey?: unknown;
}

/** The run-state marker read by `pr.reconcile-implement` (issue #1198). */
export const SLICE_BRANCH_ABSENT_VAR = "sliceBranchAbsentAtStart";

/** Reads the remote branch head: `null` ONLY for a confirmed-absent ref; throws on any unknown. */
export type HeadProbe = (repo: string, branch: string, token: string) => Promise<string | null>;

/** Record whether `branch` was confirmed absent at slice start; any unknown → `false` (fail closed). A
 *  read failure is classified (#1252) for the log but never fails the job: a missing proof only makes a
 *  later plan-local reconcile escalate instead of auto-adopting, which is the safe direction. */
export async function probeSliceBranchAbsent(
  subjectKey: unknown,
  branch: string,
  probe: HeadProbe,
  token: string,
  log?: (msg: string, data: Record<string, unknown>) => void,
): Promise<boolean> {
  const parsed = parsePr(subjectKey);
  if (!parsed) return false;
  try {
    return (await probe(parsed.repo, branch, token)) === null;
  } catch (err) {
    const failure = classifyGithubError(err);
    log?.("slice-branch: absence probe failed; recording not-absent", { branch, cause: failure.cause, transient: failure.transient });
    return false;
  }
}

export function sliceTaskId(task: unknown): string | null {
  if (task === null || typeof task !== "object" || Array.isArray(task)) return null;
  const id: unknown = Reflect.get(task, "id");
  return typeof id === "string" ? id : null;
}

export function makeHandler(probe: HeadProbe): AppJobHandler<In, Record<string, unknown>> {
  return async (job, app) => {
    const branchCreate = sliceBranchCreate(sliceTaskId(job.variables.task));
    if (branchCreate === null) return { [SLICE_BRANCH_ABSENT_VAR]: false };
    const absent = await probeSliceBranchAbsent(job.variables.subjectKey, branchCreate, probe, process.env.GITHUB_TOKEN ?? "", (m, d) =>
      app?.log?.warn(m, d),
    );
    return { [AGENT_TASK_BRANCH_CREATE_VAR]: branchCreate, [SLICE_BRANCH_ABSENT_VAR]: absent };
  };
}

const handler = makeHandler(fetchBranchHeadStrict);

export default handler;
