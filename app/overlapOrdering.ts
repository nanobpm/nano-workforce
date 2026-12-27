// nano-workforce — PR→PR dependency and file-overlap ordering, the deps-wait race and its locks.
//
// Extracted from app/service.ts (issue #1473): one canonical home per poller pass/area, so
// unrelated changes no longer overlap on a single file. `app/service.ts` keeps only `pollOnce`.

import type { DataLayer, EngineClient, GatewayDataSource } from "@nanobpm/urban";
import { abandonTokenFromUrl, mintAbandonToken } from "./abandon.ts";
import type { MessageSubscriptionSearchItem } from "./activationPasses.ts";
import { TERMINAL_STATUSES } from "./delivery.ts";
import { type EngineHeaderSource, resolveEngineHeaders } from "./engineAuth.ts";
import { messageSubscriptionOpen } from "./gatePasses.ts";
import { classifyMergeability, fetchPrState } from "./github.ts";
import { hasOutstandingQueueEntry } from "./mergeAudit.ts";
import { withMergePolicyLock } from "./mergePolicyLock.ts";
import { loadMergeProtocol } from "./mergeProtocol.ts";
import { flipToMergingThenPublish, mergeLaneDecisionForPr } from "./mergeStage.ts";
import { laneOrderEdges } from "./mergeTrain.ts";
import { DEFAULT_OVERLAP_POLICY, type OverlapPolicy } from "./overlapPolicy.ts";
import { planTasks } from "./plan.ts";
import { defaultOverlapIo, detectPrOverlaps, dropOverlapBodyRefresh, forgetStaleOverlapBody, isOverlapEdgeMoot, isParked, needsLiveReadiness, OVERLAP_IO_TIMEOUT_MS, type OverlapCandidate, overlapEdgeAction, overlapHold, overlapOptOutCleaned, type PrOverlap, queueEntryLiveness, readOverlapsByPr, recordOverlaps, refreshOverlapBodies, resolveReversedOverlapEdges, stripOverlapBody, withOverlapDeadline, wouldCloseCycle } from "./prOverlap.ts";
import { type ParsedPr, parsePr } from "./prParse.ts";
import { isEnrolling, nativeArmProbeFor } from "./prProjection.ts";
import { deps, escs, laneEdgesBestEffort, type PrDependency, prs, prsTracking } from "./prSubmit.ts";
import { ENGINE_TERMINAL_STATES, ORPHANED_STATUS } from "./reconcile.ts";
import { invalidateTrackedRunsScan, parkPrRunSharedHold, reacquireParkedPrRunLock } from "./repoLockStore.ts";
import { isDepMerged } from "./reviewStage.ts";
import { serialTx } from "./serialTx.ts";
import { now } from "./serviceConfig.ts";
import { WorldStore } from "./world/index.ts";


/** Add an AUTOMATIC overlap edge (issue #1134): `source = 'overlap'`, so the merge stage may waive it
 * once its leader can never land. Never downgrades an existing (explicit) edge — an edge already
 * present keeps its provenance. The edge is COMMITTED under the repo's graph lock — the same lock
 * every explicit writer takes — after re-checking reachability against the CURRENT graph plus
 * `extraEdges` (lane orderings): an explicit edge declared while the overlap pass was reading GitHub
 * can never be closed into a cycle (#1134 review). Returns false when the edge was refused. */
export async function addOverlapDependency(
  data: DataLayer,
  prKey: string,
  depKey: string,
  extraEdges: readonly { pr_key: string; depends_on_key: string }[] = [],
  overlapRows: readonly PrOverlap[] = [],
): Promise<boolean> {
  if (depKey === prKey) return false;
  // Both endpoints' dependency locks (PR #1137 review): the edge gates prKey AND, when prKey is
  // queued, creates an incoming queue barrier on depKey that depKey's land-time check must see.
  return withRewriteLocks(
    prKey,
    async () => {
      let added = false;
      await serialTx(data.open(), async (q) => {
        const all = await q.query<PrDependency>(`SELECT "pr_key", "depends_on_key", "source" FROM "pr_dependencies"`);
        // Overlap ordering is SOFT (issue #1397): a re-derivation replaces this pair's previous
        // AUTOMATIC order rather than being flipped back by it — a stale reverse overlap edge must not
        // keep a ready PR behind one that just resubmitted.
        const isStaleReverse = (e: PrDependency) => e.source === "overlap" && e.pr_key === depKey && e.depends_on_key === prKey;
        if (wouldCloseCycle([...all.filter((e) => !isStaleReverse(e)), ...extraEdges], prKey, depKey)) return;
        if (all.some(isStaleReverse)) {
          await q.exec(`DELETE FROM "pr_dependencies" WHERE "pr_key" = ? AND "depends_on_key" = ? AND "source" = 'overlap'`, [
            depKey,
            prKey,
          ]);
        }
        await q.exec(
          `INSERT INTO "pr_dependencies" ("pr_key", "depends_on_key", "created_at", "source") VALUES (?, ?, ?, 'overlap')
           ON CONFLICT ("pr_key", "depends_on_key") DO NOTHING`,
          [prKey, depKey, now()],
        );
        await recordOverlaps(q, overlapRows);
        added = true;
      });
      return added;
    },
    [depKey],
  );
}

/** Record a CLEAN merge-tree result for the pair `a`/`b` (#1279 review): in ONE transaction under
 * both endpoints' dependency locks and the graph lock, drop every AUTOMATIC (`source='overlap'`) edge
 * between them — in either direction — and write the pair's informational rows. A former leader's
 * surviving incoming automatic edge would otherwise keep its peer waiting despite the clean result.
 * Explicit edges are never touched. */
export async function retireOverlapPairEdges(data: DataLayer, a: string, b: string, rows: readonly PrOverlap[]): Promise<void> {
  await withRewriteLocks(
    a,
    () =>
      serialTx(data.open(), async (q) => {
        await q.exec(
          `DELETE FROM "pr_dependencies" WHERE "source" = 'overlap' AND (("pr_key" = ? AND "depends_on_key" = ?) OR ("pr_key" = ? AND "depends_on_key" = ?))`,
          [a, b, b, a],
        );
        // Replace the pair's overlap rows: a pair with no remaining overlap (rows = []) must not keep
        // rendering a stale `waits-on` (#1279 review).
        await q.exec(`DELETE FROM "pr_overlaps" WHERE ("pr_key" = ? AND "other_key" = ?) OR ("pr_key" = ? AND "other_key" = ?)`, [a, b, b, a]);
        await recordOverlaps(q, rows);
      }),
    [b],
  );
}

/** Seams for {@link reconcileOverlapLeaders} (tests). */
export interface OverlapReconcileIo {
  policy?: (repo: string) => Promise<OverlapPolicy>;
  /** When the leader's open escalation was raised (oldest open PR user task), or null. */
  escalatedSince?: (prKey: string) => Promise<string | null>;
  nowMs?: () => number;
  /** Refresh the given PR bodies; resolves to the keys actually refreshed (a failed one is retried). */
  refreshBodies?: (keys: string[]) => Promise<string[] | undefined>;
  /** Per-poll-pass cache (issue #1416): shared across every `waiting_deps` PR of one pass. */
  pass?: OverlapPassCache;
  /** Read the overlap projection (default {@link readOverlapsByPr}); injectable for tests. */
  readProjection?: () => Promise<Map<string, PrOverlap[]>>;
}

/** Per-poll-pass memo for {@link reconcileOverlapLeaders} (issue #1416). The overlap projection is a
 * whole-table read over every overlap record (historical released/informational rows included) and
 * the policy is a repo descriptor read; without this cache each `waiting_deps` PR re-read both on
 * every pass, so the overhead grew with the waiting set and delayed eligible merges behind it. The
 * projection is invalidated whenever a reconcile changes an edge, so a later PR never renders stale
 * state. Create one per pass with {@link newOverlapPassCache}. */
export interface OverlapPassCache {
  policies: Map<string, Promise<OverlapPolicy>>;
  projection: Promise<Map<string, PrOverlap[]> | null> | null;
}

export function newOverlapPassCache(): OverlapPassCache {
  return { policies: new Map(), projection: null };
}

/** The head-of-line cap on `prKey`'s AUTOMATIC overlap edges while it waits in the merge stage
 * (issue #1279). Readiness ORDERING is `reevaluateOverlapOrdering`'s (#1397) — this pass never
 * reverses an edge. Per edge `prKey -> leader` ({@link overlapEdgeAction}):
 *   • release — the leader is over the round/escalation cap: the edge is dropped and the pair is
 *     recorded `released`;
 *   • keep — wait.
 * Runs on every poller pass over a `waiting_deps` PR, so a status change of either PR is picked up
 * on the next pass. Best-effort: any failure is logged and the edge stays as it was. Returns the
 * actions taken (for logs/tests). */
