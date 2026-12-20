// Per-phase start-latency timings (issue #1723). One feature start emits ONE structured log line with
// how long each phase took, so a slow start is attributable (lock wait vs. GitHub reads vs. engine).

export type StartPhase = "githubReads" | "lockWait" | "admission" | "engineCreate";

export interface StartTimings {
  readonly startedAt: number;
  phases: Partial<Record<StartPhase, number>>;
}

export function newStartTimings(clock: () => number = Date.now): StartTimings {
  return { startedAt: clock(), phases: {} };
}

/** Time `fn` into `phase` (accumulating, so a phase entered twice sums). A missing `timings` is a no-op.
 *  Phases report EXCLUSIVE (self) time: any phase timed while `fn` runs (a nested `timePhase`, or a
 *  direct write) is subtracted from this phase, so an outer phase never double-counts an inner one. */
export async function timePhase<T>(
  timings: StartTimings | undefined,
  phase: StartPhase,
  fn: () => Promise<T>,
  clock: () => number = Date.now,
): Promise<T> {
  if (!timings) return fn();
  const t0 = clock();
  const otherBefore = sumOtherPhases(timings, phase);
  const selfBefore = timings.phases[phase] ?? 0;
  try {
    return await fn();
  } finally {
    const elapsed = clock() - t0;
    const nestedOther = sumOtherPhases(timings, phase) - otherBefore;
    const nestedSelf = (timings.phases[phase] ?? 0) - selfBefore;
    timings.phases[phase] = selfBefore + nestedSelf + Math.max(0, elapsed - nestedOther - nestedSelf);
  }
}

/** The structured fields of the one per-start timing line: each phase in ms plus the total. */
export function startTimingFields(timings: StartTimings, clock: () => number = Date.now): Record<string, number> {
  const fields: Record<string, number> = {};
  for (const [phase, ms] of Object.entries(timings.phases)) fields[`${phase}Ms`] = ms;
  fields.totalMs = clock() - timings.startedAt;
  return fields;
}

function sumOtherPhases(timings: StartTimings, phase: StartPhase): number {
  let sum = 0;
  for (const [p, ms] of Object.entries(timings.phases)) if (p !== phase) sum += ms ?? 0;
  return sum;
}
