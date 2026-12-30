// Issue #2053: change the priority of work that is already going. A job keeps the priority it was
// created with, so both the operator's change and the aging of waiting jobs update the jobs themselves.
import type { DataLayer } from "@nanobpm/urban";
import { type EngineHeaderSource, resolveEngineHeaders } from "./engineAuth.ts";
import { searchDescendantInstanceKeys } from "./escalationPasses.ts";
import { activeStatusesFor, keyFieldFor, trackingTargetFor } from "./instanceTracking.ts";
import { agedPriority, getRunPriority, recordRunPriority, runStartsOf, runStartsStamp } from "./priority.ts";
import { serialSection } from "./serialTx.ts";

export interface EngineAccess {
  base: string;
  headers: EngineHeaderSource;
  signal?: AbortSignal;
}

/** The job fields read here. An engine older than job priorities omits them, and such a job is left alone. */
export interface WaitingJob {
  jobKey?: string;
  priority?: number;
  creationTime?: string | null;
}

let tail: Promise<unknown> = Promise.resolve();
/** One priority change at a time, from the first read to the last engine update. Without it a slower change
 *  leaves the engine on its older value, or aging writes over an operator's change. It is not the SQLite
 *  queue: engine calls must never hold that. */
function exclusively<T>(fn: () => Promise<T>): Promise<T> {
  const run = tail.then(fn);
  tail = run.catch(() => undefined);
  return run;
}

/** How long one change may take in the engine, counted from its turn. */
const CHANGE_TIMEOUT_MS = 60_000;
/** The part of that time a change may wait for starts of its runs that are still going on. */
const START_WAIT_MS = 30_000;

async function send(engine: EngineAccess, method: string, path: string, body: unknown): Promise<Response> {
  return await fetch(`${engine.base}${path}`, {
    method,
    ...(engine.signal ? { signal: engine.signal } : {}),
    headers: await resolveEngineHeaders(engine.headers),
    body: JSON.stringify(body),
  });
}
/** True when applied, or when the job or instance has ended meanwhile (404). */
const applied = (res: Response) => res.ok || res.status === 404;
const setJobPriority = async (engine: EngineAccess, jobKey: string, priority: number) =>
  applied(await send(engine, "PATCH", `/jobs/${jobKey}`, { changeset: { priority } }));

/** Raise the priority of the jobs that have waited long, so a steady stream of urgent work can't starve
 *  them. Stateless: the target follows from the job's own creation time. Returns how many it raised. */
export async function ageWaitingJobs(engine: EngineAccess, jobs: readonly WaitingJob[], nowMs: number): Promise<number> {
  let raised = 0;
  for (const j of jobs) {
    if (engine.signal?.aborted) break;
    if (!isDue(j, nowMs)) continue;
    const status = await exclusively(() => raiseJob(engine, j.jobKey, nowMs));
    // An engine that can't take updates now (a rolling upgrade) gets the rest on the next pass. One refused
    // job must not hold up the others.
    if (status !== null && status >= 500) break;
    if (status !== null && status < 300) raised++;
  }
  return raised;
}

type AgingJob = WaitingJob & { jobKey: string; priority: number; creationTime: string };
function isDue(j: WaitingJob, nowMs: number): j is AgingJob {
  return !!j.jobKey && typeof j.priority === "number" && !!j.creationTime && agedPriority(j.priority, Date.parse(j.creationTime), nowMs) > j.priority;
}

/** Raise one job from the priority it has NOW: an operator may have changed it since the sweep read it.
 *  Returns the engine's status, or null when there is nothing to raise. */
async function raiseJob(engine: EngineAccess, jobKey: string, nowMs: number): Promise<number | null> {
  const found = await send(engine, "POST", "/jobs/search", { filter: { jobKey, state: "CREATED" }, page: { from: 0, limit: 1 } });
  if (!found.ok) return found.status;
  // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
  const job = ((await found.json()) as { items?: WaitingJob[] }).items?.find((j) => j.jobKey === jobKey);
  if (!job || !isDue(job, nowMs)) return null;
  const priority = agedPriority(job.priority, Date.parse(job.creationTime), nowMs);
  return (await send(engine, "PATCH", `/jobs/${jobKey}`, { changeset: { priority } })).status;
}

