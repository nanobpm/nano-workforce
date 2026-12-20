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
  landed: "landed" | "open" | "unknown";
}

/** A base is a dead-end when it is **not** the default branch AND has already landed (a merged PR
 * exists from it). Ambiguity (`open` / `unknown`) is deliberately never a dead-end: the guard
 * blocks a merge only on a positive `landed` signal, so a legitimately-stacked PR whose base is
 * still open — or a base with no PR at all — is never wrongly held. A blank base or default is
 * unknown-safe → not a dead-end. */
export function isDeadEndBase(t: BaseTarget): boolean {
  if (!t.base || !t.defaultBranch) return false;
  if (t.base === t.defaultBranch) return false;
  return t.landed === "landed";
}

export interface BaseGuardResult {
  deadEnd: boolean;
  base: string;
  defaultBranch: string;
  landed: "landed" | "open" | "unknown";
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
  const landed = await baseBranchLanded(repo, base, token);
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

/** The outcome of resolving a dead-end base. `retargeted` carries whether the PR's own commits must
 * be replayed onto the default branch; `failed` carries the specific question for the escalation. */
export type DeadEndResolution =
  | { kind: "retargeted"; rebase: boolean; brief: string | null }
  | { kind: "failed"; question: string };

export interface DeadEndDeps {
  /** Retarget the PR's base. Resolves `null` when no transport is usable; throws on a refusal. */
  retarget: (repo: string, number: number, base: string) => Promise<"updated" | null>;
  /** GitHub's ancestry verdict for `compare/<base>...<head>`; `null` when unknown. */
  compare: (repo: string, base: string, head: string) => Promise<{ status: string } | null>;
}

/** Did the old base land as real ancestry of the default branch (a merge commit / fast-forward)?
 * `compare/<default>...<old-base>` reads `behind`/`identical` exactly when every old-base commit is
 * already in the default branch. Anything else (`ahead`/`diverged` — the squash/rebase case — or an
 * unknown verdict) needs the replay: `rebase --onto` is correct in both cases, so ambiguity is
 * resolved towards replaying rather than towards landing duplicated commits. */
export function oldBaseIsAncestor(cmp: { status: string } | null): boolean {
  return cmp !== null && (cmp.status === "behind" || cmp.status === "identical");
}

/** The instructions handed to the `senior:rebase` agent for the squash/rebase-merged-base case. */
export function deadEndRebaseBrief(oldBase: string, defaultBranch: string): string {
  return (
    "\n\n---\n\n## Dead-end base: replay only this PR's own commits\n\n" +
    `This PR was stacked on '${oldBase}', which has already landed in '${defaultBranch}' by squash or rebase, ` +
    `so its commits are not ancestors of '${defaultBranch}'. The merge loop has retargeted the PR to '${defaultBranch}'. ` +
    `Ignore the conflictStrategy for this attempt and replay ONLY the PR's own commits:\n\n` +
    `    git fetch origin ${defaultBranch} ${oldBase}\n` +
    `    git rebase --onto origin/${defaultBranch} origin/${oldBase}\n\n` +
    "Resolve any conflicts, then force-push (with lease) the branch. Do not merge the old base or the default branch into it."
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
    `Dead-end base: this PR targets '${oldBase}', which has already merged into '${defaultBranch}', so merging it would never reach '${defaultBranch}'. ` +
    `The merge loop tried to fix it automatically but ${failure}. ` +
    `Retarget it (gh pr edit ${prNumber} --repo ${repo} --base ${defaultBranch}) and, if '${oldBase}' was squash- or rebase-merged, ` +
    `replay only this PR's own commits (git rebase --onto origin/${defaultBranch} origin/${oldBase}), then reply to retry.`
  );
}

/** Retarget a dead-end PR onto the default branch and decide whether its commits need a replay. */
export async function resolveDeadEndBase(
  repo: string,
  prNumber: number,
  guard: Pick<BaseGuardResult, "base" | "defaultBranch">,
  deps: DeadEndDeps,
): Promise<DeadEndResolution> {
  const { base, defaultBranch } = guard;
  // Read the ancestry BEFORE the retarget: it depends only on the two branches, and a failed read
  // defaults to the replay (safe in both landing modes).
  const cmp = await deps.compare(repo, defaultBranch, base).catch(() => null);
  let res: "updated" | null;
  try {
    res = await deps.retarget(repo, prNumber, defaultBranch);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { kind: "failed", question: deadEndQuestion(repo, prNumber, base, defaultBranch, `retargeting it to '${defaultBranch}' failed (${msg})`) };
  }
  if (res === null) {
    return { kind: "failed", question: deadEndQuestion(repo, prNumber, base, defaultBranch, "no GitHub transport was available to retarget it") };
  }
  const rebase = !oldBaseIsAncestor(cmp);
  return { kind: "retargeted", rebase, brief: rebase ? deadEndRebaseBrief(base, defaultBranch) : null };
}
