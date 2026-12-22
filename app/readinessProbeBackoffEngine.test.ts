// Issue #1808: a feature blocked on an upstream re-probed every 15s for as long as it stayed blocked
// (82 long-blocked runs made ~347k probe jobs/day, 95% of all engine jobs). Since Option A (#428) the
// engine owns the cadence: the wait-poll timer reads `=probePollEvery`, and the probe worker now returns
// the backed-off value after each not-ready poll. This runs the REAL feature.bpmn on the WASM engine's
// fake clock and counts probe jobs per loop, so the back-off is proven at the timer, not only in the
// worker: the write-back must land on the loop's own scope and the timer must read it.
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { assert, assertEquals } from "#test-assert";
import { parseFeatureReadiness } from "./featureReadiness.ts";
import { nextPollEvery } from "./readiness.ts";

const MODEL = readFileSync(new URL("../resources/processes/feature.bpmn", import.meta.url), "utf8");
const HOUR = 3_600_000;
// The worker returns the doubled cadence after each poll, so the first wait is 30s; the cap is 300s.
const EXPECTED = "30,60,120,240,300,300,300";

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

test("#1808: a blocked feature's probe loops back off to the 5-minute cap instead of polling every 15s", async () => {
  const readiness = parseFeatureReadiness({ blockedOn: ["octo/cat#7", "octo/cat#8"], probeTimeout: "P3D" }, {});
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "feature.bpmn", content: MODEL, contentType: "text/xml" }]);
  // Fake-clock time of each poll, per target, so the test sees each loop's own schedule.
  const polls = new Map<string, number[]>();
  let now = 0;
  // biome-ignore lint/suspicious/noExplicitAny: the testkit job shape is structural.
  await engine.registerWorker("pr.readiness-probe", (job: any) => {
    const target = String(job.variables.probe?.target);
    polls.set(target, [...(polls.get(target) ?? []), now]);
    // The worker's contract (workers/readiness-probe/worker.ts): a not-ready poll returns the next cadence.
    return { ready: false, probePollEvery: nextPollEvery(job.variables.probePollEvery) };
  });
  await engine.createInstance({
    processDefinitionId: "feature",
    awaitCompletion: false,
    variables: {
      featureKey: "octo/cat#1",
      readinessProbes: readiness.probes,
      probeTimeout: readiness.probeTimeout,
      probePollEvery: "PT15S",
      gateKey: "feature-readiness:octo/cat#1",
      resolvedArtifacts: null,
      escalationAssignee: null,
    },
  });
  for (let t = 0; t < HOUR; t += 15_000) {
    now = t + 15_000;
    await engine.advanceTime(15_000);
  }
  assertEquals(polls.size, 2, "both blocked-on probes ran their own loop");
  for (const [target, times] of polls) {
    // Each loop owns its cadence: it doubles from 15s to the 5-minute cap independently of the other
    // loop. Loops that shared one cadence would double it twice per round and hit the cap early.
    const intervals = times.slice(1, 8).map((at, i) => (at - times[i]) / 1000);
    assertEquals(intervals.join(","), EXPECTED, `${target}: per-loop poll intervals (s)`);
  }
});
