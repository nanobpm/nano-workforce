// Dead-end-base guard (#60).
//
// The merge stage was base-branch-blind: it ran `gh pr merge <n>` (or an enqueue) into whatever
// base the PR targeted, never checking that base. In a stacked-PR epic (the model of #49, where
// each decision PR stacks on the previous branch) a base branch can *itself* merge to the default
// branch. GitHub only auto-retargets an open PR when its base is DELETED on merge; a
// merged-but-undeleted base stays the target, `mergeStateStatus` reads CLEAN, and we would land
// the PR into a dead branch whose contents never reach the default branch.
//
// This module detects that case and (issue #899) retargets the PR so the merge loop re-arms instead of landing.

import { classifyEscalation, type EscalationDisposition } from "./escalationTaxonomy.ts";
import { type BranchPr, fetchDefaultBranch, fetchPrBase, landedVerdict, listBranchPrs } from "./github.ts";

/** The landing-target facts the dead-end decision is made from. */
export interface BaseTarget {
  /** The PR's current base branch. */
  base: string;
  /** The repo's default branch (e.g. `main`). */
  defaultBranch: string;
  /** Whether the base branch has already landed — see {@link baseBranchLanded}. */
  landed: Landed;
}

/** `landed-elsewhere`: the base merged, but into a branch other than the default one. */
export type Landed = "landed" | "landed-elsewhere" | "open" | "unknown";

/** A base is a dead-end when it is **not** the default branch AND has already landed (a merged PR
 * exists from it). Ambiguity (`open` / `unknown`) is deliberately never a dead-end: the guard
 * blocks a merge only on a positive `landed` signal, so a legitimately-stacked PR whose base is
 * still open — or a base with no PR at all — is never wrongly held. A blank base or default is
 * unknown-safe → not a dead-end. */
export function isDeadEndBase(t: BaseTarget): boolean {
  if (!t.base || !t.defaultBranch) return false;
  if (t.base === t.defaultBranch) return false;
  return t.landed === "landed" || t.landed === "landed-elsewhere";
}

export interface BaseGuardResult {
  deadEnd: boolean;
  base: string;
  defaultBranch: string;
  landed: Landed;
  /** The PRs opened from the base branch — the per-revision evidence {@link bindLandingEvidence}
   * re-binds the coarse `landed` verdict to (issue #1777). Absent when the base was never looked up. */
  prs?: readonly BranchPr[];
}

/** Resolve a PR's landing target and decide whether it is a dead-end. Cheap for the common case:
 * a PR that targets the default branch short-circuits before the `baseBranchLanded` lookup. Best
 * effort — when a fact can't be resolved (no transport / GitHub hiccup) it returns `deadEnd:false`
 * so the guard never blocks a merge on ambiguity; the caller may `.catch()` a transport throw to
 * the same effect. */
export async function checkBaseTarget(
  repo: string,
  number: number | string,
  token: string,
): Promise<BaseGuardResult> {
  const [base, defaultBranch] = await Promise.all([
    fetchPrBase(repo, number, token),
    fetchDefaultBranch(repo, token),
  ]);
  if (!base || !defaultBranch || base === defaultBranch) {
    return { deadEnd: false, base: base ?? "", defaultBranch: defaultBranch ?? "", landed: "unknown" };
  }
  const prs = await listBranchPrs(repo, base, token);
  const landed = prs === null ? "unknown" : landedVerdict(prs, defaultBranch);
  const target: BaseTarget = { base, defaultBranch, landed };
  return { deadEnd: isDeadEndBase(target), base, defaultBranch, landed, ...(prs === null ? {} : { prs }) };
}

/** The landing verdict bound to the base REVISION the child forked from (issue #1777):
 *   • `landed`           — a merged PR from the base whose own TIP commit is `cutoff` merged into the default branch
 *   • `landed-elsewhere` — such a PR merged only into another branch (e.g. a still-open parent)
 *   • `unproven`         — no merged PR's commits contain `cutoff`, or a commit list was unreadable
 * Branch-name evidence alone is unsafe: a reused branch name reports an OLDER revision's merge into
 * the default branch while the newer revision (the child's parent) merged only into a still-open
 * parent; and a parent force-pushed/rebased before its squash-merge leaves the child on pre-rewrite
 * commits, whose merge base with the rewritten base is an earlier default-branch commit that is not
 * one of the landed PR's commits. Both read `unproven`, and the caller fails closed (escalates)
 * instead of retargeting or skipping the replay. A child forked from a base with no own commits also
 * reads `unproven` — indistinguishable from the rewrite case, so it is escalated too. */