export async function reconcileOverlapLeaders(
  data: DataLayer,
  prKey: string,
  token: string,
  io: OverlapReconcileIo = {},
): Promise<{ leader: string; action: "release" }[]> {
  const done: { leader: string; action: "release" }[] = [];
  const edges = (await deps(data).find({ pr_key: prKey })).filter((d) => d.source === "overlap");
  if (edges.length === 0) return done;
  const self = await prsTracking(data).get(prKey);
  if (!self) return done;
  const parsed = parsePr(prKey);
  const readPolicy = (repo: string): Promise<OverlapPolicy> =>
    // Bounded (#1279 review): a stalled descriptor read must not wedge the serial merge poller.
    withOverlapDeadline(
      (io.policy ?? (async (r: string) => (await loadMergeProtocol(r, token).catch(() => null))?.overlap ?? DEFAULT_OVERLAP_POLICY))(repo),
      OVERLAP_IO_TIMEOUT_MS,
      `${prKey} overlap policy`,
    ).catch(() => DEFAULT_OVERLAP_POLICY);
  let policy: OverlapPolicy = DEFAULT_OVERLAP_POLICY;
  if (parsed) {
    let p = io.pass?.policies.get(parsed.repo);
    if (!p) {
      p = readPolicy(parsed.repo);
      io.pass?.policies.set(parsed.repo, p);
    }
    policy = await p;
  }
  const nowMs = (io.nowMs ?? Date.now)();
  for (const d of edges) {
    const leaderKey = d.depends_on_key;
    if (isEnrolling(leaderKey)) continue;
    const leader = await prsTracking(data).get(leaderKey);
    if (!leader || leader.status === "merged" || TERMINAL_STATUSES.includes(leader.derived_status)) continue;
    const escalatedSince =
      leader.status === "escalated" ? await (io.escalatedSince ?? ((k: string) => oldestOpenEscalation(data, k)))(leaderKey) : null;
    const leaderState = { status: leader.status, round: leader.current_round, escalatedSince };
    try {
      const action = await withRewriteLocks(
        prKey,
        () =>
          serialTx(data.open(), async (q): Promise<"keep" | "release"> => {
            const all = await q.query<PrDependency>(`SELECT "pr_key", "depends_on_key", "source" FROM "pr_dependencies"`);
            const live = all.find((e) => e.pr_key === prKey && e.depends_on_key === leaderKey && e.source === "overlap");
            if (!live) return "keep";
            // Revalidate the snapshots inside the transaction (#1279 review): if either PR moved
            // (entered the merge stage, was cancelled/replaced) during the policy/lane awaits or the
            // lock wait, leave the edge for the next pass rather than act on obsolete state.
            const fresh = await q.query<{ pr_key: string; status: string; current_round: number; process_key: unknown }>(
              `SELECT "pr_key", "status", "current_round", "process_key" FROM "pull_requests" WHERE "pr_key" IN (?, ?)`,
              [prKey, leaderKey],
            );
            const fSelf = fresh.find((r) => r.pr_key === prKey);
            const fLeader = fresh.find((r) => r.pr_key === leaderKey);
            if (
              !fSelf ||
              !fLeader ||
              fSelf.status !== self.status ||
              fLeader.status !== leader.status ||
              Number(fLeader.current_round) !== Number(leader.current_round) ||
              String(fSelf.process_key ?? "") !== String(self.process_key ?? "") ||
              String(fLeader.process_key ?? "") !== String(leader.process_key ?? "")
            )
              return "keep";
            const act = overlapEdgeAction({ status: self.status }, leaderState, policy, nowMs);
            if (act === "keep") return act;
            await q.exec(`DELETE FROM "pr_dependencies" WHERE "pr_key" = ? AND "depends_on_key" = ? AND "source" = 'overlap'`, [
              prKey,
              leaderKey,
            ]);
            await q.exec(`UPDATE "pr_overlaps" SET "relation" = 'released' WHERE ("pr_key" = ? AND "other_key" = ?) OR ("pr_key" = ? AND "other_key" = ?)`, [
                prKey,
                leaderKey,
                leaderKey,
                prKey,
              ]);
            return act;
          }),
        [leaderKey],
      );
      if (action === "keep") continue;
      done.push({ leader: leaderKey, action });
      console.log(`[overlap] ${prKey} released from ${leaderKey} (${leader.status}, round ${leader.current_round}): head-of-line cap`);
    } catch (err) {
      console.warn(`[overlap] ${prKey} -> ${leaderKey} reconcile: ${err}`);
    }
  }
  // Refresh the bodies whose overlap section changed: an edge was released, OR a displayed value
  // moved while the order stayed put (the follower entered `waiting_deps`, a leader's status/round
  // changed) — a `keep` pass must not leave a stale "why it waits" in the body (#1279 review).
  const keys = new Set([prKey, ...edges.map((d) => d.depends_on_key)]);
  const readProjection = () => (io.readProjection ?? (() => readOverlapsByPr(data)))().catch(() => null);
  // An edge released here changes the projection: drop the pass's copy so this and later PRs re-read.
  if (io.pass && done.length > 0) io.pass.projection = null;
  let projectionP = io.pass?.projection ?? null;
  if (!projectionP) {
    projectionP = readProjection();
    if (io.pass) io.pass.projection = projectionP;
  }
  const projection = await projectionP;
  const changed = [...keys].filter((k) => {
    if (done.some((x) => x.leader === k) || (k === prKey && done.length > 0)) return true;
    if (!projection) return false;
    const sig = JSON.stringify(projection.get(k) ?? []);
    if (overlapBodySigs.get(k) === sig) return false;
    return true;
  });
  if (changed.length > 0) {
    await (io.refreshBodies ?? ((k: string[]) => refreshOverlapBodies(data, k, token)))(changed).then(
      (ok) => {
        // Cache only the bodies actually refreshed (#1279 review): a failed fetch/update is retried
        // on the next pass instead of being remembered as rendered.
        const refreshed = Array.isArray(ok) ? new Set(ok) : new Set(changed);
        if (projection) for (const k of changed) if (refreshed.has(k)) rememberOverlapBodySig(k, JSON.stringify(projection.get(k) ?? []));
      },
      (err) => console.warn(`[overlap] ${prKey} body refresh: ${err}`),
    );
  }
  return done;
}

/** The overlap projection last rendered into each PR body by {@link reconcileOverlapLeaders}, so a
 * `keep` pass refreshes a body only when what it displays changed. Bounded (oldest evicted). */
const overlapBodySigs = new Map<string, string>();
const OVERLAP_BODY_SIGS_MAX = 2000;
function rememberOverlapBodySig(key: string, sig: string): void {
  overlapBodySigs.delete(key);
  overlapBodySigs.set(key, sig);
  if (overlapBodySigs.size > OVERLAP_BODY_SIGS_MAX) {
    const oldest = overlapBodySigs.keys().next().value;
    if (oldest !== undefined) overlapBodySigs.delete(oldest);
  }
}

/** When `prKey`'s currently open escalation was raised — the durable escalation's `asked_at`, stamped
 * by the producer (not the inbox projection's observation time, #1279 review) — or null. */
async function oldestOpenEscalation(data: DataLayer, prKey: string): Promise<string | null> {
  try {
    const open = await escs(data).find({ pr_key: prKey, status: "open" });
    const ts = open.map((e) => String(e.asked_at ?? "")).filter((x) => x !== "").sort();
    return ts[0] ?? null;
  } catch {
    return null;
  }
}

/** Serialise every mutation of a repo's dependency GRAPH (explicit writers and automatic overlap
 * commits alike), so a cycle check is always made against the graph it commits into. Taken AFTER
 * the per-PR dependency lock (consistent order: `deps:` then `graph:`). */
function withGraphLock<T>(prKey: string, fn: () => Promise<T>): Promise<T> {
  return withMergePolicyLock(`graph:${parsePr(prKey)?.repo ?? prKey}`, fn);
}

/** Thrown inside a dependency rewrite when it would add an edge to a PR whose dependency lock is not
 * held; the transaction rolls back and {@link withRewriteLocks} retries with the wider lock set. */
export class NeedDependencyLocks extends Error {
  readonly keys: readonly string[];
  constructor(keys: readonly string[]) {
    super(`dependency rewrite needs locks for ${keys.join(", ")}`);
    this.keys = keys;
  }
}

/** Run a dependency rewrite for `prKey` holding the dependency lock of EVERY PR it adds a prerequisite
 * to (#1134 review: a reversal B -> C must not race B's land-time check). Locks are taken in sorted
 * key order, then the graph lock — the same `deps:` before `graph:` order every writer uses — so two
 * multi-PR rewrites can never deadlock. Grows the set and retries when the rewrite reports a missing
 * lock; bounded because the set only grows within one repo's finite graph. */
export async function withRewriteLocks<T>(
  prKey: string,
  fn: (held: ReadonlySet<string>) => Promise<T>,
  prerequisites: readonly string[] = [],
): Promise<T> {
  // Every prerequisite an edge write points at is locked up front (PR #1137 review): an edge from a
  // queued PR is an incoming queue barrier on its prerequisite, which that PR's land-time check
  // (under its own `deps:` lock) must observe before — or after — the write, never mid-way.
  const held = new Set([prKey, ...prerequisites]);
  for (;;) {
    const ordered = [...held].sort();
    const run = (i: number): Promise<T> =>
      i < ordered.length ? withDependencyLock(ordered[i], () => run(i + 1)) : withGraphLock(prKey, () => fn(held));
    try {
      return await run(0);
    } catch (err) {
      if (!(err instanceof NeedDependencyLocks) || err.keys.every((k) => held.has(k))) throw err;
      for (const k of err.keys) held.add(k);
    }
  }
}

/** Serialize a PR's dependency-set mutations with the poller's dependency read + `deps-cleared`
 * publication. Shares the app's in-process keyed serializer under a disjoint `deps:` key space. */
export function withDependencyLock<T>(prKey: string, fn: () => Promise<T>): Promise<T> {
  return withMergePolicyLock(`deps:${prKey}`, fn);
}

/** The last durable push-checkpoint SHA for a PR (issue #324, ADR 0062 Slice 4/5), or `null` when it
 * has none yet. Threaded into `repoEnvelopeVars` so a replacement activation reconstructs the exact
 * pushed tree. Best-effort: any store read failure (a legacy DB predating migration 049, an in-flight
 * desync) degrades to `null` — the harness then clones the head branch tip, the pre-#324 behaviour —
 * rather than blocking a submit/merge on the world store. */
export async function lastPushedSha(data: DataLayer, prKey: string): Promise<string | null> {
  try {
    return (await new WorldStore(data).lastCheckpoint(prKey))?.commitSha ?? null;
  } catch (err) {
    console.warn(`[world] ${prKey} last-checkpoint read: ${err}`);
    return null;
  }
}

// Per-`prKey` in-process serialization for `submitPr` (Copilot review of #819). `submitPr` reads the
// PR row, decides `alreadyRunning`, `createInstance`s, and reopens the row across several `await`s.
// Two `submitPr` calls for the SAME PR (a poll pass racing a delivery-connector redelivery, a
// record-wave enrollment, …) could otherwise interleave at the `createInstance` await: both read the
// pre-submit terminal row, both pass the idempotency gate (a terminal row is RESUBMITTABLE), and both
// create a convergence instance for one PR. Serializing the whole create→reopen critical section per
// `prKey` makes the second caller observe the row the first already claimed (`converging` + the new
// `process_key`, derived-active) and short-circuit at the `alreadyRunning` gate instead of minting a
// duplicate instance. The lock is deliberately IN-PROCESS, never a durable DB claim: every `submitPr`
// caller — the poller, record-wave, delivery-connector, converge-feature — runs in THIS one Node
// process (main.ts hosts the poller and the job workers on a single engine client) against one SQLite
// store, so an in-memory chain fully serializes them; and an in-memory lock evaporates on crash, so a
// half-done submit recovers through the existing terminal→resubmittable derive path. A durable non-null
// claim would instead strand a keyed `converging` row `alreadyRunning` FOREVER on a create-instance
// crash — exactly the #704/#497 phantom the keyless-row guard above exists to avoid. Distinct keys
// never block each other. This composes with the atomic reopen below (which fences the old-run
// straggler): the lock removes the duplicate-instance race, the atomic write removes the stale-owner
// race, and neither reintroduces the other.
const submitChains = new Map<string, Promise<unknown>>();
export function withPrSubmitLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = submitChains.get(key) ?? Promise.resolve();
  // Chain after the previous holder SETTLES (fulfilled OR rejected — both handlers are `fn`), so one
  // failed/throwing submit never wedges the key for the PR's next submit.
  const run = prev.then(fn, fn);
  // The stored tail is error-swallowed so the chain survives a rejection; bound the map by dropping
  // the key once this tail settles and no later caller has replaced it as the chain's end.
  const tail = run.then(() => undefined, () => undefined);
  submitChains.set(key, tail);
  tail.then(() => {
    if (submitChains.get(key) === tail) submitChains.delete(key);
  });
  return run;
}

