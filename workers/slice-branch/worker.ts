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

import type { AppJobHandler, DataLayer } from "@nanobpm/urban";
import { closingIssuesOf } from "../../app/deliveryGraph.ts";
import { fetchBranchHeadStrict } from "../../app/github.ts";
import { classifyGithubError, retryingGithubWorker } from "../../app/githubTransient.ts";
import { parseIssue } from "../../app/issueParse.ts";
import { parsePr } from "../../app/prParse.ts";
import { AGENT_TASK_BRANCH_CREATE_VAR, sliceBranchCreate } from "../../app/repoEnvelope.ts";
import { serialSync } from "../../app/serialTx.ts";

interface In {
  task?: unknown;
  subjectKey?: unknown;
  repo?: unknown;
  issue?: unknown;
  claimIssue?: unknown;
}

/** The per-slice claim targets the implement-cell claim gate iterates (issue #1795). */
export const SLICE_CLAIMS_VAR = "sliceClaims";

/** One issue an implement-cell slice claims before its agent runs. */
export interface SliceClaim {
  repo: string;
  issueNumber: number;
  issue: string;
}

/** Issue #1795: the issues an EPIC slice must claim before its implementation agent — every issue its
 *  brief CLOSES (the ONE closing grammar, `closingIssuesOf`), e.g. an adopted sub-issue's `Closes #N`.
 *  Empty for a single-issue feature run (`claimIssue` true: feature.bpmn already claimed its issue) and
 *  never the parent epic (`issue`), which plan-fanout claims once before planning. */
export function sliceClaimsOf(vars: Pick<In, "task" | "repo" | "issue" | "claimIssue">): SliceClaim[] {
  if (vars.claimIssue === true) return [];
  const task = vars.task;
  if (task === null || typeof task !== "object" || Array.isArray(task)) return [];
  const prompt: unknown = Reflect.get(task, "prompt");
  if (typeof prompt !== "string") return [];
  const repo = typeof vars.repo === "string" ? vars.repo.trim() : "";
  const epic = typeof vars.issue === "string" ? parseIssue(vars.issue.trim()) : null;
  const epicKey = epic ? `${epic.repo.toLowerCase()}#${epic.number}` : null;
  return closingIssuesOf(prompt, repo || null)
    .filter((t) => `${t.repo.toLowerCase()}#${t.number}` !== epicKey)
    .map((t) => ({ repo: t.repo, issueNumber: t.number, issue: `${t.repo}#${t.number}` }));
}

/** The run-state marker read by `pr.reconcile-implement` (issue #1198). */
export const SLICE_BRANCH_ABSENT_VAR = "sliceBranchAbsentAtStart";

/** Reads the remote branch head: `null` ONLY for a confirmed-absent ref; throws on any unknown. It
 *  should honour `opts.timeoutMs` (kill its child / abort its request) — the caller also races it. */
export type HeadProbe = (repo: string, branch: string, token: string, opts: { timeoutMs?: number }) => Promise<string | null>;

/** Per-attempt deadline for the absence probe. This step runs BEFORE the SLA-protected implement
 *  subprocess, so an unbounded read here could stall the slice indefinitely. The WHOLE retry
 *  budget (`PROBE_TIMEOUT_MS * PROBE_ATTEMPTS`) must stay well inside the default 60s job lock,
 *  or the job could be redelivered while the handler is still probing. */
export const PROBE_TIMEOUT_MS = 20_000;
/** Total attempts (first try + retries) before the probe gives up and records not-absent. */
export const PROBE_ATTEMPTS = 2;

class ProbeTimeoutError extends Error {}

/** Race one probe attempt against a hard deadline, so even a probe that ignores `timeoutMs` cannot
 *  hang the job. The timer is always cleared, so no handle outlives the attempt. */
