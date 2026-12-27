// Issue #1901: engine-backed failure-path coverage for the scope-rulings re-check in front of
// `persist-converged` (issue #1821, PR https://github.com/nanobpm/nano-workforce/pull/1896).
// app/scopeGate.test.ts pins the gateway routing with stubbed workers; workers/finalize/worker.test.ts
// pins the ruling fence over doubles. This file joins them: the committed convergence-loop runs on the
// testkit WASM engine with the REAL `pr.scope-rulings`, `pr.scope-rulings-check`, `pr.finalize`,
// `lock.acquire` and `lock.release` handlers over the real shipping schema, and drives the cross-system
// failure paths: finalize failing after the re-check passed, a ruling landing between the re-check and
// the commit, and the repo lock across a loop back through `scope-rulings`.
import { after, test } from "node:test";
import { readFileSync } from "node:fs";
import type { EngineJob } from "@nanobpm/urban/runtime";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { assert, assertEquals } from "#test-assert";
import { lockRow, pr, REPO, world } from "../test/lockWorld.ts";
import acquire from "../workers/lock-acquire/worker.ts";
import release from "../workers/lock-release/worker.ts";
import scopeRulings from "../workers/scope-rulings/worker.ts";
import scopeRulingsCheck from "../workers/scope-rulings-check/worker.ts";
import { makeHandler as makeFinalize } from "../workers/finalize/worker.ts";
import { adjudicationFingerprint } from "./adjudications.ts";
import { wakeLockWaiter } from "./repoLockStore.ts";
import { scopeRulingQuestion } from "./scopeRuling.ts";
import { withAgentResult } from "./supervisorPushBridge.ts";

// The converged-draft promotion (issue #2051) is stubbed: never reach GitHub.
const finalize = withAgentResult(makeFinalize(async () => "not-applicable"));

// Retro is a side effect of a terminal review-only finalize; keep it out of the lock/ruling paths.
process.env.NANO_AUTO_RETRO = "0";

const CONVERGE = readFileSync("resources/processes/convergence-loop.bpmn", "utf8");
type Output = Record<string, unknown>;

const A = "o/r#1";
const B = "o/r#2";

const STUBS: Record<string, Output> = {
  "senior:pr-review": { status: "converged", summary: "done" },
  "senior:adversarial-review": { adversarialFindings: "", adversarialSummary: "" },
  "pr.issue-claim": { claimOutcome: "ours", claimHolders: "", issueClaimedByUs: false, claimTakeover: false },
  "pr.capture-head": { roundEntryHead: "sha" },
  "pr.liveness-check": { prGone: "" },
  "pr.persist-round": {},
  "pr.progress-check": { progressed: true },
  "pr.converge-gate": { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false },
  "senior:scope-classify": { scopeBlocked: false, scopeBlockReason: "" },
  "pr.persist-escalation": { escalated: true },
  "pr.answer-escalation": {},
};

// Review-only (autoMerge=false): finalize's terminal path is the `converged` bookkeeping + lock release.
function vars(prKey: string) {
  return {
    prKey, repo: REPO, prNumber: Number(prKey.split("#")[1]), prUrl: "u", round: 1, maxRounds: 20, reviewWaitTimeout: "PT30M",
    ackRetryRound: 0, ackRetryMax: 2, advPass: 0, advMax: 0, abandonBrief: null, status: null, question: null,
    summary: null, answer: null, scopePending: false, scopeAnswer: null, convergeBlocked: null, convergeBlockReason: null,
    convergeAckOnly: null, reviewStale: null, assessmentPending: null, roundEntryHead: null, huskRetries: 0,
    progressed: true, escalated: null, humanApproval: false, autoMerge: false, convergeOnly: true, lockMode: "exclusive",
  };
}

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

/** A parks on its review wait (round 1 → `waiting`) and converges on round 2, so a second run can be
 *  queued behind A's held lock BEFORE A reaches the paths under test. */
const parkThenConverge = (n: number): Output => (n === 1 ? { status: "waiting", summary: "awaiting review" } : { status: "converged", summary: "done" });

type Hook = (prKey: string, n: number) => Promise<void> | void;

/** Boot the model with the REAL ruling/finalize/lock workers. `beforeFinalize` runs before the real
 *  finalize handler (throw to fail the job); `afterCheck` runs after the real re-check returned. */
