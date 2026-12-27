// Issue #1724: embedded job completions 404'd because handlers outran their job lock — the transport
// read retry backed off with no wall-clock bound, so a run of transient GitHub failures carried the
// handler past the engine's 60 s lock, the engine re-activated the job, and `completeJob` 404'd.
import { test } from "node:test";
import { assert, assertEquals, assertRejects } from "#test-assert";
import { GITHUB_CALL_DEADLINE_MS, githubFetch, retryingGithubWorker, scopedReadRetry } from "./githubTransient.ts";
import type { JobHandler, RegisterWorkerOptions } from "@nanobpm/urban";
import {
  classifyCompleteFailure,
  classifyJobRun,
  completeFailureCounts,
  jobLockOverrunCounts,
  jobLockTimeoutMs,
  jobRetryDeadline,
  LOCK_SAFETY_MARGIN_MS,
  noteJobLockOverrun,
  resetCompleteFailureCounts,
  resetJobLockOverrunCounts,
  runClassifiedDelivery,
  SDK_DEFAULT_JOB_TIMEOUT_MS,
  withCompleteFailureClassifier,
} from "./jobLock.ts";

test("jobLockTimeoutMs derives the lock from the manifest, else the SDK default", () => {
  assertEquals(jobLockTimeoutMs("pr.merge"), 600_000);
  assertEquals(jobLockTimeoutMs("lock.acquire"), SDK_DEFAULT_JOB_TIMEOUT_MS);
  assertEquals(jobLockTimeoutMs(null), SDK_DEFAULT_JOB_TIMEOUT_MS);
  assertEquals(jobRetryDeadline("lock.acquire", 1000), 1000 + SDK_DEFAULT_JOB_TIMEOUT_MS - LOCK_SAFETY_MARGIN_MS);
});

test("classifyJobRun flags a run at/after its lock as lock-expired", () => {
  assertEquals(classifyJobRun("pr.finalize", 59_999), "ok");
  assertEquals(classifyJobRun("pr.finalize", 60_000), "lock-expired");
  assertEquals(classifyJobRun("pr.merge", 120_000), "ok");
});

/** A fake clock the injected sleep advances, so backoff is measured in virtual time. */
function virtualClock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}

test("the worker read retry stops at the job-lock deadline instead of backing off past it", async () => {
  resetJobLockOverrunCounts();
  const clock = virtualClock();
  let calls = 0;
  const handler = retryingGithubWorker(
    async () =>
      scopedReadRetry(true, async () => {
        calls++;
        // Each failing attempt is a slow 25 s network timeout.
        clock.sleep(25_000);
        throw new Error("dial tcp: i/o timeout");
      }),
    { attempts: 10, baseDelayMs: 4_000, sleep: clock.sleep, now: clock.now },
  );
  const warns: unknown[] = [];
  const app = { log: { warn: (...a: unknown[]) => warns.push(a) } };
  await assertRejects(() => handler({ jobType: "pr.finalize" }, app));
  // 25s → +4s backoff → 54s → retrying (+8s) would cross the 55s deadline: stop after 2 attempts.
  assertEquals(calls, 2);
  assert(clock.now() < SDK_DEFAULT_JOB_TIMEOUT_MS, `handler ran ${clock.now()}ms, past its lock`);
  assertEquals(warns.length, 0);
  assertEquals(jobLockOverrunCounts()["pr.finalize"], undefined);
});

test("a handler that still overruns its lock is classified and counted", async () => {
  resetJobLockOverrunCounts();
  const clock = virtualClock();
  const handler = retryingGithubWorker(
    async () => {
      await clock.sleep(61_000);
      return { ok: true };
    },
    { now: clock.now },
  );
  const warns: unknown[][] = [];
  const app = { log: { warn: (...a: unknown[]) => warns.push(a) } };
  assertEquals(await handler({ jobType: "lock.release" }, app), { ok: true });
  await handler({ jobType: "lock.release" }, app);
  assertEquals(jobLockOverrunCounts()["lock.release"], 2);
  assertEquals(warns.length, 2);
  const fields = warns[1]?.[1];
  assert(fields !== null && typeof fields === "object");
  assertEquals(Reflect.get(fields, "lockTimeoutMs"), 60_000);
  assertEquals(Reflect.get(fields, "overrunsForType"), 2);
});

