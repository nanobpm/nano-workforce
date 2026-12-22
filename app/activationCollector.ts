// nano-workforce — the activation collector: the ONE owner of the shared agent-activation scan
// (issue #1717).
//
// The open-agent-job scan (`pollAgentActivationsImpl`) feeds the activation ledger AND the per-minute
// capacity / pipeline samples. It used to run at the tail of `pollOnce`, which itself waits on every
// reconciliation stage (GitHub reads, epics, delivery graphs, …) and then sleeps POLL_MS — so a slow
// pass stretched the sample cadence to 4+ minutes and the Board flagged its live state stale. This
// module gives the scan an independent schedule:
//
// - immediate first scan at start, then a FIXED start-to-start cadence (`intervalMs`, default 60s)
//   anchored on the start time — never "finish + sleep", so a slow scan does not drift the cadence;
// - single flight: a tick that falls while a scan is still running is SKIPPED (counted), never queued,
//   so a recovered collector does not burst through a backlog of missed ticks;
// - every scan is bounded by `timeoutMs` — the scan's AbortSignal is aborted and the attempt counts
//   as failed; an aborted scan must not write samples (the scan checks the signal before sampling);
// - errors never kill the loop; the next tick retries, and health reports the recovery;
// - `stop()` cancels the timer, aborts an in-flight scan and resolves once it has settled.
//
// Health is published for the Board (`currentCollectorHealth`) WITHOUT error details: only phase,
// timestamps, durations and counters — never a message, URL or stack.

/** What one scan reports: `complete` = a fresh full picture (samples written); `incomplete` = the
 * engine answered partially / not OK (nothing sampled); a throw or timeout is a failure. */
export type ScanOutcome = "complete" | "incomplete";

export type CollectorPhase =
  /** Started, no scan has finished yet. */
  | "starting"
  /** Last scan completed within the interval. */
  | "healthy"
  /** Last scan completed but took longer than the interval (ticks were skipped). */
  | "slow"
  /** Last scan was incomplete, errored or timed out. */
  | "failed"
  /** Last scan completed after one or more failed scans. */
  | "recovered"
  | "stopped";

export interface CollectorHealth {
  phase: CollectorPhase;
  intervalMs: number;
  startedAt: number | null;
  lastAttemptAt: number | null;
  /** End time of the last COMPLETE scan (the freshness of the newest sample it wrote). */
  lastSuccessAt: number | null;
  lastDurationMs: number | null;
  consecutiveFailures: number;
  skippedTicks: number;
}

export interface CollectorTimers {
  now(): number;
  /** Schedule `fn` after `ms`; returns a canceller. */
  setTimeout(fn: () => void, ms: number): () => void;
}

const realTimers: CollectorTimers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    return () => clearTimeout(handle);
  },
};

export interface ActivationCollectorOptions {
  scan(signal: AbortSignal): Promise<ScanOutcome>;
  intervalMs?: number;
  /** Upper bound for one scan; defaults to 2× the interval minus a second, capped below the
   * two-minute stale threshold so a hung request shows as failed before the sample goes stale. */
  timeoutMs?: number;
  timers?: CollectorTimers;
  log?: (msg: string) => void;
}

export const ACTIVATION_COLLECTOR_INTERVAL_MS = 60_000;

export interface ActivationCollector {
  start(): void;
  stop(): Promise<void>;
  health(): CollectorHealth;
}

