// Worker capacity and queue-depth history (issue #1262).
//
// The cockpit supply view (app/agentic/cockpit/supply-view.ts) is a live snapshot, so it cannot say
// how much of the time workers sat idle while work queued. This module keeps that history:
//
//   1. SAMPLER — {@link deriveCapacityState} turns the open agent jobs the activation poll already
//      reads plus the live worker registry into one state per job type and one per host;
//      {@link recordCapacitySamples} writes a row ONLY when a type's (queued, running, capable, idle)
//      tuple (or a host's (slots, idle)) changes. A row holds until the next row for the same key, so
//      quiet periods cost nothing and the time spent in each state can be reconstructed exactly.
//   2. ROLLUP — {@link rollupCapacity} folds the raw step series into `capacity_hourly` (one row per
//      job type × complete hour, upserted by `<job_type>|<hour>`), then applies retention: raw rows
//      older than 48h are deleted (except each key's latest row, which carries the current state into
//      the next hour) and hourly rows older than a year are deleted. Re-running it is a no-op, and an
//      hour missed while the app was down is caught up on the next run.
//   3. SUMMARY — {@link capacitySummary} is the ONE read the Velocity tab's capacity section and the
//      `getCapacitySummary` operation share: tiles + an hourly series for a range.
//
// Slot model: the presence registry carries no per-worker slot capacity, and every nwf worker instance
// runs one job at a time, so a live worker is ONE slot; it is busy while the claim registry holds a
// current job for it. A worker can serve a job type when the type is an agent `<rank>:<task>` type
// ({@link isAgentJobType}); every enrolled nwf worker serves every agent type today. The `serves`
// seam lets a finer capability match slot in without changing the stored shape.
//
// Advisory only (ADR 0056): nothing here gates a flow or touches the engine.
import type { SqliteDb } from "@nanobpm/agentic/presence";
import type { CapacityPoint, CapacitySummary } from "../nano-generated/api-io.d.ts";
import { ACTIVATION_LEDGER_RETENTION_MS } from "./agentActivationLedger.ts";
import { jobTypeToRoutingToken } from "./agentic/vocab/job-types.ts";

/** Raw samples are kept this long. */
export const RAW_RETENTION_MS = 48 * 3_600_000;
/** Hourly rollup rows are kept this long. */
export const HOURLY_RETENTION_MS = 365 * 86_400_000;
const HOUR_MS = 3_600_000;

/** Whether a job type is an agent job (`<rank>:<task>`, e.g. `senior:feature`). Host jobs such as
 * `pr.readiness-probe` are not, and are never sampled or recorded in the activation ledger. */
export function isAgentJobType(jobType: string): boolean {
  return jobTypeToRoutingToken(jobType) !== undefined;
}

/** One open (CREATED) agent job as the activation poll sees it. */
export interface CapacityJob {
  readonly type: string;
  /** The leasing worker, or null while the job is queued. */
  readonly worker: string | null;
  /** When the job was first seen (ISO), used for the oldest queued age. */
  readonly firstSeenAt: string | null;
  /** True when the caller (the poller) already classified this job as an agent job — e.g. a compiled
   * delivery-graph agent type without the `<rank>:<task>` spelling (such as `researcher`). */
  readonly agent?: boolean;
}

/** One connected worker as the presence + claim registries report it. */
export interface CapacityWorker {
  readonly instance: string;
  readonly host?: string;
  readonly live: boolean;
  /** Whether the worker currently holds a job. */
  readonly busy: boolean;
}

export interface TypeState {
  readonly jobType: string;
  readonly queued: number;
  readonly oldestQueuedAgeS: number;
  readonly running: number;
  readonly capableSlots: number;
  readonly idleSlots: number;
}

export interface HostState {
  readonly host: string;
  readonly slots: number;
  readonly idleSlots: number;
}

export interface CapacityState {
  readonly types: readonly TypeState[];
  readonly hosts: readonly HostState[];
}

/** Pure: derive the per-type and per-host capacity state. `baseTypes` are always included (so idle
 * capacity is tracked even when a type has no open jobs); job types that are not agent types are
 * dropped unless the caller marked the job `agent: true`. */
export function deriveCapacityState(
  jobs: readonly CapacityJob[],
  workers: readonly CapacityWorker[],
  opts: {
    now: number;
    baseTypes?: readonly string[];
    serves?: (worker: CapacityWorker, jobType: string) => boolean;
  },
): CapacityState {
  const serves = opts.serves ?? (() => true);
  const live = workers.filter((w) => w.live);
  const types = new Set<string>((opts.baseTypes ?? []).filter(isAgentJobType));
  for (const j of jobs) if (j.agent === true || isAgentJobType(j.type)) types.add(j.type);
  const out: TypeState[] = [];
  for (const jobType of [...types].sort()) {
    const mine = jobs.filter((j) => j.type === jobType);
    const queuedJobs = mine.filter((j) => !j.worker);
    let oldest = 0;
    for (const j of queuedJobs) {
      const t = j.firstSeenAt ? Date.parse(j.firstSeenAt) : Number.NaN;
      if (Number.isFinite(t)) oldest = Math.max(oldest, Math.floor((opts.now - t) / 1000));
    }
    const capable = live.filter((w) => serves(w, jobType));
    out.push({
      jobType,
      queued: queuedJobs.length,
      oldestQueuedAgeS: Math.max(0, oldest),
      running: mine.length - queuedJobs.length,
      capableSlots: capable.length,
      idleSlots: capable.filter((w) => !w.busy).length,
    });
  }
  const byHost = new Map<string, { slots: number; idle: number }>();
  for (const w of live) {
    const host = w.host && w.host.length > 0 ? w.host : "unknown";
    const h = byHost.get(host) ?? { slots: 0, idle: 0 };
    h.slots++;
    if (!w.busy) h.idle++;
    byHost.set(host, h);
  }
  const hosts = [...byHost.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([host, h]) => ({ host, slots: h.slots, idleSlots: h.idle }));
  return { types: out, hosts };
}

interface SampleRow {
  job_type: string;
  sampled_at: string;
  queued: number;
  oldest_queued_age_s: number;
  running: number;
  capable_slots: number;
  idle_slots: number;
}

interface HostSampleRow {
  host: string;
  sampled_at: string;
  slots: number;
  idle_slots: number;
}

