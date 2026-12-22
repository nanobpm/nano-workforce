// Cross-repo (fork) PR support for the convergence + merge loops (issue #1441).
//
// A fork PR's head branch lives in the CONTRIBUTOR's repository, not the base repository the loop was
// submitted against. Issue #969 refused such PRs at the door; this module is the ONE canonical place
// that decides how the loops handle them instead:
//
//   • Checkout — the agent workspace clones the HEAD repository (the fork) on the head branch, so the
//     harness's existing branch-based provisioning (`ref == branch.create == head`) checks out and
//     commits on the PR's real head, and `git push origin <head>` lands on the fork's branch.
//   • Pushing fixes — GitHub only lets a base-repo maintainer push to a fork branch when the author
//     allowed it (`maintainerCanModify`). A fork PR without it can't receive the loop's fixes, so it
//     is refused at the door and escalated ("can't push to the contributor's fork") in-loop.
//   • Fork CI — a first-time contributor's workflow runs park in `action_required` until a maintainer
//     approves them; {@link approveForkCiRuns} approves them so the merge loop is not left waiting on
//     CI forever. The poller runs it as an idempotent pass (see `pollForkCiApprovals`).
//
// Every door (`startConvergenceLoop`, Adopt's `assertAdoptableHead`) and the per-round `capture-head`
// task classify through {@link classifyPrHead}, so the three can never drift on what a fork is.
import { repoEnvelopeVars } from "./repoEnvelope.ts";
import { identityOf } from "./unmanagedPrs.ts";

/** The head read every classifier input carries (a subset of `fetchPrHead`'s result). */
export type PrHeadRefs = {
  headRef: string | null;
  headRepo: string | null;
  baseRef?: string | null;
  /** The head repository's default branch. A pushable fork needs it known: the harness refuses a
   * `branch.create` naming the clone's default branch, so an unknown value fails closed. */
  headDefaultBranch?: string | null;
  maintainerCanModify?: boolean;
};

export type PrHeadClass =
  /** Head branch lives in the base repository (or is unreadable): the classic path. */
  | { kind: "same-repo" }
  /** Fork head the loop can push to: clone `headRepo`, push fixes to its branch. */
  | { kind: "fork"; headRepo: string }
  /** Fork head whose author did not allow maintainer edits: the loop can't push its fixes. */
  | { kind: "fork-readonly"; headRepo: string }
  /** Head branch resolved but its repository did not (e.g. the fork was deleted). */
  | { kind: "fork-unresolvable" }
  /** Fork head branch is named like the base branch (`contrib/r:main` → `o/r:main`) or IS the fork's
   * own default branch (`contrib/r:main` → `o/r:release`): the harness's base/default-branch guards
   * would cut a fallback work branch, so commits never reach the PR. */
  | { kind: "fork-same-branch"; headRepo: string };

/** Classify a PR's head against the base `repo` it was submitted on. A `null` read (transport down) is
 * `same-repo`: callers fail open to the loop, whose `capture-head` re-classifies every round. */
export function classifyPrHead(repo: string, refs: PrHeadRefs | null): PrHeadClass {
  if (!refs?.headRef) return { kind: "same-repo" };
  if (!refs.headRepo) return { kind: "fork-unresolvable" };
  if (identityOf(refs.headRepo) === identityOf(repo)) return { kind: "same-repo" };
  if (refs.baseRef && refs.baseRef === refs.headRef) return { kind: "fork-same-branch", headRepo: refs.headRepo };
  if (refs.headDefaultBranch === refs.headRef) return { kind: "fork-same-branch", headRepo: refs.headRepo };
  if (refs.maintainerCanModify !== true) return { kind: "fork-readonly", headRepo: refs.headRepo };
  // Fail closed: without the fork's default branch we cannot rule out the harness's default-branch guard.
  if (!refs.headDefaultBranch) return { kind: "fork-unresolvable" };
  return { kind: "fork", headRepo: refs.headRepo };
}

/** The repository the agent workspace clones and pushes to: the fork for a pushable fork PR, else the
 * base repository. */
export function workspaceRepoFor(repo: string, cls: PrHeadClass): string {
  return cls.kind === "fork" ? cls.headRepo : repo;
}

/** The operator-facing refusal / escalation text for a fork PR the loop cannot serve, or `null` when
 * the loop can serve it. `verb` names the refused action ("adopted", "converged"). */
export function forkRefusal(repo: string, number: number, cls: PrHeadClass, verb: string): string | null {
  if (cls.kind === "fork-unresolvable") {
    return `${repo}#${number} head branch lives in an unresolvable fork (deleted, or its default branch unreadable) — cross-repo (fork) PRs whose head repository can't be resolved cannot be ${verb}`;
  }
  if (cls.kind === "fork-readonly") {
    return `${repo}#${number} head branch lives in ${cls.headRepo}, and its author has not allowed maintainers to edit it — can't push to the contributor's fork, so the PR cannot be ${verb} (ask the author to enable "Allow edits by maintainers")`;
  }
  if (cls.kind === "fork-same-branch") {
    return `${repo}#${number} head branch lives in ${cls.headRepo} under the same name as its base branch or the fork's default branch — the agent workspace can't push a fork head named like either, so the PR cannot be ${verb} (ask the author to open it from a topic branch)`;
  }
  return null;
}

/** Thrown when a stage would provision a workspace for a fork PR it cannot push to. */
export class ForkUnservableError extends Error {
  override name = "ForkUnservableError";
}

