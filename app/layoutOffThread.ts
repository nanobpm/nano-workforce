// app/layoutOffThread.ts — the ONE canonical off-main-thread bridge to the CPU-bound BPMN autolayout
// (`layoutBpmn` → `bpmn-auto-layout`), issue #854.
//
// WHY: `layoutBpmn` is superlinear in node/edge count and, run inline on the event loop, blocked the
// whole app (no HTTP, no poll passes) for the entire layout — ~52s on the engine host, >4min under load on a
// 54-node delivery graph, a hard lock-up the operator had to kill mid-launch (#852). This module runs
// the layout in a `node:worker_threads` worker so the main loop keeps ticking, and BOUNDS it with a
// timeout that TERMINATES the worker on expiry so a pathological graph fails the launch CLEANLY
// instead of hanging forever.
//
// `layoutDeliveryDiagram` (app/deliveryGraphCompiler.ts) — the single layout entry point BOTH the
// dispatch path (`dispatchDeliveryGraphRun` → `compileDeliveryGraph`) and the preview path
// (`previewProposalBpmn` → `compileDeliveryGraph`) funnel through — calls `layoutBpmnOffThread` here,
// so there is exactly ONE place the autolayout runs and exactly ONE timeout/termination policy.

import { Worker } from "node:worker_threads";
import { readEnvOr } from "./contracts.ts";

/** Node's `setTimeout` delay ceiling (a signed 32-bit ms value). A delay above this silently wraps to
 * 1ms (emitting `TimeoutOverflowWarning`), so an over-large override would abort layouts IMMEDIATELY
 * instead of extending the bound — a value that large is treated as garbage and degrades to the
 * registered default. */
const MAX_TIMER_MS = 2_147_483_647;

/** The registered default, resolved once from the schema (empty env ⇒ registry `default`) so the
 * invalid-override fallback and the timeout message stay single-sourced — not a literal `300000`
 * duplicated here that would drift from `ENV_CONTRACTS`. Mirrors `cloneTimeoutMs` in
 * `app/repoEnvelope.ts`. */
const envDefaultLayoutTimeoutMs = Number(readEnvOr("NANO_DELIVERY_LAYOUT_TIMEOUT_MS", "300000", {}));

/** Resolve the layout timeout (ms) from `NANO_DELIVERY_LAYOUT_TIMEOUT_MS` (registered default 300000
 * = 5 min), degrading to the registered default for any value that is non-positive, garbage, or above
 * Node's timer ceiling ({@link MAX_TIMER_MS} — an overflow would wrap to 1ms and abort every layout).
 * Read per call so an operator can retune it without a restart; the layout is rare (dispatch/preview),
 * so the lookup cost is irrelevant. */
export function layoutTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const raw = Number(readEnvOr("NANO_DELIVERY_LAYOUT_TIMEOUT_MS", "300000", env));
  return Number.isFinite(raw) && raw > 0 && raw <= MAX_TIMER_MS ? raw : envDefaultLayoutTimeoutMs;
}

/** A sanity ceiling on the concurrency bound: a value this large is effectively unbounded and is
 * treated as garbage (degrading to the registered default) rather than honoured — the whole point of
 * the bound is to keep concurrent CPU-bound layouts SMALL. */
const MAX_LAYOUT_CONCURRENCY = 1024;

/** The registered default concurrency, resolved once from the schema (empty env ⇒ registry `default`)
 * so the invalid-override fallback stays single-sourced — not a literal duplicated here that would
 * drift from `ENV_CONTRACTS`. Mirrors {@link envDefaultLayoutTimeoutMs}. */
const envDefaultLayoutMaxConcurrency = Number(readEnvOr("NANO_DELIVERY_LAYOUT_MAX_CONCURRENCY", "2", {}));

/** Resolve the max number of concurrent layout workers from `NANO_DELIVERY_LAYOUT_MAX_CONCURRENCY`
 * (registered default 2), degrading to the registered default for any value that is non-integer,
 * non-positive, garbage, or above {@link MAX_LAYOUT_CONCURRENCY}. Mirrors {@link layoutTimeoutMs}'s
 * fail-safe parsing so a bad override can never make the bound 0/∞ (either of which defeats it). */
export function layoutMaxConcurrency(env: Record<string, string | undefined> = process.env): number {
  const raw = Number(readEnvOr("NANO_DELIVERY_LAYOUT_MAX_CONCURRENCY", "2", env));
  return Number.isInteger(raw) && raw > 0 && raw <= MAX_LAYOUT_CONCURRENCY ? raw : envDefaultLayoutMaxConcurrency;
}

/** A minimal FIFO counting semaphore: at most `max` holders run concurrently, the rest queue in
 * arrival order. Bounds how many CPU-bound layout workers exist at once so a burst of overlapping
 * preview/dispatch layouts cannot spawn an UNBOUNDED number of superlinear workers and saturate
 * CPU/memory — the very starvation this off-thread move exists to prevent (issue #854). Each
 * `acquire()` resolves with an idempotent `release` that hands the freed slot to the next waiter. */
