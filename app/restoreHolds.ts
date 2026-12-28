// nano-workforce — the runs held after a restore (issue #2041).
//
// While restore-pending is set (app/restoreSwitch.ts), every run that was live is suspended on the engine, its
// children included, so no job is activated and no timer or message moves it. The lease of every job an agent
// already works on is revoked, which ends that agent. `restore_holds` has one row per run, with what the operator
// needs to decide and what a resume needs to do. The app's own rows keep their true status: nothing acts on them.
//
// The engine's reads can be out of date, so none of them proves on its own that a run is over or that no agent holds a
// job. Its answers to commands do: a suspension says whether the run is live, and a refused revocation that a job has no
// lease. The reads follow the journal of a partition in order, so once they show the effect of a command, they also show
// everything from before it. The app lists runs and jobs only after such a command.
//
// Only the operator ends a hold, by resuming or cancelling the run (operations/resolveRestoreHold.ts).
import { randomUUID } from "node:crypto";
import type { DataLayer, EngineClient, ProcessInstanceSnapshot } from "@nanobpm/urban";
import { emptySearchPageInfo, paginate, type SearchPageInfo, type SearchPageRequest } from "@nanobpm/urban/runtime";
import { engineFetch } from "./engineAuth.ts";
import { resolveEngineAddress } from "./enginePreflight.ts";
import { fetchFullVariableValue } from "./engineVariable.ts";
import { baseStatusFieldFor, trackingBindingFor } from "./instanceTracking.ts";
import { parsePr } from "./prParse.ts";
import { resumeRepoLock } from "./repoLockStore.ts";
import { serialTx } from "./serialTx.ts";
import { MERGE_PROCESS_ID, PROCESS_ID } from "./serviceConfig.ts";

export type SuspensionAction = "suspension" | "resumption";
/** Bring one instance into this state; no error when it is in it already. False when the engine has no live
 *  instance with this key. */
export type SetSuspension = (processInstanceKey: string, action: SuspensionAction) => Promise<boolean>;
export type HoldEngine = Pick<EngineClient, "searchProcessInstancesPage" | "searchVariablesPage">;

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

/** Wait until the engine's reads show everything from before this call, runs the backup cannot know included: write a
 *  marker, and wait until it can be read. With several partitions it only speaks for its own, and an engine without
 *  cluster variables has none (docs/recovery.md, "What the recovery guarantees"). */
export async function engineReadsCurrent(): Promise<void> {
  const name = `nwf_restore_read_${randomUUID()}`;
  const call = (method: string, path: string, body?: unknown) =>
    engineFetch(`${engineBase()}/cluster-variables/global${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10_000),
    });
  const created = await call("POST", "", { name, value: "1" });
  if (created.status === 404) return;
  if (!created.ok) throw new Error(`the engine did not take the read marker: HTTP ${created.status}`);
  for (let attempt = 0; attempt < 40; attempt++) {
    if (attempt > 0) await new Promise<void>((r) => setTimeout(r, 250));
    const res = await call("GET", `/${name}`);
    if (res.ok) {
      await call("DELETE", `/${name}`).catch(() => {}); // only tidies up
      return;
    }
    if (res.status !== 404) throw new Error(`the engine did not show the read marker: HTTP ${res.status}`);
  }
  throw new Error("the engine's reads are behind, so they may not show every live run: start the app again in a moment");
}

/** Wait until the engine's reads show the suspension. False when they show that the instance has ended. */
async function suspensionShown(key: string): Promise<boolean> {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (attempt > 0) await new Promise<void>((r) => setTimeout(r, 250));
    const res = await engineFetch(`${engineBase()}/process-instances/${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(10_000) });
    if (res.status === 404) continue; // not visible yet
    if (!res.ok) throw new Error(`the engine did not show process instance ${key}: HTTP ${res.status}`);
    const { state }: { state?: string } = await res.json();
    if (state === "SUSPENDED") return true;
    if (state === "COMPLETED" || state === "TERMINATED") return false;
  }
  throw new Error(`the engine's reads do not show the suspension of process instance ${key}: try again in a moment`);
}

