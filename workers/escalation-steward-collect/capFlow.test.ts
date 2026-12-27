// Issue #1766: the max-round cap reconcile (issue #1702, app/capReconcile.ts) driven end to end
// through the steward collect worker with REAL escalation and round data.
//
// The app boots with `bootPreMigrated`; a real `convergence-loop` instance runs to its hard round cap
// on the testkit engine, so the real `pr.persist-round` worker records the round summaries and the
// real `pr.persist-escalation` worker opens the "Not converged after N rounds" escalation and seeds
// the task's owning `escalationId`. The collect worker then runs its production snapshot read
// (owning-escalation lookup + read-model rows), claim and publish path against that state. Only the
// GitHub-facing live read (head + reviews) and the review request are stubbed through the test seam;
// the task's openness always comes from the real engine.
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { TestApp } from "@nanobpm/urban-testkit";
import { assert, assertEquals } from "#test-assert";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { rmSync } from "node:fs";
import { escalationAutoResolutions } from "../../app/escalationSteward.ts";
import handler, { __setCapReconcileDepsForTest } from "./worker.ts";

const APP_ROOT = resolve(import.meta.dirname, "..", "..");
const PR = "octo/cat#1766";
const HEAD = "a".repeat(40);
const MAX_ROUNDS = 3;
const REPEATED = "the same finding in app/x.ts";

/** GitHub-facing services the loop calls, mocked to drive it to its round cap. */
function mockLoop(app: TestApp): void {
  app.mockWorker("lock.acquire").completeWith({ lockGranted: true });
  app.mockWorker("lock.release").completeWith({});
  app.mockWorker("pr.issue-claim").completeWith({ claimOutcome: "ours", claimHolders: "", issueClaimedByUs: false, claimTakeover: false });
  app.mockWorker("pr.capture-head").completeWith({ roundEntryHead: HEAD });
  app.mockWorker("pr.liveness-check").completeWith({ prGone: "" });
  app.mockWorker("pr.progress-check").completeWith({ progressed: true });
  app.mockWorker("senior:pr-review").completeWith({ status: "addressed", summary: REPEATED, question: null });
  // The review wait times out each round and the reconcile finds the review: the loop advances a round.
  // Issue #1876: at the cap the loop reviews the final head, then the converge gate decides; open
  // findings escalate as the cap task.
  app.mockWorker("pr.converge-gate").completeWith({ convergeBlocked: true, convergeBlockReason: REPEATED, convergeAckOnly: false });
  app.mockWorker("pr.review-timeout-reconcile").completeWith({ reviewFound: true, reviewExtend: false, reviewWaitExtensions: 0, reviewReconcileDetail: "" });
}

interface Cap {
  app: TestApp;
  pik: string;
  userTaskKey: string;
}

