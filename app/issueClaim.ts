// Issue assignment as the cross-instance claim (issue #1349).
//
// Several nwf instances — and people working by hand — act on the same repositories. The per-repo lock
// (`app/repoLock.ts`, issue #1290) only coordinates runs inside ONE instance, so GitHub issue assignment
// is the distributed lock: it is visible to every instance and every person. "Us" is the login nwf
// authenticates as, resolved once via the API (never configured).
//
// This module is the ONE canonical implementation: the pure decision ({@link decideClaim}), the release
// rule ({@link shouldRelease}), and the GitHub I/O ({@link githubClaimIo}). The `pr.issue-claim` worker
// is the single step every entry path drives — never a check copied into each operation.

import type { ClosingIssueRef } from "./github.ts";
import { fetchClosingIssues, fetchViewerLogin, ISSUE_BODY_TIMEOUT_MS, runGh, sameGithubLogin, useGh } from "./github.ts";
import { githubFetch } from "./githubTransient.ts";

/** Default bound on one "wait" answer to the issue-claim lock warning (feature.bpmn `claim-wait`
 *  boundary). Seeded as `claimWaitTimeout`; the BPMN FEEL fallback mirrors it. */
export const CLAIM_WAIT_TIMEOUT = "PT6H";

/** What the claim step decided for one issue. */
export type ClaimOutcome =
  /** The issue was unassigned (or a take-over was asked for) and we added ourselves. */
  | "claimed"
  /** We are already an assignee (a retry or re-dispatch) — idempotent continue. */
  | "ours"
  /** Assigned only to other logins — the run must escalate with the lock warning. */
  | "held"
  /** The claim could not be evaluated (no issue, no credentials, a GitHub read failed). The run
   *  continues: the claim is a cross-instance courtesy lock, and a GitHub blip must never wedge a run
   *  that the in-instance repo lock already protects. */
  | "unknown";

/** Pure: the claim decision for an issue's current assignees. `takeover` (the lock-warning
 *  escalation's "take over" answer) claims even when other logins hold it — adding us, never removing
 *  them. Logins compare case-insensitively (GitHub logins are case-insensitive). */
export function decideClaim(assignees: readonly string[], self: string, takeover = false): "claim" | "ours" | "held" {
  if (assignees.some((a) => sameGithubLogin(a, self))) return "ours";
  if (assignees.length === 0 || takeover) return "claim";
  return "held";
}

/** Pure: release only an assignment WE added (`claimedByUs`), and only while we still hold it. Another
 *  user's assignment is never touched — the remove call names only our login. */
export function shouldRelease(assignees: readonly string[] | null, self: string | null, claimedByUs: boolean): boolean {
  if (!claimedByUs || !self || assignees === null) return false;
  return assignees.some((a) => sameGithubLogin(a, self));
}

/** Pure: the human-readable holder list carried to the lock-warning escalation (a scalar — it crosses
 *  the process as a plain string). */
export function formatHolders(assignees: readonly string[]): string {
  return assignees.map((a) => `@${a}`).join(", ");
}

/** The GitHub I/O the claim step needs. Every read returns `null` on any failure (unknown); a write
 *  returns whether it succeeded. Injected so the worker is unit-testable without a network. */
export interface ClaimIo {
  viewerLogin(): Promise<string | null>;
  assignees(repo: string, issueNumber: number): Promise<string[] | null>;
  addAssignee(repo: string, issueNumber: number, login: string): Promise<boolean>;
  removeAssignee(repo: string, issueNumber: number, login: string): Promise<boolean>;
  /** The issues a PR closes on merge (issue #1667: the PR-target claim checks them too); `null` on failure. */
  closingIssues?(repo: string, prNumber: number): Promise<ClosingIssueRef[] | null>;
}

const loginsOf = (j: unknown): string[] | null => {
  if (j === null || typeof j !== "object" || !("assignees" in j) || !Array.isArray(j.assignees)) return null;
  return j.assignees.flatMap((a: unknown) => (a !== null && typeof a === "object" && "login" in a && typeof a.login === "string" ? [a.login] : []));
};

let cachedViewer: string | null = null;

/** Test seam: forget the resolved viewer login. */
export function resetViewerLoginCache(): void {
  cachedViewer = null;
}

/** The production {@link ClaimIo} over the ONE GitHub transport (`gh` or token `fetch`, chosen by
 *  `NANO_PR_GITHUB_TRANSPORT`). Every call carries a `github.issue-claim-*` site for quota attribution
 *  (issue #1345). */