/** Second-granular ages make the derived anchor jitter by up to ~1s; a re-anchor is a bigger jump. */
const ANCHOR_TOLERANCE_MS = 2_000;

/**
 * The latest row per key, as an indexed key walk (issue #1327): a recursive CTE seeks to the next
 * distinct key on the `(key, id DESC)` index, then takes that key's first row in descending `id` order.
 * Every step is an index SEARCH, so a pass costs O(keys · log n), not a scan of every retained sample
 * (a grouped `MAX(id)` would walk the whole index). Private, keyed by table so the key always matches.
 */
const LATEST_KEY = { capacity_samples: "job_type", capacity_host_samples: "host" } as const;
function latestPerKeySql(table: keyof typeof LATEST_KEY): string {
  const key = LATEST_KEY[table];
  return (
    `WITH RECURSIVE k(key) AS (SELECT (SELECT MIN(${key}) FROM ${table}) ` +
    `UNION ALL SELECT (SELECT ${key} FROM ${table} WHERE ${key} > k.key ORDER BY ${key} LIMIT 1) FROM k WHERE k.key IS NOT NULL) ` +
    `SELECT s.* FROM k JOIN ${table} s ON s.id = (SELECT id FROM ${table} WHERE ${key} = k.key ORDER BY id DESC LIMIT 1)`
  );
}

function latestSamples(db: SqliteDb): SampleRow[] {
  return db.all<SampleRow>(latestPerKeySql("capacity_samples"));
}

function latestHostSamples(db: SqliteDb): HostSampleRow[] {
  return db.all<HostSampleRow>(latestPerKeySql("capacity_host_samples"));
}

/** Write the state, change-only. A type (or host) that was sampled before but is absent now is closed
 * with an all-zero row, so its last state does not stretch on forever. Returns rows written. */
export function recordCapacitySamples(db: SqliteDb, state: CapacityState, nowIso: string): number {
  let written = 0;
  const prev = new Map(latestSamples(db).map((r) => [r.job_type, r]));
  const current = new Map(state.types.map((t) => [t.jobType, t]));
  for (const [jobType, r] of prev) {
    if (!current.has(jobType) && (r.queued || r.running || r.capable_slots || r.idle_slots)) {
      current.set(jobType, { jobType, queued: 0, oldestQueuedAgeS: 0, running: 0, capableSlots: 0, idleSlots: 0 });
    }
  }
  for (const t of current.values()) {
    const p = prev.get(t.jobType);
    // The oldest queued job's anchor (when it was first seen) changing is a real change even with
    // equal counts (one starts, another arrives); normal ageing keeps the anchor fixed, so it is skipped.
    const sameAnchor =
      p !== undefined &&
      (p.queued === 0 ||
        t.queued === 0 ||
        Math.abs(Date.parse(p.sampled_at) - p.oldest_queued_age_s * 1000 - (Date.parse(nowIso) - t.oldestQueuedAgeS * 1000)) <
        ANCHOR_TOLERANCE_MS);
    if (p && sameAnchor && p.queued === t.queued && p.running === t.running && p.capable_slots === t.capableSlots && p.idle_slots === t.idleSlots) {
      continue;
    }
    db.run(
      "INSERT INTO capacity_samples (job_type, sampled_at, queued, oldest_queued_age_s, running, capable_slots, idle_slots) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [t.jobType, nowIso, t.queued, t.oldestQueuedAgeS, t.running, t.capableSlots, t.idleSlots],
    );
    written++;
  }
  const prevHosts = new Map(latestHostSamples(db).map((r) => [r.host, r]));
  const hosts = new Map(state.hosts.map((h) => [h.host, h]));
  for (const [host, r] of prevHosts) {
    if (!hosts.has(host) && (r.slots || r.idle_slots)) hosts.set(host, { host, slots: 0, idleSlots: 0 });
  }
  for (const h of hosts.values()) {
    const p = prevHosts.get(h.host);
    if (p && p.slots === h.slots && p.idle_slots === h.idleSlots) continue;
    db.run("INSERT INTO capacity_host_samples (host, sampled_at, slots, idle_slots) VALUES (?, ?, ?, ?)", [
      h.host,
      nowIso,
      h.slots,
      h.idleSlots,
    ]);
    written++;
  }
  return written;
}

/** The metrics of one job type over one window, from the raw step series. */
export interface WindowMetrics {
  avgQueued: number;
  maxQueued: number;
  maxOldestQueuedAgeS: number;
  idleSlotMinutes: number;
  busySlotMinutes: number;
  capableSlotMinutes: number;
  queuedMinutes: number;
  idleMinutes: number;
  idleWhileQueuedMinutes: number;
  waitP50S: number | null;
  waitP90S: number | null;
  waitMaxS: number | null;
  jobsStarted: number;
}

/** Nearest-rank percentile of a sorted list. */
function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(sorted.length, rank) - 1];
}

/** Queue waits (seconds) of attempts of `jobType` (all agent types when null) activated in [from, to). */
export function activationWaits(db: SqliteDb, jobType: string | null, fromIso: string, toIso: string): number[] {
  const rows = db.all<{ first_seen_at: string; activated_at: string }>(
    `SELECT first_seen_at, activated_at FROM agent_job_attempts
      WHERE activated_at IS NOT NULL AND activated_at >= ? AND activated_at < ?${jobType ? " AND job_type = ?" : ""}`,
    jobType ? [fromIso, toIso, jobType] : [fromIso, toIso],
  );
  return rows
    .map((r) => Math.max(0, Math.round((Date.parse(r.activated_at) - Date.parse(r.first_seen_at)) / 1000)))
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);
}

/** Pure arithmetic over a step series: `samples` sorted by time, the first one in effect at `from`
 * (or later). `fleetIdle(t)` says whether the fleet had any idle slot at t, for idle-while-queued. */
