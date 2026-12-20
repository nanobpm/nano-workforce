// Issue #1393: acknowledgment timing of the feature.bpmn readiness preflight under NON-DEFAULT
// configurations. Acknowledging a stalled probe must only ever LENGTHEN its quiet re-check window:
// the window is max(READINESS_ACK_RECHECK_CAP, the probe's own effective timeout). Before #1393 the
// acknowledge arm hard-coded P1D, so a run configured with a longer bound (`probeTimeout: "P3D"` or a
// per-probe `poll.timeoutMs` above a day) re-escalated SOONER after an acknowledgement than it did
// before one. Process tests on the WASM engine with its fake clock.
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { assertEquals } from "#test-assert";

const MODEL = readFileSync(new URL("../resources/processes/feature.bpmn", import.meta.url), "utf8");
const HOUR = 3_600_000;

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

async function open(engine: WasmEngineClient): Promise<string[]> {
  return (await engine.openUserTasks()).filter((t) => t.elementId === "readiness-escalation-pf").map((t) => t.userTaskKey);
}

async function startStalled(probe: Record<string, unknown>, probeTimeout: string): Promise<WasmEngineClient> {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "feature.bpmn", content: MODEL, contentType: "text/xml" }]);
  await engine.registerWorker("pr.readiness-probe", () => ({ ready: false }));
  await engine.createInstance({
    processDefinitionId: "feature",
    awaitCompletion: false,
    variables: {
      featureKey: "octo/cat#1",
      readinessProbes: [{ onTimeout: "escalate", ...probe }],
      probeTimeout,
      probePollEvery: "PT6H",
      gateKey: "feature-readiness:octo/cat#1",
      resolvedArtifacts: null,
      escalationAssignee: null,
    },
  });
  return engine;
}

/** Escalate once at `boundH` hours, acknowledge, then assert the quiet window lasts `windowH` hours. */
async function assertAckWindow(engine: WasmEngineClient, boundH: number, windowH: number): Promise<void> {
  await engine.advanceTime((boundH + 1) * HOUR);
  const first = await open(engine);
  assertEquals(first.length, 1, "the stalled probe escalates on its own bound");
  await engine.completeUserTask(first[0] ?? "", { resolution: "acknowledge" });
  await engine.advanceTime((windowH - 2) * HOUR);
  assertEquals((await open(engine)).length, 0, `no re-escalation before the ${windowH}h acknowledged window`);
  await engine.advanceTime(4 * HOUR);
  assertEquals((await open(engine)).length, 1, `exactly one re-escalation after the ${windowH}h acknowledged window`);
}

test("#1393: run-level probeTimeout P3D — acknowledging never shortens the window to P1D", async () => {
  const engine = await startStalled({ kind: "command", target: "upstream-landed" }, "P3D");
  await assertAckWindow(engine, 72, 72);
});

test("#1393: per-probe poll.timeoutMs above a day — the acknowledged window keeps the probe's own bound", async () => {
  const engine = await startStalled({ kind: "command", target: "upstream-landed", poll: { timeoutMs: 48 * HOUR } }, "PT1M");
  await assertAckWindow(engine, 48, 48);
});

test("#1393: per-probe poll.timeoutMs below a day — the acknowledged window stretches to the P1D cap", async () => {
  const engine = await startStalled({ kind: "command", target: "upstream-landed", poll: { timeoutMs: 60_000 } }, "P3D");
  await assertAckWindow(engine, 0, 24);
});
