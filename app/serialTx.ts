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

let tail: Promise<unknown> = Promise.resolve();

export function serialTx<H, T>(src: TxCapable<H>, fn: (t: H) => Promise<T>): Promise<T> {
  const run = tail.then(() => src.tx(fn));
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
