// nano-workforce — automatic overlap detection between in-flight PRs (issue #1134).
//
// Seven long-running PRs were wasted on 2026-11-30 because another PR on the same subsystem merged
// first with a different design and the rebase agent could not reconcile them. This module makes
// that collision VISIBLE and — only when a repo opts in (`overlap.serialize`, issue #1496; off by
// default, when every overlap is just `informational`) — SERIALISED:
//
//   • When a PR enrolls (`submitPr`), compare its changed files with every other in-flight tracked
//     PR in the same repo. The file-overlap derivation is the canonical `deriveExclusions`
//     (app/mergeExclusion.ts) — the same one the wave conflict-scan uses — not a second one.
//   • For each overlapping PR, the one CLOSER TO MERGING leads ({@link overlapLeader}); the other
//     gets a `pr_dependencies` edge on it, so the existing merge-stage dependency wait
//     (`waiting_deps` → `deps-cleared`) holds it until the leader lands, exactly as for any
//     declared dependency. (Rebasing/revalidating the follower on the leader's design after it lands
//     is the follow-up https://github.com/nanobpm/nano-workforce/issues/1136.)
//   • The pair is recorded in `pr_overlaps` (both directions) for `/status` (`nwf status`) and
//     written into each PR's body between {@link OVERLAP_BEGIN}/{@link OVERLAP_END} markers.
//   • An overlap edge whose leader is CLOSED without merging is moot ({@link isOverlapEdgeMoot}) —
//     an explicit `Depends-on:` on a closed PR still blocks, but an automatically derived one must
//     never wedge the follower.

import type { DataLayer } from "@nanobpm/urban";
import { TERMINAL_STATUSES } from "./deliveryStatuses.ts";
import { classifyPrLiveness, fetchPrFiles, fetchPrMeta, fetchPrState, updatePrBody } from "./github.ts";
import { derivedTrackingTable } from "./instanceTracking.ts";
import { type IssueComment, listIssueComments } from "./issuePrLink.ts";
import { hasOutstandingQueueEntry } from "./mergeAudit.ts";
import { deriveExclusions } from "./mergeExclusion.ts";
import { withMergePolicyLock } from "./mergePolicyLock.ts";
import { loadMergeProtocolChecked } from "./mergeProtocol.ts";
import { prHeadsMergeCleanly } from "./mergeTreeCheck.ts";
import { mergifyQueueState } from "./mergifyEnqueue.ts";
import { DEFAULT_OVERLAP_IGNORE, DEFAULT_OVERLAP_POLICY, isAreaUnit, matchesAnyGlob, type OverlapPolicy, overlapUnitOf } from "./overlapPolicy.ts";
import { parsePr } from "./prParse.ts";
import { serialSection } from "./serialTx.ts";

/** Paths that every change touches and so say nothing about a shared design (lockfiles, changelogs).
 * Always ignored, whatever the repo's configured globs. */
const IGNORED_BASENAMES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Cargo.lock",
  "go.sum",
  "poetry.lock",
  "CHANGELOG.md",
]);

/** The units that count toward an overlap: everything but the {@link IGNORED_BASENAMES} and the
 * repo's ignored globs (default {@link DEFAULT_OVERLAP_IGNORE}: tests, Markdown, docs — #1279), each
 * mapped to its area (`area:<name>`) and with edit-anywhere files dropped (#1293, {@link overlapUnitOf}).
 * Without areas/editAnywhere the units are the files themselves. */
export function significantFiles(
  files: Iterable<string>,
  ignore: readonly string[] = DEFAULT_OVERLAP_IGNORE,
  units: Pick<OverlapPolicy, "areas" | "editAnywhere"> = {},
): string[] {
  const out = new Set<string>();
  for (const f of files) {
    const p = String(f).trim();
    if (!p) continue;
    const base = p.slice(p.lastIndexOf("/") + 1);
    if (IGNORED_BASENAMES.has(base)) continue;
    if (matchesAnyGlob(p, ignore)) continue;
    const unit = overlapUnitOf(p, units);
    if (unit !== null) out.add(unit);
  }
  return [...out].sort();
}

/** How far a PR status is along the road to merge — higher is closer. */
export const MERGE_PROXIMITY: Record<string, number> = {
  merging: 6,
  queued: 6,
  waiting_lane: 5,
  waiting_merge: 4,
  waiting_deps: 3,
  waiting_review: 2,
  converging: 1,
  escalated: 1,
};

/** The minimal PR shape the overlap planner needs. */
export interface OverlapCandidate {
  prKey: string;
  status: string;
  createdAt: string;
}

/** Of two overlapping PRs, the one that should land first: the one further along toward merge; on a
 * tie, the one enrolled first (it has had longer to establish its design). Deterministic. */
export function overlapLeader(a: OverlapCandidate, b: OverlapCandidate): OverlapCandidate {
  const pa = MERGE_PROXIMITY[a.status] ?? 0;
  const pb = MERGE_PROXIMITY[b.status] ?? 0;
  if (pa !== pb) return pa > pb ? a : b;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? a : b;
  return a.prKey < b.prKey ? a : b;
}

/** Statuses at which a PR is MERGE-READY now (issue #1397): it converged (green, review-gated, not
 * draft) and is in the merge stage — waiting on its dependencies, its lane, the merge, or already in
 * the landing queue. A PR still converging, escalated, or merely `converged` is not ready. */
const MERGE_READY = new Set(["waiting_deps", "waiting_lane", "waiting_merge", "queued", "merging"]);

/** Whether a PR at `status` is ready to land now (issue #1397). The ONE readiness predicate the
 * overlap re-evaluation, the enrollment planner and `/status` share. */
export function isMergeReady(status: string | null | undefined): boolean {
  return MERGE_READY.has(String(status ?? ""));
}

/** Why an overlap edge `follower -> leader` currently holds (or should not), from the two PRs'
 * statuses (issue #1397). Overlap ordering is SOFT: readiness decides it on every poll.
 *  • `leader-ready`        — the leader can land now, so the follower waits behind it;
 *  • `follower-not-ready`  — neither can land yet; the order is moot until the follower is ready;
 *  • `swap`                — the follower is ready and the leader is not: the edge must be reversed
 *                            (the ready PR lands first, the other rebases on it). */
export type OverlapHold = "leader-ready" | "follower-not-ready" | "swap";

/** Statuses whose name alone does NOT establish current-head readiness (PR #1400 review):
 * `waiting_merge` can carry pending/red checks, a conflict, or a human draft hold, and `merging` also
 * covers fix-ci and rebase remediation. For these the live GitHub mergeability verdict decides. */
const LIVE_GATED = new Set(["waiting_merge", "merging"]);

/** Whether `status` needs the live mergeability gate to decide overlap readiness. */
export function needsLiveReadiness(status: string | null | undefined): boolean {
  return LIVE_GATED.has(String(status ?? ""));
}

/** Live landability per side: `true` = GitHub says it can land now, `false` = it cannot (checks
 * pending/red, conflict, draft hold, merge intent withdrawn), `null`/absent = unknown. */
export interface OverlapLiveReadiness {
  follower?: boolean | null;
  leader?: boolean | null;
  /** The leader is PARKED (issue #1416): its status reads merge-ready (`waiting_deps`) but it is itself
   * held on a pending dependency OTHER than this follower, so it cannot land now. A parked leader has
   * no readiness signal of its own; it is treated as not-ready-but-yieldable — a ready follower swaps
   * ahead of it instead of waiting on the leader's unrelated prerequisite. */
  leaderParked?: boolean;
  /** The follower is parked on a pending dependency other than this leader: it cannot land first
   * either, so the edge is never swapped toward it (no ping-pong between two parked PRs). */
  followerParked?: boolean;
}

/** Whether a PR at `status` is PARKED on a dependency (issue #1416): it sits in `waiting_deps` and
 * `hasOtherPendingDependency` — a dependency other than the overlap peer under evaluation is still
 * unmerged. The ONE parked predicate the overlap re-evaluation shares. */
export function isParked(status: string | null | undefined, hasOtherPendingDependency: boolean): boolean {
  return String(status ?? "") === "waiting_deps" && hasOtherPendingDependency;
}

export function overlapHold(
  followerStatus: string | null | undefined,
  leaderStatus: string | null | undefined,
  live: OverlapLiveReadiness = {},
): OverlapHold {
  // Asymmetric on unknown, so the edge never flips on a guess: an unknown live verdict keeps the
  // LEADER ready (no swap) and keeps the FOLLOWER not-ready (no swap).
  const leaderReady =
    isMergeReady(leaderStatus) && !live.leaderParked && (!needsLiveReadiness(leaderStatus) || live.leader !== false);
  if (leaderReady) return "leader-ready";
  const followerReady =
    isMergeReady(followerStatus) && !live.followerParked && (!needsLiveReadiness(followerStatus) || live.follower === true);
  if (!followerReady) return "follower-not-ready";
  return "swap";
}

