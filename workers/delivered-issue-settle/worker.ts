// pr.delivered-issue-settle — settle an issue left open after its feature run delivered (issue #1511).
//
// Entered after the scope classifier judged the delivery, and again after an operator answered the
// `issue-open-after-delivery` escalation. An operator answer wins; otherwise a classifier "complete"
// closes the issue with an evidence comment linking the PRs, and so does a remainder whose every item has a
// verified follow-up issue (#2111). Anything else records the escalation
// question on the run and reports `issueSettled = false`, parking the run on the human task.

import type { AppJobHandler } from "@nanobpm/urban";
import type { DeferredObserverDb } from "../../app/deferredFollowUp.ts";
import { closeDeliveredIssue, DeliveredIssueUnreadableError, decideSettle, deliveryPredatesReopen, isIssueStillOpen, issueOpenAfterDeliveryQuestion, ledgerFollowUpRefs, lookupSettleTarget, markIssueSettleDone, noteRemainingScope, parseRemainingItems, readableRest, settleEscalationJobKey, settleRunStillOwnsQueued, splitDeliveredPrs, uncoveredItemsNote, verifyRemainingItems } from "../../app/deliveredIssue.ts";
import type { Rest } from "../../app/deliveryPrecheck.ts";
import { recordFeatureEscalation, withFeatureLaunchLock } from "../../app/feature.ts";
import { captureFrictionFromJob } from "../../app/friction.ts";
import { githubRest } from "../../app/github.ts";
import { classifyGithubError, retryingGithubWorker } from "../../app/githubTransient.ts";
import type { WorkerInputs, WorkerOutputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["pr.delivered-issue-settle"];
type Out = WorkerOutputs["pr.delivered-issue-settle"];

export interface SettleDeps {
  rest: Rest;
  /** Issue #2028: the app DB whose Deferred row a close (or an observed-closed read) marks closed (absent in pure unit tests). */
  deferredDb?: DeferredObserverDb;
  recordQuestion: (question: string) => Promise<void>;
  /** The follow-up issues the run's ledger recorded for the delivered PRs (none when absent). */
  ledgerFollowUps?: (prUrls: readonly string[]) => readonly string[];
  /** Does the originating run incarnation still own the feature? A re-dispatched successor owns the
   *  remaining scope, so an automated (classifier) close is skipped once it lost ownership. */
  stillOwns: () => Promise<boolean>;
  /** Serialises the ownership check AND the GitHub writes against `startFeature` re-seeding the feature
   *  (the feature launch lock), so a successor cannot take over between the check and the close. */
  serialize?: <T>(fn: () => Promise<T>) => Promise<T>;
}

/** The settle step over injected seams (unit-testable). */
export async function runDeliveredIssueSettle(
  seams: SettleDeps,
  v: { repo: string; issueNumber: number; deliveredPrs?: string | null; issueDeliveryComplete?: unknown; issueDeliveryReason?: string | null; issueRemainingItems?: unknown; issueOpenResolution?: string | null; issueOpenNote?: string | null },
): Promise<Out> {
  const deps: SettleDeps = { ...seams, rest: readableRest(seams.rest) };
  const serialize = deps.serialize ?? (<T>(fn: () => Promise<T>) => fn());
  // The permanent-failure fallback runs INSIDE the same lock as the ownership check and the writes:
  // released first, a queued `startFeature` could re-seed the feature and this stale settlement would
  // then raise a human task it no longer owns.
  return serialize(async () => {
    const action = decideSettle({ complete: v.issueDeliveryComplete, remainingItems: parseRemainingItems(v.issueRemainingItems), resolution: v.issueOpenResolution, note: v.issueOpenNote });
    // The ownership check runs OUTSIDE the failure fallback (a database error propagates and retries the
    // job, never becomes a human task), but inside the lock. Only an AUTOMATED settlement is fenced: an
    // operator's answer is a human decision on the issue itself. A superseded incarnation does nothing.
    if (action.kind === "escalate" || action.kind === "follow-ups" || (action.kind === "close" && action.by === "classifier")) {
      if (!(await deps.stillOwns())) return { issueSettled: true };
    }
    try {
      return await settleUnderLock(deps, v, action);
    } catch (err) {
      // Transient: throw so the job retries. Permanent (e.g. no permission to close): hand the operator
      // the same decision, with the failure, instead of parking on an incident.
      if (isRetryableSettleError(err)) throw err;
      const failure = classifyGithubError(err);
      const question = issueOpenAfterDeliveryQuestion(`${v.repo}#${v.issueNumber}`, splitDeliveredPrs(v.deliveredPrs));
      await deps.recordQuestion(`${question} (The app could not settle it itself: ${failure.detail})`);
      return { issueSettled: false };
    }
  });
}

async function settleUnderLock(deps: SettleDeps, v: Parameters<typeof runDeliveredIssueSettle>[1], action: ReturnType<typeof decideSettle>): Promise<Out> {
  const prUrls = splitDeliveredPrs(v.deliveredPrs);
  // An issue closed while classification / the operator's answer was pending is already settled: never
  // escalate it as "still open" nor post a "stays open" note (#1527 review). `close` re-reads it itself.
  if (action.kind !== "close" && !(await isIssueStillOpen(deps.rest, v.repo, v.issueNumber, deps.deferredDb))) return { issueSettled: true };
  switch (action.kind) {
    case "close":
      // A classifier verdict over evidence that predates the issue's latest reopen is stale: ask the
      // operator instead of closing it again. An operator's close stays authoritative.
      if (action.by === "classifier" && (await deliveryPredatesReopen(deps.rest, v.repo, v.issueNumber, prUrls))) {
        await deps.recordQuestion(`${issueOpenAfterDeliveryQuestion(`${v.repo}#${v.issueNumber}`, prUrls)} (It was reopened after this delivery merged.)`);
        return { issueSettled: false };
      }
      await closeDeliveredIssue(deps.rest, v.repo, v.issueNumber, prUrls, action.by === "classifier" ? (v.issueDeliveryReason ?? null) : (v.issueOpenNote ?? null), action.by, deps.deferredDb);
      return { issueSettled: true };
    case "remaining":
      await noteRemainingScope(deps.rest, v.repo, v.issueNumber, prUrls, action.note, deps.deferredDb);
      return { issueSettled: true };
    case "follow-ups":
    case "escalate": {
      const issueKey = `${v.repo}#${v.issueNumber}`;
      const { covered, uncovered } = await verifyRemainingItems(deps.rest, issueKey, prUrls, parseRemainingItems(v.issueRemainingItems), deps.ledgerFollowUps?.(prUrls) ?? []);
      // `escalate` also covers an operator's "keep open" without a note: ask again, never close over it.
      const allTracked = action.kind === "follow-ups" && uncovered.length === 0;
      const stale = allTracked && (await deliveryPredatesReopen(deps.rest, v.repo, v.issueNumber, prUrls));
      if (allTracked && !stale) {
        await closeDeliveredIssue(deps.rest, v.repo, v.issueNumber, prUrls, v.issueDeliveryReason ?? null, "classifier", deps.deferredDb, covered);
        return { issueSettled: true };
      }
      await deps.recordQuestion(`${issueOpenAfterDeliveryQuestion(issueKey, prUrls)}${stale ? " (It was reopened after this delivery merged.)" : ""}${uncoveredItemsNote(uncovered)}`);
      return { issueSettled: false };
    }
  }
}

/** Should the settle job retry (throw) rather than hand the operator a decision? An unreadable GitHub
 *  response (no transport / malformed body) is always retryable: the installed settle row stops the
 *  poller from ever restarting the settlement, so parking it on a human task would lose the auto-close. */
export function isRetryableSettleError(err: unknown): boolean {
  return err instanceof DeliveredIssueUnreadableError || classifyGithubError(err).transient;
}

const handler: AppJobHandler<In, Out> = async (job, app) => {
  // Capture the classifier agent's self-reported `friction` result notes (idempotent, best-effort; #1101).
  await captureFrictionFromJob(app.data, job);
  const rest = githubRest("delivered-issue-settle.rest", process.env.GITHUB_TOKEN ?? "");
  // Keyed by THIS settle instance, so its human task reads its own question (never a successor's).
  const settleInstanceKey = job.processInstanceKey != null ? String(job.processInstanceKey) : "";
  // The target (issue, repo, delivered PRs, incarnation) is re-derived from the settle ledger row naming THIS
  // instance — never from job variables, which the scope classifier's completion in this same instance could
  // overwrite (including the guard* snapshots) to redirect the close or bypass the ownership fence.
  // The lookup and the retirement check run in ONE `serialSection`: outside the process-wide queue they could
  // read another handler's uncommitted (later rolled back) ledger release and retire a live settlement.
  const settleClaim = job.variables.settleClaim ?? "";
  const { target, retired } = await lookupSettleTarget(app.data, settleInstanceKey, settleClaim);
  if (!target) {
    // A false-merge retraction released (and maybe re-claimed) this instance's row: it is superseded, so
    // end quietly — no GitHub writes — instead of failing permanently beside the replacement settlement.
    if (retired) {
      app.log.info("delivered-issue-settle: retired instance, ending without settlement", { settleInstanceKey });
      return { issueSettled: true };
    }
    throw new Error(`delivered-issue-settle: no settle ledger row names instance ${settleInstanceKey}; refusing to act on job variables`);
  }
  const recordQuestion = (question: string) => recordFeatureEscalation(app.data, { featureKey: target.featureKey, question, jobKey: settleEscalationJobKey(settleInstanceKey, String(job.jobKey)) });
  // DB-only ownership check (incl. the claim match) inside the process-wide queue: never reads uncommitted state.
  const stillOwns = () => settleRunStillOwnsQueued(app.data, target.featureKey, target.runProcessKey, settleInstanceKey, settleClaim);
  const out = await runDeliveredIssueSettle(
    { rest, deferredDb: app.data.source().db, recordQuestion, ledgerFollowUps: (prUrls) => ledgerFollowUpRefs(app.data.source().db, prUrls), stillOwns, serialize: (fn) => withFeatureLaunchLock(target.featureKey.toLowerCase(), fn) },
    { ...job.variables, repo: target.repo, issueNumber: target.issueNumber, deliveredPrs: target.deliveredPrs },
  );
  // Settled: the instance ends, so retire it from the per-poll user-task scan (the ledger row stays).
  if (out.issueSettled) await markIssueSettleDone(app.data, settleInstanceKey);
  app.log.info("delivered-issue-settle", { featureKey: target.featureKey, settled: out.issueSettled });
  return out;
};

export default retryingGithubWorker(handler);
