// In-flight request coalescing (issue #1731): an identical request that arrives while an earlier one is
// still running JOINS it instead of running a second time. Used by `startFeature` so a client retry or
// proxy replay of one start cannot multiply the intake (admission, engine start, intake log line).

/** Canonical, key-order-independent, LOSSLESS fingerprint of a request body. Serialised directly (never
 *  via an intermediate object, which would drop an own `__proto__` key), and every value kind that
 *  JSON.stringify would collapse (non-finite numbers, -0, undefined, bigint) gets its own token, so
 *  two different bodies can never share one in-flight response. */
export function requestFingerprint(body: unknown): string {
  return canonical(body);
}

function canonical(v: unknown): string {
  if (v === undefined) return "u";
  if (typeof v === "number") {
    if (Number.isNaN(v)) return "n:NaN";
    if (Object.is(v, -0)) return "n:-0";
    return Number.isFinite(v) ? JSON.stringify(v) : `n:${v > 0 ? "+" : "-"}Infinity`;
  }
  if (typeof v === "bigint") return `b:${v}`;
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const keys = Object.keys(v).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(Reflect.get(v, k))}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? `x:${typeof v}`;
}

/** Run `fn` under `key`, or join the run already in flight for `key`. The entry is removed once it
 *  settles, so a LATER identical request runs afresh (its own idempotency then applies). */
export async function coalesceInFlight<T>(
  inFlight: Map<string, Promise<T>>,
  key: string,
  fn: () => Promise<T>,
): Promise<{ value: T; joined: boolean }> {
  const existing = inFlight.get(key);
  if (existing) return { value: await existing, joined: true };
  const p = fn();
  inFlight.set(key, p);
  try {
    return { value: await p, joined: false };
  } finally {
    if (inFlight.get(key) === p) inFlight.delete(key);
  }
}