export function githubClaimIo(token: string = process.env.GITHUB_TOKEN ?? "", timeoutMs: number = ISSUE_BODY_TIMEOUT_MS): ClaimIo {
  const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" };
  return {
    async viewerLogin() {
      if (cachedViewer) return cachedViewer;
      // The ONE viewer resolver (PR #1669 review): GraphQL `viewer` first, so a GitHub App installation
      // token (which REST `/user` rejects) still resolves; logins then compare via `sameGithubLogin`.
      try {
        const login = (await fetchViewerLogin(token)).trim();
        if (login === "") return null;
        cachedViewer = login;
        return cachedViewer;
      } catch {
        return null;
      }
    },
    async assignees(repo, issueNumber) {
      try {
        if (await useGh()) {
          return loginsOf(JSON.parse(await runGh(["api", `repos/${repo}/issues/${issueNumber}`], { site: "github.issue-claim-read", timeoutMs })));
        }
        if (!token) return null;
        const r = await githubFetch(`https://api.github.com/repos/${repo}/issues/${issueNumber}`, { site: "github.issue-claim-read", headers, signal: AbortSignal.timeout(timeoutMs) });
        if (!r.ok) return null;
        return loginsOf(await r.json());
      } catch {
        return null;
      }
    },
    async addAssignee(repo, issueNumber, login) {
      return await writeAssignee("POST", repo, issueNumber, login);
    },
    async removeAssignee(repo, issueNumber, login) {
      return await writeAssignee("DELETE", repo, issueNumber, login);
    },
    async closingIssues(repo, prNumber) {
      return await fetchClosingIssues(repo, prNumber, token, timeoutMs);
    },
  };

  async function writeAssignee(method: "POST" | "DELETE", repo: string, issueNumber: number, login: string): Promise<boolean> {
    const site = method === "POST" ? "github.issue-claim-assign" : "github.issue-claim-release";
    try {
      if (await useGh()) {
        const out = await runGh(["api", "-X", method, `repos/${repo}/issues/${issueNumber}/assignees`, "-f", `assignees[]=${login}`], { site, timeoutMs });
        return assigneeWriteLanded(method, JSON.parse(out), login);
      }
      if (!token) return false;
      const r = await githubFetch(`https://api.github.com/repos/${repo}/issues/${issueNumber}/assignees`, {
        site,
        method,
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ assignees: [login] }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!r.ok) return false;
      return assigneeWriteLanded(method, await r.json(), login);
    } catch {
      return false;
    }
  }
}

/** GitHub silently ignores an assignee change it is not allowed to make and still answers 2xx (PR #1669
 *  review), so a write only counts when the RETURNED issue shows it: our login present after a POST,
 *  absent after a DELETE. An unreadable response is never a success. */
export function assigneeWriteLanded(method: "POST" | "DELETE", response: unknown, login: string): boolean {
  const logins = loginsOf(response);
  if (logins === null) return false;
  const present = logins.some((a) => sameGithubLogin(a, login));
  return method === "POST" ? present : !present;
}

/** The durable record of which run added which assignment (`issue_claims`, migration 240). Ownership is
 *  written BEFORE the GitHub assignment, so it survives a lost job completion (a replay recovers it) and
 *  a pre-existing assignment — with no row for this run — is never treated as run-owned. */