/** Human-readable reason for an overlap edge's current hold, for `/status` (`nwf status`). */
export function overlapHoldReason(hold: OverlapHold): string {
  switch (hold) {
    case "leader-ready":
      return "leader ready";
    case "follower-not-ready":
      return "follower not ready";
    default:
      return "leader not ready (follower ready: order swaps on the next poll)";
  }
}

/** The `/status` reason for an overlap edge from STATUSES ONLY (PR #1400 review). It never presents
 * a conservative guess as confirmed: a leader whose status needs the live mergeability gate reads as
 * "readiness unknown", and an edge that is a HARD dependency (an explicit/agent-discovered edge over
 * the same pair, which the re-evaluator never reverses) never promises a swap. */
export function overlapStatusReason(
  followerStatus: string | null | undefined,
  leaderStatus: string | null | undefined,
  hard = false,
): string {
  if (hard) return "hard dependency (declared; never swapped)";
  const hold = overlapHold(followerStatus, leaderStatus);
  if (hold === "leader-ready" && needsLiveReadiness(leaderStatus)) return "leader readiness unknown (decided live by the poller)";
  return overlapHoldReason(hold);
}

/** One overlap seen from a PR. `waits-on`: this PR is serialised behind `other`; `leads`: `other`
 * waits on this PR; `informational`: the two share files but no merge order is enforced (they merge cleanly, or ordering is off or below the threshold), so neither
 * waits (#1279); `released`: an edge dropped by the head-of-line cap (#1279). */
export type OverlapRelation = "waits-on" | "leads" | "informational" | "released";

/** The other PR's live state, for "why does this PR wait" (#1279). */
export interface OverlapPeerState {
  status: string;
  round: number;
}

export interface PrOverlap {
  prKey: string;
  other: string;
  relation: OverlapRelation;
  files: string[];
  /** The other PR's status and round, when tracked (filled by {@link readOverlapsByPr}). */
  otherState?: OverlapPeerState | null;
  /** `waits-on` only: when this PR began waiting in `waiting_deps`, else null. */
  waitingSince?: string | null;
  /** True when the ordering edge is a HARD dependency (`source` is not `overlap`): never swapped. */
  hard?: boolean;
}

const ORDERING: ReadonlySet<string> = new Set(["waits-on", "leads"]);
const isOverlapRelation = (v: string): v is OverlapRelation =>
  v === "waits-on" || v === "leads" || v === "informational" || v === "released";

/** The merge stage starts at `waiting_deps`: a PR there is converged and only waits on prerequisites. */
const MERGE_STAGE = MERGE_PROXIMITY.waiting_deps;

/** The head-of-line cap on an automatic overlap edge `follower -> leader` while the follower waits in
 * the merge stage (#1279), pure. Readiness ORDERING is not decided here — `reevaluateOverlapOrdering`
 * (#1397) owns it; this only bounds how long a ready follower waits on a slow leader:
 *   • `release` — the leader has had more than `maxLeaderRounds` convergence rounds (unless it is
 *     already landing: `queued`/`merging`), or has been `escalated` for more than
 *     `maxLeaderEscalatedMinutes`;
 *   • `keep` — wait. */
export function overlapEdgeAction(
  follower: { status: string },
  leader: { status: string; round: number; escalatedSince?: string | null } | null,
  policy: Pick<OverlapPolicy, "maxLeaderRounds" | "maxLeaderEscalatedMinutes">,
  nowMs: number,
): "release" | "keep" {
  if (!leader) return "keep"; // an untracked leader is handled by the moot-edge rule
  if ((MERGE_PROXIMITY[follower.status] ?? 0) < MERGE_STAGE) return "keep";
  const landing = leader.status === "queued" || leader.status === "merging";
  if (!landing && leader.round > policy.maxLeaderRounds) return "release";
  if (leader.status === "escalated" && leader.escalatedSince) {
    const since = Date.parse(leader.escalatedSince);
    if (Number.isFinite(since) && nowMs - since > policy.maxLeaderEscalatedMinutes * 60_000) return "release";
  }
  return "keep";
}

/** Pure planner: the overlaps between `self` and `others` given each PR's changed files. Each
 * overlapping pair yields BOTH directions. A pair where the would-be follower is already a declared
 * prerequisite of the would-be leader — directly or transitively, over `existingDeps` (`"<pr>-><dep>"`)
 * plus the edges this pass adds — flips the order rather than create a cycle; if both orders would
 * cycle, no edge is added. A pair `laneSerialised` already orders (same merge-exclusion lane) gets no
 * edge: the lane order is canonical. */
export function planOverlaps(
  self: OverlapCandidate,
  others: readonly OverlapCandidate[],
  filesByPr: ReadonlyMap<string, Iterable<string>>,
  existingDeps: ReadonlySet<string> = new Set(),
  laneSerialised: (a: string, b: string) => boolean = () => false,
  opts: {
    ignore?: readonly string[];
    cleanPairs?: ReadonlySet<string>;
    units?: Pick<OverlapPolicy, "areas" | "editAnywhere">;
    serialize?: boolean;
    minSharedFiles?: number;
  } = {},
): PrOverlap[] {
  const selfFiles = filesByPr.get(self.prKey);
  if (!selfFiles) return [];
  const ignore = opts.ignore ?? DEFAULT_OVERLAP_IGNORE;
  const units = opts.units ?? {};
  const mine = significantFiles(selfFiles, ignore, units);
  const out: PrOverlap[] = [];
  // Dependency graph (`pr -> deps`) over the existing edges PLUS the ones this pass adds, so a
  // transitive chain (not just the direct reverse edge) can never close into a deadlock.
  const graph = new Map<string, Set<string>>();
  const addEdge = (from: string, to: string) => {
    const s = graph.get(from) ?? new Set<string>();
    s.add(to);
    graph.set(from, s);
  };
  for (const e of existingDeps) {
    const i = e.indexOf("->");
    if (i > 0) addEdge(e.slice(0, i), e.slice(i + 2));
  }
  const reaches = (from: string, to: string): boolean => {
    const seen = new Set<string>();
    const stack = [from];
    for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
      if (n === to) return true;
      if (seen.has(n)) continue;
      seen.add(n);
      for (const m of graph.get(n) ?? []) stack.push(m);
    }
    return false;
  };
  for (const o of others) {
    if (o.prKey === self.prKey) continue;
    // Already ordered by a merge-exclusion lane (app/mergeTrain.ts): the lane is the ONE canonical
    // landing order for that pair. A second, independently derived overlap edge could point the other
    // way and deadlock `waiting_deps` against `waiting_lane` — so the lane wins and no edge is added.
    if (laneSerialised(self.prKey, o.prKey)) continue;
    const theirs = filesByPr.get(o.prKey);
    if (!theirs) continue;
    const edges = deriveExclusions(new Map([[self.prKey, mine], [o.prKey, significantFiles(theirs, ignore, units)]]));
    if (edges.length === 0) continue;
    const files = edges[0].files;
    // The heads merge cleanly together (#1279): no design collision git can see — record the overlap
    // as informational, add no edge. Only for FILE-level overlaps: a shared area stays serialised even
    // when its different files merge cleanly (#1293 review) — that is what the area is declared for.
    // Automatic ordering is opt-in per repo (issue #1496): when off, or when the pair shares fewer
    // files than the repo's threshold, the overlap is shown but adds no edge.
    // A declared area (#1293) orders regardless of the shared-file threshold, but still only when the
    // repo opts in: with `serialize` off no overlap adds an edge (issue #1496).
    const ordered = opts.serialize === true && (files.some(isAreaUnit) || files.length >= (opts.minSharedFiles ?? 1));
    if (!ordered || (!files.some(isAreaUnit) && opts.cleanPairs?.has(overlapPairKey(self.prKey, o.prKey)))) {
      out.push({ prKey: self.prKey, other: o.prKey, relation: "informational", files });
      out.push({ prKey: o.prKey, other: self.prKey, relation: "informational", files });
      continue;
    }
    let leader = overlapLeader(self, o);
    let follower = leader === self ? o : self;
    // follower -> leader would close a cycle if the leader already (transitively) waits on the follower.
    if (reaches(leader.prKey, follower.prKey)) [leader, follower] = [follower, leader];
    // Both orders would cycle: the pair is already serialised by the existing graph — add no edge.
    if (reaches(leader.prKey, follower.prKey)) continue;
    addEdge(follower.prKey, leader.prKey);
    out.push({ prKey: follower.prKey, other: leader.prKey, relation: "waits-on", files });
    out.push({ prKey: leader.prKey, other: follower.prKey, relation: "leads", files });
  }
  return out;
}

