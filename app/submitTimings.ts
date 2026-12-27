// Per-step timings for a convergence submit (issue #1858).
//
// A submit answers only after several GitHub reads and lock waits. When one of them stalls (e.g. a
// dropped connect to the API), the operator previously had no way to tell which. `withSubmitTimer`
// opens a timing scope (AsyncLocalStorage, so nested helpers contribute without threading a handle);
// `timeStep` records one named step's duration in the active scope (a no-op passthrough outside one).
// On exit the scope logs the total and every step, and WARNS when the total exceeds the threshold.

import { AsyncLocalStorage } from "node:async_hooks";

/** A submit slower than this logs a warning with its per-step durations. */
export const SLOW_SUBMIT_WARN_MS = 2_000;

export interface SubmitTimingLog {
  info(msg: string): void;
  warn(msg: string): void;
}

interface Scope {
  readonly steps: Array<[string, number]>;
}

const storage = new AsyncLocalStorage<Scope>();

/** Record a step's duration (ms) in the active scope; repeated names accumulate. */
export function recordStep(name: string, ms: number): void {
  const scope = storage.getStore();
  if (!scope) return;
  const existing = scope.steps.find(([n]) => n === name);
  if (existing) existing[1] += ms;
  else scope.steps.push([name, ms]);
}

/** Run `fn`, recording its duration as step `name` (also on failure). */
export async function timeStep<T>(name: string, fn: () => Promise<T>, now: () => number = Date.now): Promise<T> {
  const t0 = now();
  try {
    return await fn();
  } finally {
    recordStep(name, now() - t0);
  }
}

/** Format the timing line: `<label> took 2345ms (fork-preflight=1200ms, pr-meta=900ms, …)`. */
export function formatTimings(label: string, totalMs: number, steps: ReadonlyArray<readonly [string, number]>): string {
  const parts = steps.map(([n, ms]) => `${n}=${Math.round(ms)}ms`).join(", ");
  return `${label} took ${Math.round(totalMs)}ms${parts ? ` (${parts})` : ""}`;
}

/** Open a timing scope around a submit; logs the total + steps on exit (warn above `warnMs`). A
 *  nested call joins the outer scope instead of logging twice. */
export async function withSubmitTimer<T>(
  label: string,
  fn: () => Promise<T>,
  log: SubmitTimingLog = { info: (m) => console.log(m), warn: (m) => console.warn(m) },
  opts: { warnMs?: number; now?: () => number } = {},
): Promise<T> {
  if (storage.getStore()) return await fn();
  const now = opts.now ?? Date.now;
  const scope: Scope = { steps: [] };
  const t0 = now();
  try {
    return await storage.run(scope, fn);
  } finally {
    const total = now() - t0;
    const line = formatTimings(`[submit-timing] ${label}`, total, scope.steps);
    if (total > (opts.warnMs ?? SLOW_SUBMIT_WARN_MS)) log.warn(`${line} — slow submit`);
    else log.info(line);
  }
}
