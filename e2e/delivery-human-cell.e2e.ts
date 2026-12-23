// Issue #1916: a compiled `human` node runs through the ONE shared `delivery-human` cell (a callActivity
// from `<el>_humanCell`) instead of an inlined per-node user task. Every node's task parks on the bare
// `delivery-human-task` in its own child instance; `resolveDeliveryHumanTask` maps it back to its node
// (the child's `nodeElement`/`nodeId` + its parent instance). These scenarios pin the behaviours the
// operator asked for: two human nodes open at once each complete their OWN node, a repeated graph with
// the same node id under different parents never crosses over, the per-node typed emit coercion still
// holds in the caller, the cell's SLA ends the node escalated, and an unresolvable cell task is refused.
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { type TestApp } from "@nanobpm/urban-testkit";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { completeEscalationAsHuman } from "../app/agentCompletion.ts";
import { DELIVERY_HUMAN_ELEMENT, DELIVERY_HUMAN_PROCESS_ID, resolveDeliveryHumanTask } from "../app/deliveryHuman.ts";
import { runDeliveryGraph } from "../app/deliveryRunner.ts";
import type { DeliveryGraph } from "../nano-generated/api-io.d.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const GITHUB_ENV: Record<string, string> = { NANO_PR_GITHUB_TRANSPORT: "token", GITHUB_TOKEN: "" };

interface OpenHuman {
  userTaskKey: string;
  childKey: string;
  nodeId: string | null;
  callerInstanceKey: string;
}

/** Every open shared-cell human task, resolved to its node through the ONE lookup. */
async function openHumans(app: TestApp): Promise<OpenHuman[]> {
  const out: OpenHuman[] = [];
  for (const t of await app.engine.searchUserTasks({ state: "CREATED" })) {
    if (t.elementId !== DELIVERY_HUMAN_ELEMENT) continue;
    const childKey = String(t.processInstanceKey);
    const res = await resolveDeliveryHumanTask(app.engine, { elementId: t.elementId, processInstanceKey: childKey });
    assert.ok(res?.ok, `cell task ${t.userTaskKey} resolves to its node: ${JSON.stringify(res)}`);
    out.push({ userTaskKey: String(t.userTaskKey), childKey, nodeId: res.nodeId, callerInstanceKey: res.callerInstanceKey });
  }
  return out;
}

function takenFlows(app: TestApp): string[] {
  const flows = app.snapshot().takenSequenceFlows;
  return (Array.isArray(flows) ? flows : []).flatMap((f) =>
    typeof f === "object" && f !== null && "from" in f && "to" in f ? [`${String(f.from)}->${String(f.to)}`] : [],
  );
}

