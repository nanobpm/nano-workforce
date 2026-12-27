// Issue #1717: the activation collector owns the shared open-agent-job scan on an independent, fixed
// 60s start-to-start cadence — immune to a slow reconciliation pass — single-flighted, bounded, and
// cleanly stoppable. Every test runs on a deterministic simulated clock.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { type CollectorTimers, createActivationCollector, type ScanOutcome } from "./activationCollector.ts";
import { pollAgentActivationsImpl } from "./activationPasses.ts";

const MIN = 60_000;

/** A simulated clock: timers fire in time order as `advance` moves the clock; microtasks drain between. */
function fakeClock(start = 1_700_000_000_000) {
  let now = start;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const t: CollectorTimers = {
    now: () => now,
    setTimeout(fn, ms) {
      const id = ++seq;
      timers.set(id, { at: now + Math.max(0, ms), fn });
      return () => timers.delete(id);
    },
  };
  return {
    t,
    now: () => now,
    pending: () => timers.size,
    async advance(ms: number) {
      const target = now + ms;
      await flush();
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | undefined;
        for (const e of timers) if (e[1].at <= target && (!next || e[1].at < next[1].at)) next = e;
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
        await flush();
      }
      now = target;
      await flush();
    },
  };
}

function deferred<T>() {
  let resolve: (v: T) => void = () => {};
  let reject: (e: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("samples once per minute while a reconciliation pass is held open for >4 minutes", async () => {
  const clock = fakeClock();
  const samples: number[] = [];
  const c = createActivationCollector({
    timers: clock.t,
    scan: () => {
      samples.push(clock.now());
      return Promise.resolve<ScanOutcome>("complete");
    },
  });
  // The old coupling: the main loop awaits a reconciliation pass that never settles in this window.
  const reconciliation = deferred<void>();
  let reconciled = false;
  void reconciliation.promise.then(() => {
    reconciled = true;
  });
  const t0 = clock.now();
  c.start();
  await clock.advance(4 * MIN + 30_000);
  assertEquals(reconciled, false, "reconciliation is still held open");
  assertEquals(samples.map((s) => s - t0), [0, MIN, 2 * MIN, 3 * MIN, 4 * MIN], "immediate start + fixed minute cadence");
  assertEquals(c.health().phase, "healthy");
  reconciliation.resolve();
  await c.stop();
});

test("a slow scan skips missed ticks without a burst and keeps the start-to-start grid", async () => {
  const clock = fakeClock();
  const starts: number[] = [];
  let slow = deferred<ScanOutcome>();
  const c = createActivationCollector({
    timers: clock.t,
    timeoutMs: 10 * MIN,
    scan: () => {
      starts.push(clock.now());
      return starts.length === 1 ? slow.promise : Promise.resolve<ScanOutcome>("complete");
    },
  });
  const t0 = clock.now();
  c.start();
  await clock.advance(2 * MIN + 30_000); // ticks at 1m and 2m fall while the first scan runs
  assertEquals(starts.length, 1, "single flight: no overlapping scan");
  assertEquals(c.health().skippedTicks, 2);
  slow.resolve("complete");
  await clock.advance(1);
  assertEquals(c.health().phase, "slow");
  assertEquals(starts.length, 1, "no catch-up burst when the slow scan finishes");
  await clock.advance(MIN);
  assertEquals(starts.map((s) => s - t0), [0, 3 * MIN], "resumes on the original minute grid");
  slow = deferred();
  await c.stop();
});

test("a hung scan is aborted at the timeout, counts as failed and cannot report a fresh sample", async () => {
  const clock = fakeClock();
  let sawAbort = false;
  let calls = 0;
  const c = createActivationCollector({
    timers: clock.t,
    timeoutMs: 30_000,
    scan: (signal) => {
      calls++;
      if (calls > 1) return Promise.resolve<ScanOutcome>("complete");
      // Hangs forever, but reports "complete" if it ever resumes after the abort.
      return new Promise<ScanOutcome>((resolve) => {
        signal.addEventListener("abort", () => {
          sawAbort = true;
          resolve("complete");
        });
      });
    },
  });
  c.start();
  await clock.advance(31_000);
  assertEquals(sawAbort, true);
  assertEquals(c.health().phase, "failed");
  assertEquals(c.health().lastSuccessAt, null, "an aborted scan never counts as fresh");
  await clock.advance(MIN);
  assertEquals(c.health().phase, "recovered", "the next tick recovers");
  assertEquals(c.health().consecutiveFailures, 0);
  await c.stop();
});

test("errors and incomplete scans are failures; the loop keeps going and reports recovery", async () => {
  const clock = fakeClock();
  const script: Array<ScanOutcome | "throw"> = ["throw", "incomplete", "complete", "complete"];
  const c = createActivationCollector({
    timers: clock.t,
    scan: () => {
      const next = script.shift();
      return next === "throw" ? Promise.reject(new Error("secret-bearing detail")) : Promise.resolve<ScanOutcome>(next ?? "complete");
    },
  });
  assertEquals(c.health().phase, "starting");
  c.start();
  await clock.advance(1);
  assertEquals([c.health().phase, c.health().consecutiveFailures], ["failed", 1]);
  await clock.advance(MIN);
  assertEquals([c.health().phase, c.health().consecutiveFailures], ["failed", 2]);
  await clock.advance(MIN);
  assertEquals(c.health().phase, "recovered");
  await clock.advance(MIN);
  assertEquals(c.health().phase, "healthy");
  assertEquals(JSON.stringify(c.health()).includes("secret"), false, "health carries no error details");
  await c.stop();
});

test("stop aborts the in-flight scan, settles, and schedules nothing further", async () => {
  const clock = fakeClock();
  let calls = 0;
  let aborted = false;
  const c = createActivationCollector({
    timers: clock.t,
    scan: (signal) => {
      calls++;
      return new Promise<ScanOutcome>((resolve) =>
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve("incomplete");
        })
      );
    },
  });
  c.start();
  await clock.advance(10_000);
  await c.stop();
  assertEquals(aborted, true);
  assertEquals(c.health().phase, "stopped");
  assertEquals(clock.pending(), 0, "no timer left behind");
  await clock.advance(5 * MIN);
  assertEquals(calls, 1);
});

