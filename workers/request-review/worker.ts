// pr.request-review — the merge loop requests a HEAD-CURRENT Copilot review itself (issue #939).
//
// Reached when `pr.merge`'s backstop finds no head-current review (`mergeStatus: "review-pending"`):
// the loop's own rebase / merge-from-base / fix push moved the head, so the last review is stale.
// The only remedy is mechanical — request a review and wait — so the loop does it instead of
// escalating to a human. The model then waits on a bounded timer (`reviewRequestWait`) and re-arms
// the merge poller; `pr.merge` re-runs the backstop on the new head. Only after `reviewRequestMax`
// requests with no review (or when Copilot cannot be requested at all) does it escalate.
//
// "Silently ignored" requests: Copilot can stay listed as a pending reviewer yet never review, and a
// second POST is then a no-op. On a re-request (round > 0) with Copilot still pending, withdraw the
// request first and re-add it — the equivalent that re-triggers the review.
import type { AppJobHandler } from "@nanobpm/urban";
import {
  hasCopilotWorkStarted,
  hasPendingCopilotReviewer,
  removeCopilotReviewer,
  requestCopilotReview,
} from "../../app/github.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

// Input typed off the model data envelope (`RequestReviewIn` in merge-loop.bpmn) — ADR 0040.
type In = WorkerInputs["pr.request-review"];

interface Out extends Record<string, unknown> {
  /** `requested` — a request is in flight; `unavailable` — Copilot is not an assignable reviewer on
   * this repo (waiting is pointless → escalate); `failed` — no usable transport / transport error
   * (the bounded wait still re-checks, so a transient failure is retried by the budget);
   * `not-started` — the request was issued (and retried once) but Copilot never STARTED it
   * (no `copilot_work_started`, issue #1034) — still waited on, and named in the escalation. */
  reviewRequest: "requested" | "not-started" | "unavailable" | "failed";
}

export interface ReviewRequestOps {
  hasPending: (repo: string, prNumber: number) => Promise<boolean | null>;
  remove: (repo: string, prNumber: number) => Promise<unknown>;
  request: (repo: string, prNumber: number) => Promise<"requested" | "unavailable" | null>;
  /** Issue #951: poll the PR timeline until Copilot STARTS the requested review
   * (`copilot_work_started` at/after `sinceIso`) or the verify window (~2 min) elapses. `true` =
   * started, `false` = the request was silently dropped, `null` = unverifiable (treated as started). */
  awaitStarted: (repo: string, prNumber: number, sinceIso: string) => Promise<boolean | null>;
}

const VERIFY_WINDOW_MS = 120_000;
const VERIFY_POLL_MS = 15_000;

async function pollWorkStarted(repo: string, n: number, sinceIso: string): Promise<boolean | null> {
  const deadline = Date.now() + VERIFY_WINDOW_MS;
  for (;;) {
    // Bound each read by the REMAINING verification budget (issue #951 review): the deadline is
    // otherwise checked only AFTER the read returns, so a stalled `gh`/REST read could run past it
    // and starve the BPMN review-wait timer. A read that exhausts its budget returns null (unknown)
    // — surfaced as "started" (no spurious retry), and the loop stops because the deadline is met.
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    const started = await hasCopilotWorkStarted(repo, n, token(), sinceIso, { timeoutMs: remaining });
    if (started !== false) return started;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, Math.min(VERIFY_POLL_MS, deadline - Date.now())));
  }
}

const token = () => process.env.GITHUB_TOKEN ?? "";
const defaultOps: ReviewRequestOps = {
  hasPending: (repo, n) => hasPendingCopilotReviewer(repo, n, token()),
  remove: (repo, n) => removeCopilotReviewer(repo, n, token()),
  request: (repo, n) => requestCopilotReview(repo, n, token()),
  awaitStarted: pollWorkStarted,
};

export function makeHandler(ops: ReviewRequestOps): AppJobHandler<In, Out> {
  return async (job, app) => {
    const { prKey, repo, prNumber, reviewRequestRound } = job.variables;
    const round = typeof reviewRequestRound === "number" ? reviewRequestRound : 0;
    let result: Out["reviewRequest"];
    try {
      // A re-request whose previous ask is still pending was silently ignored → withdraw, re-add.
      // Best-effort (issue #1034): a failed pending-read or withdraw must NEVER skip the request
      // itself — that left a loop waiting out its whole budget with no `review_requested` event.
      if (round > 0) await withdrawIfPending(ops, repo, prNumber, prKey, app.log);
      let since = new Date().toISOString();
      let res = await ops.request(repo, prNumber);
      let started: boolean | null = null;
      // Issue #951: verify the request actually STARTED a review. A request that only produced
      // `review_requested` (no `copilot_work_started`) is stuck — withdraw it and retry ONCE before
      // leaving it to the bounded wait (and, past budget, the escalation).
      if (res === "requested") started = await ops.awaitStarted(repo, prNumber, since);
      if (res === "requested" && started === false) {
        app.log.warn(`request-review: ${prKey} Copilot review request did not start — withdrawing and retrying once`);
        await ops.remove(repo, prNumber).catch((err: unknown) => {
          app.log.warn(`request-review: ${prKey} withdraw before retry failed (re-requesting anyway): ${err}`);
        });
        since = new Date().toISOString();
        res = await ops.request(repo, prNumber);
        started = res === "requested" ? await ops.awaitStarted(repo, prNumber, since) : null;
      }
      result =
        res === "requested"
          ? started === false
            ? "not-started"
            : "requested"
          : res === "unavailable"
            ? "unavailable"
            : "failed";
    } catch (err) {
      app.log.warn(`request-review: ${prKey} Copilot review request failed: ${err}`);
      result = "failed";
    }
    await app.data.table("merges", "id").insert({
      pr_key: prKey,
      outcome: "review-requested",
      method: "review-request",
      detail: `head-current Copilot review request #${round + 1}: ${result}`,
      at: new Date().toISOString(),
    });
    return { reviewRequest: result };
  };
}

async function withdrawIfPending(
  ops: ReviewRequestOps,
  repo: string,
  prNumber: number,
  prKey: string,
  log: { warn: (msg: string) => void },
): Promise<void> {
  try {
    if ((await ops.hasPending(repo, prNumber)) === true) await ops.remove(repo, prNumber);
  } catch (err) {
    log.warn(`request-review: ${prKey} withdrawing the ignored request failed (re-requesting anyway): ${err}`);
  }
}

const handler = makeHandler(defaultOps);
export default retryingGithubWorker(handler);
