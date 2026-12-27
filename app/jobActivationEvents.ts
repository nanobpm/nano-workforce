// Job-activation history (issue #683): one row per ACTIVATION (lease) of an open agent job, so an
// operator can see that a job timed out and was reactivated — possibly on another worker — instead of a
// silent gap in a transcript that reuses the same `job:<key>` stream.
//
// Derived from the activation poll pass's existing engine read (`worker` + `deadline` per open job, the
// signal migrations 005/119 use): no second source of truth, no engine or BPMN change. Advisory only —
// nothing gates on it. Bounded by `pruneJobActivationEvents` on the hourly schedule.
import type { SqliteDb } from "@nanobpm/agentic/presence";

export type ActivationEndReason = "timed_out" | "ended";

export interface JobActivationEvent {
  id: string;
  job_key: string;
  attempt: number;
  process_instance_key: string;
  job_type: string;
  element_id: string | null;
  worker: string;
  activated_at: string;
  lease_until: string | null;
  last_seen_at: string;
  ended_at: string | null;
  end_reason: ActivationEndReason | null;
  job_gone_at: string | null;
}

export interface JobObservation {
  jobKey: string;
  processInstanceKey: string;
  jobType: string;
  elementId?: string | null;
  /** The leasing worker; null/empty while the job is queued. */
  worker: string | null;
  /** The lock deadline (ISO); null while queued. */
  deadline: string | null;
  now: string;
}

function openRow(db: SqliteDb, jobKey: string): JobActivationEvent | undefined {
  return db.all<JobActivationEvent>(
    "SELECT * FROM job_activation_events WHERE job_key = ? AND ended_at IS NULL ORDER BY attempt DESC LIMIT 1",
    [jobKey],
  )[0];
}

function close(db: SqliteDb, id: string, at: string, reason: ActivationEndReason): void {
  db.run("UPDATE job_activation_events SET ended_at = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL", [at, reason, id]);
}