/** The repository envelope the merge-stage agents (fix-ci, rebase) run in: an isolated checkout of the
 * PR head branch, cloned from the fork for a pushable fork PR (issue #1441). The ONE derivation shared by
 * the merge-loop seed (`startMerge`) and the in-loop rebuild of a legacy instance that carries no
 * envelope (`pr.rebase-failure`, issue #1700). Throws {@link ForkUnservableError} for a fork the loop
 * can't push to; returns `{}` when the head branch is unresolved. */
export function mergeAgentEnvelopeVars(
  repo: string,
  number: number,
  head: (PrHeadRefs & { baseRef?: string | null }) | null,
  worldSha: string | null = null,
): Record<string, unknown> {
  const headRef = head?.headRef ?? null;
  // `headRef` is also `branch.create` (5th arg) so the harness commits/pushes to the PR head branch
  // instead of cutting a `nano/agent-work/*` fallback (jwulf/c8ctl-plugin-nano#231).
  return repoEnvelopeVars(repo, headRef, head?.baseRef ?? null, worldSha, headRef, mergeAgentCloneRepo(repo, number, head));
}

/** The repository a merge-loop agent clones and pushes to (issue #1441: the fork for a fork PR).
 *  Fails closed (#1441 review): a fork the loop can no longer push to (maintainer edits revoked,
 *  fork deleted, head named like base) throws {@link ForkUnservableError} — never a same-named
 *  BASE-repo branch. Shared by `startMerge` and the #1700 legacy envelope rebuild. */
export function mergeAgentCloneRepo(repo: string, number: number, head: PrHeadRefs | null): string | null {
  const cls = classifyPrHead(repo, head);
  const refusal = forkRefusal(repo, number, cls, "merged");
  if (refusal !== null) throw new ForkUnservableError(refusal);
  return workspaceRepoFor(repo, cls);
}

export type ForkCiDeps = {
  listActionRequired: (repo: string, headSha: string) => Promise<number[] | null>;
  approve: (repo: string, runId: number) => Promise<boolean>;
};

/** Approve every workflow run on the BASE `repo` parked in `action_required` for `headSha` (fork-PR
 * runs execute in the base repository). Idempotent: an already-approved run no longer lists. Returns
 * the approved run ids; one failed approval never stops the others. */
export async function approveForkCiRuns(repo: string, headSha: string, deps: ForkCiDeps): Promise<number[]> {
  const ids = (await deps.listActionRequired(repo, headSha)) ?? [];
  const approved: number[] = [];
  for (const id of ids) {
    try {
      if (await deps.approve(repo, id)) approved.push(id);
    } catch (err) {
      console.warn(`[fork-ci] ${repo} run ${id} approve failed: ${err}`);
    }
  }
  return approved;
}

export type ForkCiPassDeps = ForkCiDeps & {
  readHead: (repo: string, number: number) => Promise<(PrHeadRefs & { headSha: string | null }) | null>;
  /** Drop the PR's cached snapshot after an approval (issue #1606), so no later stage in the pass
   * reuses the pre-approval `ACTION_REQUIRED` rollup if this pass's refresh fails. */
  invalidate?: (repo: string, number: number) => void;
};

/** The PR identities whose fork workflow runs this pass approved (issue #1606). */
export function forkCiApprovedKeys(results: { prKey: string }[]): Set<string> {
  return new Set(results.map((r) => identityOf(r.prKey)));
}

/** Issue #1606: a PR whose fork runs were approved in THIS pass reads its just-approved checks as
 * pending, not failed — a `blocked` verdict on it may be the stale pre-approval `ACTION_REQUIRED`
 * state (e.g. the post-approval snapshot refresh failed), so it must not be routed to fix-ci. The
 * next pass re-reads the PR and routes on the real (post-approval) check state. */
export function holdForForkCiApproval(verdict: string, prKey: string, approved: ReadonlySet<string> | undefined): boolean {
  return verdict === "blocked" && approved !== undefined && approved.has(identityOf(prKey));
}

/** Head-repository classification never changes for a PR, so a same-repo verdict is cached to keep
 * the pass from re-reading every tracked PR's head on every poll (one read per PR per process). */
const sameRepoCache = new Set<string>();

/** Test seam: forget the same-repo cache. */
export function resetForkCiCache(): void {
  sameRepoCache.clear();
}

/** The poller's fork-CI pass: for each tracked PR whose head is a fork, approve its parked workflow
 * runs. Best-effort per PR — a read failure leaves that PR for the next pass. */
export async function pollForkCiApprovals(refs: { repo: string; number: number }[], deps: ForkCiPassDeps): Promise<{ prKey: string; approved: number[] }[]> {
  const out: { prKey: string; approved: number[] }[] = [];
  for (const { repo, number } of refs) {
    const key = identityOf(`${repo}#${number}`);
    if (sameRepoCache.has(key)) continue;
    let head: (PrHeadRefs & { headSha: string | null }) | null;
    try {
      head = await deps.readHead(repo, number);
    } catch (err) {
      console.warn(`[fork-ci] ${repo}#${number} head read: ${err}`);
      continue;
    }
    if (!head) continue;
    const cls = classifyPrHead(repo, head);
    if (cls.kind === "same-repo") {
      sameRepoCache.add(key);
      continue;
    }
    if (!head.headSha) continue;
    try {
      const approved = await approveForkCiRuns(repo, head.headSha, deps);
      if (approved.length > 0) {
        console.log(`[fork-ci] ${repo}#${number}: approved ${approved.length} workflow run(s) awaiting fork approval`);
        out.push({ prKey: `${repo}#${number}`, approved });
        deps.invalidate?.(repo, number);
      }
    } catch (err) {
      console.warn(`[fork-ci] ${repo}#${number} list runs: ${err}`);
    }
  }
  return out;
}
