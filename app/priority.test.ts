// Issue #2053: run priority. The engine tests deploy the shipping process models to the real engine core and
// read the priority of the jobs it hands out.
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { initSync, TestEngine } from "@nanobpm/engine-wasm/readmodel";
import { assert, assertEquals } from "#test-assert";
import { world } from "../test/lockWorld.ts";
import { compileDeliveryGraphSemantic } from "./deliveryGraphCompiler.ts";
import {
  agedPriority,
  getRunPriority,
  JOB_PRIORITY_EXPRESSION,
  MAX_PRIORITY,
  MIN_PRIORITY,
  PRIORITY_AGE_STEP_MS,
  parsePriority,
  priorityFromLabels,
  recordRunPriority,
  resolvePriority,
  runPriorities,
} from "./priority.ts";
import { serialTx } from "./serialTx.ts";

const PROCESSES = resolve(import.meta.dirname, "../resources/processes");
const models = readdirSync(PROCESSES)
  .filter((f) => f.endsWith(".bpmn"))
  .map((f) => ({ file: f, xml: readFileSync(join(PROCESSES, f), "utf8") }));
const model = (name: string) => models.find((m) => m.file === `${name}.bpmn`)?.xml ?? assert(false, name);

initSync({ module: readFileSync(join(dirname(createRequire(import.meta.url).resolve("@nanobpm/engine-wasm/readmodel")), "nanobpmn_engine_bg.wasm")) });

interface Job {
  type: string;
  priority: number;
  processInstanceKey: string;
  jobKey: string;
}

function engine() {
  const raw = new TestEngine();
  for (const m of models) raw.deploy(m.xml);
  return {
    raw,
    take: (type: string, max = 100): Job[] => JSON.parse(raw.activateJobs(type, max, 60_000, "test")),
    start: (id: string, variables: Record<string, unknown>) => String(JSON.parse(raw.createInstance(id, JSON.stringify(variables))).processInstanceKey),
    // biome-ignore lint/suspicious/noExplicitAny: the engine's snapshot shape.
    snapshot: (): any => JSON.parse(raw.snapshot()),
  };
}

test("every process model and every compiled graph gives its jobs the run's priority", async () => {
  const graph = await compileDeliveryGraphSemantic({ name: "g", nodes: [{ id: "a", kind: "agent", agent: { jobType: "senior:feature", prompt: "p" } }], edges: [] });
  assert(graph.ok, JSON.stringify(graph));
  for (const { file, xml } of [...models, { file: "compiled graph", xml: graph.semanticBpmn }]) {
    const processes = xml.match(/<bpmn:process /g)?.length ?? 0;
    const found = [...xml.matchAll(/<zeebe:jobPriorityDefinition priority="([^"]*)"/g)].map((m) => m[1]);
    assertEquals(found, Array(processes).fill(JOB_PRIORITY_EXPRESSION), `${file}: add the shared zeebe:jobPriorityDefinition to the process`);
  }
});

test("acceptance: the priority reaches the jobs of each nested process", () => {
  const inputs = { sliceClaims: [{ repo: "o/r", issueNumber: 1, issue: "o/r#1" }], openedPrs: [{ taskId: "t", prKey: "o/r#2" }], waveTasks: [{ id: "t", prompt: "p" }], agentSlaTimeout: "PT1H", escalationSlaTimeout: "PT1H" };
  const reached = new Set<string>();
  for (const parent of ["feature", "implement-cell", "merge-cell", "plan-fanout"]) {
    for (const [, call, child] of model(parent).matchAll(/<bpmn:callActivity id="([^"]+)"[\s\S]*?<zeebe:calledElement processId="([^"]+)"/g)) {
      const e = engine();
      const root = e.start(parent, { ...inputs, priority: 2 });
      // A slice's cell sits in the wave's multi-instance body: the engine lets us enter only the body.
      e.raw.modify(root, JSON.stringify([{ elementId: call === "implement-cell-call" ? "implement" : call }]), "[]");
      if (call === "implement-cell-call") for (const job of e.take("pr.caps-prepare")) e.raw.completeJob(job.jobKey, JSON.stringify({ capsGateKey: "k", hasNeeds: false }));
      const { instances, jobs } = e.snapshot();
      const children = new Set(instances.filter((i: { processId: string }) => i.processId === child).map((i: { key: string }) => i.key));
      const types = new Set<string>(jobs.filter((j: { instanceKey: string; state: string }) => children.has(j.instanceKey) && j.state === "Created").map((j: { jobType: string }) => j.jobType));
      if (child === "human-escalation") {
        // It has a user task and no job, so its scope is what counts.
        assert(instances.some((i: { processId: string; variables: { priority?: number } }) => i.processId === child && i.variables.priority === 2), "human-escalation");
        continue;
      }
      assert(types.size > 0, `${parent}/${call}: no job in ${child}`);
      for (const type of types) {
        for (const job of e.take(type)) assertEquals(job.priority, 2, `${parent}/${call}: ${type}`);
      }
      reached.add(child);
    }
  }
  for (const id of ["implement-cell", "converge-cell", "prerequisite-wait", "integration-fix", "issue-claim-gate", "pr-slot-gate"]) assert(reached.has(id), id);
});

