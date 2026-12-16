// nano-workforce — per-repo readers-writer lock: the pure grant rule (issue #1290).
//
// FIFO with writer priority:
//   • a shared request is granted at once unless an exclusive request is held or queued ahead of it;
//   • an exclusive request is granted when it is first in the queue, nothing is held on the repo, and
//     none of its declared prerequisites is still queued;
//   • a prerequisite (an entry whose `dependents` name exclusive runs) ignores ONLY those dependents —
//     held or queued — so a delivery graph can't deadlock on itself, while every other holder and
//     every other queued exclusive still blocks it exactly as for a plain request.
// Implicit (legacy) holders — in-flight runs started before the lock shipped, with no lock row —
// count as shared holders. A run with a lock row is never counted twice.

export type LockMode = "shared" | "exclusive";
export type LockState = "queued" | "held";

export interface LockEntry {
  runKey: string;
  mode: LockMode;
  state: LockState;
  requestedAt: string;
  /** Run keys of the exclusive requests this entry is an explicit graph prerequisite of. The
   *  exemption is scoped to exactly these runs; unrelated holders/waiters still block it. */
  dependents?: readonly string[];
}

/** Order entries FIFO by request time, then run key (deterministic). */
function fifo(a: LockEntry, b: LockEntry): number {
  if (a.requestedAt !== b.requestedAt) return a.requestedAt < b.requestedAt ? -1 : 1;
  return a.runKey < b.runKey ? -1 : a.runKey > b.runKey ? 1 : 0;
}

/**
 * Which queued entries to grant now. `implicitHolders` are run keys tracked as in flight with no
 * lock row; any that DO have a row are ignored here (no double counting).
 */
export function planGrants(entries: readonly LockEntry[], implicitHolders: readonly string[] = []): string[] {
  const withRow = new Set(entries.map((e) => e.runKey));
  const holders = new Map<string, LockMode>();
  for (const k of implicitHolders) if (!withRow.has(k)) holders.set(k, "shared");
  for (const e of entries) if (e.state === "held") holders.set(e.runKey, e.mode);
  const queuedRaw = entries.filter((e) => e.state === "queued");
  // A prerequisite inherits its earliest queued dependent's queue position (transitively), so an
  // unrelated exclusive queued between a dependent and its later prerequisite can't deadlock them.
  const eff = new Map(queuedRaw.map((e) => [e.runKey, e.requestedAt]));
  for (let changed = true, n = 0; changed && n <= queuedRaw.length; n++) {
    changed = false;
    for (const e of queuedRaw)
      for (const d of e.dependents ?? []) {
        const t = eff.get(d);
        const own = eff.get(e.runKey);
        if (t !== undefined && own !== undefined && t < own) {
          eff.set(e.runKey, t);
          changed = true;
        }
      }
  }
  const queued = [...queuedRaw].sort((a, b) => {
    const ea = eff.get(a.runKey) ?? a.requestedAt;
    const eb = eff.get(b.runKey) ?? b.requestedAt;
    if (ea !== eb) return ea < eb ? -1 : 1;
    if (a.dependents?.includes(b.runKey)) return -1;
    if (b.dependents?.includes(a.runKey)) return 1;
    return fifo(a, b);
  });
  // Exclusive runs with a prerequisite still queued must wait for it (it is granted first).
  const pendingPrereqFor = new Set(queued.flatMap((e) => e.dependents ?? []));
  const ahead: LockEntry[] = []; // queued entries not granted this pass, in FIFO order
  const grants: string[] = [];

  for (const e of queued) {
    const deps = new Set(e.dependents ?? []);
    const otherHolders = [...holders].filter(([k]) => !deps.has(k));
    const otherAhead = ahead.filter((a) => !deps.has(a.runKey));
    const ok =
      e.mode === "shared"
        ? !otherHolders.some(([, m]) => m === "exclusive") && !otherAhead.some((a) => a.mode === "exclusive")
        : otherHolders.length === 0 && otherAhead.length === 0 && !pendingPrereqFor.has(e.runKey);
    if (ok) {
      grants.push(e.runKey);
      holders.set(e.runKey, e.mode);
    } else {
      ahead.push(e);
    }
  }
  return grants;
}

/** Idempotent request: a redelivered acquire for the same run key does not queue twice. */
export function requestLock(entries: readonly LockEntry[], req: Omit<LockEntry, "state">): LockEntry[] {
  if (entries.some((e) => e.runKey === req.runKey)) return [...entries];
  return [...entries, { ...req, state: "queued" }];
}

/** Idempotent release: releasing an absent run key is a no-op. */
export function releaseLock(entries: readonly LockEntry[], runKey: string): LockEntry[] {
  return entries.filter((e) => e.runKey !== runKey);
}
