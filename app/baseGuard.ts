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
import { baseBranchLanded, fetchDefaultBranch, fetchPrBase } from "./github.ts";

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
  const landed = await baseBranchLanded(repo, base, token, defaultBranch);
  const target: BaseTarget = { base, defaultBranch, landed };
  return { deadEnd: isDeadEndBase(target), base, defaultBranch, landed };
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
  /** GitHub's ancestry verdict for `compare/<base>...<head>`; `null` when unknown. */
  compare: (repo: string, base: string, head: string) => Promise<{ status: string } | null>;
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

/** The pending dead-end replay recorded in a PR's audit rows, or `null` when none is open. */
export function pendingDeadEnd(
  rows: readonly { id?: unknown; method?: unknown; outcome?: unknown; detail?: unknown }[],
): { oldBase: string; dispatches: number } | null {
  const own = rows
    .map((r, idx) => ({ r, ord: typeof r.id === "number" ? r.id : idx }))
    .filter(({ r }) => r.method === "base-guard")
    .sort((a, b) => a.ord - b.ord);
  let pending: { oldBase: string; dispatches: number } | null = null;
  for (const { r } of own) {
    if (r.outcome === DEAD_END_INTENT && typeof r.detail === "string" && r.detail) pending = { oldBase: r.detail, dispatches: 0 };
    else if (r.outcome === DEAD_END_RESOLVED) pending = null;
    else if (r.outcome === DEAD_END_REPLAY && pending) pending.dispatches += 1;
  }
  return pending;
}

/** Did the old base land as real ancestry of the default branch (a merge commit / fast-forward)?
 * `compare/<default>...<old-base>` reads `behind`/`identical` exactly when every old-base commit is
 * already in the default branch. Anything else (`ahead`/`diverged` — the squash/rebase case — or an
 * unknown verdict) needs the replay: `rebase --onto` is correct in both cases, so ambiguity is
 * resolved towards replaying rather than towards landing duplicated commits. */
export function oldBaseIsAncestor(cmp: { status: string } | null): boolean {
  return cmp !== null && (cmp.status === "behind" || cmp.status === "identical");
}

/** Does the head still contain the old base's tip? `compare/<old-base>...<head>` reads
 * `ahead`/`identical` exactly when it does — i.e. the replay has not happened. Unknown fails closed. */
export function headContainsOldBase(cmp: { status: string } | null): boolean {
  return cmp === null || cmp.status === "ahead" || cmp.status === "identical";
}

/** The instructions handed to the `senior:rebase` agent for the squash/rebase-merged-base case.
 * Both refs are fetched from the BASE repository through the `nano-base` remote — in a fork PR
 * `origin` is the contributor's fork, which may lack (or hold stale copies of) these branches. */
export function deadEndRebaseBrief(repo: string, oldBase: string, defaultBranch: string): string {
  return (
    "\n\n---\n\n## Dead-end base: replay only this PR's own commits\n\n" +
    `This PR was stacked on '${oldBase}', which has already landed in '${defaultBranch}' by squash or rebase, ` +
    `so its commits are not ancestors of '${defaultBranch}'. The merge loop has retargeted the PR to '${defaultBranch}'. ` +
    `Ignore the conflictStrategy for this attempt and replay ONLY the PR's own commits, fetching both refs from the base repository:\n\n` +
    `    git remote add nano-base https://github.com/${repo}.git 2>/dev/null || git remote set-url nano-base https://github.com/${repo}.git\n` +
    `    git fetch nano-base ${defaultBranch} ${oldBase}\n` +
    `    git rebase --onto nano-base/${defaultBranch} nano-base/${oldBase}\n\n` +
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
): string {
  return (
    `Dead-end base: this PR targets '${oldBase}', which has already merged, so merging it would never reach '${defaultBranch}'. ` +
    `The merge loop tried to fix it automatically but ${failure}. ` +
    `Retarget it (gh pr edit ${prNumber} --repo ${repo} --base ${defaultBranch}) and, if '${oldBase}' was squash- or rebase-merged, ` +
    `replay only this PR's own commits (git rebase --onto <base-remote>/${defaultBranch} <base-remote>/${oldBase}), then reply to retry.`
  );
}

/** The question for a base that merged into a branch OTHER than the default one (e.g. B merged into
 * a still-open A): retargeting to the default branch would drop the unlanded parent's changes, so
 * this is never fixed automatically. */
export function landedElsewhereQuestion(repo: string, prNumber: number, oldBase: string, defaultBranch: string): string {
  return (
    `Dead-end base: this PR targets '${oldBase}', which has already merged — but not into '${defaultBranch}', ` +
    `so its parent changes have not reached '${defaultBranch}' yet. Retargeting it automatically would drop them. ` +
    `Retarget it onto the branch '${oldBase}' merged into (gh pr edit ${prNumber} --repo ${repo} --base <branch>), then reply to retry.`
  );
}

/** Advance a pending dead-end fix one step. Idempotent and re-derived from GitHub on every call, so
 * a redelivery or an unconfirmed replay resumes where it stopped:
 *   1. retarget the PR onto the default branch if it does not target it yet;
 *   2. when the old base is not an ancestor of the default branch and the head still contains the
 *      old base's tip, dispatch the replay (bounded by {@link DEAD_END_REPLAY_MAX});
 *   3. otherwise the fix is done — `rearm` if this call retargeted, else `done`. */
export async function advanceDeadEnd(
  args: { repo: string; prNumber: number; oldBase: string; defaultBranch: string; prBase: string; head: string | null; dispatches: number },
  deps: DeadEndDeps,
): Promise<DeadEndStep> {
  const { repo, prNumber, oldBase, defaultBranch } = args;
  let retargeted = false;
  if (args.prBase !== defaultBranch) {
    let res: "updated" | null;
    try {
      res = await deps.retarget(repo, prNumber, defaultBranch);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { kind: "failed", question: deadEndQuestion(repo, prNumber, oldBase, defaultBranch, `retargeting it to '${defaultBranch}' failed (${msg})`) };
    }
    if (res === null) {
      return { kind: "failed", question: deadEndQuestion(repo, prNumber, oldBase, defaultBranch, "no GitHub transport was available to retarget it") };
    }
    retargeted = true;
  }
  const ancestor = oldBaseIsAncestor(await deps.compare(repo, defaultBranch, oldBase).catch(() => null));
  if (!ancestor) {
    const headCmp = args.head ? await deps.compare(repo, oldBase, args.head).catch(() => null) : null;
    if (headContainsOldBase(headCmp)) {
      if (args.dispatches >= DEAD_END_REPLAY_MAX) {
        return {
          kind: "failed",
          question: deadEndQuestion(repo, prNumber, oldBase, defaultBranch, `${args.dispatches} replay attempt(s) did not remove '${oldBase}''s commits from the head`),
        };
      }
      return { kind: "replay", brief: deadEndRebaseBrief(repo, oldBase, defaultBranch) };
    }
  }
  return retargeted ? { kind: "rearm" } : { kind: "done" };
}