/** Where a run key lives. A batch has no tracked instance once planned; its graph carries the work. */
const RUN_TABLES = [
  ["pull_requests", "pr_key"],
  ["feature_runs", "feature_key"],
  ["plans", "plan_key"],
  ["delivery_graph_runs", "run_key"],
  ["batch_runs", "run_id"],
] as const;

export interface PriorityChange {
  /** The runs changed: the one named, and the runs that took their priority from it. */
  keys: string[];
  instances: number;
  jobs: number;
  /** False when the engine refused or missed a part, or a start is unresolved; repeating the change is safe. */
  complete: boolean;
  /** Why an engine call failed after the priority was stored; the rest of the change was not tried. */
  error?: string;
}

/** The runs that took their priority from `key`: a batch's graphs, the PRs a run opened and an epic's promotion PR. */
async function inheritors(data: DataLayer, key: string): Promise<string[]> {
  const rows = await data.open().query<{ k: string }>(
    `SELECT run_key AS k FROM batch_graphs WHERE batch_run_id = ? AND run_key IS NOT NULL
     UNION SELECT pr_key AS k FROM pull_requests WHERE root_request_key = ?
     UNION SELECT promotion_pr AS k FROM plans WHERE plan_key = ? AND promotion_pr IS NOT NULL`,
    [key, key, key],
  );
  const out: string[] = [];
  for (const { k } of rows) {
    const own = await getRunPriority(data, k);
    // No row: the run started before priorities were stored, so it has none of its own.
    if (!own || own.source === "inherited") out.push(k);
  }
  return out;
}

/** Change a run's priority: the stored value, its live instances' variables and their waiting jobs.
 *  Null when no run has this key. It throws only when the priority may not be stored: an engine call that fails
 *  after that gives an incomplete change, so the caller can say what was done. */
export function changeRunPriority(data: DataLayer, access: Omit<EngineAccess, "signal">, key: string, priority: number, startWaitMs = START_WAIT_MS): Promise<PriorityChange | null> {
  return exclusively(async () => {
    const engine = { ...access, signal: AbortSignal.timeout(CHANGE_TIMEOUT_MS) };
    const stored = await storeAroundStarts(data, key, priority, startWaitMs);
    if (!stored) return null;
    const change: PriorityChange = { keys: stored.keys, instances: 0, jobs: 0, complete: stored.settled };
    try {
      for (const root of stored.roots) await applyToTree(engine, root, priority, change);
    } catch (err) {
      change.complete = false;
      change.error = String(err);
    }
    return change;
  });
}

/** Store the priority when no start of these runs is going on: such a start may have read the old value, and
 *  its instance can't be found yet. It is stored before the wait too, so later starts read the new value, and
 *  again after it, because the start wrote its own. `settled` is false when a start outlasts the wait, or
 *  ended without telling whether its instance exists. */
async function storeAroundStarts(data: DataLayer, key: string, priority: number, waitMs: number) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const stamp = runStartsStamp();
    const stored = await serialSection(() => storePriority(data, key, priority));
    if (!stored) return null;
    const starts = runStartsOf(stored.keys);
    if (starts.length === 0 && runStartsStamp() === stamp) return { ...stored, settled: !stored.unresolved };
    const left = deadline - Date.now();
    if (left <= 0) return { ...stored, settled: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(starts), new Promise((r) => (timer = setTimeout(r, left)))]);
    clearTimeout(timer);
  }
}

/** Store the priority for the run and its inheritors, and find their live instances. `unresolved` is true when
 *  one of them may have an instance whose key isn't stored: an engine create that lost its response, or a host
 *  that died before the write. It is read from the rows, so it also holds after a restart, and it ends when
 *  the run's own recovery or its next start settles the row. Null when no run has this key. Call it with the shared SQLite queue held. */