/** Pure (issue #1139): the edges to DROP so that no PR pair waits on each other in both directions
 * (A waits on B AND B waits on A — a dependency reversal that raced another writer). Deterministic
 * whatever order the edges are read in:
 *   • a HARD edge (declared; `source` is not `overlap`) always outranks an automatic one, so a mixed
 *     pair drops the automatic edge;
 *   • two automatic edges keep `follower -> leader` per {@link overlapLeader} (further along toward
 *     merge, then enrolled first, then key order) and drop the other;
 *   • two hard edges are the declarer's cycle — never touched here.
 * `candidate(k)` supplies the PR's status/enrollment time; an untracked PR ranks last. */
export function resolveReversedOverlapEdges(
  edges: readonly { pr_key: string; depends_on_key: string; source?: string | null }[],
  candidate: (prKey: string) => OverlapCandidate | null,
): { pr_key: string; depends_on_key: string }[] {
  const byPair = new Map<string, { pr_key: string; depends_on_key: string; source?: string | null }[]>();
  for (const e of edges) {
    if (e.pr_key === e.depends_on_key) continue;
    const k = overlapPairKey(e.pr_key, e.depends_on_key);
    byPair.set(k, [...(byPair.get(k) ?? []), e]);
  }
  const drop: { pr_key: string; depends_on_key: string }[] = [];
  for (const k of [...byPair.keys()].sort()) {
    const pair = byPair.get(k) ?? [];
    const [a, b] = k.split("|");
    const ab = pair.find((e) => e.pr_key === a && e.depends_on_key === b);
    const ba = pair.find((e) => e.pr_key === b && e.depends_on_key === a);
    if (!ab || !ba) continue;
    const auto = (e: { source?: string | null }) => e.source === "overlap";
    if (!auto(ab) && !auto(ba)) continue;
    if (auto(ab) !== auto(ba)) {
      const loser = auto(ab) ? ab : ba;
      drop.push({ pr_key: loser.pr_key, depends_on_key: loser.depends_on_key });
      continue;
    }
    const ca = candidate(a) ?? { prKey: a, status: "", createdAt: "\uffff" };
    const cb = candidate(b) ?? { prKey: b, status: "", createdAt: "\uffff" };
    const leader = overlapLeader(ca, cb).prKey;
    // Keep follower -> leader; drop leader -> follower.
    drop.push({ pr_key: leader, depends_on_key: leader === a ? b : a });
  }
  return drop;
}

/** Order-independent key of a PR pair. */
export function overlapPairKey(a: string, b: string): string {
  return [a, b].sort().join("|");
}

export const OVERLAP_BEGIN = "<!-- nwf-overlap:begin -->";
export const OVERLAP_END = "<!-- nwf-overlap:end -->";

/** The hidden revision marker of an overlap section (issue #1139): a monotonic stamp taken AFTER the
 * writer read the committed projection, so a body rendered from an older projection is recognisable. */
export function overlapRevMarker(rev: number): string {
  return `<!-- nwf-overlap:rev ${rev} -->`;
}
const OVERLAP_REV_RE = /<!-- nwf-overlap:rev (\d+) -->/;
const OVERLAP_REV_RE_GLOBAL = /\n*<!-- nwf-overlap:rev \d+ -->/g;

/** The revision stamped in `body`'s overlap section, or null when it carries none. */
export function overlapBodyRev(body: string): number | null {
  const m = OVERLAP_REV_RE.exec(body);
  return m ? Number(m[1]) : null;
}

/** The durable overlap-projection revision (migration 208's `overlap_projection_rev`, bumped in the
 * same transaction as every projection mutation). Throws when unreadable: a writer then skips the
 * refresh (marked stale, retried next pass) rather than stamp an unordered revision. */
export async function readOverlapProjectionRev(data: DataLayer): Promise<number> {
  const row = (await data.open().query<{ rev: unknown }>("SELECT rev FROM overlap_projection_rev WHERE id = 1", []))[0];
  const rev = Number(row?.rev);
  if (!Number.isSafeInteger(rev)) throw new Error("overlap projection revision unreadable");
  return rev;
}

/** A stable fingerprint of the WHOLE rendered overlap projection (every PR's section inputs: edges,
 * relations, files, and each peer's derived status / round / waiting-since). */
export function overlapProjectionFingerprint(all: ReadonlyMap<string, readonly PrOverlap[]>): string {
  const keys = [...all.keys()].sort();
  return JSON.stringify(keys.map((k) => [k, all.get(k)]));
}

/** Stamp a projection snapshot with the durable revision it was rendered from (PR #1457 review).
 *
 * The revision is keyed on the rendered CONTENT, not only on trigger-covered mutations, so every
 * rendered input — including ones no trigger can see (the derived lifecycle status, `current_round`,
 * `waiting_deps_since`) — orders writers: when the fingerprint differs from the one last stamped, the
 * revision is advanced by compare-and-set, so two different snapshots can never share a revision.
 * `reread` re-loads the projection AFTER stamping; the stamp is returned only when that re-read still
 * renders the same fingerprint and the revision row still holds (rev, fingerprint) — otherwise the
 * snapshot straddled a mutation and the caller must defer (null). */
export async function stampOverlapProjection(
  data: DataLayer,
  all: ReadonlyMap<string, readonly PrOverlap[]>,
  reread: () => Promise<ReadonlyMap<string, readonly PrOverlap[]>>,
): Promise<number | null> {
  const fp = overlapProjectionFingerprint(all);
  const db = data.open();
  const readRow = async () => {
    const row = (await db.query<{ rev: unknown; fp: unknown }>("SELECT rev, fp FROM overlap_projection_rev WHERE id = 1", []))[0];
    const rev = Number(row?.rev);
    if (!Number.isSafeInteger(rev)) throw new Error("overlap projection revision unreadable");
    return { rev, fp: typeof row?.fp === "string" ? row.fp : null };
  };
  let stamped: number | null = null;
  for (let i = 0; i < 3 && stamped === null; i++) {
    const cur = await readRow();
    if (cur.fp === fp) {
      stamped = cur.rev;
      break;
    }
    const res = await db.exec(
      "UPDATE overlap_projection_rev SET rev = rev + 1, fp = ? WHERE id = 1 AND rev = ? AND fp IS ?",
      [fp, cur.rev, cur.fp],
    );
    if (res.changed === 1) stamped = cur.rev + 1;
  }
  if (stamped === null) return null;
  if (overlapProjectionFingerprint(await reread()) !== fp) return null;
  const after = await readRow();
  return after.rev === stamped && after.fp === fp ? stamped : null;
}

let lastOverlapRev = 0;
/** A strictly increasing revision stamp (wall-clock ms, bumped past the last one issued here). */
export function nextOverlapRev(nowMs: number = Date.now()): number {
  lastOverlapRev = Math.max(nowMs, lastOverlapRev + 1);
  return lastOverlapRev;
}

/** Replace (or append) the overlap section of a PR body. An empty `overlaps` removes the section.
 * Idempotent: rendering the same overlaps twice yields the same body. */
export function renderOverlapSection(body: string, overlaps: readonly PrOverlap[], rev?: number): string {
  const start = body.indexOf(OVERLAP_BEGIN);
  const end = body.indexOf(OVERLAP_END);
  const stripped =
    start >= 0 && end > start ? (body.slice(0, start) + body.slice(end + OVERLAP_END.length)).trimEnd() : body.trimEnd();
  // The revision marker (issue #1139) survives an emptied section, so a stale writer can't re-add one.
  const base = stripped.replace(OVERLAP_REV_RE_GLOBAL, "").trimEnd();
  const revLine = rev === undefined ? null : overlapRevMarker(rev);
  if (overlaps.length === 0) return revLine === null ? base : `${base}${base ? "\n\n" : ""}${revLine}`;
  const lines = [OVERLAP_BEGIN, ...(revLine === null ? [] : [revLine]), "## Overlapping PRs (nwf)", ""];
  for (const o of [...overlaps].sort((a, b) => (a.other < b.other ? -1 : a.other > b.other ? 1 : 0))) {
    const shown = o.files.slice(0, 10).map((f) => `\`${f}\``).join(", ");
    const more = o.files.length > 10 ? ` (+${o.files.length - 10} more)` : "";
    const url = parsePr(o.other)?.url ?? o.other;
    const state = o.otherState ? ` (${o.otherState.status}, round ${o.otherState.round})` : "";
    const since = o.waitingSince ? ` Waiting since ${o.waitingSince}.` : "";
    const text: Record<OverlapRelation, string> = {
      "waits-on": `- Waits on ${url}${state}: it is closer to merging (re-evaluated by readiness on every poll). This PR merges after it.${since} Shared files: ${shown}${more}`,
      leads: `- Leads ${url}${state}: that PR waits for this one to merge. Shared files: ${shown}${more}`,
      informational: `- Overlaps ${url}${state}: no merge order is enforced between the two, so neither waits. Shared files: ${shown}${more}`,
      released: `- Released from ${url}${state}: the head-of-line cap dropped the merge order between the two PRs, so neither waits for the other. Shared files: ${shown}${more}`,
    };
    lines.push(text[o.relation]);
  }
  lines.push(OVERLAP_END);
  return `${base}${base ? "\n\n" : ""}${lines.join("\n")}`;
}

