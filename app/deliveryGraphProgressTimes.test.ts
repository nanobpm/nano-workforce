// Issue #1065: per-node startedAt/finishedAt and the next poll time. The next-poll half runs the REAL
// wait-probe model on the WASM engine's clock, so it proves which element a parked loop's token sits on,
// where the backed-off cadence is written, and that the reported time is when the engine really polls.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createWasmEngineClient } from "@nanobpm/urban-testkit";
import { deriveNodeProgress, type ElementInstanceFact, type ResolvedNodeRef, readEngineFacts } from "./deliveryGraphProgress.ts";
import { nextPollEvery } from "./readiness.ts";

const NODE: ResolvedNodeRef = { id: "gate", kind: "wait", element: "n0", emits: [], dependsOn: [] };
const T1 = "2026-01-01T00:00:00.000Z";
const T2 = "2026-01-01T00:05:00.000Z";
const T3 = "2026-01-01T00:09:00.000Z";

const derive = (elements: ElementInstanceFact[], every?: string) =>
  deriveNodeProgress({
    nodes: [NODE],
    processInstanceKey: "100",
    elements,
    variables: every === undefined ? [] : [{ name: "probePollEvery", value: JSON.stringify(every), scopeKey: "3" }],
    userTasks: [],
    incidents: [],
  })[0];

test("startedAt/finishedAt are the node body's dates, null when absent", () => {
  const times = (elements: ElementInstanceFact[]) => {
    const n = derive(elements);
    return [n?.startedAt, n?.finishedAt];
  };
  assert.deepEqual(times([]), [null, null], "not reached");
  assert.deepEqual(times([{ elementId: "n0", elementInstanceKey: "1", state: "ACTIVE", startDate: T1 }]), [T1, null]);
  assert.deepEqual(times([{ elementId: "n0", elementInstanceKey: "1", state: "COMPLETED", startDate: T1, endDate: T2 }]), [T1, T2]);
  assert.deepEqual(times([{ elementId: "n0", elementInstanceKey: "1", state: "TERMINATED", startDate: T1, endDate: T2 }]), [T1, T2]);
  assert.deepEqual(times([{ elementId: "n0", elementInstanceKey: "1", state: "COMPLETED" }]), [null, null], "an older engine serves no dates");
  assert.deepEqual(times([{ elementId: "n0_task", elementInstanceKey: "2", state: "COMPLETED", startDate: T1, endDate: T2 }]), [null, null], "an inner element is not the node");
  assert.deepEqual(
    times([
      { elementId: "n0", elementInstanceKey: "9", state: "COMPLETED", startDate: T1, endDate: T2 },
      { elementId: "n0", elementInstanceKey: "10", state: "ACTIVE", startDate: T3 },
    ]),
    [T3, null],
    "a re-entered node reports the instance its state is read from",
  );
});

test("nextPollAt is null unless a poll wait is parked with a known start and cadence", () => {
  const poll: ElementInstanceFact = { elementId: "n0_waitPoll", elementInstanceKey: "3", state: "ACTIVE", startDate: T1 };
  assert.equal(derive([poll], "PT5M")?.nextPollAt, T2);
  assert.equal(derive([poll])?.nextPollAt, null, "cadence unknown");
  assert.equal(derive([poll], "garbage")?.nextPollAt, null);
  assert.equal(derive([{ ...poll, startDate: undefined }], "PT5M")?.nextPollAt, null, "an older engine serves no dates");
  assert.equal(derive([{ ...poll, startDate: "garbage" }], "PT5M")?.nextPollAt, null);
  assert.equal(derive([{ ...poll, state: "TERMINATED", endDate: T2 }], "PT5M")?.nextPollAt, null, "no poll is scheduled");
});