export class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  private readonly max: number;

  constructor(max: number) {
    if (!Number.isInteger(max) || max < 1) {
      throw new Error(`Semaphore: max must be a positive integer, got ${String(max)}`);
    }
    this.max = max;
  }

  /** Wait (FIFO) for a slot, then return a one-shot `release`. Always `release()` in a `finally` so a
   * rejecting holder cannot leak its slot and wedge every queued layout behind it.
   *
   * `deadline` (absolute epoch ms, optional): a queued waiter still unadmitted at the deadline is
   * REMOVED from the queue and the acquire rejects — an expired request never takes a slot (issue
   * #1005 review: queueing must not exceed the caller's total layout budget). */
  async acquire(deadline?: number, now: () => number = Date.now): Promise<() => void> {
    await new Promise<void>((resolve, reject) => {
      if (this.active < this.max) {
        this.active++;
        resolve();
        return;
      }
      if (deadline !== undefined && deadline - now() <= 0) {
        reject(new Error("Semaphore: deadline expired before a slot was available"));
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter = () => {
        if (timer) clearTimeout(timer);
        this.active++;
        resolve();
      };
      this.waiters.push(waiter);
      if (deadline !== undefined) {
        timer = setTimeout(
          () => {
            const i = this.waiters.indexOf(waiter);
            if (i === -1) return; // already admitted
            this.waiters.splice(i, 1);
            reject(new Error("Semaphore: deadline expired while queued for a slot"));
          },
          Math.min(MAX_TIMER_MS, Math.max(0, deadline - now())),
        );
        timer.unref?.();
      }
    });
    let released = false;
    return () => {
      if (released) return; // idempotent: a double release must not free a slot it never held
      released = true;
      this.active--;
      this.waiters.shift()?.();
    };
  }
}

/** The ONE shared gate bounding concurrent layout workers, sized lazily on first use from
 * {@link layoutMaxConcurrency}. A singleton so EVERY `layoutBpmnOffThread` call — across both the
 * dispatch and preview paths — contends for the same small pool of slots. */
let layoutGate: Semaphore | undefined;
function layoutConcurrencyGate(): Semaphore {
  if (!layoutGate) layoutGate = new Semaphore(layoutMaxConcurrency());
  return layoutGate;
}

/** The worker message shape: a laid-out XML payload on success, or a server-side error string. */
type LayoutWorkerMessage = { ok: true; laidOut: string } | { ok: false; error: string };

/** Idle PERSISTENT layout workers (issue #1469). Spawning a worker costs ~0.8s (TS strip + importing
 * `@nanobpm/urban`/bpmn-auto-layout) even for a two-node diagram, so a worker that finished a layout
 * cleanly is parked here and reused by the next layout instead of being terminated. The pool never
 * exceeds {@link layoutMaxConcurrency}: a worker is only checked out while its caller holds a
 * {@link Semaphore} slot. Idle workers are `unref()`'d so they never keep the process alive; a worker
 * that timed out, errored or exited is terminated and DISCARDED (never returned here), so the #854
 * hang protection is unchanged — the next layout gets a fresh worker. */
const idleLayoutWorkers: Worker[] = [];

/** Pooled workers that have errored or exited (issue #1469 review). Node can deliver
 * `message → exit` before the caller's `finally` runs, so the lifetime `exit` handler finds nothing
 * idle to evict; recording the death here lets the re-pool step refuse a dead worker. */
const deadLayoutWorkers = new WeakSet<Worker>();

let pooledWorkerFactory: () => Worker = () => new Worker(new URL("./layoutWorker.ts", import.meta.url));

/** Test seam: replace (or, with no argument, restore) the factory that builds POOLED workers, so a
 * test can supply a controllable fixture (e.g. one that withholds its reply). */
export function setPooledLayoutWorkerFactory(factory?: () => Worker): void {
  pooledWorkerFactory = factory ?? (() => new Worker(new URL("./layoutWorker.ts", import.meta.url)));
}

/** Spawn a pooled worker with LIFETIME `error`/`exit` handlers (issue #1469 review). The per-request
 * handlers are detached once a layout settles, so without these an error raised while the worker sits
 * idle would be an unhandled Worker `error` (crashing the app) and an idle exit would leave a dead
 * worker available for checkout. Both evict the worker from the idle pool. */
function spawnPooledLayoutWorker(): Worker {
  const worker = pooledWorkerFactory();
  const evict = (): void => {
    const i = idleLayoutWorkers.indexOf(worker);
    if (i !== -1) idleLayoutWorkers.splice(i, 1);
  };
  worker.on("error", () => {
    deadLayoutWorkers.add(worker);
    evict();
    void worker.terminate();
  });
  worker.on("exit", () => {
    deadLayoutWorkers.add(worker);
    evict();
  });
  return worker;
}

/** Terminate every idle pooled layout worker (tests / clean shutdown). In-flight layouts are
 * unaffected; their worker is discarded or re-pooled when they settle. */
export async function shutdownLayoutPool(): Promise<void> {
  const workers = idleLayoutWorkers.splice(0);
  await Promise.all(workers.map((w) => w.terminate()));
}