/** Take the jobs of a suspended instance away from the agents that hold them. A suspension alone does not: the
 *  engine goes on renewing a lease, and the agent could still push. Without a lease the renewal is refused for
 *  good, so the worker stops the agent; the job is handed out again once the run is resumed. Every job is revoked:
 *  the engine does not record who holds one, so its search shows a job an agent works on without a worker. */
async function revokeLeases(key: string): Promise<void> {
  const search = async (page?: SearchPageRequest) => {
    const res = await engineFetch(`${engineBase()}/jobs/search`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ filter: { processInstanceKey: key, state: "CREATED" }, page }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`the engine did not list the jobs of process instance ${key}: HTTP ${res.status}`);
    const body: { items?: { jobKey: string }[]; page?: SearchPageInfo } = await res.json();
    return { items: body.items ?? [], page: body.page ?? emptySearchPageInfo() };
  };
  let leased: string[] = [];
  for await (const job of paginate(search, { limit: 1000 })) leased.push(job.jobKey);
  // An accepted revocation proves nothing yet: the lease ends at the engine's next expiry check, and an agent can still
  // renew it before that. The engine's refusal is the proof, because only a job without a lease is refused.
  for (let attempt = 0; attempt < 40 && leased.length > 0; attempt++) {
    if (attempt > 0) await new Promise<void>((r) => setTimeout(r, 250));
    const accepted: string[] = [];
    for (const job of leased) {
      const revoked = await engineFetch(`${engineBase()}/jobs/${encodeURIComponent(job)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ changeset: { timeout: 0 } }),
        signal: AbortSignal.timeout(10_000),
      });
      if (revoked.ok) accepted.push(job);
      // Refused: the job has ended, or has no lease.
      else if (![400, 404, 409].includes(revoked.status)) throw new Error(`the engine did not revoke the lease of job ${job}: HTTP ${revoked.status}`);
    }
    leased = accepted;
  }
  if (leased.length > 0) throw new Error(`the engine still lets an agent hold job ${leased[0]} of process instance ${key}: try again in a moment`);
}

/** The engine's own suspend and resume, which the urban client does not expose. A suspension also revokes the
 *  leases of the instance's jobs. */
export const engineSuspension: SetSuspension = async (key, action) => {
  const res = await engineFetch(`${engineBase()}/process-instances/${encodeURIComponent(key)}/${action}`, { method: "POST", signal: AbortSignal.timeout(10_000) });
  if (res.status === 404) return false;
  // Refused because of the state it is in: already suspended, or already running. Our own reads of that state
  // can be out of date, so this answer is what counts.
  if (!res.ok && res.status !== 409) throw new Error(`the engine refused the ${action} of process instance ${key}: HTTP ${res.status}`);
  if (action === "suspension") {
    if (!(await suspensionShown(key))) return false;
    await revokeLeases(key);
  }
  return true;
};

export async function searchInstances(engine: HoldEngine, filter: Record<string, unknown>): Promise<ProcessInstanceSnapshot[]> {
  const out: ProcessInstanceSnapshot[] = [];
  for await (const i of paginate((page) => engine.searchProcessInstancesPage({ filter, ...(page ? { page } : {}) }))) out.push(i);
  return out;
}

/** The instance's own (process-scope) variables, with clipped values read in full. */
export async function processVariables(engine: HoldEngine, key: string, fullVariable: (variableKey: string) => Promise<string | undefined> = fetchFullVariableValue): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const filter = { processInstanceKey: key, scopeKey: key };
  for await (const v of paginate((page) => engine.searchVariablesPage({ filter, ...(page ? { page } : {}) }))) {
    const raw = v.isTruncated ? await fullVariable(v.variableKey) : v.value;
    // Going on with half of what the run knows would be worse than stopping here.
    if (raw === undefined) throw new Error(`could not read the variable ${v.name} of process instance ${key}`);
    try {
      out[v.name] = JSON.parse(raw);
    } catch {
      out[v.name] = raw;
    }
  }
  return out;
}

/** The PR a feature run delivered. `record-feature` returns a PR it recovered itself as `prKey`. */
export const deliveredPr = (vars: Record<string, unknown>): ReturnType<typeof parsePr> => parsePr(vars.prKey) ?? parsePr(vars.pr);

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

/** Suspend everything that is live, and the children a run was only just starting. Returns what is live. `known` are
 *  runs that may be live although the search does not show them: they are suspended by key all the same. */
export async function suspendAll(engine: HoldEngine, setSuspension: SetSuspension, known: readonly string[] = []): Promise<Map<string, ProcessInstanceSnapshot>> {
  const all = new Map<string, ProcessInstanceSnapshot>();
  const done = new Set<string>();
  const ended = new Set<string>();
  for (let round = 0; round < 10; round++) {
    // Kept from round to round: a search may not show an instance whose state has just changed.
    for (const [key, i] of await liveInstances(engine)) all.set(key, i);
    const keys = [...new Set([...rootsOf(all), ...all.keys(), ...known])].filter((k) => !done.has(k));
    if (keys.length === 0) {
      const unseen = [...done].find((k) => !ended.has(k) && !all.has(k));
      if (unseen !== undefined) throw new Error(`process instance ${unseen} is live, but the engine's searches do not show it: start the app again in a moment`);
      return new Map([...all].filter(([k]) => !ended.has(k)));
    }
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

/** The PR that a run found after the catch-up works on, or delivered without a run of its own. Cancelling the run puts
 *  it on the lost list. */
async function prOfFoundRun(data: DataLayer, engine: HoldEngine, processId: string, key: string): Promise<string | null> {
  const drivesPr = processId === PROCESS_ID || processId === MERGE_PROCESS_ID;
  if (!drivesPr && processId !== "feature") return null;
  const pr = deliveredPr(await processVariables(engine, key))?.prKey ?? null;
  if (pr === null || drivesPr) return pr;
  return (await data.open().query("SELECT 1 FROM pull_requests WHERE pr_key = ? COLLATE NOCASE", [pr])).length > 0 ? null : pr;
}

/** Keep every undecided run suspended, and hold a live run that has no hold: the engine's searches can be out of
 *  date, so the catch-up may have missed it. Runs while restore-pending is set, and once more before it ends. */
export async function enforceHolds(data: DataLayer, engine: HoldEngine, setSuspension: SetSuspension = engineSuspension): Promise<void> {
  const live = await liveInstances(engine);
  const known = new Set((await data.open().query<{ root_key: string }>("SELECT root_key FROM restore_holds")).map((r) => r.root_key));
  for (const root of rootsOf(live)) {
    if (known.has(root)) continue;
    const reason = "it was found live after the catch-up, so the app does not know what it lost: it can only be cancelled";
    const processId = live.get(root)?.processDefinitionId ?? "";
    // Suspended first, so that its variables are up to date. Cut short here, the next pass finds it again.
    await setSuspension(root, "suspension");
    const pr = await prOfFoundRun(data, engine, processId, root);
    await recordHold(data, { root_key: root, process_id: processId, table_name: "", row_key: pr, repo: null, lock_run_key: null, run_key: null, exclusive: 0, reason, resumable: 0, instances: "[]", held_at: new Date().toISOString() });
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
      // The PR of another run (its merge loop, say) is not lost, and its questions are not this run's.
      if ((await q.query("SELECT 1 FROM pull_requests WHERE pr_key = ? AND process_key != ?", [hold.row_key, hold.root_key])).length > 0) return;
      await q.exec("UPDATE escalations SET status = 'stale' WHERE pr_key = ? AND status = 'open'", [hold.row_key]);
      await q.exec("INSERT OR IGNORE INTO restore_lost_prs (pr_key) VALUES (?)", [hold.row_key]);
    });
  } else if (hold.row_key !== null) {
    await serialTx(data.open(), (q) => q.exec("INSERT OR IGNORE INTO restore_lost_prs (pr_key) VALUES (?)", [hold.row_key]));
  }
  await settle(data, hold.root_key, "cancelled", by);
}
