// WIP checkpoints (issue #891): the ref an agent harness pushes its unfinished work to, named after the
// exact task occurrence. A new checkpoint is progress, and after a cancelled run the resumed job gets
// the ref as `resumeFromCheckpoint`.
import type { EngineClient } from "@nanobpm/urban";
import { fetchRefSha, readGithubJson } from "./github.ts";

export interface WipCheckpoint {
  readonly ref: string;
  readonly sha: string;
  /** ISO ts of the checkpoint commit; `null` when unreadable. */
  readonly committedAt: string | null;
}

export const wipCheckpointRef = (elementInstanceKey: string): string => `refs/nano/wip/${elementInstanceKey}`;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** One process variable, decoded; `undefined` when absent, truncated or malformed. */
export async function readProcessVariable(
  engine: Pick<EngineClient, "searchVariables">,
  processInstanceKey: string,
  name: string,
): Promise<unknown> {
  const rows = (await engine.searchVariables({ processInstanceKey, name })).filter((v) => v.name === name && !v.isTruncated);
  // The process-level value wins over a task-local one.
  const row = rows.find((v) => v.scopeKey === processInstanceKey) ?? rows[0];
  if (!row) return undefined;
  try {
    return JSON.parse(row.value);
  } catch {
    return undefined;
  }
}

/** Thrown when the repository the task checked out, or the task occurrence that names the ref, is not
 * certain, so its checkpoint is UNKNOWN (never "absent"): a delivery node names its repository in task
 * headers, a merge agent on a fork checks out the fork while `repo` names the base, and a job row can lack
 * its `elementInstanceKey`. Callers treat it like an unreadable checkpoint. */
export class CheckpointRepoUncertainError extends Error {}

const repoFromUrl = (url: unknown): string | null =>
  typeof url === "string" ? (/^https:\/\/github\.com\/([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(url)?.[1] ?? null) : null;

async function jobRepo(engine: Pick<EngineClient, "searchVariables">, processInstanceKey: string): Promise<string> {
  const raw = await readProcessVariable(engine, processInstanceKey, "repo");
  const repo = typeof raw === "string" && /^[^/\s]+\/[^/\s]+$/.test(raw) ? raw : null;
  const envelope = await readProcessVariable(engine, processInstanceKey, "io.nanobpm.agentTask");
  const repository = isRecord(envelope) ? envelope.repository : undefined;
  const cloned = repoFromUrl(isRecord(repository) ? repository.url : undefined);
  if (repo !== null && cloned !== null && repo.toLowerCase() !== cloned.toLowerCase()) {
    throw new CheckpointRepoUncertainError(`the checkout (${cloned}) differs from the run's repository (${repo})`);
  }
  const found = cloned ?? repo;
  if (found === null) throw new CheckpointRepoUncertainError("the run names no checked-out repository");
  return found;
}

/** The verified checkpoint of one task occurrence, or `null` when it has none. THROWS when that cannot be
 * determined (an unreadable GitHub, an uncertain checkout repository, or a missing `elementInstanceKey`),
 * so none of these is read as "no checkpoint". */
export async function readWipCheckpoint(
  engine: Pick<EngineClient, "searchVariables">,
  job: { processInstanceKey: string; elementInstanceKey: string | null; deliveryNode?: boolean },
  token: string,
  github: { fetchRefSha: typeof fetchRefSha; readGithubJson: typeof readGithubJson } = { fetchRefSha, readGithubJson },
): Promise<WipCheckpoint | null> {
  if (!job.elementInstanceKey) throw new CheckpointRepoUncertainError("the job names no task occurrence (elementInstanceKey)");
  if (job.deliveryNode) throw new CheckpointRepoUncertainError("a delivery node names its repository in task headers");
  const repo = await jobRepo(engine, job.processInstanceKey);
  const ref = wipCheckpointRef(job.elementInstanceKey);
  const sha = await github.fetchRefSha(repo, ref.slice("refs/".length), token, 15_000);
  if (sha === null) return null;
  const commit = await github.readGithubJson(`repos/${repo}/git/commits/${sha}`, token);
  const committer = isRecord(commit) ? commit.committer : undefined;
  const date = isRecord(committer) ? committer.date : undefined;
  // `readGithubJson` answers null on a transport error, non-2xx or malformed body: that is UNREADABLE,
  // never "no new progress", so it throws like the ref lookup does.
  if (typeof date !== "string" || !Number.isFinite(Date.parse(date))) {
    throw new Error(`checkpoint commit ${sha} of ${repo} is unreadable`);
  }
  return { ref, sha, committedAt: new Date(date).toISOString() };
}
