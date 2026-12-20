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

/** Time `fn` into `phase` (accumulating, so a phase entered twice sums). A missing `timings` is a no-op. */
export async function timePhase<T>(
  timings: StartTimings | undefined,
  phase: StartPhase,
  fn: () => Promise<T>,
  clock: () => number = Date.now,
): Promise<T> {
  if (!timings) return fn();
  const t0 = clock();
  try {
    return await fn();
  } finally {
    timings.phases[phase] = (timings.phases[phase] ?? 0) + (clock() - t0);
  }
}

/** The structured fields of the one per-start timing line: each phase in ms plus the total. */
export function startTimingFields(timings: StartTimings, clock: () => number = Date.now): Record<string, number> {
  const fields: Record<string, number> = {};
  for (const [phase, ms] of Object.entries(timings.phases)) fields[`${phase}Ms`] = ms;
  fields.totalMs = clock() - timings.startedAt;
  return fields;
}
