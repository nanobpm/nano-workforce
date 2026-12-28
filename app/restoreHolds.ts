// nano-workforce — the runs held after a restore (issue #2041).
//
// While restore-pending is set (app/restoreSwitch.ts), every run that was live is suspended on the engine, its
// children included, so no job is activated and no timer or message moves it. The lease of every job an agent
// already works on is revoked, which ends that agent. `restore_holds` has one row per run, with what the operator
// needs to decide and what a resume needs to do. The app's own rows keep their true status: nothing acts on them.
//
// Only the operator ends a hold, by resuming or cancelling the run (operations/resolveRestoreHold.ts).
import type { DataLayer, EngineClient, ProcessInstanceSnapshot } from "@nanobpm/urban";
import { paginate } from "@nanobpm/urban/runtime";
import { engineFetch } from "./engineAuth.ts";
import { resolveEngineAddress } from "./enginePreflight.ts";
import { baseStatusFieldFor, trackingBindingFor } from "./instanceTracking.ts";
import { resumeRepoLock } from "./repoLockStore.ts";
import { serialTx } from "./serialTx.ts";

export type SuspensionAction = "suspension" | "resumption";
/** Bring one instance into this state; no error when it is in it already. False when the engine has no live
 *  instance with this key. */
export type SetSuspension = (processInstanceKey: string, action: SuspensionAction) => Promise<boolean>;
export type HoldEngine = Pick<EngineClient, "searchProcessInstancesPage">;

export interface RestoreHold {
  root_key: string;
  process_id: string;
  table_name: string;
  row_key: string | null;
  repo: string | null;
  lock_run_key: string | null;
  run_key: string | null;
  exclusive: number;
  reason: string;
  resumable: number;
  /** JSON array of process instance keys. */
  instances: string;
  held_at: string;
}

const engineBase = (): string => resolveEngineAddress().restAddress.replace(/\/+$/, "");

/** Take the jobs of a suspended instance away from the agents that hold them. A suspension alone does not: the
 *  engine goes on renewing a lease, and the agent could still push. Without a lease the renewal is refused for
 *  good, so the worker stops the agent; the job is handed out again once the run is resumed. Every job is revoked:
 *  the engine does not record who holds one, so its search shows a job an agent works on without a worker. */
