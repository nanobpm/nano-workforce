// nano-workforce — the held state of a run after a restore (issue #2041).
//
// The catch-up (app/restoreCatchUp.ts) rebuilds only what the engine states plainly. Every other run is HELD:
//   - on the engine, the run's root instance and all its children are suspended, so no job is activated and no
//     timer or message moves it. The lease of every job an agent already works on is revoked, which ends that
//     agent, and its cancel check says `abandoned` (app/abandon.ts);
//   - in the database, each of its rows says `held`. No poller selects that status, and a trigger (migration
//     306) ignores any other status written over it, so a late poller or worker cannot move it either;
//   - in `restore_holds`, the reason and what a resume needs. While the hold of a live run is open, no new lock
//     is granted in its repository (`regrant`, app/repoLockStore.ts): its own lock may be the missing one.
//
// A protection ends only on positive evidence. The engine's searches can be out of date, so an instance that is
// missing from one is neither ended nor resumed: a hold is dropped only when the engine says the run has ended
// ({@link endedInstances}), and a resume goes by the instances recorded before they were suspended.
// Only the operator ends a hold, by resuming or cancelling the run (operations/resolveRestoreHold.ts).
import type { DataLayer, EngineClient, ProcessInstanceSnapshot } from "@nanobpm/urban";
import { paginate } from "@nanobpm/urban/runtime";
import { engineFetch } from "./engineAuth.ts";
import { resolveEngineAddress } from "./enginePreflight.ts";
import { baseStatusFieldFor, engineBackedBindings, trackingBindingFor } from "./instanceTracking.ts";
import { resumeRepoLock } from "./repoLockStore.ts";
import { serialTx } from "./serialTx.ts";

export const HELD_STATUS = "held";

export type SuspensionAction = "suspension" | "resumption";
/** Bring one instance into this state; no error when it is in it already. False when the engine has no live
 *  instance with this key. */
export type SetSuspension = (processInstanceKey: string, action: SuspensionAction) => Promise<boolean>;
export type HoldEngine = Pick<EngineClient, "searchProcessInstancesPage">;

export interface RestoreHold {
  hold_id: number;
  root_key: string;
  process_key: string;
  process_id: string;
  table_name: string;
  row_key: string | null;
  repo: string | null;
  live: number;
  lock_run_key: string | null;
  run_key: string | null;
  exclusive: number;
  reason: string;
  resume_status: string | null;
  state: "open" | "resuming" | "resolved";
  resolution: string | null;
  resolved_by: string | null;
  held_at: string;
  resolved_at: string | null;
}

export type NewHold = Omit<RestoreHold, "hold_id" | "state" | "resolution" | "resolved_by" | "resolved_at">;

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

/** Which of these instances the engine positively reports as ended. An instance it does not show is not among
 *  them: the search may be out of date. The opposite is not possible, because an ended instance stays ended. */
export async function endedInstances(engine: HoldEngine, keys: readonly string[]): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  const found = await searchInstances(engine, { processInstanceKeys: [...keys] });
  return new Set(found.filter((i) => i.state !== undefined && ENDED_STATES.has(i.state)).map((i) => i.processInstanceKey));
}
const ENDED_STATES: ReadonlySet<string> = new Set(["COMPLETED", "TERMINATED", "CANCELED"]);

/** The instances recorded as suspended for the hold of `root`. */
async function recordedInstances(data: DataLayer, root: string): Promise<string[]> {
  return (await data.open().query<{ process_key: string }>("SELECT process_key FROM restore_held_instances WHERE root_key = ?", [root])).map((r) => r.process_key);
}

async function recordInstances(data: DataLayer, root: string, keys: readonly string[]): Promise<void> {
  const at = new Date().toISOString();
  await serialTx(data.open(), async (q) => {
    for (const key of keys) {
      await q.exec("INSERT INTO restore_held_instances (process_key, root_key, recorded_at) VALUES (?, ?, ?) ON CONFLICT (process_key) DO UPDATE SET root_key = excluded.root_key", [key, root, at]);
    }
  });
}