test("each read attempt receives the remaining job-lock budget, so default backoff cannot outrun the lock", async () => {
  resetJobLockOverrunCounts();
  const clock = virtualClock();
  const budgets: (number | undefined)[] = [];
  const handler = retryingGithubWorker(
    async () =>
      scopedReadRetry(true, async (remainingMs) => {
        budgets.push(remainingMs);
        // A transport that honours its budget: a 25 s timeout, cut short at the remaining budget.
        await clock.sleep(Math.min(25_000, remainingMs ?? 25_000));
        throw new Error("dial tcp: i/o timeout");
      }),
    { sleep: clock.sleep, now: clock.now },
  );
  const app = { log: { warn: () => {} } };
  await assertRejects(() => handler({ jobType: "pr.finalize" }, app));
  assert(budgets.every((b) => b !== undefined), "every attempt must be lock-bounded");
  assert(clock.now() < SDK_DEFAULT_JOB_TIMEOUT_MS, `handler ran ${clock.now()}ms, past its lock`);
  assertEquals(jobLockOverrunCounts()["pr.finalize"], undefined);
});

test("a read retry rechecks the job-lock deadline after its backoff", async () => {
  let t = 0;
  let calls = 0;
  const handler = retryingGithubWorker(
    async () =>
      scopedReadRetry(true, async () => {
        calls++;
        throw new Error("dial tcp: i/o timeout");
      }),
    // A sleep that oversleeps (e.g. an event-loop stall) carries the clock past the deadline.
    { attempts: 10, baseDelayMs: 1_000, sleep: async () => void (t += 70_000), now: () => t },
  );
  await assertRejects(() => handler({ jobType: "pr.finalize" }, { log: { warn: () => {} } }));
  assertEquals(calls, 1);
});

test("a long lock never widens a signal-less attempt past the default transport deadline", async () => {
  let seen: number | undefined;
  const handler = retryingGithubWorker(
    async () =>
      scopedReadRetry(true, async (remainingMs) => {
        seen = remainingMs;
        return 1;
      }),
    { now: () => 0, deadline: 595_000 },
  );
  await handler({ jobType: "pr.merge" }, { log: { warn: () => {} } });
  assertEquals(seen, GITHUB_CALL_DEADLINE_MS);
});

test("a caller signal is combined with the remaining lock budget at the token transport", async () => {
  const caller = new AbortController(); // never fires — only the lock budget may cut the read
  let aborted: unknown;
  const hang: typeof fetch = (_u, init) =>
    new Promise((_r, rej) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = init.signal?.reason;
        rej(init.signal?.reason);
      });
    });
  const started = Date.now();
  const handler = retryingGithubWorker(
    async () => githubFetch("https://api.github.com/repos/o/r", { site: "test", signal: caller.signal }, hang),
    { deadline: Date.now() + 50, attempts: 1 },
  );
  await assertRejects(() => handler({ jobType: "pr.finalize" }, { log: { warn: () => {} } }));
  assert(aborted !== undefined, "the lock budget must abort the read despite the caller signal");
  assert(Date.now() - started < 5_000);
});

test("classifyCompleteFailure tells an expired lock from a cancelled instance, a conflict and transport (#1727)", async () => {
  resetCompleteFailureCounts();
  const k1 = { jobKey: "k1" };
  await runClassifiedDelivery(k1, () => noteJobLockOverrun());
  assertEquals(classifyCompleteFailure(404, k1), "lock-expired");
  assertEquals(classifyCompleteFailure(404, k1), "not-found"); // the overrun record is consumed
  assertEquals(classifyCompleteFailure(409, { jobKey: "k2" }), "conflict");
  assertEquals(classifyCompleteFailure(undefined, { jobKey: "k3" }), "transport");
  assertEquals(classifyCompleteFailure(503, { jobKey: "k4" }), "transport");
});