/** Start a graph whose one wait node runs the real `wait-probe` loop, never ready, and run its first poll. */
async function startWaitLoop(engine: Awaited<ReturnType<typeof createWasmEngineClient>>) {
  const parent = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" targetNamespace="t">
  <bpmn:process id="graph" isExecutable="true">
    <bpmn:startEvent id="Start"><bpmn:outgoing>a</bpmn:outgoing></bpmn:startEvent>
    <bpmn:subProcess id="n0"><bpmn:incoming>a</bpmn:incoming><bpmn:outgoing>b</bpmn:outgoing>
      <bpmn:startEvent id="n0_start"><bpmn:outgoing>c</bpmn:outgoing></bpmn:startEvent>
      <bpmn:callActivity id="n0_probeLoop">
        <bpmn:extensionElements><zeebe:calledElement processId="wait-probe" propagateAllChildVariables="false" />
          <zeebe:ioMapping><zeebe:input source="=&quot;n0&quot;" target="nodeElement" /></zeebe:ioMapping></bpmn:extensionElements>
        <bpmn:incoming>c</bpmn:incoming><bpmn:outgoing>d</bpmn:outgoing></bpmn:callActivity>
      <bpmn:endEvent id="n0_end"><bpmn:incoming>d</bpmn:incoming></bpmn:endEvent>
      <bpmn:sequenceFlow id="c" sourceRef="n0_start" targetRef="n0_probeLoop" /><bpmn:sequenceFlow id="d" sourceRef="n0_probeLoop" targetRef="n0_end" />
    </bpmn:subProcess>
    <bpmn:endEvent id="End"><bpmn:incoming>b</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="a" sourceRef="Start" targetRef="n0" /><bpmn:sequenceFlow id="b" sourceRef="n0" targetRef="End" />
  </bpmn:process>
</bpmn:definitions>`;
  const cell = readFileSync(new URL("../resources/processes/wait-probe.bpmn", import.meta.url), "utf8");
  await engine.deployResources([
    { name: "wait-probe.bpmn", content: cell, contentType: "text/xml" },
    { name: "graph.bpmn", content: parent, contentType: "text/xml" },
  ]);
  let polls = 0;
  // biome-ignore lint/suspicious/noExplicitAny: the testkit job shape is structural.
  await engine.registerWorker("pr.readiness-probe", (job: any) => {
    polls++;
    return { ready: false, detail: `poll ${polls}`, observed: "", probePollEvery: nextPollEvery(job.variables.probePollEvery) };
  });
  const { processInstanceKey: pik } = await engine.createInstance({
    processDefinitionId: "graph",
    awaitCompletion: false,
    variables: { gateKey: "g", probe: {}, probeTimeout: "P3D", probePollEvery: "PT15S", requiredFacts: [] },
  });
  await engine.advanceTime(0);
  const view = async () => {
    const read = await readEngineFacts(engine, pik, [NODE]);
    const node = deriveNodeProgress({ nodes: [NODE], processInstanceKey: pik, ...read })[0];
    assert.ok(node);
    return node;
  };
  return { view, polls: () => polls };
}

test("nextPollAt names the instant the real wait-probe loop polls next, across back-off", async () => {
  const engine = await createWasmEngineClient();
  try {
    const { view, polls } = await startWaitLoop(engine);
    const first = await view();
    assert.equal(polls(), 1);
    assert.ok(first.startedAt, "the running node has a start time");
    assert.equal(first.finishedAt, null);
    assert.deepEqual(first.activeElements, ["n0_probeLoop", "n0_waitPoll"]);
    // Nothing has advanced the clock, so the first poll ran at the node's start; its cadence backed off to 30s.
    let now = Date.parse(first.startedAt);
    let next = first.nextPollAt;
    for (const waitMs of [30_000, 60_000, 120_000]) {
      assert.equal(next, new Date(now + waitMs).toISOString());
      const before = polls();
      await engine.advanceTime(waitMs - 1_000);
      assert.equal(polls(), before, "no poll before the reported time");
      await engine.advanceTime(1_000);
      assert.equal(polls(), before + 1, "the engine polled at the reported time");
      now += waitMs;
      next = (await view()).nextPollAt;
    }
  } finally {
    await engine.close();
  }
});

test("nextPollAt is null when the loop moves on between reading the poll wait and its cadence", async () => {
  const engine = await createWasmEngineClient();
  try {
    const { view, polls } = await startWaitLoop(engine);
    const parked = (await view()).nextPollAt;
    // The parked poll fires and the next probe writes a longer cadence after the poll wait was read.
    let raced = false;
    const search = engine.searchVariables.bind(engine);
    engine.searchVariables = async (filter) => {
      if (!raced && filter?.name === "probePollEvery") {
        raced = true;
        await engine.advanceTime(30_000);
      }
      return search(filter);
    };
    const torn = (await view()).nextPollAt;
    assert.ok(raced);
    assert.equal(polls(), 2, "the loop advanced one iteration between the reads");
    assert.equal(torn, null, "the old poll's start is never paired with the new poll's cadence");
    assert.ok(parked);
    assert.equal((await view()).nextPollAt, new Date(Date.parse(parked) + 60_000).toISOString(), "the next read is right again");
  } finally {
    await engine.close();
  }
});