export type BoundLanding = "landed" | "landed-elsewhere" | "unproven";

export async function bindLandingEvidence(
  args: { prs: readonly BranchPr[]; cutoff: string; defaultBranch: string },
  commitsOf: (prNumber: number) => Promise<readonly string[] | null>,
  childBaseRewritten?: () => Promise<boolean | null>,
): Promise<BoundLanding> {
  // A parent rewrite can predate the parent PR (M-A-B → M-A before it opens), leaving no
  // force-push event on it: its commit list then ends at the cutoff A and the replay would carry the
  // dropped B. The independent record of the child's original boundary is the CHILD PR's own event
  // history: a base rewrite while the child PR was open emits `base_ref_force_pushed` there. Without it,
  // the dropped commits were already part of the child PR's reviewed diff when it opened. Unreadable
  // (or a recorded rewrite) fails closed.
  if (childBaseRewritten) {
    const rewritten = await childBaseRewritten().catch(() => null);
    if (rewritten !== false) return "unproven";
  }
  let elsewhere = false;
  // Only the branch's NEWEST PR can carry the child's parent revision: a tip match on an older PR
  // of a reused branch name may be a newer revision rewritten back onto it (issue #1777).
  const newest = args.prs.reduce((m, p) => Math.max(m, p.number || 0), 0);
  for (const pr of args.prs) {
    if (!pr.merged || !pr.number || pr.number !== newest) continue;
    const shas = await commitsOf(pr.number).catch(() => null);
    if (shas === null) return "unproven"; // unreadable evidence can hide the binding revision
    // The cutoff must be the merged revision's TIP, not merely one of its commits: a partial rewrite
    // (parent M-A-B → M-A-B′, child still M-A-B-C) yields cutoff A, which B′'s PR still contains —
    // accepting it would replay the replaced B alongside C. Only a tip match proves the child sat on
    // exactly the revision that landed; anything else (incl. a parent that grew after the fork) fails closed.
    if (shas.length === 0 || shas[shas.length - 1] !== args.cutoff) continue;
    if (pr.base === args.defaultBranch) return "landed";
    elsewhere = true;
  }
  return elsewhere ? "landed-elsewhere" : "unproven";
}

/** The escalation question when the landing evidence cannot be tied to the child's base revision. */
export function unprovenLandingQuestion(repo: string, prNumber: number, oldBase: string, defaultBranch: string, cutoff: string): string {
  return (
    `Dead-end base: this PR targets '${oldBase}', which has a merged PR, but no merged PR from '${oldBase}' could be verified to contain this PR's ` +
    `fork point ${cutoff}, so its landing could not be proven. Possible causes: the branch name may have been reused, '${oldBase}' may ` +
    `have been force-pushed or rebased before it landed, the PR commit history may be unreadable or truncated, or '${oldBase}' ` +
    `may have had no commits of its own. ` +
    `The merge loop will not retarget or replay it on unproven evidence. Retarget it (gh pr edit ${prNumber} --repo ${shq(repo)} --base <branch>), ` +
    `make sure it contains only its own commits on top of '${defaultBranch}' (or the new base), then reply to retry.`
  );
}

/** Classify a base-guard result against the canonical escalation taxonomy. A confirmed
 * dead-end base is a `decision-required` escalation (a human must retarget the PR); anything
 * else — a legitimately-stacked open base, an ambiguous signal, or a transport hiccup — is not
 * an escalation (`none`), so the guard never blocks a valid merge. Delegates to
 * {@link classifyEscalation} so the merge worker shares one source of truth with every other
 * raise site. */
export function classifyBaseGuard(result: Pick<BaseGuardResult, "deadEnd">): EscalationDisposition {
  return classifyEscalation({ kind: "dead-end-base", deadEnd: result.deadEnd });
}

// ---------------------------------------------------------------------------
// Dead-end-base auto-retarget (issue #899)
// ---------------------------------------------------------------------------
//
// A confirmed dead end used to park on a human escalation, but the fix is mechanical: retarget the
// PR onto the default branch and, when the old base landed by squash/rebase (its commits are NOT
// ancestors of the default branch), replay only the PR's own commits with
// `git rebase --onto <default> <old-base>`. The merge worker does the retarget; the model routes the
// replay to the existing `senior:rebase` agent and re-arms the merge so the default branch's
// required checks apply to the new head. Only a failed retarget (or a failed replay) escalates —
// with the dead-end-specific question below.

