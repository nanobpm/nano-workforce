// nano-workforce — The unmanaged-PR adoption sweep.
//
// Extracted from app/service.ts (issue #1473): one canonical home per poller pass/area, so
// unrelated changes no longer overlap on a single file. `app/service.ts` keeps only `pollOnce`.

import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { admitWithAutoAcceptPolicyHeld, autoAcceptPolicyLockKey, withKeyLock } from "./autoAccept.ts";
import { readEnv } from "./contracts.ts";
import { clearFollowUpPolicy } from "./followUps.ts";
import { classifyPrHead, forkRefusal } from "./forkPr.ts";
import { fetchPrHead } from "./github.ts";
import { type EscalationOwnership, recordSubmitter } from "./identity.ts";
import { activeStatusesFor } from "./instanceTracking.ts";
import { lookupMissingPr } from "./missingPr.ts";
import { ingestLeaveAnswers, sqlPrReleaseStore } from "./orphanPrSweep.ts";
import { type ParsedPr, parsePr } from "./prParse.ts";
import { prsTracking, submitPr } from "./prSubmit.ts";
import { MAX_ROUNDS, SUBMIT_META_TIMEOUT_MS } from "./serviceConfig.ts";
import { deleteUnmanagedRows, identityOf, scanUnmanagedPrs, type TrackedIndex } from "./unmanagedPrs.ts";


/** The unmanaged-PR scan's view of one repo's tracked PRs (issue #1223): `managed` = a row whose loop
 *  is live (active, not orphaned) or finished-but-kept (`converged` — handed to a human merge);
 *  `known` = ANY row this app ever tracked (abandoned/orphaned → the open PR is `orphaned`). */
/** The process keys an operator cancel committed — the ONE read both the tracked index and the
 *  in-lock automatic-adoption recheck use (issue #1379), so the two admission checks cannot drift. */
async function committedCancellationKeys(data: DataLayer): Promise<Set<string>> {
  return new Set(
    (await data.open().query<{ k: string | null }>(`SELECT process_key AS k FROM run_cancellations WHERE committed = 1`)).map((r) => String(r.k)),
  );
}

export async function unmanagedTrackedIndex(data: DataLayer, repo: string): Promise<TrackedIndex> {
  // Case-insensitive (GitHub repo names are): a loop submitted as `acme/app#42` must index the
  // watched `Acme/App`'s PR, incl. historical mixed-case rows. Keys are `identityOf` form.
  const managed = new Set<string>();
  const known = new Set<string>();
  const want = identityOf(repo);
  // Issue #1379: deliberately removed PRs (a `leave:` release or a committed operator cancel) are
  // never auto-adopted — only an explicit operator re-entry clears that decision.
  // Fold any not-yet-ingested `leave:` answer first, so a pending answer is honoured here too.
  const released = new Set([...(await ingestLeaveAnswers(sqlPrReleaseStore(data.open())))].map(identityOf));
  const cancelled = await committedCancellationKeys(data);
  for (const p of await prsTracking(data).find({})) {
    if (identityOf(p.repo) !== want) continue;
    known.add(identityOf(p.pr_key));
    if (isManagedPrRow(p)) managed.add(identityOf(p.pr_key));
    else if (p.process_key != null && cancelled.has(String(p.process_key))) released.add(identityOf(p.pr_key));
  }
  return { managed, known, released };
}

/** Whether a tracked row has a LIVE loop driving it (issue #1223). Defined POSITIVELY — the derived
 *  status is an in-flight stage of the loop (the manifest's active set) WITH a dispatched instance
 *  (`process_key` set — a keyless active row is a partial enrollment whose `createInstance` failed, so
 *  nothing drives it), or `converged` (parked for merge/approval; needs no live instance). Every other
 *  shape (abandoned, orphaned, failed/cancelled, an unknown status) fails closed to "not managed". */
export function isManagedPrRow(p: { derived_status: string; process_key?: string | null }): boolean {
  if (p.derived_status === "converged") return true;
  return activeStatusesFor("pull_requests").includes(p.derived_status) && p.process_key != null && p.process_key !== "";
}

/** Whether Adopt must NOT (re)start a loop for this tracked row: it is already managed, or it landed.
 *  A locally-`merged` row is only settled when GitHub CONFIRMS the merge (#1223 review): the local
 *  terminal state can disagree with GitHub (the mismatch app/orphanPrSweep.ts handles), and a PR that
 *  is still open must stay adoptable. An unreadable state (`null`) THROWS a retryable error (#1223 review):
 *  treating it as settled would let Adopt (and the auto-adopt scan) drop the unmanaged row with no loop. */
async function adoptionSettled(
  p: { derived_status: string; process_key?: string | null } | null | undefined,
  confirmMerged: () => Promise<boolean | null>,
): Promise<boolean> {
  if (p == null) return false;
  if (isManagedPrRow(p)) return true;
  if (p.derived_status !== "merged") return false;
  const merged = await confirmMerged();
  if (merged == null) throw new Error("could not confirm the PR's merge state on GitHub — retry Adopt later");
  return merged;
}

