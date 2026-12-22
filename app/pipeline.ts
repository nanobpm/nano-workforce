// The queue and the PR lifecycle count different things: never add jobs, slots and PRs.
import type { SqliteDb } from "@nanobpm/agentic/presence";
import type { CapacityRange, CapacityState } from "./capacity.ts";
import { MERGE_STAGE_STATUSES, TERMINAL_STATUSES } from "./deliveryStatuses.ts";
import { trackingTargetFor } from "./instanceTracking.ts";
import { isOrphanedPr } from "./prProjection.ts";

const MINUTE = 60_000;
const DAYS = { "24h": 1, "7d": 7, "30d": 30, "90d": 90 };
const stages = [
  "idle",
  "busy",
  "ready",
  "convergence",
  "review",
  "dependencies",
  "merge_wait",
  "merging",
  "attention",
  "other",
] as const;
const tracking = trackingTargetFor("pull_requests").view;

// Only called after a complete job scan. A missing minute is unknown, never carried forward.
export function recordPipeline(db: SqliteDb, state: CapacityState, now: number) {
  const minute = Math.floor(now / MINUTE);
  if (db.all("SELECT 1 FROM pipeline_samples WHERE minute=?", [minute]).length) return;
  const counts = {
    idle: 0,
    busy: 0,
    ready: 0,
    convergence: 0,
    review: 0,
    dependencies: 0,
    merge_wait: 0,
    merging: 0,
    attention: 0,
    other: 0,
  };
  for (const h of state.hosts) {
    counts.idle += h.idleSlots;
    counts.busy += h.slots - h.idleSlots;
  }
  for (const t of state.types) counts.ready += t.queued;
  const rows = db.all<{ stage: string; n: number }>(
    `SELECT CASE WHEN incident_key IS NOT NULL THEN 'incident' ELSE derived_status END AS stage, COUNT(*) AS n FROM "${tracking}" WHERE derived_status NOT IN (${
      TERMINAL_STATUSES.map(() => "?").join(",")
    }) GROUP BY 1`,
    [...TERMINAL_STATUSES],
  );
  for (const { stage, n } of rows) {
    switch (stage) {
      case "converging":
        counts.convergence += n;
        break;
      case "waiting_review":
        counts.review += n;
        break;
      case "waiting_deps":
        counts.dependencies += n;
        break;
      case "merging":
        counts.merging += n;
        break;
      case "incident":
      case "escalated":
        counts.attention += n;
        break;
      default:
        if (MERGE_STAGE_STATUSES.includes(stage)) counts.merge_wait += n;
        else counts.other += n;
    }
  }
  // An orphaned PR (engine loop gone, base row still in flight, no own termination reason) derives a
  // terminal status but still needs a human, exactly as the Convergence tab surfaces it: count it
  // under attention through the ONE canonical predicate.
  const terminal = db.all<Parameters<typeof isOrphanedPr>[0]>(
    `SELECT status,derived_status,process_key,termination_reason,termination_process_key,merged_at,acknowledged_at FROM "${tracking}" WHERE derived_status IN (${
      TERMINAL_STATUSES.map(() => "?").join(",")
    }) AND status <> derived_status`,
    [...TERMINAL_STATUSES],
  );
  counts.attention += terminal.filter(isOrphanedPr).length;
  db.run(
    `INSERT OR IGNORE INTO pipeline_samples (minute,observed,${stages.join(",")}) VALUES (?,?,${
      stages.map(() => "?").join(",")
    })`,
    [minute, now, ...stages.map((k) => counts[k])],
  );
  db.run("DELETE FROM pipeline_samples WHERE minute <= ?", [minute - 90 * 1440]);
}

type Levels = Record<(typeof stages)[number], number>;
export function pipelineSummary(db: SqliteDb, since: CapacityRange, now: number) {
  const end = Math.floor(now / MINUTE), start = end + 1 - DAYS[since] * 1440;
  const step = since === "24h" ? 15 : since === "7d" ? 60 : 1440;
  const latest = db.all<Levels & { observed: number }>(
    `SELECT observed,${stages.join(",")} FROM pipeline_samples WHERE minute BETWEEN ? AND ? ORDER BY minute DESC LIMIT 1`,
    [start, end],
  )[0];
  const series = db.all<Levels & { bucket: number; samples: number; spare: number; contended: number; unclaimed: number }>(
    `SELECT (minute / ${step}) * ${step} AS bucket, count(*) AS samples,
 SUM(idle>0 AND ready=0) AS spare, SUM(idle=0 AND busy>0 AND ready>0) AS contended,
 SUM(idle>0 AND ready>0) AS unclaimed,
 ${stages.map((k) => `ROUND(AVG(${k}),2) AS ${k}`).join(",")}
 FROM pipeline_samples WHERE minute BETWEEN ? AND ? GROUP BY 1 ORDER BY 1`,
    [start, end],
  );
  // Issue #1717: the sample's age is derived from its own observation time — an old sample is never
  // relabelled as fresh.
  const ageMs = latest ? Math.max(0, now - latest.observed) : null;
  return { since, now, start, end, step, latest: latest ?? null, ageMs, series };
}
