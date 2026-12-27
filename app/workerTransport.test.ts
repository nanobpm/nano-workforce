import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { resetWorkerTransportsForTest, trackWorker, watchWorkerTransport } from "./workerTransport.ts";

test("watchWorkerTransport: one live watcher logs pending→rest→falcon changes, suppresses repeats, stops on stop()", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  resetWorkerTransportsForTest();
  try {
    const worker: { transport: string } = { transport: "pending" };
    trackWorker(worker);
    const logs: string[] = [];
    const stop = watchWorkerTransport((m) => logs.push(m), { requested: "auto", intervalMs: 1_000 });
    assertEquals(logs, []); // pending is not logged

    worker.transport = "rest";
    t.mock.timers.tick(1_000);
    assertEquals(logs, ["engine job workers: transport=rest (CAMUNDA_TRANSPORT=auto)"]);

    t.mock.timers.tick(1_000); // unchanged → suppressed
    t.mock.timers.tick(1_000);
    assertEquals(logs.length, 1);

    worker.transport = "falcon";
    t.mock.timers.tick(1_000);
    assertEquals(logs, [
      "engine job workers: transport=rest (CAMUNDA_TRANSPORT=auto)",
      "engine job workers: transport=falcon (CAMUNDA_TRANSPORT=auto)",
    ]);

    t.mock.timers.tick(5_000); // unchanged → suppressed
    assertEquals(logs.length, 2);

    stop();
    worker.transport = "rest";
    t.mock.timers.tick(5_000); // cancelled → no further checks
    assertEquals(logs.length, 2);
  } finally {
    resetWorkerTransportsForTest();
  }
});