export function windowMetrics(
  samples: readonly SampleRow[],
  fromMs: number,
  toMs: number,
  fleetIdleSegments: readonly { from: number; to: number }[],
  waits: readonly number[],
): WindowMetrics {
  const m: WindowMetrics = {
    avgQueued: 0,
    maxQueued: 0,
    maxOldestQueuedAgeS: 0,
    idleSlotMinutes: 0,
    busySlotMinutes: 0,
    capableSlotMinutes: 0,
    queuedMinutes: 0,
    idleMinutes: 0,
    idleWhileQueuedMinutes: 0,
    waitP50S: percentile(waits, 50),
    waitP90S: percentile(waits, 90),
    waitMaxS: waits.length ? waits[waits.length - 1] : null,
    jobsStarted: waits.length,
  };
  const span = toMs - fromMs;
  if (span <= 0) return m;
  let queuedArea = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const start = Date.parse(s.sampled_at);
    const end = i + 1 < samples.length ? Date.parse(samples[i + 1].sampled_at) : toMs;
    const a = Math.max(fromMs, start);
    const b = Math.min(toMs, end);
    if (b <= a) continue;
    const min = (b - a) / 60_000;
    queuedArea += s.queued * (b - a);
    m.maxQueued = Math.max(m.maxQueued, s.queued);
    if (s.queued > 0) {
      // The oldest job keeps ageing while the state holds: its age at the end of this piece.
      m.maxOldestQueuedAgeS = Math.max(m.maxOldestQueuedAgeS, s.oldest_queued_age_s + Math.round((b - start) / 1000));
      m.queuedMinutes += min;
      for (const seg of fleetIdleSegments) {
        const x = Math.max(a, seg.from);
        const y = Math.min(b, seg.to);
        if (y > x) m.idleWhileQueuedMinutes += (y - x) / 60_000;
      }
    }
    m.idleSlotMinutes += s.idle_slots * min;
    m.busySlotMinutes += Math.max(0, s.capable_slots - s.idle_slots) * min;
    m.capableSlotMinutes += s.capable_slots * min;
    if (s.idle_slots > 0) m.idleMinutes += min;
  }
  m.avgQueued = queuedArea / span;
  return m;
}

/** Samples of `jobType` relevant to [from, to): the one in effect at `from` plus those inside. */
function samplesFor(db: SqliteDb, jobType: string, fromIso: string, toIso: string): SampleRow[] {
  const before = db.all<SampleRow>(
    "SELECT * FROM capacity_samples WHERE job_type = ? AND sampled_at <= ? ORDER BY sampled_at DESC, id DESC LIMIT 1",
    [jobType, fromIso],
  );
  const inside = db.all<SampleRow>(
    "SELECT * FROM capacity_samples WHERE job_type = ? AND sampled_at > ? AND sampled_at < ? ORDER BY sampled_at, id",
    [jobType, fromIso, toIso],
  );
  return [...before, ...inside];
}

/** The fleet-wide deepest queue over [from, to): the maximum, over sample instants, of the total
 * queued across `types`. Per-type peaks are NOT added together: two types peaking at different
 * instants never coexist in the queue (issue #1343). */
export function fleetMaxQueued(db: SqliteDb, types: readonly string[], fromMs: number, toMs: number): number {
  if (toMs <= fromMs) return 0;
  const fromIso = new Date(fromMs).toISOString();
  const toIso = new Date(toMs).toISOString();
  const series = types.map((t) => samplesFor(db, t, fromIso, toIso));
  return maxConcurrentQueued(series, fromMs, toMs);
}

/** Pure: per-type step series (each sorted, first in effect at `from` or later) → max Σ queued at any
 * instant in [from, to). */
export function maxConcurrentQueued(
  series: readonly (readonly Pick<SampleRow, "sampled_at" | "queued">[])[],
  fromMs: number,
  toMs: number,
): number {
  // One sweep over time-ordered changes (timestamps parsed once): simultaneous changes are applied
  // together before the total is measured, so the work is O(n log n), not O(points × samples).
  const events = stepEvents(series, (r) => r.queued);
  const cur = series.map(() => 0);
  let total = 0;
  let i = 0;
  const apply = (limit: number) => {
    while (i < events.length && events[i].t <= limit) {
      const e = events[i++];
      total += e.v - cur[e.s];
      cur[e.s] = e.v;
    }
  };
  apply(fromMs);
  let max = total;
  while (i < events.length && events[i].t < toMs) {
    apply(events[i].t);
    max = Math.max(max, total);
  }
  return max;
}

/** Per-series step changes, timestamps parsed once, sorted by time (stable within a series). */
function stepEvents<R extends { sampled_at: string }>(
  series: readonly (readonly R[])[],
  value: (r: R) => number,
): { t: number; s: number; v: number }[] {
  const events: { t: number; s: number; v: number; k: number }[] = [];
  let k = 0;
  series.forEach((rows, s) => {
    for (const r of rows) events.push({ t: Date.parse(r.sampled_at), s, v: value(r), k: k++ });
  });
  events.sort((a, b) => a.t - b.t || a.k - b.k);
  return events;
}

/** Time segments in [from, to) during which the fleet (all hosts, optionally one) had an idle slot. */
export function fleetIdleSegments(db: SqliteDb, fromMs: number, toMs: number, host?: string): { from: number; to: number }[] {
  const fromIso = new Date(fromMs).toISOString();
  const toIso = new Date(toMs).toISOString();
  const hosts = host
    ? [host]
    : db.all<{ host: string }>("SELECT DISTINCT host FROM capacity_host_samples").map((r) => r.host);
  const series = hosts.map((h) => {
    const before = db.all<HostSampleRow>(
      "SELECT * FROM capacity_host_samples WHERE host = ? AND sampled_at <= ? ORDER BY sampled_at DESC, id DESC LIMIT 1",
      [h, fromIso],
    );
    const inside = db.all<HostSampleRow>(
      "SELECT * FROM capacity_host_samples WHERE host = ? AND sampled_at > ? AND sampled_at < ? ORDER BY sampled_at, id",
      [h, fromIso, toIso],
    );
    return [...before, ...inside];
  });
  const points = new Set<number>([fromMs, toMs]);
  const events = stepEvents(series, (r) => r.idle_slots);
  for (const e of events) points.add(Math.max(fromMs, Math.min(toMs, e.t)));
  const sorted = [...points].sort((a, b) => a - b);
  // Sweep: count of series currently idle, updated as changes at or before each point are applied.
  const cur = series.map(() => 0);
  let idleCount = 0;
  let ei = 0;
  const idleFlags = sorted.map((t) => {
    while (ei < events.length && events[ei].t <= t) {
      const e = events[ei++];
      idleCount += (e.v > 0 ? 1 : 0) - (cur[e.s] > 0 ? 1 : 0);
      cur[e.s] = e.v;
    }
    return idleCount > 0;
  });
  const out: { from: number; to: number }[] = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    if (!idleFlags[i]) continue;
    const last = out[out.length - 1];
    if (last && last.to === sorted[i]) last.to = sorted[i + 1];
    else out.push({ from: sorted[i], to: sorted[i + 1] });
  }
  return out;
}