/** Number of idle pooled layout workers (test observability). */
export function idleLayoutWorkerCount(): number {
  return idleLayoutWorkers.length;
}

/** Run `layoutBpmn(semanticBpmn)` in a `worker_threads` worker, OFF the main event loop,
 * bounded by `timeoutMs`. Resolves with the laid-out XML; rejects (and TERMINATES the worker — the
 * bound that stops a runaway layout) on timeout, a worker error, an early exit, or a layout failure
 * reported by the worker. By default the worker comes from a small persistent pool (issue #1469): a
 * worker that delivered its result is parked idle (unref'd) for reuse; any worker that timed out,
 * errored or exited is terminated and replaced, so no runaway isolate survives a call. At most
 * {@link layoutMaxConcurrency} workers run at once (the shared
 * {@link Semaphore} gate) — a burst of overlapping preview/dispatch layouts queues for a slot rather
 * than spawning an unbounded number of superlinear CPU-bound workers that would saturate the host.
 * Without `opts.deadline`, the timeout covers only the ACTUAL layout (it starts after a slot is
 * acquired). With `opts.deadline` (absolute epoch ms — the caller's TOTAL budget, issue #1005), queue
 * time IS charged: an unadmitted request is dropped from the queue at the deadline, and the worker runs
 * for at most `min(timeoutMs, deadline - now)` once admitted.
 *
 * `spawnWorker` is an injectable seam: when supplied, the call runs a ONE-SHOT worker from it (the
 * worker reads `workerData`, and is always terminated afterwards) so a test can force a SYNCHRONOUS
 * construction failure — `new Worker(...)` can throw (e.g. `ERR_WORKER_INIT_FAILED` under resource
 * pressure) — and prove the slot is still released (see below). */
export async function layoutBpmnOffThread(
  semanticBpmn: string,
  timeoutMs: number = layoutTimeoutMs(),
  spawnWorker?: () => Worker,
  opts: { deadline?: number } = {},
): Promise<string> {
  // Acquire the slot, then wrap EVERYTHING — including worker construction — in the release `finally`.
  // `new Worker(...)` can throw synchronously (e.g. `ERR_WORKER_INIT_FAILED` under resource pressure);
  // if construction sat outside this guard, each such failure would permanently consume a slot and,
  // after `max` failures, wedge every later layout waiting on the gate forever (issue #854 review).
  const release = await layoutConcurrencyGate().acquire(opts.deadline);
  try {
    if (opts.deadline !== undefined) {
      const left = opts.deadline - Date.now();
      if (left < 1) throw new Error("layoutDeliveryDiagram: layout budget expired before the layout could start");
      timeoutMs = Math.min(timeoutMs, left);
    }
    const pooled = spawnWorker === undefined;
    const worker = pooled ? (idleLayoutWorkers.pop() ?? spawnPooledLayoutWorker()) : spawnWorker();
    worker.ref(); // a busy worker keeps the process alive until its layout settles
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reusable = false;
    let detach = (): void => {};
    try {
      const result = await new Promise<string>((resolve, reject) => {
        let settled = false;
        const settle = (fn: () => void) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          fn();
        };
        timer = setTimeout(() => {
          settle(() =>
            reject(
              new Error(
                `layoutDeliveryDiagram: BPMN autolayout exceeded its ${timeoutMs}ms bound and was aborted — the ` +
                  "delivery graph is too large/dense to lay out within the timeout (bpmn-auto-layout is superlinear in " +
                  "node/edge count, issue #854). The launch was failed cleanly rather than hung; retune " +
                  `\`NANO_DELIVERY_LAYOUT_TIMEOUT_MS\` (default ${envDefaultLayoutTimeoutMs}) or shrink the graph.`,
              ),
            ),
          );
        }, timeoutMs);
        // A setTimeout in a hot dispatch path should not itself keep a draining process alive.
        timer.unref?.();
        const onMessage = (msg: LayoutWorkerMessage) => {
          settle(() => {
            reusable = true; // the worker answered: it is idle and healthy (a layout error is reported, not fatal)
            if (msg.ok) resolve(msg.laidOut);
            else reject(new Error(msg.error));
          });
        };
        const onError = (err: Error) => settle(() => reject(err));
        const onExit = (code: number) => {
          if (code === 0) return; // a clean exit after a delivered message is expected on teardown
          settle(() => reject(new Error(`layoutDeliveryDiagram: layout worker exited early with code ${code}`)));
        };
        worker.once("message", onMessage);
        worker.once("error", onError);
        worker.once("exit", onExit);
        detach = () => {
          worker.off("message", onMessage);
          worker.off("error", onError);
          worker.off("exit", onExit);
        };
        if (pooled) worker.postMessage({ semanticBpmn });
      });
      return result;
    } finally {
      if (timer) clearTimeout(timer);
      detach();
      if (pooled && reusable && !deadLayoutWorkers.has(worker)) {
        worker.unref(); // an idle pooled worker must never keep the process alive
        idleLayoutWorkers.push(worker);
      } else {
        await worker.terminate();
      }
    }
  } finally {
    release(); // hand our slot to the next queued layout — ALWAYS, even on a construction throw/reject/terminate
  }
}
