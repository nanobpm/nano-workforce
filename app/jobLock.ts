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
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import type { AppManifest, CompleteFailure, EngineClient, RegisterWorkerOptions } from "@nanobpm/urban";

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

// ── Completion-seam classification (issue #1727) ──────────────────────────────────────────────────
// urban (>= 0.113.2) hands every failed `job.complete` to a `registerWorker` `onCompleteFailure` hook
// with its HTTP status. The app classifies it there, so the counter covers EVERY failed completion, not
// only the lock overruns the worker wrapper can see. The wrapper's overrun record (by job key) is what
// tells an expired lock apart from a cancelled/terminated instance or a duplicate delivery.

/** Why a completion failed. `lock-expired`: the handler overran its lock (the engine re-activated the
 * job). `not-found`: a 404 with no overrun — the instance was cancelled/terminated, or another delivery
 * already completed the job. `conflict`: a 409 — a duplicate completion. `transport`: anything else. */
export type CompleteFailureCause = "lock-expired" | "not-found" | "conflict" | "transport";

// Issue #1727: the overrun record belongs to ONE delivery, never to a job key. Two deliveries of the
// same key can overlap (urban runs parallel deliveries and awaits each completion before reporting its
// failure), so a key-scoped marker could be cleared — or inherited — by a sibling delivery. Each
// delivery gets its own record via AsyncLocalStorage, and a delivery that overran is remembered by its
// own job OBJECT (the one urban passes to both the handler and `onCompleteFailure`) in a WeakSet: no
// cross-delivery sharing, and nothing leaks once the delivery is gone.
interface DeliveryRecord {
  overran: boolean;
}
const deliveryScope = new AsyncLocalStorage<DeliveryRecord>();
const overranDeliveries = new WeakSet<object>();

/** Mark the CURRENT delivery as having overrun its lock (a no-op outside a classified delivery). */
export function noteJobLockOverrun(): void {
  const rec = deliveryScope.getStore();
  if (rec) rec.overran = true;
}

/** Run one delivery's handler with its own overrun record; remember `job` iff the handler resolved
 * after overrunning (a rejected handler never reaches the completion seam). */
export async function runClassifiedDelivery<T>(job: object, fn: () => Promise<T> | T): Promise<T> {
  const rec: DeliveryRecord = { overran: false };
  const out = await deliveryScope.run(rec, async () => await fn());
  if (rec.overran) overranDeliveries.add(job);
  return out;
}

/** Classify one failed completion from its HTTP status and delivery job (consumes the overrun record). */
export function classifyCompleteFailure(status: number | undefined, job: object): CompleteFailureCause {
  const overran = overranDeliveries.delete(job);
  if (status === 404) return overran ? "lock-expired" : "not-found";
  if (status === 409) return "conflict";
  return "transport";
}

const completeFailures = new Map<string, number>();

/** Count one failed completion for `jobType` with `cause`; returns the running total for that pair. */
export function recordCompleteFailure(jobType: string, cause: CompleteFailureCause): number {
  const key = `${jobType}:${cause}`;
  const n = (completeFailures.get(key) ?? 0) + 1;
  completeFailures.set(key, n);
  return n;
}

/** Failed completions, keyed `<jobType>:<cause>`. */
export function completeFailureCounts(): Record<string, number> {
  return Object.fromEntries(completeFailures);
}

/** Test seam: reset the completion-failure counters and overrun records. */
export function resetCompleteFailureCounts(): void {
  completeFailures.clear();
}

type Log = (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;

/** The `onCompleteFailure` hook: classify, count and log one failed completion. */
export function makeCompleteFailureHook(log: Log): NonNullable<RegisterWorkerOptions["onCompleteFailure"]> {
  return (failure: CompleteFailure): void => {
    const { job, status } = failure;
    const cause = classifyCompleteFailure(status, job);
    const total = recordCompleteFailure(job.jobType, cause);
    log("warn", `complete ${job.jobType} failed (${cause})`, {
      jobKey: job.jobKey,
      processInstanceKey: job.processInstanceKey,
      status,
      cause,
      failuresForTypeAndCause: total,
    });
  };
}

/** Wrap `engine` so every worker it registers carries the completion-failure hook (a caller's own hook
 * still runs after it). Mutates and returns the same client, so every holder shares the wiring. */
export function withCompleteFailureClassifier<E extends Pick<EngineClient, "registerWorker">>(engine: E, log: Log): E {
  const register = engine.registerWorker.bind(engine);
  const hook = makeCompleteFailureHook(log);
  engine.registerWorker = (jobType, handler, options) => {
    const own = options?.onCompleteFailure;
    return register(jobType, (job) => runClassifiedDelivery(job, () => handler(job)), {
      ...options,
      onCompleteFailure: async (failure) => {
        hook(failure);
        if (own) await own(failure);
      },
    });
  };
  return engine;
}