/** Metrics for one job type over [from, to) from the raw tables. */
export function computeWindow(db: SqliteDb, jobType: string, fromMs: number, toMs: number, host?: string): WindowMetrics {
  const fromIso = new Date(fromMs).toISOString();
  const toIso = new Date(toMs).toISOString();
  return windowMetrics(
    samplesFor(db, jobType, fromIso, toIso),
    fromMs,
    toMs,
    fleetIdleSegments(db, fromMs, toMs, host),
    activationWaits(db, jobType, fromIso, toIso),
  );
}

/** Pure: fold per-type step series into ONE all-types step series of the SIMULTANEOUS state (issue
 * #1265). At every change instant: queued and running are summed across types (they are disjoint job
 * sets), the oldest queued age is the max over types still queueing, and slot figures take the max
 * (the capable sets overlap — summing would count a shared slot once per type it serves). Feeding
 * the result to {@link windowMetrics} gives exact all-types peak depth, queued minutes and
 * idle-while-queued minutes, instead of folding per-type aggregates that cannot be combined. */
export function combineSeries(series: readonly (readonly SampleRow[])[], fromMs: number, toMs: number): SampleRow[] {
  const events = stepEvents(series, () => 0);
  const cur: (SampleRow | null)[] = series.map(() => null);
  const rows = series.map((r) => r);
  const out: SampleRow[] = [];
  let i = 0;
  // Index of each event's row within its series, so the in-effect row (not just a value) is tracked.
  const pos = series.map(() => 0);
  const apply = (limit: number) => {
    while (i < events.length && events[i].t <= limit) {
      const e = events[i++];
      cur[e.s] = rows[e.s][pos[e.s]++];
    }
  };
  const emit = (t: number) => {
    let queued = 0;
    let running = 0;
    let capable = 0;
    let idle = 0;
    let oldest = 0;
    for (const r of cur) {
      if (!r) continue;
      queued += r.queued;
      running += r.running;
      capable = Math.max(capable, r.capable_slots);
      idle = Math.max(idle, r.idle_slots);
      if (r.queued > 0) oldest = Math.max(oldest, r.oldest_queued_age_s + Math.round((t - Date.parse(r.sampled_at)) / 1000));
    }
    out.push({
      job_type: "*",
      sampled_at: new Date(t).toISOString(),
      queued,
      oldest_queued_age_s: oldest,
      running,
      capable_slots: capable,
      idle_slots: idle,
    });
  };
  apply(fromMs);
  if (cur.some((r) => r !== null)) emit(fromMs);
  while (i < events.length && events[i].t < toMs) {
    const t = events[i].t;
    apply(t);
    emit(t);
  }
  return out;
}

/** All-types metrics over [from, to): the simultaneous queue state across `types`, pooled waits. */
export function aggregateWindow(db: SqliteDb, types: readonly string[], fromMs: number, toMs: number, host?: string): WindowMetrics {
  const fromIso = new Date(fromMs).toISOString();
  const toIso = new Date(toMs).toISOString();
  return windowMetrics(
    combineSeries(
      types.map((t) => samplesFor(db, t, fromIso, toIso)),
      fromMs,
      toMs,
    ),
    fromMs,
    toMs,
    fleetIdleSegments(db, fromMs, toMs, host),
    activationWaits(db, null, fromIso, toIso),
  );
}

/** A mergeable, exact wait distribution: sorted `[waitSeconds, count]` pairs (issue #1265). */
export type WaitHist = [number, number][];

/** Pure: a sorted wait list → its sparse histogram. */
export function waitHist(waits: readonly number[]): WaitHist {
  const m = new Map<number, number>();
  for (const w of waits) m.set(w, (m.get(w) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => a[0] - b[0]);
}

/** Pure: sum several histograms. */
export function mergeWaitHists(hists: readonly WaitHist[]): WaitHist {
  const m = new Map<number, number>();
  for (const h of hists) for (const [w, c] of h) m.set(w, (m.get(w) ?? 0) + c);
  return [...m.entries()].sort((a, b) => a[0] - b[0]);
}

/** Pure: nearest-rank percentile of a histogram (same rule as the list percentile). */
export function histPercentile(hist: WaitHist, p: number): number | null {
  const n = hist.reduce((s, [, c]) => s + c, 0);
  if (n === 0) return null;
  const rank = Math.min(n, Math.max(1, Math.ceil((p / 100) * n)));
  let seen = 0;
  for (const [w, c] of hist) {
    seen += c;
    if (seen >= rank) return w;
  }
  return null;
}

/** Parse a stored `wait_hist` column; null/invalid → null (a legacy row without a distribution). */
export function parseWaitHist(raw: string | null | undefined): WaitHist | null {
  if (typeof raw !== "string") return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v)) return null;
    const out: WaitHist = [];
    for (const e of v) {
      if (!Array.isArray(e) || e.length !== 2 || typeof e[0] !== "number" || typeof e[1] !== "number") return null;
      out.push([e[0], e[1]]);
    }
    return out;
  } catch {
    return null;
  }
}

