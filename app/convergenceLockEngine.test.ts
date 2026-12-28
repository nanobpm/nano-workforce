// Issue #1550: engine-backed concurrency coverage for the convergence-loop repo lock (issue #1316).
// app/convergenceLock.test.ts drives the model with MOCKED lock workers; app/repoLockConvergence.test.ts
// drives the REAL workers without an engine. This file joins the two: the real convergence-loop and
// merge-loop models run on the testkit WASM engine with the REAL `lock.acquire` / `lock.release` /
// `pr.mark-merged` handlers over the real `repoLockStore` (shipping schema), and two or more PR runs on
// the same repo contend for the lock concurrently. Only the non-lock workers (agents, GitHub probes) are
// stubbed. Every grant reaches a parked instance through the engine's own `lock-granted` correlation
// (or its PT1M re-check timer) — never a test-side shortcut.
import { after, test } from "node:test";
import { readFileSync } from "node:fs";
import type { EngineJob } from "@nanobpm/urban/runtime";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { assert, assertEquals } from "#test-assert";
import { lockRow, pr, REPO, world } from "../test/lockWorld.ts";
import acquire from "../workers/lock-acquire/worker.ts";
import release from "../workers/lock-release/worker.ts";
import { makeHandler as makeMarkMerged } from "../workers/mark-merged/worker.ts";
import { rebindRepoLock, releaseRepoLocksConfirmed, wakeLockWaiter } from "./repoLockStore.ts";
import { abandonClosedPr } from "./prTermination.ts";
import { reconcileRepoLocks, repoLockDeps } from "./repoLockReconciler.ts";

const CONVERGE = readFileSync("resources/processes/convergence-loop.bpmn", "utf8");
const MERGE = readFileSync("resources/processes/merge-loop.bpmn", "utf8");
type Output = Record<string, unknown>;
/** A per-PR stub: the n-th call (1-based) for that PR's run. */
type Stub = (n: number) => Output;

const A = "o/r#1";
const B = "o/r#2";
const C = "o/r#3";

const STUBS: Record<string, Output> = {
  "senior:adversarial-review": { adversarialFindings: "", adversarialSummary: "" },
  "pr.issue-claim": { claimOutcome: "ours", claimHolders: "", issueClaimedByUs: false, claimTakeover: false },
  "pr.capture-head": { roundEntryHead: "sha" },
  // Issue #1367: the merge handoff below drives the dependency wait explicitly with `deps-cleared`.
  "pr.deps-check": { depsPending: true, depsBlockedOn: null },
  "pr.liveness-check": { prGone: "" },
  "pr.persist-round": {},
  "pr.progress-check": { progressed: true },
  "pr.converge-gate": { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false },
  "senior:scope-classify": { scopeBlocked: false, scopeBlockReason: "" },
  "pr.scope-rulings": {},
  "pr.scope-rulings-check": {},
  "pr.persist-escalation": { escalated: true },
  "pr.answer-escalation": {},
  "pr.arm-merge": {},
  "pr.merge": { mergeStatus: "merged", status: null, question: null, reviewHead: null, assessmentAnswer: null },
};

function convergeVars(prKey: string, lockMode: "shared" | "exclusive") {
  return {
    prKey, repo: REPO, prNumber: Number(prKey.split("#")[1]), prUrl: "u", round: 1, maxRounds: 20, reviewWaitTimeout: "PT30M",
    ackRetryRound: 0, ackRetryMax: 2, advPass: 0, advMax: 0, abandonBrief: null, status: null, question: null,
    summary: null, answer: null, scopePending: false, scopeAnswer: null, convergeBlocked: null, convergeBlockReason: null,
    convergeAckOnly: null, reviewStale: null, assessmentPending: null, roundEntryHead: null, huskRetries: 0,
    progressed: true, escalated: null, humanApproval: false, lockMode,
  };
}

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

/**
 * Boot the engine with both models, the REAL lock workers bound to a real lock store, and per-PR stubs
 * for the review agent / finalize step (keyed by `prKey`, so concurrent runs can behave differently).
 */
