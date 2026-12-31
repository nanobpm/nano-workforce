// The per-repo limit on PRs in flight (issue #2052), set by the merge protocol's `prLimit`.
//
// A start that will open a PR (a feature run, a plan wave, a graph feature step) asks for a slot at the
// `pr-slot-gate` process BEFORE it takes the repo lock. Over the limit it is held until a PR merges or closes.
// Held starts go by priority, then by age (issue #2053). Only starts ask: fixes, reviews and merges of open PRs never pass the gate.
//
// In use = the active tracked PRs + the granted starts whose PR is not tracked yet + the opened plan
// slices not tracked yet. An optional second limit holds starts while too many CI runs are queued; when
// that count cannot be read, only the PR limit applies.
import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { effectiveDeliveryRunStatus } from "./deliveryGraphRun.ts";
import { fetchQueuedCiRuns } from "./github.ts";
import { activeStatusesFor, trackingTargetFor } from "./instanceTracking.ts";
import { loadMergeProtocolChecked, type PrLimit } from "./mergeProtocol.ts";
import { agedPriority, DEFAULT_PRIORITY } from "./priority.ts";
import { graphRunKeyOfLock, normaliseRepo, planKeyOfLockRunKey } from "./repoLockStore.ts";
import { serialTx } from "./serialTx.ts";

/** Wakes a held start (`resources/processes/pr-slot-gate.bpmn`), correlated on its slot key. */
export const PR_SLOT_GRANTED_MESSAGE = "pr-slot-granted";
/** How long a finished feature run keeps its slot while its PR is being submitted. */
const HANDOFF_MS = 2 * 60_000;

export interface PrSlotRow {
  repo: string;
  run_key: string;
  state: string;
  want: number;
  granted: number;
  reason: string | null;
  process_key: string | null;
  lock_seen: number;
  started_by: string | null;
  requested_at: string;
  updated_at: string;
}

/** A held start with its run's priority, and that priority raised by the time it has waited. */
export interface HeldPrSlot extends PrSlotRow {
  priority: number;
  effectivePriority: number;
}

interface SlotTx {
  query(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]>;
  exec(sql: string, params?: unknown[]): Promise<unknown>;
}

export interface HeldSlot {
  runKey: string;
  want: number;
  /** This run already holds the repo lock, so work queued on that lock can't finish before it does. */
  holdsLock: boolean;
}

export interface SlotUse {
  /** The run or PR key. */
  key: string;
  count: number;
  /** Queued on the repo lock. */
  lockQueued: boolean;
}

export interface SlotDecision {
  runKey: string;
  /** PRs it may open now; 0 = held. */
  grant: number;
  reason: string | null;
}

/** Pure: decide every held start, in the given order. A start that can't go blocks the ones behind it. The one
 *  exception avoids a deadlock: a run that holds the repo lock neither counts nor waits behind work that
 *  is itself queued on that lock. `queuedCi` null = unreadable, so only the PR limit applies. */
export function planSlots(held: readonly HeldSlot[], used: readonly SlotUse[], limit: PrLimit, queuedCi: number | null): SlotDecision[] {
  const total = (rows: readonly SlotUse[]): number => rows.reduce((n, r) => n + r.count, 0);
  const anyQueued = used.some((u) => u.lockQueued);
  const ciFull = limit.queuedCiRuns !== undefined && queuedCi !== null && queuedCi >= limit.queuedCiRuns;
  let granted = 0;
  let head: string | null = null;
  return held.map(({ runKey, want, holdsLock }) => {
    const hold = (reason: string): SlotDecision => {
      head ??= runKey;
      return { runKey, grant: 0, reason };
    };
    if (ciFull) return hold(`${queuedCi} CI runs queued (limit ${limit.queuedCiRuns})`);
    const inUse = total(holdsLock ? used.filter((u) => !u.lockQueued) : used) + granted;
    if (inUse >= limit.inFlight) return hold(`${inUse} PRs in flight (limit ${limit.inFlight})`);
    if (head !== null && !(holdsLock && anyQueued)) return hold(`waiting behind ${head}`);
    const grant = Math.max(1, Math.min(want, limit.inFlight - inUse));
    granted += grant;
    return { runKey, grant, reason: null };
  });
}

