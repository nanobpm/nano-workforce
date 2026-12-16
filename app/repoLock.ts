// nano-workforce — per-repo readers-writer lock: the pure grant rule (issue #1290).
//
// FIFO with writer priority:
//   • a shared request is granted at once unless an exclusive request is held or queued ahead of it
//     (a dependency of the exclusive holder is exempt, so a delivery graph can't deadlock on itself);
//   • an exclusive request is granted when it is first in the queue and nothing is held on the repo.
// Implicit (legacy) holders — in-flight runs started before the lock shipped, with no lock row —
// count as shared holders for an exclusive grant. A run with a lock row is never counted twice.

export type LockMode = "shared" | "exclusive";
export type LockState = "queued" | "held";

export interface LockEntry {
  runKey: string;
  mode: LockMode;
  state: LockState;
  requestedAt: string;
  /** Exempt from writer priority (an explicit graph dependency of the exclusive request). */
  exempt?: boolean;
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
  const legacy = implicitHolders.filter((k) => !withRow.has(k));
  const held = entries.filter((e) => e.state === "held");
  const queued = entries.filter((e) => e.state === "queued").sort(fifo);
  let exclusiveHeld = held.some((e) => e.mode === "exclusive");
  let anyHeld = held.length > 0 || legacy.length > 0;
  const grants: string[] = [];
  let exclusiveAhead = false;
  // Exempt dependencies drain before any exclusive grant: granting the exclusive first would block
  // its own queued dependency (exclusiveHeld) and deadlock a run that waits on it.
  const exemptQueued = queued.some((e) => e.mode === "shared" && e.exempt);
  for (const e of queued) {
    if (e.mode === "shared") {
      // An exempt dependency is granted even while its exclusive dependent is held: the holder
      // waits on it, so blocking it would deadlock the graph.
      if (e.exempt) {
        grants.push(e.runKey);
        anyHeld = true;
        continue;
      }
      if (exclusiveHeld || exclusiveAhead) continue;
      grants.push(e.runKey);
      anyHeld = true;
    } else {
      if (!exclusiveAhead && !anyHeld && !exclusiveHeld && !exemptQueued) {
        grants.push(e.runKey);
        exclusiveHeld = true;
        anyHeld = true;
      }
      exclusiveAhead = true;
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