/** Serialise overlap passes per repository (issue #1134 review): candidate discovery + dependency
 * planning for one enrollment never interleaves with another enrollment in the same repo. */
/** PRs whose enrollment has run its overlap pass but not yet finished (per repo). A RESUBMITTED PR's
 * row is still terminal until its atomic reopen, which happens after the overlap pass — so a
 * concurrent sibling resubmission would otherwise filter it out and both reopen unserialised (#1134
 * review). Members count as in-flight candidates regardless of their row's status. */
export const enrollingByRepo = new Map<string, Set<string>>();

export function withOverlapLock<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  return withMergePolicyLock(`overlap:${repo}`, fn);
}

/** Whether a tracked peer can still land and so must be considered by a new enrollment's overlap
 * pass (issue #1134). Non-terminal peers and mid-(re)enrollment peers are candidates; so is a
 * TERMINAL (e.g. cancelled/abandoned) peer that still has an outstanding landing-queue entry
 * (PR #1137 review): a cancel derives `abandoned` without withdrawing the queue entry, so the peer
 * may still land and the newcomer must record its edge (released later by the shared liveness rule
 * in {@link isOverlapEdgeMoot}). Only a merged peer, or a terminal one with no outstanding entry,
 * is skipped. */
export async function isOverlapCandidatePeer(
  data: DataLayer,
  peer: { pr_key: string; status: string; derived_status: string },
  enrolling: ReadonlySet<string> = new Set(),
  token = "",
): Promise<boolean> {
  if (enrolling.has(peer.pr_key)) return true;
  if (peer.status === "merged") return false;
  if (!TERMINAL_STATUSES.includes(peer.derived_status)) return true;
  return (await hasOutstandingQueueEntry(data, peer.pr_key, nativeArmProbeFor(peer.pr_key, token))) !== null;
}

/** Run the overlap pass for a PR being enrolled (issue #1134). Best-effort: any failure is logged
 * and enrollment proceeds. */
export async function detectOverlapsOnSubmit(data: DataLayer, parsed: ParsedPr, createdAt: string, token: string, policyReader?: (repo: string, token: string) => Promise<OverlapPolicy | null>) {
  try {
    // Policy FIRST (issue #1931): an opted-out repo makes no other overlap GitHub call on submit — no
    // peer liveness probes, file lists, merge-tree checks, or body edits. Unknown → no change at all.
    const readPolicy = policyReader ?? defaultOverlapIo(async () => false).policy ?? (async () => null);
    const policy = await withOverlapDeadline(
      readPolicy(parsed.repo, token),
      OVERLAP_IO_TIMEOUT_MS,
      `${parsed.repo} overlap policy`,
    ).catch((err) => {
      console.warn(`[overlap] ${parsed.repo} policy: ${err}`);
      return null;
    });
    if (!policy) {
      console.warn(`[overlap] ${parsed.prKey}: overlap policy unknown — leaving overlap edges unchanged`);
      return;
    }
    if (!policy.serialize) {
      // Ordering off: retire this PR's automatic edges left from when it was on (explicit edges stay).
      const own = (await deps(data).all()).filter(
        (d) => d.source === "overlap" && (d.pr_key === parsed.prKey || d.depends_on_key === parsed.prKey),
      );
      for (const other of new Set(own.map((d) => (d.pr_key === parsed.prKey ? d.depends_on_key : d.pr_key)))) {
        await retireOverlapPairEdges(data, parsed.prKey, other, []).catch((err) =>
          console.warn(`[overlap] ${parsed.prKey}+${other}: stale automatic edge not retired (${err})`),
        );
      }
      return;
    }
    // Opted in: detection may recreate overlap rows/sections, so a later opt-out must re-clean them.
    forgetOverlapOptOutCleanup(parsed.repo);
    const enrolling = enrollingByRepo.get(parsed.repo) ?? new Set<string>();
    const peers = (await prsTracking(data).all()).filter((p) => p.repo === parsed.repo && p.pr_key !== parsed.prKey);
    const eligible = await Promise.all(peers.map((p) => isOverlapCandidatePeer(data, p, enrolling, token)));
    const others = peers
      .filter((_, i) => eligible[i])
      .map((p) => ({ prKey: p.pr_key, repo: p.repo, number: p.number, status: p.status, createdAt: p.created_at }));
    if (others.length === 0) return;
    const lane = await laneSerialisedPairs(data, parsed.prKey);
    // Lane orderings join the cycle check (#1134 review): a lane is a real wait, so a path through it
    // (A -lane-> B, A -dep-> C) must not let the planner add C -> B and close A ⇝ C ⇝ B ⇝ A.
    // This PR's own AUTOMATIC overlap edges are re-derived now from current readiness (issue #1397),
    // so they must not steer the planner's cycle check (a stale B -> A would flip A back ahead of B).
    const ownOverlap = (d: PrDependency) =>
      d.source === "overlap" && (d.pr_key === parsed.prKey || d.depends_on_key === parsed.prKey);
    const allDeps = await deps(data).all();
    const existingDeps = new Set([
      ...allDeps.filter((d) => !ownOverlap(d)).map((d) => `${d.pr_key}->${d.depends_on_key}`),
      ...lane.edges.map((e) => `${e.pr_key}->${e.depends_on_key}`),
    ]);
    const found = await detectPrOverlaps(
      data,
      { prKey: parsed.prKey, repo: parsed.repo, number: parsed.number, status: "converging", createdAt },
      others,
      existingDeps,
      token,
      {
        ...defaultOverlapIo((prKey, depKey, rows) => addOverlapDependency(data, prKey, depKey, lane.edges, rows)),
        policy: async () => policy,
        retirePairEdges: (a, b, rows) => retireOverlapPairEdges(data, a, b, rows),
        // Retirement eligibility uses the UNFILTERED stored automatic edges (#1279 review): the
        // cycle-check graph above drops this PR's own overlap edges, which are the ones to retire.
        storedAutomaticEdges: new Set(allDeps.filter((d) => d.source === "overlap").map((d) => `${d.pr_key}->${d.depends_on_key}`)),
      },
      lane.pairs,
    );
    if (found.length > 0) console.log(`[overlap] ${parsed.prKey}: ${found.length / 2} overlapping PR(s)`);
  } catch (err) {
    console.warn(`[overlap] ${parsed.prKey}: ${err}`);
  }
}

/** Pure: `prKey`'s lane peers whose pairing the lane actually ORDERS (PR #1137 review). Only such a
 * pair may skip an overlap edge: a member the effective landing order excludes (e.g. cancelled, yet
 * still externally queued) gets no lane barrier, so it must keep its overlap dependency. A member
 * mid-(re)enrollment (`rejoining`) counts as ordered — it rejoins the order as it enrolls, so its
 * pairing stays consistent. */
export function laneOrderedPeerKeys(
  decision: { laneTaskIds: readonly string[]; laneOrderPrKeys: readonly string[] },
  siblings: readonly { task_id: string; pr_key?: string | null }[],
  prKey: string,
  rejoining: (prKey: string) => boolean = () => false,
): string[] {
  const lane = new Set(decision.laneTaskIds);
  const ordered = (k: string) => decision.laneOrderPrKeys.includes(k) || rejoining(k);
  if (!ordered(prKey)) return [];
  const out: string[] = [];
  for (const t of siblings) {
    if (lane.has(t.task_id) && t.pr_key && t.pr_key !== prKey && ordered(t.pr_key)) out.push(t.pr_key);
  }
  return out;
}

/** Pairs already ordered by a merge-exclusion lane (app/mergeTrain.ts) — the lane is the canonical
 * landing order, so overlap planning must not add a (possibly contradicting) edge between them
 * (issue #1134 review: A at `waiting_deps` on B while B is at `waiting_lane` behind A). */
export async function laneSerialisedPairs(
  data: DataLayer,
  selfKey: string,
): Promise<{ pairs: (a: string, b: string) => boolean; edges: { pr_key: string; depends_on_key: string }[] }> {
  // One lane decision per PR: its lane peers (for the no-overlap-edge predicate) AND the lane's
  // canonical landing order (app/mergeTrain.ts `laneLandingOrder`) for the DIRECTED cycle-check edges.
  const edgeSet = new Map<string, { pr_key: string; depends_on_key: string }>();
  const rejoining = (k: string) => k === selfKey || isEnrolling(k);
  const peersOf = async (prKey: string): Promise<Set<string>> => {
    const out = new Set<string>();
    // PROSPECTIVE order (issue #1246): edges and pair suppression both derive from the order that
    // holds once rejoining members reopen, so they can never disagree.
    const decision = await mergeLaneDecisionForPr(data, prKey, rejoining);
    if (!decision || decision.laneTaskIds.length <= 1) return out;
    for (const e of laneOrderEdges(decision.laneOrderPrKeys)) edgeSet.set(`${e.pr_key}->${e.depends_on_key}`, e);
    const task = (await planTasks(data).find({ pr_key: prKey }))[0];
    if (!task) return out;
    const siblings = await planTasks(data).find({ plan_key: task.plan_key });
    for (const k of laneOrderedPeerKeys(decision, siblings, prKey, rejoining)) out.add(k);
    return out;
  };
  const mine = await peersOf(selfKey);
  const cache = new Map<string, Set<string>>([[selfKey, mine]]);
  // Precomputed here (async) so the planner's predicate stays synchronous: the other side's lane is
  // checked too, in case only the peer's task is linked to its PR yet.
  // Only LIVE PRs (#1134 review): a merged/abandoned PR waits on nothing and gates nothing, so its lane
  // is irrelevant — and recomputing it for the repo's whole history made enrollment O(history).
  const repo = parsePr(selfKey)?.repo;
  const live = (await prsTracking(data).all()).filter(
    (p) => p.pr_key !== selfKey && p.repo === repo && (isEnrolling(p.pr_key) || (!TERMINAL_STATUSES.includes(p.derived_status) && p.status !== "merged")),
  );
  for (const p of live) cache.set(p.pr_key, await peersOf(p.pr_key));
  // Lane waits are DIRECTED by the canonical landing order (#1137 review): modelling both directions
  // invented a synthetic reverse edge that made reconciliation reverse acyclic automatic edges.
  const edges = [...edgeSet.values()];
  return {
    pairs: (a, b) => {
      const other = a === selfKey ? b : a;
      return mine.has(other) || (cache.get(other)?.has(selfKey) ?? false);
    },
    edges,
  };
}