/** The tracked run behind a slot key: a graph step (`<run>:<element>:lock`), a plan (`plan:<planKey>`) or a
 *  feature (`owner/repo#n`). The graph shape is tested first, because a graph's own key may start with `plan:`. */
export function slotOwner(runKey: string): { table: "delivery_graph_runs" | "plans" | "feature_runs"; keyColumn: string; key: string } {
  const graph = graphRunKeyOfLock(runKey);
  if (graph !== null) return { table: "delivery_graph_runs", keyColumn: "run_key", key: graph };
  const plan = planKeyOfLockRunKey(runKey);
  if (plan !== null) return { table: "plans", keyColumn: "plan_key", key: plan };
  return { table: "feature_runs", keyColumn: "feature_key", key: runKey };
}
const marks = (n: number): string => Array(n).fill("?").join(",");
const text = (v: unknown): string | null => (v == null ? null : String(v));

function slotRow(r: Record<string, unknown>): PrSlotRow {
  return {
    repo: String(r.repo),
    run_key: String(r.run_key),
    state: String(r.state),
    want: Number(r.want),
    granted: Number(r.granted),
    reason: text(r.reason),
    process_key: text(r.process_key),
    lock_seen: Number(r.lock_seen),
    started_by: text(r.started_by),
    requested_at: String(r.requested_at),
    updated_at: String(r.updated_at),
  };
}

const rowsIn = async (q: SlotTx, repo: string): Promise<PrSlotRow[]> => (await q.query(`SELECT * FROM pr_slots WHERE repo = ? ORDER BY id`, [repo])).map(slotRow);

interface OwnerRun {
  processKey: string | null;
  prKey: string | null;
  updatedAt: string;
  status: string;
  active: boolean;
}

/** The run that owns a slot key now, or undefined when none is tracked. */
async function ownerRun(q: SlotTx, runKey: string): Promise<OwnerRun | undefined> {
  const { table, keyColumn, key } = slotOwner(runKey);
  const { view, statusColumn } = trackingTargetFor(table);
  const [row] = await q.query(`SELECT *, "${statusColumn}" AS slot_status FROM "${view}" WHERE "${keyColumn}" = ?`, [key]);
  if (!row) return undefined;
  const derived = String(row.slot_status);
  const status = table === "delivery_graph_runs" ? effectiveDeliveryRunStatus({ status: String(row.status), derived_status: derived, engine_mismatch: text(row.engine_mismatch) }) : derived;
  return { processKey: text(row.process_key), prKey: text(row.pr_key), updatedAt: String(row.updated_at), status, active: activeStatusesFor(table).includes(status) };
}

/** Does this instance still own the run? A run with no row isn't checked. A relaunched run whose new key is
 *  not published yet is owned by nobody, so its gate asks again on its re-check timer. */
const ownsRun = (run: OwnerRun | undefined, processKey: string | null): boolean => run === undefined || processKey === null || run.processKey === processKey;

/** Is this start over: its run ended, replaced by a new instance, or its PR is counted by itself now?
 *  An unknown run is kept. */
async function isSettled(q: SlotTx, row: PrSlotRow, now: Date): Promise<boolean> {
  const run = await ownerRun(q, row.run_key);
  if (!ownsRun(run, row.process_key)) return true;
  const { table } = slotOwner(row.run_key);
  if (table === "plans") return run !== undefined && !run.active;
  if (table === "delivery_graph_runs") {
    if (run && !run.active) return true;
    if (row.state !== "granted") return false;
    // The step's lock lives as long as its work: it is released at the end, or moved to the PR it opened.
    // Only this instance's lock counts: a relaunched graph's step finds its predecessor's released one.
    const [lock] = await q.query(`SELECT state FROM repo_locks WHERE repo = ? COLLATE NOCASE AND run_key = ? AND process_key IS ?`, [row.repo, row.run_key, row.process_key]);
    const live = lock !== undefined && (lock.state === "held" || lock.state === "queued");
    if (live && row.lock_seen === 0) await q.exec(`UPDATE pr_slots SET lock_seen = 1 WHERE repo = ? AND run_key = ?`, [row.repo, row.run_key]);
    return !live && (row.lock_seen === 1 || lock?.state === "released");
  }
  if (!run) return false;
  if (run.prKey !== null) {
    const [pr] = await q.query(`SELECT 1 AS x FROM pull_requests WHERE pr_key = ?`, [run.prKey]);
    if (pr) return row.state === "granted";
    if (now.getTime() - Date.parse(run.updatedAt) < HANDOFF_MS) return false;
  }
  // A blocked run only waits for an operator to acknowledge it: it never goes back to work, so it opens no PR.
  return !run.active || run.status === "awaiting_operator";
}