/** A dead-end step's outcome. `replay` hands `brief` to the `senior:rebase` agent; `rearm` re-arms
 * the merge (the retarget just happened, so the default branch's required checks must apply to the
 * head first); `done` means nothing is left to fix and the merge may proceed; `failed` escalates. */
export type DeadEndStep =
  | { kind: "replay"; brief: string }
  | { kind: "rearm" }
  | { kind: "done" }
  | { kind: "failed"; question: string };

export interface DeadEndDeps {
  /** Retarget the PR's base. Resolves `null` when no transport is usable; throws on a refusal. */
  retarget: (repo: string, number: number, base: string) => Promise<"updated" | null>;
  /** GitHub's ancestry verdict for `compare/<base>...<head>` (with its merge base); `null` when unknown. */
  compare: (repo: string, base: string, head: string) => Promise<{ status: string; mergeBase?: string } | null>;
  /** The PR's LIVE base, re-read under the dependency lock right before recovery advances; `null`
   * when unreadable (fails closed). Optional for injected test deps (then the guard read is used). */
  readBase?: (repo: string, number: number) => Promise<string | null>;
}

/** How many replay dispatches an unconfirmed replay gets before it escalates. */
export const DEAD_END_REPLAY_MAX = 2;

/** Audit-row outcomes (`merges`, `method = "base-guard"`) that persist the dead-end intent. The
 * intent is written BEFORE the retarget, so a redelivered job (or a replay agent that returned no
 * status) resumes the replay instead of seeing a PR that already targets the default branch and
 * landing the old base's commits. Only `DEAD_END_RESOLVED` — written once GitHub shows the replay
 * is unnecessary or done — clears it. */
export const DEAD_END_INTENT = "dead-end-intent";
export const DEAD_END_REPLAY = "replay-dispatched";
export const DEAD_END_RESOLVED = "dead-end-resolved";

const SHA_RE = /^[0-9a-f]{40}$/;

/** The intent row's `detail`: the old base AND the immutable replay cutoff — the merge base of the old
 * base and the PR head, pinned when the dead end was first seen. The cutoff (not the old base's live
 * tip) is the replay boundary: the old base can advance after the child branched or after it landed,
 * so `compare(<old-base>...<head>)` can read `diverged` before any replay ever happened. */
export function encodeDeadEndIntent(oldBase: string, cutoff: string): string {
  // `bound: true` records that the cutoff was validated against the landed revision (issue #1777);
  // an intent persisted by older code lacks it and must be revalidated before any recovery step.
  return JSON.stringify({ oldBase, cutoff, bound: true });
}

/** The replay-dispatch row's `detail`, keyed by the job that dispatched it so a redelivered job whose
 * completion failed is charged once, not once per delivery. */
export function encodeDeadEndReplay(oldBase: string, jobKey: string): string {
  return JSON.stringify({ oldBase, jobKey });
}

function parseDetail(detail: unknown): Record<string, unknown> | null {
  if (typeof detail !== "string" || !detail.startsWith("{")) return null;
  try {
    const j: unknown = JSON.parse(detail);
    return j && typeof j === "object" && !Array.isArray(j) ? Object.fromEntries(Object.entries(j)) : null;
  } catch {
    return null;
  }
}

export interface PendingDeadEnd {
  oldBase: string;
  /** The immutable replay cutoff, or `null` when it was never established (a legacy intent row) —
   * {@link advanceDeadEnd} then fails closed rather than guessing a boundary. */
  cutoff: string | null;
  /** Distinct replay handoffs charged so far (excluding `currentJobKey`'s own). */
  dispatches: number;
  /** Whether `currentJobKey` already recorded a dispatch (a redelivery of the same handoff). */
  dispatchedByCurrentJob: boolean;
  /** Whether the intent's cutoff was bound to the landed revision when recorded (issue #1777). An
   * unbound (legacy) intent never drives a retarget/replay: the caller escalates instead. */
  bound: boolean;
}