/** A PR that depends on `prKey` and may still sit in its external landing queue (it must be
 * withdrawn before `prKey` may land), or null. See {@link firstPendingDependency}. "May still sit"
 * is `status === "queued"` OR an outstanding `queued` entry in the `merges` ledger: an escalation or
 * cancel changes `status` without withdrawing the queue entry (PR #1137 review), so the barrier
 * clears only on confirmed withdrawal (a `dequeued` row), landing, or GitHub reporting it terminal. */
export async function queuedFollowerBarrier(
  data: DataLayer,
  prKey: string,
  token = "",
  io: Parameters<typeof queueEntryLiveness>[3] & { signal?: AbortSignal } = {},
): Promise<string | null> {
  for (const d of await deps(data).find({ depends_on_key: prKey })) {
    // Cancelled (issue #1246 review): start no further probe past the caller's deadline. Fail
    // closed — report this follower as still barring the landing.
    if (io.signal?.aborted) return d.pr_key;
    const row = await prsTracking(data).get(d.pr_key);
    const status = row?.status;
    if (status === "merged") continue;
    // A LIVE queued follower is driven by the queued pass. A CANCELLED one (derived terminal, base
    // still `queued`) is not — cancellation drops its `merge-evicted` subscription — so it must go
    // through the same liveness check as any other unwithdrawn entry, or an operator dequeue never
    // releases its prerequisite (PR #1137 review).
    const cancelled = row !== undefined && TERMINAL_STATUSES.includes(row.derived_status);
    if (status === "queued" && !cancelled) return d.pr_key;
    const outstanding = (await hasOutstandingQueueEntry(data, d.pr_key, nativeArmProbeFor(d.pr_key, token))) ?? (status === "queued" ? { since: undefined } : null);
    if (outstanding === null) continue;
    // Not driven by the queued pass any more: ask GitHub whether the entry can still land. Only an
    // authoritative terminal state releases; unknown (no transport) fails closed.
    // Shared release rule (closed / merged / off the native queue / Mergify reports `left`).
    const parsed = parsePr(d.pr_key);
    if (!parsed || (await queueEntryLiveness(parsed.repo, parsed.number, token, { ...io, since: outstanding.since })) !== "live")
      continue;
    return d.pr_key;
  }
  return null;
}

/** The first recorded dependency of `prKey` that still blocks it from landing, or null when every
 * dependency has merged (or is a moot automatic overlap edge, which is retired here). The ONE
 * dependency check shared by the poller's `waiting_deps` pass and the `pr.merge` worker's
 * land-time re-check (issue #1134): call it under {@link withDependencyLock}(prKey) so no edge can be
 * added between the check and the decision it gates. */
export async function firstPendingDependency(
  data: DataLayer,
  prKey: string,
  token: string,
  opts: { signal?: AbortSignal } = {},
): Promise<string | null> {
  const depRows = await deps(data).find({ pr_key: prKey });
  const signal = opts.signal;
  for (const d of depRows) {
    // Cancelled (issue #1246 review): the caller's deadline fired — start no further probe, fail closed.
    if (signal?.aborted) return d.depends_on_key;
    if (await isDepMerged(data, d.depends_on_key, token, signal)) continue;
    // An automatically derived overlap leader closed without merging can never land (#1134).
    if (
      !isEnrolling(d.depends_on_key) &&
      (await isOverlapEdgeMoot(data, d, token, {
        signal,
        fetchLeader: async (k) => (await prsTracking(data).get(k)) ?? null,
        queueOutstanding: (k) => hasOutstandingQueueEntry(data, k, nativeArmProbeFor(k, token)),
      }))
    ) {
      // Cancelled (issue #1246 review): the caller's deadline fired and its dependency lock is
      // released, so a concurrent enrollment may have recreated this edge since the moot check —
      // never mutate outside the lock. Fail closed; the next (locked) check retires it.
      if (opts.signal?.aborted) return d.depends_on_key;
      // Retire the waived automatic edge (#1134 review) so a later re-enrollment of the dead
      // leader is not kept AHEAD of this PR by a stale edge in the cycle guard.
      await data
        .open()
        .exec(`DELETE FROM "pr_dependencies" WHERE "pr_key" = ? AND "depends_on_key" = ? AND "source" = 'overlap'`, [
          d.pr_key,
          d.depends_on_key,
        ]);
      // The pair no longer orders: drop it from both PR bodies (the shared projection already hides it).
      await refreshOverlapBodies(data, [d.pr_key, d.depends_on_key], token);
      continue;
    }
    return d.depends_on_key;
  }
  // Landing barrier (PR #1137 review): a PR that is still QUEUED yet now waits on `prKey` (e.g. a
  // declared A -> B reversed an automatic B -> A while A sat in the queue) must be withdrawn before
  // `prKey` may land — otherwise both are in flight and A can land first. Derived from live state, so
  // it lifts exactly when the queued pass confirms A's removal (A leaves `queued`).
  if (signal?.aborted) return prKey;
  return await queuedFollowerBarrier(data, prKey, token, { signal });
}

/** Re-evaluate every AUTOMATIC overlap edge by readiness (issue #1397). Overlap ordering is SOFT:
 * among overlapping PRs the one that can land NOW lands first. For each overlap edge
 * `follower -> leader` whose follower is merge-ready while its leader is not ({@link overlapHold}
 * `swap`), the edge is reversed (`leader -> follower`) — or dropped when the reversal would close a
 * cycle — so a green follower is never held behind a churning leader. When the follower then lands
 * first, the former leader rebases on it through the normal merge-stage rebase. Explicit
 * (`Depends-on`) edges are never touched: those are hard. Idempotent; runs every poll pass. Returns
 * the swapped/dropped edges (as they were before the change). */