/** Issue #2053: held starts by priority (raised by how long they have waited), then oldest first. */
async function orderHeld(q: Pick<SlotTx, "query">, rows: readonly PrSlotRow[], now: Date): Promise<HeldPrSlot[]> {
  const out: HeldPrSlot[] = [];
  for (const row of rows) {
    const [p] = await q.query(`SELECT priority FROM run_priorities WHERE subject_key = ?`, [slotOwner(row.run_key).key]);
    const priority = p ? Number(p.priority) : DEFAULT_PRIORITY;
    out.push({ ...row, priority, effectivePriority: agedPriority(priority, Date.parse(row.requested_at), now.getTime()) });
  }
  // `rows` is oldest first and the sort is stable, so equal priorities keep their age order.
  return out.sort((a, b) => b.effectivePriority - a.effectivePriority);
}

/** Drop settled rows, then read who uses a slot and which starts are held. */
async function readUse(q: SlotTx, repo: string, now: Date): Promise<{ held: HeldSlot[]; used: SlotUse[]; rows: PrSlotRow[] }> {
  const rows: PrSlotRow[] = [];
  for (const row of await rowsIn(q, repo)) {
    if (await isSettled(q, row, now)) await q.exec(`DELETE FROM pr_slots WHERE repo = ? AND run_key = ?`, [repo, row.run_key]);
    else rows.push(row);
  }
  const locks = await q.query(`SELECT run_key, state, process_key FROM repo_locks WHERE repo = ? COLLATE NOCASE AND state IN ('held','queued')`, [repo]);
  const queued = locks.filter((l) => l.state === "queued");
  const holders = new Set(locks.filter((l) => l.state === "held" && l.process_key != null).map((l) => String(l.process_key)));

  const prs = trackingTargetFor("pull_requests");
  const active = activeStatusesFor("pull_requests");
  const open = await q.query(`SELECT pr_key FROM "${prs.view}" WHERE repo = ? COLLATE NOCASE AND "${prs.statusColumn}" IN (${marks(active.length)})`, [repo, ...active]);
  // A slice's PR is recorded on its task before the plan submits it.
  const plansT = trackingTargetFor("plans");
  const planActive = activeStatusesFor("plans");
  const slices = await q.query(
    `SELECT DISTINCT t.pr_key FROM plan_tasks t JOIN "${plansT.view}" p ON p.plan_key = t.plan_key
      WHERE p.repo = ? COLLATE NOCASE AND p."${plansT.statusColumn}" IN (${marks(planActive.length)}) AND t.status = 'opened' AND t.pr_key IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM pull_requests r WHERE r.pr_key = t.pr_key)`,
    [repo, ...planActive],
  );
  return {
    rows,
    held: (await orderHeld(q, rows.filter((r) => r.state === "held"), now)).map((r) => ({ runKey: r.run_key, want: r.want, holdsLock: r.process_key != null && holders.has(r.process_key) })),
    used: [
      ...[...open, ...slices].map((r) => ({ key: String(r.pr_key), count: 1, lockQueued: queued.some((l) => l.run_key === r.pr_key) })),
      // A replaced instance's queued lock says nothing about its replacement's slot.
      ...rows
        .filter((r) => r.state === "granted")
        .map((r) => ({ key: r.run_key, count: r.granted, lockQueued: queued.some((l) => l.run_key === r.run_key && text(l.process_key) === r.process_key) })),
    ],
  };
}