/** The pending dead-end replay recorded in a PR's audit rows, or `null` when none is open. */
export function pendingDeadEnd(
  rows: readonly { id?: unknown; method?: unknown; outcome?: unknown; detail?: unknown }[],
  currentJobKey = "",
  currentHead: string | null = null,
): PendingDeadEnd | null {
  const own = rows
    .map((r, idx) => ({ r, ord: typeof r.id === "number" ? r.id : idx }))
    .filter(({ r }) => r.method === "base-guard")
    .sort((a, b) => a.ord - b.ord);
  type Intent = { oldBase: string; cutoff: string | null; bound: boolean; handoffs: Set<string> };
  const retained = (x: { prior: Intent } | null): Intent | null => x?.prior ?? null;
  let pending: Intent | null = null;
  // The last resolution, bound to the head it verified. A head that moved since (e.g. a force-push
  // restored the unreplayed commits) reopens the fix for revalidation.
  let resolved: { prior: Intent; head: string } | null = null;
  let headless: Intent | null = null;
  for (const { r, ord } of own) {
    if (r.outcome === DEAD_END_INTENT && typeof r.detail === "string" && r.detail) {
      const j = parseDetail(r.detail);
      if (j) {
        const oldBase = typeof j.oldBase === "string" ? j.oldBase : "";
        if (!oldBase) continue;
        const cutoff = typeof j.cutoff === "string" && SHA_RE.test(j.cutoff) ? j.cutoff : null;
        pending = { oldBase, cutoff, bound: cutoff !== null && j.bound === true, handoffs: new Set() };
      } else {
        pending = { oldBase: r.detail, cutoff: null, bound: false, handoffs: new Set() };
      }
      resolved = null;
      headless = null;
    } else if (r.outcome === DEAD_END_RESOLVED) {
      const head = parseDetail(r.detail)?.head;
      // A later resolution re-binds the SAME retained intent (and its handoff count) to the newly
      // verified head — it must not discard it, or a subsequent head change could bypass recovery.
      // A headless (legacy) resolution keeps the intent too: it cannot be re-bound to a head, but a
      // later headed resolution (an escalation or ack) must still re-bind it, or a head change after
      // the operator's reply would bypass recovery.
      const intent: Intent | null = pending ?? retained(resolved) ?? headless;
      resolved = intent && typeof head === "string" && SHA_RE.test(head) ? { prior: intent, head } : null;
      headless = resolved ? null : intent;
      pending = null;
    } else if (r.outcome === DEAD_END_REPLAY) {
      // A replay handoff recorded after a resolution (the head moved, recovery re-dispatched) still
      // charges the retained intent, so the replay limit and redelivery recognition keep working.
      const intent: Intent | null = pending ?? retained(resolved) ?? headless;
      if (!intent) continue;
      const jobKey = parseDetail(r.detail)?.jobKey;
      intent.handoffs.add(typeof jobKey === "string" && jobKey ? `job:${jobKey}` : `row:${ord}`);
    }
  }
  if (!pending && resolved && currentHead !== null && currentHead !== resolved.head) pending = resolved.prior;
  if (!pending) return null;
  const mine = currentJobKey !== "" && pending.handoffs.has(`job:${currentJobKey}`);
  return { oldBase: pending.oldBase, cutoff: pending.cutoff, dispatches: pending.handoffs.size - (mine ? 1 : 0), dispatchedByCurrentJob: mine, bound: pending.bound };
}

/** The re-arm decision a resolution recorded for `currentJobKey`: when this job's own LAST base-guard
 * row is a resolution that re-armed (the retarget happened in this job) for the same head, a
 * redelivery (its completion failed after the insert) must replay that re-arm — it now sees the
 * default base and no pending recovery, and would otherwise land without the new base's readiness.
 * Returns the old base to re-arm for, or `null`. */
export function resolvedRearmForJob(
  rows: readonly { id?: unknown; method?: unknown; outcome?: unknown; detail?: unknown }[],
  currentJobKey: string,
  currentHead: string | null,
): string | null {
  if (!currentJobKey) return null;
  const own = rows
    .map((r, idx) => ({ r, ord: typeof r.id === "number" ? r.id : idx }))
    .filter(({ r }) => r.method === "base-guard")
    .sort((a, b) => a.ord - b.ord);
  const last = own.at(-1)?.r;
  if (!last || last.outcome !== DEAD_END_RESOLVED) return null;
  const j = parseDetail(last.detail);
  if (j?.rearm !== true || j.jobKey !== currentJobKey) return null;
  if (!j || typeof j.oldBase !== "string" || !j.oldBase) return null;
  if (currentHead !== null && j.head !== currentHead) return null;
  return j.oldBase;
}