test("start is idempotent: no duplicate schedule", async () => {
  const clock = fakeClock();
  let calls = 0;
  const c = createActivationCollector({
    timers: clock.t,
    scan: () => {
      calls++;
      return Promise.resolve<ScanOutcome>("complete");
    },
  });
  c.start();
  c.start();
  await clock.advance(3 * MIN);
  assertEquals(calls, 4);
  await c.stop();
});

test("pollAgentActivationsImpl writes no sample when its signal is aborted mid-scan", async () => {
  const { memDataFor } = await import("../test/worldDb.ts");
  const { data, db } = memDataFor(["119_agent_job_activations.sql", "173_capacity_samples.sql"]);
  const ac = new AbortController();
  const prev = globalThis.fetch;
  globalThis.fetch = (() => {
    ac.abort();
    return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
  }) as typeof fetch;
  try {
    assertEquals(await pollAgentActivationsImpl(data, "http://engine/v2", {}, ac.signal), "incomplete");
  } finally {
    globalThis.fetch = prev;
  }
  assertEquals(db.prepare("SELECT 1 FROM capacity_samples").all().length, 0);
});

test("pollAgentActivationsImpl reports a non-OK engine answer as incomplete", async () => {
  const { memDataFor } = await import("../test/worldDb.ts");
  const { data } = memDataFor(["119_agent_job_activations.sql", "173_capacity_samples.sql"]);
  const prev = globalThis.fetch;
  globalThis.fetch = (() => Promise.resolve(new Response("no", { status: 503 }))) as typeof fetch;
  try {
    assertEquals(await pollAgentActivationsImpl(data, "http://engine/v2", {}), "incomplete");
  } finally {
    globalThis.fetch = prev;
  }
});

test("a timed-out scan that ignores its signal keeps the single-flight guard until it settles", async () => {
  const clock = fakeClock();
  const first = deferred<ScanOutcome>();
  let calls = 0;
  let concurrent = 0;
  let maxConcurrent = 0;
  const c = createActivationCollector({
    timers: clock.t,
    timeoutMs: 30_000,
    scan: async () => {
      calls++;
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      try {
        return calls === 1 ? await first.promise : "complete";
      } finally {
        concurrent--;
      }
    },
  });
  c.start();
  await clock.advance(31_000);
  assertEquals(c.health().phase, "failed", "timeout is recorded on time");
  await clock.advance(2 * MIN);
  assertEquals(calls, 1, "no overlapping scan while the timed-out one is still running");
  assertEquals(c.health().skippedTicks, 2);
  let stopped = false;
  const stopping = c.stop().then(() => {
    stopped = true;
  });
  await clock.advance(0);
  assertEquals(stopped, false, "stop waits for the real scan to settle");
  first.resolve("complete");
  await stopping;
  assertEquals(maxConcurrent, 1);
  assertEquals(c.health().lastSuccessAt, null, "the late completion never counts as fresh");
});