async function storePriority(data: DataLayer, key: string, priority: number): Promise<{ keys: string[]; roots: Set<string>; unresolved: boolean } | null> {
  const db = data.open();
  let known = false;
  for (const [table, column] of RUN_TABLES) known ||= (await db.query(`SELECT 1 FROM ${table} WHERE ${column} = ? LIMIT 1`, [key])).length > 0;
  if (!known) return null;

  const keys = new Set([key]);
  for (const k of keys) for (const child of await inheritors(data, k)) keys.add(child);
  const roots = new Set<string>();
  let unresolved = false;
  for (const k of keys) {
    // Stored first, so an instance started from here on already reads the new value.
    await recordRunPriority(data, k, { priority, source: k === key ? "operator" : "inherited" });
    for (const [table, column] of RUN_TABLES) {
      const { view, statusColumn } = trackingTargetFor(table);
      const active = activeStatusesFor(table);
      const rows = await db.query<{ p: string | null }>(
        `SELECT ${keyFieldFor(table)} AS p FROM ${view} WHERE ${column} = ? AND ${statusColumn} IN (${active.map(() => "?").join(", ")})`,
        [k, ...active],
      );
      for (const r of rows) {
        if (r.p) roots.add(r.p);
        else unresolved = true;
      }
    }
    // A merge start keeps its intent here, whatever the PR's status, until the poller settles the new instance.
    unresolved ||= (await db.query("SELECT 1 FROM pull_requests WHERE pr_key = ? AND rollback_pending_key IS NOT NULL AND rollback_pending_key <> '' LIMIT 1", [k])).length > 0;
  }
  return { keys: [...keys], roots, unresolved };
}

/** How often the instances below a run are walked before the change is reported as incomplete. */
const MAX_WALKS = 5;

/** Set the priority on an instance, everything below it, and their open jobs. */
async function applyToTree(engine: EngineAccess, root: string, priority: number, change: PriorityChange): Promise<void> {
  /** Every instance visited, and whether it was still there. */
  const visited = new Map<string, boolean>();
  // An instance gets the variable BEFORE its children are searched: a child it starts later copies the new
  // value, and one it started earlier is found.
  const enter = async (instance: string): Promise<boolean> => {
    const before = visited.get(instance);
    if (before !== undefined) return before;
    const res = await send(engine, "PUT", `/element-instances/${instance}/variables`, { variables: { priority }, local: true });
    const live = res.status !== 404;
    visited.set(instance, live);
    if (res.ok) change.instances++;
    else if (live) change.complete = false;
    return live;
  };
  // Walk again until nothing new turns up, because the engine's search can trail its writes.
  let settled = false;
  for (let walk = 0; walk < MAX_WALKS && !settled; walk++) {
    const known = visited.size;
    const below = await searchDescendantInstanceKeys(engine.base, engine.headers, root, { enter, ...(engine.signal ? { signal: engine.signal } : {}) });
    if (!below.complete) {
      change.complete = false;
      break;
    }
    settled = walk > 0 && visited.size === known;
  }
  if (!settled) change.complete = false;
  // Jobs last: one created after its instance's variable changed is already right.
  for (const [instance, live] of visited) {
    if (!live) continue;
    const jobs = await openJobKeys(engine, instance);
    if (!jobs) change.complete = false;
    for (const jobKey of jobs ?? []) {
      if (await setJobPriority(engine, jobKey, priority)) change.jobs++;
      else change.complete = false;
    }
  }
}

/** An instance's open jobs, or null when the engine didn't answer or its list can't be read to the end. Read by
 *  cursor: a job that is taken between two pages would shift an offset past another one. */
async function openJobKeys(engine: EngineAccess, processInstanceKey: string): Promise<string[] | null> {
  const limit = 200;
  const keys: string[] = [];
  // Not `paginate`: it ends the same way at the end of the list and on a missing or repeated cursor.
  let after: string | undefined;
  for (;;) {
    const res = await send(engine, "POST", "/jobs/search", { filter: { processInstanceKey, state: "CREATED" }, page: { ...(after ? { after } : {}), limit } });
    if (!res.ok) return null;
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const body = (await res.json()) as { items?: WaitingJob[]; page?: { endCursor?: string | null } };
    const items = body.items ?? [];
    keys.push(...items.flatMap((j) => (j.jobKey ? [j.jobKey] : [])));
    if (items.length < limit) return keys;
    const next = body.page?.endCursor;
    if (!next || next === after) return null;
    after = next;
  }
}