/** What the limit is right now. `null` = the policy could not be read; `limit` undefined = no limit. */
export type LimitRead = { limit: PrLimit | undefined; queuedCi: number | null } | null;
export type LimitReader = (repo: string) => Promise<LimitRead>;

/** The production reader: the repo's merge protocol, plus the CI queue only when it has a limit. */
export function githubLimitReader(token: string, readQueue: (repo: string, token: string) => Promise<number | null> = fetchQueuedCiRuns): LimitReader {
  return async (repo) => {
    const protocol = await loadMergeProtocolChecked(repo, token);
    if (protocol === null) return null;
    const limit = protocol.prLimit;
    if (limit?.queuedCiRuns === undefined) return { limit, queuedCi: null };
    try {
      return { limit, queuedCi: await readQueue(repo, token) };
    } catch (err) {
      console.warn(`[pr-slots] ${repo}: CI queue unreadable, using the PR limit alone: ${err}`);
      return { limit, queuedCi: null };
    }
  };
}

export interface SlotResult {
  granted: boolean;
  /** How many PRs the start may open; null = no limit. */
  count: number | null;
}

/** Ask for a slot. Idempotent: a re-check keeps the start's place, a granted start stays granted. A new
 *  run instance under the same key asks afresh, and a replaced one gets nothing. With an unreadable policy a
 *  new start goes ahead and a held one stays held. `processKey` may be a lookup: without a limit it is never
 *  run (issue #2084), and the poller drops any rows left from when there was one. */
export async function acquirePrSlot(data: DataLayer, readLimit: LimitReader, input: { repo: string; runKey: string; want: number; processKey: string | null | (() => Promise<string>); now?: Date }): Promise<SlotResult> {
  const repo = normaliseRepo(input.repo);
  const now = input.now ?? new Date();
  const ts = now.toISOString();
  const read = await readLimit(input.repo);
  if (read !== null && read.limit === undefined) return { granted: true, count: null };
  const processKey = typeof input.processKey === "function" ? await input.processKey() : input.processKey;
  return await serialTx(data.open(), async (q) => {
    // Nothing to open: go, and forget only this instance's own request.
    if (input.want < 1) {
      await q.exec(`DELETE FROM pr_slots WHERE repo = ? AND run_key = ? AND process_key IS ?`, [repo, input.runKey, processKey]);
      return { granted: true, count: null };
    }
    // Checked in here, because the run may have been replaced while the policy was read.
    if (!ownsRun(await ownerRun(q, input.runKey), processKey)) return { granted: false, count: 0 };
    const mine = (await rowsIn(q, repo)).find((r) => r.run_key === input.runKey);
    const current = mine !== undefined && mine.process_key === processKey;
    if (current && mine.state === "granted") return { granted: true, count: mine.granted };
    if (read?.limit === undefined) return current ? { granted: false, count: 0 } : { granted: true, count: null };
    if (current) await q.exec(`UPDATE pr_slots SET want = ? WHERE repo = ? AND run_key = ?`, [input.want, repo, input.runKey]);
    else {
      await q.exec(`DELETE FROM pr_slots WHERE repo = ? AND run_key = ?`, [repo, input.runKey]);
      await q.exec(`INSERT INTO pr_slots (repo, run_key, state, want, process_key, requested_at, updated_at) VALUES (?, ?, 'held', ?, ?, ?, ?)`, [repo, input.runKey, input.want, processKey, ts, ts]);
    }
    const { held, used } = await readUse(q, repo, now);
    // Only this start is granted here. An older one that also fits keeps its share; the poller wakes it.
    const mineNow = planSlots(held, used, read.limit, read.queuedCi).find((d) => d.runKey === input.runKey);
    if (!mineNow) return { granted: false, count: 0 };
    await recordDecision(q, repo, mineNow, ts);
    return { granted: mineNow.grant > 0, count: mineNow.grant };
  });
}

