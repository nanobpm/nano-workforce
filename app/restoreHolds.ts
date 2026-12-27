// nano-workforce — the held state of a run after a restore (issue #2041).
//
// The catch-up (app/restoreCatchUp.ts) rebuilds only what the engine states plainly. Every other run is HELD:
//   - on the engine, the run's root instance and all its children are suspended, so no job is activated and no
//     timer or message moves it;
//   - in the database, each of its rows says `held`. No poller selects that status, and a trigger (migration
//     304) ignores any other status written over it, so a late poller or worker cannot move it either;
//   - in `restore_holds`, the reason and what a resume needs. While the hold of a live run is open, no new lock
//     is granted in its repository (`regrant`, app/repoLockStore.ts): its own lock may be the missing one.
// Only the operator ends a hold, by resuming or cancelling the run (operations/resolveRestoreHold.ts).
import type { DataLayer, EngineClient, ProcessInstanceSnapshot } from "@nanobpm/urban";
import { paginate } from "@nanobpm/urban/runtime";
import { engineFetch } from "./engineAuth.ts";
import { resolveEngineAddress } from "./enginePreflight.ts";
import { baseStatusFieldFor, engineBackedBindings, trackingBindingFor } from "./instanceTracking.ts";
import { resumeRepoLock } from "./repoLockStore.ts";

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

