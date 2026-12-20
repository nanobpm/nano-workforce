// Issue #1724: embedded job completions 404'd because handlers outran their job lock — the transport
// read retry backed off with no wall-clock bound, so a run of transient GitHub failures carried the
// handler past the engine's 60 s lock, the engine re-activated the job, and `completeJob` 404'd.
import { test } from "node:test";
import { assert, assertEquals, assertRejects } from "#test-assert";
import { retryingGithubWorker, scopedReadRetry } from "./githubTransient.ts";
import {
  classifyJobRun,
  jobLockOverrunCounts,
  jobLockTimeoutMs,
  jobRetryDeadline,
  LOCK_SAFETY_MARGIN_MS,
  resetJobLockOverrunCounts,
  SDK_DEFAULT_JOB_TIMEOUT_MS,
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