async function boundedAttempt(run: () => Promise<string | null>, timeoutMs: number): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProbeTimeoutError(`branch absence probe timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    return await Promise.race([run(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Record whether `branch` was confirmed absent at slice start; any unknown → `false` (fail closed). A
 *  read failure is classified (#1252) for the log but never fails the job: a missing proof only makes a
 *  later plan-local reconcile escalate instead of auto-adopting, which is the safe direction. */
export async function probeSliceBranchAbsent(
  subjectKey: unknown,
  branch: string,
  probe: HeadProbe,
  token: string,
  log?: (msg: string, data: Record<string, unknown>) => void,
  bounds: { timeoutMs?: number; attempts?: number } = {},
): Promise<boolean> {
  const parsed = parsePr(subjectKey);
  if (!parsed) return false;
  const timeoutMs = bounds.timeoutMs ?? PROBE_TIMEOUT_MS;
  const attempts = Math.max(1, bounds.attempts ?? PROBE_ATTEMPTS);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return (await boundedAttempt(() => probe(parsed.repo, branch, token, { timeoutMs }), timeoutMs)) === null;
    } catch (err) {
      const timedOut = err instanceof ProbeTimeoutError;
      const failure = classifyGithubError(err);
      log?.("slice-branch: absence probe failed", { branch, attempt, timedOut, cause: failure.cause, transient: failure.transient });
    }
  }
  // Every attempt failed or timed out: an unknown is never proof of absence (fail closed).
  log?.("slice-branch: absence probe exhausted; recording not-absent", { branch, attempts });
  return false;
}

export function sliceTaskId(task: unknown): string | null {
  if (task === null || typeof task !== "object" || Array.isArray(task)) return null;
  const id: unknown = Reflect.get(task, "id");
  return typeof id === "string" ? id : null;
}

/** Issue #1624: persist this implement-cell instance's process key → its plan task, so compute
 *  attribution resolves the slice's executions to the plan-task unit (and its PR). Only a plan slice
 *  (`subjectKey` = an epic `plan_key` with a `plan_tasks` row for `task.id`) is linked; a feature run
 *  matches nothing. Idempotent (a retry in the same instance re-inserts the same key). */
export function recordSliceProcess(data: DataLayer | undefined, processInstanceKey: unknown, subjectKey: unknown, taskId: string | null): Promise<void> {
  if (!data || processInstanceKey == null || typeof subjectKey !== "string" || !taskId) return Promise.resolve();
  // Through the process-wide SQLite queue: an autocommitted write issued while another handler's
  // `serialTx` is open would join (and be rolled back with) that transaction (PR 1906 review).
  return serialSync(() =>
    data
      .source()
      .db.run(
      "INSERT OR IGNORE INTO plan_task_processes (process_key, plan_key, task_id, created_at) " +
        "SELECT ?, plan_key, task_id, ? FROM plan_tasks WHERE plan_key = ? AND task_id = ? LIMIT 1",
        [String(processInstanceKey), new Date().toISOString(), subjectKey, taskId],
      ),
  ).then(() => undefined);
}

export function makeHandler(probe: HeadProbe): AppJobHandler<In, Record<string, unknown>> {
  return async (job, app) => {
    // A feature run (`claimIssue` true) shares the subject-key namespace with plan tasks (`issue-5`),
    // so it must never link to a retained plan task and steal attribution from its feature root.
    if (job.variables.claimIssue !== true)
      await recordSliceProcess(app?.data, job.processInstanceKey, job.variables.subjectKey, sliceTaskId(job.variables.task));
    const claims = sliceClaimsOf(job.variables);
    const branchCreate = sliceBranchCreate(sliceTaskId(job.variables.task));
    if (branchCreate === null) return { [SLICE_BRANCH_ABSENT_VAR]: false, [SLICE_CLAIMS_VAR]: claims };
    const absent = await probeSliceBranchAbsent(job.variables.subjectKey, branchCreate, probe, process.env.GITHUB_TOKEN ?? "", (m, d) =>
      app?.log?.warn(m, d),
    );
    return { [AGENT_TASK_BRANCH_CREATE_VAR]: branchCreate, [SLICE_BRANCH_ABSENT_VAR]: absent, [SLICE_CLAIMS_VAR]: claims };
  };
}

const handler = makeHandler(fetchBranchHeadStrict);

export default retryingGithubWorker(handler);
