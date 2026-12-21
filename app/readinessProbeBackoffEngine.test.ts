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

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

test("#1808: a blocked feature's probe loops back off to the 5-minute cap instead of polling every 15s", async () => {
  const readiness = parseFeatureReadiness({ blockedOn: ["octo/cat#7", "octo/cat#8"], probeTimeout: "P3D" }, {});
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "feature.bpmn", content: MODEL, contentType: "text/xml" }]);
  const polls = new Map<string, number>();
  // biome-ignore lint/suspicious/noExplicitAny: the testkit job shape is structural.
  await engine.registerWorker("pr.readiness-probe", (job: any) => {
    const target = String(job.variables.probe?.target);
    polls.set(target, (polls.get(target) ?? 0) + 1);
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
  for (let t = 0; t < HOUR; t += 15_000) await engine.advanceTime(15_000);
  assertEquals(polls.size, 2, "both blocked-on probes ran their own loop");
  for (const [target, n] of polls) {
    // Each loop owns its cadence (probes at 0, 30s, 90s, 210s, 450s, 750s, then every 300s): 15 polls
    // in the hour. A fixed 15s cadence is 241, and loops that shared one doubled cadence would reach
    // the cap twice as fast and poll fewer times than this.
    assert(n >= 14 && n <= 16, `${target}: ${n} polls in an hour (fixed 15s cadence would be ~240)`);
  }
});