export async function reevaluateOverlapOrdering(
  data: DataLayer,
  token: string,
  io: {
    refreshBodies?: (keys: readonly string[]) => Promise<void>;
    /** Live landability of a PR whose status alone is ambiguous (`waiting_merge`/`merging`, PR #1400
     * review): true/false from GitHub's mergeability + merge intent, null when unknown. */
    liveLandable?: (prKey: string) => Promise<boolean | null>;
    /** Merge-lane orderings around a PR, joined into the reversal cycle check (PR #1400 review). */
    laneEdges?: (prKey: string) => Promise<{ pr_key: string; depends_on_key: string }[]>;
    /** Merged verdict for a prerequisite not locally merged (default {@link isDepMerged}); read once per pass. */
    depMerged?: (depKey: string) => Promise<boolean>;
  } = {},
): Promise<{ pr_key: string; depends_on_key: string; action: "swapped" | "dropped" }[]> {
  const liveRaw = io.liveLandable ?? ((k: string) => liveLandableFromGithub(data, k, token));
  // Memoised per pass (PR #1400 review): a leader shared by many followers is read from GitHub once.
  const liveMemo = new Map<string, Promise<boolean | null>>();
  const liveLandable = (k: string): Promise<boolean | null> => {
    let p = liveMemo.get(k);
    if (!p) {
      p = liveRaw(k);
      liveMemo.set(k, p);
    }
    return p;
  };
  const laneRaw = io.laneEdges ?? ((k: string) => laneEdgesBestEffort(data, k));
  // The lane lookup is repo-wide (it walks every live PR's lane), so it is computed ONCE per repo per
  // pass (PR #1400 review), not once per candidate pair.
  const laneMemo = new Map<string, Promise<{ pr_key: string; depends_on_key: string }[]>>();
  const laneEdgesOf = (k: string) => {
    const repoKey = parsePr(k)?.repo ?? k;
    let p = laneMemo.get(repoKey);
    if (!p) {
      p = laneRaw(k);
      laneMemo.set(repoKey, p);
    }
    return p;
  };
  const out: { pr_key: string; depends_on_key: string; action: "swapped" | "dropped" }[] = [];
  // A reversed dependency (A waits on B AND B waits on A) is resolved FIRST and deterministically
  // (issue #1139), so the readiness re-evaluation below never acts on a mutual wait.
  for (const d of await resolveReversedOverlapDependencies(data)) {
    out.push({ ...d, action: "dropped" });
    await (io.refreshBodies ?? ((keys) => refreshOverlapBodies(data, keys, token)))([d.pr_key, d.depends_on_key]);
  }
  const allDeps = await deps(data).all();
  // Sorted, so the pass's outcome never depends on the order the table returns rows in.
  const edges = allDeps
    .filter((d) => d.source === "overlap")
    .sort((x, y) => (x.pr_key === y.pr_key ? (x.depends_on_key < y.depends_on_key ? -1 : 1) : x.pr_key < y.pr_key ? -1 : 1));
  if (edges.length === 0) return out;
  // Tracking rows memoised per pass: a PR on many edges is read once.
  // Prerequisites grouped by PR once per pass: a parked check inspects only that PR's own edges, never
  // the whole table (PR #1513 review — no N² scan when many followers share a leader).
  const depsOf = new Map<string, { key: string; overlap: boolean }[]>();
  for (const d of allDeps) {
    const item = { key: d.depends_on_key, overlap: d.source === "overlap" };
    const list = depsOf.get(d.pr_key);
    if (list) list.push(item);
    else depsOf.set(d.pr_key, [item]);
  }
  const depMergedRaw = io.depMerged ?? ((k: string) => isDepMerged(data, k, token));
  // The canonical merged verdict, memoised per pass (one read per key); a failed or unknown read stays
  // pending (fail closed). Consulted for untracked prerequisites AND tracked ones not locally merged —
  // a tracked row can lag a manual merge (PR #1513 review).
  const verdictMemo = new Map<string, Promise<boolean>>();
  const mergedVerdict = (k: string): Promise<boolean> => {
    let p = verdictMemo.get(k);
    if (!p) {
      p = depMergedRaw(k).catch(() => false);
      verdictMemo.set(k, p);
    }
    return p;
  };
  const rowMemo = new Map<string, Promise<{ status: string | null; merged: boolean }>>();
  const rowOf = (k: string): Promise<{ status: string | null; merged: boolean }> => {
    let p = rowMemo.get(k);
    if (!p) {
      p = (async () => {
        const row = await prsTracking(data).get(k);
        // Untracked (PR #1513 review): ask the canonical dependency verdict once per pass; a failed or
        // unknown read stays pending (fail closed).
        if (!row) return { status: null, merged: await mergedVerdict(k) };
        const merged = row.status === "merged" || row.derived_status === "merged";
        return { status: TERMINAL_STATUSES.includes(row.derived_status) ? null : row.status, merged };
      })();
      rowMemo.set(k, p);
    }
    return p;
  };
  // Parked (issue #1416): `k` waits in `waiting_deps` on a dependency other than `peer` that has not
  // merged per its tracking row (an untracked prerequisite asks the canonical verdict once per pass; an
  // unknown read counts as pending — fail closed). From the pass's dependency snapshot.
  // `skipYieldable` (PR #1513 review — fan-in): an AUTOMATIC overlap hold on a leader that is itself
  // parked is yieldable, not a real prerequisite — it will swap in turn — so it does not park `k`.
  // Otherwise a follower with several parked overlap leaders would never take the lead on any of them.
  const parkedBeside = async (k: string, status: string | null, peer: string, skipYieldable = false): Promise<boolean> => {
    if (status !== "waiting_deps") return false;
    for (const dep of depsOf.get(k) ?? []) {
      if (dep.key === peer) continue;
      const row = await rowOf(dep.key);
      if (row.merged || (await mergedVerdict(dep.key))) continue;
      if (skipYieldable && dep.overlap && !isEnrolling(dep.key) && (await parkedBeside(dep.key, row.status, k))) continue;
      return isParked(status, true);
    }
    return false;
  };
  for (const e of edges) {
    try {
      // A PR mid-(re)enrollment reads a stale status until its atomic reopen: leave its edges alone.
      if (isEnrolling(e.pr_key) || isEnrolling(e.depends_on_key)) continue;
      const { status: fStatus } = await rowOf(e.pr_key);
      const { status: lStatus, merged: leaderMerged } = await rowOf(e.depends_on_key);
      // Cheapest gate first (PR #1513 review): if even the most permissive verdict (leader parked,
      // follower ready and unparked) cannot swap, skip before parking resolution probes any prerequisite.
      if (!leaderMerged && overlapHold(fStatus, lStatus, { follower: true, leader: false, leaderParked: true }) !== "swap") continue;
      // A parked side (issue #1416) is not ready: a parked leader yields, a parked follower never takes the lead.
      const leaderParked = await parkedBeside(e.depends_on_key, lStatus, e.pr_key);
      // Only consulted against a parked leader (two parked PRs must not ping-pong); against a plainly
      // not-ready leader the pre-#1416 swap stands, so its order is settled before either can land.
      const followerParked = leaderParked && (await parkedBeside(e.pr_key, fStatus, e.depends_on_key, true));
      const parked = { leaderParked, followerParked };
      // Cheap status-only pre-check first; read GitHub only for an ambiguous side of a candidate swap.
      if (overlapHold(fStatus, lStatus, { follower: true, leader: false, ...parked }) !== "swap") continue;
      const dropOnly = leaderMerged;
      if (!leaderMerged) {
        const live = {
          leader: needsLiveReadiness(lStatus) ? await liveLandable(e.depends_on_key) : null,
          // The follower becomes the new leader: its readiness probe is ALWAYS consulted, and a FAILED
          // probe (false) never receives the reversed edge — failed is not ready (PR #1400 review).
          follower: await liveLandable(e.pr_key),
        };
        if (live.follower === false) continue;
        if (overlapHold(fStatus, lStatus, { ...(needsLiveReadiness(fStatus) ? live : { ...live, follower: true }), ...parked }) !== "swap")
          continue;
      }
      // Lane waits are real waits: the reversal must not close a cycle through them either.
      const lane = dropOnly ? [] : [...(await laneEdgesOf(e.pr_key)), ...(await laneEdgesOf(e.depends_on_key))];
      const action = await withRewriteLocks(
        e.pr_key,
        async () => {
          let done: "swapped" | "dropped" | null = null;
          await serialTx(data.open(), async (q) => {
            const all = await q.query<PrDependency>(`SELECT "pr_key", "depends_on_key", "source" FROM "pr_dependencies"`);
            const self = (d: PrDependency) => d.pr_key === e.pr_key && d.depends_on_key === e.depends_on_key;
            // Re-check under the locks: still an automatic edge (an explicit declaration may have
            // replaced it meanwhile — then it is hard and stays).
            if (!all.some((d) => self(d) && d.source === "overlap")) return;
            await q.exec(`DELETE FROM "pr_dependencies" WHERE "pr_key" = ? AND "depends_on_key" = ? AND "source" = 'overlap'`, [
              e.pr_key,
              e.depends_on_key,
            ]);
            const rest = all.filter((d) => !self(d));
            // A merged leader waits on nothing: the edge is dropped, never reversed toward it.
            if (dropOnly || wouldCloseCycle([...rest, ...lane], e.depends_on_key, e.pr_key)) {
              done = "dropped";
              return;
            }
            await q.exec(
              `INSERT INTO "pr_dependencies" ("pr_key", "depends_on_key", "created_at", "source") VALUES (?, ?, ?, 'overlap')
               ON CONFLICT ("pr_key", "depends_on_key") DO NOTHING`,
              [e.depends_on_key, e.pr_key, now()],
            );
            await q.exec(`UPDATE "pr_overlaps" SET "relation" = 'leads' WHERE "pr_key" = ? AND "other_key" = ?`, [e.pr_key, e.depends_on_key]);
            await q.exec(`UPDATE "pr_overlaps" SET "relation" = 'waits-on' WHERE "pr_key" = ? AND "other_key" = ?`, [e.depends_on_key, e.pr_key]);
            done = "swapped";
          });
          return done;
        },
        [e.depends_on_key],
      );
      if (action === null) continue;
      out.push({ pr_key: e.pr_key, depends_on_key: e.depends_on_key, action });
      console.log(`[overlap] ${e.pr_key} ready, leader ${e.depends_on_key} not: edge ${action}`);
      await (io.refreshBodies ?? ((keys) => refreshOverlapBodies(data, keys, token)))([e.pr_key, e.depends_on_key]);
    } catch (err) {
      console.warn(`[overlap] re-evaluate ${e.pr_key} -> ${e.depends_on_key}: ${err}`);
    }
  }
  return out;
}

/** Drop the losing edge of every reversed dependency pair (issue #1139, {@link resolveReversedOverlapEdges}).
 * Each drop is re-derived inside one transaction under both PRs' dependency locks and the graph lock,
 * so a concurrent writer can neither re-introduce nor double-resolve the pair. Returns the dropped edges. */
export async function resolveReversedOverlapDependencies(data: DataLayer): Promise<{ pr_key: string; depends_on_key: string }[]> {
  const candidateOf = async (keys: readonly string[]) => {
    const m = new Map<string, OverlapCandidate>();
    for (const k of keys) {
      const row = await prsTracking(data).get(k);
      if (row) m.set(k, { prKey: k, status: TERMINAL_STATUSES.includes(row.derived_status) ? "" : row.status, createdAt: row.created_at });
    }
    return m;
  };
  const all = await deps(data).all();
  const planned = resolveReversedOverlapEdges(all, () => null);
  if (planned.length === 0) return [];
  const dropped: { pr_key: string; depends_on_key: string }[] = [];
  for (const p of planned) {
    const pair = [p.pr_key, p.depends_on_key];
    const cands = await candidateOf(pair);
    try {
      const gone = await withRewriteLocks(
        p.pr_key,
        () =>
          serialTx(data.open(), async (q) => {
            const live = (await q.query<PrDependency>(`SELECT "pr_key", "depends_on_key", "source" FROM "pr_dependencies"`)).filter(
              (e) => pair.includes(e.pr_key) && pair.includes(e.depends_on_key),
            );
            const loser = resolveReversedOverlapEdges(live, (k) => cands.get(k) ?? null)[0];
            if (!loser) return null;
            await q.exec(`DELETE FROM "pr_dependencies" WHERE "pr_key" = ? AND "depends_on_key" = ? AND "source" = 'overlap'`, [
              loser.pr_key,
              loser.depends_on_key,
            ]);
            // The surviving order is `depends_on_key -> pr_key`: the loser's head now leads.
            await q.exec(`UPDATE "pr_overlaps" SET "relation" = 'leads' WHERE "pr_key" = ? AND "other_key" = ?`, [loser.pr_key, loser.depends_on_key]);
            await q.exec(`UPDATE "pr_overlaps" SET "relation" = 'waits-on' WHERE "pr_key" = ? AND "other_key" = ?`, [loser.depends_on_key, loser.pr_key]);
            return loser;
          }),
        [p.depends_on_key],
      );
      if (gone) {
        dropped.push(gone);
        console.log(`[overlap] reversed dependency ${gone.pr_key} <-> ${gone.depends_on_key}: dropped ${gone.pr_key} -> ${gone.depends_on_key}`);
      }
    } catch (err) {
      console.warn(`[overlap] reversed dependency ${p.pr_key} <-> ${p.depends_on_key}: ${err}`);
    }
  }
  return dropped;
}

/** Live landability of `prKey` for overlap ordering (PR #1400 review): false when merge intent was
 * withdrawn or GitHub's mergeability verdict is anything but `ready` (pending/red checks, conflict,
 * draft — incl. a human draft hold — or blocked); null when it cannot be read. */
async function liveLandableFromGithub(data: DataLayer, prKey: string, token: string): Promise<boolean | null> {
  try {
    const row = await prs(data).get(prKey);
    if (!row) return null;
    if (row.merge_requested === 0) return false;
    const st = await fetchPrState(row.repo, row.number, token, { withReviewThreads: true });
    if (st === null) return null;
    const protocol = await loadMergeProtocol(row.repo, token).catch(() => null);
    return classifyMergeability(st, protocol ?? undefined) === "ready";
  } catch (err) {
    console.warn(`[overlap] ${prKey} live readiness: ${err}`);
    return null;
  }
}

/** The dependency-wait timer fired for `prKey` (issue #1397). An AUTOMATIC overlap edge must never
 * cause a dependency-wait escalation: release every still-pending overlap edge of `prKey` (the
 * ordering is soft — `prKey` may land first and the other PR rebases on it), then report whether a
 * HARD (declared / agent-discovered) dependency is still pending. `rewait`: only overlap edges held
 * it, so it re-enters the dependency wait (the poller clears it on the next pass); `escalate`: a hard
 * dependency still blocks, so the human escalation stands. */
export async function releaseOverlapEdgesOnDepsTimeout(
  data: DataLayer,
  prKey: string,
  token: string,
  io: DepsTimeoutIo = {},
): Promise<"rewait" | "escalate"> {
  const out = await releaseOverlapEdgesFenced(data, prKey, token, io, undefined);
  if (typeof out !== "string") throw new Error(`[overlap] ${prKey}: unfenced release cannot be fenced`);
  return out;
}

