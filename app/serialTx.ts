// The ONE way app code opens a write transaction (issue #1210).
//
// Urban's SQLite gateway implements `tx(fn)` as `BEGIN` … `await fn` … `COMMIT` on the single shared
// process connection. Because `fn` awaits, a SECOND handler (e.g. `record-answer` racing a concurrent
// user-task completion) that calls `tx` while the first is still open issues a nested `BEGIN` and
// fails with `cannot start a transaction within a transaction` — a JOB_NO_RETRIES incident. Every
// `data.open()` returns a gateway over the same connection, so the guard must be process-wide:
// `serialTx` queues transactions so at most one is open at a time. Calling `serialTx` from inside a
// held `serialTx` would deadlock, so nest by passing the transaction handle instead (as callers do).
// `scripts`/tests guard that no app code calls `.tx(` directly (app/serialTx.test.ts).
interface TxCapable<H> {
  tx<T>(fn: (t: H) => Promise<T>): Promise<T>;
}

import { AsyncLocalStorage } from "node:async_hooks";

let tail: Promise<unknown> = Promise.resolve();
/** Marks the async context of a {@link serialSection} body (PR #1981 review). */
const inSection = new AsyncLocalStorage<boolean>();
/** Whether the current async context runs inside a {@link serialSection} body, i.e. HOLDS the
 *  process-wide queue: such a body must never wait for work that itself needs the queue. */
export function holdsSerialQueue(): boolean {
  return inSection.getStore() === true;
}

/** Open `serialTx` transactions and a counter bumped whenever one opens or closes (PR #1981 review). */
let txOpen = 0;
let txGen = 0;
/** A stamp of the shared connection's transaction window: a read is COMMITTED-only when no `serialTx`
 *  was open at its start and none opened or closed before it ended ({@link readWasCommitted}). */
export interface TxStamp {
  open: number;
  gen: number;
}
export function txStamp(): TxStamp {
  return { open: txOpen, gen: txGen };
}
/** Whether a read that started at `start` and ends now can only have seen committed state. */
export function readWasCommitted(start: TxStamp): boolean {
  return start.open === 0 && txOpen === 0 && txGen === start.gen;
}

export function serialTx<H, T>(src: TxCapable<H>, fn: (t: H) => Promise<T>): Promise<T> {
  const run = tail.then(async () => {
    txOpen++;
    txGen++;
    try {
      return await src.tx(fn);
    } finally {
      txOpen--;
      txGen++;
    }
  });
  // Keep the queue alive past a failed transaction (its error is surfaced to its own caller only).
  tail = run.catch(() => undefined);
  return run;
}

/** Run a fully SYNCHRONOUS critical section (its own BEGIN…COMMIT with no await inside) through the
 *  SAME process-wide queue, so it never issues a nested BEGIN while a `serialTx` transaction is open
 *  and awaiting (issue #1075 review). The body itself stays uninterruptible. */
export function serialSync<T>(fn: () => T): Promise<T> {
  const run = tail.then(() => fn());
  tail = run.catch(() => undefined);
  return run;
}

/** Run an ASYNC section (no BEGIN of its own) while holding the process-wide queue, so no other
 *  handler's `serialTx` transaction is open for its duration: every read inside sees only COMMITTED
 *  state, and each autocommitted write inside can never join (and be rolled back with) another
 *  handler's suspended transaction (issue #1139 review). Must not call `serialTx`/`serialSync`
 *  inside (deadlock), and must not perform slow external I/O (it blocks every writer). */
export function serialSection<T>(fn: () => Promise<T>): Promise<T> {
  const run = tail.then(() => inSection.run(true, fn));
  tail = run.catch(() => undefined);
  return run;
}

/** {@link serialSection}, except that a caller already inside one runs straight away instead of
 *  deadlocking, so a helper that owns its queueing can also be composed into a larger section. */
export function queuedSection<T>(fn: () => Promise<T>): Promise<T> {
  return holdsSerialQueue() ? fn() : serialSection(fn);
}