test("withCompleteFailureClassifier hooks every registered worker and keeps the caller's hook (#1727)", async () => {
  resetCompleteFailureCounts();
  const seen: unknown[] = [];
  let captured: RegisterWorkerOptions | undefined;
  let registered: JobHandler | undefined;
  const engine = {
    registerWorker: async (jobType: string, h: JobHandler, options?: RegisterWorkerOptions) => {
      registered = h;
      captured = options;
      return { jobType, unsubscribe: async () => {} };
    },
  };
  const logs: string[] = [];
  withCompleteFailureClassifier(engine, (_l, msg) => logs.push(msg));
  await engine.registerWorker("pr.finalize", () => noteJobLockOverrun(), { timeoutMs: 5, onCompleteFailure: (f) => void seen.push(f.status) });
  assertEquals(captured?.timeoutMs, 5);
  const job = { jobKey: "j1", jobType: "pr.finalize", variables: {} };
  await registered?.(job); // the delivery overruns; the wrapper records it for THIS job object
  await captured?.onCompleteFailure?.({ job, status: 404, cause: new Error("404") });
  await captured?.onCompleteFailure?.({ job: { ...job, jobKey: "j2" }, status: 404, cause: new Error("404") });
  assertEquals(completeFailureCounts(), { "pr.finalize:lock-expired": 1, "pr.finalize:not-found": 1 });
  assertEquals(seen, [404, 404]);
  assertEquals(logs[0], "complete pr.finalize failed (lock-expired)");
});

test("an overlong FAILED handler leaves no overrun marker for its delivery (#1727)", async () => {
  resetCompleteFailureCounts();
  resetJobLockOverrunCounts();
  const clock = virtualClock();
  const handler = retryingGithubWorker(
    async () => {
      await clock.sleep(61_000);
      throw new Error("handler failed");
    },
    { now: clock.now },
  );
  const job = { jobType: "lock.release", jobKey: "dup" };
  await assertRejects(() => runClassifiedDelivery(job, () => handler(job, { log: { warn: () => {} } })));
  assertEquals(classifyCompleteFailure(404, job), "not-found");
});

test("an overlapping redelivery cannot clear an earlier delivery's overrun marker (#1727)", async () => {
  resetCompleteFailureCounts();
  resetJobLockOverrunCounts();
  const clock = virtualClock();
  const app = { log: { warn: () => {} } };
  const slow = retryingGithubWorker(async () => clock.sleep(61_000).then(() => ({ ok: true })), { now: clock.now });
  const fast = retryingGithubWorker(async () => ({ ok: true }), { now: clock.now });
  // Delivery A overruns and resolves; its completion response is still pending when B (same key) runs.
  const a = { jobType: "lock.release", jobKey: "same" };
  const b = { jobType: "lock.release", jobKey: "same" };
  await runClassifiedDelivery(a, () => slow(a, app));
  await runClassifiedDelivery(b, () => fast(b, app));
  // A's delayed 404 is still a lock expiry; B (which did not overrun) classifies on its own record.
  assertEquals(classifyCompleteFailure(404, a), "lock-expired");
  assertEquals(classifyCompleteFailure(404, b), "not-found");
});

test("deliveries running concurrently keep separate overrun records (#1727)", async () => {
  resetCompleteFailureCounts();
  const a = { jobKey: "c" };
  const b = { jobKey: "c" };
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const pa = runClassifiedDelivery(a, async () => {
    await gate;
    noteJobLockOverrun();
  });
  await runClassifiedDelivery(b, async () => {});
  release();
  await pa;
  assertEquals(classifyCompleteFailure(404, b), "not-found");
  assertEquals(classifyCompleteFailure(404, a), "lock-expired");
});