test("a scan running past its next slot reports slow with its current elapsed time", async () => {
  const clock = fakeClock();
  const second = deferred<ScanOutcome>();
  let calls = 0;
  const c = createActivationCollector({
    timers: clock.t,
    timeoutMs: 110_000,
    scan: () => (++calls === 1 ? Promise.resolve<ScanOutcome>("complete") : second.promise),
  });
  c.start();
  await clock.advance(MIN);
  assertEquals(c.health().phase, "healthy", "in flight but within its slot");
  await clock.advance(MIN + 5_000);
  assertEquals(c.health().phase, "slow");
  assertEquals(c.health().lastDurationMs, MIN + 5_000);
  second.resolve("complete");
  await c.stop();
});

test("while a scan overruns, health reports slow with the overrun counters (issue #1729)", async () => {
  const clock = fakeClock();
  const second = deferred<ScanOutcome>();
  let calls = 0;
  const c = createActivationCollector({
    timers: clock.t,
    timeoutMs: 10 * MIN,
    scan: () => (++calls === 1 ? Promise.resolve<ScanOutcome>("complete") : second.promise),
  });
  const t0 = clock.now();
  c.start();
  await clock.advance(MIN); // second scan starts at t0+1m and hangs
  await clock.advance(2 * MIN + 30_000); // ticks at 2m and 3m are skipped while it overruns
  const h = c.health();
  assertEquals({ ...h, startedAt: (h.startedAt ?? 0) - t0, lastAttemptAt: (h.lastAttemptAt ?? 0) - t0, lastSuccessAt: (h.lastSuccessAt ?? 0) - t0 }, {
    phase: "slow",
    intervalMs: MIN,
    startedAt: 0,
    lastAttemptAt: MIN,
    lastSuccessAt: 0,
    lastDurationMs: 2 * MIN + 30_000,
    consecutiveFailures: 0,
    skippedTicks: 2,
  });
  assertEquals(calls, 2, "single flight while overrunning");
  second.resolve("complete");
  await clock.advance(1);
  assertEquals([c.health().phase, c.health().lastDurationMs], ["slow", 2 * MIN + 30_000], "completion keeps slow");
  await c.stop();
});

test("startActivationCollector publishes and starts the collector; null opts publishes none (issue #1729)", async () => {
  const { startActivationCollector, currentCollectorHealth, setCurrentActivationCollector } = await import("./activationCollector.ts");
  const clock = fakeClock();
  let calls = 0;
  const c = startActivationCollector({
    timers: clock.t,
    scan: () => {
      calls++;
      return Promise.resolve<ScanOutcome>("complete");
    },
  });
  await clock.advance(1);
  assertEquals(calls, 1, "started: immediate first scan");
  assertEquals(currentCollectorHealth()?.phase, "healthy", "published for the health read");
  await c?.stop();
  assertEquals(currentCollectorHealth()?.phase, "stopped");
  assertEquals(clock.pending(), 0);
  assertEquals(startActivationCollector(null), null);
  assertEquals(currentCollectorHealth(), null, "no data layer → no collector published");
  setCurrentActivationCollector(null);
});

test("main.ts wires the collector through startActivationCollector and stops it on shutdown (issue #1729)", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../main.ts", import.meta.url), "utf8");
  assertEquals(/const activationCollector = startActivationCollector\(\s*app\.data/.test(src), true, "boot wiring");
  const drain = src.slice(src.indexOf("async function drainAndExit"));
  assertEquals(/await activationCollector\?\.stop\(\)/.test(drain.slice(0, drain.indexOf("\n}\n"))), true, "stopped in drainAndExit");
  assertEquals(/createActivationCollector\(/.test(src), false, "no second wiring path in main.ts");
});