/** Suspend these instances of the run `root`, after recording them. */
async function suspendInstances(data: DataLayer, setSuspension: SetSuspension, root: string, keys: readonly string[]): Promise<void> {
  await recordInstances(data, root, keys);
  for (const key of keys) await setSuspension(key, "suspension");
}

/** An instance recorded as suspended that the engine still has but `live` does not show, or null. The engine may
 *  refuse the command for an instance that has ended as well, so one it reports as ended is not asked about. */
export async function unseenHeldInstance(data: DataLayer, engine: HoldEngine, setSuspension: SetSuspension, live: ReadonlyMap<string, unknown>): Promise<string | null> {
  const recorded = await data.open().query<{ process_key: string }>("SELECT process_key FROM restore_held_instances");
  const unseen = recorded.map((r) => r.process_key).filter((k) => !live.has(k));
  const ended = await endedInstances(engine, unseen);
  for (const key of unseen) if (!ended.has(key) && (await setSuspension(key, "suspension"))) return key;
  return null;
}

/** Suspend these instances, which no search shows, and return those the engine did not disown. They stay recorded,
 *  for the next catch-up to hold, until {@link forgetInstances}. */
export async function suspendUnseen(data: DataLayer, setSuspension: SetSuspension, keys: readonly string[]): Promise<string[]> {
  const known: string[] = [];
  for (const key of keys) {
    await recordInstances(data, key, [key]);
    if (await setSuspension(key, "suspension")) known.push(key);
    else await forgetInstances(data, [key]);
  }
  return known;
}

export async function forgetInstances(data: DataLayer, keys: readonly string[]): Promise<void> {
  await serialTx(data.open(), async (q) => {
    for (const key of keys) await q.exec("DELETE FROM restore_held_instances WHERE process_key = ?", [key]);
  });
}

export function rootOf(live: ReadonlyMap<string, ProcessInstanceSnapshot>, key: string): string {
  let at = key;
  const seen = new Set<string>();
  while (!seen.has(at)) {
    seen.add(at);
    const parent = live.get(at)?.parentProcessInstanceKey;
    if (!parent || !live.has(parent)) break;
    at = parent;
  }
  return at;
}

/** The instances of a run, its root first. A suspended parent does not suspend its children. */
export function treeOf(live: ReadonlyMap<string, ProcessInstanceSnapshot>, root: string): ProcessInstanceSnapshot[] {
  return [...live.values()].filter((i) => rootOf(live, i.processInstanceKey) === root).sort((a, b) => Number(b.processInstanceKey === root) - Number(a.processInstanceKey === root));
}

/** Suspend whole runs, and the children one of them was only just starting. Each root gets the command whatever a
 *  search says about it, and the engine's answer to a command counts, not a search that still shows ACTIVE. */
export async function suspendRuns(data: DataLayer, engine: HoldEngine, setSuspension: SetSuspension, roots: ReadonlySet<string>): Promise<void> {
  const done = new Set<string>();
  for (let round = 0; round < 10; round++) {
    const live = await liveInstances(engine);
    let sent = 0;
    for (const root of roots) {
      const tree = treeOf(live, root);
      const keys = [...new Set([...(round === 0 ? [root] : []), ...tree.map((i) => i.processInstanceKey)])].filter((k) => !done.has(k));
      if (keys.length === 0) continue;
      await suspendInstances(data, setSuspension, root, keys);
      for (const k of keys) done.add(k);
      sent += keys.length;
    }
    if (sent === 0) return;
  }
  throw new Error("a held run could not be suspended: it keeps starting new process instances");
}