type DepsTimeoutIo = { isMerged?: (depKey: string) => Promise<boolean>; refreshBodies?: (keys: readonly string[]) => Promise<void> };

async function releaseOverlapEdgesFenced(
  data: DataLayer,
  prKey: string,
  token: string,
  io: DepsTimeoutIo,
  fence: DepsTimeoutFence | undefined,
): Promise<"rewait" | "escalate" | DepsTimeoutFenced> {
  const isMerged = io.isMerged ?? ((k: string) => isDepMerged(data, k, token));
  let released: string[] = [];
  let hardPending = false;
  let fenced: DepsTimeoutFenced | null = null;
  // Read, classify and delete under ONE dependency lock (PR #1400 review): a concurrent `Depends-on`
  // adoption that upgrades an overlap edge to hard is then seen here, so the decision escalates on it
  // instead of re-waiting a full dependency timeout.
  await withDependencyLock(prKey, async () => {
    // The hard-edge merged-state reads hit GitHub, so they run BEFORE the transaction (never inside it).
    const hardMerged = new Map<string, boolean>();
    for (const d of await deps(data).find({ pr_key: prKey })) {
      if (d.source === "overlap") continue;
      // A hard edge whose merged state cannot be read counts as still pending (PR #1400 review).
      hardMerged.set(
        d.depends_on_key,
        await isMerged(d.depends_on_key).catch((err) => {
          console.warn(`[overlap] ${prKey}: merged-state read for ${d.depends_on_key} failed: ${err}`);
          return false;
        }),
      );
    }
    // Issue #1139: the replay lookup, the FRESH ownership/terminal guard, the edge deletes and the
    // recorded verdict commit together in ONE transaction, still under the dependency lock that
    // enrollment takes — a timer that passed an earlier check can never delete a replacement run's
    // edges, and a crash or redelivery can never repeat a release whose verdict did not commit.
    await serialTx(data.open(), async (t: GatewayDataSource) => {
      if (fence) {
        fenced = await fence.check(t);
        if (fenced !== null) return;
      }
      const rows = await t.query<{ depends_on_key: string; source: string }>(
        `SELECT "depends_on_key", "source" FROM "pr_dependencies" WHERE "pr_key" = ?`,
        [prKey],
      );
      released = [];
      hardPending = false;
      for (const d of rows) {
        // An overlap edge is released whether or not its leader merged (deleting a satisfied edge is
        // harmless). A hard edge not read above (adopted since) counts as pending.
        if (d.source === "overlap") released.push(d.depends_on_key);
        else if (hardMerged.get(d.depends_on_key) !== true) hardPending = true;
      }
      for (const k of released) {
        await t.exec(`DELETE FROM "pr_dependencies" WHERE "pr_key" = ? AND "depends_on_key" = ? AND "source" = 'overlap'`, [prKey, k]);
      }
      if (fence) await fence.commit(t, hardPending ? "escalate" : "rewait");
    });
  });
  if (fenced !== null) return fenced;
  if (released.length > 0) {
    console.log(`[overlap] ${prKey}: dependency-wait timeout released overlap edge(s) on ${released.join(", ")}`);
    // Bodies are refreshed only AFTER the transaction committed (never inside it: GitHub I/O).
    await (io.refreshBodies ?? ((keys) => refreshOverlapBodies(data, keys, token)))([prKey, ...released]);
  }
  return hardPending ? "escalate" : "rewait";
}

/** A {@link releaseOverlapEdgesOnDepsTimeout} short-circuit decided INSIDE its transaction. */
export type DepsTimeoutFenced = { fenced: "replay"; verdict: string } | { fenced: "ignored"; reason: string };
interface DepsTimeoutFence {
  check(t: GatewayDataSource): Promise<DepsTimeoutFenced | null>;
  commit(t: GatewayDataSource, verdict: "rewait" | "escalate"): Promise<void>;
}

/** The dependency-wait timer fired for `prKey` — the PERSISTED and GUARDED entry the `pr.deps-timeout`
 * worker uses (issue #1139). Each firing is recorded in `pr_deps_timeouts` keyed by its job:
 *   • a redelivered job replays its recorded verdict and acts on nothing again — but only while its run
 *     is still live and owned (a resolved/superseded run is ignored even on replay);
 *   • a timer that fires after its run RESOLVED (the PR merged, its run is terminal, or the row is gone)
 *     or was ORPHANED, or whose instance was SUPERSEDED (the row's `process_key` is another instance)
 *     releases nothing — it is recorded `ignored` and reported `ignored: true`; the worker routes it to
 *     the stale-timer END of merge-loop (never back into `wait-deps`, where a live stale token would
 *     share the replacement's correlation key), so a stale timer can never act on a replacement run.
 * The replay lookup, guard, deletes and verdict all commit in ONE transaction under the dependency lock. */
export async function fireDepsTimeout(
  data: DataLayer,
  prKey: string,
  jobKey: string,
  owner: string,
  token: string,
  io: DepsTimeoutIo = {},
): Promise<{ verdict: "rewait" | "escalate"; ignored: boolean }> {
  const record = (t: GatewayDataSource, verdict: string, reason: string | null) =>
    t.exec(
      "INSERT INTO pr_deps_timeouts (pr_key, job_key, owner, verdict, reason, fired_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(pr_key, job_key) DO NOTHING",
      [prKey, jobKey, owner === "" ? null : owner, verdict, reason, now()],
    );
  const out = await releaseOverlapEdgesFenced(data, prKey, token, io, {
    async check(t) {
      // `derived_status` is a derived projection (not a column), read just before the transaction; a
      // terminal status is sticky, so that read cannot go stale towards "live". Ownership and the raw
      // status are re-read FRESH inside the transaction.
      const derived = (await prsTracking(data).get(prKey))?.derived_status ?? null;
      const raw = (
        await t.query<{ status: string | null; process_key: unknown }>("SELECT status, process_key FROM pull_requests WHERE pr_key = ?", [prKey])
      )[0];
      const row = raw ? { ...raw, derived_status: derived } : undefined;
      const rowOwner = row?.process_key == null ? "" : String(row.process_key);
      const resolved = !row
        ? "the PR is no longer tracked"
        : row.status === "merged" || row.derived_status === "merged"
          ? "the PR already merged"
          : row.derived_status !== null && TERMINAL_STATUSES.includes(row.derived_status)
            ? `the run already resolved (${row.derived_status})`
            : row.status === ORPHANED_STATUS || row.derived_status === ORPHANED_STATUS
              ? "the run was orphaned (its owner key is retained but no longer live)"
              : owner === "" || rowOwner === ""
              ? "the timer's owning instance could not be established (fail closed)"
              : rowOwner !== owner
                ? `the timer's instance ${owner} was superseded by ${rowOwner}`
                : null;
      // The lifecycle/ownership guard runs BEFORE the replay (PR #1457 review): a redelivery whose
      // run resolved or was superseded after the verdict committed must not replay a stale `escalate`
      // into the replacement run. Its recorded row is kept (ON CONFLICT DO NOTHING).
      const recorded = (await t.query<{ verdict: string }>("SELECT verdict FROM pr_deps_timeouts WHERE pr_key = ? AND job_key = ?", [prKey, jobKey]))[0];
      if (resolved === null) return recorded ? { fenced: "replay", verdict: recorded.verdict } : null;
      await record(t, "ignored", resolved);
      return { fenced: "ignored", reason: resolved };
    },
    async commit(t, verdict) {
      await record(t, verdict, null);
    },
  });
  if (typeof out === "string") return { verdict: out, ignored: false };
  if (out.fenced === "replay") return { verdict: out.verdict === "escalate" ? "escalate" : "rewait", ignored: out.verdict === "ignored" };
  console.log(`[overlap] ${prKey}: dependency-wait timeout ignored — ${out.reason}`);
  return { verdict: "rewait", ignored: true };
}

/** Restore the pollable `waiting_deps` state after a dependency-wait timeout re-waits (PR #1400
 * review). A poller pass that saw `wait-deps` open just before the timer fired can still flip the row
 * to `merging` and publish `deps-cleared` while the token sits in `deps-timeout-recheck` (no
 * subscription), so the message is dropped. Re-entering the wait with the row left at `merging` would
 * wedge: no pass scans `merging`, and every later timeout just re-waits. This compare-and-set reverts
 * ONLY that stale `merging`, and ONLY for the owning instance, so the next pass re-publishes into the
 * re-opened subscription. Returns whether it restored the row. */
export async function restoreDepsWaitAfterTimeout(data: DataLayer, prKey: string, owner: string): Promise<boolean> {
  if (owner === "") return false;
  // Serialised with the poller's publish under the PR's dependency lock (PR #1400 review), which
  // re-checks the `wait-deps` subscription inside the same lock: a publication delayed past this
  // restoration finds the subscription closed and leaves the row `waiting_deps` for the next pass.
  const res = await withDependencyLock(prKey, () =>
    data
      .open()
      .exec(
        "UPDATE pull_requests SET status = 'waiting_deps', updated_at = ? WHERE pr_key = ? AND status = 'merging' AND CAST(process_key AS TEXT) = ?",
        [now(), prKey, owner],
      ),
  );
  const restored = (res?.changed ?? 0) > 0;
  if (restored) console.log(`[overlap] ${prKey}: restored waiting_deps after a stale deps-cleared publication`);
  return restored;
}

/** Every OPEN (`CREATED`) `deps-cleared` subscription in the engine, as `{prKey, processKey}`.
 * `null` when the transport is unhappy (unknown — retry next pass). Paginates by cursor. */
export async function openDepsWaitSubscriptions(
  base: string,
  headers: EngineHeaderSource,
): Promise<{ prKey: string; processKey: string }[] | null> {
  const out: { prKey: string; processKey: string }[] = [];
  let after: string | undefined;
  for (let pageNo = 0; pageNo < 100; pageNo++) {
    try {
      const res = await fetch(`${base}/message-subscriptions/search`, {
        method: "POST",
        headers: await resolveEngineHeaders(headers),
        body: JSON.stringify({
          filter: { messageName: "deps-cleared", messageSubscriptionState: "CREATED" },
          page: after ? { limit: 100, after } : { limit: 100 },
        }),
      });
      if (!res.ok) return null;
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      const body = (await res.json()) as { items?: MessageSubscriptionSearchItem[]; page?: { endCursor?: string } };
      const items = body.items ?? [];
      for (const it of items) {
        if (it.messageName !== "deps-cleared") continue;
        if (typeof it.messageSubscriptionState !== "string" || it.messageSubscriptionState.toUpperCase() !== "CREATED") continue;
        if (typeof it.correlationKey !== "string" || it.correlationKey === "") continue;
        if (it.processInstanceKey == null || String(it.processInstanceKey) === "") continue;
        out.push({ prKey: it.correlationKey, processKey: String(it.processInstanceKey) });
      }
      const next = body.page?.endCursor;
      if (items.length < 100 || !next || next === after) return out;
      after = next;
    } catch (err) {
      console.error(`[poller] deps-cleared subscription search: ${err}`);
      return null;
    }
  }
  return out;
}

