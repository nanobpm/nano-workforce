// Issue #1386: a feature parked on its readiness gate shows the time LEFT before the bound fires
// (`times out in 2d 23h`), not just the configured bound. feature.bpmn stamps `probeDueAt` on the
// probe loop each time it is entered; `readinessDueAt` reads it back. Process test on the WASM
// engine's fake clock.
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { assert, assertEquals } from "#test-assert";
import { parseFeatureReadiness } from "./featureReadiness.ts";
import { readinessDueAt, readinessWaitLabel } from "./runLookup.ts";

const MODEL = readFileSync(new URL("../resources/processes/feature.bpmn", import.meta.url), "utf8");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

async function parked(probeTimeout: string): Promise<{ engine: WasmEngineClient; pik: string }> {
  const readiness = parseFeatureReadiness({ blockedOn: ["octo/cat#7"], probeTimeout }, {});
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "feature.bpmn", content: MODEL, contentType: "text/xml" }]);
  await engine.registerWorker("pr.readiness-probe", () => ({ ready: false }));
  const created = await engine.createInstance({
    processDefinitionId: "feature",
    awaitCompletion: false,
    variables: {
      featureKey: "octo/cat#1",
      readinessProbes: readiness.probes,
      probeTimeout: readiness.probeTimeout,
      probePollEvery: "PT6H",
      gateKey: "feature-readiness:octo/cat#1",
      resolvedArtifacts: null,
      escalationAssignee: null,
    },
  });
  return { engine, pik: String(created.processInstanceKey) };
}

test("#1386: a run parked 1h into a P3D bound reads `times out in 2d 23h`", async () => {
  const { engine, pik } = await parked("P3D");
  const due = await readinessDueAt(engine, pik);
  assert(due !== null, "the probe loop stamps its due time");
  const dueMs = Date.parse(due);
  // The loop was entered at dueMs - 3d; one hour later the countdown reads 2d 23h.
  assertEquals(readinessWaitLabel(["octo/cat#7"], "P3D", due, dueMs - 3 * DAY + HOUR), "waiting on octo/cat#7 · times out in 2d 23h");
  await engine.advanceTime(HOUR);
  assertEquals(await readinessDueAt(engine, pik), due, "the due time is fixed while the loop runs");
});

test("#1386: after an acknowledge re-park the countdown restarts", async () => {
  const { engine, pik } = await parked("PT2H");
  const first = await readinessDueAt(engine, pik);
  assert(first !== null, "the first loop stamps its due time");
  await engine.advanceTime(2 * HOUR + 60_000);
  const open = (await engine.openUserTasks()).filter((t) => t.elementId === "readiness-escalation-pf");
  assertEquals(open.length, 1, "the bound fired and escalated");
  await engine.completeUserTask(open[0]?.userTaskKey ?? "", { resolution: "acknowledge" });
  const second = await readinessDueAt(engine, pik);
  assert(second !== null, "the re-parked loop stamps a new due time");
  assertEquals(Date.parse(second) - Date.parse(first), 2 * HOUR + 60_000, "the countdown restarts from the re-park");
});

test("#1386: readinessWaitLabel — countdown, elapsed, and the bound fallback", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  assertEquals(readinessWaitLabel(["o/r#1"], "P3D", "2026-01-01T00:30:00Z", now), "waiting on o/r#1 · times out in 30m");
  assertEquals(readinessWaitLabel(["o/r#1"], "P3D", "2025-12-31T23:00:00Z", now), "waiting on o/r#1 · timing out now");
  assertEquals(readinessWaitLabel(["o/r#1"], "P3D", null, now), "waiting on o/r#1 · times out after 3d");
  assertEquals(readinessWaitLabel(null, "P3D", "2026-01-01T00:30:00Z", now), null);
});
