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

/** Fold one poll observation of an open job into the history. Idempotent on a steady lease. */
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
  const lapsed = current.lease_until != null && current.lease_until < o.now;
  const newLease = o.deadline != null && o.deadline !== current.lease_until;
  if (worker !== current.worker || (lapsed && newLease)) {
    // Taken by another worker, or re-taken after the previous lease expired: a reactivation.
    close(db, current.id, current.lease_until && current.lease_until < o.now ? current.lease_until : o.now, "timed_out");
    open(db, o, worker);
    return;
  }
  // Same lease (or the same worker extending it): advance the deadline and last-seen stamp.
  db.run("UPDATE job_activation_events SET lease_until = ?, last_seen_at = ? WHERE id = ?", [o.deadline ?? current.lease_until, o.now, current.id]);
}

/** After a COMPLETE sweep: close every open lease whose job is no longer open (completed, failed or
 * cancelled — the job search cannot tell which). Returns rows closed. */
export function closeVanishedActivations(db: SqliteDb, liveJobKeys: readonly string[], now: string): number {
  return db.run(
    "UPDATE job_activation_events SET ended_at = ?, end_reason = 'ended' WHERE ended_at IS NULL AND job_key NOT IN (SELECT value FROM json_each(?))",
    [now, JSON.stringify([...new Set(liveJobKeys)])],
  ).changes;
}

/** Retention of closed activation rows. */
export const JOB_ACTIVATION_EVENTS_RETENTION_MS = 14 * 86_400_000;
/** Hard cap on retained rows, so a churning fleet cannot grow the table without bound inside the window. */
export const JOB_ACTIVATION_EVENTS_MAX_ROWS = 20_000;

/** Truncate the history: drop closed rows older than the retention, then the oldest closed rows beyond
 * the row cap. Open leases are never dropped. Returns rows deleted. */
export function pruneJobActivationEvents(db: SqliteDb, nowMs: number, maxRows: number = JOB_ACTIVATION_EVENTS_MAX_ROWS): number {
  const cut = new Date(nowMs - JOB_ACTIVATION_EVENTS_RETENTION_MS).toISOString();
  let deleted = db.run("DELETE FROM job_activation_events WHERE ended_at IS NOT NULL AND ended_at < ?", [cut]).changes;
  const total = db.all<{ n: number }>("SELECT COUNT(*) AS n FROM job_activation_events")[0]?.n ?? 0;
  if (total > maxRows) {
    deleted += db.run(
      `DELETE FROM job_activation_events WHERE id IN (
         SELECT id FROM job_activation_events WHERE ended_at IS NOT NULL ORDER BY activated_at ASC LIMIT ?)`,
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