async function revokeLeases(key: string): Promise<void> {
  const res = await engineFetch(`${engineBase()}/jobs/search`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ filter: { processInstanceKey: key, state: "CREATED" }, page: { limit: 1000 } }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`the engine did not list the jobs of process instance ${key}: HTTP ${res.status}`);
  const body: { items?: { jobKey: string }[] } = await res.json();
  for (const job of body.items ?? []) {
    const revoked = await engineFetch(`${engineBase()}/jobs/${encodeURIComponent(job.jobKey)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ changeset: { timeout: 0 } }),
      signal: AbortSignal.timeout(10_000),
    });
    // Refused: the job has ended, or has no lease.
    if (!revoked.ok && ![400, 404, 409].includes(revoked.status)) throw new Error(`the engine did not revoke the lease of job ${job.jobKey}: HTTP ${revoked.status}`);
  }
}

/** The engine's own suspend and resume, which the urban client does not expose. A suspension also revokes the
 *  leases of the instance's jobs. */
export const engineSuspension: SetSuspension = async (key, action) => {
  const res = await engineFetch(`${engineBase()}/process-instances/${encodeURIComponent(key)}/${action}`, { method: "POST", signal: AbortSignal.timeout(10_000) });
  if (res.status === 404) return false;
  // Refused because of the state it is in: already suspended, or already running. Our own reads of that state
  // can be out of date, so this answer is what counts.
  if (!res.ok && res.status !== 409) throw new Error(`the engine refused the ${action} of process instance ${key}: HTTP ${res.status}`);
  if (action === "suspension") await revokeLeases(key);
  return true;
};

export async function searchInstances(engine: HoldEngine, filter: Record<string, unknown>): Promise<ProcessInstanceSnapshot[]> {
  const out: ProcessInstanceSnapshot[] = [];
  for await (const i of paginate((page) => engine.searchProcessInstancesPage({ filter, ...(page ? { page } : {}) }))) out.push(i);
  return out;
}

/** Every instance that has not ended, suspended ones included. */
export async function liveInstances(engine: HoldEngine): Promise<Map<string, ProcessInstanceSnapshot>> {
  const out = new Map<string, ProcessInstanceSnapshot>();
  for (const state of ["ACTIVE", "SUSPENDED"]) for (const i of await searchInstances(engine, { state })) out.set(i.processInstanceKey, i);
  return out;
}

/** The root of an instance's run: its topmost parent, also when the search does not show that one. */
export function rootOf(live: ReadonlyMap<string, ProcessInstanceSnapshot>, key: string): string {
  let at = key;
  for (const seen = new Set<string>(); !seen.has(at); ) {
    seen.add(at);
    at = live.get(at)?.parentProcessInstanceKey || at;
  }
  return at;
}

export const rootsOf = (live: ReadonlyMap<string, ProcessInstanceSnapshot>): string[] => [...new Set([...live.keys()].map((k) => rootOf(live, k)))];

/** The instances of a run. A suspended parent does not suspend its children. */
export const treeOf = (live: ReadonlyMap<string, ProcessInstanceSnapshot>, root: string): ProcessInstanceSnapshot[] =>
  [...live.values()].filter((i) => rootOf(live, i.processInstanceKey) === root);

/** Suspend everything that is live, and the children a run was only just starting. Returns what is live. */
export async function suspendAll(engine: HoldEngine, setSuspension: SetSuspension): Promise<Map<string, ProcessInstanceSnapshot>> {
  const all = new Map<string, ProcessInstanceSnapshot>();
  const done = new Set<string>();
  const ended = new Set<string>();
  for (let round = 0; round < 10; round++) {
    // Kept from round to round: a search may not show an instance whose state has just changed.
    for (const [key, i] of await liveInstances(engine)) all.set(key, i);
    const keys = [...new Set([...rootsOf(all), ...all.keys()])].filter((k) => !done.has(k));
    if (keys.length === 0) return new Map([...all].filter(([k]) => !ended.has(k)));
    for (const key of keys) {
      if (!(await setSuspension(key, "suspension"))) ended.add(key);
      done.add(key);
    }
  }
  throw new Error("the live runs could not be suspended: they keep starting new process instances");
}

/** Record a hold. The one a run already has is replaced. */
export async function recordHold(data: DataLayer, hold: RestoreHold): Promise<void> {
  const cols = Object.entries(hold);
  await serialTx(data.open(), (q) =>
    q.exec(
      `INSERT OR REPLACE INTO restore_holds (${cols.map(([c]) => c).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
      cols.map(([, v]) => v),
    ),
  );
}

/** The runs still waiting for the operator, oldest first. */
export async function openHolds(data: DataLayer): Promise<RestoreHold[]> {
  return await data.open().query<RestoreHold>("SELECT * FROM restore_holds WHERE resolution IS NULL ORDER BY held_at, root_key");
}

export async function openHold(data: DataLayer, rootKey: string): Promise<RestoreHold | undefined> {
  return (await openHolds(data)).find((h) => h.root_key === rootKey);
}

/** A held run as the API lists it. */
export interface HeldRun {
  processInstanceKey: string;
  processDefinitionId: string;
  /** The PR, issue or run it is about; null when the app has no record of it. */
  subject: string | null;
  reason: string;
  /** False: it can only be cancelled. */
  resumable: boolean;
  heldAt: string;
}

export async function heldRuns(data: DataLayer): Promise<HeldRun[]> {
  return (await openHolds(data)).map((h) => ({
    processInstanceKey: h.root_key,
    processDefinitionId: h.process_id,
    subject: h.row_key,
    reason: h.reason,
    resumable: h.resumable === 1,
    heldAt: h.held_at,
  }));
}

const instancesOf = (h: RestoreHold): string[] => {
  const keys: unknown = JSON.parse(h.instances);
  return Array.isArray(keys) ? keys.map(String) : [];
};

/** Keep every undecided run suspended, and hold a live run that has no hold: the engine's searches can be out of
 *  date, so the catch-up may have missed it. Runs while restore-pending is set, and once more before it ends. */
export async function enforceHolds(data: DataLayer, engine: HoldEngine, setSuspension: SetSuspension = engineSuspension): Promise<void> {
  const live = await liveInstances(engine);
  const known = new Set((await data.open().query<{ root_key: string }>("SELECT root_key FROM restore_holds")).map((r) => r.root_key));
  for (const root of rootsOf(live)) {
    if (known.has(root)) continue;
    const reason = "it was found live after the catch-up, so the app does not know what it lost: it can only be cancelled";
    await recordHold(data, { root_key: root, process_id: live.get(root)?.processDefinitionId ?? "", table_name: "", row_key: null, repo: null, lock_run_key: null, run_key: null, exclusive: 0, reason, resumable: 0, instances: "[]", held_at: new Date().toISOString() });
  }
  for (const { root_key: root } of await openHolds(data)) {
    // In turn with the operator's decision: a suspension sent beside a resume could land after it.
    await withHold(root, async () => {
      const hold = await openHold(data, root);
      if (hold === undefined) return;
      const keys = [...new Set([root, ...instancesOf(hold), ...treeOf(live, root).map((i) => i.processInstanceKey)])];
      await serialTx(data.open(), (q) => q.exec("UPDATE restore_holds SET instances = ? WHERE root_key = ?", [JSON.stringify(keys), root]));
      for (const key of keys) await setSuspension(key, "suspension");
    });
  }
}

/** End restore-pending. Returns why not, or null when it is over. */
export async function endRestore(data: DataLayer, engine: HoldEngine, setSuspension: SetSuspension = engineSuspension): Promise<string | null> {
  const db = data.open();
  if ((await db.query("SELECT 1 FROM app_restores WHERE ended_at IS NULL")).length === 0) return "no recovery is pending";
  if ((await db.query("SELECT 1 FROM app_restores WHERE caught_up_at IS NULL")).length > 0) return "the catch-up has not finished: restart the app";
  await enforceHolds(data, engine, setSuspension);
  const open = await openHolds(data);
  if (open.length > 0) return `${open.length} held run(s) are undecided: resume or cancel ${open.map((h) => h.root_key).join(", ")} first`;
  await serialTx(db, (q) => q.exec("UPDATE app_restores SET ended_at = ? WHERE ended_at IS NULL", [new Date().toISOString()]));
  return null;
}

export type ResolveResult = { ok: true } | { ok: false; status: 404 | 409; error: string };

const inTurn = new Map<string, Promise<unknown>>();
/** One resolution or maintenance pass of a run at a time. */
export async function withHold<T>(rootKey: string, fn: () => Promise<T>): Promise<T> {
  const before = inTurn.get(rootKey) ?? Promise.resolve();
  const mine = before.then(fn, fn);
  inTurn.set(rootKey, mine);
  try {
    return await mine;
  } finally {
    if (inTurn.get(rootKey) === mine) inTurn.delete(rootKey);
  }
}

async function settle(data: DataLayer, rootKey: string, resolution: "resumed" | "cancelled", by: string): Promise<void> {
  await serialTx(data.open(), (q) => q.exec("UPDATE restore_holds SET resolution = ?, resolved_by = ?, resolved_at = ? WHERE root_key = ?", [resolution, by, new Date().toISOString(), rootKey]));
}

/** Let a held run go on: its lock first, then the engine. The hold ends last, so a resume cut short can be
 *  repeated, and until then the run is suspended again. Call it in {@link withHold}. */
export async function resumeHeld(
  data: DataLayer,
  engine: HoldEngine,
  input: { rootKey: string; exclusive?: boolean; by: string },
  setSuspension: SetSuspension = engineSuspension,
): Promise<ResolveResult> {
  const hold = await openHold(data, input.rootKey);
  if (hold === undefined) return { ok: false, status: 404, error: "no held run with this process instance key" };
  if (hold.resumable !== 1) return { ok: false, status: 409, error: `this run cannot be resumed, only cancelled: ${hold.reason}` };
  const exclusive = input.exclusive === true;
  // The operator's request is never dropped: a run whose lock was not missing is checked and upgraded as well.
  const runKey = exclusive ? hold.run_key : hold.lock_run_key;
  if (exclusive && (runKey === null || hold.repo === null)) return { ok: false, status: 409, error: "this run takes no repo lock of its own, so it cannot be resumed as an exclusive one" };
  if (!(await setSuspension(input.rootKey, "suspension"))) return { ok: false, status: 409, error: "the engine no longer has this run: cancel it" };
  if (runKey !== null && hold.repo !== null) {
    const mode = exclusive || hold.exclusive === 1 ? "exclusive" : "shared";
    const other = await resumeRepoLock(data, { repo: hold.repo, runKey, mode, processKey: input.rootKey, now: new Date().toISOString() });
    if (other !== null) return { ok: false, status: 409, error: `${other} holds a lock on ${hold.repo} that excludes this run: resume it when that one has ended` };
  }
  const shown = treeOf(await liveInstances(engine), input.rootKey).map((i) => i.processInstanceKey);
  // A child the engine no longer has is over. One that already runs is no error.
  for (const key of new Set([...instancesOf(hold), ...shown, input.rootKey])) await setSuspension(key, "resumption");
  await settle(data, input.rootKey, "resumed", input.by);
  return { ok: true };
}

/** After the operator cancelled a held run: end its row, and its hold. Nothing starts its PR again but an explicit
 *  submission. */
export async function closeCancelledHold(data: DataLayer, hold: RestoreHold, by: string): Promise<void> {
  if (hold.table_name !== "") {
    const { keyField, onTerminated, activeStatuses } = trackingBindingFor(hold.table_name);
    const field = baseStatusFieldFor(hold.table_name);
    const active = activeStatuses ?? [];
    await serialTx(data.open(), async (q) => {
      await q.exec(`UPDATE "${hold.table_name}" SET "${field}" = ? WHERE "${keyField}" = ? AND "${field}" IN (${active.map(() => "?").join(", ")})`, [onTerminated?.set?.[field] ?? "abandoned", hold.root_key, ...active]);
      if (hold.table_name !== "pull_requests") return;
      await q.exec("UPDATE escalations SET status = 'stale' WHERE pr_key = ? AND status = 'open'", [hold.row_key]);
      await q.exec("INSERT OR IGNORE INTO restore_lost_prs (pr_key) VALUES (?)", [hold.row_key]);
    });
  }
  await settle(data, hold.root_key, "cancelled", by);
}