/** The escalation a resolution recorded for `currentJobKey`: an unbound (legacy) intent is closed
 * with an `escalated` resolution and the job blocks for an operator reply. A redelivery of that SAME
 * job (its completion failed after the insert) sees no pending recovery and must not land: it replays
 * the escalation. Only a later job (after the operator's reply) proceeds past it. Returns the old base
 * of the held recovery, or `null`. The hold is keyed on the job alone, never on the head: a head that
 * moved between the escalation and the redelivery must not release a job still awaiting the reply. */
export function escalatedHoldForJob(
  rows: readonly { id?: unknown; method?: unknown; outcome?: unknown; detail?: unknown; at?: unknown }[],
  answeredSince: (escalatedAt: string, oldBase: string) => boolean,
): string | null {
  const last = rows
    .map((r, idx) => ({ r, ord: typeof r.id === "number" ? r.id : idx }))
    .filter(({ r }) => r.method === "base-guard" && r.outcome === DEAD_END_RESOLVED)
    .sort((a, b) => a.ord - b.ord)
    .at(-1)?.r;
  if (!last) return null;
  const j = parseDetail(last.detail);
  if (j?.escalated !== true) return null;
  if (typeof j.oldBase !== "string" || !j.oldBase) return null;
  // Only a VERIFIED operator answer to this escalation releases the hold — never a mere new job key: a
  // redelivery after a moved head, or an unattended adoption, also arrives as a new job (review r4998027594).
  if (typeof last.at === "string" && last.at !== "" && answeredSince(last.at, j.oldBase)) return null;
  return j.oldBase;
}

/** The operator acknowledgment owed to `currentJobKey`: when the LAST base-guard row is an `escalated`
 * resolution written by ANOTHER job (the escalation this job answers), the reply acknowledges the
 * current head — repaired or unchanged — so it is consumed once and a later push is never mistaken
 * for it. Returns the
 * old base to re-bind to `currentHead` (the caller records an `acked` resolution), or `null`. Only the
 * first job after the escalation qualifies: once the ack row is recorded it is the last row, so a later
 * head change reopens the recovery as usual, and the escalating job's own redelivery stays held. */
export function escalationAckForJob(
  rows: readonly { id?: unknown; method?: unknown; outcome?: unknown; detail?: unknown; at?: unknown }[],
  currentJobKey: string,
  currentHead: string | null,
  answeredSince: (escalatedAt: string, oldBase: string) => boolean,
): string | null {
  if (!currentJobKey || currentHead === null || !SHA_RE.test(currentHead)) return null;
  const last = rows
    .map((r, idx) => ({ r, ord: typeof r.id === "number" ? r.id : idx }))
    // Only recovery-state rows count: the `blocked` audit row written alongside an escalation is not one.
    .filter(({ r }) => r.method === "base-guard" && (r.outcome === DEAD_END_INTENT || r.outcome === DEAD_END_RESOLVED || r.outcome === DEAD_END_REPLAY))
    .sort((a, b) => a.ord - b.ord)
    .at(-1)?.r;
  if (!last || last.outcome !== DEAD_END_RESOLVED) return null;
  const j = parseDetail(last.detail);
  if (j?.escalated !== true || typeof j.jobKey !== "string" || !j.jobKey || j.jobKey === currentJobKey) return null;
  if (typeof j.oldBase !== "string" || !j.oldBase) return null;
  // A different job key alone is not an answer (review r4998027594): require the verified completion of
  // the escalation's `wait-merge-answer`, recorded at/after the escalation.
  if (typeof last.at !== "string" || last.at === "" || !answeredSince(last.at, j.oldBase)) return null;
  return j.oldBase;
}

/** The operator acknowledgment the LAST base-guard resolution rests on: when that resolution is an
 * `acked` one, its old base and the ledger id of the completion that acknowledged it (`null` for an ack
 * recorded without one — it cannot be revalidated, so the caller treats it as revoked). Completions
 * are reversible (a steward answer can be reverted), so the caller re-checks the completion on every
 * later attempt instead of trusting the cached ack (review r4998809958). Returns `null` when the last
 * resolution is not an ack. */