function hourFloor(ms: number): number {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

/** Fold every complete hour not yet rolled up into `capacity_hourly`, then apply retention.
 * Idempotent: rows are upserted by `<job_type>|<hour>` and only hours after the newest rolled hour
 * are computed, so a re-run writes nothing new; a gap (app down) is caught up from raw data. */
export function rollupCapacity(db: SqliteDb, nowMs: number): { hours: number; rows: number; pruned: number; deferred: boolean } {
  const currentHour = hourFloor(nowMs);
  const newest = db.all<{ hour: string | null }>("SELECT MAX(hour) AS hour FROM capacity_hourly")[0]?.hour ?? null;
  const earliest = db.all<{ ts: string | null }>("SELECT MIN(sampled_at) AS ts FROM capacity_samples")[0]?.ts ?? null;
  let start: number | null = newest ? Date.parse(newest) + HOUR_MS : earliest ? hourFloor(Date.parse(earliest)) : null;
  // Catch-up runs BEFORE pruning, so raw data for every missed hour is still present (pruning did
  // not run while the app was down); only the hourly retention horizon bounds how far back to go.
  if (start !== null) start = Math.max(start, hourFloor(nowMs - HOURLY_RETENTION_MS));
  const types = db.all<{ job_type: string }>("SELECT DISTINCT job_type FROM capacity_samples ORDER BY job_type").map((r) => r.job_type);
  let hours = 0;
  let rows = 0;
  const stamp = new Date(nowMs).toISOString();
  for (let h = start ?? currentHour; h < currentHour; h += HOUR_MS) {
    hours++;
    const hourIso = new Date(h).toISOString();
    // One transaction per hour: `MAX(hour)` is the watermark, so an hour must land whole or not at all
    // (a crash mid-hour would otherwise mark it rolled with some types missing, never revisited).
    // The app's async `data.tx` units (e.g. answer-escalation) hold an open transaction on this SAME
    // connection across awaits. A raw BEGIN then fails ("cannot start a transaction within a
    // transaction"); joining it instead would let ITS rollback discard this hour. Serialise by
    // deferring: nothing is written, the caller keeps its hour marker, and the next pass retries once
    // the foreign transaction has finished (this function is synchronous, so once BEGIN succeeds no
    // async unit can interleave before COMMIT).
    if (!tryBegin(db)) return { hours: 0, rows: 0, pruned: 0, deferred: true };
    try {
    // The first rolled hour can start mid-hour (sampling began at 10:30): every metric and the stored
    // coverage start at the first sample, so the summary never counts unobserved minutes (#1343).
    const a = earliest ? Math.max(h, Date.parse(earliest)) : h;
    const fleetMax = fleetMaxQueued(db, types, a, h + HOUR_MS);
    for (const jobType of types) {
      const m = computeWindow(db, jobType, a, h + HOUR_MS);
      const hist = JSON.stringify(waitHist(activationWaits(db, jobType, new Date(a).toISOString(), new Date(h + HOUR_MS).toISOString())));
      db.run(
        `INSERT INTO capacity_hourly (id, job_type, hour, avg_queued, max_queued, max_oldest_queued_age_s,
           idle_slot_minutes, busy_slot_minutes, capable_slot_minutes, queued_minutes, idle_minutes,
           idle_while_queued_minutes, wait_p50_s, wait_p90_s, wait_max_s, jobs_started, updated_at, fleet_max_queued,
           covered_from, wait_hist)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET avg_queued = excluded.avg_queued, max_queued = excluded.max_queued,
           max_oldest_queued_age_s = excluded.max_oldest_queued_age_s, idle_slot_minutes = excluded.idle_slot_minutes,
           busy_slot_minutes = excluded.busy_slot_minutes, capable_slot_minutes = excluded.capable_slot_minutes,
           queued_minutes = excluded.queued_minutes, idle_minutes = excluded.idle_minutes,
           idle_while_queued_minutes = excluded.idle_while_queued_minutes, wait_p50_s = excluded.wait_p50_s,
           wait_p90_s = excluded.wait_p90_s, wait_max_s = excluded.wait_max_s, jobs_started = excluded.jobs_started,
           updated_at = excluded.updated_at, fleet_max_queued = excluded.fleet_max_queued,
           covered_from = excluded.covered_from, wait_hist = excluded.wait_hist`,
        [
          `${jobType}|${hourIso}`,
          jobType,
          hourIso,
          m.avgQueued,
          m.maxQueued,
          m.maxOldestQueuedAgeS,
          m.idleSlotMinutes,
          m.busySlotMinutes,
          m.capableSlotMinutes,
          m.queuedMinutes,
          m.idleMinutes,
          m.idleWhileQueuedMinutes,
          m.waitP50S,
          m.waitP90S,
          m.waitMaxS,
          m.jobsStarted,
          stamp,
          fleetMax,
          new Date(a).toISOString(),
          hist,
        ],
      );
      rows++;
    }
    // The TRUE all-types aggregate (#1265): simultaneous queue state across types, pooled waits.
    if (types.length > 0) {
      const all = aggregateWindow(db, types, a, h + HOUR_MS);
      const allHist = waitHist(activationWaits(db, null, new Date(a).toISOString(), new Date(h + HOUR_MS).toISOString()));
      db.run(
        `INSERT INTO capacity_hourly_all (hour, covered_from, avg_queued, max_queued, max_oldest_queued_age_s,
           idle_slot_minutes, busy_slot_minutes, queued_minutes, idle_minutes, idle_while_queued_minutes,
           wait_p50_s, wait_p90_s, wait_max_s, jobs_started, wait_hist, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(hour) DO UPDATE SET covered_from = excluded.covered_from, avg_queued = excluded.avg_queued,
           max_queued = excluded.max_queued, max_oldest_queued_age_s = excluded.max_oldest_queued_age_s,
           idle_slot_minutes = excluded.idle_slot_minutes, busy_slot_minutes = excluded.busy_slot_minutes,
           queued_minutes = excluded.queued_minutes, idle_minutes = excluded.idle_minutes,
           idle_while_queued_minutes = excluded.idle_while_queued_minutes, wait_p50_s = excluded.wait_p50_s,
           wait_p90_s = excluded.wait_p90_s, wait_max_s = excluded.wait_max_s, jobs_started = excluded.jobs_started,
           wait_hist = excluded.wait_hist, updated_at = excluded.updated_at`,
        [
          hourIso,
          new Date(a).toISOString(),
          all.avgQueued,
          all.maxQueued,
          all.maxOldestQueuedAgeS,
          all.idleSlotMinutes,
          all.busySlotMinutes,
          all.queuedMinutes,
          all.idleMinutes,
          all.idleWhileQueuedMinutes,
          all.waitP50S,
          all.waitP90S,
          all.waitMaxS,
          all.jobsStarted,
          JSON.stringify(allHist),
          stamp,
        ],
      );
    }
      db.run("COMMIT");
    } catch (err) {
      db.run("ROLLBACK");
      throw err;
    }
  }
  if (!tryBegin(db)) return { hours, rows, pruned: 0, deferred: true };
  try {
    const pruned = pruneCapacity(db, nowMs);
    db.run("COMMIT");
    return { hours, rows, pruned, deferred: false };
  } catch (err) {
    db.run("ROLLBACK");
    throw err;
  }
}

/** BEGIN unless another unit already holds a transaction on this connection (then `false`). */
function tryBegin(db: SqliteDb): boolean {
  try {
    db.run("BEGIN");
    return true;
  } catch (err) {
    if (err instanceof Error && /within a transaction/i.test(err.message)) return false;
    throw err;
  }
}

/** Retention: raw rows older than 48h go, except each key's last pre-cutoff row (the state carried
 * into the retained window — keeping only the overall latest would leave the window's start unknown);
 * hourly rows older than a year go. Returns rows deleted. */
export function pruneCapacity(db: SqliteDb, nowMs: number): number {
  const rawCut = new Date(nowMs - RAW_RETENTION_MS).toISOString();
  const hourlyCut = new Date(nowMs - HOURLY_RETENTION_MS).toISOString();
  let n = 0;
  n += db.run(
    "DELETE FROM capacity_samples WHERE sampled_at < ? AND id NOT IN (SELECT MAX(id) FROM capacity_samples WHERE sampled_at < ? GROUP BY job_type)",
    [rawCut, rawCut],
  ).changes;
  n += db.run(
    "DELETE FROM capacity_host_samples WHERE sampled_at < ? AND id NOT IN (SELECT MAX(id) FROM capacity_host_samples WHERE sampled_at < ? GROUP BY host)",
    [rawCut, rawCut],
  ).changes;
  n += db.run("DELETE FROM capacity_hourly WHERE hour < ?", [hourlyCut]).changes;
  n += db.run("DELETE FROM capacity_hourly_all WHERE hour < ?", [hourlyCut]).changes;
  return n;
}

// ── Summary (the one read the Velocity tab and the getCapacitySummary operation share) ─────────────

export type CapacityRange = CapacitySummary["since"];
const RANGE_MS: Record<CapacityRange, number> = {
  "24h": 24 * HOUR_MS,
  "7d": 7 * 24 * HOUR_MS,
  "30d": 30 * 24 * HOUR_MS,
  "90d": 90 * 24 * HOUR_MS,
};

export function parseCapacityRange(raw: string | null | undefined): CapacityRange | null {
  const v = (raw ?? "24h").trim();
  return v === "24h" || v === "7d" || v === "30d" || v === "90d" ? v : null;
}

interface HourlyRow {
  job_type: string;
  hour: string;
  avg_queued: number;
  max_queued: number;
  max_oldest_queued_age_s: number;
  idle_slot_minutes: number;
  busy_slot_minutes: number;
  queued_minutes: number;
  idle_minutes: number;
  idle_while_queued_minutes: number;
  wait_p50_s: number | null;
  wait_p90_s: number | null;
  /** Fleet-wide max Σ queued for the hour; NULL on hours rolled up before migration 177. */
  fleet_max_queued?: number | null;
  /** First sampled instant within the hour; NULL on hours rolled before 177 (→ the whole hour). */
  covered_from?: string | null;
  /** JSON wait distribution; NULL on hours rolled before migration 203 (#1265). */
  wait_hist?: string | null;
}

/** Fold several types' metrics for one hour into one point. Queue depth sums across types; slot and
 * idle figures describe the shared fleet, so they take the max across types (the capable sets
 * overlap, and summing would count a slot once per type it can serve). */
function foldHour(
  t: string,
  rows: readonly Omit<HourlyRow, "job_type" | "hour">[],
  bucketMinutes: number,
  host?: HostSlotMinutes,
  /** The exact fleet-wide deepest queue for the bucket, when known; otherwise per-type peaks are summed
   * (an upper bound) and the point is flagged approximate. */
  exactMaxQueued?: number | null,
): CapacityPoint & {
  queuedMinutes: number;
  idleMinutes: number;
  coveredMinutes: number;
  idleSlotMinutes: number;
  busySlotMinutes: number;
  maxQueuedApprox: boolean;
} {
  let queued = 0;
  let maxQueued = 0;
  let oldest = 0;
  let idle = 0;
  let busy = 0;
  let iwq = 0;
  let qm = 0;
  let im = 0;
  let p50: number | null = null;
  let p90: number | null = null;
  for (const r of rows) {
    queued += r.avg_queued;
    maxQueued += r.max_queued;
    oldest = Math.max(oldest, r.max_oldest_queued_age_s);
    idle = Math.max(idle, r.idle_slot_minutes);
    busy = Math.max(busy, r.busy_slot_minutes);
    iwq = Math.max(iwq, r.idle_while_queued_minutes);
    qm = Math.max(qm, r.queued_minutes);
    im = Math.max(im, r.idle_minutes);
    if (r.wait_p50_s !== null) p50 = Math.max(p50 ?? 0, r.wait_p50_s);
    if (r.wait_p90_s !== null) p90 = Math.max(p90 ?? 0, r.wait_p90_s);
  }
  if (host) {
    idle = host.idle;
    busy = host.busy;
    im = host.idleMinutes;
  }
  // Normalise by the bucket's ACTUAL duration: a raw summary's current/first bucket is partial.
  const div = bucketMinutes > 0 ? bucketMinutes : 60;
  const idleSlots = idle / div;
  const busySlots = busy / div;
  const total = idleSlots + busySlots;
  const exact = exactMaxQueued !== undefined && exactMaxQueued !== null;
  return {
    t,
    queued: round2(queued),
    maxQueued: exact ? exactMaxQueued : maxQueued,
    oldestQueuedAgeS: oldest,
    idleSlots: round2(idleSlots),
    busySlots: round2(busySlots),
    utilisationPct: total > 0 ? round2((busySlots / total) * 100) : null,
    idleWhileQueuedMinutes: round2(iwq),
    waitP50S: p50,
    waitP90S: p90,
    queuedMinutes: qm,
    idleMinutes: im,
    coveredMinutes: bucketMinutes,
    idleSlotMinutes: idle,
    busySlotMinutes: busy,
    maxQueuedApprox: !exact && rows.length > 1,
  };
}

interface AllHourlyRow extends Omit<HourlyRow, "job_type" | "fleet_max_queued"> {
  fleet_max_queued?: undefined;
}

interface HostSlotMinutes {
  idle: number;
  busy: number;
  idleMinutes: number;
}

/** One host's slot minutes over [from, to) from the raw host samples. */
function hostSlotMinutes(db: SqliteDb, host: string, fromMs: number, toMs: number): HostSlotMinutes {
  const fromIso = new Date(fromMs).toISOString();
  const toIso = new Date(toMs).toISOString();
  const rows = [
    ...db.all<HostSampleRow>(
      "SELECT * FROM capacity_host_samples WHERE host = ? AND sampled_at <= ? ORDER BY sampled_at DESC, id DESC LIMIT 1",
      [host, fromIso],
    ),
    ...db.all<HostSampleRow>(
      "SELECT * FROM capacity_host_samples WHERE host = ? AND sampled_at > ? AND sampled_at < ? ORDER BY sampled_at, id",
      [host, fromIso, toIso],
    ),
  ];
  const out = { idle: 0, busy: 0, idleMinutes: 0 };
  rows.forEach((r, i) => {
    const a = Math.max(fromMs, Date.parse(r.sampled_at));
    const b = Math.min(toMs, i + 1 < rows.length ? Date.parse(rows[i + 1].sampled_at) : toMs);
    if (b <= a) return;
    const min = (b - a) / 60_000;
    out.idle += r.idle_slots * min;
    out.busy += Math.max(0, r.slots - r.idle_slots) * min;
    if (r.idle_slots > 0) out.idleMinutes += min;
  });
  return out;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** The capacity summary for a range: 24h is computed from raw samples (hour buckets up to now);
 * longer ranges read `capacity_hourly`. A host filter replaces the slot figures with that host's
 * (host samples are raw-only, so it applies within the 48h raw window). */
export function capacitySummary(
  db: SqliteDb,
  opts: { since: CapacityRange; nowMs: number; jobType?: string | null; host?: string | null },
): CapacitySummary {
  const toMs = opts.nowMs;
  const source = opts.since === "24h" ? "raw" : "hourly";
  // Hourly rows are whole-hour aggregates, so an hourly range starts on an hour boundary: every
  // numerator, denominator and reported bound then covers the same whole hours (no mis-scaling).
  const fromMs = source === "raw" ? toMs - RANGE_MS[opts.since] : hourFloor(toMs - RANGE_MS[opts.since]);
  const jobType = opts.jobType && opts.jobType.length > 0 ? opts.jobType : null;
  const host = opts.host && opts.host.length > 0 ? opts.host : null;
  const knownTypes = new Set<string>([
    ...db.all<{ job_type: string }>("SELECT DISTINCT job_type FROM capacity_samples").map((r) => r.job_type),
    ...db.all<{ job_type: string }>("SELECT DISTINCT job_type FROM capacity_hourly").map((r) => r.job_type),
  ]);
  const hosts = db.all<{ host: string }>("SELECT DISTINCT host FROM capacity_host_samples ORDER BY host").map((r) => r.host);
  const types = jobType ? [jobType] : [...knownTypes].sort();
  const points: ReturnType<typeof foldHour>[] = [];
  /** Each point's wait distribution (parallel to `points`); null = a legacy hour without one. */
  const hists: (WaitHist | null)[] = [];
  let firstCoveredMs: number | null = null;
  // End of the last bucket: hourly ranges hold only completed hours, so the span stops at the last
  // rolled hour, not at `now` (#1343).
  let coveredToMs = toMs;
  if (source === "raw") {
    // Hours before the first sample are unknown, not idle: the series starts where data starts.
    const first = db.all<{ ts: string | null }>("SELECT MIN(sampled_at) AS ts FROM capacity_samples")[0]?.ts ?? null;
    const firstMs = first ? Date.parse(first) : toMs;
    const startMs = first ? Math.max(hourFloor(fromMs), hourFloor(firstMs)) : toMs;
    for (let h = startMs; h < toMs; h += HOUR_MS) {
      // Every metric AND the coverage start at the first sample: unobserved time is unknown, not zero.
      const a = Math.max(h, fromMs, firstMs);
      firstCoveredMs ??= a;
      const b = Math.min(h + HOUR_MS, toMs);
      // All types: the SIMULTANEOUS state across types (#1265), not a fold of per-type windows.
      const windows = jobType ? types.map((t) => computeWindow(db, t, a, b, host ?? undefined)) : [aggregateWindow(db, types, a, b, host ?? undefined)];
      const rows = windows.map((m) => {
        return {
          avg_queued: m.avgQueued,
          max_queued: m.maxQueued,
          max_oldest_queued_age_s: m.maxOldestQueuedAgeS,
          idle_slot_minutes: m.idleSlotMinutes,
          busy_slot_minutes: m.busySlotMinutes,
          queued_minutes: m.queuedMinutes,
          idle_minutes: m.idleMinutes,
          idle_while_queued_minutes: m.idleWhileQueuedMinutes,
          wait_p50_s: m.waitP50S,
          wait_p90_s: m.waitP90S,
        };
      });
      points.push(
        foldHour(
          new Date(h).toISOString(),
          rows,
          Math.max(0, b - a) / 60_000,
          host ? hostSlotMinutes(db, host, a, b) : undefined,
          jobType ? undefined : windows[0].maxQueued,
        ),
      );
      hists.push(waitHist(activationWaits(db, jobType, new Date(a).toISOString(), new Date(b).toISOString())));
    }
  } else {
    const rows = db.all<HourlyRow>(
      `SELECT * FROM capacity_hourly WHERE hour >= ? AND hour < ?${jobType ? " AND job_type = ?" : ""} ORDER BY hour`,
      jobType ? [new Date(fromMs).toISOString(), new Date(toMs).toISOString(), jobType] : [new Date(fromMs).toISOString(), new Date(toMs).toISOString()],
    );
    const byHour = new Map<string, HourlyRow[]>();
    for (const r of rows) byHour.set(r.hour, [...(byHour.get(r.hour) ?? []), r]);
    // The true all-types aggregate per hour (#1265); hours rolled before migration 202 have none.
    const allRows = jobType
      ? new Map<string, AllHourlyRow>()
      : new Map(
          db
            .all<AllHourlyRow>("SELECT * FROM capacity_hourly_all WHERE hour >= ? AND hour < ?", [
              new Date(fromMs).toISOString(),
              new Date(toMs).toISOString(),
            ])
            .map((r) => [r.hour, r]),
        );
    for (const t of [...new Set([...byHour.keys(), ...allRows.keys()])].sort()) {
      const all = allRows.get(t);
      let rs: Omit<HourlyRow, "job_type" | "hour">[] = all ? [all] : (byHour.get(t) ?? []);
      const h = Date.parse(t);
      const recent = host !== null && h >= toMs - RAW_RETENTION_MS;
      const hostMin = recent && host ? hostSlotMinutes(db, host, h, h + HOUR_MS) : undefined;
      // A single type's own peak is exact; across types the aggregate row's peak is exact, else the
      // stored fleet-wide max (NULL on hours rolled before migration 177 → summed per-type peaks, flagged).
      const fleet = rs.map((r) => r.fleet_max_queued);
      const exactMax = jobType
        ? undefined
        : all
          ? all.max_queued
          : fleet.every((v) => typeof v === "number")
            ? Math.max(0, ...fleet.map(Number))
            : null;
      const startIso = rs.find((r) => typeof r.covered_from === "string")?.covered_from;
      const start = startIso ? Math.max(h, Date.parse(startIso)) : h;
      firstCoveredMs ??= start;
      const end = Math.min(h + HOUR_MS, toMs);
      if (recent && host) {
        // Idle-while-queued is stored against the whole fleet's idle capacity; with a host filter, and
        // while raw samples remain, recompute it against THAT host's idle capacity (#1265).
        const iwq = (jobType ? computeWindow(db, jobType, start, end, host) : aggregateWindow(db, types, start, end, host)).idleWhileQueuedMinutes;
        rs = rs.map((r) => ({ ...r, idle_while_queued_minutes: iwq }));
      }
      points.push(foldHour(t, rs, Math.max(0, end - start) / 60_000, hostMin, exactMax));
      const parsed = rs.map((r) => parseWaitHist(r.wait_hist));
      hists.push(parsed.every((x) => x !== null) ? mergeWaitHists(parsed.filter((x) => x !== null)) : null);
    }
    coveredToMs = points.length === 0 ? toMs : Math.min(toMs, Date.parse(points[points.length - 1].t) + HOUR_MS);
  }
  // The denominator is the time actually covered by buckets, matching the numerators' bounds.
  const totalMin = points.reduce((n, p) => n + p.coveredMinutes, 0);
  const sum = (f: (p: (typeof points)[number]) => number) => points.reduce((s, p) => s + f(p), 0);
  const pct = (v: number) => (totalMin > 0 ? round2(Math.min(100, (v / totalMin) * 100)) : null);
  // Coverage: every tile describes the SAME span — from the first sampled instant to the end of the
  // last bucket. The p90 wait is read from the activation ledger, which may reach further back than
  // the samples, so it is CLAMPED to that span rather than reported over the full range (issue #1343).
  const coveredFromMs = points.length === 0 ? null : Math.max(fromMs, firstCoveredMs ?? Date.parse(points[0].t));
  // The ledger keeps attempts for 30 days; hours older than that only survive as hourly p90s. Read
  // exact waits where the ledger reaches, and fold in the older hours' p90s flagged approximate.
  const rawCutoffMs = toMs - ACTIVATION_LEDGER_RETENTION_MS;
  // When the cutoff truncates coverage, align it UP to the next hour boundary: the straddling hour
  // contributes its whole stored distribution, so the ledger must start where that hour ends —
  // overlapping intervals would count the hour's post-cutoff activations twice (#1265).
  const ledgerFromMs =
    coveredFromMs === null
      ? null
      : rawCutoffMs > coveredFromMs
        ? Math.max(coveredFromMs, Math.ceil(rawCutoffMs / HOUR_MS) * HOUR_MS)
        : coveredFromMs;
  const waits =
    ledgerFromMs === null || ledgerFromMs >= coveredToMs
      ? []
      : activationWaits(db, jobType, new Date(ledgerFromMs).toISOString(), new Date(coveredToMs).toISOString());
  // Only when the ledger cutoff actually truncates coverage: every hour STARTING before it (including
  // the hour straddling the cutoff, whose earlier activations were pruned) contributes its stored wait
  // distribution, pooled with the exact ledger waits (#1265). A legacy hour without a distribution
  // contributes only its hourly p90, and the tile is then flagged approximate.
  const ledgerTruncated = ledgerFromMs !== null && coveredFromMs !== null && ledgerFromMs > coveredFromMs;
  const olderHists: WaitHist[] = [];
  const olderP90s: number[] = [];
  if (ledgerTruncated) {
    points.forEach((p, i) => {
      if (Date.parse(p.t) >= ledgerFromMs) return;
      const hist = hists[i];
      if (hist) olderHists.push(hist);
      else if (p.waitP90S !== null) olderP90s.push(Number(p.waitP90S));
    });
  }
  const pooledP90 = histPercentile(mergeWaitHists([waitHist(waits), ...olderHists]), 90);
  const waitP90S = olderP90s.length ? Math.max(pooledP90 ?? 0, ...olderP90s) : pooledP90;
  const idleSlotMin = sum((p) => p.idleSlotMinutes);
  const busySlotMin = sum((p) => p.busySlotMinutes);
  return {
    since: opts.since,
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    jobType,
    host,
    source,
    jobTypes: [...knownTypes].sort(),
    hosts,
    tiles: {
      pctTimeIdle: pct(sum((p) => p.idleMinutes)),
      pctTimeQueued: pct(sum((p) => p.queuedMinutes)),
      pctTimeIdleWhileQueued: pct(sum((p) => p.idleWhileQueuedMinutes)),
      utilisationPct: idleSlotMin + busySlotMin > 0 ? round2((busySlotMin / (idleSlotMin + busySlotMin)) * 100) : null,
      waitP90S,
      waitP90Approx: olderP90s.length > 0,
      deepestQueue: Math.max(0, ...points.map((p) => p.maxQueued)),
      deepestQueueApprox: points.some((p) => p.maxQueuedApprox),
      coveredFrom: coveredFromMs === null ? null : new Date(coveredFromMs).toISOString(),
      coveredMinutes: round2(totalMin),
    },
    series: points.map(
      ({ queuedMinutes: _q, idleMinutes: _i, coveredMinutes: _c, idleSlotMinutes: _is, busySlotMinutes: _bs, maxQueuedApprox: _a, ...p }) => p,
    ),
  };
}