async function boot(perPr: { review?: Record<string, Stub>; finalize?: Record<string, Stub>; liveness?: Record<string, Stub> } = {}) {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([
    { name: "convergence-loop.bpmn", content: CONVERGE, contentType: "text/xml" },
    { name: "merge-loop.bpmn", content: MERGE, contentType: "text/xml" },
  ]);
  const w = world(engine);
  const calls: Record<string, Record<string, number>> = {};
  const count = (type: string, prKey: string) => {
    calls[type] ??= {};
    calls[type][prKey] = (calls[type][prKey] ?? 0) + 1;
    return calls[type][prKey];
  };
  const prKeyOf = (job: EngineJob) => String((job.variables as Output).prKey);
  for (const [type, out] of Object.entries(STUBS)) {
    await engine.registerWorker(type, (job) => {
      count(type, prKeyOf(job));
      return out;
    });
  }
  const perPrWorker = async (type: string, stubs: Record<string, Stub> | undefined, fallback: Output) => {
    await engine.registerWorker(type, (job) => {
      const k = prKeyOf(job);
      const n = count(type, k);
      return stubs?.[k]?.(n) ?? fallback;
    });
  };
  await perPrWorker("senior:pr-review", perPr.review, { status: "converged", summary: "done" });
  await perPrWorker("pr.finalize", perPr.finalize, { finalizeStatus: "converged" });
  // The liveness stub overrides the shared one above (last registration wins per type).
  if (perPr.liveness) await perPrWorker("pr.liveness-check", perPr.liveness, { prGone: "" });
  // The REAL lock workers and mark-merged, over the real repo-lock store.
  const real = (type: string, handler: (job: EngineJob, app: unknown) => Promise<Output>) =>
    engine.registerWorker(type, async (job) => {
      count(type, prKeyOf(job));
      return handler(job, w.app);
    });
  await real("lock.acquire", (job, app) => acquire(job as never, app as never));
  await real("lock.release", (job, app) => release(job as never, app as never));
  await real("pr.mark-merged", (job, app) => makeMarkMerged(async () => true)(job as never, app as never));

  /** Start a PR run the way `submitPr` does: insert the row (owner not yet published), create the
   *  instance, bind `process_key`, then wake its (fenced) first acquire. */
  const startRun = async (prKey: string, lockMode: "shared" | "exclusive" = "shared") => {
    pr(w.raw, prKey, "converging", null);
    const { processInstanceKey } = await engine.createInstance({ processDefinitionId: "convergence-loop", awaitCompletion: false, variables: convergeVars(prKey, lockMode) });
    w.raw.prepare(`UPDATE pull_requests SET process_key = ? WHERE pr_key = ?`).run(processInstanceKey, prKey);
    await wakeLockWaiter(w.engine, prKey);
    return processInstanceKey;
  };
  /** Hand a converged PR to the merge stage the way `startMerge` does: start the merge-loop instance,
   *  publish it as the PR's owner, and rebind the run's lock to it. */
  const startMergeRun = async (prKey: string) => {
    w.raw.prepare(`UPDATE pull_requests SET status = 'waiting_deps' WHERE pr_key = ?`).run(prKey);
    const { processInstanceKey } = await engine.createInstance({
      processDefinitionId: "merge-loop",
      awaitCompletion: false,
      variables: {
        prKey, repo: REPO, prNumber: Number(prKey.split("#")[1]), prUrl: "u", depsWaitTimeout: "PT24H", mergeableWaitTimeout: "PT30M",
        mergeableRepollInterval: "PT1M", landedWaitTimeout: "PT30M", reviewRequestWait: "PT10M", agentSlaTimeout: "PT1H",
        mergeRetryRound: 0, mergeRetryMax: 3, mergeCooldown: null, reviewRequestRound: 0, reviewRequestMax: 2, mergeStatus: null,
        status: null, question: null, reviewHead: null, assessmentAnswer: null, mergeState: null, mergeStallRounds: 0, mergeStallMax: 3,
      },
    });
    w.raw.prepare(`UPDATE pull_requests SET process_key = ? WHERE pr_key = ?`).run(processInstanceKey, prKey);
    await rebindRepoLock(w.data, { repo: REPO, runKey: prKey, processKey: processInstanceKey });
    return processInstanceKey;
  };
  /**
   * Run a lock-store call made OUTSIDE a job (the cancel operation, the poller's abandon pass) the way
   * production sees it: the store publishes `lock-granted` while it holds the repo mutex, and the broker
   * delivers it asynchronously. The in-process engine would instead run the woken waiter's acquire inline,
   * inside that mutex — so the publishes are collected and delivered once the call has returned.
   */
  const outsideJob = async <T>(call: (engine: typeof w.engine) => Promise<T>): Promise<T> => {
    const pending: Parameters<typeof engine.publishMessage>[0][] = [];
    const deferred = { ...w.engine, publishMessage: async (m: Parameters<typeof engine.publishMessage>[0]) => void pending.push(m) };
    const result = await call(deferred);
    for (const m of pending) await w.engine.publishMessage(m);
    return result;
  };
  const called = (type: string, prKey: string) => calls[type]?.[prKey] ?? 0;
  const lock = (runKey: string) => lockRow(w.raw, runKey);
  const instance = (processInstanceKey: string) => (engine.snapshot() as { instances?: { key?: unknown; completed?: boolean }[] }).instances?.find((i) => String(i.key) === processInstanceKey);
  return { engine, w, outsideJob, called, lock, startRun, startMergeRun, instance };
}