export function lastAckedResolution(
  rows: readonly { id?: unknown; method?: unknown; outcome?: unknown; detail?: unknown }[],
): { oldBase: string; completionId: number | null } | null {
  const last = rows
    .map((r, idx) => ({ r, ord: typeof r.id === "number" ? r.id : idx }))
    .filter(({ r }) => r.method === "base-guard" && r.outcome === DEAD_END_RESOLVED)
    .sort((a, b) => a.ord - b.ord)
    .at(-1)?.r;
  if (!last) return null;
  const j = parseDetail(last.detail);
  if (j?.acked !== true || typeof j.oldBase !== "string" || !j.oldBase) return null;
  const id = j.ackCompletionId;
  return { oldBase: j.oldBase, completionId: typeof id === "number" && Number.isInteger(id) && id > 0 ? id : null };
}

/** Does an operator's reply ACKNOWLEDGE `head`? Only an explicit affirmative command counts: a line that
 * is exactly `checked <sha>` (case-insensitive), where `<sha>` is a hex token of at least 7 characters
 * that is a prefix of the head SHA. So an acknowledgment binds to the head the operator verified (a push
 * between the reply and the job that consumes it is never acknowledged, review r4998809875), and a reply
 * that merely MENTIONS the head — e.g. "Do not merge <sha>" — never releases the hold (review r4999426178). */
export function answerNamesHead(answer: string | null, head: string | null): boolean {
  if (answer === null || head === null || !/^[0-9a-f]{7,40}$/.test(head)) return false;
  return answer.split(/\r?\n/).some((line) => {
    const m = /^\s*checked\s+([0-9a-f]{7,40})\s*\.?\s*$/i.exec(line);
    return m !== null && head.startsWith(m[1].toLowerCase());
  });
}

/** A legacy resolution that closed an UNBOUND intent without escalating (written by code that predates
 * landing-evidence binding, issue #1777): the older code may have skipped a needed replay, so the
 * closure cannot be trusted. Returns the old base of that intent when the LAST resolution is such a
 * legacy closure, or `null`. An `escalated` resolution (an operator was asked) is never legacy, so once
 * the caller escalates — recording an `escalated` resolution — a later job proceeds after the reply. */
export function legacyResolvedUnbound(
  rows: readonly { id?: unknown; method?: unknown; outcome?: unknown; detail?: unknown }[],
): string | null {
  const own = rows
    .map((r, idx) => ({ r, ord: typeof r.id === "number" ? r.id : idx }))
    .filter(({ r }) => r.method === "base-guard")
    .sort((a, b) => a.ord - b.ord);
  let intent: { oldBase: string; bound: boolean } | null = null;
  let legacy: string | null = null;
  for (const { r } of own) {
    if (r.outcome === DEAD_END_INTENT && typeof r.detail === "string" && r.detail) {
      const j = parseDetail(r.detail);
      const oldBase = j ? (typeof j.oldBase === "string" ? j.oldBase : "") : r.detail;
      if (!oldBase) continue;
      const cutoff = j && typeof j.cutoff === "string" && SHA_RE.test(j.cutoff) ? j.cutoff : null;
      intent = { oldBase, bound: cutoff !== null && j?.bound === true };
      legacy = null;
    } else if (r.outcome === DEAD_END_RESOLVED) {
      const d = parseDetail(r.detail);
      const operatorDecided = d?.escalated === true || d?.acked === true;
      legacy = intent && !intent.bound && !operatorDecided ? intent.oldBase : null;
    }
  }
  return legacy;
}

/** Did the old base land as real ancestry of the default branch (a merge commit / fast-forward)?
 * `compare/<default>...<old-base>` reads `behind`/`identical` exactly when every old-base commit is
 * already in the default branch. Anything else (`ahead`/`diverged` — the squash/rebase case — or an
 * unknown verdict) needs the replay: `rebase --onto` is correct in both cases, so ambiguity is
 * resolved towards replaying rather than towards landing duplicated commits. */
export function oldBaseIsAncestor(cmp: { status: string } | null): boolean {
  return cmp !== null && (cmp.status === "behind" || cmp.status === "identical");
}

/** Does the head still contain the replay cutoff? `compare/<cutoff>...<head>` reads `ahead`/`identical`
 * exactly when it does — i.e. the replay has not happened. Unknown fails closed. */
export function headContainsOldBase(cmp: { status: string } | null): boolean {
  return cmp === null || cmp.status === "ahead" || cmp.status === "identical";
}