async function withCapTask(fn: (cap: Cap) => Promise<void>): Promise<void> {
  const dir = testTmpDir("nwf-cap-flow-");
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    mockLoop(app);
    const started = await app.engine.createInstance({
      processDefinitionId: "convergence-loop",
      awaitCompletion: false,
      variables: {
        prKey: PR, repo: "octo/cat", prNumber: 1766, prUrl: "https://example.com/pr/1766",
        round: 1, maxRounds: MAX_ROUNDS, reviewWaitTimeout: "PT30M", ackRetryRound: 0, ackRetryMax: 2,
        abandonBrief: null, status: null, question: null, summary: null, answer: null,
        scopePending: false, scopeAnswer: null, convergeBlocked: null, convergeBlockReason: null,
        convergeAckOnly: null, reviewStale: null, roundEntryHead: null, huskRetries: 0, progressed: true, escalated: null,
      },
    });
    const pik = String(started.processInstanceKey);
    for (let i = 0; i < MAX_ROUNDS + 2; i++) await app.engine.advanceTime(31 * 60_000);
    const open = (await app.engine.openUserTasks()).filter((t) => t.elementId === "wait-answer");
    assertEquals(open.length, 1, "the loop parked on its max-round escalation");
    const userTaskKey = String(open[0].userTaskKey);

    // The real workers recorded the escalation and every round of THIS loop instance.
    const db = app.db.open();
    const esc = await db.query<{ question: string; status: string }>(`SELECT "question","status" FROM "escalations" WHERE "pr_key" = ?`, [PR]);
    assertEquals(esc.length, 1);
    assert(esc[0].question.startsWith(`Not converged after ${MAX_ROUNDS} rounds`), esc[0].question);
    const rounds = await db.query<{ summary: string }>(`SELECT "summary" FROM "rounds" WHERE "pr_key" = ? AND "process_instance_key" = ?`, [PR, pik]);
    assertEquals(rounds.length, MAX_ROUNDS);

    // The progress guard (mocked here) owns the round baseline; opt the run in to the steward. The
    // user_tasks read model is the poller's projection of the open engine task.
    await db.exec(`UPDATE "pull_requests" SET "last_round_head" = ?, "max_rounds" = ?, "process_key" = ?, "auto_resolve_escalations" = 1 WHERE "pr_key" = ?`, [HEAD, MAX_ROUNDS, pik, PR]);
    const ts = new Date(Date.now() - 60 * 60_000).toISOString();
    await app.db.table("user_tasks", "user_task_key").insert({
      user_task_key: userTaskKey, element_id: "wait-answer", kind_label: "PR review",
      subject_type: "pr", subject_key: PR, subject_title: "t", subject_url: "https://example.com/pr/1766",
      question: esc[0].question, process_key: pik, form_key: "pr-escalation", created_at: ts, updated_at: ts,
    });
    await fn({ app, pik, userTaskKey });
  } finally {
    __setCapReconcileDepsForTest(undefined);
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Stub only the GitHub live read; openness is the REAL engine's. */
function stubGithub(app: TestApp, live: { headSha?: string }): { requests: number } {
  const counters = { requests: 0 };
  const isTaskOpen = async (key: string) => (await app.engine.openUserTasks()).some((t) => String(t.userTaskKey) === key);
  __setCapReconcileDepsForTest({
    readLive: async (_pr, key) => {
      const taskOpen = await isTaskOpen(key);
      return { taskOpen, headSha: live.headSha ?? HEAD, latestReview: null, currentHeadReviewed: false, latestCopilotReviewCommit: null, reviewPending: false };
    },
    requestReview: () => {
      counters.requests++;
      return Promise.resolve("requested");
    },
  });
  return counters;
}

async function collect(app: TestApp): Promise<{ claimed: string[] }> {
  const job = { jobKey: "J-1", processInstanceKey: "STEWARD-1", variables: {} };
  const log = { info: () => {}, warn: () => {}, error: () => {} };
  return (await handler(job as never, { data: app.db, engine: app.engine, log } as never)) as { claimed: string[] };
}

test("#1766: a genuine cap exhaustion from a real loop is claimed and published with its round context", async () => {
  await withCapTask(async ({ app, userTaskKey }) => {
    stubGithub(app, {});
    const out = await collect(app);
    assertEquals(out.claimed.length, 1);
    const payload = JSON.parse(out.claimed[0]) as { user_task_key: string; capExhaustion?: { whatRepeated: string[]; decisionNeeded: string } };
    assertEquals(payload.user_task_key, userTaskKey);
    assertEquals(payload.capExhaustion?.whatRepeated, [`${REPEATED} (×${MAX_ROUNDS})`]);
    assert(payload.capExhaustion?.decisionNeeded.includes(`${MAX_ROUNDS} rounds`), payload.capExhaustion?.decisionNeeded);
    assertEquals((await escalationAutoResolutions(app.db).find({ user_task_key: userTaskKey })).map((r) => r.outcome), ["claimed"]);
    assert((await app.engine.openUserTasks()).some((t) => String(t.userTaskKey) === userTaskKey), "the task is never completed by the reconcile");
  });
});

test("#1766: a cap task superseded by a moved head records an abstention and is not dispatched", async () => {
  await withCapTask(async ({ app, userTaskKey }) => {
    const c = stubGithub(app, { headSha: "b".repeat(40) });
    const out = await collect(app);
    assertEquals(out.claimed.length, 0);
    assertEquals(c.requests, 1, "the moved head gets a fresh review request");
    assertEquals((await escalationAutoResolutions(app.db).find({ user_task_key: userTaskKey })).map((r) => r.outcome), ["abstained"]);
    assert((await app.engine.openUserTasks()).some((t) => String(t.userTaskKey) === userTaskKey), "the round budget still holds the token");
  });
});

test("#1766: a cap task answered in the engine before the tick is gone — withheld without a claim", async () => {
  await withCapTask(async ({ app, userTaskKey }) => {
    stubGithub(app, {});
    // A human answers in the engine; the read-model row lingers until the next poll.
    app.mockWorker("pr.answer-escalation").completeWith({});
    await app.engine.completeUserTask(userTaskKey, { answer: "stop" });
    await app.engine.drain();
    assert(!(await app.engine.openUserTasks()).some((t) => String(t.userTaskKey) === userTaskKey));
    const out = await collect(app);
    assertEquals(out.claimed.length, 0);
    assertEquals((await escalationAutoResolutions(app.db).find({ user_task_key: userTaskKey })).length, 0, "no claim row is left");
  });
});