/** Periodic engine-side reconcile for the dependency wait (issue #1489). For every merge loop parked
 * at `wait-deps` (an open `deps-cleared` subscription) whose `pr_dependencies` rows are all satisfied
 * or absent, publish `deps-cleared` — regardless of the read-model row's status, so a waiter that
 * dropped out of the `waiting_deps` scan (a transient GitHub read failure, a missing/mis-staged row,
 * an edge deleted by hand) is still woken on the next pass. Rows at `waiting_deps` are left to the
 * canonical block-1 pass. Returns the woken prKeys. */
/** Row statuses the engine-side deps reconcile may act on: merge-stage statuses only (fail closed). */
const DEPS_RECONCILE_STATUSES: ReadonlySet<string> = new Set(["waiting_deps", "waiting_merge", "merging", "queued"]);

/** The abandon token carried by a process instance's `abandonUrl` variable. `undefined` when the
 * instance has no (parseable) `abandonUrl`; `null` when the engine read failed (caller defers). */
async function instanceAbandonToken(
  base: string,
  headers: EngineHeaderSource,
  processKey: string,
): Promise<string | undefined | null> {
  try {
    const res = await fetch(`${base}/variables/search`, {
      method: "POST",
      headers: await resolveEngineHeaders(headers),
      body: JSON.stringify({ filter: { processInstanceKey: processKey, name: "abandonUrl" }, page: { limit: 10 } }),
    });
    if (!res.ok) return null;
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const body = (await res.json()) as { items?: { name?: string; value?: unknown }[] };
    for (const it of body.items ?? []) {
      if (it.name !== "abandonUrl" || typeof it.value !== "string") continue;
      let url: unknown = it.value;
      try {
        url = JSON.parse(it.value);
      } catch {
        // already a raw string
      }
      const t = typeof url === "string" ? abandonTokenFromUrl(url) : undefined;
      if (t) return t;
    }
    return undefined;
  } catch (err) {
    console.error(`[poller] abandonUrl read for ${processKey}: ${err}`);
    return null;
  }
}

/** Whether the engine still runs `processKey`: `true` ACTIVE, `false` a known terminal state or
 * absent, `null` unknown (transport failure / uninterpretable state — callers defer). */
async function engineInstanceActive(base: string, headers: EngineHeaderSource, processKey: string): Promise<boolean | null> {
  try {
    const res = await fetch(`${base}/process-instances/search`, {
      method: "POST",
      headers: await resolveEngineHeaders(headers),
      body: JSON.stringify({ filter: { processInstanceKey: processKey }, page: { limit: 10 } }),
    });
    if (!res.ok) return null;
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const body = (await res.json()) as { items?: { processInstanceKey?: string | number; state?: string }[] };
    const match = (body.items ?? []).find((it) => it.processInstanceKey != null && String(it.processInstanceKey) === processKey);
    if (!match) return false;
    const state = String(match.state ?? "").trim().toUpperCase();
    if (state === "ACTIVE") return true;
    return ENGINE_TERMINAL_STATES.has(state) ? false : null;
  } catch (err) {
    console.error(`[poller] instance state ${processKey}: ${err}`);
    return null;
  }
}

/** Point a merge-stage row at the live `wait-deps` owner when its recorded owner is missing or
 * verifiably retired. Owner- and status-fenced: a row whose owner is still ACTIVE (a live successor
 * or any other live instance), or whose owner/status moved since it was read, is never rewritten.
 * Returns whether the row is now owned by `liveKey` (callers skip the wake otherwise). */
async function repairDepsWaiterOwner(
  data: DataLayer,
  base: string,
  headers: EngineHeaderSource,
  prKey: string,
  status: string,
  recorded: unknown,
  liveKey: string,
  retirePending: unknown = null,
): Promise<boolean> {
  const owner = recorded == null ? "" : String(recorded);
  if (owner === liveKey) return true;
  // Never re-adopt a predecessor that is pending retirement while the row names a different owner
  // (PR #1492 review): its successor took over, and re-owning it would also make
  // `process_key === retire_pending_key`, so later retirement retries would skip it.
  if (retirePending != null && String(retirePending) === liveKey) return false;
  if (owner !== "" && (await engineInstanceActive(base, headers, owner)) !== false) return false;
  // Recover the live instance's abandon token too (PR #1492 review): a row rebuilt by `ensurePr`
  // carries a freshly-minted token, which would 404 the live agents' abort checks. An unreadable
  // variable defers the repair; an instance without `abandonUrl` keeps the row's token.
  const recovered = await instanceAbandonToken(base, headers, liveKey);
  if (recovered === null) return false;
  const ts = now();
  const res = await data
    .open()
    .exec(
      // Also stamp the merge-stage marker if it is missing (PR #1492 review): `submitPrCritical`
      // recognises a merge-stage owner by `converged_at`, so a NULL one would make an operator's
      // `autoMerge=false` hold exhaust its retries against this live merge loop.
      "UPDATE pull_requests SET process_key = ?, updated_at = ?, converged_at = COALESCE(converged_at, ?), abandon_token = COALESCE(?, abandon_token) WHERE pr_key = ? AND status = ? AND COALESCE(CAST(process_key AS TEXT), '') = ?",
      [liveKey, ts, ts, recovered ?? null, prKey, status, owner],
    );
  if (res.changed === 0) return false;
  // The owner rewrite changes which lock rows alias this PR run, so drop the pass-cached snapshot
  // (issue #1540 closer look), mirroring the stranded-waiter restore below.
  const repo = parsePr(prKey)?.repo;
  if (repo) invalidateTrackedRunsScan(data, repo);
  console.log(`[poller] deps reconcile ${prKey}: owner ${owner || "(none)"} -> ${liveKey}`);
  return true;
}

export async function reconcileStrandedDepsWaiters(
  data: DataLayer,
  engine: EngineClient,
  token: string,
  base: string,
  headers: EngineHeaderSource,
  skip: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const subs = await openDepsWaitSubscriptions(base, headers);
  if (subs === null) return [];
  const woken: string[] = [];
  for (const { prKey, processKey } of subs) {
    try {
      if (skip.has(prKey)) continue; // block 1 already decided it this pass
      const row = await prs(data).get(prKey);
      // Fail closed on ownership: only an absent row or a MERGE-stage status may belong to this
      // waiter. A review-stage / handoff / terminal status (`converging` while finalize is still
      // handing off, a successor's `waiting_review`, `escalated`, …) is never touched.
      if (row && !DEPS_RECONCILE_STATUSES.has(row.status)) continue;
      const parsed = row ? null : parsePr(prKey);
      if (!row && parsed === null) continue; // unparseable correlation key: cannot restore a row
      const done = await withDependencyLock(prKey, async () => {
        if ((await messageSubscriptionOpen(base, headers, processKey, "deps-cleared", prKey)) !== true) return false;
        if ((await firstPendingDependency(data, prKey, token)) !== null) {
          // A live `wait-deps` waiter whose row is mis-staged out of the `waiting_deps` scan must not keep
          // a SHARED repo-lock hold either (issue #1364 review) — the same A→B→X→A cycle block 1 breaks.
          // Owner-fenced: park only when the row names this live subscription's instance.
          if (row && row.process_key != null && String(row.process_key) === processKey) {
            await parkPrRunSharedHold(data, engine, prKey, { status: row.status, processKey: row.process_key });
          }
          return false;
        }
        const message = { name: "deps-cleared", correlationKey: prKey, variables: {} };
        if (row) {
          // Repair a missing or retired owner BEFORE the wake (PR #1492 review): `arm-merge` updates
          // only the status, so a row left naming a null/terminated owner would make the next
          // `waiting_merge` pass start a spurious convergence handoff (null) or skip the PR as
          // cancelled (terminated). The live subscription's instance is the real owner.
          if (!(await repairDepsWaiterOwner(data, base, headers, prKey, row.status, row.process_key, processKey, row.retire_pending_key))) return false;
          // Take back a hold parked above before the wake, exactly as block 1 does (stay parked otherwise).
          if (!(await reacquireParkedPrRunLock(data, engine, prKey, undefined, { status: row.status, processKey }))) return false;
          return await flipToMergingThenPublish(data, engine, prKey, row.status, message);
        }
        // Absent row: restore it (owned by the waiting merge loop) at `waiting_deps` BEFORE publishing,
        // so `arm-merge` (which only updates an existing row) moves it into the `waiting_merge` scan.
        if (parsed === null || (await prs(data).get(prKey))) return false;
        // Keep the abandon token the live instance's agents were handed (its `abandonUrl` var):
        // a freshly-minted one would 404 their abort check, which reads as a cancellation. An
        // unreadable variable defers the restore to a later pass; an instance with no `abandonUrl`
        // at all (predates the variable) gets a fresh token, as `ensurePr` does.
        const recovered = await instanceAbandonToken(base, headers, processKey);
        if (recovered === null) return false;
        const ts = now();
        await prs(data).insert({
          pr_key: prKey,
          repo: parsed.repo,
          number: parsed.number,
          url: `https://github.com/${parsed.repo}/pull/${parsed.number}`,
          status: "waiting_deps",
          current_round: 0,
          process_key: processKey,
          // The waiter is a merge-stage owner: stamp the convergence marker `submitPrCritical`
          // uses to recognise merge-stage adoption (PR #1492 review).
          converged_at: ts,
          abandon_token: recovered ?? mintAbandonToken(),
          created_at: ts,
          updated_at: ts,
        });
        invalidateTrackedRunsScan(data, parsed.repo); // the restored row is a new implicit holder
        return await flipToMergingThenPublish(data, engine, prKey, "waiting_deps", message);
      });
      if (done) {
        woken.push(prKey);
        console.log(`[poller] deps reconcile: woke stranded waiter ${prKey} (row ${row?.status ?? "absent"})`);
      }
    } catch (err) {
      console.error(`[poller] deps reconcile ${prKey}: ${err}`);
    }
  }
  return woken;
}