describe("delivery-graph human node — shared delivery-human cell (#1916)", () => {
  const dirs: string[] = [];
  const apps: TestApp[] = [];
  const boot = async (): Promise<TestApp> => {
    const dir = testTmpDir("nwf-human-cell-e2e-");
    dirs.push(dir);
    const app = await bootPreMigrated(APP_ROOT, { env: { ...GITHUB_ENV, NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
    apps.push(app);
    return app;
  };
  after(async () => {
    for (const app of apps) await app.stop?.();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  test("two human nodes open at once: each completion routes to its OWN node and its typed emit is coerced in the caller", async () => {
    const app = await boot();
    let boundFacts: unknown;
    await app.engine.registerWorker(
      "pr.delivery-connector",
      async (job) => {
        boundFacts = (job.variables as Record<string, unknown>).boundFacts;
        return { connectorOutcome: "delivered" };
      },
      { fetchVariables: ["boundFacts"] },
    );
    const graph: DeliveryGraph = {
      name: "two humans",
      nodes: [
        { id: "count", kind: "human", human: { prompt: "how many?" }, emits: [{ name: "n", type: "number" }] },
        { id: "approve", kind: "human", human: { prompt: "approve?" }, emits: [{ name: "ok", type: "boolean" }] },
        { id: "c", kind: "connector", connector: { target: "slack", dedupeKey: "human-cell-1" } },
      ],
      edges: [
        { from: "count.n", to: "c" },
        { from: "approve.ok", to: "c" },
      ],
    };
    const run = await runDeliveryGraph(app.engine, graph, { escalationSlaTimeout: "PT1H", repoless: true });
    assert.ok(run.ok, JSON.stringify(run));
    const pik = String(run.handle.processInstanceKey);
    await app.settle();

    const open = await openHumans(app);
    assert.deepEqual(open.map((h) => h.nodeId).sort(), ["approve", "count"], "both human nodes park at once, each in its own cell");
    for (const h of open) assert.equal(h.callerInstanceKey, pik, "each cell resolves to the calling graph instance");

    // The form captures TEXT; the caller's per-node output mapping coerces it to the declared type.
    for (const h of open) {
      const value = h.nodeId === "count" ? "7" : "true";
      const done = await completeEscalationAsHuman(app.db, app.engine, { userTaskKey: h.userTaskKey, variables: { value }, operatorId: "op" });
      assert.ok(done.ok, `completion of ${h.nodeId} routes: ${JSON.stringify(done)}`);
      await app.settle();
    }
    const facts = Array.isArray(boundFacts) ? [...boundFacts].sort((x, y) => String(x.from).localeCompare(String(y.from))) : boundFacts;
    assert.deepEqual(
      facts,
      [
        { from: "approve", name: "ok", value: true },
        { from: "count", name: "n", value: 7 },
      ],
      "each node publishes ITS OWN coerced value (number 7, boolean true) — never a sibling's text",
    );
  });

  test("a repeated graph: the same node id under different parents resolves to its own run, and completing one advances only that run", async () => {
    const app = await boot();
    const graph: DeliveryGraph = {
      name: "repeated",
      nodes: [
        { id: "first", kind: "human", human: { prompt: "first" } },
        { id: "second", kind: "human", human: { prompt: "second" } },
      ],
      edges: [{ from: "first", to: "second" }],
    };
    const a = await runDeliveryGraph(app.engine, graph, { escalationSlaTimeout: "PT1H", repoless: true, runKey: "run-a" });
    const b = await runDeliveryGraph(app.engine, graph, { escalationSlaTimeout: "PT1H", repoless: true, runKey: "run-b" });
    assert.ok(a.ok && b.ok, JSON.stringify({ a, b }));
    const runA = String(a.handle.processInstanceKey);
    const runB = String(b.handle.processInstanceKey);
    assert.notEqual(runA, runB);
    await app.settle();

    const open = await openHumans(app);
    assert.equal(open.length, 2);
    assert.deepEqual(open.map((h) => h.nodeId), ["first", "first"], "both runs park on the same node id");
    assert.deepEqual(open.map((h) => h.callerInstanceKey).sort(), [runA, runB].sort(), "…each under its OWN parent");

    const inA = open.find((h) => h.callerInstanceKey === runA);
    assert.ok(inA);
    const done = await completeEscalationAsHuman(app.db, app.engine, { userTaskKey: inA.userTaskKey, variables: {}, operatorId: "op" });
    assert.ok(done.ok, JSON.stringify(done));
    await app.settle();

    const after = await openHumans(app);
    assert.deepEqual(
      after.map((h) => `${h.callerInstanceKey}:${h.nodeId}`).sort(),
      [`${runA}:second`, `${runB}:first`].sort(),
      "run A advanced to its second node; run B is still on its first",
    );
  });

  test("the cell's SLA elapsing ends the node escalated (no task left open)", async () => {
    const app = await boot();
    const graph: DeliveryGraph = { name: "sla", nodes: [{ id: "slow", kind: "human", human: { prompt: "slow" } }], edges: [] };
    const run = await runDeliveryGraph(app.engine, graph, { escalationSlaTimeout: "PT1M", repoless: true });
    assert.ok(run.ok, JSON.stringify(run));
    await app.settle();
    assert.equal((await openHumans(app)).length, 1, "the human node parks in its cell");

    await app.advanceTime(61_000);
    await app.settle();
    assert.equal((await openHumans(app)).length, 0, "the SLA timer withdrew the task");
    const flows = takenFlows(app);
    assert.ok(flows.includes("be_delivery_human_sla->mark-escalated"), `the cell took its SLA path: ${flows.join(", ")}`);
    assert.ok(
      flows.some((f) => /^[A-Za-z0-9_]+_hgw->[A-Za-z0-9_]+_escEnd$/.test(f)),
      `the caller routed the escalated outcome to the node's escalated end: ${flows.join(", ")}`,
    );
  });

  test("a cell task whose node cannot be resolved is refused, never guessed", async () => {
    const app = await boot();
    // A `delivery-human` instance started on its own: no calling graph instance, no node element.
    await app.engine.createInstance({ processDefinitionId: DELIVERY_HUMAN_PROCESS_ID, awaitCompletion: false, variables: { escalationSlaTimeout: "PT1H" } });
    await app.settle();
    const [task] = (await app.engine.searchUserTasks({ state: "CREATED" })).filter((t) => t.elementId === DELIVERY_HUMAN_ELEMENT);
    assert.ok(task, "the orphan cell task is open");
    const res = await resolveDeliveryHumanTask(app.engine, { elementId: DELIVERY_HUMAN_ELEMENT, processInstanceKey: task.processInstanceKey });
    assert.equal(res?.ok, false, "it does not resolve to any node");
    const done = await completeEscalationAsHuman(app.db, app.engine, { userTaskKey: String(task.userTaskKey), variables: {}, operatorId: "op" });
    assert.equal(done.ok, false);
    assert.match(String(done.reason), /unresolved delivery-human node/);
    const still = (await app.engine.searchUserTasks({ state: "CREATED" })).some((t) => t.userTaskKey === task.userTaskKey);
    assert.ok(still, "the refused task stays open");
  });
});
