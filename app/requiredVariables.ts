// Required job variables at the worker boundary (issue #1369).
//
// When the engine hands a job stale or missing variables, a worker must FAIL THE JOB loudly rather
// than turn the missing value into a business outcome (e.g. `record-feature` recording `blocked`
// with no reason) or let it reach a downstream SQL `NOT NULL` constraint / message-correlation
// error. Throwing from a handler fails the job; the engine retries it and then raises an incident
// that names the variable. This is the ONE canonical check every worker's required inputs go
// through, so the error text and the "absent/null/blank" rule cannot drift between workers.

/** Thrown when a job lacks a variable its worker requires. */
export class MissingRequiredVariableError extends Error {
  readonly variable: string;
  readonly jobType: string;
  constructor(jobType: string, variable: string, received: unknown) {
    const got = received === undefined ? "absent" : JSON.stringify(received);
    super(`${jobType}: required variable \`${variable}\` missing; engine returned ${got}`);
    this.name = "MissingRequiredVariableError";
    this.variable = variable;
    this.jobType = jobType;
  }
}

/** True when `v` carries no usable value: absent, null, or a blank string. */
export const isMissing = (v: unknown): boolean =>
  v === undefined || v === null || (typeof v === "string" && v.trim() === "");

/** Assert every named variable is present (non-null, non-blank) on `vars`; throw
 *  {@link MissingRequiredVariableError} for the first that is not. */
export function requireVariables(jobType: string, vars: object, names: readonly string[]): void {
  const rec = new Map<string, unknown>(Object.entries(vars));
  for (const name of names) {
    const v = rec.get(name);
    if (isMissing(v)) throw new MissingRequiredVariableError(jobType, name, v);
  }
}