/** Reads whether GitHub reports the PR merged (`null` = unreadable). Injectable for tests. */
export type AdoptMergedReader = (repo: string, number: number) => Promise<boolean | null>;

/** Bounded state-only read (#1223 review): Adopt is awaited by the poller's auto-adopt, so the merged
 *  confirmation must not run the unbounded, enrichment-heavy `fetchPrState`. A stalled/unreadable
 *  read yields `null`, on which `adoptionSettled` throws a retryable error (the PR stays listed). */
export const defaultAdoptMergedReader: AdoptMergedReader = async (repo, number) => {
  const st = await lookupMissingPr(repo, number, readEnv("GITHUB_TOKEN") ?? "");
  // `not_found`/unknown → `null` (fails closed); only an answered state is a verdict.
  return st === "merged" ? true : st === "open" || st === "closed" ? false : null;
};

/** A locally-`merged` row GitHub reports OPEN is restarted by Adopt; `submitPr` clears `merged_at`, but
 *  the canonical derivation (app/prTrackingReadModel.ts `landedEdge`) ALSO reads `merged` from any
 *  `merges.outcome='merged'` audit — which would keep the fresh loop reading `merged` and let a replayed
 *  Adopt start a second instance (#1223 review). Retag the contradicted audit (kept for history, not
 *  deleted) so the derivation reflects GitHub's truth before the restart. */
export const CONTRADICTED_MERGE_OUTCOME = "merged-contradicted";
async function retireContradictedMergeAudit(data: DataLayer, prKey: string): Promise<void> {
  await data.open().exec("UPDATE merges SET outcome = ? WHERE pr_key = ? AND outcome = 'merged'", [CONTRADICTED_MERGE_OUTCOME, prKey]);
}

/** Adopt an unmanaged open PR (issue #1223): start its convergence loop through the ONE canonical
 *  `submitPr`, then drop its `unmanaged_prs` row once management is established. Serialized per PR on
 *  the SAME auto-accept policy lock `startConvergenceLoop` uses, and inside it:
 *    - an already-managed (live or `converged`) or merged PR is NOT restarted (a replayed Adopt must
 *      not reopen a converged PR or replace its merge intent) — it reports `alreadyRunning`;
 *    - a NEWLY admitted run clears any stale per-run `autoAcceptAfterRounds` override a previous run
 *      left behind (Adopt supplies no opt-in, so the repo default must apply).
 *  `autoMerge` undefined = the global default policy. */
export type AdoptHeadReader = (repo: string, number: number) => Promise<{ headRef: string | null; headRepo: string | null; maintainerCanModify?: boolean } | null>;

/** Deadline for Adopt's fork preflight head read: it is awaited by the poller's auto-adopt, so a
 *  stalled read must abort (leaving the PR listed) rather than block `pollOnce` (#1223 review). */
export const ADOPT_HEAD_TIMEOUT_MS = SUBMIT_META_TIMEOUT_MS;

export const defaultAdoptHeadReader: AdoptHeadReader = (repo, number) =>
  fetchPrHead(repo, number, readEnv("GITHUB_TOKEN") ?? "", { timeoutMs: ADOPT_HEAD_TIMEOUT_MS });

/** Reject a cross-repo (fork) PR the loop cannot serve BEFORE enrollment (issue #1223 review, #1441):
 *  the convergence loop's first task (`capture-head`) refuses such a head, so admitting one would
 *  report success, drop its unmanaged row, and wedge the loop. Classifies through the ONE canonical
 *  `classifyPrHead` capture-head uses: a fork whose author allows maintainer edits is converged (its
 *  workspace clones the fork); a fork without that permission, or whose repository is gone, is
 *  refused. An unreadable PR (`null`) is left to the loop, which classifies it the same way. */
export async function assertAdoptableHead(repo: string, number: number, readHead: AdoptHeadReader, verb = "adopted"): Promise<void> {
  const refusal = forkRefusal(repo, number, classifyPrHead(repo, await readHead(repo, number)), verb);
  if (refusal !== null) throw new Error(refusal);
}