export type ClaimLedgerState = "claiming" | "held" | "release_pending" | "released" | "retained";
export interface ClaimLedger {
  /** Whether `runKey` recorded adding the assignment and has not released it. */
  owns(runKey: string, repo: string, issueNumber: number): Promise<boolean>;
  /** The run's ledger state for the issue (`null` when it has no row). */
  state(runKey: string, repo: string, issueNumber: number): Promise<ClaimLedgerState | null>;
  /** Record `state`; with `instance`, also record the owning process instance (the acquirer). */
  mark(runKey: string, repo: string, issueNumber: number, state: ClaimLedgerState, instance?: string, priorHolders?: string[], login?: string): Promise<void>;
  /** The login that acquired the row (recorded with `claiming`), or `null` when unrecorded (issue #1687):
   *  release removes only THAT login's assignment, never whichever login the app runs as now. */
  claimLogin(runKey: string, repo: string, issueNumber: number): Promise<string | null>;
  /** The assignee set read BEFORE this run's acquisition write (recorded with `claiming`), or `null`
   *  when unrecorded. A replayed take-over yields to any login outside it (PR #1669 review). */
  priorHolders(runKey: string, repo: string, issueNumber: number): Promise<string[] | null>;
  /** The process instance that last acquired the row (`null` when unrecorded). A run key (`featureKey`)
   *  is reused by a replacement run, so this — not the run key — tells a stale job from the owner. */
  instance(runKey: string, repo: string, issueNumber: number): Promise<string | null>;
  /** The run's CURRENT process instance (`null` when unknown). An acquiring job from any other instance
   *  is stale (a cancelled run's delayed job) and must never take or re-own the claim. */
  currentInstance?(runKey: string): Promise<string | null>;
  /** The run's CURRENT launch generation (`null` when unknown), persisted BEFORE its instance is created
   *  and seeded into it. It fences the pre-binding window, where `currentInstance` is still `null`. */
  currentLaunch?(runKey: string): Promise<string | null>;
  /** The run's CURRENT launch generation AND process instance, read in ONE statement (PR #1669 review):
   *  two separate reads can straddle a reseed (L1 then a cleared instance) and pass a stale job. */
  currentRun?(runKey: string): Promise<{ launch: string | null; instance: string | null } | null>;
}

/** Where a claim lives in the ledger: both or neither are given. */
export interface ClaimRef {
  ledger: ClaimLedger;
  runKey: string;
  /** The acting job's process instance key; recorded on acquisition, checked on release. */
  instance?: string;
  /** The acting job's launch generation (the run's seeded `launchedAt`); checked on acquisition. */
  launch?: string;
  /** A claim-gate caller (PR #1792 review): a TRACKED row with neither a bound instance nor a launch
   *  generation is a relaunch window in which a cancelled caller's delayed job is indistinguishable from
   *  the replacement's, so the canonical fence FAILS such a job (retryable) instead of letting it acquire. */
  requireBound?: boolean;
  /** Whether the acting claim ATTEMPT is still live (issue #2017): a claim-gate job's own gate instance.
   *  A step that skips terminates its sibling gates and releases at once, so a sibling's job delayed
   *  before (or between) its reads must never write after that release; a Retry runs a fresh gate. */
  attemptLive?: () => Promise<boolean>;
}

/** The result of one claim evaluation. */
export interface ClaimResult {
  outcome: ClaimOutcome;
  /** The other logins holding the issue (for the lock warning); empty unless `held`. */
  holders: string[];
  /** Whether WE added our assignment during this run (sticky across re-checks). */
  claimedByUs: boolean;
  /** For a PR-target hold caused by a closing issue (issue #1667): that issue (`owner/repo#N`), so the
   *  lock warning names the actual claim instead of implying the PR itself is assigned. */
  blocker?: string;
}

/** Evaluate (and, when free or on take-over, take) the claim on `repo#issueNumber`. `claimedByUs` is the
 *  run's prior record, kept sticky so a later `ours` re-check never forgets that we added it; with a
 *  `ref`, the durable ledger is consulted too (a replayed job whose completion was lost).
 *
 *  Assignment is not an atomic compare-and-set, so a successful POST alone cannot establish exclusive
 *  ownership: two instances can both read an empty list and both assign. After assigning we RE-READ and
 *  yield whenever another login appeared that was not there before our write — whichever instance's
 *  re-read sees the other backs out, so at most one proceeds (both yielding is safe: each escalates). */
const claimLocks = new Map<string, Promise<unknown>>();

/** Serialise every claim acquisition and release on one issue inside this instance (PR #1669 review):
 *  a release that awaited GitHub reads must never interleave with a replacement run's acquisition on
 *  the shared ledger row. Cross-instance exclusion is GitHub's job; this closes the in-process race. */
export async function withClaimLock<T>(repo: string, issueNumber: number, fn: () => Promise<T>): Promise<T> {
  const key = `${repo.toLowerCase()}#${issueNumber}`;
  const prev = claimLocks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  claimLocks.set(key, tail);
  try {
    return await run;
  } finally {
    if (claimLocks.get(key) === tail) claimLocks.delete(key);
  }
}

export async function claimIssue(
  io: ClaimIo,
  repo: string,
  issueNumber: number,
  opts: { takeover?: boolean; claimedByUs?: boolean; ref?: ClaimRef } = {},
): Promise<ClaimResult> {
  return await withClaimLock(repo, issueNumber, () => claimIssueUnlocked(io, repo, issueNumber, opts));
}