async function boot(
  hooks: {
    beforeFinalize?: Hook;
    afterCheck?: Hook;
    /** Runs when the real `lock.release` handler starts, before it releases anything. */
    beforeRelease?: Hook;
    review?: Record<string, (n: number) => Output>;
    /** Wrap the app the REAL finalize sees (e.g. to fail one of its writes mid-handler). */
    finalizeApp?: (app: unknown, prKey: string, n: number) => unknown;
  } = {},
) {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "convergence-loop.bpmn", content: CONVERGE, contentType: "text/xml" }]);
  const w = world(engine);
  const calls: Record<string, Record<string, number>> = {};
  const seen: Record<string, Output[]> = {};
  const count = (type: string, job: EngineJob) => {
    const k = String((job.variables as Output).prKey);
    calls[type] ??= {};
    calls[type][k] = (calls[type][k] ?? 0) + 1;
    (seen[type] ??= []).push({ ...(job.variables as Output) });
    return { k, n: calls[type][k] };
  };
  for (const [type, out] of Object.entries(STUBS)) {
    await engine.registerWorker(type, (job) => {
      const { k, n } = count(type, job);
      const custom = type === "senior:pr-review" ? hooks.review?.[k] : undefined;
      return custom ? custom(n) : out;
    });
  }
  const real = (
    type: string,
    handler: (job: EngineJob, app: unknown) => Promise<unknown>,
    hook?: { before?: Hook; after?: Hook; app?: (app: unknown, prKey: string, n: number) => unknown },
  ) =>
    engine.registerWorker(type, async (job) => {
      const { k, n } = count(type, job);
      await hook?.before?.(k, n);
      const out = (await handler(job, hook?.app ? hook.app(w.app, k, n) : w.app)) as Output;
      await hook?.after?.(k, n);
      return out;
    });
  await real("lock.acquire", (job, app) => acquire(job as never, app as never));
  await real("lock.release", (job, app) => release(job as never, app as never), { before: hooks.beforeRelease });
  await real("pr.scope-rulings", (job, app) => scopeRulings(job as never, app as never));
  await real("pr.scope-rulings-check", (job, app) => scopeRulingsCheck(job as never, app as never), { after: hooks.afterCheck });
  await real("pr.finalize", (job, app) => finalize(job as never, app as never), { before: hooks.beforeFinalize, app: hooks.finalizeApp });

  const startRun = async (prKey: string) => {
    pr(w.raw, prKey, "converging", null);
    const { processInstanceKey } = await engine.createInstance({ processDefinitionId: "convergence-loop", awaitCompletion: false, variables: vars(prKey) });
    w.raw.prepare(`UPDATE pull_requests SET process_key = ? WHERE pr_key = ?`).run(processInstanceKey, prKey);
    await wakeLockWaiter(w.engine, prKey);
    return processInstanceKey;
  };
  /** An operator ruling recorded on the durable adjudication store (what `pr.answer-escalation` writes). */
  const recordRuling = (prKey: string, issue: number) => {
    const question = scopeRulingQuestion({ repo: REPO, prNumber: Number(prKey.split("#")[1]), req: { issue, remainder: "CLI deferred", evidence: [] } });
    w.raw
      .prepare(
        `INSERT INTO pr_adjudications (pr_key, question_fingerprint, answer, adjudicated_by, adjudicated_kind, adjudicated_at, question) VALUES (?, ?, 'close it', 'op', 'human', 't', ?)`,
      )
      .run(prKey, adjudicationFingerprint(question), question);
  };
  const called = (type: string, prKey: string) => calls[type]?.[prKey] ?? 0;
  const prRow = (prKey: string) => w.raw.prepare(`SELECT status, converged_at FROM pull_requests WHERE pr_key = ?`).get(prKey) as { status: string; converged_at: string | null };
  const convergedRounds = (prKey: string) =>
    (w.raw.prepare(`SELECT COUNT(*) AS n FROM rounds WHERE pr_key = ? AND status = 'converged'`).get(prKey) as { n: number }).n;
  const completed = (key: string) =>
    (engine.snapshot() as { instances?: { key?: unknown; completed?: boolean }[] }).instances?.find((i) => String(i.key) === key)?.completed === true;
  const reviewReady = (prKey: string) => engine.publishMessage({ name: "readiness-ready", correlationKey: prKey, variables: {} });
  return { engine, w, seen, reviewReady, called, startRun, recordRuling, prRow, convergedRounds, completed, lock: (k: string) => lockRow(w.raw, k) };
}

