// Issue #1419: an epic slice whose prerequisite PR is owned by a SIBLING slice of the same wave must
// not park (the wave can never converge while the slice holds it open) and must not wait on a human:
// the implement cell ends with `status: "replan"` + `replanAfterTask`, which the plan-fanout MI output
// carries to `pr.record-wave` (which serializes the two slices — see workers/record-wave/worker.test.ts).
import { after, test } from "node:test";
import { readFileSync } from "node:fs";
import { assertEquals } from "#test-assert";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

const model = (name: string) => ({ name: `${name}.bpmn`, content: readFileSync(`resources/processes/${name}.bpmn`, "utf8"), contentType: "text/xml" });
const vars = (job: unknown): Record<string, unknown> => (job as { variables: Record<string, unknown> }).variables;
const settle = () => new Promise((r) => setTimeout(r, 300));

// The implement-cell call exactly as plan-fanout.bpmn's `implement-cell-call` maps it (noPark + the
// replan output), followed by a capture step standing in for the MI outputElement / record-wave.
const callActivity = (): string => {
  const xml = readFileSync("resources/processes/plan-fanout.bpmn", "utf8");
  const m = xml.match(/<bpmn:callActivity id="implement-cell-call"[\s\S]*?<\/bpmn:callActivity>/);
  if (!m) throw new Error("plan-fanout.bpmn has no implement-cell-call");
  return m[0].replace(/<bpmn:incoming>[^<]*<\/bpmn:incoming>\s*/g, "").replace(/<bpmn:outgoing>[^<]*<\/bpmn:outgoing>/, "<bpmn:outgoing>f2</bpmn:outgoing>")
    .replace("</bpmn:callActivity>", "<bpmn:incoming>f1</bpmn:incoming></bpmn:callActivity>");
};
const harness = () => `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="d" targetNamespace="t">
  <bpmn:process id="slice-harness" isExecutable="true">
    <bpmn:startEvent id="s"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    ${callActivity()}
    <bpmn:serviceTask id="capture"><bpmn:extensionElements><zeebe:taskDefinition type="test.capture" /></bpmn:extensionElements><bpmn:incoming>f2</bpmn:incoming><bpmn:outgoing>f3</bpmn:outgoing></bpmn:serviceTask>
    <bpmn:endEvent id="e"><bpmn:incoming>f3</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="s" targetRef="implement-cell-call" />
    <bpmn:sequenceFlow id="f2" sourceRef="implement-cell-call" targetRef="capture" />
    <bpmn:sequenceFlow id="f3" sourceRef="capture" targetRef="e" />
  </bpmn:process>
</bpmn:definitions>`;

test("a same-wave sibling prerequisite ends the cell as a replan: no park, no human task, no reconcile", async () => {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([
    model("implement-cell"),
    model("prerequisite-wait"),
    model("human-escalation"),
    { name: "slice-harness.bpmn", content: harness(), contentType: "text/xml" },
  ]);
  let agentRuns = 0;
  let probes = 0;
  let reconciles = 0;
  const captured: Record<string, unknown>[] = [];
  await engine.registerWorker("senior:feature", () => {
    agentRuns++;
    return { status: "waiting", blockedOnPr: "o/r#7", summary: "needs sibling a's PR" };
  });
  await engine.registerWorker("pr.slice-branch", () => ({}));
  await engine.registerWorker("pr.capture-friction", () => ({}));
  // The real detector's sibling verdict (unit-tested in workers/detect-prerequisite/worker.test.ts).
  await engine.registerWorker("pr.detect-prerequisite", (job) => ({
    prerequisitePr: vars(job).blockedOnPr ?? null,
    status: "replan",
    replanAfterTask: "a",
    summary: "serialized after a",
  }));
  await engine.registerWorker("pr.prerequisite-probe", () => {
    probes++;
    return { prerequisiteState: "open" };
  });
  await engine.registerWorker("pr.reconcile-implement", () => {
    reconciles++;
    return { reconciled: false, retry: false };
  });
  await engine.registerWorker("pr.record-feature-escalation", (job) => ({ question: vars(job).question }));
  await engine.registerWorker("pr.record-feature-implementing", () => ({}));
  await engine.registerWorker("test.capture", (job) => {
    captured.push(vars(job));
    return {};
  });
  await engine.createInstance({
    processDefinitionId: "slice-harness",
    awaitCompletion: false,
    variables: {
      task: { id: "b", prompt: "Build b." },
      planKey: "o/r#1419",
      baseBranch: "main",
      agentSlaTimeout: "PT1H",
      escalationSlaTimeout: "PT1H",
      status: null,
      question: null,
    },
  });
  await settle();
  assertEquals(agentRuns, 1, "the agent ran once");
  assertEquals(probes, 0, "the slice did not park");
  assertEquals(reconciles, 0, "the replan bypasses reconcile/escalation");
  assertEquals((await engine.openUserTasks()).length, 0, "no human task");
  assertEquals(captured.length, 1, "the cell completed back to the plan");
  assertEquals(captured[0].status, "replan");
  assertEquals(captured[0].replanAfterTask, "a");
});