interface OverlapRow {
  pr_key: string;
  other_key: string;
  relation: string;
  files: string;
  created_at: string;
}

const overlapTable = (data: DataLayer) => data.table<OverlapRow>("pr_overlaps", "pr_key");

function decodeFiles(raw: string): string[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

/** Every recorded overlap that still ORDERS its pair, grouped by PR — the ONE projection `/status`
 * (`nwf status`) and every PR-body refresh read. A failed read of `pr_overlaps`/`pr_dependencies`
 * THROWS (#1496 review): an unreadable projection must never be mistaken for an empty one, or a body
 * refresh would strip the overlap section and drop its durable queue row. Callers that want a
 * best-effort view catch explicitly. A row is live only while the dependency edge it describes exists (`waits-on`:
 * `pr_key -> other`; `leads`: `other -> pr_key`) — derived from `pr_dependencies`, so a waived,
 * retired or reversed edge can never keep advertising an obsolete order (#1134 review). */
export async function readOverlapsByPr(data: DataLayer): Promise<Map<string, PrOverlap[]>> {
  const out = new Map<string, PrOverlap[]>();
  const rows: OverlapRow[] = await overlapTable(data).all();
  const depRows = await data
    .table<{ pr_key: string; depends_on_key: string; source?: string | null }>("pr_dependencies", "pr_key")
    .all();
  const edges = new Map(depRows.map((d) => [`${d.pr_key}->${d.depends_on_key}`, d.source !== "overlap"]));
  // The peers' live state (#1279: "why does this PR wait"). Best-effort: unreadable → no state.
  const prState = new Map<string, { status: string; current_round: number; waiting_deps_since?: string }>();
  try {
    // The DERIVED tracking view (ADR 0065): an out-of-band cancellation folds into `derived_status`,
    // so a cancelled peer never reads as active nor a cancelled follower as still waiting (#1279 review).
    for (const p of await derivedTrackingTable<{
      pr_key: string;
      status?: unknown;
      derived_status?: unknown;
      current_round?: unknown;
      waiting_deps_since?: unknown;
    }>(data, "pull_requests", "pr_key").all()) {
      const status = typeof p.derived_status === "string" ? p.derived_status : p.status;
      if (typeof status !== "string") continue;
      prState.set(p.pr_key, {
        status,
        current_round: typeof p.current_round === "number" ? p.current_round : Number(p.current_round ?? 0),
        // Set by migration 182's trigger when the PR ENTERS `waiting_deps` — not `updated_at`, which
        // unrelated writers (incident mirror, lease cleanup) bump without a status change.
        waiting_deps_since: typeof p.waiting_deps_since === "string" ? p.waiting_deps_since : undefined,
      });
    }
  } catch {
    // no state
  }
  for (const r of rows) {
    if (!isOverlapRelation(r.relation)) continue;
    let relation: OverlapRelation = r.relation;
    // A CURRENT dependency edge outranks a historical non-ordering record (#1279 review): an explicit
    // edge added after a cap release / while a merge-tree check was pending still orders the pair.
    if (!ORDERING.has(relation)) {
      if (edges.has(`${r.pr_key}->${r.other_key}`)) relation = "waits-on";
      else if (edges.has(`${r.other_key}->${r.pr_key}`)) relation = "leads";
    }
    // An ordering row is live only while its edge exists; an informational/released row is a record.
    const edge = relation === "leads" ? `${r.other_key}->${r.pr_key}` : `${r.pr_key}->${r.other_key}`;
    if (ORDERING.has(relation) && !edges.has(edge)) continue;
    const hard = ORDERING.has(relation) && edges.get(edge) === true;
    const other = prState.get(r.other_key);
    const self = prState.get(r.pr_key);
    const list = out.get(r.pr_key) ?? [];
    list.push({
      prKey: r.pr_key,
      other: r.other_key,
      relation,
      files: decodeFiles(r.files),
      otherState: other ? { status: other.status, round: other.current_round } : null,
      waitingSince: relation === "waits-on" && self?.status === "waiting_deps" ? (self.waiting_deps_since ?? null) : null,
      ...(hard ? { hard: true } : {}),
    });
    out.set(r.pr_key, list);
  }
  return out;
}

/** Persist overlaps (upsert per `(pr_key, other_key)` direction) through `db` — pass a transaction
 * handle to commit them atomically with the dependency edge they describe (#1134 review). */
export async function recordOverlaps(
  db: { exec: (sql: string, params?: unknown[]) => Promise<unknown> },
  overlaps: readonly PrOverlap[],
): Promise<void> {
  const ts = new Date().toISOString();
  for (const o of overlaps) {
    await db.exec(
      `INSERT INTO "pr_overlaps" ("pr_key", "other_key", "relation", "files", "created_at") VALUES (?, ?, ?, ?, ?)
       ON CONFLICT ("pr_key", "other_key") DO UPDATE SET "relation" = excluded."relation", "files" = excluded."files"`,
      [o.prKey, o.other, o.relation, JSON.stringify(o.files), ts],
    );
  }
}

/** The leader's tracked row, as far as {@link isOverlapEdgeMoot} needs it. */
export interface OverlapLeaderRow {
  status: string;
  /** The derived (ADR-0065) status — a cancelled run is `abandoned` here while `status` is frozen. */
  derived_status?: string | null;
  merge_requested?: number | null;
}

/** Whether `depKey` is an automatically derived overlap leader of `prKey` that will never land, so
 * the follower must not keep waiting on it: CLOSED on GitHub without merging, no longer tracked by
 * nwf, abandoned (`nwf cancel` leaves the PR open), or converged without merge intent (a
 * converge-only / autoMerge=false run stops there). Explicit dependencies are unaffected: this
 * returns false unless the `pr_dependencies` edge's provenance is `overlap` (an explicit
 * declaration clears it) AND a `waits-on` overlap row exists. */
export async function isOverlapEdgeMoot(
  data: DataLayer,
  dep: { pr_key: string; depends_on_key: string; source?: string | null },
  token: string,
  io: {
    fetchState?: typeof fetchPrState;
    fetchLeader?: (prKey: string) => Promise<OverlapLeaderRow | null>;
    readComments?: (repo: string, number: number, token: string) => Promise<IssueComment[] | null>;
    /** Whether the leader may still sit in its external landing queue (default: the `merges` ledger). */
    queueOutstanding?: (prKey: string) => Promise<{ since?: string } | boolean | null>;
    /** The caller's deadline (issue #1246 review): once aborted no further probe starts and the
     * edge is kept (fail closed — never waived on a cancelled read). */
    signal?: AbortSignal;
  } = {},
): Promise<boolean> {
  // Provenance, fail closed: only an edge that is EXCLUSIVELY automatic may be waived. An explicit
  // dependency (NULL source) — even one that also overlaps — always blocks until it merges.
  if (dep.source !== "overlap") return false;
  const prKey = dep.pr_key;
  const depKey = dep.depends_on_key;
  let rows: OverlapRow[] = [];
  try {
    rows = await overlapTable(data).find({ pr_key: prKey, other_key: depKey });
  } catch {
    return false;
  }
  if (!rows.some((r) => r.relation === "waits-on")) return false;
  const parsed = parsePr(depKey);
  if (!parsed) return true;
  // A leader that may still be in its external landing queue can still LAND (PR #1137 review): a
  // cancel / escalation changes its row without withdrawing the queue entry. Keep the edge blocking
  // until GitHub reports it terminal (closed here; merged is handled by the caller's merged check)
  // or the withdrawal is confirmed (which clears the ledger entry).
  if (io.signal?.aborted) return false;
  const leader = await (io.fetchLeader ?? defaultFetchLeader(data))(depKey);
  // A STOPPED leader (untracked, cancelled, or converged without merge intent) is never re-armed, so
  // once its queue entry is gone it can never land. An ACTIVELY managed leader evicted from its queue
  // is re-armed by the queued poller and re-enqueued (PR #1137 review): queue absence must not waive
  // its follower's edge — only a CLOSED-unmerged leader does.
  const stopped =
    !leader ||
    leader.status === "abandoned" ||
    leader.derived_status === "abandoned" ||
    (leader.status === "converged" && !leader.merge_requested);
  if (io.signal?.aborted) return false;
  const outstanding = await (io.queueOutstanding ?? ((k) => hasOutstandingQueueEntry(data, k)))(depKey);
  if (io.signal?.aborted) return false;
  if (stopped && (leader?.status === "queued" || outstanding)) {
    const since = typeof outstanding === "object" && outstanding !== null ? outstanding.since : undefined;
    return (await queueEntryLiveness(parsed.repo, parsed.number, token, { ...io, since })) === "gone";
  }
  if (stopped) return true;
  if (io.signal?.aborted) return false;
  const st = await (io.fetchState ?? fetchPrState)(parsed.repo, parsed.number, token);
  return classifyPrLiveness(st) === "closed";
}

/** Whether a PR that may still sit in its external landing queue can still land — the ONE release
 * rule shared by the overlap-edge waiver ({@link isOverlapEdgeMoot}) and the service's queued-follower
 * barrier (PR #1137 review). `gone`: GitHub reports it closed, it is authoritatively absent from a
 * native merge queue (`mergeQueueEntry === false`), or Mergify's own newest queue status says it
 * `left` (a Mergify repo has no native queue, so `mergeQueueEntry` is never `false` there).
 * `merged`: it landed. `live`: anything else — including unknown/unreadable state (fail closed). */
export async function queueEntryLiveness(
  repo: string,
  number: number,
  token: string,
  io: {
    fetchState?: typeof fetchPrState;
    readComments?: (repo: string, number: number, token: string) => Promise<IssueComment[] | null>;
    /** When the outstanding enqueue attempt was made: an older Mergify departure cannot clear it. */
    since?: string;
  } = {},
): Promise<"gone" | "merged" | "live"> {
  const st = await (io.fetchState ?? fetchPrState)(repo, number, token, { withMergeQueue: true });
  const live = classifyPrLiveness(st);
  if (live === "merged") return "merged";
  if (live === "closed" || st?.mergeQueueEntry === false) return "gone";
  const comments = await (io.readComments ?? listIssueComments)(repo, number, token).catch(() => null);
  if (comments && mergifyQueueState(comments, io.since).kind === "left") return "gone";
  return "live";
}

const defaultFetchLeader =
  (data: DataLayer) =>
  async (prKey: string): Promise<OverlapLeaderRow | null> => {
    const rows = await data.table<OverlapLeaderRow & { pr_key: string }>("pull_requests", "pr_key").find({ pr_key: prKey });
    return rows[0] ?? null;
  };

/** The AUTOMATIC (`overlap`-sourced) edges to retire so that adding the explicit edge `from -> to`
 * cannot close a cycle: every overlap edge `u -> v` lying on some path `to ⇝ from` (i.e. `to` reaches
 * `u` and `v` reaches `from`). An explicit declaration always outranks a derived ordering. Explicit
 * edges are never returned — a cycle made only of explicit edges is the declarer's problem. */
export function overlapEdgesClosingCycle(
  edges: readonly { pr_key: string; depends_on_key: string; source?: string | null }[],
  from: string,
  to: string,
): { pr_key: string; depends_on_key: string }[] {
  const fwd = new Map<string, string[]>();
  const rev = new Map<string, string[]>();
  for (const e of edges) {
    fwd.set(e.pr_key, [...(fwd.get(e.pr_key) ?? []), e.depends_on_key]);
    rev.set(e.depends_on_key, [...(rev.get(e.depends_on_key) ?? []), e.pr_key]);
  }
  const closure = (start: string, adj: Map<string, string[]>) => {
    const seen = new Set<string>();
    const stack = [start];
    for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
      if (seen.has(n)) continue;
      seen.add(n);
      for (const m of adj.get(n) ?? []) stack.push(m);
    }
    return seen;
  };
  const fromTo = closure(to, fwd);
  const toFrom = closure(from, rev);
  return edges
    .filter((e) => e.source === "overlap" && fromTo.has(e.pr_key) && toFrom.has(e.depends_on_key))
    .map((e) => ({ pr_key: e.pr_key, depends_on_key: e.depends_on_key }));
}