/** Record a hold and set the row it covers to `held`. Repeatable: an existing hold is replaced. */
export async function recordHold(data: DataLayer, hold: NewHold): Promise<void> {
  const cols = Object.entries(hold);
  await serialTx(data.open(), async (q) => {
    await q.exec(
      `INSERT INTO restore_holds (${cols.map(([c]) => c).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})
       ON CONFLICT (process_key, table_name) DO UPDATE SET ${cols.map(([c]) => `${c} = excluded.${c}`).join(", ")},
         state = 'open', resolution = NULL, resolved_by = NULL, resolved_at = NULL`,
      cols.map(([, v]) => v),
    );
    if (hold.table_name === "") return;
    const { keyField } = trackingBindingFor(hold.table_name);
    await q.exec(`UPDATE "${hold.table_name}" SET "${baseStatusFieldFor(hold.table_name)}" = '${HELD_STATUS}' WHERE "${keyField}" = ?`, [hold.process_key]);
  });
}

/** The holds still waiting for the operator, one entry per row. */
export async function openHolds(data: DataLayer, rootKey?: string): Promise<RestoreHold[]> {
  return await data
    .open()
    .query<RestoreHold>(`SELECT * FROM restore_holds WHERE state != 'resolved' ${rootKey === undefined ? "" : "AND root_key = ?"} ORDER BY hold_id`, rootKey === undefined ? [] : [rootKey]);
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
  const runs = new Map<string, HeldRun>();
  for (const h of await openHolds(data)) {
    const resumable = h.live === 1 && h.resume_status !== null;
    const run = runs.get(h.root_key);
    if (run) {
      run.resumable &&= resumable;
      run.subject ??= h.row_key;
    } else runs.set(h.root_key, { processInstanceKey: h.root_key, processDefinitionId: h.process_id, subject: h.row_key, reason: h.reason, resumable, heldAt: h.held_at });
  }
  return [...runs.values()];
}

type Writer = Parameters<Parameters<ReturnType<DataLayer["open"]>["tx"]>[0]>[0];

/** Every write of a hold goes through {@link serialTx}: on its own it could join another handler's open
 *  transaction and be rolled back with it, after the engine has already acted on it. */
async function settle(q: Writer, rootKey: string, resolution: string, by: string | null, at: string): Promise<void> {
  await q.exec("DELETE FROM restore_held_instances WHERE root_key = ?", [rootKey]);
  await q.exec("UPDATE restore_holds SET state = 'resolved', resolution = ?, resolved_by = ?, resolved_at = ? WHERE root_key = ? AND state != 'resolved'", [resolution, by, at, rootKey]);
}

/** The engine says the held run `rootKey` has ended. Instance tracking settles the rows of a terminated instance.
 *  Any other row that is still held would be stuck, because how its run ended is not known here: its hold stays,
 *  and can only be cancelled. `resumed`: a resume has just given the rows their status back. */
async function endHeld(data: DataLayer, engine: HoldEngine, rootKey: string, by: string | null, resumed = false): Promise<void> {
  const holds = await openHolds(data, rootKey);
  const states = new Map((await searchInstances(engine, { processInstanceKeys: [...new Set(holds.map((h) => h.process_key))] })).map((i) => [i.processInstanceKey, i.state]));
  await serialTx(data.open(), async (q) => {
    const stuck: RestoreHold[] = [];
    for (const h of holds) {
      const state = states.get(h.process_key);
      if (h.table_name === "" || state === "TERMINATED") continue;
      const field = baseStatusFieldFor(h.table_name);
      const { keyField } = trackingBindingFor(h.table_name);
      const again = resumed ? h.resume_status : HELD_STATUS;
      const res = await q.exec(`UPDATE "${h.table_name}" SET "${field}" = '${HELD_STATUS}' WHERE "${keyField}" = ? AND "${field}" IN ('${HELD_STATUS}', ?)`, [h.process_key, again]);
      if (res.changed > 0) stuck.push(h);
    }
    if (stuck.length === 0) return await settle(q, rootKey, "ended", by, new Date().toISOString());
    await q.exec("DELETE FROM restore_held_instances WHERE root_key = ?", [rootKey]);
    for (const h of stuck) {
      await q.exec("UPDATE restore_holds SET state = 'open', live = 0, repo = NULL, lock_run_key = NULL, resume_status = NULL, reason = ? WHERE hold_id = ?", [
        "it ended on the engine while it was held, and how it ended is not known: check its result, then cancel it",
        h.hold_id,
      ]);
    }
    const kept = stuck.map((h) => h.hold_id);
    await q.exec(`UPDATE restore_holds SET state = 'resolved', resolution = 'ended', resolved_at = ? WHERE root_key = ? AND state != 'resolved' AND hold_id NOT IN (${kept.map(() => "?").join(", ")})`, [new Date().toISOString(), rootKey, ...kept]);
  });
}

