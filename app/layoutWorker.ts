// app/layoutWorker.ts — the `node:worker_threads` entry that runs the CPU-bound BPMN autolayout
// (`layoutBpmn` → `bpmn-auto-layout`) OFF the app's main event loop (issue #854).
//
// `bpmn-auto-layout` is superlinear in node/edge count: on the 54-node production delivery graph it ran
// ~52s on the engine host and >4min under real load, and because it ran SYNCHRONOUSLY on the event loop in
// `layoutDeliveryDiagram`, the whole app served no HTTP and ran no poll passes for that entire window
// — the operator saw a hard lock-up (#852). Hoisting the layout into this worker keeps the main loop
// free to serve pages/API/MCP and tick its poll loop while a large graph lays out; the parent bounds
// the work with a timeout and TERMINATES this worker on expiry (see `app/layoutOffThread.ts`), so a
// pathological graph fails the launch cleanly instead of hanging forever.
//
// Protocol (two modes, issue #1469):
//   • one-shot — `workerData.semanticBpmn` carries the pre-layout BPMN; we post back one result and
//     the parent `terminate()`s us.
//   • persistent (pooled) — no `workerData.semanticBpmn`: we serve every `{ semanticBpmn }` message
//     posted to us with one result message each, so the ~0.8s worker startup (TS strip + importing
//     `@nanobpm/urban`/bpmn-auto-layout) is paid once per pooled worker, not once per layout.
// A result is `{ ok: true, laidOut }` or `{ ok: false, error }`. We never `process.exit`.

import { parentPort, workerData } from "node:worker_threads";
import { layoutBpmn } from "@nanobpm/urban";

type Port = NonNullable<typeof parentPort>;

async function layoutOne(port: Port, semanticBpmn: unknown): Promise<void> {
  if (typeof semanticBpmn !== "string") {
    port.postMessage({ ok: false, error: "layoutWorker: semanticBpmn must be a string" });
    return;
  }
  try {
    const laidOut = await layoutBpmn(semanticBpmn);
    port.postMessage({ ok: true, laidOut });
  } catch (err) {
    port.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

function run(): void {
  const port = parentPort;
  if (!port) throw new Error("layoutWorker: must be spawned as a worker_threads worker (no parentPort)");
  const oneShot: unknown = workerData?.semanticBpmn;
  if (oneShot !== undefined) {
    void layoutOne(port, oneShot);
    return;
  }
  // Persistent mode: the parent sends one layout at a time and waits for its reply.
  port.on("message", (msg: { semanticBpmn?: unknown } | null) => {
    void layoutOne(port, msg?.semanticBpmn);
  });
}

run();