/** PRs whose `nwf-overlap` body section the opt-out sweep already removed (issue #1931): the cleanup
 * runs once per PR per opted-out period, so a clean body is not re-read on every poll pass. Any time
 * a repo reads as opted IN, its acknowledgements are dropped ({@link forgetOverlapOptOutCleanup}), so
 * an off → on → off transition re-cleans the state the opted-in period recreated. The set lives in
 * `prOverlap.ts` so a body refresh that re-renders the section drops its acknowledgement. */
/** Body-cleanup attempt order (issue #1931 review): prKey → sequence of its latest FAILED attempt.
 * Never-attempted keys go first, then failures oldest-first, so failing PRs cannot starve the cap. */
const overlapOptOutFailed = new Map<string, number>();
let overlapOptOutSeq = 0;
/** Opt-out acknowledgements (cleaned body, or terminal PR reported CLOSED): prKey → run state at that
 * time. A later state change (a resubmission) re-arms the cleanup (issue #1936). */
const overlapOptOutAckStatus = new Map<string, string>();
/** The run identity an acknowledgement is keyed on: status AND engine instance, so a same-status
 * replacement run (a new `process_key`) re-arms the cleanup too (issue #1936 review). */
const optOutAckIdentity = (p: { derived_status: string; process_key?: unknown }): string =>
  `${p.derived_status}\u0000${p.process_key == null ? "" : String(p.process_key)}`;

/** Drop the opt-out cleanup acknowledgements of every PR in `repo` (it reads as opted in again). */
export function forgetOverlapOptOutCleanup(repo: string): void {
  for (const k of [...overlapOptOutCleaned]) if (parsePr(k)?.repo === repo) overlapOptOutCleaned.delete(k);
  for (const k of [...overlapOptOutAckStatus.keys()]) if (parsePr(k)?.repo === repo) overlapOptOutAckStatus.delete(k);
}

/** Seams for {@link sweepOptedOutOverlaps} (tests). */
export interface OverlapOptOutSweepIo {
  /** The repo's overlap policy; `null` when unknown (then nothing changes). */
  policy?: (repo: string) => Promise<OverlapPolicy | null>;
  /** Strip one PR's overlap section with compare-and-set; resolves true when the body is clean. */
  stripBody?: (prKey: string) => Promise<boolean>;
  /** Whether a PR whose engine run is terminal is still OPEN on GitHub; `null` when unknown (then
   * it is retried on a later pass). */
  isOpen?: (prKey: string) => Promise<boolean | null>;
  /** Max terminal-PR open probes, and max body cleanups, per pass across ALL repos. Default {@link OVERLAP_OPT_OUT_BODY_CAP}. */
  cap?: number;
}

/** Max PR bodies {@link sweepOptedOutOverlaps} cleans per poll pass. */
export const OVERLAP_OPT_OUT_BODY_CAP = 10;

/** Background cleanup for repos with overlap ordering OFF (issue #1931) — never on the submit path.
 * Per repo with in-flight PRs whose policy reads `serialize: false`:
 *   • retire every AUTOMATIC (`source='overlap'`) edge left from when ordering was on, releasing the
 *     PRs waiting on them (explicit `Depends-on` / `--dependsOn` edges are never touched);
 *   • clear the in-flight PRs' non-ordering overlap rows (informational / released), so the status
 *     data shows no stale overlaps;
 *   • remove the `nwf-overlap` section from each in-flight PR body once, with compare-and-set.
 * An unreadable policy changes nothing. Best-effort; never throws. */
export async function sweepOptedOutOverlaps(
  data: DataLayer,
  token: string,
  io: OverlapOptOutSweepIo = {},
): Promise<{ retired: string[]; cleaned: string[] }> {
  const out: { retired: string[]; cleaned: string[] } = { retired: [], cleaned: [] };
  try {
    // Body-cleanup candidates are selected by GitHub open state, not run state (issue #1931 review): a
    // `converged` review-only run or an `abandoned` run can still have an OPEN PR. A terminal run's
    // PR is confirmed open on GitHub (once per opted-out period) before its body is touched.
    const tracked = (await prsTracking(data).all()).filter((p) => p.status !== "merged" && !isEnrolling(p.pr_key));
    // Resubmission race (issue #1936): a PR acknowledged (cleaned, or reported CLOSED on GitHub) whose
    // run state has since changed (resubmitted, reopened, back in flight) is re-armed, so a section
    // the new run renders is cleaned instead of staying acknowledged for the whole opted-out period.
    for (const p of tracked) {
      const at = overlapOptOutAckStatus.get(p.pr_key);
      if (at !== undefined && at !== optOutAckIdentity(p)) {
        overlapOptOutAckStatus.delete(p.pr_key);
        overlapOptOutCleaned.delete(p.pr_key);
      }
    }
    const live = tracked.filter((p) => !TERMINAL_STATUSES.includes(p.derived_status));
    const terminal = tracked.filter((p) => TERMINAL_STATUSES.includes(p.derived_status));
    const isOpen =
      io.isOpen ??
      (async (k: string) => {
        const pr = parsePr(k);
        const st = pr ? await withOverlapDeadline(fetchPrState(pr.repo, pr.number, token), OVERLAP_IO_TIMEOUT_MS, `${k} state`) : null;
        return st ? st.state === "open" : null;
      });
    const automatic = (await deps(data).all()).filter((d) => d.source === "overlap");
    const repos = new Set([...tracked.map((p) => p.repo), ...automatic.map((d) => parsePr(d.pr_key)?.repo ?? "")]);
    const readPolicy =
      io.policy ?? (async (repo: string) => (await (defaultOverlapIo(async () => false).policy ?? (async () => null))(repo, token)) ?? null);
    const budget = io.cap ?? OVERLAP_OPT_OUT_BODY_CAP;
    const bodies: string[] = [];
    const probeCandidates: typeof terminal = [];
    // Clear one PR's non-ordering overlap rows and queue its body cleanup.
    const clearOverlapRows = async (prKey: string): Promise<void> => {
      try {
        // On the shared queue (issue #1931 review): never join (and roll back with) another
        // handler's suspended transaction while the PR is then cached as cleaned.
        await serialTx(data.open(), (q) =>
          q.exec(`DELETE FROM "pr_overlaps" WHERE ("pr_key" = ? OR "other_key" = ?) AND "relation" IN ('informational', 'released')`, [
            prKey,
            prKey,
          ]),
        );
      } catch (err) {
        console.warn(`[overlap] ${prKey}: overlap rows not cleared (${err})`);
        return;
      }
      // Drop any queued body re-render (issue #1931 review): with ordering off the section is being
      // removed, so a durable or in-memory refresh must not recreate it after this cleanup.
      await dropOverlapBodyRefresh(data, prKey);
      forgetStaleOverlapBody(prKey);
      bodies.push(prKey);
    };
    for (const repo of repos) {
      if (!repo) continue;
      const pending: typeof live = live.filter((p) => p.repo === repo && !overlapOptOutCleaned.has(p.pr_key));
      const edges = automatic.filter((d) => parsePr(d.pr_key)?.repo === repo);
      // A fully cleaned repo still reads its policy, so an opt-in drops the acknowledgements and a
      // later opt-out re-cleans what the opted-in period recreated (issue #1931 review).
      const acked = tracked.some((p) => p.repo === repo && overlapOptOutCleaned.has(p.pr_key));
      const terminalPending = terminal.some((p) => p.repo === repo && !overlapOptOutCleaned.has(p.pr_key));
      if (pending.length === 0 && edges.length === 0 && !acked && !terminalPending) continue;
      const policy = await withOverlapDeadline(readPolicy(repo), OVERLAP_IO_TIMEOUT_MS, `${repo} overlap policy`).catch(() => null);
      if (!policy) continue;
      if (policy.serialize) {
        forgetOverlapOptOutCleanup(repo);
        continue;
      }
      for (const e of edges) {
        try {
          await retireOverlapPairEdges(data, e.pr_key, e.depends_on_key, []);
          out.retired.push(`${e.pr_key}->${e.depends_on_key}`);
          console.log(`[overlap] ${e.pr_key} released from ${e.depends_on_key}: overlap ordering is off for ${repo}`);
        } catch (err) {
          console.warn(`[overlap] ${e.pr_key} -> ${e.depends_on_key}: automatic edge not retired (${err})`);
        }
      }
      for (const p of pending) await clearOverlapRows(p.pr_key);
      for (const p of terminal) if (p.repo === repo && !overlapOptOutCleaned.has(p.pr_key)) probeCandidates.push(p);
    }
    // Terminal runs whose PR is still OPEN on GitHub, probed under ONE budget shared by every
    // opted-out repo (issue #1936): a per-repo budget let N repos cost N × cap GitHub probes per poll
    // pass. Rotated globally (issue #1931 review): never-failed candidates first, then earlier failures
    // first, and an unknown probe counts as a failure, so a PR that keeps failing (probe or body
    // cleanup), in any repo, cannot starve the ones behind it. A closed PR is acknowledged with
    // nothing to clean.
    const failOrder = (k: string) => overlapOptOutFailed.get(k) ?? -1;
    probeCandidates.sort((a, b) => failOrder(a.pr_key) - failOrder(b.pr_key));
    for (const p of probeCandidates.slice(0, Math.max(0, budget))) {
      const open = await isOpen(p.pr_key).catch(() => null);
      if (open) await clearOverlapRows(p.pr_key);
      else if (open === false) {
        overlapOptOutFailed.delete(p.pr_key);
        overlapOptOutCleaned.add(p.pr_key);
        overlapOptOutAckStatus.set(p.pr_key, optOutAckIdentity(p));
      } else overlapOptOutFailed.set(p.pr_key, ++overlapOptOutSeq);
    }
    // Fair order under the cap: never-failed keys first, then earlier failures first.
    const order = (k: string) => overlapOptOutFailed.get(k) ?? -1;
    bodies.sort((a, b) => order(a) - order(b));
    for (const k of bodies.slice(0, Math.max(0, budget))) {
      if (await (io.stripBody ?? ((key: string) => stripOverlapBody(key, token)))(k)) {
        overlapOptOutFailed.delete(k);
        overlapOptOutCleaned.add(k);
        const row = tracked.find((p) => p.pr_key === k);
        if (row) overlapOptOutAckStatus.set(k, optOutAckIdentity(row));
        out.cleaned.push(k);
      } else {
        overlapOptOutFailed.set(k, ++overlapOptOutSeq);
      }
    }
  } catch (err) {
    console.warn(`[overlap] opt-out sweep: ${err}`);
  }
  return out;
}

/** Test hook: forget which PR bodies the opt-out sweep cleaned. */
export function resetOverlapOptOutSweep(): void {
  overlapOptOutCleaned.clear();
  overlapOptOutFailed.clear();
  overlapOptOutAckStatus.clear();
  overlapOptOutSeq = 0;
}