/** Whether `ref`'s job belongs to a cancelled/replaced launch. The launch generation is persisted before
 *  the replacement instance exists, so it also fences the window where the run's `process_key` is still
 *  unbound (PR #1669 review): there, a job without the current launch token is never trusted. */
/** The keyless relaunch-window fence (PR #1792 review): retryable, but a caller that already WROTE must
 *  withdraw first, so it is a distinct type `withdrawIfStale` can recognise. */
export class UnboundCallerError extends Error {
  constructor(runKey: string) {
    super(`issue.claim: caller run ${runKey} has no bound instance yet; retrying the claim once the relaunched run binds`);
    this.name = "UnboundCallerError";
  }
}

async function isStaleAcquirer(ref: ClaimRef, opts: { launchOnly?: boolean } = {}): Promise<boolean> {
  if (!opts.launchOnly && ref.attemptLive && !(await ref.attemptLive())) return true;
  let launch: string | null;
  let current: string | null;
  if (ref.ledger.currentRun) {
    // One consistent snapshot of (launch, instance): never two reads a reseed can land between.
    const run = await ref.ledger.currentRun(ref.runKey);
    launch = run?.launch ?? null;
    current = run?.instance ?? null;
    if (ref.requireBound && run && launch === null && current === null) {
      throw new UnboundCallerError(ref.runKey);
    }
  } else {
    launch = ref.ledger.currentLaunch ? await ref.ledger.currentLaunch(ref.runKey) : null;
    current = ref.instance && ref.ledger.currentInstance ? await ref.ledger.currentInstance(ref.runKey) : null;
  }
  if (launch !== null && ref.launch !== undefined && ref.launch !== launch) return true;
  if (!ref.instance || !(ref.ledger.currentRun || ref.ledger.currentInstance)) return false;
  if (current !== null) return current !== ref.instance;
  // Pre-binding: only a job proven to carry the current launch generation may acquire.
  return launch !== null && ref.launch !== launch;
}

