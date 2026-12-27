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
 * The canonical prerequisite-aware grant order of the queued entries, shared by {@link planGrants}
 * and {@link lockBlockers} so the read model can never drift from the grant rule (issue #1320).
 */
function grantOrder(entries: readonly LockEntry[]): LockEntry[] {
  const queuedRaw = entries.filter((e) => e.state === "queued");
  // A prerequisite inherits its earliest dependent's FULL queue position (time AND run-key tie-break,
  // transitively): walk entries in FIFO order and emit each entry's queued prerequisites (depth-first,
  // themselves FIFO-ordered) immediately before it. This is a total, deterministic topological order,
  // so an unrelated exclusive can never sit between a dependent and its prerequisite chain.
  // One prerequisite graph over held AND queued entries: a chain may alternate between held and
  // queued runs (held X ← queued Y ← held Z ← queued W), so ordering must traverse both states.
  const byFifo = [...queuedRaw].sort(fifo);
  const allByFifo = [...entries].sort(fifo);
  const prereqsOf = new Map<string, LockEntry[]>();
  for (const e of allByFifo)
    for (const d of e.dependents ?? []) {
      const list = prereqsOf.get(d) ?? [];
      list.push(e);
      prereqsOf.set(d, list);
    }
  // Branches that reach a HELD run drain before queued-only siblings (at any depth, whatever the
  // timestamps): a held run can't finish until its own prerequisites run, so a queued-only sibling
  // granted ahead of them would wait on that held run while blocking its chain — a deadlock.
  const heldBelow = new Map<string, boolean>();
  const reachesHeld = (e: LockEntry, path: Set<string>): boolean => {
    const memo = heldBelow.get(e.runKey);
    if (memo !== undefined) return memo;
    if (path.has(e.runKey)) return false; // cycle
    path.add(e.runKey);
    let r = e.state === "held";
    for (const p of prereqsOf.get(e.runKey) ?? []) if (reachesHeld(p, path)) r = true;
    path.delete(e.runKey);
    heldBelow.set(e.runKey, r);
    return r;
  };
  for (const e of allByFifo) reachesHeld(e, new Set());
  for (const [k, list] of prereqsOf)
    prereqsOf.set(
      k,
      [...list].sort((a, b) => Number(heldBelow.get(b.runKey)) - Number(heldBelow.get(a.runKey)) || fifo(a, b)),
    );
  const queued: LockEntry[] = [];
  const visited = new Set<string>();
  const visit = (e: LockEntry): void => {
    if (visited.has(e.runKey)) return; // also breaks dependency cycles
    visited.add(e.runKey);
    for (const p of prereqsOf.get(e.runKey) ?? []) visit(p);
    if (e.state === "queued") queued.push(e);
  };
  // HELD runs are the earliest anchors: their (transitive, held-or-queued) prerequisite chains drain
  // before every other queued entry, or an unrelated exclusive would deadlock against them.
  for (const e of allByFifo) if (e.state === "held") visit(e);
  for (const e of byFifo) visit(e);
  return queued;
}

/** Transitive dependents of `e` (runs that never block it, exactly as in the grant rule). */
function exemptions(entries: readonly LockEntry[]): (e: LockEntry) => Set<string> {
  // Exemptions are TRANSITIVE along the dependent chain: a prerequisite of Y, where Y is itself a
  // prerequisite of X, ignores X too (X waits on Y waits on it). Unrelated runs still block it.
  const dependentsOf = new Map(entries.map((e) => [e.runKey, e.dependents ?? []] as const));
  return (e: LockEntry): Set<string> => {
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
  const queued = grantOrder(entries);
  // Exclusive runs with a prerequisite still queued must wait for it (it is granted first).
  const pendingPrereqFor = new Set(queued.flatMap((e) => e.dependents ?? []));
  const ahead: LockEntry[] = []; // queued entries not granted this pass, in FIFO order
  const grants: string[] = [];

  const exemptFor = exemptions(entries);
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

/**
 * Mode-aware blockers of each queued entry (the read-model mirror of {@link planGrants}, issue #1320):
 * a shared waiter is blocked only by exclusive holders and exclusive requests queued ahead of it; an
 * exclusive waiter by every other holder and every request queued ahead. A prerequisite's (transitive)
 * dependents never block it, exactly as in the grant rule. Implicit (legacy) holders count as shared.
 */
export function lockBlockers(entries: readonly LockEntry[], implicitHolders: readonly string[] = []): Map<string, string[]> {
  const withRow = new Set(entries.map((e) => e.runKey));
  const holders: [string, LockMode][] = [];
  for (const e of [...entries].sort(fifo)) if (e.state === "held") holders.push([e.runKey, e.mode]);
  for (const k of implicitHolders) if (!withRow.has(k)) holders.push([k, "shared"]);
  const exemptFor = exemptions(entries);
  const out = new Map<string, string[]>();
  const ahead: LockEntry[] = [];
  // Walk the CANONICAL grant order (prerequisites ahead of their dependents), not raw FIFO.
  for (const e of grantOrder(entries)) {
    const deps = exemptFor(e);
    const conflicts = (m: LockMode) => e.mode === "exclusive" || m === "exclusive";
    out.set(e.runKey, [
      ...holders.filter(([k, m]) => !deps.has(k) && conflicts(m)).map(([k]) => k),
      ...ahead.filter((a) => !deps.has(a.runKey) && conflicts(a.mode)).map((a) => a.runKey),
    ]);
    ahead.push(e);
  }
  return out;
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

/** How long a feature, plan-fanout or PR convergence run waits for its per-repo lock before the interrupting timer
 *  boundary on its `lock-wait` subprocess fires and a human is asked to keep waiting or abandon
 *  (`lock-drain-escalation`, issue #1318). Seeded as the `lockDrainTimeout` process variable at run
 *  start; the BPMN timer falls back to the same literal for instances started before the seed existed
 *  (`app/repoLockDrain.test.ts` pins the two together). */
export const LOCK_DRAIN_TIMEOUT = "PT6H";