/** Whether adding `from -> to` to `edges` closes a cycle (i.e. `to` already reaches `from`). */
export function wouldCloseCycle(edges: readonly { pr_key: string; depends_on_key: string }[], from: string, to: string): boolean {
  if (from === to) return true;
  const fwd = new Map<string, string[]>();
  for (const e of edges) fwd.set(e.pr_key, [...(fwd.get(e.pr_key) ?? []), e.depends_on_key]);
  const seen = new Set<string>();
  const stack = [to];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    if (n === from) return true;
    if (seen.has(n)) continue;
    seen.add(n);
    for (const m of fwd.get(n) ?? []) stack.push(m);
  }
  return false;
}

/** Re-plan retired automatic edges (#1134 review): for each retired `u -> v`, the reversed edge
 * `v -> u`, added in order whenever it keeps `kept` (plus the reversals already accepted) acyclic.
 * A pair whose reversal would also cycle is already ordered transitively by the remaining graph. */
export function reverseRetiredOverlapEdges(
  kept: readonly { pr_key: string; depends_on_key: string }[],
  retired: readonly { pr_key: string; depends_on_key: string }[],
): { pr_key: string; depends_on_key: string }[] {
  const graph = [...kept];
  const out: { pr_key: string; depends_on_key: string }[] = [];
  for (const e of retired) {
    const rev = { pr_key: e.depends_on_key, depends_on_key: e.pr_key };
    if (wouldCloseCycle(graph, rev.pr_key, rev.depends_on_key)) continue;
    graph.push(rev);
    out.push(rev);
  }
  return out;
}

/** The I/O seams {@link detectPrOverlaps} uses (overridable in tests). */
export interface OverlapIo {
  fetchFiles: (repo: string, number: number | string, token: string) => Promise<string[] | null>;
  fetchBody: (repo: string, number: number | string, token: string) => Promise<string | null>;
  updateBody: (repo: string, number: number | string, body: string, token: string) => Promise<unknown>;
  /** Commit a follower -> leader edge AND its overlap rows (both directions) in ONE transaction under
   * the graph lock; resolves false — writing nothing — when refused (it would now close a cycle). */
  addDependency: (prKey: string, depKey: string, rows: readonly PrOverlap[]) => Promise<boolean>;
  /** Whether two PR heads merge cleanly together (#1279): true clean, false conflict, null unknown
   * (fall back to the file rule). Absent → the file rule only. */
  mergesCleanly?: (repo: string, a: number, b: number, token: string, budgetMs?: number, signal?: AbortSignal) => Promise<boolean | null>;
  /** Total wall-clock budget for ALL merge-tree checks of one detection. Default
   * max(deadlineMs, {@link MERGE_TREE_TIMEOUT_MS}). */
  mergeTreeBudgetMs?: number;
  /** Clock for the shared merge-tree budget (#1599). Default `Date.now`; tests inject a fake clock so
   * budget accounting is deterministic under load. */
  now?: () => number;
  /** Deadline race for one merge-tree check (#1599). Default {@link withOverlapDeadline}. */
  raceDeadline?: <T>(p: Promise<T>, ms: number, label: string, onExpire?: () => void) => Promise<T>;
  /** Persist informational (clean-merge) overlap rows. Default: {@link recordOverlaps} on `data`. */
  recordInformational?: (rows: readonly PrOverlap[]) => Promise<void>;
  /** Retire every AUTOMATIC (`source='overlap'`) edge between a clean pair and record its
   * informational rows in ONE transaction under the dependency/graph locks (#1279 review): a former
   * leader's incoming automatic edge must not keep peers waiting after a clean merge-tree result.
   * Explicit edges are preserved. Absent → {@link OverlapIo.recordInformational} only. */
  retirePairEdges?: (a: string, b: string, rows: readonly PrOverlap[]) => Promise<void>;
  /** Every STORED automatic overlap edge (`a->b`), unfiltered — the retirement-eligibility set. The
   * caller may drop self's own automatic edges from `existingDeps` for the cycle check (they are
   * re-derived), but those are exactly the edges a now-disjoint pair must retire (#1279 review).
   * Absent → `existingDeps`. */
  storedAutomaticEdges?: ReadonlySet<string>;
  /** The repo's overlap policy (ignored globs). Absent → the defaults. Resolves `null` when the
   * policy is UNKNOWN (descriptor unreadable, nothing cached): detection then makes no overlap
   * mutation at all, so an opted-in repo's edges survive a failed read (#1496 review). */
  policy?: (repo: string, token: string) => Promise<OverlapPolicy | null>;
}

/** Deadline for one `git merge-tree` real-collision check (fetch + merge) (#1279). */
export const MERGE_TREE_TIMEOUT_MS = 60_000;

/** Deadline for each GitHub call of the overlap pass (#1137 review). The pass runs before
 * `createInstance` while holding the repo-wide overlap lock, so an unbounded request that never settles
 * would block this enrollment AND every later one in the repo. Each default transport call is cancelled
 * on expiry (gh child killed / fetch aborted); {@link withOverlapDeadline} additionally races every
 * injected seam so even a non-cancellable one can't hold the lock. */