/** Before a new catch-up: the holds of an older one are worked out again from the engine. Holds are not the
 *  truth after a second restore, the engine's suspension is. The suspended instances stay recorded. */
export async function supersedeHolds(data: DataLayer, at: string): Promise<void> {
  await serialTx(data.open(), (q) => q.exec("UPDATE restore_holds SET state = 'resolved', resolution = 'superseded', resolved_at = ? WHERE state != 'resolved'", [at]));
}

/** Poll pass: keep held runs suspended, and end the hold of a run that the engine says has ended
 *  ({@link endHeld}). A run it does not show stays held. */
export async function maintainRestoreHolds(data: DataLayer, engine: HoldEngine, setSuspension: SetSuspension = engineSuspension): Promise<void> {
  const holds = (await openHolds(data)).filter((h) => h.live === 1);
  if (holds.length === 0) return;
  const live = await liveInstances(engine);
  for (const root of new Set(holds.map((h) => h.root_key))) {
    // In turn with the operator's decision: a suspension sent beside a resume could land after it, and nothing
    // would ever end it.
    await withHold(root, async () => {
      const now = (await openHolds(data, root)).filter((h) => h.live === 1);
      if (now.length === 0) return;
      if (!live.has(root) && (await endedInstances(engine, [root])).has(root)) {
        return await endHeld(data, engine, root, null);
      }
      if (now.some((h) => h.state !== "open")) return; // a resume cut short: the operator completes it
      const mine = new Set([...treeOf(live, root).map((i) => i.processInstanceKey), ...(await recordedInstances(data, root))]);
      // All of them, whatever a search says: an earlier one may have missed a job that an agent still holds.
      const ended = await endedInstances(engine, [...mine].filter((k) => !live.has(k)));
      await suspendInstances(data, setSuspension, root, [...mine].filter((k) => !ended.has(k)));
    });
  }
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

/** Let a held run go on. Its lock and its row's status come first, then the engine: a run is never active
 *  without them. Every instance recorded as suspended is resumed, whether a search shows it or not, and the hold
 *  stays until each one is resumed or known to have ended. A resume cut short is completed by the next one, which
 *  asks for every instance again: one that already runs is no error (see {@link SetSuspension}). Call it in
 *  {@link withHold}. */
export async function resumeHeld(
  data: DataLayer,
  engine: HoldEngine,
  input: { rootKey: string; exclusive?: boolean; by: string },
  setSuspension: SetSuspension = engineSuspension,
): Promise<ResolveResult> {
  const holds = await openHolds(data, input.rootKey);
  if (holds.length === 0) return { ok: false, status: 404, error: "no held run with this process instance key" };
  const stuck = holds.find((h) => h.live === 0 || h.resume_status === null);
  if (stuck) return { ok: false, status: 409, error: `this run cannot be resumed, only cancelled: ${stuck.reason}` };
  const over: ResolveResult = { ok: false, status: 409, error: "this run has already ended: if it is still listed, cancel it" };
  if ((await endedInstances(engine, [input.rootKey])).has(input.rootKey)) {
    await endHeld(data, engine, input.rootKey, input.by);
    return over;
  }
  const now = new Date().toISOString();
  // The operator's request is never dropped: a run whose lock was not missing is checked and upgraded as well.
  if (input.exclusive === true && !holds.some((h) => h.run_key !== null && h.repo !== null && h.repo !== "*")) {
    return { ok: false, status: 409, error: "this run takes no repo lock of its own, so it cannot be resumed as an exclusive one" };
  }
  for (const h of holds) {
    const runKey = input.exclusive === true ? h.run_key : h.lock_run_key;
    if (runKey === null || h.repo === null) continue;
    const mode = input.exclusive === true || h.exclusive === 1 ? "exclusive" : "shared";
    const other = await resumeRepoLock(data, { repo: h.repo, runKey, mode, processKey: h.process_key, now });
    if (other !== null) return { ok: false, status: 409, error: `${other} holds a lock on ${h.repo} that excludes this run: resume it when that one has ended` };
  }
  await serialTx(data.open(), async (q) => {
    await q.exec("UPDATE restore_holds SET state = 'resuming' WHERE root_key = ? AND state = 'open'", [input.rootKey]);
    for (const h of holds) {
      if (h.table_name === "") continue;
      const field = baseStatusFieldFor(h.table_name);
      await q.exec(`UPDATE "${h.table_name}" SET "${field}" = ? WHERE "${trackingBindingFor(h.table_name).keyField}" = ? AND "${field}" = '${HELD_STATUS}'`, [h.resume_status, h.process_key]);
    }
  });
  const shown = treeOf(await liveInstances(engine), input.rootKey).map((i) => i.processInstanceKey);
  const missing: string[] = [];
  for (const key of new Set([input.rootKey, ...shown, ...(await recordedInstances(data, input.rootKey))])) if (!(await setSuspension(key, "resumption"))) missing.push(key);
  const ended = await endedInstances(engine, missing);
  if (ended.has(input.rootKey)) {
    // After an earlier try that got further, the run may have gone on and its workers have recorded its end.
    await endHeld(data, engine, input.rootKey, input.by, holds.every((h) => h.state === "open"));
    return over;
  }
  const unknown = missing.filter((k) => !ended.has(k));
  if (unknown.length > 0) return { ok: false, status: 409, error: `the engine did not confirm that process instance ${unknown.join(", ")} goes on: the run stays on the list, resume it again or cancel it` };
  await serialTx(data.open(), (q) => settle(q, input.rootKey, "resumed", input.by, now));
  return { ok: true };
}

/** After the operator cancelled a held run: close its hold. A run whose instance had already ended (`gone`: since
 *  it was held) leaves nothing for instance tracking to see, so its rows get their terminated status here. */
export async function closeCancelledHold(data: DataLayer, rootKey: string, by: string, gone = false): Promise<void> {
  const holds = await openHolds(data, rootKey);
  await serialTx(data.open(), async (q) => {
    for (const h of holds) {
      if ((h.live === 1 && !gone) || h.table_name === "") continue;
      const { keyField, onTerminated } = trackingBindingFor(h.table_name);
      const status = onTerminated?.set?.[baseStatusFieldFor(h.table_name)] ?? "abandoned";
      // The trigger lets only a terminal status past an open hold; `reviewed` (conformance) is none.
      await q.exec("UPDATE restore_holds SET state = 'resuming' WHERE hold_id = ?", [h.hold_id]);
      await q.exec(`UPDATE "${h.table_name}" SET "${baseStatusFieldFor(h.table_name)}" = ? WHERE "${keyField}" = ?`, [status, h.process_key]);
      if (h.table_name === "pull_requests") await q.exec("UPDATE escalations SET status = 'stale' WHERE pr_key = ? AND status = 'open'", [h.row_key]);
    }
    await settle(q, rootKey, "cancelled", by, new Date().toISOString());
  });
}

/** The tables whose rows a hold covers. `delivery_units` is a projection its triggers keep. */
export const heldTables = (): string[] =>
  engineBackedBindings()
    .map((b) => b.table)
    .filter((t) => t !== "delivery_units");