/** Holder A parks on its review wait (round 1 → `waiting`) and converges on round 2. */
const parkThenConverge: Stub = (n) => (n === 1 ? { status: "waiting", summary: "awaiting review" } : { status: "converged", summary: "done" });
const reviewReady = (engine: WasmEngineClient, prKey: string) => engine.publishMessage({ name: "readiness-ready", correlationKey: prKey, variables: {} });

test("(1) a queued run parked on lock-granted/PT1M is granted through the engine once the exclusive holder converges", async () => {
  const { engine, called, lock, startRun } = await boot({ review: { [A]: parkThenConverge } });
  await startRun(A, "exclusive");
  assertEquals(lock(A)?.state, "held", "the woken acquire is granted once the owner is published");
  assertEquals(called("senior:pr-review", A), 1, "A ran its first round and parked on the review wait");

  await startRun(B, "shared");
  assertEquals(lock(B)?.state, "queued", "B queues behind the exclusive holder");
  assertEquals(called("senior:pr-review", B), 0, "no agent round while B waits for the lock");
  // B's PT1M re-check fires (and re-runs the idempotent acquire) without overtaking A.
  await engine.advanceTime(2 * 60_000);
  assert(called("lock.acquire", B) >= 3, "the re-check timer re-ran B's acquire");
  assertEquals(lock(B)?.state, "queued");
  assertEquals(called("senior:pr-review", B), 0);

  // A converges: its terminal lock-release grants B, whose parked wait correlates lock-granted on prKey.
  await reviewReady(engine, A);
  assertEquals(lock(A)?.state, "released");
  assertEquals(lock(B)?.state, "released", "B was granted, ran to convergence and released in turn");
  assertEquals(called("senior:pr-review", B), 1);
  assertEquals(called("lock.release", B), 1);
});

test("(1) two shared runs hold the lock together; an exclusive waiter is granted only after both release", async () => {
  const { engine, lock, called, startRun } = await boot({ review: { [A]: parkThenConverge, [B]: parkThenConverge } });
  await startRun(A, "shared");
  await startRun(B, "shared");
  assertEquals([lock(A)?.state, lock(B)?.state], ["held", "held"]);
  await startRun(C, "exclusive");
  assertEquals(lock(C)?.state, "queued");
  await reviewReady(engine, A);
  assertEquals(lock(C)?.state, "queued", "one shared holder remains");
  assertEquals(called("senior:pr-review", C), 0);
  await reviewReady(engine, B);
  assertEquals(lock(C)?.state, "released", "C was granted and converged once both shared holders released");
  assertEquals(called("senior:pr-review", C), 1);
});

