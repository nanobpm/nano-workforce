// Issue #2096: a `senior:fix-ci` / `senior:rebase` / `senior:pr-review` job whose PR merged (and whose
// head branch is gone) completes as a no-op with `prGone: "merged"`. Every receiving loop must then
// end as merged — no further agent round and no escalation, even at the round cap.
import { join, resolve } from "node:path";
import { rmSync } from "node:fs";
import { test } from "node:test";
import type { TestApp } from "@nanobpm/urban-testkit";
import { assert, assertEquals } from "#test-assert";
import { bootPreMigrated, testTmpDir } from "#test-boot";

const APP_ROOT = resolve(import.meta.dirname, "..");
const PR = "octo/cat#2096";
const HEAD = "a".repeat(40);

/** The worker's no-op result for a merged PR (c8ctl-plugin-nano#835). */
const MERGED_NOOP = { status: null, prGone: "merged", summary: "PR already merged: https://example.com/pr/2096", question: null, dependsOn: null, pushed: false };

interface Run {
  app: TestApp;
  agentJobs: Record<string, number>;
  livenessAfterFixCi: number;
}

async function runConvergence(opts: { round: number; maxRounds: number; capReviewDone: boolean; reviewResult: Record<string, unknown>; ciRed: boolean; confirm?: string }): Promise<Run & { flows: string[]; escalations: number }> {
  const dir = testTmpDir("nwf-2096-");
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    const agentJobs: Record<string, number> = {};
    const count = (t: string) => (agentJobs[t] = (agentJobs[t] ?? 0) + 1);
    app.mockWorker("lock.acquire").completeWith({ lockGranted: true });
    app.mockWorker("lock.release").completeWith({});
    app.mockWorker("pr.issue-claim").completeWith({ claimOutcome: "ours", claimHolders: "", issueClaimedByUs: false, claimTakeover: false });
    app.mockWorker("pr.capture-head").completeWith({ roundEntryHead: HEAD });
    // The GitHub read behind the confirming liveness check after fix-ci sees the PR merged.
    app.mockWorker("pr.liveness-check")
      .when((j) => j.elementId === "liveness-fixci-done").completeWith({ prGone: opts.confirm ?? "merged" })
      .completeWith({ prGone: "" });
    app.mockWorker("pr.persist-round").completeWith({});
    app.mockWorker("pr.progress-check").completeWith(
      opts.ciRed ? { progressed: false, ciRed: true, convergedHead: false, prGone: "", huskRetry: false, waitingRerun: false } : { progressed: true, prGone: "merged" },
    );
    app.mockWorker("senior:pr-review").when(() => count("senior:pr-review") > 0).completeWith(opts.reviewResult);
    app.mockWorker("senior:fix-ci").when(() => count("senior:fix-ci") > 0).completeWith(MERGED_NOOP);
    app.mockWorker("pr.persist-escalation").completeWith({ escalated: true });
    app.mockWorker("pr.review-timeout-reconcile").completeWith({ reviewFound: false, reviewExtend: false, reviewWaitExtensions: 0, reviewReconcileDetail: "no fresh review" });
    await app.engine.createInstance({
      processDefinitionId: "convergence-loop",
      awaitCompletion: false,
      variables: {
        prKey: PR, repo: "octo/cat", prNumber: 2096, prUrl: "https://example.com/pr/2096",
        round: opts.round, maxRounds: opts.maxRounds, capReviewDone: opts.capReviewDone, reviewWaitTimeout: "PT30M", ackRetryRound: 0, ackRetryMax: 2,
        abandonBrief: null, status: null, question: null, summary: null, answer: null, failingChecksList: "",
        scopePending: false, scopeAnswer: null, convergeBlocked: null, convergeBlockReason: null,
        convergeAckOnly: null, reviewStale: null, roundEntryHead: null, huskRetries: 0, progressed: true, escalated: null,
      },
    });
    await app.engine.drain();
    for (let i = 0; i < 3; i++) await app.engine.advanceTime(31 * 60_000);
    const snap = app.engine.snapshot() as { takenSequenceFlows?: { from?: string; to?: string }[] };
    const flows = (snap.takenSequenceFlows ?? []).map((f) => `${f.from}>${f.to}`);
    const escalations = (await app.engine.openUserTasks()).length;
    const livenessAfterFixCi = flows.filter((f) => f === "liveness-fixci-done>gw-fixci-done-live").length;
    return { app, agentJobs, livenessAfterFixCi, flows, escalations };
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("#2096: converge-fix-ci at the round cap ends as merged instead of escalating", async () => {
  const r = await runConvergence({ round: 3, maxRounds: 3, capReviewDone: true, ciRed: true, reviewResult: { status: "addressed", summary: "s", question: null } });
  assertEquals(r.agentJobs["senior:fix-ci"], 1, "exactly one fix-ci round");
  assertEquals(r.agentJobs["senior:pr-review"], 1, "no further review round");
  assertEquals(r.livenessAfterFixCi, 1, "the merged report is confirmed (and recorded) by pr.liveness-check");
  assert(r.flows.includes("gw-fixci-result>liveness-fixci-done") && r.flows.includes("gw-fixci-done-live>lock-release-gone") && r.flows.includes("lock-release-gone>EndPrGone"), r.flows.join(","));
  assert(!r.flows.includes("gw-guard>persist-escalation-maxrounds"), "never reaches the max-rounds escalation");
  assertEquals(r.escalations, 0);
});

test("#2096: converge-fix-ci below the cap ends as merged with no further round", async () => {
  const r = await runConvergence({ round: 1, maxRounds: 3, capReviewDone: false, ciRed: true, reviewResult: { status: "addressed", summary: "s", question: null } });
  assertEquals(r.agentJobs["senior:fix-ci"], 1);
  assertEquals(r.agentJobs["senior:pr-review"], 1);
  assert(r.flows.includes("gw-fixci-done-live>lock-release-gone") && r.flows.includes("lock-release-gone>EndPrGone"), r.flows.join(","));
  assert(!r.flows.includes("gw-fixci-result>gw-guard"), "never parks at the review wait");
  assertEquals(r.escalations, 0);
});

test("#2096: convergence-loop pr-review given the merged no-op ends at EndPrGone", async () => {
  const r = await runConvergence({ round: 1, maxRounds: 3, capReviewDone: false, ciRed: false, reviewResult: MERGED_NOOP });
  assertEquals(r.agentJobs["senior:pr-review"], 1);
  assertEquals(r.agentJobs["senior:fix-ci"], undefined);
  assert(r.flows.includes("gw-progress>lock-release-gone") && r.flows.includes("lock-release-gone>EndPrGone"), r.flows.join(","));
  assertEquals(r.escalations, 0);
});

// PR #2101 review: a failed confirming read is not an OPEN verdict. The row already rests on
// `waiting_review` (the ciRed park), so the poller's review pass retires the merged run from this wait.
test("#2096: an unreadable merge confirmation at the round cap parks on the bounded review wait, never on max-rounds", async () => {
  const r = await runConvergence({ round: 3, maxRounds: 3, capReviewDone: true, ciRed: true, confirm: "unknown", reviewResult: { status: "addressed", summary: "s", question: null } });
  assert(r.flows.includes("gw-fixci-done-live>gw-review-wait"), r.flows.join(","));
  assert(!r.flows.includes("gw-guard>persist-escalation-maxrounds"), "never reaches the max-rounds escalation");
  assert(r.flows.includes("gw-review-reconciled>persist-review-stalled"), "the wait is bounded by reviewWaitTimeout");
  assertEquals(r.agentJobs, { "senior:pr-review": 1, "senior:fix-ci": 1 }, "no further agent round");
});

test("#2096: a PR confirmed OPEN after the merged report still meets the round cap", async () => {
  const r = await runConvergence({ round: 3, maxRounds: 3, capReviewDone: true, ciRed: true, confirm: "", reviewResult: { status: "addressed", summary: "s", question: null } });
  assert(r.flows.includes("gw-fixci-done-live>gw-guard") && r.flows.includes("gw-guard>persist-escalation-maxrounds"), r.flows.join(","));
});