async function recordDecision(q: SlotTx, repo: string, d: SlotDecision, ts: string): Promise<void> {
  if (d.grant > 0) await q.exec(`UPDATE pr_slots SET state = 'granted', granted = ?, reason = NULL, updated_at = ? WHERE repo = ? AND run_key = ?`, [d.grant, ts, repo, d.runKey]);
  else await q.exec(`UPDATE pr_slots SET reason = ?, updated_at = ? WHERE repo = ? AND run_key = ? AND reason IS NOT ?`, [d.reason, ts, repo, d.runKey, d.reason]);
}

/** Give a slot back (a plan wave whose slices are recorded). Only the instance that asked for it can. */
export async function releasePrSlot(data: DataLayer, runKey: string, processKey: string): Promise<void> {
  await serialTx(data.open(), (q) => q.exec(`DELETE FROM pr_slots WHERE run_key = ? AND process_key = ?`, [runKey, processKey]));
}

async function wake(engine: Pick<EngineClient, "publishMessage">, runKey: string): Promise<void> {
  try {
    await engine.publishMessage({ name: PR_SLOT_GRANTED_MESSAGE, correlationKey: runKey, variables: {} });
  } catch (err) {
    // The gate's re-check timer asks again and finds the grant, so a lost wake only delays.
    console.warn(`[pr-slots] wake ${runKey} failed: ${err}`);
  }
}

/** The poller pass: drop settled slots, then start held work in order as room appears. */
export async function pollPrSlots(data: DataLayer, engine: Pick<EngineClient, "publishMessage">, readLimit: LimitReader, now: Date = new Date()): Promise<string[]> {
  const started: string[] = [];
  const repos = (await data.open().query(`SELECT DISTINCT repo FROM pr_slots`)).map((r) => String(r.repo));
  for (const repo of repos) {
    try {
      const read = await readLimit(repo);
      if (read === null) continue;
      const { limit, queuedCi } = read;
      const woken = await serialTx(data.open(), async (q) => {
        const { held, used } = await readUse(q, repo, now);
        // The limit was switched off: everything held goes, and nothing is left to track.
        if (limit === undefined) {
          await q.exec(`DELETE FROM pr_slots WHERE repo = ?`, [repo]);
          return held.map((h) => h.runKey);
        }
        const plan = planSlots(held, used, limit, queuedCi);
        for (const d of plan) await recordDecision(q, repo, d, now.toISOString());
        return plan.filter((d) => d.grant > 0).map((d) => d.runKey);
      });
      for (const runKey of woken) await wake(engine, runKey);
      started.push(...woken);
    } catch (err) {
      console.error(`[poller] pr-slots ${repo}: ${err}`);
    }
  }
  if (started.length > 0) console.log(`[poller] pr-slots started ${started.join(", ")}`);
  return started;
}

/** Operator override: start one held item past the limit (one slice of a held plan wave). */
export async function startHeldSlot(data: DataLayer, engine: Pick<EngineClient, "publishMessage"> | null, input: { repo: string; runKey: string; actor: string; now?: Date }): Promise<boolean> {
  const repo = normaliseRepo(input.repo);
  const started = await serialTx(data.open(), async (q) => {
    const row = (await rowsIn(q, repo)).find((r) => r.run_key === input.runKey);
    if (row?.state !== "held") return false;
    await q.exec(`UPDATE pr_slots SET state = 'granted', granted = 1, reason = NULL, started_by = ?, updated_at = ? WHERE repo = ? AND run_key = ?`, [
      input.actor,
      (input.now ?? new Date()).toISOString(),
      repo,
      input.runKey,
    ]);
    return true;
  });
  if (started && engine) await wake(engine, input.runKey);
  return started;
}

/** The held starts per repo, in the order they will start. */
export async function heldPrSlots(data: DataLayer, now: Date = new Date()): Promise<HeldPrSlot[]> {
  const db = data.open();
  const rows = (await db.query(`SELECT * FROM pr_slots WHERE state = 'held' ORDER BY repo, id`)).map(slotRow);
  const out: HeldPrSlot[] = [];
  for (const repo of new Set(rows.map((r) => r.repo))) out.push(...(await orderHeld(db, rows.filter((r) => r.repo === repo), now)));
  return out;
}