export const OVERLAP_IO_TIMEOUT_MS = 15_000;

/** Race `p` against a deadline: rejects after `ms` so the caller logs-and-skips instead of hanging. */
export function withOverlapDeadline<T>(p: Promise<T>, ms: number, label: string, onExpire?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onExpire?.();
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
  });
  return Promise.race([p, expiry]).finally(() => clearTimeout(timer));
}

/** The overlap policy of a loaded protocol: `null` ONLY when the protocol is unreadable (`null`); a
 * read protocol without an `overlap` block (absent descriptor / no overlap keys) is the default. */
export function overlapPolicyOf(protocol: { overlap?: OverlapPolicy } | null): OverlapPolicy | null {
  if (protocol === null) return null;
  return protocol.overlap ?? DEFAULT_OVERLAP_POLICY;
}

export const defaultOverlapIo = (addDependency: OverlapIo["addDependency"]): OverlapIo => ({
  mergesCleanly: (repo, a, b, token, budgetMs, signal) =>
    prHeadsMergeCleanly(repo, a, b, token, Math.min(budgetMs ?? MERGE_TREE_TIMEOUT_MS, MERGE_TREE_TIMEOUT_MS), signal),
  // Unknown ≠ opted out (#1496 review): a read failure with no cached policy yields null, never the
  // `serialize: false` default, so detection can't retire an opted-in repo's automatic edges.
  policy: async (repo, token) => overlapPolicyOf(await loadMergeProtocolChecked(repo, token)),
  fetchFiles: (repo, number, token) => fetchPrFiles(repo, number, token, OVERLAP_IO_TIMEOUT_MS),
  fetchBody: async (repo, number, token) => (await fetchPrMeta(repo, number, token, OVERLAP_IO_TIMEOUT_MS))?.body ?? null,
  updateBody: (repo, number, body, token) => updatePrBody(repo, number, body, token, OVERLAP_IO_TIMEOUT_MS),
  addDependency,
});

/** Max peer file-list reads in flight during one detection (issue #1931). */
export const OVERLAP_FILES_CONCURRENCY = 6;

/** Map `items` through `fn` with at most `limit` calls in flight; results keep input order. */
export async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
  return out;
}

/** Retire every stored AUTOMATIC edge touching `prKey` (issue #1931: ordering switched off). Explicit
 * edges are never in `stored`. Best-effort per pair (logged). */
async function retireOwnAutomaticEdges(
  prKey: string,
  stored: ReadonlySet<string>,
  retire: OverlapIo["retirePairEdges"],
): Promise<void> {
  if (!retire) return;
  const others = new Set<string>();
  for (const e of stored) {
    const [a, b] = e.split("->");
    if (a === prKey && b) others.add(b);
    else if (b === prKey && a) others.add(a);
  }
  for (const other of others) {
    try {
      await retire(prKey, other, []);
    } catch (err) {
      console.warn(`[overlap] ${prKey}+${other}: stale automatic edge not retired (${err})`);
    }
  }
}

/** Detect and act on `self`'s overlaps with the other in-flight PRs of its repo: record them,
 * serialise each follower behind its leader (a `pr_dependencies` edge), and refresh the overlap
 * section of every affected PR body. Returns the overlaps found. Per-PR GitHub failures skip that
 * PR (logged); the whole pass is best-effort and never blocks enrollment. */
export async function detectPrOverlaps(
  data: DataLayer,
  self: OverlapCandidate & { repo: string; number: number },
  others: readonly (OverlapCandidate & { repo: string; number: number })[],
  existingDeps: ReadonlySet<string>,
  token: string,
  io: OverlapIo,
  laneSerialised: (a: string, b: string) => boolean = () => false,
  deadlineMs: number = OVERLAP_IO_TIMEOUT_MS,
): Promise<PrOverlap[]> {
  const peers = others.filter((o) => o.repo === self.repo && o.prKey !== self.prKey);
  if (peers.length === 0) return [];
  // Read the policy FIRST (issue #1931): an opted-out repo (`serialize` off, the default since #1496)
  // pays for no peer file list, merge-tree check, or body edit on the submit path.
  let policy: OverlapPolicy = DEFAULT_OVERLAP_POLICY;
  if (io.policy) {
    // An unknown policy (read failed / timed out / nothing cached) is NOT an opt-out (#1496 review):
    // planning under the `serialize: false` default would retire an opted-in repo's automatic edges.
    // Make no overlap mutation; existing edges stand until the policy is readable again.
    let read: OverlapPolicy | null = null;
    try {
      read = await withOverlapDeadline(io.policy(self.repo, token), deadlineMs, `${self.repo} overlap policy`);
    } catch (err) {
      console.warn(`[overlap] ${self.repo} policy: ${err}`);
    }
    if (!read) {
      console.warn(`[overlap] ${self.prKey}: overlap policy unknown — leaving overlap edges unchanged`);
      return [];
    }
    policy = read;
  }
  if (!policy.serialize) {
    // Opted out: retire this PR's stale automatic edges (left from when ordering was on) — DB only,
    // explicit edges untouched — and record nothing new. Bodies are cleaned by the background sweep.
    await retireOwnAutomaticEdges(self.prKey, io.storedAutomaticEdges ?? existingDeps, io.retirePairEdges);
    return [];
  }
  const filesByPr = new Map<string, string[]>();
  // Enrollment must never strand on an overlap failure (#1134): an unreadable file list for the
  // enrolling PR means no overlap is derived — the run proceeds unserialised, and says so.
  let selfFiles: string[] | null = null;
  try {
    selfFiles = await withOverlapDeadline(io.fetchFiles(self.repo, self.number, token), deadlineMs, `${self.prKey} files`);
  } catch (err) {
    console.warn(`[overlap] ${self.prKey} files: ${err} — enrolling without overlap ordering`);
  }
  if (!selfFiles) return [];
  filesByPr.set(self.prKey, selfFiles);
  // Bounded concurrency (issue #1931): sequential reads made a submit wait ~0.4 s per peer.
  const peerFiles = await mapWithConcurrency(peers, OVERLAP_FILES_CONCURRENCY, async (o) => {
    try {
      return await withOverlapDeadline(io.fetchFiles(o.repo, o.number, token), deadlineMs, `${o.prKey} files`);
    } catch (err) {
      console.warn(`[overlap] ${o.prKey} files: ${err}`);
      return null;
    }
  });
  peers.forEach((o, i) => {
    const f = peerFiles[i];
    if (f) filesByPr.set(o.prKey, f);
  });
  // Real-collision check (#1279): for each peer that shares significant files, ask git whether the
  // two heads merge cleanly. A clean pair is informational; a conflict or an unknown result keeps the
  // file rule (an edge). A pair already joined by an edge is left to that edge.
  const cleanPairs = new Set<string>();
  // Peers whose file lists were read and share NO significant file with self (e.g. the shared paths
  // are now ignored by policy): any automatic edge between them is stale (#1279 review).
  const disjointPeers: string[] = [];
  const mineSig = significantFiles(selfFiles, policy.ignore, policy);
  // ONE budget for the whole loop (not per peer): this runs under the repo-wide overlap lock, so N
  // slow peers must not hold it for N × the timeout. Out of budget → remaining pairs keep the file rule.
  const mergeTreeBudget = io.mergeTreeBudgetMs ?? Math.max(deadlineMs, MERGE_TREE_TIMEOUT_MS);
  const now = io.now ?? Date.now;
  const raceDeadline = io.raceDeadline ?? withOverlapDeadline;
  const mergeTreeDeadlineAt = now() + mergeTreeBudget;
  // A check that hit its deadline consumed ALL the remaining budget. Record that explicitly: a timer can
  // fire a millisecond before the clock reaches the deadline, which would otherwise start another check.
  let budgetSpent = false;
  for (const o of peers) {
    const theirs = filesByPr.get(o.prKey);
    if (!theirs) continue;
    if (!significantFiles(theirs, policy.ignore, policy).some((f) => mineSig.includes(f))) {
      const stored = io.storedAutomaticEdges ?? existingDeps;
      if (stored.has(`${self.prKey}->${o.prKey}`) || stored.has(`${o.prKey}->${self.prKey}`)) disjointPeers.push(o.prKey);
      continue;
    }
    if (!io.mergesCleanly || !policy.serialize) continue;
    if (existingDeps.has(`${self.prKey}->${o.prKey}`) || existingDeps.has(`${o.prKey}->${self.prKey}`)) continue;
    const shared = significantFiles(theirs, policy.ignore, policy).filter((f) => mineSig.includes(f));
    // Below the repo's threshold the planner never orders the pair (#1496 review): a merge-tree check
    // could not change the outcome, so skip it rather than spend the shared budget under the lock.
    if (shared.length === 0 || shared.length < policy.minSharedFiles) continue;
    // A shared area is serialised regardless of git's verdict (planOverlaps), so don't spend merge-tree on it.
    if (shared.some(isAreaUnit)) continue;
    const remaining = mergeTreeDeadlineAt - now();
    if (budgetSpent || remaining <= 0) {
      console.warn(`[overlap] ${self.prKey}+${o.prKey} merge-tree: budget ${mergeTreeBudget}ms spent — falling back to the file rule`);
      continue;
    }
    // Cancel the check on expiry (#1279 review), not just stop awaiting it: the git child is killed
    // and later stages never start, so nothing outlives the overlap lock on the shared bare cache.
    const ctl = new AbortController();
    try {
      const clean = await raceDeadline(
        io.mergesCleanly(self.repo, self.number, o.number, token, remaining, ctl.signal),
        remaining,
        `${self.prKey}+${o.prKey} merge-tree`,
        () => {
          budgetSpent = true;
        },
      );
      if (clean === true) cleanPairs.add(overlapPairKey(self.prKey, o.prKey));
    } catch (err) {
      console.warn(`[overlap] ${self.prKey}+${o.prKey} merge-tree: ${err} — falling back to the file rule`);
    } finally {
      ctl.abort();
    }
  }
  const planned = planOverlaps(self, peers, filesByPr, existingDeps, laneSerialised, {
    ignore: policy.ignore,
    cleanPairs,
    units: policy,
    serialize: policy.serialize,
    minSharedFiles: policy.minSharedFiles,
  });
  const informational = planned.filter((o) => o.relation === "informational");
  if (informational.length > 0) {
    if (io.retirePairEdges) {
      // Per clean pair: retire its stale automatic edges atomically with recording the clean result.
      for (const o of informational) {
        if (o.prKey !== self.prKey) continue;
        const rows = informational.filter((p) => overlapPairKey(p.prKey, p.other) === overlapPairKey(o.prKey, o.other));
        try {
          await io.retirePairEdges(o.prKey, o.other, rows);
        } catch (err) {
          console.warn(`[overlap] ${o.prKey}+${o.other}: clean result not recorded (${err})`);
        }
      }
    } else {
      try {
        await (io.recordInformational ?? ((rows) => recordOverlaps(data.open(), rows)))(informational);
      } catch (err) {
        console.warn(`[overlap] ${self.prKey}: informational overlaps not recorded (${err})`);
      }
    }
  }
  // Commit each edge TOGETHER with both of its overlap rows (re-checked against the live graph, one
  // transaction): an edge can never exist without its `waits-on` row, nor a row without its edge,
  // and a concurrent reversal can't interleave between them. A refused pair writes nothing.
  const pairOf = (o: PrOverlap) => [o.prKey, o.other].sort().join("|");
  const overlaps: PrOverlap[] = [];
  for (const o of planned) {
    if (o.relation !== "waits-on") continue;
    const rows = planned.filter((p) => pairOf(p) === pairOf(o));
    // A failed edge commit skips ONLY that pair (logged): the other pairs still serialise and the run
    // proceeds — a follower is never stranded on a half-written edge (the commit is atomic).
    try {
      if ((await io.addDependency(o.prKey, o.other, rows)) === true) overlaps.push(...rows);
    } catch (err) {
      console.warn(`[overlap] ${o.prKey} -> ${o.other}: edge not recorded (${err}); proceeding without it`);
    }
  }
  overlaps.push(...informational);
  // A pair with no significant shared file keeps no automatic edge (#1279 review): retire it (and its
  // stale overlap rows) exactly like a clean merge-tree result; explicit edges are preserved.
  const retiredDisjoint: string[] = [];
  if (io.retirePairEdges) {
    for (const other of disjointPeers) {
      try {
        await io.retirePairEdges(self.prKey, other, []);
        retiredDisjoint.push(self.prKey, other);
      } catch (err) {
        console.warn(`[overlap] ${self.prKey}+${other}: stale automatic edge not retired (${err})`);
      }
    }
  }
  if (overlaps.length === 0 && retiredDisjoint.length === 0) return [];
  await refreshOverlapBodies(data, [...overlaps.map((o) => o.prKey), ...retiredDisjoint], token, io, deadlineMs);
  return overlaps;
}

