// WIP checkpoints (issue #891): the ref an agent harness pushes its unfinished work to, named after the
// exact task occurrence. A new checkpoint is progress, and after a cancelled run the resumed job gets
// the ref as `resumeFromCheckpoint`.
import type { EngineClient } from "@nanobpm/urban";
import { readGithubJson } from "./github.ts";
import { AGENT_TASK_NS, checkoutRepoOf, isResolvableRepo, taskHeadersFromXml } from "./repoEnvelope.ts";

export interface WipCheckpoint {
  readonly ref: string;
  readonly sha: string;
  /** ISO ts of the checkpoint commit; `null` when unreadable. */
  readonly committedAt: string | null;
}

const WIP_REF_PREFIX = "refs/nano/wip/";
export const wipCheckpointRef = (elementInstanceKey: string): string => `${WIP_REF_PREFIX}${elementInstanceKey}`;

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

/** {@link readProcessVariable} for a value whose absence is meaningful, resolved through the WATCHED task's
 * scope chain: its own element-instance row wins, then the process-level row. A row in any other scope
 * (an enclosing sub-process or a sibling) cannot be placed on that chain from here, so a disagreeing one
 * makes the value UNKNOWN rather than picking the root or an arbitrary row. `undefined` ONLY when the
 * variable does not exist; a truncated, malformed or undetermined value THROWS
 * {@link CheckpointRepoUncertainError}. */
async function readScopedVariableOrUnknown(
  engine: Pick<EngineClient, "searchVariables">,
  processInstanceKey: string,
  elementInstanceKey: string,
  name: string,
): Promise<unknown> {
  const rows = (await engine.searchVariables({ processInstanceKey, name })).filter((v) => v.name === name);
  if (rows.length === 0) return undefined;
  const decode = (row: (typeof rows)[number]): unknown => {
    if (row.isTruncated) throw new CheckpointRepoUncertainError(`${name} of ${processInstanceKey} is truncated`);
    try {
      return JSON.parse(row.value);
    } catch {
      throw new CheckpointRepoUncertainError(`${name} of ${processInstanceKey} is unreadable`);
    }
  };
  const own = rows.find((v) => v.scopeKey === elementInstanceKey);
  if (own) return decode(own);
  const values = rows.map(decode);
  const first = JSON.stringify(values[0]);
  if (values.every((v) => JSON.stringify(v) === first)) return values[0];
  throw new CheckpointRepoUncertainError(`${name} of ${processInstanceKey} differs across scopes the task's chain cannot be resolved through`);
}

/** Thrown when the repository the task checked out, or the task occurrence that names the ref, is not
 * certain, so its checkpoint is UNKNOWN (never "absent"): its deployed task headers are unreadable, the
 * run names no repository at all, or a job row lacks its `elementInstanceKey`. Callers treat it like an
 * unreadable checkpoint. */
export class CheckpointRepoUncertainError extends Error {}

type CheckpointEngine = Pick<EngineClient, "searchVariables" | "searchProcessInstances" | "getProcessDefinitionXml">;

/** The deployed `<zeebe:taskHeaders>` of `elementId` in the instance's process definition (a delivery
 * node names its repository there). Throws when they cannot be read. */
async function deployedTaskHeaders(engine: CheckpointEngine, processInstanceKey: string, elementId: string): Promise<Record<string, string>> {
  const [instance] = await engine.searchProcessInstances({ processInstanceKeys: [processInstanceKey] });
  const definitionKey = instance?.processDefinitionKey;
  const xml = definitionKey ? await engine.getProcessDefinitionXml(definitionKey) : null;
  const headers = xml ? taskHeadersFromXml(xml, elementId) : null;
  if (headers === null) throw new CheckpointRepoUncertainError(`the task headers of ${elementId} in ${processInstanceKey} are unreadable`);
  return headers;
}

/** The repository the task checked out, through the ONE resolver provisioning shares
 * (`resolveCheckoutRepo`): the deployed task headers under the envelope variables, the clone (a fork for a
 * cross-repo merge agent) over the run's base `repo`, which is only the fallback of a run with no envelope. */