/** POSIX single-quote a value for a copy-pasteable shell command: every interpolated branch name / ref
 * is inert (no `$VAR`, backtick, or `$(…)` expansion), whatever characters git allows in it. */
export function shq(v: string): string {
  return `'${v.replace(/'/g, `'\\''`)}'`;
}

/** The instructions handed to the `senior:rebase` agent for the squash/rebase-merged-base case.
 * The default branch is fetched from the BASE repository through the `nano-base` remote — in a fork
 * PR `origin` is the contributor's fork — and the replay starts at the pinned `cutoff` SHA (the
 * immutable fork point from the old base), never the old base's live tip. Every interpolated value is
 * shell-quoted. */
export function deadEndRebaseBrief(repo: string, oldBase: string, defaultBranch: string, cutoff: string): string {
  const url = shq(`https://github.com/${repo}.git`);
  return (
    "\n\n---\n\n## Dead-end base: replay only this PR's own commits\n\n" +
    `This PR was stacked on ${shq(oldBase)}, which has already landed in ${shq(defaultBranch)} by squash or rebase, ` +
    `so its commits are not ancestors of ${shq(defaultBranch)}. The merge loop has retargeted the PR to ${shq(defaultBranch)}. ` +
    `Ignore the conflictStrategy for this attempt and replay ONLY the PR's own commits — those after the fork point ${cutoff} — ` +
    `onto the default branch fetched from the base repository (run these commands verbatim; every value is already quoted):\n\n` +
    `    git remote add nano-base ${url} 2>/dev/null || git remote set-url nano-base ${url}\n` +
    `    git fetch nano-base ${shq(`refs/heads/${defaultBranch}:refs/remotes/nano-base/${defaultBranch}`)}\n` +
    `    git rebase --onto ${shq(`refs/remotes/nano-base/${defaultBranch}`)} ${shq(cutoff)}\n\n` +
    "Resolve any conflicts, then force-push (with lease) the branch to `origin`. Do not merge the old base or the default branch into it."
  );
}

/** The escalation question for a dead end the loop could not fix automatically. */
export function deadEndQuestion(
  repo: string,
  prNumber: number,
  oldBase: string,
  defaultBranch: string,
  failure: string,
  cutoff: string | null = null,
): string {
  const from = cutoff ? shq(cutoff) : `"$(git merge-base ${shq(`refs/remotes/nano-base/${oldBase}`)} HEAD)"`;
  return (
    `Dead-end base: this PR targets '${oldBase}', which has already merged, so merging it would never reach '${defaultBranch}'. ` +
    `The merge loop tried to fix it automatically but ${failure}. ` +
    `Retarget it (gh pr edit ${prNumber} --repo ${shq(repo)} --base ${shq(defaultBranch)}) and, if '${oldBase}' was squash- or rebase-merged, ` +
    `replay only this PR's own commits from the base repository (nano-base = https://github.com/${repo}.git): ` +
    `git rebase --onto ${shq(`refs/remotes/nano-base/${defaultBranch}`)} ${from} — then reply to retry.`
  );
}

/** The question for a base that merged into a branch OTHER than the default one (e.g. B merged into
 * a still-open A): retargeting to the default branch would drop the unlanded parent's changes, so
 * this is never fixed automatically. */
export function landedElsewhereQuestion(repo: string, prNumber: number, oldBase: string, defaultBranch: string): string {
  return (
    `Dead-end base: this PR targets '${oldBase}', which has already merged — but not into '${defaultBranch}', ` +
    `so its parent changes have not reached '${defaultBranch}' yet. Retargeting it automatically would drop them. ` +
    `Retarget it onto the branch '${oldBase}' merged into (gh pr edit ${prNumber} --repo ${shq(repo)} --base <branch>), then reply to retry.`
  );
}

/** The question for a pending dead-end fix whose PR was retargeted (not by the loop) onto a branch
 * that is neither the dead old base nor the default branch: the loop never overwrites that choice. */
export function retargetedElsewhereQuestion(repo: string, prNumber: number, oldBase: string, prBase: string, defaultBranch: string): string {
  return (
    `Dead-end base recovery paused: this PR was stacked on '${oldBase}' (already merged), but it now targets '${prBase}', ` +
    `which is neither '${oldBase}' nor '${defaultBranch}'. The merge loop will not overwrite that base. ` +
    `If '${prBase}' is intended, make sure the PR contains only its own commits on top of it and reply to retry; ` +
    `otherwise retarget it (gh pr edit ${prNumber} --repo ${shq(repo)} --base ${shq(defaultBranch)}) and reply to retry.`
  );
}