test("#1901: a ruling recorded between the re-check and the commit is fenced by the REAL finalize and reclassified on the live set", async () => {
  let rec: ((k: string, i: number) => void) | undefined;
  let roundsBeforeRetry = -1;
  let statusBeforeRetry: string | undefined;
  let rounds: ((k: string) => number) | undefined;
  let row: ((k: string) => { status: string }) | undefined;
  const t = await boot({
    afterCheck: (k, n) => (n === 1 ? rec?.(k, 12) : undefined),
    beforeFinalize: (k, n) => {
      if (n === 2) {
        roundsBeforeRetry = rounds?.(k) ?? -1;
        statusBeforeRetry = row?.(k).status;
      }
    },
  });
  rec = t.recordRuling;
  rounds = t.convergedRounds;
  row = t.prRow;
  const a = await t.startRun(A);
  assertEquals(await t.engine.searchIncidents({ processInstanceKey: a }), []);
  assertEquals(t.called("pr.scope-rulings-check", A), 2, "the re-check passed, then ran again after reclassification");
  assertEquals(t.called("pr.finalize", A), 2, "the first finalize fenced, the second committed");
  assertEquals(t.called("pr.scope-rulings", A), 2, "finalize's rulings_changed routed back through the rebuild");
  const cls = t.seen["senior:scope-classify"];
  assertEquals(cls.length, 2, "the classifier re-ran");
  assertEquals(cls[0].scopeRulings ?? null, null, "first classification saw no ruling");
  assert(String(cls[1].scopeRulings).includes("close it"), "the reclassification saw the live ruling");
  assertEquals(roundsBeforeRetry, 0, "the fenced attempt withdrew its provisional round before the second finalize");
  assertEquals(statusBeforeRetry, "converging");
  assertEquals(t.convergedRounds(A), 1, "the fenced attempt withdrew its provisional round; exactly one committed");
  assertEquals(t.prRow(A).status, "converged");
  assertEquals(t.called("lock.release", A), 1, "released exactly once, at the terminal commit");
  assertEquals(t.lock(A)?.state, "released");
  assert(t.completed(a), "the run completed");
});

test("#1901: finalize failing AFTER the re-check passed keeps the lock held and commits nothing until the retry succeeds", async () => {
  let bDuringRetry: string | undefined;
  let lockOf: ((k: string) => { state?: string } | undefined) | undefined;
  const t = await boot({
    review: { [A]: parkThenConverge },
    beforeFinalize: (k, n) => {
      if (k !== A) return;
      if (n === 1) throw new Error("transient: data layer unavailable");
      bDuringRetry = lockOf?.(B)?.state;
    },
  });
  lockOf = t.lock;
  const a = await t.startRun(A);
  assertEquals(t.lock(A)?.state, "held", "A holds the lock, parked on its review wait");
  await t.startRun(B);
  assertEquals(t.lock(B)?.state, "queued", "B queues behind A's hold");
  await t.reviewReady(A);
  assertEquals(bDuringRetry, "queued", "B stayed queued while A's finalize failed and retried");
  // The engine retries the failed job (retries remain); the retry runs the real handler to completion.
  assert(t.called("pr.finalize", A) >= 2, "the failed finalize job was retried");
  assertEquals(t.called("pr.scope-rulings-check", A), 1, "a job retry does not re-enter the re-check");
  assertEquals(t.seen["senior:scope-classify"].filter((v) => v.prKey === A).length, 1, "no reclassification for a plain failure");
  assertEquals(t.convergedRounds(A), 1, "exactly one converged round across the failed attempt and its retry");
  assertEquals(t.prRow(A).status, "converged");
  assertEquals(t.called("lock.release", A), 1);
  assertEquals(t.lock(A)?.state, "released");
  assertEquals(t.lock(B)?.state, "released", "the waiter was granted only after A's terminal release, and converged");
  assert(t.completed(a));
});