async function jobRepo(engine: CheckpointEngine, processInstanceKey: string, elementInstanceKey: string, elementId: string | null): Promise<string> {
  const headers = elementId ? await deployedTaskHeaders(engine, processInstanceKey, elementId) : {};
  const variables: Record<string, unknown> = {};
  // Every variable name the shared resolver reads the clone URL from (whole envelope, the repository
  // object, and its dotted url), so this lookup can never see less than provisioning does.
  for (const name of [AGENT_TASK_NS, `${AGENT_TASK_NS}.repository`, `${AGENT_TASK_NS}.repository.url`]) {
    const value = await readScopedVariableOrUnknown(engine, processInstanceKey, elementInstanceKey, name);
    if (value !== undefined) variables[name] = value;
  }
  const cloned = checkoutRepoOf(headers, variables);
  if (cloned.kind === "repo") return cloned.repo;
  if (cloned.kind === "unresolvable") throw new CheckpointRepoUncertainError("the checkout repository URL is not a resolvable GitHub clone URL");
  const raw = await readScopedVariableOrUnknown(engine, processInstanceKey, elementInstanceKey, "repo");
  if (isResolvableRepo(raw)) return raw.trim();
  throw new CheckpointRepoUncertainError("the run names no checked-out repository");
}

type CheckpointGithub = { readGithubJson: typeof readGithubJson };

/** The SHA of a WIP ref, or `null` when the repository is readable and has no such ref. It lists matching
 * refs instead of reading the one ref, because GitHub answers 404 both for a deleted ref and for a private
 * repository the credential lost access to; the listing answers `[]` for the first and 404 for the second.
 * THROWS on anything but a well-formed listing. */
async function wipRefSha(repo: string, elementInstanceKey: string, token: string, github: CheckpointGithub): Promise<string | null> {
  const ref = wipCheckpointRef(elementInstanceKey);
  const unreadable = () => new Error(`the refs matching ${ref} of ${repo} are unreadable`);
  const listing = await github.readGithubJson(`repos/${repo}/git/matching-refs/nano/wip/${encodeURIComponent(elementInstanceKey)}`, token);
  if (!Array.isArray(listing)) throw unreadable();
  let sha: string | null = null;
  // The listing is a prefix match, so `…/42` also returns `…/420`.
  for (const entry of listing) {
    if (!isRecord(entry) || typeof entry.ref !== "string") throw unreadable();
    if (entry.ref !== ref) continue;
    const target = isRecord(entry.object) ? entry.object.sha : undefined;
    if (typeof target !== "string" || target === "") throw unreadable();
    sha = target;
  }
  return sha;
}

/** The verified checkpoint of one task occurrence, or `null` when it has none. THROWS when that cannot be
 * determined (an unreadable GitHub, an uncertain checkout repository, or a missing `elementInstanceKey`),
 * so none of these is read as "no checkpoint". */
export async function readWipCheckpoint(
  engine: CheckpointEngine,
  /** `elementId` names the agent task whose deployed headers may carry its repository. */
  job: { processInstanceKey: string; elementInstanceKey: string | null; elementId?: string | null },
  token: string,
  github: CheckpointGithub = { readGithubJson },
): Promise<WipCheckpoint | null> {
  if (!job.elementInstanceKey) throw new CheckpointRepoUncertainError("the job names no task occurrence (elementInstanceKey)");
  const repo = await jobRepo(engine, job.processInstanceKey, job.elementInstanceKey, job.elementId ?? null);
  const ref = wipCheckpointRef(job.elementInstanceKey);
  const sha = await wipRefSha(repo, job.elementInstanceKey, token, github);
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

/** Whether a checkpoint about to be handed to a resumed job still exists (issue #2039): the harness deletes
 * the ref once its run finalizes, which can race the budget verdict that named it. `false` ONLY when
 * the readable repository has no such ref (or a value that is no WIP ref at all); THROWS when that cannot be determined. */
export async function wipCheckpointExists(
  engine: CheckpointEngine,
  /** `elementId` names the agent task that wrote the checkpoint. */
  checkpoint: { processInstanceKey: string; ref: string; elementId: string | null },
  token: string,
  github: CheckpointGithub = { readGithubJson },
): Promise<boolean> {
  const elementInstanceKey = checkpoint.ref.startsWith(WIP_REF_PREFIX) ? checkpoint.ref.slice(WIP_REF_PREFIX.length) : "";
  if (elementInstanceKey.length === 0) return false;
  const repo = await jobRepo(engine, checkpoint.processInstanceKey, elementInstanceKey, checkpoint.elementId);
  return (await wipRefSha(repo, elementInstanceKey, token, github)) !== null;
}
