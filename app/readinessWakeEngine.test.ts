// Issue #1808: wake on merge. A blocked run's probe loop backs off to a 5-minute cadence, so without a
// wake a prerequisite that lands just after a poll would hold the dependent run for up to the cap. The
// loop's event-based gateway races its timer against `readiness-wake` on the probe's dependency key;
// this runs the REAL models on the WASM engine's fake clock and proves the app's wake re-probes the
// waiting loop at once (no clock advance), touches only the loops waiting on that dependency, and leaves
// the backed-off timer as the backstop.
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { assert, assertEquals } from "#test-assert";
import { parseFeatureReadiness } from "./featureReadiness.ts";
import { nextPollEvery } from "./readiness.ts";
import { wakeDependents, wakeKeyOfHandle, wakeKeyOfProbe } from "./readinessWake.ts";

const model = (name: string) => readFileSync(new URL(`../resources/processes/${name}`, import.meta.url), "utf8");

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

async function settle(engine: WasmEngineClient): Promise<void> {
  // Let the published message correlate and the re-activated job run, without moving the clock.
  for (let i = 0; i < 5; i++) await engine.advanceTime(0);
}

test("#1808: a merge wakes the waiting feature run at once; the other prerequisite's loop keeps its back-off", async () => {
  const readiness = parseFeatureReadiness({ blockedOn: ["octo/cat#7", "octo/cat#8"], probeTimeout: "P3D" }, {});
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "feature.bpmn", content: model("feature.bpmn"), contentType: "text/xml" }]);
  const closed = new Set<string>();
  const polls = new Map<string, number[]>();
  let now = 0;
  // biome-ignore lint/suspicious/noExplicitAny: the testkit job shape is structural.
  await engine.registerWorker("pr.readiness-probe", (job: any) => {
    const key = wakeKeyOfProbe(job.variables.probe);
    polls.set(key, [...(polls.get(key) ?? []), now]);
    // The worker's contract (workers/readiness-probe/worker.ts): every poll returns its wake key.
    if (closed.has(key)) return { ready: true, detail: "closed", wakeKey: key };
    return { ready: false, wakeKey: key, probePollEvery: nextPollEvery(job.variables.probePollEvery) };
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
  // Wait long enough for both loops to reach the 5-minute cap.
  for (let t = 0; t < 30 * 60_000; t += 15_000) {
    now = t + 15_000;
    await engine.advanceTime(15_000);
  }
  const k7 = wakeKeyOfHandle("octo/cat", 7);
  const k8 = wakeKeyOfHandle("octo/cat", 8);
  const before7 = polls.get(k7)?.length ?? 0;
  const before8 = polls.get(k8)?.length ?? 0;
  assert(before7 > 1 && before8 > 1, "both loops polled while blocked");

  // #7 merges mid-interval; the app publishes the wake (as pr.mark-merged does). No time passes.
  closed.add(k7);
  now += 1_000;
  await engine.advanceTime(1_000);
  assertEquals(polls.get(k7)?.length, before7, "no timer fired inside the backed-off interval");
  assertEquals(await wakeDependents(engine, ["octo/cat#7"]), [k7]);
  await settle(engine);
  const after7 = polls.get(k7) ?? [];
  assertEquals(after7.length, before7 + 1, "the woken loop re-probed at once");
  assertEquals(after7.at(-1), now, "…at the moment of the wake, not at its next timer");
  assertEquals(polls.get(k8)?.length, before8, "a loop waiting on another prerequisite is not woken");

  // The backstop: #8 lands with no wake; its backed-off timer still picks it up within the cap.
  closed.add(k8);
  for (let t = 0; t < 5 * 60_000; t += 15_000) {
    now += 15_000;
    await engine.advanceTime(15_000);
  }
  assertEquals(polls.get(k8)?.length, before8 + 1, "the timer is the backstop");
  // Both loops are ready now: a later wake finds no subscriber and probes nothing.
  await wakeDependents(engine, ["octo/cat#7", "octo/cat#8"]);
  await settle(engine);
  assertEquals(polls.get(k7)?.length, before7 + 1);
  assertEquals(polls.get(k8)?.length, before8 + 1);
});

test("#1808: a merge of the parent PR wakes a parked prerequisite wait at once", async () => {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "prerequisite-wait.bpmn", content: model("prerequisite-wait.bpmn"), contentType: "text/xml" }]);
  let merged = false;
  const polls: number[] = [];
  let now = 0;
  await engine.registerWorker("pr.prerequisite-probe", () => {
    polls.push(now);
    return merged ? { prerequisiteState: "merged" } : { prerequisiteState: "open", wakeKey: wakeKeyOfHandle("octo/cat", 50) };
  });
  await engine.createInstance({
    processDefinitionId: "prerequisite-wait",
    awaitCompletion: false,
    variables: { prerequisitePr: "octo/cat#50", subjectKey: "octo/cat#1" },
  });
  await settle(engine);
  assertEquals(polls.length, 1);
  now = 60_000;
  await engine.advanceTime(60_000);
  merged = true;
  await wakeDependents(engine, ["https://github.com/Octo/Cat/pull/50"]);
  await settle(engine);
  assertEquals(polls, [0, 60_000], "the wake re-probed inside the 10-minute poll interval");
});
