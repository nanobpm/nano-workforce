// Issue #2053: change the priority of work that is already going. A job keeps the priority it was
// created with, so both the operator's change and the aging of waiting jobs update the jobs themselves.
import type { DataLayer } from "@nanobpm/urban";
import { type EngineHeaderSource, resolveEngineHeaders } from "./engineAuth.ts";
import { searchDescendantInstanceKeys } from "./escalationPasses.ts";
import { activeStatusesFor, keyFieldFor, trackingTargetFor } from "./instanceTracking.ts";
import { agedPriority, getRunPriority, recordRunPriority } from "./priority.ts";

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
    if (!j.jobKey || typeof j.priority !== "number" || !j.creationTime) continue;
    const target = agedPriority(j.priority, Date.parse(j.creationTime), nowMs);
    if (target <= j.priority) continue;
    const res = await send(engine, "PATCH", `/jobs/${j.jobKey}`, { changeset: { priority: target } });
    // An engine that can't take updates now (a rolling upgrade) gets the rest on the next pass. One refused
    // job must not hold up the others.
    if (res.status >= 500) break;
    if (res.ok) raised++;
  }
  return raised;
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
  /** False when the engine refused or missed a part; repeating the change is safe. */
  complete: boolean;
}

/** The runs that took their priority from `key`: a batch's graphs, the PRs a run opened and an epic's promotion PR. */
async function inheritors(data: DataLayer, key: string): Promise<string[]> {
  const rows = await data.open().query<{ k: string }>(
    `SELECT g.run_key AS k FROM delivery_graph_runs g JOIN batch_runs b ON b.digest = g.digest WHERE b.run_id = ?
     UNION SELECT pr_key AS k FROM pull_requests WHERE root_request_key = ?
     UNION SELECT promotion_pr AS k FROM plans WHERE plan_key = ? AND promotion_pr IS NOT NULL`,
    [key, key, key],
  );
  const out: string[] = [];
  for (const { k } of rows) if ((await getRunPriority(data, k))?.source === "inherited") out.push(k);
  return out;
}

/** Change a run's priority: the stored value, its live instances' variables and their waiting jobs.
 *  Null when no run has this key. */
export async function changeRunPriority(data: DataLayer, engine: EngineAccess, key: string, priority: number): Promise<PriorityChange | null> {
  const db = data.open();
  let known = false;
  for (const [table, column] of RUN_TABLES) known ||= (await db.query(`SELECT 1 FROM ${table} WHERE ${column} = ? LIMIT 1`, [key])).length > 0;
  if (!known) return null;

  const keys = new Set([key]);
  for (const k of keys) for (const child of await inheritors(data, k)) keys.add(child);
  const roots = new Set<string>();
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
      for (const r of rows) if (r.p) roots.add(r.p);
    }
  }

  const change: PriorityChange = { keys: [...keys], instances: 0, jobs: 0, complete: true };
  for (const root of roots) {
    const below = await searchDescendantInstanceKeys(engine.base, engine.headers, root);
    if (!below.complete) change.complete = false;
    // Every variable first: a job created after its instance's variable changed is already right.
    const instances = [root, ...below.keys];
    for (const instance of instances) {
      const res = await send(engine, "PUT", `/element-instances/${instance}/variables`, { variables: { priority }, local: true });
      if (res.ok) change.instances++;
      else if (res.status !== 404) change.complete = false;
    }
    for (const instance of instances) {
      const jobs = await openJobKeys(engine, instance);
      if (!jobs) change.complete = false;
      for (const jobKey of jobs ?? []) {
        if (await setJobPriority(engine, jobKey, priority)) change.jobs++;
        else change.complete = false;
      }
    }
  }
  return change;
}

/** An instance's open jobs, or null when the engine didn't answer. */
async function openJobKeys(engine: EngineAccess, processInstanceKey: string): Promise<string[] | null> {
  const limit = 200;
  const keys: string[] = [];
  for (;;) {
    const res = await send(engine, "POST", "/jobs/search", { filter: { processInstanceKey, state: "CREATED" }, page: { from: keys.length, limit } });
    if (!res.ok) return null;
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const items = ((await res.json()) as { items?: WaitingJob[] }).items ?? [];
    keys.push(...items.flatMap((j) => (j.jobKey ? [j.jobKey] : [])));
    if (items.length < limit) return keys;
  }
}