async function claimIssueUnlocked(
  io: ClaimIo,
  repo: string,
  issueNumber: number,
  opts: { takeover?: boolean; claimedByUs?: boolean; ref?: ClaimRef },
): Promise<ClaimResult> {
  const ref = opts.ref;
  // A delayed job from a cancelled/replaced instance must never assign or re-own the row (PR #1669
  // review): validated under the claim lock, before any read or write. A replacement whose instance IS
  // the current one takes ownership normally.
  if (ref && (await isStaleAcquirer(ref))) return { outcome: "unknown", holders: [], claimedByUs: false };
  const ledgerState = ref ? await ref.ledger.state(ref.runKey, repo, issueNumber) : null;
  // With a ledger row, the ledger is authoritative (PR #1669 review): a durable `released`/`retained` row
  // must never be re-owned through the process's sticky `claimedByUs` — a later assignment of our login
  // was made by someone else. Only a fresh acquisition below re-establishes ownership.
  const ledgerOwns = ledgerState === "claiming" || ledgerState === "held" || ledgerState === "release_pending";
  let prior = ledgerState !== null ? ledgerOwns : opts.claimedByUs === true;
  const self = await io.viewerLogin();
  if (!self) return { outcome: "unknown", holders: [], claimedByUs: prior };
  // The row records ownership for the login that acquired it (issue #1687). After a credential change
  // the current viewer is a different login: refuse to treat the old login's row as ours, untouched.
  if (ref && ledgerOwns) {
    const owner = await ref.ledger.claimLogin(ref.runKey, repo, issueNumber);
    if (owner !== null && !sameGithubLogin(owner, self)) return { outcome: "unknown", holders: [], claimedByUs: true };
  }
  const assignees = await io.assignees(repo, issueNumber);
  if (assignees === null) return { outcome: "unknown", holders: [], claimedByUs: prior };
  // A previously acquired assignment that has disappeared is LOST (issue #1687): settle the row so a
  // later manual assignment of our login is never treated as run-owned and removed on release.
  if (ref && (ledgerState === "held" || ledgerState === "release_pending") && !assignees.some((a) => sameGithubLogin(a, self))) {
    await ref.ledger.mark(ref.runKey, repo, issueNumber, "released");
    prior = false;
  }
  const others = assignees.filter((a) => !sameGithubLogin(a, self));
  const decision = decideClaim(assignees, self, opts.takeover === true);
  if (decision === "ours" && ref && (ledgerState === "release_pending" || (ledgerState === "claiming" && others.length > 0 && opts.takeover !== true))) {
    // Never promote an unfinished state straight to `held` (PR #1669 review). `release_pending`: our
    // earlier withdrawal failed — retry it. `claiming` with other logins present: the write was never
    // verified, and (without a take-over) the issue was free before our write, so every other login is
    // a contender we must yield to.
    const removed = await io.removeAssignee(repo, issueNumber, self);
    await ref.ledger.mark(ref.runKey, repo, issueNumber, removed ? "released" : "release_pending");
    if (!removed) return { outcome: "held", holders: others, claimedByUs: true };
    // An authorised take-over continues into a fresh acquisition (PR #1669 review); otherwise yield.
    if (others.length > 0 && opts.takeover !== true) return { outcome: "held", holders: others, claimedByUs: false };
    // The contention is gone (or a take-over was authorised) and our withdrawal landed: evaluate afresh.
    return await claimIssueUnlocked(io, repo, issueNumber, { ...opts, claimedByUs: false });
  }
  if (decision === "ours" && ref && ledgerState === "claiming" && opts.takeover === true && others.length > 0) {
    // A replayed take-over whose write was never verified (PR #1669 review): apply the same new-contender
    // check the post-write path does, against the holder set persisted with the acquisition intent. An
    // unrecorded set fails closed — every other login is then treated as a contender.
    const recorded = await ref.ledger.priorHolders(ref.runKey, repo, issueNumber);
    const before = new Set((recorded ?? []).map((a) => a.toLowerCase()));
    const contenders = others.filter((a) => !before.has(a.toLowerCase()));
    if (contenders.length > 0) {
      const removed = await io.removeAssignee(repo, issueNumber, self);
      await ref.ledger.mark(ref.runKey, repo, issueNumber, removed ? "released" : "release_pending");
      return { outcome: "held", holders: contenders, claimedByUs: !removed };
    }
  }
  if (decision === "ours") {
    // Revalidate the launch before re-committing ownership (PR #1669 review): the assignee read above
    // may have straddled a reseed, and a stale job must never re-own the row for a cancelled launch.
    // Only an assignment we own is withdrawn; one we don't own is left untouched.
    if (ref && prior) {
      // A dead ATTEMPT re-reading an assignment the run already held (PR #2049 review) never withdraws it:
      // this attempt did not add it, and a shared target's one assignment may back a sibling's work. The
      // skip's own release (serialised under this lock) hands back a releasable one; the run-ended
      // reconcile settles the rest. Only a stale LAUNCH withdraws what the run holds.
      if (ref.attemptLive && !(await ref.attemptLive())) return { outcome: "unknown", holders: [], claimedByUs: prior };
      const stale = await withdrawIfStale(io, repo, issueNumber, self, ref, { launchOnly: true });
      if (stale) return stale;
    } else if (ref && (await isStaleAcquirer(ref))) return { outcome: "unknown", holders: [], claimedByUs: false };
    if (prior && ref) await ref.ledger.mark(ref.runKey, repo, issueNumber, "held", ref.instance);
    return { outcome: "ours", holders: [], claimedByUs: prior };
  }
  if (decision === "held") {
    // Our login is absent and we will not write: an unverified `claiming` row owns nothing (issue #1687).
    if (ref && prior) await ref.ledger.mark(ref.runKey, repo, issueNumber, "released");
    return { outcome: "held", holders: assignees, claimedByUs: ref ? false : prior };
  }
  // Re-fence right before the write (PR #1669 review): a reseed can land while the reads above await
  // GitHub, and a stale job must never assign the issue on a replacement's behalf.
  // Nothing is written to the shared ledger row: it may already belong to the replacement.
  if (ref && (await isStaleAcquirer(ref))) return { outcome: "unknown", holders: [], claimedByUs: false };
  // Record the intent BEFORE the write: if the POST lands but this job's completion is lost, the replay
  // (and the poller's release of an ended run) still knows this run added the assignment.
  // A replayed `claiming` attempt keeps the holder set persisted BEFORE its original write (issue #1687):
  // a contender that arrived since must fail the post-write check, never be absorbed as a prior holder.
  const recorded = ref && ledgerState === "claiming" ? await ref.ledger.priorHolders(ref.runKey, repo, issueNumber) : null;
  const preWrite = recorded ?? assignees;
  if (ref) await ref.ledger.mark(ref.runKey, repo, issueNumber, "claiming", ref.instance, preWrite, self);
  // A write that GitHub CONFIRMS did not apply (a readable list without our login) owns nothing (PR #1669
  // review): clear ownership so teardown never removes an assignment a person makes later. Only an
  // ambiguous failure (the confirming read is unreadable) keeps `claiming` for recovery.
  // When that confirmed list names any other login, the issue is HELD by them (PR #1669 review) — never
  // `unknown`, which would let implementation proceed under confirmed contention.
  const notApplied = async (confirmed: readonly string[]): Promise<ClaimResult> => {
    if (ref) await ref.ledger.mark(ref.runKey, repo, issueNumber, "released");
    if (confirmed.length > 0) return { outcome: "held", holders: [...confirmed], claimedByUs: false };
    return { outcome: "unknown", holders: [], claimedByUs: false };
  };
  const posted = await io.addAssignee(repo, issueNumber, self);
  // A reseed that landed DURING the write: withdraw what we just added rather than hold it for a
  // cancelled launch while the replacement waits on it.
  const stale = await withdrawIfStale(io, repo, issueNumber, self, ref);
  if (stale) return stale;
  const before = new Set(preWrite.map((a) => a.toLowerCase()));
  const after = await io.assignees(repo, issueNumber);
  // An unreadable verification must never certify the claim (PR #1669 review): leave the ledger
  // `claiming` so a replay re-verifies, and report `unknown` (fail-open: ambiguous ownership kept).
  if (after === null) return { outcome: "unknown", holders: [], claimedByUs: posted ? true : prior || !!ref };
  // A readable list without our login confirms the write did not apply — whatever the POST reported.
  if (!after.some((a) => sameGithubLogin(a, self))) return await notApplied(after);
  // Every readable confirming list showing our login runs the contender check — including one after a
  // POST whose acknowledgement was lost (PR #1669 review): the write landed, so a new competing
  // assignee must still make us withdraw rather than proceed alongside it.
  const contenders = after.filter((a) => !sameGithubLogin(a, self) && !before.has(a.toLowerCase()));
  if (contenders.length > 0) {
    const removed = await io.removeAssignee(repo, issueNumber, self);
    if (ref) await ref.ledger.mark(ref.runKey, repo, issueNumber, removed ? "released" : "release_pending");
    return { outcome: "held", holders: contenders, claimedByUs: !removed };
  }
  // Revalidate after the verification read (PR #1669 review): a reseed landing while it awaited GitHub
  // must not let this stale job commit `held` for a cancelled launch. Re-fenced immediately before the
  // commit so no await separates the check from the ownership write.
  const staleAfterVerify = await withdrawIfStale(io, repo, issueNumber, self, ref);
  if (staleAfterVerify) return staleAfterVerify;
  if (ref) await ref.ledger.mark(ref.runKey, repo, issueNumber, "held", ref.instance);
  return { outcome: "claimed", holders: [], claimedByUs: true };
}