function open(db: SqliteDb, o: JobObservation, worker: string): void {
  const max = db.all<{ m: number | null }>("SELECT MAX(attempt) AS m FROM job_activation_events WHERE job_key = ?", [o.jobKey])[0]?.m ?? 0;
  const attempt = max + 1;
  db.run(
    `INSERT INTO job_activation_events
       (id, job_key, attempt, process_instance_key, job_type, element_id, worker, activated_at, lease_until, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [`${o.jobKey}:${attempt}`, o.jobKey, attempt, o.processInstanceKey, o.jobType.split("@")[0], o.elementId ?? null, worker, o.now, o.deadline, o.now],
  );
}

/** An ISO instant normalised to UTC `Z` form, or null when unparseable. Lease deadlines are compared
 * as instants, never as raw strings: an offset deadline (`+02:00`) sorts wrongly as text. */
function instant(iso: string | null): number | null {
  if (iso == null) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** Fold one poll observation of an open job into the history. Idempotent on a steady lease.
 *
 * A timeout is recorded only on a CONFIRMED lease boundary: the job seen back in the queue, or leased
 * by a different worker. A same-worker deadline that lapsed between two polls is NOT counted: the
 * worker may simply have renewed it, and the job search cannot tell a renewal from a re-take (accepted
 * limit — a same-worker re-take between two polls reads as one longer lease). */
export function recordJobActivationObservation(db: SqliteDb, o: JobObservation): void {
  const worker = o.worker && o.worker.length > 0 ? o.worker : null;
  const current = openRow(db, o.jobKey);
  if (!worker) {
    // Back in the queue: the open lease lapsed without a completion.
    if (current) close(db, current.id, o.now, "timed_out");
    return;
  }
  if (!current) {
    open(db, o, worker);
    return;
  }
  if (worker !== current.worker) {
    // Taken by another worker: the previous lease timed out. End it at its deadline when that is the
    // earlier instant, else at this observation.
    const deadlineMs = instant(current.lease_until);
    const nowMs = instant(o.now);
    const endedAt = deadlineMs != null && nowMs != null && deadlineMs < nowMs ? new Date(deadlineMs).toISOString() : o.now;
    close(db, current.id, endedAt, "timed_out");
    open(db, o, worker);
    return;
  }
  // Same worker: the same lease (possibly extended). Advance the deadline and last-seen stamp.
  db.run("UPDATE job_activation_events SET lease_until = ?, last_seen_at = ? WHERE id = ?", [o.deadline ?? current.lease_until, o.now, current.id]);
}

/** Job keys a COMPLETE sweep did not see that the history still tracks: an open lease, or a latest
 * attempt that timed out with the job not yet confirmed gone (it may still be queued). The caller must
 * CONFIRM each is really gone from the engine (offset paging can skip a live job) before
 * {@link markActivationJobsGone}. */
export function unseenActivationJobKeys(db: SqliteDb, liveJobKeys: readonly string[], limit = 100): string[] {
  return db
    .all<{ job_key: string }>(
      `SELECT DISTINCT e.job_key FROM job_activation_events e
        WHERE e.job_gone_at IS NULL
          AND e.attempt = (SELECT MAX(attempt) FROM job_activation_events x WHERE x.job_key = e.job_key)
          AND e.job_key NOT IN (SELECT value FROM json_each(?))
        ORDER BY e.job_key LIMIT ?`,
      [JSON.stringify([...new Set(liveJobKeys)]), limit],
    )
    .map((r) => r.job_key);
}

/** Mark CONFIRMED-gone jobs (completed, failed or cancelled — the job search cannot tell which): close
 * an open lease as `ended` and stamp `job_gone_at`, which releases the job's rows to pruning. Returns
 * the open leases closed. */
export function markActivationJobsGone(db: SqliteDb, goneJobKeys: readonly string[], now: string): number {
  const keys = JSON.stringify([...new Set(goneJobKeys)]);
  const closed = db.run(
    "UPDATE job_activation_events SET ended_at = ?, end_reason = 'ended' WHERE ended_at IS NULL AND job_key IN (SELECT value FROM json_each(?))",
    [now, keys],
  ).changes;
  db.run("UPDATE job_activation_events SET job_gone_at = ? WHERE job_gone_at IS NULL AND job_key IN (SELECT value FROM json_each(?))", [now, keys]);
  return closed;
}

/** Test/one-shot convenience: every unseen job is taken as confirmed gone. */
export function closeVanishedActivations(db: SqliteDb, liveJobKeys: readonly string[], now: string): number {
  return markActivationJobsGone(db, unseenActivationJobKeys(db, liveJobKeys, Number.MAX_SAFE_INTEGER), now);
}

/** Retention of activation rows: closed ones, and those of an ABANDONED job (see
 * {@link pruneJobActivationEvents}). */
export const JOB_ACTIVATION_EVENTS_RETENTION_MS = 14 * 86_400_000;
/** Hard cap on retained rows, so a churning fleet cannot grow the table without bound inside the window. */
export const JOB_ACTIVATION_EVENTS_MAX_ROWS = 20_000;

/** Truncate the history: drop rows older than the retention, then the oldest closed rows beyond the row
 * cap. An open lease, and the latest attempt of a job not yet confirmed gone (its attempt number is the
 * watermark the next reactivation counts from), are kept while the job is live or inside the retention.
 *
 * Past it, a job absent from `liveJobKeys` is ABANDONED and its rows go too, open or not (issue #1992):
 * its absence may never get confirmed (a targeted read that keeps failing), so waiting for `job_gone_at`
 * would keep them forever. `liveJobKeys` must therefore come from a COMPLETE sweep. Returns rows deleted. */
export function pruneJobActivationEvents(
  db: SqliteDb,
  nowMs: number,
  liveJobKeys: readonly string[],
  maxRows: number = JOB_ACTIVATION_EVENTS_MAX_ROWS,
): number {
  const cut = new Date(nowMs - JOB_ACTIVATION_EVENTS_RETENTION_MS).toISOString();
  const prunable = `ended_at IS NOT NULL AND NOT (job_gone_at IS NULL
    AND attempt = (SELECT MAX(attempt) FROM job_activation_events x WHERE x.job_key = job_activation_events.job_key))`;
  let deleted = db.run(
    `DELETE FROM job_activation_events WHERE COALESCE(ended_at, last_seen_at) < ?
       AND ((${prunable}) OR job_key NOT IN (SELECT value FROM json_each(?)))`,
    [cut, JSON.stringify([...new Set(liveJobKeys)])],
  ).changes;
  const total = db.all<{ n: number }>("SELECT COUNT(*) AS n FROM job_activation_events")[0]?.n ?? 0;
  if (total > maxRows) {
    deleted += db.run(
      `DELETE FROM job_activation_events WHERE id IN (
         SELECT id FROM job_activation_events WHERE ${prunable} ORDER BY activated_at ASC LIMIT ?)`,
      [total - maxRows],
    ).changes;
  }
  return deleted;
}

export interface JobActivationStats {
  job_type: string;
  activations: number;
  jobs: number;
  reactivations: number;
  timeouts: number;
  open_leases: number;
  avg_held_s: number | null;
  last_activated_at: string | null;
}

/** Per-job-type stats over the retained window (the `job_activation_stats_view`, migration 295). */
export function jobActivationStats(db: SqliteDb): JobActivationStats[] {
  return db.all<JobActivationStats>("SELECT * FROM job_activation_stats_view ORDER BY job_type");
}

/** The activation timeline of one job, oldest first. */
export function jobActivationTimeline(db: SqliteDb, jobKey: string): JobActivationEvent[] {
  return db.all<JobActivationEvent>("SELECT * FROM job_activation_events WHERE job_key = ? ORDER BY attempt", [jobKey]);
}