/** Advance a pending dead-end fix one step. Idempotent and re-derived from GitHub on every call, so
 * a redelivery or an unconfirmed replay resumes where it stopped:
 *   1. retarget the PR onto the default branch if it does not target it yet;
 *   2. when the old base is not an ancestor of the default branch and the head still contains the
 *      pinned cutoff, dispatch the replay (bounded by {@link DEAD_END_REPLAY_MAX}); a missing cutoff
 *      fails closed (escalates) — the boundary is never guessed from the old base's live tip;
 *   3. otherwise the fix is done — `rearm` if this call retargeted, else `done`. */
export async function advanceDeadEnd(
  args: {
    repo: string;
    prNumber: number;
    oldBase: string;
    cutoff: string | null;
    defaultBranch: string;
    prBase: string;
    head: string | null;
    dispatches: number;
  },
  deps: DeadEndDeps,
): Promise<DeadEndStep> {
  const { repo, prNumber, oldBase, defaultBranch, cutoff } = args;
  let retargeted = false;
  // Only the loop's OWN retarget (old base -> default branch) is automatic. A PR that now targets a
  // third branch was retargeted by someone else (an operator re-stacking it onto a still-open
  // parent): overwriting that with the default branch could land it before its new parent, so pause.
  if (args.prBase !== defaultBranch && args.prBase !== oldBase) {
    return { kind: "failed", question: retargetedElsewhereQuestion(repo, prNumber, oldBase, args.prBase, defaultBranch) };
  }
  if (args.prBase !== defaultBranch) {
    let res: "updated" | null;
    try {
      res = await deps.retarget(repo, prNumber, defaultBranch);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { kind: "failed", question: deadEndQuestion(repo, prNumber, oldBase, defaultBranch, `retargeting it to '${defaultBranch}' failed (${msg})`, cutoff) };
    }
    if (res === null) {
      return { kind: "failed", question: deadEndQuestion(repo, prNumber, oldBase, defaultBranch, "no GitHub transport was available to retarget it", cutoff) };
    }
    retargeted = true;
  }
  // Ancestry of the PINNED cutoff, never the old base's mutable tip: an old base that landed via a
  // merge commit and then advanced reads `diverged`, yet a head containing only the (already-landed)
  // cutoff needs no replay.
  const ancestor = oldBaseIsAncestor(await deps.compare(repo, defaultBranch, cutoff ?? oldBase).catch(() => null));
  if (!ancestor) {
    if (cutoff === null) {
      return {
        kind: "failed",
        question: deadEndQuestion(repo, prNumber, oldBase, defaultBranch, `the replay boundary (the fork point from '${oldBase}') could not be established`),
      };
    }
    const headCmp = args.head ? await deps.compare(repo, cutoff, args.head).catch(() => null) : null;
    if (headContainsOldBase(headCmp)) {
      if (args.dispatches >= DEAD_END_REPLAY_MAX) {
        return {
          kind: "failed",
          question: deadEndQuestion(repo, prNumber, oldBase, defaultBranch, `${args.dispatches} replay attempt(s) did not remove '${oldBase}''s commits from the head`, cutoff),
        };
      }
      return { kind: "replay", brief: deadEndRebaseBrief(repo, oldBase, defaultBranch, cutoff) };
    }
  }
  return retargeted ? { kind: "rearm" } : { kind: "done" };
}

/** The `DEAD_END_RESOLVED` audit detail: binds the resolution to the head SHA it was verified against,
 * so {@link pendingDeadEnd} revalidates when the live head differs. */
export function encodeDeadEndResolved(
  oldBase: string,
  defaultBranch: string,
  head: string | null,
  decision: { rearm: boolean; jobKey: string; escalated?: boolean; acked?: boolean; ackCompletionId?: number } = { rearm: false, jobKey: "" },
): string {
  return JSON.stringify({ oldBase, defaultBranch, head, rearm: decision.rearm, jobKey: decision.jobKey, escalated: decision.escalated === true, acked: decision.acked === true, ...(decision.acked === true && decision.ackCompletionId !== undefined ? { ackCompletionId: decision.ackCompletionId } : {}), note: `dead-end base '${oldBase}' resolved onto '${defaultBranch}'` });
}