/** The engine's own suspend and resume, which the urban client does not expose. */
export const engineSuspension: SetSuspension = async (key, action) => {
  const base = resolveEngineAddress().restAddress.replace(/\/+$/, "");
  const res = await engineFetch(`${base}/process-instances/${encodeURIComponent(key)}/${action}`, { method: "POST", signal: AbortSignal.timeout(10_000) });
  if (res.status === 404) return false;
  // Refused because of the state it is in: already suspended, or already running. Our own reads of that state
  // can be out of date, so this answer is what counts.
  if (res.status === 409) return true;
  if (!res.ok) throw new Error(`the engine refused the ${action} of process instance ${key}: HTTP ${res.status}`);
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

/** Suspend whole runs, and the children one of them was only just starting. */
export async function suspendRuns(engine: HoldEngine, setSuspension: SetSuspension, roots: ReadonlySet<string>): Promise<void> {
  for (let round = 0; round < 10; round++) {
    const live = await liveInstances(engine);
    const running = [...live.values()].filter((i) => i.state === "ACTIVE" && roots.has(rootOf(live, i.processInstanceKey)));
    if (running.length === 0) return;
    running.sort((a, b) => Number(roots.has(b.processInstanceKey)) - Number(roots.has(a.processInstanceKey)));
    for (const i of running) await setSuspension(i.processInstanceKey, "suspension");
  }
  throw new Error("a held run could not be suspended: it keeps starting new process instances");
}

/** Record a hold and set the row it covers to `held`. Repeatable: an existing hold is replaced. */
export async function recordHold(data: DataLayer, hold: NewHold): Promise<void> {
  const cols = Object.entries(hold);
  await data.open().exec(
    `INSERT INTO restore_holds (${cols.map(([c]) => c).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})
     ON CONFLICT (process_key, table_name) DO UPDATE SET ${cols.map(([c]) => `${c} = excluded.${c}`).join(", ")},
       state = 'open', resolution = NULL, resolved_by = NULL, resolved_at = NULL`,
    cols.map(([, v]) => v),
  );
  if (hold.table_name === "") return;
  const { keyField } = trackingBindingFor(hold.table_name);
  await data.open().exec(`UPDATE "${hold.table_name}" SET "${baseStatusFieldFor(hold.table_name)}" = '${HELD_STATUS}' WHERE "${keyField}" = ?`, [hold.process_key]);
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

async function settle(data: DataLayer, rootKey: string, resolution: string, by: string | null, at: string): Promise<void> {
  await data.open().exec("UPDATE restore_holds SET state = 'resolved', resolution = ?, resolved_by = ?, resolved_at = ? WHERE root_key = ? AND state != 'resolved'", [resolution, by, at, rootKey]);
}

/** Before a new catch-up: the holds of an older one are worked out again from the engine. Holds are not the
 *  truth after a second restore, the engine's suspension is. */
export async function supersedeHolds(data: DataLayer, at: string): Promise<void> {
  await data.open().exec("UPDATE restore_holds SET state = 'resolved', resolution = 'superseded', resolved_at = ? WHERE state != 'resolved'", [at]);
}

/** Poll pass: keep held runs suspended, and drop the hold of a run that was cancelled some other way. */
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
      if (!live.has(root)) return await settle(data, root, "ended", null, new Date().toISOString());
      if (now.some((h) => h.state !== "open")) return; // a resume cut short: the operator completes it
      for (const i of treeOf(live, root)) if (i.state === "ACTIVE") await setSuspension(i.processInstanceKey, "suspension");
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
 *  without them. A resume cut short is completed by the next one, which asks for every instance again: one that
 *  already runs is no error (see {@link SetSuspension}). Call it in {@link withHold}. */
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
  const now = new Date().toISOString();
  for (const h of holds) {
    if (h.lock_run_key === null || h.repo === null) continue;
    const mode = input.exclusive === true || h.exclusive === 1 ? "exclusive" : "shared";
    const other = await resumeRepoLock(data, { repo: h.repo, runKey: h.lock_run_key, mode, processKey: h.process_key, now });
    if (other !== null) return { ok: false, status: 409, error: `${other} holds a lock on ${h.repo} that excludes this run: resume it when that one has ended` };
  }
  await data.open().exec("UPDATE restore_holds SET state = 'resuming' WHERE root_key = ? AND state = 'open'", [input.rootKey]);
  for (const h of holds) {
    if (h.table_name === "") continue;
    const field = baseStatusFieldFor(h.table_name);
    await data
      .open()
      .exec(`UPDATE "${h.table_name}" SET "${field}" = ? WHERE "${trackingBindingFor(h.table_name).keyField}" = ? AND "${field}" = '${HELD_STATUS}'`, [h.resume_status, h.process_key]);
  }
  for (const i of treeOf(await liveInstances(engine), input.rootKey)) await setSuspension(i.processInstanceKey, "resumption");
  await settle(data, input.rootKey, "resumed", input.by, now);
  return { ok: true };
}

/** After the operator cancelled a held run: close its hold. A run whose instance had already ended leaves
 *  nothing for instance tracking to see, so its rows get their terminated status here. */
export async function closeCancelledHold(data: DataLayer, rootKey: string, by: string): Promise<void> {
  const db = data.open();
  for (const h of await openHolds(data, rootKey)) {
    if (h.live === 1 || h.table_name === "") continue;
    const { keyField, onTerminated } = trackingBindingFor(h.table_name);
    const status = onTerminated?.set?.[baseStatusFieldFor(h.table_name)] ?? "abandoned";
    // The trigger lets only a terminal status past an open hold; `reviewed` (conformance) is none.
    await db.exec("UPDATE restore_holds SET state = 'resuming' WHERE hold_id = ?", [h.hold_id]);
    await db.exec(`UPDATE "${h.table_name}" SET "${baseStatusFieldFor(h.table_name)}" = ? WHERE "${keyField}" = ?`, [status, h.process_key]);
    if (h.table_name === "pull_requests") await db.exec("UPDATE escalations SET status = 'stale' WHERE pr_key = ? AND status = 'open'", [h.row_key]);
  }
  await settle(data, rootKey, "cancelled", by, new Date().toISOString());
}

/** The tables whose rows a hold covers. `delivery_units` is a projection its triggers keep. */
export const heldTables = (): string[] =>
  engineBackedBindings()
    .map((b) => b.table)
    .filter((t) => t !== "delivery_units");