export function createActivationCollector(opts: ActivationCollectorOptions): ActivationCollector {
  const intervalMs = opts.intervalMs ?? ACTIVATION_COLLECTOR_INTERVAL_MS;
  const timeoutMs = opts.timeoutMs ?? Math.max(1_000, Math.min(intervalMs * 2 - 1_000, 110_000));
  const t = opts.timers ?? realTimers;
  const log = opts.log ?? (() => {});
  const h: CollectorHealth = {
    phase: "starting",
    intervalMs,
    startedAt: null,
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastDurationMs: null,
    consecutiveFailures: 0,
    skippedTicks: 0,
  };
  let anchor = 0;
  let timer: (() => void) | null = null;
  let running: Promise<void> | null = null;
  /** Start time of the in-flight scan (null when idle) — health reports an overdue scan as slow. */
  let inFlightSince: number | null = null;
  let controller: AbortController | null = null;
  let stopped = false;
  let started = false;

  const schedule = () => {
    if (stopped) return;
    const now = t.now();
    // Next start-to-start slot strictly in the future; slots that elapsed are skipped, not replayed.
    const k = Math.max(1, Math.floor((now - anchor) / intervalMs) + 1);
    timer = t.setTimeout(tick, anchor + k * intervalMs - now);
  };

  const runOnce = async () => {
    const begin = t.now();
    h.lastAttemptAt = begin;
    inFlightSince = begin;
    const ac = new AbortController();
    controller = ac;
    let recorded = false;
    // Record the attempt's verdict exactly once: at timeout (so health turns failed on time) or when
    // the scan settles. Ownership of the single-flight guard stays with the ACTUAL scan promise
    // (issue #1717 review): a timed-out scan that ignores its signal still blocks the next tick and
    // `stop()` until it settles, so scans never overlap.
    const record = (outcome: ScanOutcome | "timeout" | "error") => {
      if (recorded) return;
      recorded = true;
      const end = t.now();
      h.lastDurationMs = end - begin;
      if (stopped) return;
      if (outcome === "complete" && !ac.signal.aborted) {
        h.phase = h.consecutiveFailures > 0 ? "recovered" : end - begin > intervalMs ? "slow" : "healthy";
        h.consecutiveFailures = 0;
        h.lastSuccessAt = end;
      } else {
        if (h.consecutiveFailures === 0) log(`[activation-collector] scan ${outcome === "complete" ? "aborted" : outcome}; retrying next tick`);
        h.consecutiveFailures += 1;
        h.phase = "failed";
      }
    };
    const cancelTimeout = t.setTimeout(() => {
      ac.abort();
      record("timeout");
    }, timeoutMs);
    try {
      record(await opts.scan(ac.signal));
    } catch {
      record("error");
    } finally {
      cancelTimeout();
      controller = null;
      inFlightSince = null;
    }
  };

  function tick() {
    timer = null;
    if (stopped) return;
    if (running) {
      // Single flight: a scan is still in progress — skip this slot (no queueing, no burst later).
      h.skippedTicks += 1;
      schedule();
      return;
    }
    running = runOnce().finally(() => {
      running = null;
    });
    schedule();
  }

  return {
    start() {
      if (started) return;
      started = true;
      anchor = t.now();
      h.startedAt = anchor;
      tick();
    },
    async stop() {
      stopped = true;
      h.phase = "stopped";
      timer?.();
      timer = null;
      controller?.abort();
      await running;
    },
    health: () => {
      const snap = { ...h };
      // A scan still running past its next slot means the newest sample is ageing un-replaced:
      // report it as slow now (with its current elapsed time), not only once it finishes or times out.
      if (inFlightSince !== null && !stopped && snap.phase !== "failed") {
        const elapsed = t.now() - inFlightSince;
        if (elapsed > intervalMs) {
          snap.phase = "slow";
          snap.lastDurationMs = elapsed;
        }
      }
      return snap;
    },
  };
}

let current: ActivationCollector | null = null;
/** Publish the running collector so read endpoints can report its health. */
export function setCurrentActivationCollector(c: ActivationCollector | null): void {
  current = c;
}
export function currentCollectorHealth(): CollectorHealth | null {
  return current?.health() ?? null;
}

/** The ONE boot-time wiring for the collector (issue #1729): create it (only when the app has a data
 * layer), publish it for the health read, and start it. `main.ts` calls this and stops the returned
 * collector on shutdown — kept here so the wiring is unit-testable without booting `main.ts`. */
export function startActivationCollector(opts: ActivationCollectorOptions | null): ActivationCollector | null {
  const c = opts ? createActivationCollector(opts) : null;
  setCurrentActivationCollector(c);
  c?.start();
  return c;
}
