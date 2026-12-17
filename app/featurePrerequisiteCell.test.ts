// Issue #1384: a follow-up whose subject code exists only on an UNMERGED parent PR parks in the
// implement cell (no human task), resumes when the parent merges, and escalates ONCE when the parent
// closes unmerged.
import { after, test } from "node:test";
import { readFileSync } from "node:fs";
import { assert, assertEquals } from "#test-assert";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

const model = (name: string) => ({ name: `${name}.bpmn`, content: readFileSync(`resources/processes/${name}.bpmn`, "utf8"), contentType: "text/xml" });
const vars = (job: unknown): Record<string, unknown> => (job as { variables: Record<string, unknown> }).variables;
const settle = () => new Promise((r) => setTimeout(r, 300));

async function boot(parentStates: string[]) {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([model("implement-cell"), model("human-escalation")]);
  const agentRuns: Record<string, unknown>[] = [];
  const probes: string[] = [];
  await engine.registerWorker("senior:feature", (job) => {
    agentRuns.push(vars(job));
    if (agentRuns.length === 1) return { status: "waiting", blockedOnPr: "o/r#7", summary: "needs o/r#7" };
    return { status: "opened", pr: "o/r#9" };
  });
  await engine.registerWorker("pr.slice-branch", () => ({}));
  await engine.registerWorker("pr.capture-friction", () => ({}));
  await engine.registerWorker("pr.detect-prerequisite", (job) => ({ prerequisitePr: vars(job).blockedOnPr ?? null }));
  await engine.registerWorker("pr.prerequisite-probe", () => {
    const s = parentStates[Math.min(probes.length, parentStates.length - 1)];
    probes.push(s);
    if (s === "merged") return { prerequisiteState: s, retryNudge: "\n\nparent merged" };
    if (s === "closed") return { prerequisiteState: s, status: "escalated", question: "Parent o/r#7 closed unmerged." };
    return { prerequisiteState: s };
  });
  await engine.registerWorker("pr.reconcile-implement", () => ({ reconciled: false, retry: false }));
  await engine.registerWorker("pr.record-feature-escalation", (job) => ({ question: vars(job).question }));
  await engine.registerWorker("pr.record-feature-implementing", () => ({}));
  await engine.createInstance({
    processDefinitionId: "implement-cell",
    awaitCompletion: false,
    variables: { task: { id: "t1", prompt: "Build it." }, subjectKey: "o/r#100", agentSlaTimeout: "PT1H", escalationSlaTimeout: "PT1H", status: null, answer: null, question: null },
  });
  await settle();
  return { engine, agentRuns, probes };
}

const escalations = async (engine: WasmEngineClient) => (await engine.openUserTasks()).filter((t) => t.elementId === "escalation");

test("a follow-up on an unmerged parent parks without a human task, and the parent merging resumes it", async () => {
  const { engine, agentRuns, probes } = await boot(["open", "open", "merged"]);
  assertEquals(agentRuns.length, 1, "the agent ran once and is now parked");
  assertEquals((await escalations(engine)).length, 0, "parking opens no human task");
  assertEquals(probes, ["open"]);
  await engine.advanceTime(11 * 60_000);
  await settle();
  assertEquals(agentRuns.length, 1, "still parked while the parent is open");
  await engine.advanceTime(11 * 60_000);
  await settle();
  assertEquals(probes, ["open", "open", "merged"]);
  assertEquals(agentRuns.length, 2, "the parent merging re-dispatched the agent");
  assert(String(agentRuns[1].appendPrompt).includes("parent merged"), "the re-run is told the parent merged");
  assertEquals((await escalations(engine)).length, 0, "no escalation at any point");
});

test("the parent closing unmerged escalates exactly once", async () => {
  const { engine, agentRuns, probes } = await boot(["closed"]);
  const open = await escalations(engine);
  assertEquals(open.length, 1, "one escalation for the closed parent");
  assertEquals(probes, ["closed"]);
  assertEquals(agentRuns.length, 1);
});

test("an ordinary escalation without a prerequisite PR still reaches a human", async () => {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([model("implement-cell"), model("human-escalation")]);
  await engine.registerWorker("senior:feature", () => ({ status: "escalated", question: "Which API?" }));
  for (const t of ["pr.slice-branch", "pr.capture-friction", "pr.record-feature-implementing"]) await engine.registerWorker(t, () => ({}));
  await engine.registerWorker("pr.detect-prerequisite", () => ({ prerequisitePr: null }));
  let probed = false;
  await engine.registerWorker("pr.prerequisite-probe", () => {
    probed = true;
    return { prerequisiteState: "open" };
  });
  await engine.registerWorker("pr.reconcile-implement", () => ({ reconciled: false, retry: false }));
  await engine.registerWorker("pr.record-feature-escalation", (job) => ({ question: vars(job).question }));
  await engine.createInstance({
    processDefinitionId: "implement-cell",
    awaitCompletion: false,
    variables: { task: { id: "t1", prompt: "x" }, subjectKey: "o/r#1", agentSlaTimeout: "PT1H", escalationSlaTimeout: "PT1H", status: null, answer: null, question: null },
  });
  await settle();
  assertEquals((await escalations(engine)).length, 1);
  assert(!probed, "no park without a prerequisite PR");
});