test("(2) the merge handoff keeps the hold, rebinds it to the merge-loop instance, and pr.mark-merged releases it to the waiter", async () => {
  const { engine, w, outsideJob, lock, called, startRun, startMergeRun } = await boot({ finalize: { [A]: () => ({ finalizeStatus: "waiting_deps" }) }, review: { [A]: parkThenConverge } });
  const converge = await startRun(A, "exclusive");
  await startRun(B, "shared");
  await reviewReady(engine, A);
  assertEquals(called("lock.release", A), 0, "the merge handoff does not release");
  assertEquals(lock(A), { state: "held", process_key: converge }, "the hold survives the convergence instance ending");
  assertEquals(lock(B)?.state, "queued");

  const merge = await startMergeRun(A);
  assertEquals(lock(A), { state: "held", process_key: merge }, "the lock follows the run to its merge-loop instance");
  await engine.advanceTime(2 * 60_000);
  assertEquals(lock(B)?.state, "queued", "B stays queued while the PR is in the merge stage");

  await engine.publishMessage({ name: "deps-cleared", correlationKey: A, variables: {} });
  await engine.publishMessage({ name: "merge-ready", correlationKey: A, variables: { mergeState: "ready" } });
  assertEquals(called("pr.mark-merged", A), 1, "the merge loop reached pr.mark-merged");
  assertEquals((w.raw.prepare(`SELECT status FROM pull_requests WHERE pr_key = ?`).get(A) as { status: string }).status, "merged");
  assertEquals(lock(A)?.state, "released");
  assertEquals(lock(B)?.state, "released", "B was granted by mark-merged's release and converged");
  assertEquals(called("senior:pr-review", B), 1);
});

test("(3) cancelling a run while it is PARKED on the lock wait drops its queued row; the next waiter is still granted", async () => {
  const { engine, w, outsideJob, lock, called, startRun } = await boot({ review: { [A]: parkThenConverge } });
  await startRun(A, "exclusive");
  const b = await startRun(B, "exclusive");
  await startRun(C, "shared");
  assertEquals([lock(B)?.state, lock(C)?.state], ["queued", "queued"]);

  // `nwf cancel` of B: terminate the instance, record the terminal state, release by process key.
  await engine.cancelInstance({ processInstanceKey: b });
  w.raw.prepare(`UPDATE pull_requests SET status = 'cancelled' WHERE pr_key = ?`).run(B);
  assertEquals((await outsideJob((e) => releaseRepoLocksConfirmed(w.data, e, b))).confirmed, true);
  assertEquals(lock(B)?.state, "released");
  await engine.advanceTime(2 * 60_000);
  assertEquals(called("senior:pr-review", B), 0, "the cancelled run never ran a round");

  await reviewReady(engine, A);
  assertEquals(lock(C)?.state, "released", "C was granted past the cancelled waiter and converged");
  assertEquals(called("senior:pr-review", C), 1);
  assertEquals(lock(B)?.state, "released", "the cancelled row is never revived");
});

test("(3) cancelling the HOLDER while parked mid-round releases its hold and grants the parked waiter", async () => {
  const { engine, w, outsideJob, lock, called, startRun } = await boot({ review: { [A]: parkThenConverge } });
  const a = await startRun(A, "exclusive");
  await startRun(B, "shared");
  assertEquals(lock(B)?.state, "queued");
  await engine.cancelInstance({ processInstanceKey: a });
  w.raw.prepare(`UPDATE pull_requests SET status = 'cancelled' WHERE pr_key = ?`).run(A);
  assertEquals((await outsideJob((e) => releaseRepoLocksConfirmed(w.data, e, a))).confirmed, true);
  assertEquals(lock(A)?.state, "released");
  assertEquals(lock(B)?.state, "released", "B was granted via lock-granted, converged and released");
  assertEquals(called("senior:pr-review", B), 1);
});

