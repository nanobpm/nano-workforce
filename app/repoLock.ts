// nano-workforce — per-repo readers-writer lock: the pure grant rule (issue #1290).
//
// FIFO with writer priority:
//   • a shared request is granted at once unless an exclusive request is held or queued ahead of it;
//   • an exclusive request is granted when it is first in the queue, nothing is held on the repo, and
//     none of its declared prerequisites is still queued;
//   • a prerequisite (an entry whose `dependents` name exclusive runs) ignores ONLY those dependents —
//     held or queued — so a delivery graph can't deadlock on itself, while every other holder and
//     every other queued exclusive still blocks it exactly as for a plain request. The exemption is
//     transitive along the dependent chain (a prerequisite of a prerequisite ignores both).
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
  // A prerequisite inherits its earliest dependent's FULL queue position (time AND run-key tie-break,
  // transitively): walk entries in FIFO order and emit each entry's queued prerequisites (depth-first,
  // themselves FIFO-ordered) immediately before it. This is a total, deterministic topological order,
  // so an unrelated exclusive can never sit between a dependent and its prerequisite chain.
  const byFifo = [...queuedRaw].sort(fifo);
  const prereqsOf = new Map<string, LockEntry[]>();
  for (const e of byFifo)
    for (const d of e.dependents ?? []) {
      const list = prereqsOf.get(d) ?? [];
      list.push(e);
      prereqsOf.set(d, list);
    }
  const queued: LockEntry[] = [];
  const visited = new Set<string>();
  const visit = (e: LockEntry): void => {
    if (visited.has(e.runKey)) return; // also breaks dependency cycles
    visited.add(e.runKey);
    for (const p of prereqsOf.get(e.runKey) ?? []) visit(p);
    queued.push(e);
  };
  // A HELD dependent is the earliest anchor of all: its queued prerequisites go before every queued
  // entry, or an unrelated exclusive queued behind the held run would deadlock against them.
  // Held anchors are themselves visited in prerequisite order: a held prerequisite Y of a held X is
  // anchored BEFORE X, so Y's queued prerequisites drain ahead of X's (Y can't finish without them).
  const heldByFifo = entries.filter((e) => e.state === "held").sort(fifo);
  const heldPrereqsOf = new Map<string, LockEntry[]>();
  for (const h of heldByFifo)
    for (const d of h.dependents ?? []) {
      const list = heldPrereqsOf.get(d) ?? [];
      list.push(h);
      heldPrereqsOf.set(d, list);
    }
  const heldVisited = new Set<string>();
  const visitHeld = (h: LockEntry): void => {
    if (heldVisited.has(h.runKey)) return; // also breaks cycles among held runs
    heldVisited.add(h.runKey);
    for (const p of heldPrereqsOf.get(h.runKey) ?? []) visitHeld(p);
    for (const p of prereqsOf.get(h.runKey) ?? []) visit(p);
  };
  for (const h of heldByFifo) visitHeld(h);
  for (const e of byFifo) visit(e);
  // Exclusive runs with a prerequisite still queued must wait for it (it is granted first).
  const pendingPrereqFor = new Set(queued.flatMap((e) => e.dependents ?? []));
  const ahead: LockEntry[] = []; // queued entries not granted this pass, in FIFO order
  const grants: string[] = [];

  // Exemptions are TRANSITIVE along the dependent chain: a prerequisite of Y, where Y is itself a
  // prerequisite of X, ignores X too (X waits on Y waits on it). Unrelated runs still block it.
  const dependentsOf = new Map(entries.map((e) => [e.runKey, e.dependents ?? []] as const));
  const exemptFor = (e: LockEntry): Set<string> => {
    const out = new Set<string>();
    const stack = [...(e.dependents ?? [])];
    while (stack.length > 0) {
      const k = stack.pop();
      if (k === undefined || out.has(k) || k === e.runKey) continue;
      out.add(k);
      stack.push(...(dependentsOf.get(k) ?? []));
    }
    return out;
  };
  for (const e of queued) {
    const deps = exemptFor(e);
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
