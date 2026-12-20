// Job-lock budget for embedded service workers (issue #1724).
//
// The engine locks an activated job for its declared `timeoutMs` (nano.app.json `workers[]`), else the
// SDK default of 60 s. A handler that outlives that lock loses the job: the engine re-activates it, and
// the late `completeJob` 404s ("complete <type> failed; leaving job for engine redelivery") — the work
// (and any GitHub side effect) is done, but its result is thrown away and the job runs again.
//
// Two guards over the ONE worker wrapper (`retryingGithubWorker`):
//  1. The transport-level transient read retry is bounded by the job's lock deadline, so backoff can no
//     longer stretch a handler past its lock (the retry budget was 4 attempts with no wall-clock bound).
//  2. A handler that still overruns its lock is CLASSIFIED (`lock-expired`) and counted per job type,
//     so the 404 rate is visible ({@link jobLockOverrunCounts}) instead of only an upstream error line.
import { readFileSync } from "node:fs";
import type { AppManifest } from "@nanobpm/urban";

const APP_MANIFEST: AppManifest = JSON.parse(readFileSync(new URL("../nano.app.json", import.meta.url), "utf8"));

/** The nano SDK's job lock when a worker declares no `timeoutMs`. */
export const SDK_DEFAULT_JOB_TIMEOUT_MS = 60_000;

/** Headroom kept between the read-retry deadline and the lock expiry, for the completion round-trip. */
export const LOCK_SAFETY_MARGIN_MS = 5_000;

const declaredTimeouts = new Map<string, number>();
for (const w of APP_MANIFEST.workers ?? []) {
  if (typeof w.taskType === "string" && typeof w.timeoutMs === "number") declaredTimeouts.set(w.taskType, w.timeoutMs);
}

/** The lock the engine holds for an activated job of `jobType` — derived from the manifest, the one source. */
export function jobLockTimeoutMs(jobType: string | null | undefined): number {
  return (jobType ? declaredTimeouts.get(jobType) : undefined) ?? SDK_DEFAULT_JOB_TIMEOUT_MS;
}

/** The wall-clock instant after which retrying would push a job started at `startedAt` past its lock. */
export function jobRetryDeadline(jobType: string | null | undefined, startedAt: number): number {
  return startedAt + Math.max(0, jobLockTimeoutMs(jobType) - LOCK_SAFETY_MARGIN_MS);
}

export type JobCompletionRisk = "ok" | "lock-expired";

/** Classify a finished handler run: past its lock, the engine has re-activated the job and the
 * completion will 404. */
export function classifyJobRun(jobType: string | null | undefined, elapsedMs: number): JobCompletionRisk {
  return elapsedMs >= jobLockTimeoutMs(jobType) ? "lock-expired" : "ok";
}

const overruns = new Map<string, number>();

/** Count one lock overrun for `jobType`; returns the running total for that type. */
export function recordJobLockOverrun(jobType: string): number {
  const n = (overruns.get(jobType) ?? 0) + 1;
  overruns.set(jobType, n);
  return n;
}

/** Per-type counts of handler runs that overran their job lock (and so 404 on completion). */
export function jobLockOverrunCounts(): Record<string, number> {
  return Object.fromEntries(overruns);
}

/** Test seam: reset the in-process counters. */
export function resetJobLockOverrunCounts(): void {
  overruns.clear();
}