test("#1901: finalize failing with no retries left raises an incident while the hold survives and nothing is committed", async () => {
  const t = await boot({
    review: { [A]: parkThenConverge },
    beforeFinalize: (k) => {
      if (k === A) throw new Error("data layer unavailable");
    },
  });
  const a = await t.startRun(A);
  await t.startRun(B);
  assertEquals(t.lock(B)?.state, "queued", "B queues behind A's hold");
  await t.reviewReady(A);
  const incidents = await t.engine.searchIncidents({ processInstanceKey: a });
  assertEquals(incidents.length, 1, "the exhausted finalize job surfaces as an incident");
  assertEquals(incidents[0].elementId, "persist-converged");
  assertEquals(t.convergedRounds(A), 0, "nothing committed");
  assertEquals(t.prRow(A).status, "converging");
  assertEquals(t.called("lock.release", A), 0, "a failed commit never releases the hold");
  assertEquals(t.lock(A)?.state, "held");
  assertEquals(t.lock(B)?.state, "queued", "the waiter stays queued behind the failed commit");
  assert(!t.completed(a), "the run parks on the incident instead of completing");
});

test("#1901: the gw-rulings-changed loop back through scope-rulings keeps the hold (no release, no re-acquire) until the terminal commit", async () => {
  let rec: ((k: string, i: number) => void) | undefined;
  // The ruling lands during the first classification, BEFORE the re-check runs: the real re-check
  // reports it and gw-rulings-changed routes back through scope-rulings.
  const t = await boot({ review: { [A]: parkThenConverge } });
  rec = t.recordRuling;
  let bAtSecondClassify: string | undefined;
  let releasesAtSecondClassify = -1;
  let acquiresAtFirstClassify = -1;
  let lockAtSecondClassify: string | undefined;
  await t.engine.registerWorker("senior:scope-classify", (job) => {
    const k = String((job.variables as Output).prKey);
    (t.seen["senior:scope-classify"] ??= []).push({ ...(job.variables as Output) });
    // Observe and inject only for A: B's own run re-enters this worker and must not overwrite A's snapshots.
    if (k !== A) return { scopeBlocked: false, scopeBlockReason: "" };
    const n = t.seen["senior:scope-classify"].filter((v) => v.prKey === k).length;
    if (n === 1) {
      acquiresAtFirstClassify = t.called("lock.acquire", k);
      rec?.(k, 12);
    }
    if (n === 2) {
      releasesAtSecondClassify = t.called("lock.release", k);
      lockAtSecondClassify = t.lock(k)?.state;
      bAtSecondClassify = t.lock(B)?.state;
    }
    return { scopeBlocked: false, scopeBlockReason: "" };
  });
  const a = await t.startRun(A);
  await t.startRun(B);
  assertEquals(t.lock(B)?.state, "queued", "B queues behind A's hold");
  await t.reviewReady(A);
  assertEquals(bAtSecondClassify, "queued", "B stayed queued through A's reclassification loop");
  assertEquals(await t.engine.searchIncidents({ processInstanceKey: a }), []);
  assertEquals(t.called("pr.scope-rulings-check", A), 2, "changed, then stable");
  assertEquals(t.called("pr.finalize", A), 1, "finalize only ran once the set was stable");
  assertEquals(t.called("pr.scope-rulings", A), 2);
  assertEquals(releasesAtSecondClassify, 0, "the loop back did not release the hold");
  assertEquals(lockAtSecondClassify, "held");
  assertEquals(t.called("lock.acquire", A), acquiresAtFirstClassify, "and did not re-acquire it");
  assertEquals(t.called("lock.release", A), 1);
  assertEquals(t.lock(A)?.state, "released");
  assertEquals(t.lock(B)?.state, "released", "the waiter was granted after A's single terminal release");
  assertEquals(t.convergedRounds(A), 1);
});