test("a converge cell that ends with an older priority does not undo a change of its feature run", () => {
  const e = engine();
  const root = e.start("feature", { priority: 0, featureKey: "o/r#1", repo: "o/r", prKey: "o/r#2", autoMerge: false, humanApproval: false });
  e.raw.modify(root, JSON.stringify([{ elementId: "converge" }]), "[]");
  const [handOff] = e.take("pr.converge-feature");
  e.raw.setVariables(root, JSON.stringify({ priority: 2 }), true);
  const priorityOf = (key: string) => e.snapshot().instances.find((i: { key: string }) => String(i.key) === key)?.variables.priority;
  assertEquals([priorityOf(root), priorityOf(handOff.processInstanceKey)], [2, 0]);
  e.raw.completeJob(handOff.jobKey, "{}");
  assertEquals(priorityOf(root), 2);
  assertEquals(e.take("lock.release").map((j) => [j.processInstanceKey, j.priority]), [[root, 2]]);
});

test("acceptance: an absent and a null priority both give 0, with no incident", () => {
  const e = engine();
  const absent = e.start("implement-cell", {});
  const nulled = e.start("implement-cell", { priority: null });
  assertEquals(
    e.take("pr.slice-branch").map((j) => [j.processInstanceKey, j.priority]),
    [
      [absent, 0],
      [nulled, 0],
    ],
  );
  assertEquals(e.snapshot().incidents, []);
});

test("acceptance: with one free worker, the review of the higher-priority run is taken first", () => {
  const e = engine();
  const review = (priority: number) => {
    const key = e.start("convergence-loop", { priority, agentSlaTimeout: "PT1H", prKey: `o/r#${priority}` });
    e.raw.modify(key, JSON.stringify([{ elementId: "review-round" }]), "[]");
    return key;
  };
  const [low, normal, urgent] = [review(-1), review(0), review(2)];
  const taken = [1, 2, 3].map(() => e.take("senior:pr-review", 1)[0].processInstanceKey);
  assertEquals(taken, [urgent, normal, low]);
});

test("only an integer from -1 to 2 is a priority; absent and null mean not given", () => {
  for (const v of [-1, 0, 1, 2]) assertEquals(parsePriority(v), { ok: true, priority: v });
  for (const v of [undefined, null]) assertEquals(parsePriority(v), { ok: true, priority: undefined });
  for (const v of [3, -2, 1.5, "1", "", true, Number.NaN, {}]) assertEquals(parsePriority(v).ok, false, String(v));
});

test("without a priority the issue's label decides, on the batch scheduler's scale", () => {
  assertEquals(["critical", "high", "medium", "low"].map((l) => priorityFromLabels([`priority:${l}`])), [2, 1, 0, -1]);
  assertEquals(priorityFromLabels(["bug"]), null);
  assertEquals(resolvePriority(0, ["priority:critical"]), { priority: 0, source: "explicit" });
  assertEquals(resolvePriority(undefined, ["priority:critical"]), { priority: 2, source: "label" });
  assertEquals(resolvePriority(undefined, ["priority:medium"]), { priority: 0, source: "label" }, "a normal label is not a missing one");
  assertEquals(resolvePriority(undefined, ["bug"]), null);
  assertEquals(resolvePriority(undefined, null), null);
});

test("waiting raises a priority step by step, never lowers it and never passes the maximum", () => {
  const after = (p: number, steps: number) => agedPriority(p, 0, steps * PRIORITY_AGE_STEP_MS);
  assertEquals([0, 0.9, 1, 2, 3, 50].map((n) => after(MIN_PRIORITY, n)), [-1, -1, 0, 1, 2, MAX_PRIORITY]);
  assertEquals([1, 2].map((n) => after(1, n)), [1, 1]);
  assertEquals(agedPriority(0, Number.NaN, 1), 0);
  assertEquals(agedPriority(0, 10, 1), 0);
});

test("a graph's isolated gates get the run's priority", async () => {
  const graph = await compileDeliveryGraphSemantic({ name: "g", nodes: [{ id: "a", kind: "agent", agent: { jobType: "senior:feature", prompt: "p", repository: "o/r" }, emits: [{ name: "pr", type: "pr" }] }, { id: "m", kind: "connector", connector: { target: "converge-merge", payload: { pr: "a.pr" } } }], edges: [{ from: "a.pr", to: "m" }] });
  assert(graph.ok, JSON.stringify(graph));
  const seen = new Set<string>();
  for (const [call] of graph.semanticBpmn.matchAll(/<bpmn:callActivity [\s\S]*?<\/bpmn:callActivity>/g)) {
    const gate = /processId="(pr-slot-gate|lock-drain-gate)"/.exec(call)?.[1];
    if (!gate) continue;
    seen.add(gate);
    assert(/<zeebe:input source="[^"]*priority[^"]*" target="priority"/.test(call), gate);
  }
  assert(seen.has("pr-slot-gate"), "the graph asks for a PR slot");
});

test("a priority write is not rolled back with another handler's transaction", async () => {
  const { full } = world();
  let release = () => {};
  const held = new Promise<void>((r) => {
    release = r;
  });
  const failing = serialTx(full.open(), async () => {
    await held;
    throw new Error("rollback");
  }).catch(() => undefined);
  await new Promise((r) => setImmediate(r));
  const write = recordRunPriority(full, "o/r#9", { priority: 2, source: "operator" });
  await new Promise((r) => setImmediate(r));
  release();
  await Promise.all([failing, write]);
  assertEquals(await getRunPriority(full, "o/r#9"), { priority: 2, source: "operator" });
});

test("the store keeps one priority per run", async () => {
  const { full } = world();
  assertEquals(await getRunPriority(full, "o/r#1"), null);
  await recordRunPriority(full, "o/r#1", { priority: 1, source: "label" });
  await recordRunPriority(full, "o/r#1", { priority: 2, source: "operator" });
  assertEquals(await getRunPriority(full, "o/r#1"), { priority: 2, source: "operator" });
  const of = await runPriorities(full);
  assertEquals([of("o/r#1"), of("o/r#9")], [2, 0]);
});