export async function adoptUnmanagedPr(
  data: DataLayer,
  engine: EngineClient,
  requested: ParsedPr,
  autoMerge: boolean | undefined,
  readHead: AdoptHeadReader = defaultAdoptHeadReader,
  readMerged: AdoptMergedReader = defaultAdoptMergedReader,
  /** Issue #1379: `true` for the poller's unattended auto-adoption — it re-checks operator releases
   *  under the enrollment lock (after the head preflight) and never clears a release. */
  automatic = false,
  /** Issue #1189: the admitted caller's ownership, from the operator Adopt door ONLY (the same admission
   *  as every other submit door). The poller's automatic adoption passes none and records no submitter. */
  ownership?: EscalationOwnership,
) {
  // A fork PR the loop can't push to fails BEFORE enrollment and keeps the unmanaged row listed.
  await assertAdoptableHead(requested.repo, requested.number, readHead);
  // The policy lock is keyed on the lowercase identity, so every case variant queues here; resolve the
  // EXISTING tracked identity INSIDE it, so a queued caller sees a row a case-variant caller just
  // admitted and never starts a second loop.
  const want = identityOf(requested.prKey);
  let parsed = requested;
  const result = await withKeyLock(autoAcceptPolicyLockKey(requested.prKey), async () => {
    const existingKey = (await prsTracking(data).find({})).find((p) => identityOf(p.pr_key) === want)?.pr_key;
    parsed = (existingKey && existingKey !== requested.prKey && parsePr(existingKey)) || requested;
    // Issue #1379: a `leave:` answer recorded during the preflight/lock waits still wins (fail the
    // adoption so the caller keeps the unmanaged row listed for a manual Adopt).
    if (automatic && (await ingestLeaveAnswers(sqlPrReleaseStore(data.open()))).has(identityOf(parsed.prKey))) {
      throw new Error(`${parsed.prKey} was released by an operator leave answer; not auto-adopting`);
    }
    const confirm = () => readMerged(parsed.repo, parsed.number);
    const row = await prsTracking(data).get(parsed.prKey);
    // Likewise an operator cancel committed during the waits: never replace a cancelled loop's key.
    if (automatic && row && !isManagedPrRow(row) && row.process_key != null && (await committedCancellationKeys(data)).has(String(row.process_key))) {
      throw new Error(`${parsed.prKey} was cancelled by an operator; not auto-adopting`);
    }
    if (await adoptionSettled(row, confirm)) return { prKey: parsed.prKey, alreadyRunning: true as const };
    // Reaching here with a `merged` row means GitHub confirmed it NOT merged: reconcile the audit too.
    if (row?.derived_status === "merged") await retireContradictedMergeAudit(data, parsed.prKey);
    // `undefined` (not `false`): a fresh adoption inherits the project default (PR #1371 review).
    // The ONE policy resolver (issue #1139), lock already held: Adopt supplies no opt-in, so a newly
    // admitted run clears any stale per-run override (crash-safe), and an adopted live run keeps its own.
    const admitted = await admitWithAutoAcceptPolicyHeld(
      data,
      parsed.prKey,
      undefined,
      () => submitPr(data, engine, parsed, [], MAX_ROUNDS, false, null, false, undefined, autoMerge, null, null, null, null, false, !automatic, ownership),
      (r) => !("alreadyRunning" in r && r.alreadyRunning === true),
    );
    if (!("alreadyRunning" in admitted.result && admitted.result.alreadyRunning === true)) {
      await clearFollowUpPolicy(data, parsed.prKey);
      if (ownership) {
        const r = admitted.result;
        await recordSubmitter(data, { kind: "pr", subjectKey: parsed.prKey, processKey: "processKey" in r ? r.processKey : null }, ownership);
      }
    }
    return admitted.result;
  });
  // Only drop the row once a loop actually owns the PR — never on a no-op submit.
  // Post-submit: a row a fresh loop now owns is managed; a still-`merged` row (submit no-op) is
  // re-confirmed against GitHub so an open PR is never dropped from the list without a loop.
  if (await adoptionSettled(await prsTracking(data).get(parsed.prKey), () => readMerged(parsed.repo, parsed.number))) {
    await deleteUnmanagedRows(data.open(), [parsed.prKey, requested.prKey]);
  }
  return result;
}

/** The orphan-scan poller pass (issue #1223): rate-limited inside `scanUnmanagedPrs`; best-effort. */
export async function pollUnmanagedPrs(data: DataLayer, engine: EngineClient, opts: { force?: boolean; autoAdopt?: boolean } = {}): Promise<void> {
  try {
    await scanUnmanagedPrs({
      force: opts.force,
      autoAdopt: opts.autoAdopt,
      db: data.open(),
      tracked: (repo) => unmanagedTrackedIndex(data, repo),
      adopt: async (prKey, autoMerge) => {
        const parsed = parsePr(prKey);
        if (!parsed) throw new Error(`unparseable PR key ${prKey}`);
        // Issue #1379: automatic — re-checks releases under the enrollment lock and THROWS when a
        // `leave:` answer won, so scanUnmanagedPrs keeps the row listed instead of treating it as adopted.
        return adoptUnmanagedPr(data, engine, parsed, autoMerge, defaultAdoptHeadReader, defaultAdoptMergedReader, true);
      },
    });
  } catch (err) {
    console.error(`[poller] unmanaged-prs: ${err instanceof Error ? err.message : String(err)}`);
  }
}
