// The job-worker transport the engine client ACTUALLY selected (issue #1486).
//
// oca-js picks the worker transport per client (`CAMUNDA_WORKER_TRANSPORT=auto` → Falcon when the
// engine offers it, else REST long-polling, and a REST worker can later upgrade to Falcon). The
// requested mode says nothing about the outcome, so a silent REST fallback was invisible. This module
// wraps the client's `createJobWorker` to keep a handle on every worker it creates and reads their
// live `worker.transport` (`pending` / `rest` / `falcon`). `main.ts` logs it at boot (and on every
// change) next to the engine preflight line, and `/app/api/version` reports it.

/** A worker's transport as oca-js reports it. */
export type WorkerTransportKind = "pending" | "rest" | "falcon";

/** The app-wide summary: `none` before any worker exists, `mixed` when workers disagree. */
export type WorkerTransportSummary = WorkerTransportKind | "mixed" | "none";

interface TransportReporter {
  readonly transport?: unknown;
}

const workers = new Set<TransportReporter>();

function kindOf(worker: TransportReporter): WorkerTransportKind {
  const t = worker.transport;
  return t === "rest" || t === "falcon" ? t : "pending";
}

/** Pure: summarise a set of per-worker transports. */
export function summarizeWorkerTransport(kinds: readonly WorkerTransportKind[]): WorkerTransportSummary {
  if (kinds.length === 0) return "none";
  const distinct = new Set(kinds);
  const [only] = distinct;
  return distinct.size === 1 && only !== undefined ? only : "mixed";
}

/** The transport the tracked workers selected right now. */
export function selectedWorkerTransport(): WorkerTransportSummary {
  return summarizeWorkerTransport([...workers].map(kindOf));
}

/** Track a worker (exported for tests; {@link trackWorkerTransports} calls it for every worker). */
export function trackWorker(worker: unknown): void {
  if (typeof worker === "object" && worker !== null) workers.add(worker);
}

/** Test seam: forget every tracked worker. */
export function resetWorkerTransportsForTest(): void {
  workers.clear();
}

/** Wrap `client.createJobWorker` in place so every worker it creates is tracked. Returns the client. */
export function trackWorkerTransports<C extends { createJobWorker: (...args: never[]) => unknown }>(client: C): C {
  const original = client.createJobWorker.bind(client);
  const wrapped = (...args: Parameters<C["createJobWorker"]>): unknown => {
    const worker = original(...args);
    trackWorker(worker);
    return worker;
  };
  Object.defineProperty(client, "createJobWorker", { value: wrapped, configurable: true, writable: true });
  return client;
}

/** Log the selected transport now and whenever it changes (a REST worker can upgrade to Falcon).
 *  Returns a stop function. The timer is unref'd so it never keeps the process alive. */
export function watchWorkerTransport(
  log: (msg: string) => void,
  opts: { requested: string; intervalMs?: number } = { requested: "auto" },
): () => void {
  let last: WorkerTransportSummary | undefined;
  const check = (): void => {
    const now = selectedWorkerTransport();
    if (now === last || now === "none" || now === "pending") return;
    last = now;
    log(`engine job workers: transport=${now} (CAMUNDA_TRANSPORT=${opts.requested})`);
  };
  check();
  const timer = setInterval(check, opts.intervalMs ?? 2_000);
  timer.unref?.();
  return () => clearInterval(timer);
}