/** Re-render the overlap section of each PR in `keys` from the committed projection
 * ({@link readOverlapsByPr}) — the ONE body-refresh path, used after detection, after an explicit
 * declaration reverses/retires an automatic edge, and after a waived edge is dropped (#1134 review).
 * Best-effort per PR (logged); never throws. */
export async function refreshOverlapBodies(
  data: DataLayer,
  keys: Iterable<string>,
  token: string,
  io: Pick<OverlapIo, "fetchBody" | "updateBody"> = defaultOverlapIo(async () => false),
  deadlineMs: number = OVERLAP_IO_TIMEOUT_MS,
  retry: { attempts: number; baseDelayMs: number } = OVERLAP_BODY_RETRY,
): Promise<string[]> {
  const touched = new Set(keys);
  const refreshed: string[] = [];
  for (const key of touched) {
    const p = parsePr(key);
    if (!p) continue;
    // Serialise each PR's read-projection → fetch → update sequence (issue #1232): a refresh that
    // snapshotted the projection before a later declaration corrected it must not overwrite the
    // corrected body. The projection is read only AFTER acquiring the per-PR lock, so the last
    // writer always renders the latest committed projection.
    await withMergePolicyLock(overlapBodyLockKey(key), async () => {
      let all: Map<string, PrOverlap[]>;
      let rev: number;
      try {
        // Stamp the revision FROM the snapshot itself (PR #1457 review): the content fingerprint keys
        // the durable revision, and the projection is re-read after stamping — a snapshot that
        // straddled a mutation is deferred (marked stale, retried next pass), never stamped.
        // Capture, stamp and validate on the shared transaction queue (issue #1139 review): with no
        // other handler's transaction open, the snapshot is COMMITTED state and the stamp autocommits
        // on its own — a rolled-back transaction can never leak into a published revision. The
        // section ends before any GitHub I/O.
        const snap = await serialSection(async () => {
          const captured = await readOverlapsByPr(data);
          return { captured, stamped: await stampOverlapProjection(data, captured, () => readOverlapsByPr(data)) };
        });
        all = snap.captured;
        const stamped = snap.stamped;
        if (stamped === null) throw new Error("projection changed while stamping its revision — deferred");
        rev = stamped;
      } catch (err) {
        // Unreadable projection: NOT an empty one. Leave the body untouched, mark the PR stale and
        // report no success, so a durable queue row survives for a later pass (#1496 review).
        console.warn(`[overlap] ${key} body refresh: projection unreadable (${err}) — marked stale, retried next pass`);
        staleBodies.delete(key);
        staleBodies.set(key, new Date().toISOString());
        return;
      }
      // Retry with backoff (#1279 review): a failed refresh must not leave a released dependency
      // wait displayed. After the last attempt the PR is recorded stale ({@link staleOverlapBodies})
      // and the next poll pass retries it (its signature is not cached); a success clears the mark.
      // Every body this writer renders carries `rev`, so a concurrent writer (another process, or one
      // holding an older projection) is ordered by the projection it read, not by who PATCHes last.
      for (let attempt = 0; attempt < retry.attempts; attempt++) {
        if (attempt > 0) await new Promise((r) => setTimeout(r, retry.baseDelayMs * 2 ** (attempt - 1)));
        try {
          const body = await withOverlapDeadline(io.fetchBody(p.repo, p.number, token), deadlineMs, `${key} body`);
          if (body === null) throw new Error("body unavailable");
          const current = overlapBodyRev(body);
          // A NEWER revision is already rendered: this writer's projection is stale — never overwrite it.
          if (current !== null && current > rev) {
            refreshed.push(key);
            staleBodies.delete(key);
            return;
          }
          // Write whenever content OR revision differs (PR #1457 review): a no-op that kept an older
          // stamp on matching content (A@10 while the projection is A@12) would let a delayed writer
          // holding obsolete B@11 pass the newer-revision guard and restore B. Only an exact match —
          // same content AND same revision, empty sections included — is skipped.
          const next = renderOverlapSection(body, all.get(key) ?? [], rev);
          if (next !== body) {
            // Compare-and-set (issue #1139): GitHub has no conditional PATCH, so re-read the body right
            // before writing and only write when it is still the snapshot `next` was derived from. A
            // concurrent edit (another refresher, or a human editing the description) fails the CAS
            // and the attempt is retried against the new body instead of clobbering it.
            const recheck = await withOverlapDeadline(io.fetchBody(p.repo, p.number, token), deadlineMs, `${key} body recheck`);
            if (recheck !== body) throw new Error("body changed concurrently (CAS mismatch)");
            await withOverlapDeadline(io.updateBody(p.repo, p.number, next, token), deadlineMs, `${key} body update`);
            // The body changed after any opt-out cleanup: re-arm it (issue #1931 review), so a queued
            // refresh that re-rendered the section while ordering is off is stripped on the next sweep.
            overlapOptOutCleaned.delete(key);
          }
          refreshed.push(key);
          staleBodies.delete(key);
          return;
        } catch (err) {
          console.warn(`[overlap] ${key} body (attempt ${attempt + 1}/${retry.attempts}): ${err}`);
        }
      }
      // Re-insert so the Map's order rotates: the most recent failure goes to the back of the
      // retry line and can never starve a healthier key behind it (#1496 review).
      staleBodies.delete(key);
      staleBodies.set(key, new Date().toISOString());
      console.warn(`[overlap] ${key} body: refresh failed after ${retry.attempts} attempts — marked stale, retried next pass`);
    });
  }
  return refreshed;
}