/** A reseeded (stale) acquirer withdraws the assignment it may have added and never commits ownership.
 *  Returns the stale result, or `null` when the job still owns the current launch. */
async function withdrawIfStale(
  io: ClaimIo,
  repo: string,
  issueNumber: number,
  self: string,
  ref: ClaimRef | undefined,
  fence: { launchOnly?: boolean } = {},
): Promise<ClaimResult | null> {
  if (!ref) return null;
  // A binding cleared mid-write (PR #1792 review) must not skip cleanup: withdraw and settle, THEN fail.
  let unbound: UnboundCallerError | null = null;
  try {
    if (!(await isStaleAcquirer(ref, fence))) return null;
  } catch (err) {
    if (!(err instanceof UnboundCallerError)) throw err;
    unbound = err;
  }
  const removed = await io.removeAssignee(repo, issueNumber, self);
  // Settle the row only while it is still OURS (the replacement may have re-owned it since).
  if ((await ref.ledger.instance(ref.runKey, repo, issueNumber)) === (ref.instance ?? null)) {
    await ref.ledger.mark(ref.runKey, repo, issueNumber, removed ? "released" : "release_pending");
  }
  if (unbound) throw unbound;
  return { outcome: "unknown", holders: [], claimedByUs: !removed };
}

/** Remove OUR assignment from `repo#issueNumber` iff we added it and still hold it. Returns whether the
 *  claim is settled (removed, or nothing of ours left to remove). Never removes another login. With a
 *  `ref`, ownership is also read from the ledger, and an unsettled release is recorded
 *  `release_pending` so the poller retries it until removal is confirmed. */