test("(3) a cancelled run's delayed re-acquire (its re-check firing after cancel) creates and grants nothing", async () => {
  const { engine, w, outsideJob, lock, called, startRun } = await boot({ review: { [A]: parkThenConverge } });
  await startRun(A, "exclusive");
  const b = await startRun(B, "shared");
  // The cancel records the terminal state and releases, but the engine has not terminated B yet: its
  // PT1M re-check fires and re-enters lock-acquire against the cancelled run.
  w.raw.prepare(`UPDATE pull_requests SET status = 'cancelled' WHERE pr_key = ?`).run(B);
  assertEquals((await outsideJob((e) => releaseRepoLocksConfirmed(w.data, e, b))).confirmed, true);
  await engine.advanceTime(2 * 60_000);
  assertEquals(lock(B)?.state, "released", "the fenced re-acquire does not requeue the cancelled run");
  await reviewReady(engine, A);
  assertEquals(lock(B)?.state, "released", "A's release grants nothing to the cancelled run");
  assertEquals(called("senior:pr-review", B), 0);
  await engine.cancelInstance({ processInstanceKey: b });
});

test("(4) the PR-gone path (liveness-check → lock-release-gone) releases the hold and grants the waiter", async () => {
  const { engine, lock, called, startRun, instance } = await boot({
    review: { [A]: parkThenConverge },
    liveness: { [A]: (n) => ({ prGone: n >= 2 ? "closed" : "" }) },
  });
  const a = await startRun(A, "exclusive");
  await startRun(B, "shared");
  assertEquals(lock(B)?.state, "queued");
  await reviewReady(engine, A); // round 2's liveness check finds the PR closed
  assertEquals(called("senior:pr-review", A), 1, "A ended on the PR-gone path, not by converging");
  assertEquals(instance(a)?.completed, true, "A's instance ended (EndPrGone)");
  assertEquals(lock(A)?.state, "released");
  assertEquals(lock(B)?.state, "released", "B was granted and converged");
  assertEquals(called("senior:pr-review", B), 1);
});

test("(4) abandoning a closed PR (abandonClosedPr) releases its hold and grants the parked waiter", async () => {
  const { engine, w, lock, called, startRun } = await boot({ review: { [A]: parkThenConverge } });
  const a = await startRun(A, "exclusive");
  await startRun(B, "shared");
  assertEquals(lock(B)?.state, "queued");
  await abandonClosedPr(w.full, A, "closed on GitHub");
  assertEquals(lock(A)?.state, "released");
  // abandonClosedPr has no engine handle, so the grant reaches the parked B through its PT1M re-check.
  await engine.advanceTime(2 * 60_000);
  assertEquals(lock(B)?.state, "released", "B was granted and converged");
  assertEquals(called("senior:pr-review", B), 1);
  await engine.cancelInstance({ processInstanceKey: a });
});

// Issue #1415: the cancel paths above release through the cancel door itself. These cover the case
// where that door never ran (or crashed after terminating the instance): only the poller's pending
// reconciler — the PRODUCTION wiring `repoLockDeps` over the same store and engine — can free the hold.
// It must release exactly the orphaned hold, grant the parked waiter through the engine, and leave
// nothing live behind on a second pass.
const reconcile = (w: ReturnType<typeof world>, outsideJob: <T>(call: (e: ReturnType<typeof world>["engine"]) => Promise<T>) => Promise<T>) =>
  outsideJob((e) => reconcileRepoLocks(repoLockDeps(w.full, e)));
const liveRows = (w: ReturnType<typeof world>) => w.raw.prepare(`SELECT run_key FROM repo_locks WHERE state IN ('held','queued')`).all();