/** PRs whose `nwf-overlap` body section the opt-out sweep (`sweepOptedOutOverlaps`, issue #1931)
 * already removed. Owned here, beside the canonical body writer, so ANY body write by
 * {@link refreshOverlapBodies} drops the acknowledgement and the sweep re-cleans that PR. */
export const overlapOptOutCleaned = new Set<string>();

/** Body-refresh retry policy: attempts per PR per pass, exponential backoff from `baseDelayMs`. */
export const OVERLAP_BODY_RETRY = { attempts: 3, baseDelayMs: 500 };

const staleBodies = new Map<string, string>();
/** PRs whose overlap section failed to refresh (prKey → ISO time first marked stale on the latest
 * failure); cleared by the next successful refresh. */
export function staleOverlapBodies(): ReadonlyMap<string, string> {
  return staleBodies;
}

/** Drop one PR's stale-body retry mark (the opt-out sweep removes its section instead). */
export function forgetStaleOverlapBody(key: string): void {
  staleBodies.delete(key);
}

/** Retry every PR body marked stale by {@link refreshOverlapBodies} (#1279 review). Called from the
 * poller on every GitHub pass, INDEPENDENTLY of remaining dependency edges or the PR's wait status:
 * a follower whose last automatic edge was released (and that left `waiting_deps`) must not keep
 * advertising the removed wait. Returns the keys refreshed. */
export async function retryStaleOverlapBodies(
  data: DataLayer,
  token: string,
  io?: Pick<OverlapIo, "fetchBody" | "updateBody">,
  deadlineMs: number = OVERLAP_IO_TIMEOUT_MS,
  retry: { attempts: number; baseDelayMs: number } = OVERLAP_BODY_RETRY,
): Promise<string[]> {
  // Plus the durable queue seeded by migration 221 (#1496 review): PRs whose ordering section the
  // migration retired. Best-effort: an unreadable queue leaves it for the next pass.
  let pending: string[] = [];
  try {
    pending = (await data.table<{ pr_key: string }>(OVERLAP_BODY_REFRESH_TABLE, "pr_key").all()).map((r) => r.pr_key);
  } catch {
    pending = [];
  }
  // Prune queue rows whose PR is no longer an in-flight tracked PR (terminal or missing) so the
  // queue can never wedge on a closed/deleted PR (#1496 closer-look). Unreadable state → no pruning.
  if (pending.length > 0) {
    let live: Set<string> | undefined;
    try {
      live = new Set();
      for (const p of await derivedTrackingTable<{ pr_key: string; status?: unknown; derived_status?: unknown }>(
        data,
        "pull_requests",
        "pr_key",
      ).all()) {
        const status = typeof p.derived_status === "string" ? p.derived_status : p.status;
        if (typeof status === "string" && !TERMINAL_STATUSES.includes(status)) live.add(p.pr_key);
      }
    } catch {
      live = undefined;
    }
    if (live) {
      for (const k of pending.filter((k) => !live.has(k))) {
        staleBodies.delete(k);
        await dropOverlapBodyRefresh(data, k);
      }
      pending = pending.filter((k) => live.has(k));
    }
  }
  // Cap the work per pass (#1496 closer-look): a failing key can cost ~90s, so an uncapped backlog
  // would stall every later poll stage. Fair order (#1496 review): never-attempted queue keys first,
  // then previously failed keys oldest-failure first (a failure re-queues at the back), so a set of
  // persistently failing keys can never starve a healthy one behind the cap.
  const fresh = pending.filter((k) => !staleBodies.has(k));
  const keys = [...new Set([...fresh, ...staleBodies.keys()])].slice(0, OVERLAP_BODY_REFRESH_CAP);
  if (keys.length === 0) return [];
  const refreshed = await refreshOverlapBodies(data, keys, token, io, deadlineMs, retry);
  // Acknowledge only successful refreshes: a transient failure keeps its durable queue row (and its
  // stale mark) for a later pass; a permanently gone PR is pruned above once it is terminal/untracked.
  for (const k of refreshed.filter((r) => pending.includes(r))) await dropOverlapBodyRefresh(data, k);
  return refreshed;
}

/** Max PR bodies {@link retryStaleOverlapBodies} refreshes per poll pass (#1496 closer-look). */
export const OVERLAP_BODY_REFRESH_CAP = 10;

export async function dropOverlapBodyRefresh(data: DataLayer, k: string): Promise<void> {
  try {
    await data.open().exec(`DELETE FROM "${OVERLAP_BODY_REFRESH_TABLE}" WHERE "pr_key" = ?`, [k]);
  } catch (err) {
    console.warn(`[overlap] ${k}: body refresh queue not cleared (${err})`);
  }
}

/** Queue `keys` for a background body re-render by {@link retryStaleOverlapBodies} instead of
 * refreshing inline (issue #1931 review): the submit path makes no overlap body GitHub call.
 * Best-effort: a failed insert is logged (the next overlap change re-queues the PR). */
export async function enqueueOverlapBodyRefresh(data: DataLayer, keys: Iterable<string>): Promise<void> {
  for (const k of new Set(keys)) {
    try {
      await serialSection(() => data.open().exec(`INSERT OR IGNORE INTO "${OVERLAP_BODY_REFRESH_TABLE}" ("pr_key") VALUES (?)`, [k]));
    } catch (err) {
      console.warn(`[overlap] ${k}: body refresh not queued (${err})`);
    }
  }
}

/** Durable queue of PR bodies to re-render (migration 221, #1496): drained by {@link retryStaleOverlapBodies}. */
export const OVERLAP_BODY_REFRESH_TABLE = "overlap_body_refresh";

/** Lock key serialising one PR's overlap-section body refresh (issue #1232) — distinct from the
 * `overlap:<repo>` detection key and the `deps:<pr>` key so it never nests with either. */
export function overlapBodyLockKey(prKey: string): string {
  return `overlap-body:${prKey}`;
}

/** Pure: `body` with its `nwf-overlap` section (begin..end markers inclusive) removed and nothing else
 * changed (issue #1931). A body without a complete section is returned unchanged. */
export function stripOverlapSection(body: string): string {
  const start = body.indexOf(OVERLAP_BEGIN);
  const end = body.indexOf(OVERLAP_END);
  if (start < 0 || end <= start) return body;
  const before = body.slice(0, start).trimEnd();
  const after = body.slice(end + OVERLAP_END.length).replace(/^\n+/, "");
  return before && after ? `${before}\n\n${after}` : `${before}${after}`;
}

/** Remove the `nwf-overlap` section from one PR body with compare-and-set (issue #1931): re-read right
 * before writing and skip on a concurrent edit (retried on a later pass). Resolves true when the body
 * is clean (written, or had no section); false when deferred. Never throws. */
export async function stripOverlapBody(
  prKey: string,
  token: string,
  io: Pick<OverlapIo, "fetchBody" | "updateBody"> = defaultOverlapIo(async () => false),
  deadlineMs: number = OVERLAP_IO_TIMEOUT_MS,
): Promise<boolean> {
  const p = parsePr(prKey);
  if (!p) return true;
  return withMergePolicyLock(overlapBodyLockKey(prKey), async () => {
    try {
      const body = await withOverlapDeadline(io.fetchBody(p.repo, p.number, token), deadlineMs, `${prKey} body`);
      if (body === null) return false;
      const next = stripOverlapSection(body);
      if (next === body) return true;
      const recheck = await withOverlapDeadline(io.fetchBody(p.repo, p.number, token), deadlineMs, `${prKey} body recheck`);
      if (recheck !== body) {
        console.warn(`[overlap] ${prKey} body cleanup: changed concurrently (CAS mismatch) — retried next pass`);
        return false;
      }
      await withOverlapDeadline(io.updateBody(p.repo, p.number, next, token), deadlineMs, `${prKey} body cleanup`);
      return true;
    } catch (err) {
      console.warn(`[overlap] ${prKey} body cleanup: ${err}`);
      return false;
    }
  });
}