export async function releaseIssueClaim(
  io: ClaimIo,
  repo: string,
  issueNumber: number,
  claimedByUs: boolean,
  ref?: ClaimRef,
  /** Re-validated INSIDE the claim lock before any read or write; `false` skips the release untouched
   *  (a stale poller snapshot whose row a replacement run has since taken over). */
  guard?: () => Promise<boolean>,
): Promise<boolean> {
  return await withClaimLock(repo, issueNumber, async () => {
    if (guard && !(await guard())) return false;
    // A stale job from a replaced instance never releases (PR #1669 review): the run key is reused by a
    // replacement run, so ownership is the recorded acquiring instance, checked under the claim lock.
    if (ref?.instance) {
      const owner = await ref.ledger.instance(ref.runKey, repo, issueNumber);
      // Settled for THIS instance: nothing of its own is left; the row and assignment are untouched.
      if (owner !== null && owner !== ref.instance) return true;
    }
    return await releaseUnlocked(io, repo, issueNumber, claimedByUs, ref);
  });
}

async function releaseUnlocked(io: ClaimIo, repo: string, issueNumber: number, claimedByUs: boolean, ref?: ClaimRef): Promise<boolean> {
  // A durable `released`/`retained` row is authoritative (PR #1669 review): a redelivered release job still carries
  // the sticky `claimedByUs`, and must never remove an assignment someone made after our release.
  // `retained` is settled the same way: terminal reconciliation kept the assignment as the delivery
  // record, so an in-flight release must neither remove it nor overwrite the row.
  if (ref) {
    const settledState = await ref.ledger.state(ref.runKey, repo, issueNumber);
    if (settledState === "released" || settledState === "retained") return true;
  }
  const owned = claimedByUs || (ref ? await ref.ledger.owns(ref.runKey, repo, issueNumber) : false);
  if (!owned) return false;
  // Release only the login that acquired the claim (issue #1687), never a different current viewer's.
  const recordedLogin = ref ? await ref.ledger.claimLogin(ref.runKey, repo, issueNumber) : null;
  const self = recordedLogin ?? (await io.viewerLogin());
  const assignees = self ? await io.assignees(repo, issueNumber) : null;
  let settled: boolean;
  if (!self || assignees === null) settled = false;
  else if (!shouldRelease(assignees, self, true)) settled = true;
  else settled = await io.removeAssignee(repo, issueNumber, self);
  if (ref) await ref.ledger.mark(ref.runKey, repo, issueNumber, settled ? "released" : "release_pending");
  return settled;
}

/** The PR-target claim (issue #1667): the convergence entry claims the PR itself — GitHub's issue
 *  assignee API covers PRs, so the SAME {@link claimIssue} acquisition and ledger apply, keyed by the PR
 *  number under the loop's `prKey` — after checking the issues the PR closes. A closing issue assigned
 *  only to other logins makes the PR `held` (the same lock warning) before we assign anything; a
 *  take-over claims the PR regardless (the closing issues are never written — they belong to whichever
 *  run claimed them). An unreadable closing-issue list is not a hold: the PR claim still decides. */
export async function claimPr(
  io: ClaimIo,
  repo: string,
  prNumber: number,
  opts: { takeover?: boolean; claimedByUs?: boolean; ref?: ClaimRef } = {},
): Promise<ClaimResult> {
  if (opts.takeover !== true && io.closingIssues) {
    const closing = await io.closingIssues(repo, prNumber);
    const self = closing && closing.length > 0 ? await io.viewerLogin() : null;
    if (closing && self) {
      // Issue #1787: assignees ride the closingIssuesReferences query; any ref without them is read
      // concurrently (never one after another), and the FIRST held issue in reference order blocks.
      const lists = await Promise.all(closing.map((c) => (c.assignees ? Promise.resolve(c.assignees) : io.assignees(c.repo, c.number))));
      for (const [i, c] of closing.entries()) {
        const assignees = lists[i] ?? null;
        if (assignees !== null && decideClaim(assignees, self) === "held") {
          return { outcome: "held", holders: assignees, claimedByUs: opts.claimedByUs === true, blocker: `${c.repo}#${c.number}` };
        }
      }
    }
  }
  return await claimIssue(io, repo, prNumber, opts);
}