test("(5) cancel MID-HANDOFF (converged, merge not yet started): the reconciler frees the orphaned hold and grants the waiter", async () => {
  const { engine, w, outsideJob, lock, called, startRun, instance } = await boot({ finalize: { [A]: () => ({ finalizeStatus: "waiting_deps" }) }, review: { [A]: parkThenConverge } });
  const converge = await startRun(A, "exclusive");
  await startRun(B, "shared");
  await reviewReady(engine, A);
  assertEquals(instance(converge)?.completed, true, "the convergence instance ended on the merge handoff");
  assertEquals(lock(A), { state: "held", process_key: converge }, "the hold is carried across the handoff");

  // The run is cancelled in the gap before the merge-loop instance exists; the cancel door's release never runs.
  w.raw.prepare(`UPDATE pull_requests SET status = 'cancelled' WHERE pr_key = ?`).run(A);
  assertEquals(lock(B)?.state, "queued", "nothing but the reconciler can free A's hold now");

  const first = await reconcile(w, outsideJob);
  assertEquals(first.released, [{ repo: REPO, runKey: A }]);
  assertEquals(first.granted, [{ repo: REPO, runKey: B }]);
  assertEquals(lock(A)?.state, "released");
  assertEquals(lock(B)?.state, "released", "B was granted through the engine, converged and released");
  assertEquals(called("senior:pr-review", B), 1);

  const second = await reconcile(w, outsideJob);
  assertEquals(second, { released: [], granted: [] }, "a second pass is a no-op");
  assertEquals(liveRows(w), [], "no orphaned hold remains");
});

test("(5) cancel the NEW holder right after a handoff grant (door never released): the reconciler frees it for the next waiter", async () => {
  const { engine, w, outsideJob, lock, called, startRun } = await boot({ review: { [A]: parkThenConverge, [B]: parkThenConverge } });
  await startRun(A, "exclusive");
  const b = await startRun(B, "exclusive");
  await startRun(C, "shared");
  assertEquals([lock(B)?.state, lock(C)?.state], ["queued", "queued"]);

  // A converges and hands the lock to B, which runs a round and parks holding it.
  await reviewReady(engine, A);
  assertEquals(lock(A)?.state, "released");
  assertEquals(lock(B), { state: "held", process_key: b });
  assertEquals(lock(C)?.state, "queued");

  // B is cancelled: the instance is terminated and the terminal state recorded, but the release is lost.
  await engine.cancelInstance({ processInstanceKey: b });
  w.raw.prepare(`UPDATE pull_requests SET status = 'cancelled' WHERE pr_key = ?`).run(B);
  await engine.advanceTime(2 * 60_000);
  assertEquals(lock(C)?.state, "queued", "C's re-check alone cannot overtake B's orphaned hold");

  const first = await reconcile(w, outsideJob);
  assertEquals(first.released, [{ repo: REPO, runKey: B }]);
  assertEquals(first.granted, [{ repo: REPO, runKey: C }]);
  assertEquals(lock(C)?.state, "released", "C was granted, converged and released");
  assertEquals(called("senior:pr-review", C), 1);
  assertEquals(called("senior:pr-review", B), 1, "the cancelled run never resumed");

  assertEquals(await reconcile(w, outsideJob), { released: [], granted: [] });
  assertEquals(liveRows(w), [], "no orphaned hold remains");
});

test("issue #2063: pr.finalize's `head_moved` goes back through the converge gate before the run converges", async () => {
  const { called, lock, startRun, instance } = await boot({ finalize: { [A]: (n) => ({ finalizeStatus: n === 1 ? "head_moved" : "converged" }) } });
  const a = await startRun(A, "shared");
  assertEquals(called("pr.converge-gate", A), 2, "the gate judged the moved head");
  assertEquals(called("pr.finalize", A), 2);
  assertEquals(called("senior:pr-review", A), 1, "the gate decides whether another round is needed");
  assertEquals(called("lock.release", A), 1, "released once, after the second finalize");
  assertEquals(lock(A)?.state, "released");
  assertEquals(instance(a)?.completed, true);
});
