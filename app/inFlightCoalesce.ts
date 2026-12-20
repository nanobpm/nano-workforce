// In-flight request coalescing (issue #1731): an identical request that arrives while an earlier one is
// still running JOINS it instead of running a second time. Used by `startFeature` so a client retry or
// proxy replay of one start cannot multiply the intake (admission, engine start, intake log line).

/** Canonical, key-order-independent JSON fingerprint of a request body. */
export function requestFingerprint(body: unknown): string {
  return JSON.stringify(canonical(body)) ?? "undefined";
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) out[k] = canonical(Reflect.get(v, k));
    return out;
  }
  return v;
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