// Issue #1926: the failures above throw BEFORE the real finalize writes anything. Here the real handler
// fails AFTER a partial write: `ensurePr` and the provisional converged `rounds` insert have landed, and
// the terminal `pull_requests` bookkeeping update throws. The engine retries the job, and the retry must
// reuse the round this run already wrote (one converged round), release the lock once, and only then
// grant the waiter.
test("#1926: finalize failing AFTER a partial write is retried to exactly one converged round, one release and the waiter granted", async () => {
  let roundsAfterFailure = -1;
  let statusAfterFailure: string | undefined;
  let bAfterFailure: string | undefined;
  let aAfterFailure: string | undefined;
  let releasesAfterFailure = -1;
  let bAtRelease: string | undefined;
  let aAtRelease: string | undefined;
  let probe: { rounds: (k: string) => number; row: (k: string) => { status: string }; lock: (k: string) => { state?: string } | undefined; called: (t: string, k: string) => number } | undefined;
  let failedUpdate = false;
  const t = await boot({
    review: { [A]: parkThenConverge },
    beforeFinalize: (k, n) => {
      if (k !== A || n !== 2 || probe == null) return;
      // State between the failed attempt and its retry.
      roundsAfterFailure = probe.rounds(k);
      statusAfterFailure = probe.row(k).status;
      bAfterFailure = probe.lock(B)?.state;
      aAfterFailure = probe.lock(k)?.state;
      releasesAfterFailure = probe.called("lock.release", k);
    },
    beforeRelease: (k) => {
      if (k !== A || probe == null) return;
      bAtRelease = probe.lock(B)?.state;
      aAtRelease = probe.lock(k)?.state;
    },
    finalizeApp: (app, k, n) => {
      if (k !== A || n !== 1) return app;
      const base = app as { data: { table: (name: string, key: string) => Record<string, unknown> } };
      const data = new Proxy(base.data, {
        get(target, prop, recv) {
          if (prop !== "table") return Reflect.get(target, prop, recv);
          return (name: string, key: string) => {
            const tbl = target.table(name, key);
            if (name !== "pull_requests") return tbl;
            return new Proxy(tbl, {
              get(ti, p, r) {
                if (p !== "update") return Reflect.get(ti, p, r);
                const update = Reflect.get(ti, p, r) as (key: unknown, patch: Record<string, unknown>) => Promise<unknown>;
                // Fail ONLY A's terminal converged bookkeeping write; forward every other update.
                return async (key: unknown, patch: Record<string, unknown>) => {
                  if (key !== A || patch?.status !== "converged") return update.call(ti, key, patch);
                  failedUpdate = true;
                  throw new Error("transient: data layer unavailable mid-finalize");
                };
              },
            });
          };
        },
      });
      return { ...base, data };
    },
  });
  probe = { rounds: t.convergedRounds, row: t.prRow, lock: t.lock, called: t.called };
  const a = await t.startRun(A);
  assertEquals(t.lock(A)?.state, "held", "A holds the lock, parked on its review wait");
  await t.startRun(B);
  assertEquals(t.lock(B)?.state, "queued", "B queues behind A's hold");
  await t.reviewReady(A);
  assert(failedUpdate, "the first finalize failed on its terminal bookkeeping write");
  assertEquals(roundsAfterFailure, 1, "the failed attempt left its provisional converged round behind (a partial write)");
  assertEquals(statusAfterFailure, "converging", "the terminal bookkeeping never landed on the failed attempt");
  assertEquals(releasesAfterFailure, 0, "the failed attempt did not release the hold");
  assertEquals(aAfterFailure, "held", "A still held its lock between the failed attempt and its retry (no direct early release)");
  assertEquals(bAfterFailure, "queued", "B stayed queued between the failed attempt and its retry");
  assertEquals(await t.engine.searchIncidents({ processInstanceKey: a }), []);
  assertEquals(t.called("pr.finalize", A), 2, "the engine retried the partially-written finalize once");
  assertEquals(t.called("pr.scope-rulings-check", A), 1, "a job retry (not a reclassification loop) re-ran finalize");
  assertEquals(t.seen["senior:scope-classify"].filter((v) => v.prKey === A).length, 1, "no reclassification after the partial write");
  assertEquals(t.convergedRounds(A), 1, "the retry reused the partial round: exactly one converged round");
  assertEquals(t.prRow(A).status, "converged");
  assertEquals(t.called("lock.release", A), 1, "exactly one lock release");
  assertEquals(bAtRelease, "queued", "B was still queued when A's real lock.release started (no grant between the retry and the release)");
  assertEquals(aAtRelease, "held", "A still held its lock when its real lock.release started (the retry did not release it directly)");
  assertEquals(t.lock(A)?.state, "released");
  assertEquals(t.lock(B)?.state, "released", "the waiter was granted after A's terminal release, and converged");
  assertEquals(t.prRow(B).status, "converged", "the granted waiter actually ran to convergence");
  assert(t.completed(a), "the run completed");
});
