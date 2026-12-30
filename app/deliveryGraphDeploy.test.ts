// End-to-end coverage that the delivery-graph compiler (ADR 0005) emits BPMN that is BOTH
// EXECUTABLE and RENDERABLE — the two disjoint validity axes of the one BPMN in this system that is
// generated at RUNTIME by raw string concatenation rather than authored (issue #451).
//
// The pure compiler tests (`deliveryGraphCompiler.test.ts`) assert only on the XML STRING SHAPE
// (`includes(...)`, regex counts). A string-shape assert proves the text LOOKS right; it does NOT
// prove it DEPLOYS — a mis-wired boundary event, a flow to a dropped element, a bad `ioMapping`, or a
// `jobType` typo yields BPMN that passes every `includes()` and still fails `engine.deploy(xml)` with
// a misleading "unknown target element" at the flow (the AGENTS.md "it parsed but didn't execute"
// drift class). So here we DEPLOY the compiled graph through the real in-process WASM engine
// (`@nanobpm/urban-testkit`) via the SAME S4 path the runner uses (`runDeliveryGraph`) and ADVANCE a
// live instance to a terminal state — the exact deploy → instance → user-tasks → complete → terminal
// path that otherwise only gets hand-verified against a live node.
//
// Renderability and executability are DISJOINT (a graph can lay out perfectly and still fail deploy,
// and vice-versa), so `di coverage` guards the visual axis independently: every emitted flow node
// carries a `bpmndi:BPMNShape` and every sequence flow a `bpmndi:BPMNEdge`, so a future node kind
// cannot silently ship without a diagram (AGENTS.md: "BPMN Models need DI for rendering").
import { test } from "node:test";
import { createWasmEngineClient } from "@nanobpm/urban-testkit";
import { assert, assertEquals } from "#test-assert";
import "../test/completedElementInstances.ts";
import { DELIVERY_CONNECTOR_TASK_TYPE } from "./deliveryConnector.ts";
import { CAPTURE_FRICTION_JOB_TYPE, compileDeliveryGraph, LOCK_ACQUIRE_JOB_TYPE, LOCK_RELEASE_JOB_TYPE } from "./deliveryGraphCompiler.ts";
import { runDeliveryGraph } from "./deliveryRunner.ts";
import { changedReconcileFields, reconcileDeliveryPr } from "./deliveryPrReconcile.ts";
import { supervisorPush } from "./authFaultEscalation.ts";
import { bridgedSupervisorPushed, PUSH_EVIDENCE_ATTEMPT_VAR, type PushEvidenceEngine } from "./supervisorPushBridge.ts";
import { jobStream } from "./agentic/correlation.ts";
import {
  TRANSCRIPT_URL_BASE_VAR,
  TRANSCRIPT_URL_VAR,
  transcriptUrlBaseFor,
  transcriptUrlForJob,
} from "./agentic/transcript-url.ts";
import type { DeliveryGraph } from "../nano-generated/api-io.d.ts";
import { DELIVERY_HUMAN_PROCESS_ID, isDeliveryEscalationTwin, resolveDeliveryHumanTask } from "./deliveryHuman.ts";
import { deployWaitProbeCell } from "../test/waitProbeCell.ts";

/** A graph exercising the full node-kind matrix: `agent` (a named `senior:*` job), `wait` (the
 *  `pr.readiness-probe` poll gate), `human` (a user task), and `connector` (the delivery-connector
 *  delegate). This is the ADR's motivating release runbook. */
const MATRIX_GRAPH: DeliveryGraph = {
  name: "release runbook",
  nodes: [
    { id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "un-draft + merge #B" } },
    { id: "watch", kind: "wait", wait: { kind: "pr", target: "owner/repo#42", match: { prState: "merged" } }, emits: [{ name: "mergedSha", type: "string" }] },
    { id: "publish", kind: "human", human: { prompt: "run the manual OTP publish" }, emits: [{ name: "resolvedArtifact", type: "artifact" }] },
    { id: "consume", kind: "connector", connector: { target: "npm:install", dedupeKey: "consume-1" } },
  ],
  edges: [
    { from: "impl", to: "watch" },
    { from: "watch.mergedSha", to: "publish" },
    { from: "publish.resolvedArtifact", to: "consume" },
  ],
};

/** The generic completion payload for a delivery user task. Satisfies BOTH the `human` node's output
 *  ioMapping (`value` → `humanEmitValue`, `resolvedArtifact` → `humanEmitArtifact`, `note` →
 *  `humanNote`) and the escalation task's generic form (`value` required, `note`). */
const HUMAN_PAYLOAD = { value: "done", note: "ok", resolvedArtifact: "@nanobpm/demo@1.0.0" };

/** Issue #1916: the open tasks of a graph run — its own, plus each human node's task parked in a shared
 *  `delivery-human` cell child, re-keyed through the ONE resolver onto the node's canonical
 *  `delivery-human-task__<element>` id so the drive loops see one per-node id either way. */
async function openGraphTasks(
  engine: Awaited<ReturnType<typeof createWasmEngineClient>>,
  key: string,
): Promise<Awaited<ReturnType<Awaited<ReturnType<typeof createWasmEngineClient>>["searchUserTasks"]>>> {
  const own = await engine.searchUserTasks({ processInstanceKey: key, state: "CREATED" });
  const cells = await engine.searchProcessInstances({ parentProcessInstanceKey: key, state: "ACTIVE" });
  const out = [...own];
  for (const c of cells) {
    if (c.processDefinitionId !== DELIVERY_HUMAN_PROCESS_ID) continue;
    for (const t of await engine.searchUserTasks({ processInstanceKey: c.processInstanceKey, state: "CREATED" })) {
      const res = await resolveDeliveryHumanTask(engine, { elementId: t.elementId ?? "", processInstanceKey: c.processInstanceKey });
      out.push(res?.ok ? { ...t, elementId: res.nodeTaskId } : t);
    }
  }
  return out;
}

/** Upper bound on drive rounds — a terminal graph settles in a handful; the cap turns a wiring bug
 *  (a node that never advances) into a loud failure instead of a hang. */
const MAX_ROUNDS = 16;

/** A WASM engine with the in-body `pr.capture-friction` step (issue #1104) served as a no-op, so every
 *  compiled agent cell's post-agent capture completes like the production host worker does. */
async function engineWithFrictionCapture(): Promise<Awaited<ReturnType<typeof createWasmEngineClient>>> {
  const engine = await createWasmEngineClient();
  // Issue #1812: every compiled wait node calls the shared `wait-probe` cell.
  await deployWaitProbeCell(engine);
  await engine.registerWorker(CAPTURE_FRICTION_JOB_TYPE, async () => ({}));
  // Issue #1348: a repo-scoped agent step acquires/releases its repo lock; grant it immediately so
  // tests that run against a repository (not repoless) reach the step's work.
  await engine.registerWorker(LOCK_ACQUIRE_JOB_TYPE, async () => ({ lockGranted: true }));
  await engine.registerWorker(LOCK_RELEASE_JOB_TYPE, async () => ({}));
  // Issue #2052: a PR-opening step asks for a PR slot first; no limit here.
  await engine.registerWorker("pr-slot.acquire", async () => ({ prSlotGranted: true, prSlotCount: null }));
  return engine;
}

test("deploy+advance: a well-formed graph deploys through the real engine and every node kind advances to a COMPLETED instance", async () => {
  const engine = await engineWithFrictionCapture();
  try {
    // Serve every service node's job so each node completes NORMALLY (no boundary timeout fires): the
    // agent job, the readiness probe (return `ready: true` so the poll loop exits on its first pass),
    // and the connector delegate.
    await engine.registerWorker("senior:feature", async () => ({}));
    await engine.registerWorker("pr.readiness-probe", async () => ({ ready: true, mergedSha: "deadbeefcafe" }));
    await engine.registerWorker(DELIVERY_CONNECTOR_TASK_TYPE, async () => ({}));

    const run = await runDeliveryGraph(engine, MATRIX_GRAPH, { repoless: true });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;

    // Drive to terminal: serve jobs (drain), then complete any parked human user task, repeat. No
    // virtual-clock advance — the happy path stalls ONLY on the human node, never on a timer.
    const humanTasks: string[] = [];
    let state = "?";
    for (let round = 0; round < MAX_ROUNDS; round++) {
      await engine.drain();
      const [pi] = await engine.searchProcessInstances({ processInstanceKeys: [key] });
      assert(pi, `no process instance snapshot for ${key} — searchProcessInstances returned empty`);
      state = pi.state ?? "?";
      if (state === "COMPLETED" || state === "TERMINATED") break;
      const open = await openGraphTasks(engine, key);
      assert(open.length > 0, `instance is ${state} with no open user task — a service node never advanced`);
      for (const t of open) {
        humanTasks.push(t.elementId ?? "?");
        await engine.completeUserTask(t.userTaskKey, HUMAN_PAYLOAD);
      }
    }

    assertEquals(state, "COMPLETED", "the deployed delivery graph must run to a COMPLETED instance");
    // The ONE stop on the happy path is the `publish` human node; its compiled user-task element id is
    // `delivery-human-task__<element>`. Assert we actually surfaced (and completed) it — proof the
    // human node's user task deployed and is completable, not just that the instance ended.
    assertEquals(humanTasks.length, 1, `expected exactly one human user task, saw ${JSON.stringify(humanTasks)}`);
    assert(
      humanTasks[0].startsWith("delivery-human-task__") && !isDeliveryEscalationTwin(humanTasks[0]),
      `expected a human node task, saw ${humanTasks[0]}`,
    );
  } finally {
    await engine.close();
  }
});

test("deploy+advance: a stalled service node escalates on its node-timeout boundary onto a human-completable task that advances the instance to COMPLETED", async () => {
  const engine = await engineWithFrictionCapture();
  try {
    // A minimal agent → human graph. We deliberately register NO `senior:feature` worker, so the agent
    // node stalls and MUST escalate on its `=nodeTimeout` boundary timer — the exact path a stuck node
    // takes on a live fleet (and the one hand-verified against the engine host).
    const graph: DeliveryGraph = {
      name: "escalation graph",
      nodes: [
        { id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "do it" } },
        { id: "signoff", kind: "human", human: { prompt: "sign off" } },
      ],
      edges: [{ from: "impl", to: "signoff" }],
    };
    // Issue #1016: the boundary arm consults the activation ledger via `pr.agent-sla-check`. Stub it as
    // an ACTIVATED job whose work SLA has elapsed, so the work-SLA escalation fires.
    await engine.registerWorker("pr.agent-sla-check", async () => ({ agentSlaExpired: true, agentSlaReason: "activated by worker w1" }));
    // Short node timeout so the boundary fires within one virtual-clock advance; a long SLA so the
    // human node's own escalation boundary never fires during the drive.
    const run = await runDeliveryGraph(engine, graph, { nodeTimeout: "PT1M", escalationSlaTimeout: "PT1H", repoless: true });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;

    // The stalled agent has NOT escalated yet: no user task before the timeout.
    await engine.drain();
    let open = await openGraphTasks(engine, key);
    assertEquals(open.length, 0, "the stalled agent must not surface a task before its node timeout");

    // Fire the PT1M node-timeout boundary → the agent node escalates onto its `__esc` user task.
    await engine.advanceTime(60_000);
    open = await openGraphTasks(engine, key);
    assertEquals(open.length, 1, "the node timeout must surface exactly one escalation user task");
    assert(open[0].elementId?.endsWith("__esc"), `expected an __esc escalation task, saw ${open[0].elementId}`);

    // Complete the escalation task → the agent node ends → the flow reaches the human node → complete
    // that → terminal.
    const completed: string[] = [];
    let state = "?";
    for (let round = 0; round < MAX_ROUNDS; round++) {
      await engine.drain();
      const [pi] = await engine.searchProcessInstances({ processInstanceKeys: [key] });
      assert(pi, `no process instance snapshot for ${key} — searchProcessInstances returned empty`);
      state = pi.state ?? "?";
      if (state === "COMPLETED" || state === "TERMINATED") break;
      const tasks = await openGraphTasks(engine, key);
      assert(tasks.length > 0, `instance is ${state} with no open task after escalation — a node never advanced`);
      for (const t of tasks) {
        completed.push(t.elementId ?? "?");
        await engine.completeUserTask(t.userTaskKey, HUMAN_PAYLOAD);
      }
    }

    assertEquals(state, "COMPLETED", "completing the escalation + human task must run the graph to COMPLETED");
    assert(
      completed.some((id) => id.endsWith("__esc")),
      `the escalation task must have been driven, saw ${JSON.stringify(completed)}`,
    );
    assert(
      completed.some((id) => id.startsWith("delivery-human-task__") && !isDeliveryEscalationTwin(id)),
      `the downstream human task must have been driven, saw ${JSON.stringify(completed)}`,
    );
  } finally {
    await engine.close();
  }
});

test("issue #1016: a NEVER-ACTIVATED (or within-budget) agent job is never escalated or cancelled — only an SLA elapsed since activation escalates", async () => {
  const engine = await engineWithFrictionCapture();
  try {
    const graph: DeliveryGraph = {
      name: "queued graph",
      nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "do it" } }],
      edges: [],
    };
    // The ledger says: not yet activated / within budget → keep waiting (the non-interrupting check
    // leaves the live job alone). Flip to "elapsed since activation" afterwards to prove the SAME cycle
    // boundary escalates once the work SLA has actually run out.
    let activated = false;
    let checks = 0;
    await engine.registerWorker("pr.agent-sla-check", async () => {
      checks++;
      return activated
        ? { agentSlaExpired: true, agentSlaReason: "activated by worker w1" }
        : { agentSlaExpired: false, agentSlaReason: "not yet activated" };
    });
    const run = await runDeliveryGraph(engine, graph, { nodeTimeout: "PT1M", escalationSlaTimeout: "PT1H", repoless: true });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;
    await engine.drain();

    // Two full SLA budgets elapse with the job never activated: NO escalation task, instance still live.
    for (let i = 0; i < 2; i++) {
      await engine.advanceTime(60_000);
      await engine.drain();
    }
    assertEquals(checks >= 2, true, `the SLA check must run on each boundary fire (ran ${checks})`);
    const open = await openGraphTasks(engine, key);
    assertEquals(open.length, 0, "a never-activated job must not raise the work-SLA escalation");
    const [pi] = await engine.searchProcessInstances({ processInstanceKeys: [key] });
    assertEquals(pi?.state, "ACTIVE", "the waiting node keeps the instance live");

    // Once activated, the next work-SLA elapse escalates as before.
    activated = true;
    await engine.advanceTime(60_000);
    await engine.drain();
    const esc = await openGraphTasks(engine, key);
    assertEquals(esc.length, 1, "an activated job that overruns its SLA escalates");
    assert(esc[0].elementId?.endsWith("__esc"), `expected an __esc escalation task, saw ${esc[0].elementId}`);

    // Retry re-arms the work SLA: the previous expiry must NOT immediately re-fire the escalation, and a
    // fresh (not-yet-activated) attempt waits again rather than escalating.
    activated = false;
    await engine.completeUserTask(esc[0].userTaskKey, { decision: "retry" });
    await engine.drain();
    const afterRetry = await openGraphTasks(engine, key);
    assertEquals(afterRetry.length, 0, "a Retry must not re-fire the previous attempt's SLA expiry");
    await engine.advanceTime(60_000);
    await engine.drain();
    assertEquals((await openGraphTasks(engine, key)).length, 0, "the retried, not-yet-activated attempt keeps waiting");
  } finally {
    await engine.close();
  }
});

test("issue #1016 review: agent completion while an SLA check is still PENDING cancels the check and completes the node", async () => {
  const engine = await engineWithFrictionCapture();
  try {
    const graph: DeliveryGraph = {
      name: "pending check graph",
      nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "do it" } }],
      edges: [],
    };
    // No `pr.agent-sla-check` worker: the check fires and its job stays QUEUED (as on a starved fleet).
    const run = await runDeliveryGraph(engine, graph, { nodeTimeout: "PT1M", escalationSlaTimeout: "PT1H", repoless: true });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;
    await engine.drain();
    await engine.advanceTime(60_000);
    await engine.drain();
    // Issue #1814: the check runs in the node's CHILD `agent-work-sla` instance.
    const [cell] = await engine.searchProcessInstances({ parentProcessInstanceKey: key, processDefinitionId: "agent-work-sla", state: "ACTIVE" });
    assert(cell, "precondition: the node called the shared agent-work-sla cell");
    const pending = await engine.searchJobs({ processInstanceKey: cell.processInstanceKey, type: "pr.agent-sla-check", state: "CREATED" });
    assert(pending.length >= 1, "precondition: an SLA check job is pending");
    // Now the agent completes.
    await engine.registerWorker("senior:feature", async () => ({}));
    await engine.drain();
    const [pi] = await engine.searchProcessInstances({ processInstanceKeys: [key] });
    assertEquals(pi?.state, "COMPLETED", "the pending SLA check must not hold the node open after the agent completes");
    assertEquals((await openGraphTasks(engine, key)).length, 0, "finished work is never escalated");
    const [after] = await engine.searchProcessInstances({ processInstanceKeys: [cell.processInstanceKey] });
    assert(after?.state !== "ACTIVE", "the agent's completion cancels the pending SLA cell");
  } finally {
    await engine.close();
  }
});

/** Issue #2003: runs `fn` (a graph launch, which seeds each node's queue-wait) under a queue limit. */
async function withQueueLimit<T>(limit: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.NANO_PR_AGENT_QUEUE_LIMIT;
  process.env.NANO_PR_AGENT_QUEUE_LIMIT = limit;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.NANO_PR_AGENT_QUEUE_LIMIT;
    else process.env.NANO_PR_AGENT_QUEUE_LIMIT = prev;
  }
}

test("issue #1020: a never-activated agent job past its queue-wait threshold raises a NON-cancelling capacity alert; the job stays queued and completion withdraws the alert", async () => {
  const engine = await engineWithFrictionCapture();
  try {
    const graph: DeliveryGraph = {
      name: "starved graph",
      nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "do it" } }],
      edges: [],
    };
    let queueChecks = 0;
    await engine.registerWorker("pr.agent-sla-check", async (job: { variables: Record<string, unknown> }) => {
      if (typeof job.variables.queueCheck === "string" && job.variables.queueCheck.length > 0) {
        queueChecks++;
        return { agentQueueStarved: true, agentQueueReason: "no worker picked up `senior:feature` for 2m; 0 workers are serving it" };
      }
      return { agentSlaExpired: false, agentSlaReason: "not yet activated" };
    });
    // Issue #2003: the node's queue-wait threshold is the agent queue limit (PT2M here).
    const run = await withQueueLimit("PT2M", () => runDeliveryGraph(engine, graph, { nodeTimeout: "PT1M", escalationSlaTimeout: "PT1H", repoless: true }));
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;
    await engine.drain();

    // One work SLA elapses: below the queue-wait threshold — no alert yet.
    await engine.advanceTime(60_000);
    await engine.drain();
    assertEquals((await openGraphTasks(engine, key)).length, 0, "no alert before the queue-wait threshold");

    // The queue-wait threshold (the PT2M queue limit + half a check tick = 150s) elapses: ONE capacity alert, and the agent job is still queued (not cancelled).
    await engine.advanceTime(90_000);
    await engine.drain();
    assertEquals(queueChecks, 1, "the queue-wait check runs once per attempt");
    const alerts = await openGraphTasks(engine, key);
    assertEquals(alerts.length, 1, "a capacity alert is raised");
    assert(alerts[0].elementId?.endsWith("__esc__queue"), `expected a __esc__queue alert, saw ${alerts[0].elementId}`);
    assert(isDeliveryEscalationTwin(alerts[0].elementId ?? ""), "the alert is a recognised escalation twin (Tasks inbox)");
    const queued = await engine.searchJobs({ processInstanceKey: key, type: "senior:feature", state: "CREATED" });
    assertEquals(queued.length, 1, "the agent job keeps its queue position (never cancelled / re-queued)");

    // A worker finally picks it up: completion withdraws the unanswered alert and finishes the run.
    await engine.registerWorker("senior:feature", async () => ({}));
    await engine.drain();
    const [pi] = await engine.searchProcessInstances({ processInstanceKeys: [key] });
    assertEquals(pi?.state, "COMPLETED", "the alert never holds the node open once the agent completes");
    assertEquals((await openGraphTasks(engine, key)).length, 0, "the alert is withdrawn");
  } finally {
    await engine.close();
  }
});

test("issue #1020: acknowledging the capacity alert leaves the queued agent job untouched", async () => {
  const engine = await engineWithFrictionCapture();
  try {
    const graph: DeliveryGraph = {
      name: "ack graph",
      nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "do it" } }],
      edges: [],
    };
    await engine.registerWorker("pr.agent-sla-check", async (job: { variables: Record<string, unknown> }) =>
      typeof job.variables.queueCheck === "string" && job.variables.queueCheck.length > 0
        ? { agentQueueStarved: true, agentQueueReason: "starved" }
        : { agentSlaExpired: false, agentSlaReason: "" });
    const run = await withQueueLimit("PT2M", () => runDeliveryGraph(engine, graph, { nodeTimeout: "PT1M", escalationSlaTimeout: "PT1H", repoless: true }));
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;
    await engine.drain();
    await engine.advanceTime(150_000);
    await engine.drain();
    const [alert] = await openGraphTasks(engine, key);
    assert(alert !== undefined, "precondition: a capacity alert is open");
    await engine.completeUserTask(alert.userTaskKey, HUMAN_PAYLOAD);
    await engine.drain();
    assertEquals((await engine.searchJobs({ processInstanceKey: key, type: "senior:feature", state: "CREATED" })).length, 1, "the queued job survives the acknowledgement");
    const [pi] = await engine.searchProcessInstances({ processInstanceKeys: [key] });
    assertEquals(pi?.state, "ACTIVE", "the node keeps waiting for a worker");
  } finally {
    await engine.close();
  }
});

/** Every BPMN flow-node tag that must carry a `bpmndi:BPMNShape` to be rendered by human tooling. */
const FLOW_NODE_TAGS = [
  "startEvent",
  "endEvent",
  "task",
  "serviceTask",
  "userTask",
  "subProcess",
  "exclusiveGateway",
  "parallelGateway",
  "inclusiveGateway",
  "boundaryEvent",
  "intermediateCatchEvent",
  "intermediateThrowEvent",
  "callActivity",
].join("|");

/** Extract every `id="…"` for the given opening-tag alternation from the BPMN source. */
function idsForTags(bpmn: string, tagAlternation: string): string[] {
  const re = new RegExp(`<bpmn:(?:${tagAlternation})\\b[^>]*\\bid="([^"]+)"`, "g");
  return [...bpmn.matchAll(re)].map((m) => m[1]);
}

test("di coverage: every compiled flow node carries a BPMNShape and every sequence flow a BPMNEdge", async () => {
  const r = await compileDeliveryGraph(MATRIX_GRAPH);
  assert(r.ok, `expected ok:true, got ${JSON.stringify(r)}`);
  const bpmn = r.bpmn;

  const flowNodeIds = idsForTags(bpmn, FLOW_NODE_TAGS);
  assert(flowNodeIds.length > 0, "expected the compiled graph to contain flow nodes");
  const shapeless = flowNodeIds.filter(
    (id) => !new RegExp(`<bpmndi:BPMNShape[^>]*bpmnElement="${escapeRe(id)}"`).test(bpmn),
  );
  assertEquals(shapeless, [], `every flow node must have a BPMNShape; missing: ${JSON.stringify(shapeless)}`);

  const sequenceFlowIds = idsForTags(bpmn, "sequenceFlow");
  assert(sequenceFlowIds.length > 0, "expected the compiled graph to contain sequence flows");
  const edgeless = sequenceFlowIds.filter(
    (id) => !new RegExp(`<bpmndi:BPMNEdge[^>]*bpmnElement="${escapeRe(id)}"`).test(bpmn),
  );
  assertEquals(edgeless, [], `every sequence flow must have a BPMNEdge; missing: ${JSON.stringify(edgeless)}`);
});

/** Escape a BPMN element id for embedding in a RegExp (ids can contain `.` from fact-qualified names). */
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Read a running process instance's scope variables out of the wasm engine's raw snapshot, by key. */
function instanceVariables(engine: { snapshot(): Record<string, unknown> }, key: string): Record<string, unknown> {
  const snap = engine.snapshot();
  const instances = snap.instances;
  assert(Array.isArray(instances), "snapshot.instances is an array of instance rows");
  const row = instances.find((i): i is { key: string; variables: Record<string, unknown> } => {
    return typeof i === "object" && i !== null && (i as { key?: unknown }).key === key;
  });
  assert(row !== undefined, `no snapshot instance row for ${key}`);
  return row.variables ?? {};
}

test("#543 transcript correlation: a completed agent job exposes a resolvable instance-scope transcriptUrl", async () => {
  const engine = await engineWithFrictionCapture();
  try {
    // A minimal agent→human graph: the agent job completes (emitting its transcript URL the way the
    // real fleet worker does — the seeded base + its own jobKey-scoped stream), then the instance parks
    // on the human node so its scope variables are still inspectable (a bare agent graph would COMPLETE
    // and drop them). The worker captures its jobKey so the test can assert the exact URL the SSOT
    // builder yields for it.
    let workerJobKey = "";
    let seededBase: unknown;
    await engine.registerWorker(
      "senior:feature",
      async (job) => {
        workerJobKey = String(job.jobKey);
        seededBase = job.variables?.transcriptUrlBase;
        // Mirror the harness: append the jobKey-scoped stream id to the app-seeded base (#486/#543).
        return { transcriptUrl: `${String(job.variables?.transcriptUrlBase)}${jobStream(workerJobKey)}` };
      },
      { fetchVariables: [TRANSCRIPT_URL_BASE_VAR] },
    );

    const graph: DeliveryGraph = {
      name: "transcript correlation",
      nodes: [
        { id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "ship it" } },
        { id: "review", kind: "human", human: { prompt: "review the run" } },
      ],
      edges: [{ from: "impl", to: "review" }],
    };
    const run = await runDeliveryGraph(engine, graph, { repoless: true });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;

    // Drive until the agent node has completed and the instance parks on the human user task.
    let parked = false;
    for (let round = 0; round < MAX_ROUNDS; round++) {
      await engine.drain();
      const open = await openGraphTasks(engine, key);
      if (open.length > 0) {
        parked = true;
        break;
      }
    }
    assert(parked, "the agent node must complete and the instance park on the human node");

    // The app seeded the transcript endpoint base onto the agent job (input mapping)...
    assertEquals(seededBase, transcriptUrlBaseFor(), "the agent job receives the seeded transcriptUrlBase");
    // ...and the worker-emitted transcriptUrl propagated up to the process-instance scope (output
    // mapping), resolving to EXACTLY the SSOT URL for that jobKey — the link Nano Explorer renders.
    const vars = instanceVariables(engine, key);
    assertEquals(
      vars[TRANSCRIPT_URL_VAR],
      transcriptUrlForJob(workerJobKey),
      "the completed agent job exposes a resolvable, correct transcriptUrl on the instance",
    );
  } finally {
    await engine.close();
  }
});

// ── S7: guarded (conditional) routing DEPLOYS and ROUTES on the real engine (ADR 0005 S7) ──────────
// The compiler tests prove a guarded split emits an exclusiveGateway with FEEL conditions; only a live
// deploy proves the engine EVALUATES those conditions and takes exactly ONE branch. Here the `bump`
// agent's emitted scalar (`result`) is published to a process var and the exclusive gateway routes on
// it: the breaking outcome runs the `migrate` node, the green outcome skips straight to `release`, and
// BOTH re-converge on the exclusive merge to a COMPLETED instance (a parallel merge would deadlock the
// skipped branch). A guarded string fact needs a `default`, so green rides the else-flow.
const GUARDED_ADOPT: DeliveryGraph = {
  name: "adopt runbook",
  nodes: [
    { id: "bump", kind: "agent", agent: { jobType: "senior:bump" }, emits: [{ name: "result", type: "string" }] },
    { id: "migrate", kind: "agent", agent: { jobType: "senior:migrate" } },
    { id: "release", kind: "connector", connector: { target: "npm:publish", dedupeKey: "rel-1" } },
  ],
  edges: [
    { from: "bump", to: "migrate", when: "bump.result", equals: "breaking" },
    { from: "bump", to: "release", default: true },
    { from: "migrate", to: "release" },
  ],
};

async function driveGuarded(outcome: "breaking" | "green"): Promise<{ state: string; migrateRan: boolean; releaseRan: boolean }> {
  const engine = await engineWithFrictionCapture();
  try {
    let migrateRan = false;
    let releaseRan = false;
    // The split agent publishes its scalar outcome; the exclusive gateway routes on it.
    await engine.registerWorker("senior:bump", async () => ({ result: outcome }));
    await engine.registerWorker("senior:migrate", async () => {
      migrateRan = true;
      return {};
    });
    await engine.registerWorker(DELIVERY_CONNECTOR_TASK_TYPE, async () => {
      releaseRan = true;
      return {};
    });

    const run = await runDeliveryGraph(engine, GUARDED_ADOPT, { repoless: true });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;

    let state = "?";
    for (let round = 0; round < MAX_ROUNDS; round++) {
      await engine.drain();
      const [pi] = await engine.searchProcessInstances({ processInstanceKeys: [key] });
      assert(pi, `no process instance snapshot for ${key}`);
      state = pi.state ?? "?";
      if (state === "COMPLETED" || state === "TERMINATED") break;
    }
    return { state, migrateRan, releaseRan };
  } finally {
    await engine.close();
  }
}

test("S7 deploy+route: the breaking guard branch runs `migrate` before re-converging on the exclusive merge to COMPLETED", async () => {
  const r = await driveGuarded("breaking");
  assertEquals(r.state, "COMPLETED", "the breaking branch must run to a COMPLETED instance");
  assert(r.migrateRan, "the breaking outcome must route through the guarded `migrate` node");
  assert(r.releaseRan, "both branches must re-converge on `release`");
});

test("S7 deploy+route: the green default branch SKIPS `migrate` and rides the else-flow straight to COMPLETED", async () => {
  const r = await driveGuarded("green");
  assertEquals(r.state, "COMPLETED", "the green branch must run to a COMPLETED instance");
  assert(!r.migrateRan, "the green outcome must NOT route through `migrate` — it rides the default flow");
  assert(r.releaseRan, "the green outcome still reaches `release` via the else-flow (proof the exclusive merge fires on one token)");
});

// ── #506: the REAL agentic-worker classifier-emit contract drives a guarded split ──────────────────
// The S7 stubs above (`() => ({ result: outcome })`) prove the ENGINE routes on a published fact, but a
// bare `{ result }` is NOT what a real `senior:*` fleet agent returns — it completes with the whole
// Output-contract envelope (`{ status, summary, pr, … }`) and never a bare fact. So the gap #506 closes
// is: (a) the node's declared `emits` must be threaded into the agent's `appendPrompt` so a real agent
// is TOLD to surface the fact, and (b) the fact rides that SAME envelope as an extra top-level field.
// This graph proves both against the real engine: the `adopt` node declares `emits: [result]` and is
// serviced by a worker that (1) ASSERTS the emit contract reached it via `appendPrompt` — proving the
// runner actually delivers the instruction, not a test stub — and (2) returns the full envelope with the
// fact folded in, exactly as a contract-following agent would. Both branches are driven end to end.
const GUARDED_ADOPT_REAL: DeliveryGraph = {
  name: "adopt runbook (real agent)",
  nodes: [
    {
      id: "adopt",
      kind: "agent",
      agent: { jobType: "senior:feature", prompt: "Adopt the published package into this consumer and open a PR." },
      emits: [{ name: "result", type: "string", description: "breaking | compatible" }],
    },
    { id: "migrate", kind: "agent", agent: { jobType: "senior:migrate" } },
    { id: "release", kind: "connector", connector: { target: "npm:publish", dedupeKey: "rel-real-1" } },
  ],
  edges: [
    { from: "adopt", to: "migrate", when: "adopt.result", equals: "breaking" },
    { from: "adopt", to: "release", default: true },
    { from: "migrate", to: "release" },
  ],
};

/** Drive `GUARDED_ADOPT_REAL` with a worker that behaves like a REAL contract-following `senior:feature`
 *  agent: it reads the emit contract the runner threaded into its `appendPrompt`, then completes with the
 *  full Output-contract envelope carrying the classifier fact as a top-level field. Returns whether the
 *  contract actually reached the agent, plus which branches ran. */
async function driveGuardedRealAgent(outcome: "breaking" | "compatible"): Promise<{
  state: string;
  contractDelivered: boolean;
  factSurfaced: boolean;
  migrateRan: boolean;
  releaseRan: boolean;
}> {
  const engine = await engineWithFrictionCapture();
  try {
    let contractDelivered = false;
    let factSurfaced = false;
    let migrateRan = false;
    let releaseRan = false;

    await engine.registerWorker("senior:feature", async (job) => {
      const appendPrompt = String((job.variables as Record<string, unknown> | undefined)?.appendPrompt ?? "");
      // (a) The classifier emit contract MUST have reached the agent via its steering channel — this is
      //     the #506 fix (a plain `senior:feature` seed would carry no such instruction).
      contractDelivered =
        appendPrompt.includes("Classifier emit contract") &&
        appendPrompt.includes("`result`") &&
        appendPrompt.includes("AGENT_RESULT_FILE");
      factSurfaced = appendPrompt.includes("`result`");
      // (b) A real agent completes with the WHOLE Output-contract envelope, folding the declared fact in
      //     as an extra top-level field — NOT a bare `{ result }` stub.
      return { status: "opened", summary: `adopt done (${outcome})`, pr: "owner/repo#900", result: outcome };
    });
    await engine.registerWorker("senior:migrate", async () => {
      migrateRan = true;
      return { status: "opened", summary: "migrated", pr: "owner/repo#901" };
    });
    await engine.registerWorker(DELIVERY_CONNECTOR_TASK_TYPE, async () => {
      releaseRan = true;
      return {};
    });

    const run = await runDeliveryGraph(engine, GUARDED_ADOPT_REAL, { repoless: true });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;

    let state = "?";
    for (let round = 0; round < MAX_ROUNDS; round++) {
      await engine.drain();
      const [pi] = await engine.searchProcessInstances({ processInstanceKeys: [key] });
      assert(pi, `no process instance snapshot for ${key}`);
      state = pi.state ?? "?";
      if (state === "COMPLETED" || state === "TERMINATED") break;
    }
    return { state, contractDelivered, factSurfaced, migrateRan, releaseRan };
  } finally {
    await engine.close();
  }
}

test("#506 deploy+route: a REAL contract-following agent's envelope carries the classifier fact and routes the BREAKING branch through `migrate`", async () => {
  const r = await driveGuardedRealAgent("breaking");
  assert(r.contractDelivered, "the emit contract must reach the agent via its threaded appendPrompt (the #506 fix)");
  assert(r.factSurfaced, "the declared fact must be named to the agent");
  assertEquals(r.state, "COMPLETED", "the breaking branch must run to a COMPLETED instance");
  assert(r.migrateRan, "the breaking outcome (returned inside the real Output-contract envelope) must route through `migrate`");
  assert(r.releaseRan, "both branches must re-converge on `release`");
});

test("#506 deploy+route: the SAME real agent returning `compatible` in its envelope rides the default flow, SKIPPING `migrate`", async () => {
  const r = await driveGuardedRealAgent("compatible");
  assert(r.contractDelivered, "the emit contract must reach the agent via its threaded appendPrompt (the #506 fix)");
  assertEquals(r.state, "COMPLETED", "the compatible branch must run to a COMPLETED instance");
  assert(!r.migrateRan, "the compatible outcome must NOT route through `migrate` — the envelope's `result` rides the default flow");
  assert(r.releaseRan, "the compatible outcome still reaches `release` via the else-flow");
});

test("S7 deploy+route: mutually-exclusive leaves join End on an exclusive merge — the untaken leaf never blocks completion", async () => {
  // Mode D: `adopt` routes a missing surface to an escalate (human) leaf, else to a `done` connector
  // leaf. On the default path the escalate leaf never fires; an exclusive End merge must still let the
  // instance COMPLETE (a parallel End join would wait forever on the untaken human leaf).
  const graph: DeliveryGraph = {
    name: "surface check",
    nodes: [
      { id: "adopt", kind: "agent", agent: { jobType: "senior:adopt" }, emits: [{ name: "surface", type: "string" }] },
      { id: "escalate", kind: "human", human: { prompt: "file the upstream issue" } },
      { id: "done", kind: "connector", connector: { target: "npm:install", dedupeKey: "done-1" } },
    ],
    edges: [
      { from: "adopt", to: "escalate", when: "adopt.surface", equals: "missing" },
      { from: "adopt", to: "done", default: true },
    ],
  };

  // Default path (surface present): the human leaf is skipped and the instance COMPLETES on its own.
  {
    const engine = await engineWithFrictionCapture();
    try {
      let doneRan = false;
      await engine.registerWorker("senior:adopt", async () => ({ surface: "present" }));
      await engine.registerWorker(DELIVERY_CONNECTOR_TASK_TYPE, async () => {
        doneRan = true;
        return {};
      });
      const run = await runDeliveryGraph(engine, graph, { escalationSlaTimeout: "PT1H", repoless: true });
      assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
      const key = run.handle.processInstanceKey;
      let state = "?";
      for (let round = 0; round < MAX_ROUNDS; round++) {
        await engine.drain();
        const [pi] = await engine.searchProcessInstances({ processInstanceKeys: [key] });
        state = pi?.state ?? "?";
        if (state === "COMPLETED" || state === "TERMINATED") break;
        const open = await openGraphTasks(engine, key);
        assertEquals(open.length, 0, "the default path must never surface the escalate human leaf");
      }
      assertEquals(state, "COMPLETED", "the default (present) path completes without the human leaf");
      assert(doneRan, "the default path routes to the `done` connector leaf");
    } finally {
      await engine.close();
    }
  }

  // Guarded path (surface missing): the human leaf parks; `done` never runs.
  {
    const engine = await engineWithFrictionCapture();
    try {
      let doneRan = false;
      await engine.registerWorker("senior:adopt", async () => ({ surface: "missing" }));
      await engine.registerWorker(DELIVERY_CONNECTOR_TASK_TYPE, async () => {
        doneRan = true;
        return {};
      });
      const run = await runDeliveryGraph(engine, graph, { escalationSlaTimeout: "PT1H", repoless: true });
      assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
      const key = run.handle.processInstanceKey;
      let parked = "";
      for (let round = 0; round < MAX_ROUNDS; round++) {
        await engine.drain();
        const open = await openGraphTasks(engine, key);
        if (open.length > 0) {
          parked = open[0].elementId ?? "";
          break;
        }
      }
      assert(
        parked.startsWith("delivery-human-task__") && !isDeliveryEscalationTwin(parked),
        `the missing outcome must park on the escalate human leaf, saw ${JSON.stringify(parked)}`,
      );
      assert(!doneRan, "the guarded (missing) path must NOT run the `done` leaf");
    } finally {
      await engine.close();
    }
  }
});

// ── #863 deploy+route: a single-BOOLEAN human emit publishes a REAL FEEL boolean (not null) ─────────
// The compiler tests above assert only the SHAPE of the `coerceFactValueFeel` output string; they do
// NOT evaluate it, so they stayed green against a coercion defeated by a FEEL operator-precedence bug —
// `selectExpr` returns a BARE `if … then … else null` and the coercion embedded it as `rawExpr != null`,
// where FEEL's GREEDY `else` arm swallowed the `!= null and matches(…)` guard, collapsing the whole
// condition to the operator's raw entry and publishing NULL (adversarial finding, round 15; empirically
// `humanEmitValue`/`<el>_approval` came back null for `{approval:"true"}`). This drives it END TO END on
// the real engine: a human node emitting a single `boolean` feeds a guarded split comparing the fact
// `= true`; completing the task with the truthy text must publish a real `true` so the TRUE branch runs
// (a null-publishing coercion would route the `default` branch instead). Covers the bespoke
// (fact-named-field) AND generic (`value`-captured) forms — both go through the same coercion.
async function driveBooleanHumanGuard(opts: { bespoke: boolean; entry: Record<string, string>; emitName?: string }): Promise<{
  state: string;
  yesRan: boolean;
  noRan: boolean;
  task: string;
}> {
  const engine = await engineWithFrictionCapture();
  try {
    let yesRan = false;
    let noRan = false;
    await engine.registerWorker("senior:yes", async () => {
      yesRan = true;
      return {};
    });
    await engine.registerWorker("senior:no", async () => {
      noRan = true;
      return {};
    });
    const emitName = opts.emitName ?? "approval";
    const graph: DeliveryGraph = {
      name: "boolean human guard",
      nodes: [
        {
          id: "gate",
          kind: "human",
          human: opts.bespoke ? { prompt: "approve?", formKey: "bespoke-approval" } : { prompt: "approve?" },
          emits: [{ name: emitName, type: "boolean" }],
        },
        { id: "yes", kind: "agent", agent: { jobType: "senior:yes" } },
        { id: "no", kind: "agent", agent: { jobType: "senior:no" } },
      ],
      edges: [
        { from: "gate", to: "yes", when: `gate.${emitName}`, equals: true },
        { from: "gate", to: "no", default: true },
      ],
    };
    // A long SLA so the human node's escalation boundary never fires during the drive.
    const run = await runDeliveryGraph(engine, graph, { escalationSlaTimeout: "PT1H", repoless: true });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;

    let state = "?";
    let task = "";
    for (let round = 0; round < MAX_ROUNDS; round++) {
      await engine.drain();
      const [pi] = await engine.searchProcessInstances({ processInstanceKeys: [key] });
      assert(pi, `no process instance snapshot for ${key}`);
      state = pi.state ?? "?";
      if (state === "COMPLETED" || state === "TERMINATED") break;
      const open = await openGraphTasks(engine, key);
      assert(open.length > 0, `instance is ${state} with no open user task — the guarded split never advanced`);
      for (const t of open) {
        task = t.elementId ?? "?";
        await engine.completeUserTask(t.userTaskKey, opts.entry);
      }
    }
    return { state, yesRan, noRan, task };
  } finally {
    await engine.close();
  }
}

test("#863 deploy+route: a BESPOKE single-boolean human form publishes a REAL `true` (not null) so the `= true` guard routes the TRUE branch", async () => {
  // The bespoke form captures under the FACT's own name (`approval`), so the operator's entry arrives as
  // `{approval:"true"}`; the coercion must publish the boolean `true`, not null.
  const r = await driveBooleanHumanGuard({ bespoke: true, entry: { approval: "true" } });
  assert(r.task.startsWith("delivery-human-task__") && !isDeliveryEscalationTwin(r.task), `expected the human task, saw ${r.task}`);
  assertEquals(r.state, "COMPLETED", "the graph must run to a COMPLETED instance");
  assert(r.yesRan, "a truthy bespoke boolean entry must publish a real `true` so the `= true` guard routes the TRUE branch (a null-publishing coercion would take the default)");
  assert(!r.noRan, "the default branch must NOT run when the boolean coerces to true");
});

test("#863 deploy+route: a GENERIC single-boolean human form ALSO publishes a real `true` (class sweep — same coercion, `value`-captured)", async () => {
  // The generic form captures under the canonical `value` control, so the operator's entry arrives as
  // `{value:"true"}`; the SAME coercion path must still publish a real `true`.
  const r = await driveBooleanHumanGuard({ bespoke: false, entry: { value: "true" } });
  assertEquals(r.state, "COMPLETED", "the graph must run to a COMPLETED instance");
  assert(r.yesRan, "a truthy generic boolean entry must publish a real `true` so the `= true` guard routes the TRUE branch");
  assert(!r.noRan, "the default branch must NOT run when the boolean coerces to true");
});

// ── #863 deploy+route: a single-NUMBER human emit coerces END TO END without incidenting on a blank ──
// The compiler tests assert only the SHAPE of `coerceFactValueFeel`'s number arm
// (`number(trim(string(value)))`); they never EVALUATE it, so they stayed green against a FEEL hazard.
// Round 23 aligned the number bind with the gate's `trim(string(...))` normalization. But `trim` is NOT
// null-safe, and `operand != null` does NOT prove the operand is STRINGABLE: when the emit's name collides
// with a FEEL BUILTIN (`count`, `sum`, `min`, …), a BLANK human form leaves that variable unset, so the
// `if (is defined(count) and count != null) then count else …` selection operand resolves to the builtin
// FUNCTION (`is defined(count)` is true for the builtin, and the function ≠ null). `trim(string(<function>))`
// then THROWS (`trim: expected a string, got null`), raising an io-mapping INCIDENT that parks the instance
// ACTIVE instead of publishing null and completing (adversarial finding, round 23; the pre-regression
// `number(rawExpr)` folded the same builtin operand to null cleanly). The fix NULL-SAFES the bind with a
// `string(rawExpr) != null` guard that short-circuits the trim for any non-stringable operand. This drives
// the number coercion END TO END on the real engine for a reserved-name (`count`) blank entry (must publish
// null → the `= 42` guard takes the default) and a padded `" 42 "` entry (must coerce the trimmed text to
// the real number → the TRUE branch). Covers the bespoke (fact-named-field) AND generic (`value`-captured)
// forms — both go through the same coercion.
async function driveNumberHumanGuard(opts: { bespoke: boolean; entry: Record<string, string> }): Promise<{
  state: string;
  yesRan: boolean;
  noRan: boolean;
  task: string;
}> {
  const engine = await engineWithFrictionCapture();
  try {
    let yesRan = false;
    let noRan = false;
    await engine.registerWorker("senior:yes", async () => {
      yesRan = true;
      return {};
    });
    await engine.registerWorker("senior:no", async () => {
      noRan = true;
      return {};
    });
    const graph: DeliveryGraph = {
      name: "number human guard",
      nodes: [
        {
          id: "gate",
          kind: "human",
          human: opts.bespoke ? { prompt: "how many?", formKey: "bespoke-count" } : { prompt: "how many?" },
          emits: [{ name: "count", type: "number" }],
        },
        { id: "yes", kind: "agent", agent: { jobType: "senior:yes" } },
        { id: "no", kind: "agent", agent: { jobType: "senior:no" } },
      ],
      edges: [
        { from: "gate", to: "yes", when: "gate.count", equals: 42 },
        { from: "gate", to: "no", default: true },
      ],
    };
    const run = await runDeliveryGraph(engine, graph, { escalationSlaTimeout: "PT1H", repoless: true });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;

    let state = "?";
    let task = "";
    for (let round = 0; round < MAX_ROUNDS; round++) {
      await engine.drain();
      const [pi] = await engine.searchProcessInstances({ processInstanceKeys: [key] });
      assert(pi, `no process instance snapshot for ${key}`);
      state = pi.state ?? "?";
      if (state === "COMPLETED" || state === "TERMINATED") break;
      const open = await openGraphTasks(engine, key);
      // A blank-number io-mapping INCIDENT parks the instance ACTIVE with NO open user task — this is the
      // exact failure the null-unsafe `number(trim(string(null)))` produced, and this assert catches it.
      assert(open.length > 0, `instance is ${state} with no open user task — the number coercion incidented instead of publishing a value`);
      for (const t of open) {
        task = t.elementId ?? "?";
        await engine.completeUserTask(t.userTaskKey, opts.entry);
      }
    }
    return { state, yesRan, noRan, task };
  } finally {
    await engine.close();
  }
}

test("#863 deploy+route: a BESPOKE single-number human form with a FEEL-builtin name (`count`) completed BLANK publishes null and COMPLETES (no io-mapping incident)", async () => {
  // Value absent + a builtin name → the selection operand resolves to the `count` builtin FUNCTION, so the
  // coercion's then-arm must NOT evaluate `trim(string(<function>))` (which throws); the `string(rawExpr)
  // != null` guard short-circuits it, the instance publishes null and routes the default.
  const r = await driveNumberHumanGuard({ bespoke: true, entry: {} });
  assert(r.task.startsWith("delivery-human-task__") && !isDeliveryEscalationTwin(r.task), `expected the human task, saw ${r.task}`);
  assertEquals(r.state, "COMPLETED", "a blank bespoke number entry must publish null and run to a COMPLETED instance (not park on an io-mapping incident)");
  assert(!r.yesRan, "a blank number entry publishes null, so the `= 42` guard must NOT run the TRUE branch");
  assert(r.noRan, "a blank number entry publishes null, so the default branch runs");
});

test("#863 deploy+route: a GENERIC single-number human form completed BLANK ALSO publishes null and COMPLETES (class sweep)", async () => {
  const r = await driveNumberHumanGuard({ bespoke: false, entry: {} });
  assertEquals(r.state, "COMPLETED", "a blank generic number entry must publish null and run to a COMPLETED instance");
  assert(!r.yesRan, "a blank number entry publishes null, so the `= 42` guard must NOT run the TRUE branch");
  assert(r.noRan, "a blank number entry publishes null, so the default branch runs");
});

test("#863 deploy+route: a BESPOKE single-number human form coerces a PADDED `\" 42 \"` to the real number so the `= 42` guard routes TRUE", async () => {
  // The gate accepts `" 42 "` (it trims), so the coercion must parse the SAME trimmed text to 42 — a
  // bare `number(" 42 ")` would yield null and wrongly take the default, breaking "gate accepts ⇒ bind".
  const r = await driveNumberHumanGuard({ bespoke: true, entry: { count: " 42 " } });
  assertEquals(r.state, "COMPLETED", "the graph must run to a COMPLETED instance");
  assert(r.yesRan, "a padded `\" 42 \"` entry must coerce to the real number 42 so the `= 42` guard routes the TRUE branch");
  assert(!r.noRan, "the default branch must NOT run when the number coerces to 42");
});

test("#863 deploy+route: a BESPOKE single-boolean human form with a FEEL-builtin name (`count`) completed BLANK publishes null and COMPLETES (class sweep — same null-unsafe-normalization hazard as the number arm)", async () => {
  // The boolean arm shares the hazard: `lower case(trim(string(<count builtin>)))` throws on a blank
  // builtin-named emit. The `string(rawExpr) != null` guard short-circuits it, so the instance publishes
  // null (a blank is not `true`) and routes the default rather than parking on an io-mapping incident.
  const r = await driveBooleanHumanGuard({ bespoke: true, entry: {}, emitName: "count" });
  assert(r.task.startsWith("delivery-human-task__") && !isDeliveryEscalationTwin(r.task), `expected the human task, saw ${r.task}`);
  assertEquals(r.state, "COMPLETED", "a blank builtin-named boolean entry must publish null and run to a COMPLETED instance (not park on an io-mapping incident)");
  assert(!r.yesRan, "a blank boolean entry publishes null, so the `= true` guard must NOT run the TRUE branch");
  assert(r.noRan, "a blank boolean entry publishes null, so the default branch runs");
});

// ── #863 deploy+route: a TEXT (`string`) / `artifact` single emit named after a FEEL builtin ─────────
// The number/boolean coercers reject a non-stringable selection operand, but the TEXT types
// (`string`/`version`/`url`/`pr`) pass `selectExpr`'s result through verbatim and the artifact source is
// NEVER coerced. The builtin-shadow hazard is a blank explicit form whose fact name collides with a FEEL
// builtin: `is defined(count) and count != null` is TRUE for the `count` builtin FUNCTION, so the
// fact-named candidate `then count` selects a FUNCTION for those fact types. The fix guards that candidate
// in `selectExpr` with `string(<factName>) != null`, which folds a builtin to null at the selection step
// for EVERY fact type (Copilot review #863, "Guard fact names that shadow FEEL builtins").
//
// IMPORTANT — what gates a GUARD REGRESSION vs what these engine tests prove. On the pinned WASM engine a
// function-valued selection ALREADY folds to null before it is published (a FEEL variable binding cannot
// hold a function), so the engine-observable outcome — COMPLETED, default routing, AND the published
// `humanEmitValue`/`humanEmitArtifact` (null for a blank form) — is IDENTICAL with or without the guard.
// The red-before/green-after gate against removing the guard is therefore the COMPILER-level assertion in
// `deliveryGraphCompiler.test.ts` (it regex-matches `… and string(<fact>) != null …` in the generated
// FEEL and goes red the moment the guard is dropped). These end-to-end engine tests instead pin the
// observable PUBLISHED-value contract — a blank builtin-named emit publishes null (not a function, which
// would incident or corrupt the fact on an engine that did NOT fold), and the guard does NOT drop a real
// captured text value (`approved` still selects and routes TRUE). Both layers are needed: the compiler
// test locks the guard in, the engine test proves the guarded expression yields the intended value.
async function driveStringHumanGuard(opts: { entry: Record<string, string>; emitName: string }): Promise<{
  state: string;
  yesRan: boolean;
  noRan: boolean;
  task: string;
  published: unknown;
}> {
  const engine = await engineWithFrictionCapture();
  try {
    let yesRan = false;
    let noRan = false;
    // The selected value is published as the node's flat `<el>_<fact>` emit (`n0_<emitName>` — `gate`
    // sorts first, so its element is `n0`) into PROCESS scope, which is what a downstream worker (and the
    // guarded split's `n0_<fact> = …` condition) actually observes. Capture THAT, not the node-local
    // `humanEmitValue` scratch — since #863 (thread r4199949849) the scratch is localised to the human
    // subProcess to stop cross-node leakage, so it never reaches a downstream worker. Asserting the
    // published emit is the real PUBLISHED-value contract, not merely completion.
    const emitVar = `n0_${opts.emitName}`;
    let published: unknown = "<<never published>>";
    const capture = (job: { variables?: Record<string, unknown> }): void => {
      const v = (job.variables as Record<string, unknown> | undefined) ?? {};
      published = v[emitVar] ?? null;
    };
    await engine.registerWorker("senior:yes", async (job) => {
      yesRan = true;
      capture(job);
      return {};
    });
    await engine.registerWorker("senior:no", async (job) => {
      noRan = true;
      capture(job);
      return {};
    });
    const graph: DeliveryGraph = {
      name: "string human guard",
      nodes: [
        {
          id: "gate",
          kind: "human",
          human: { prompt: "which label?", formKey: "bespoke-label" },
          emits: [{ name: opts.emitName, type: "string" }],
        },
        { id: "yes", kind: "agent", agent: { jobType: "senior:yes" } },
        { id: "no", kind: "agent", agent: { jobType: "senior:no" } },
      ],
      edges: [
        { from: "gate", to: "yes", when: `gate.${opts.emitName}`, equals: "approved" },
        { from: "gate", to: "no", default: true },
      ],
    };
    const run = await runDeliveryGraph(engine, graph, { escalationSlaTimeout: "PT1H", repoless: true });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;

    let state = "?";
    let task = "";
    for (let round = 0; round < MAX_ROUNDS; round++) {
      await engine.drain();
      const [pi] = await engine.searchProcessInstances({ processInstanceKeys: [key] });
      assert(pi, `no process instance snapshot for ${key}`);
      state = pi.state ?? "?";
      if (state === "COMPLETED" || state === "TERMINATED") break;
      const open = await openGraphTasks(engine, key);
      // A builtin-shadow selection that publishes/incidents on the FUNCTION parks the instance ACTIVE with
      // no open user task — this assert catches that regression.
      assert(open.length > 0, `instance is ${state} with no open user task — the string selection incidented on a builtin-shadow operand`);
      for (const t of open) {
        task = t.elementId ?? "?";
        await engine.completeUserTask(t.userTaskKey, opts.entry);
      }
    }
    return { state, yesRan, noRan, task, published };
  } finally {
    await engine.close();
  }
}

test("#863 deploy+route: a BESPOKE single-STRING human form with a FEEL-builtin name (`count`) completed BLANK publishes null and COMPLETES (text types pass selection through — builtin-shadow class sweep)", async () => {
  // `string` is a pass-through type: `coerceFactValueFeel` does NOT re-guard it, so the only defence is
  // `selectExpr`'s `string(<factName>) != null` guard. A blank builtin-named explicit form must fold to
  // null (not select the `count` builtin FUNCTION) and route the default rather than incident.
  const r = await driveStringHumanGuard({ entry: {}, emitName: "count" });
  assert(r.task.startsWith("delivery-human-task__") && !isDeliveryEscalationTwin(r.task), `expected the human task, saw ${r.task}`);
  assertEquals(r.state, "COMPLETED", "a blank builtin-named string entry must publish null and run to a COMPLETED instance (not incident on the selected builtin function)");
  assertEquals(r.published, null, "a blank builtin-named string emit must PUBLISH null — never the selected `count` builtin function");
  assert(typeof r.published !== "function", "the published emit must never be a FEEL builtin function value");
  assert(!r.yesRan, "a blank string entry publishes null, so the `= \"approved\"` guard must NOT run the TRUE branch");
  assert(r.noRan, "a blank string entry publishes null, so the default branch runs");
});

test("#863 deploy+route: a BESPOKE single-STRING human form still selects a real captured value (`approved`) so the guard routes TRUE (the stringability guard does not drop legit text)", async () => {
  // The `string(<factName>) != null` guard must NOT reject a genuinely captured TEXT value — a real
  // `approved` entry stringifies to itself, so the fact-named candidate is still selected and the `=
  // "approved"` guard routes the TRUE branch.
  const r = await driveStringHumanGuard({ entry: { count: "approved" }, emitName: "count" });
  assertEquals(r.state, "COMPLETED", "the graph must run to a COMPLETED instance");
  assertEquals(r.published, "approved", "the guard must still PUBLISH the real captured `approved` text — `string(approved) != null` holds, so it is not dropped");
  assert(r.yesRan, "a real captured `approved` entry must still be selected so the `= \"approved\"` guard routes the TRUE branch");
  assert(!r.noRan, "the default branch must NOT run when the string selects `approved`");
});

test("#863 deploy+route: a BESPOKE single-ARTIFACT human form with a FEEL-builtin name (`count`) completed BLANK publishes null and COMPLETES (artifact source is never coerced — builtin-shadow class sweep)", async () => {
  // The artifact source (`selectExpr(\"resolvedArtifact\")`) is passed through with NO coercion, so a blank
  // builtin-named explicit form would publish the `count` builtin FUNCTION as `humanEmitArtifact` absent
  // the `string(<factName>) != null` guard. With the guard the fact-named candidate folds to null and the
  // instance completes instead of parking on an io-mapping incident.
  const engine = await engineWithFrictionCapture();
  try {
    let publishedArtifact: unknown = "<<never published>>";
    await engine.registerWorker("senior:sink", async (job) => {
      const v = (job.variables as Record<string, unknown> | undefined) ?? {};
      // Read the published `<el>_<fact>` artifact emit (`n0_count`), not the node-local `humanEmitArtifact`
      // scratch — the scratch is localised to the human subProcess (#863, thread r4199949849) and never
      // reaches a downstream worker; the flat emit is the observable published-value contract.
      publishedArtifact = v.n0_count ?? null;
      return {};
    });
    const graph: DeliveryGraph = {
      name: "artifact human guard",
      nodes: [
        {
          id: "gate",
          kind: "human",
          human: { prompt: "attach the artifact", formKey: "bespoke-artifact" },
          emits: [{ name: "count", type: "artifact" }],
        },
        { id: "sink", kind: "agent", agent: { jobType: "senior:sink" } },
      ],
      edges: [{ from: "gate", to: "sink" }],
    };
    const run = await runDeliveryGraph(engine, graph, { escalationSlaTimeout: "PT1H", repoless: true });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;
    let state = "?";
    let task = "";
    for (let round = 0; round < MAX_ROUNDS; round++) {
      await engine.drain();
      const [pi] = await engine.searchProcessInstances({ processInstanceKeys: [key] });
      assert(pi, `no process instance snapshot for ${key}`);
      state = pi.state ?? "?";
      if (state === "COMPLETED" || state === "TERMINATED") break;
      const open = await openGraphTasks(engine, key);
      assert(open.length > 0, `instance is ${state} with no open user task — the artifact selection incidented on a builtin-shadow operand`);
      for (const t of open) {
        task = t.elementId ?? "?";
        await engine.completeUserTask(t.userTaskKey, {});
      }
    }
    assert(task.startsWith("delivery-human-task__") && !isDeliveryEscalationTwin(task), `expected the human task, saw ${task}`);
    assertEquals(state, "COMPLETED", "a blank builtin-named artifact entry must publish null and run to a COMPLETED instance (not incident on the selected builtin function)");
    assertEquals(publishedArtifact, null, "a blank builtin-named artifact emit must PUBLISH null — never the selected `count` builtin function");
    assert(typeof publishedArtifact !== "function", "the published artifact must never be a FEEL builtin function value");
  } finally {
    await engine.close();
  }
});

// ── #863 review 5430718031 deploy+route: human single-emit VALIDATION (fail closed) end to end ────────
// The compiler tests above assert only the SHAPE of the validity gate (`matches(…)` in the generated
// FEEL); they never EVALUATE it. These drive the typed validation END TO END on the real engine: an
// INVALID entry (a malformed version, a non-`pkg@version` artifact) must publish null and route the
// DEFAULT branch (fail closed — the guarded split's `equals` never matches null), while a VALID entry
// publishes through and routes the guarded branch. This is the observable contract the "Previously
// missed" findings asked for: human-task fact/artifact values are validated before downstream
// publication, exactly like the escalation resume path.
async function driveTypedHumanGuard(opts: { emitName: string; emitType: "version" | "artifact"; entry: Record<string, string> }): Promise<{
  state: string;
  published: unknown;
}> {
  const engine = await engineWithFrictionCapture();
  try {
    let published: unknown = "<<never published>>";
    await engine.registerWorker("senior:sink", async (job) => {
      const v = (job.variables as Record<string, unknown> | undefined) ?? {};
      // Read the published `<el>_<fact>` emit (`n0_<emitName>`), not the node-local
      // `humanEmitValue`/`humanEmitArtifact` scratch — the scratch is localised to the human subProcess
      // (#863, thread r4199949849) and never reaches a downstream worker; the flat emit is the observable
      // published-value contract this validation gate protects.
      published = v[`n0_${opts.emitName}`] ?? null;
      return {};
    });
    const graph: DeliveryGraph = {
      name: "typed human guard",
      nodes: [
        {
          id: "gate",
          kind: "human",
          human: { prompt: "enter", formKey: "bespoke-typed" },
          emits: [{ name: opts.emitName, type: opts.emitType }],
        },
        { id: "sink", kind: "agent", agent: { jobType: "senior:sink" } },
      ],
      edges: [{ from: "gate", to: "sink" }],
    };
    const run = await runDeliveryGraph(engine, graph, { escalationSlaTimeout: "PT1H", repoless: true });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;
    let state = "?";
    for (let round = 0; round < MAX_ROUNDS; round++) {
      await engine.drain();
      const [pi] = await engine.searchProcessInstances({ processInstanceKeys: [key] });
      assert(pi, `no process instance snapshot for ${key}`);
      state = pi.state ?? "?";
      if (state === "COMPLETED" || state === "TERMINATED") break;
      const open = await openGraphTasks(engine, key);
      assert(open.length > 0, `instance is ${state} with no open user task — the typed-validation guard incidented`);
      for (const t of open) {
        await engine.completeUserTask(t.userTaskKey, opts.entry);
      }
    }
    return { state, published };
  } finally {
    await engine.close();
  }
}

test("#863 review 5430718031 deploy+route: a single-VERSION human emit rejects a malformed version (publishes null) and accepts a valid one", async () => {
  // Invalid: `not-a-version` fails the `^v?\d[\w.+-]*$` grammar → publishes null (fail closed), COMPLETES.
  const bad = await driveTypedHumanGuard({ emitName: "ver", emitType: "version", entry: { ver: "not-a-version" } });
  assertEquals(bad.state, "COMPLETED", "an invalid version entry must still COMPLETE (fail closed to null, not incident)");
  assertEquals(bad.published, null, "an invalid version must publish null (validated fail-closed), not the malformed text");

  // Valid: `1.2.3` passes the grammar → publishes through verbatim.
  const good = await driveTypedHumanGuard({ emitName: "ver", emitType: "version", entry: { ver: "1.2.3" } });
  assertEquals(good.state, "COMPLETED", "a valid version entry must COMPLETE");
  assertEquals(good.published, "1.2.3", "a valid version must publish through verbatim");
});

test("#863 review 5430718031 deploy+route: a single-ARTIFACT human emit rejects a non-pkg@version handle (publishes null) and accepts a valid one", async () => {
  // Invalid: `not-an-artifact` fails the `^@?[^@\s]+@v?\d[\w.+-]*$` grammar → publishes null (fail closed).
  const bad = await driveTypedHumanGuard({ emitName: "release", emitType: "artifact", entry: { release: "not-an-artifact" } });
  assertEquals(bad.state, "COMPLETED", "an invalid artifact entry must still COMPLETE (fail closed to null, not incident)");
  assertEquals(bad.published, null, "an invalid artifact handle must publish null (validated fail-closed), not the malformed text");

  // Valid (scoped pkg@version): `@nanobpm/demo@1.0.0` passes the grammar → publishes through verbatim.
  const good = await driveTypedHumanGuard({ emitName: "release", emitType: "artifact", entry: { release: "@nanobpm/demo@1.0.0" } });
  assertEquals(good.state, "COMPLETED", "a valid artifact entry must COMPLETE");
  assertEquals(good.published, "@nanobpm/demo@1.0.0", "a valid (scoped) artifact handle must publish through verbatim");
});

// ── #1083: conditional sub-flows with their own structure DEPLOY and RUN without deadlock/double-fire ──
// Repro 1: a parallel fork + AND-join INSIDE one exclusive arm; repro 2: a NESTED exclusive split whose
// inner merge stays under the outer arm. Every node is a distinct agent job type so the run counts prove
// exactly-once execution on the taken arm and zero on the untaken one.
const agentNode = (id: string, emits?: { name: string; type: "boolean" | "string" }[]): DeliveryGraph["nodes"][number] =>
  emits === undefined
    ? { id, kind: "agent", agent: { jobType: `senior:t1083-${id}` } }
    : { id, kind: "agent", agent: { jobType: `senior:t1083-${id}` }, emits };

const FORK_IN_ARM: DeliveryGraph = {
  name: "fork-join inside an arm",
  nodes: [agentNode("decide", [{ name: "go", type: "boolean" }]), ...["fork", "a", "b", "join", "skip", "done"].map((id) => agentNode(id))],
  edges: [
    { from: "decide", to: "fork", when: "decide.go", equals: true },
    { from: "decide", to: "skip", default: true },
    { from: "fork", to: "a" },
    { from: "fork", to: "b" },
    { from: "a", to: "join" },
    { from: "b", to: "join" },
    { from: "join", to: "done" },
    { from: "skip", to: "done" },
  ],
};

const NESTED_SPLIT: DeliveryGraph = {
  name: "nested split",
  nodes: [
    agentNode("decide", [{ name: "go", type: "boolean" }]),
    agentNode("inner", [{ name: "mode", type: "string" }]),
    ...["x", "y", "merge", "skip", "done"].map((id) => agentNode(id)),
  ],
  edges: [
    { from: "decide", to: "inner", when: "decide.go", equals: true },
    { from: "decide", to: "skip", default: true },
    { from: "inner", to: "x", when: "inner.mode", equals: "x" },
    { from: "inner", to: "y", default: true },
    { from: "x", to: "merge" },
    { from: "y", to: "merge" },
    { from: "merge", to: "done" },
    { from: "skip", to: "done" },
  ],
};

async function driveCounted(
  graph: DeliveryGraph,
  facts: Record<string, Record<string, unknown>>,
): Promise<{ state: string; runs: Record<string, number> }> {
  const engine = await engineWithFrictionCapture();
  try {
    const runs: Record<string, number> = {};
    for (const node of graph.nodes) {
      const id = node.id;
      runs[id] = 0;
      await engine.registerWorker(`senior:t1083-${id}`, async () => {
        runs[id] += 1;
        return { status: "opened", summary: id, ...(facts[id] ?? {}) };
      });
    }
    const run = await runDeliveryGraph(engine, graph, { repoless: true });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;
    let state = "?";
    for (let round = 0; round < MAX_ROUNDS; round++) {
      await engine.drain();
      const [pi] = await engine.searchProcessInstances({ processInstanceKeys: [key] });
      assert(pi, `no process instance snapshot for ${key}`);
      state = pi.state ?? "?";
      if (state === "COMPLETED" || state === "TERMINATED") break;
    }
    return { state, runs };
  } finally {
    await engine.close();
  }
}

test("#1083 deploy+route: a fork/AND-join inside the taken arm runs both parallel branches once and completes", async () => {
  const r = await driveCounted(FORK_IN_ARM, { decide: { go: true } });
  assertEquals(r.state, "COMPLETED");
  assertEquals(r.runs, { decide: 1, fork: 1, a: 1, b: 1, join: 1, skip: 0, done: 1 });
});

test("#1083 deploy+route: the default arm skips the in-arm fork/join and completes", async () => {
  const r = await driveCounted(FORK_IN_ARM, { decide: { go: false } });
  assertEquals(r.state, "COMPLETED");
  assertEquals(r.runs, { decide: 1, fork: 0, a: 0, b: 0, join: 0, skip: 1, done: 1 });
});

test("#1083 deploy+route: a nested split runs each inner arm once, merges, and completes the outer merge", async () => {
  for (const [mode, x, y] of [
    ["x", 1, 0],
    ["other", 0, 1],
  ] as const) {
    const r = await driveCounted(NESTED_SPLIT, { decide: { go: true }, inner: { mode } });
    assertEquals(r.state, "COMPLETED", `inner mode ${mode}`);
    assertEquals(r.runs, { decide: 1, inner: 1, x, y, merge: 1, skip: 0, done: 1 }, `inner mode ${mode}`);
  }
  const r = await driveCounted(NESTED_SPLIT, { decide: { go: false } });
  assertEquals(r.state, "COMPLETED");
  assertEquals(r.runs, { decide: 1, inner: 0, x: 0, y: 0, merge: 0, skip: 1, done: 1 });
});

test("#878 deploy+route: a multi-emit wait escalation Continue re-arms (fresh bound, re-escalates) and the consumer only runs once a ready probe binds EVERY fact", async () => {
  const engine = await engineWithFrictionCapture();
  try {
    // Probe phases: 0 = not ready; 1 = ready but mergedSha unbound (must NOT release); 2 = fully bound.
    let phase = 0;
    let consumerInput: Record<string, unknown> | null = null;
    await engine.registerWorker("pr.readiness-probe", async () =>
      phase === 0 ? { ready: false, detail: "not yet" } : phase === 1 ? { ready: true, detail: "ready-no-sha" } : { ready: true, mergedSha: "deadbeefcafe", detail: "merged" },
    );
    await engine.registerWorker(DELIVERY_CONNECTOR_TASK_TYPE, async (job: { variables?: Record<string, unknown> }) => {
      consumerInput = job.variables ?? {};
      return {};
    });
    const graph: DeliveryGraph = {
      name: "multi-emit re-arm",
      nodes: [
        { id: "watch", kind: "wait", wait: { kind: "pr", target: "owner/repo#42", match: { prState: "merged" }, onTimeout: "escalate" }, emits: [{ name: "mergedSha", type: "string" }, { name: "note", type: "string" }] },
        { id: "consume", kind: "connector", connector: { target: "npm:install", dedupeKey: "consume-878" } },
      ],
      edges: [{ from: "watch.mergedSha", to: "consume" }, { from: "watch.note", to: "consume" }],
    };
    const run = await runDeliveryGraph(engine, graph, { probeTimeout: "PT10M", probePollEvery: "PT1M", escalationSlaTimeout: "PT24H", repoless: true });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;
    const escTasks = async () => (await openGraphTasks(engine, key)).filter((t) => isDeliveryEscalationTwin(t.elementId ?? ""));
    const tick = async (ms: number) => {
      for (let i = 0; i < ms / 60_000; i++) {
        await engine.advanceTime(60_000);
        await engine.drain();
      }
    };

    await engine.drain();
    await tick(11 * 60_000);
    let esc = await escTasks();
    assertEquals(esc.length, 1, "the not-ready wait escalates at its probeTimeout bound");
    await engine.completeUserTask(esc[0].userTaskKey, { note: "continue" });
    await engine.drain();
    assertEquals(consumerInput, null, "Continue while not ready must NOT release the consumer");
    assertEquals((await escTasks()).length, 0, "Continue re-arms: no escalation until the fresh bound elapses");
    // Ready but a fact unbound: still must not release; the fresh bound re-escalates.
    phase = 1;
    await tick(11 * 60_000);
    assertEquals(consumerInput, null, "a ready probe that binds no mergedSha must NOT release the consumer");
    esc = await escTasks();
    assertEquals(esc.length, 1, "the fresh bound re-escalates");
    await engine.completeUserTask(esc[0].userTaskKey, { note: "continue" });
    phase = 2;
    await engine.drain();
    await tick(2 * 60_000);
    const [pi] = await engine.searchProcessInstances({ processInstanceKeys: [key] });
    assertEquals(pi?.state, "COMPLETED", "a fully bound ready probe completes the run");
    assert(consumerInput !== null, "the consumer ran");
    assertEquals(JSON.stringify(consumerInput).includes("deadbeefcafe"), true, `the consumer sees the bound mergedSha, saw ${JSON.stringify(consumerInput)}`);
  } finally {
    await engine.close();
  }
});

// Issue #1201: a compiled agent cell that hands its `pr` onward reconciles the PR from the
// supervisor-pushed branch BEFORE the producer gate. The sandboxed agent cannot push, so it reports
// `opened` with `pr: null`; the `pr.reconcile-delivery-pr` step adopts/opens the PR and the gate
// re-evaluates over the reconciled result — the cell proceeds instead of escalating.
const PR_HANDOFF_GRAPH: DeliveryGraph = {
  name: "pr handoff",
  nodes: [
    { id: "open", kind: "agent", agent: { jobType: "senior:feature" }, emits: [{ name: "pr", type: "pr" }] },
    { id: "land", kind: "connector", connector: { target: "converge-merge", payload: { pr: "open.pr" }, dedupeKey: "land-1" } },
  ],
  edges: [{ from: "open.pr", to: "land" }],
};

async function runPrHandoff(reconciledPr: string | null): Promise<{ state: string; openTasks: number; reconcileVars: Record<string, unknown>[]; connectorVars: Record<string, unknown>[] }> {
  const engine = await engineWithFrictionCapture();
  try {
    const reconcileVars: Record<string, unknown>[] = [];
    const connectorVars: Record<string, unknown>[] = [];
    await engine.registerWorker("senior:feature", async () => ({ status: "opened", pr: null, summary: "built it; could not push" }));
    await engine.registerWorker("pr.reconcile-delivery-pr", async (job) => {
      reconcileVars.push({ ...job.variables });
      // The real worker returns only CHANGED fields (changedReconcileFields): nothing when unreconciled.
      return reconciledPr === null ? {} : { pr: reconciledPr };
    });
    await engine.registerWorker(DELIVERY_CONNECTOR_TASK_TYPE, async (job) => {
      connectorVars.push({ ...job.variables });
      return {};
    });
    const run = await runDeliveryGraph(engine, PR_HANDOFF_GRAPH, { repository: "owner/repo", baseBranch: "main" });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;
    let state = "?";
    let openTasks = 0;
    for (let round = 0; round < MAX_ROUNDS; round++) {
      await engine.drain();
      const [pi] = await engine.searchProcessInstances({ processInstanceKeys: [key] });
      state = pi?.state ?? "?";
      if (state === "COMPLETED" || state === "TERMINATED") break;
      openTasks = (await openGraphTasks(engine, key)).length;
      if (openTasks > 0) break;
    }
    return { state, openTasks, reconcileVars, connectorVars };
  } finally {
    await engine.close();
  }
}

test("issue #1201: a pr-less agent completion reconciles its PR after the supervisor push and proceeds — no producer-contract escalation", async () => {
  const r = await runPrHandoff("owner/repo#7");
  assertEquals(r.openTasks, 0, "the cell must not escalate once the PR is reconciled");
  assertEquals(r.state, "COMPLETED", "the run completes through the reconciled PR");
  assertEquals(r.reconcileVars.length, 1, "the reconcile step runs exactly once");
  const v = r.reconcileVars[0];
  assertEquals(v.prReconcileRepo, "owner/repo", "the runner resolves the cell's effective repo");
  assertEquals(v.prReconcileBase, "main", "the runner resolves the cell's effective base");
  assert(typeof v.prReconcileBranch === "string" && v.prReconcileBranch.startsWith("feat/open-"), `the runner resolves the run-scoped feat/<node.id> branch, got ${String(v.prReconcileBranch)}`);
  assertEquals(v.prReconcileNode, "open");
  assert(r.connectorVars.length === 1, "the downstream consumer runs");
  assert(JSON.stringify(r.connectorVars[0]).includes("owner/repo#7"), `the consumer binds the reconciled PR, got ${JSON.stringify(r.connectorVars[0])}`);
});

test("issue #1201: when nothing is reconcilable the producer gate still escalates the pr-less cell", async () => {
  const r = await runPrHandoff(null);
  assert(r.openTasks > 0, "an unreconciled pr-less completion parks on its producer-contract escalation");
  assertEquals(r.connectorVars.length, 0, "the consumer never runs with a null PR");
});

// Issue #1323: the compiled agent task maps its outputs explicitly, so the supervisor's dotted
// `io.nanobpm.agentResult` envelope stays task-local. The reconcile worker bridges it from the engine's
// read model: an auth-only escalation after a successful supervisor push reconciles the PR and proceeds.
async function runAuthEscalationHandoff(remoteHead: string): Promise<{ inScope: boolean[]; bridged: boolean[]; connectorVars: Record<string, unknown>[]; openTasks: number }> {
  const engine = await engineWithFrictionCapture();
  try {
    const inScope: boolean[] = [];
    const bridged: boolean[] = [];
    const connectorVars: Record<string, unknown>[] = [];
    await engine.registerWorker("senior:feature", async () => ({
      status: "escalated",
      pr: null,
      question: "git push failed: could not read Username for 'https://github.com'. Please restore GitHub auth.",
      "io.nanobpm.agentResult": { pushed: true, headSha: "c0ffee", commits: ["c0ffee"] },
    }));
    await engine.registerWorker("pr.reconcile-delivery-pr", async (job) => {
      const v = job.variables;
      inScope.push(supervisorPush(v).pushed);
      const pushed = await bridgedSupervisorPushed({ engine, processInstanceKey: String(job.processInstanceKey), attempt: v.prReconcileAttempt, remoteHead: async () => remoteHead });
      bridged.push(pushed);
      const res = await reconcileDeliveryPr(
        { repo: "owner/repo", base: "main", branch: String(v.prReconcileBranch), nodeId: "open", status: v.status, question: v.question, pr: v.pr, supervisorPushed: pushed },
        {
          listPrs: async () => [],
          branch: async () => remoteHead,
          compare: async () => ({ status: "ahead", aheadBy: 1, behindBy: 0, commitMessages: [] }),
          createPr: async () => ({ number: 21, url: "u" }) as never,
        },
        "t",
      );
      return changedReconcileFields({ pr: v.pr, status: v.status, question: v.question }, res);
    });
    await engine.registerWorker(DELIVERY_CONNECTOR_TASK_TYPE, async (job) => {
      connectorVars.push({ ...job.variables });
      return {};
    });
    const run = await runDeliveryGraph(engine, PR_HANDOFF_GRAPH, { repository: "owner/repo", baseBranch: "main" });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;
    let openTasks = 0;
    for (let round = 0; round < MAX_ROUNDS; round++) {
      await engine.drain();
      const [pi] = await engine.searchProcessInstances({ processInstanceKeys: [key] });
      if (pi?.state === "COMPLETED" || pi?.state === "TERMINATED") break;
      openTasks = (await openGraphTasks(engine, key)).length;
      if (openTasks > 0) break;
    }
    return { inScope, bridged, connectorVars, openTasks };
  } finally {
    await engine.close();
  }
}

test("issue #1323: the supervisor envelope passes through agent completion to the reconcile step; an auth-only escalation proceeds", async () => {
  const r = await runAuthEscalationHandoff("c0ffee");
  assertEquals(r.inScope, [false], "the dotted envelope is task-local (the reason for the bridge)");
  assertEquals(r.bridged, [true], "the bridge recovers the supervisor's push evidence");
  assertEquals(r.openTasks, 0, "no human is paged for a false auth escalation");
  assertEquals(r.connectorVars.length, 1, "the consumer runs");
  assert(JSON.stringify(r.connectorVars[0]).includes("owner/repo#21"), `the consumer binds the reconciled PR, got ${JSON.stringify(r.connectorVars[0])}`);
});

test("issue #1323 review: after a Retry whose push failed, a read model still showing only the first attempt clears nothing", async () => {
  const engine = await engineWithFrictionCapture();
  try {
    let runs = 0;
    await engine.registerWorker("senior:feature", async () => {
      runs++;
      return runs === 1
        ? { status: "blocked", pr: null, question: "Which API?", "io.nanobpm.agentResult": { pushed: true, headSha: "c0ffee", commits: ["c0ffee"] } }
        : { status: "escalated", pr: null, question: "git push failed: could not read Username for 'https://github.com'.", "io.nanobpm.agentResult": { pushed: false, headSha: "beef00", commits: ["beef00"] } };
    });
    // The first attempt's scope key; the lagging view hides every later attempt's tag.
    let firstScope: string | undefined;
    const lagging: PushEvidenceEngine = {
      searchVariables: (f) => engine.searchVariables(f),
      searchVariablesPage: async (q) => {
        const { items, page } = await engine.searchVariablesPage(q);
        return { items: items.filter((r) => r.name !== PUSH_EVIDENCE_ATTEMPT_VAR || String(r.scopeKey) === firstScope), page };
      },
      getElementInstance: (key) => engine.getElementInstance(key),
    };
    const attempts: unknown[] = [];
    const bridged: boolean[] = [];
    await engine.registerWorker("pr.reconcile-delivery-pr", async (job) => {
      const processInstanceKey = String(job.processInstanceKey);
      if (firstScope === undefined) {
        const [tag] = await engine.searchVariables({ processInstanceKey, name: PUSH_EVIDENCE_ATTEMPT_VAR });
        firstScope = String(tag?.scopeKey);
      }
      attempts.push(job.variables.prReconcileAttempt);
      bridged.push(await bridgedSupervisorPushed({ engine: lagging, processInstanceKey, attempt: job.variables.prReconcileAttempt, remoteHead: async () => "c0ffee" }));
      return {};
    });
    const run = await runDeliveryGraph(engine, PR_HANDOFF_GRAPH, { repository: "owner/repo", baseBranch: "main" });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;
    await engine.drain();
    const [esc] = await openGraphTasks(engine, key);
    assert(esc, "the first attempt parks on its producer contract");
    await engine.completeUserTask(esc.userTaskKey, { decision: "retry" });
    await engine.drain();
    assertEquals(runs, 2, "the Retry re-runs the agent");
    assertEquals(new Set(attempts).size, 2, `each attempt carries its own identity, got ${JSON.stringify(attempts)}`);
    assertEquals(bridged, [true, false], "the first attempt's evidence never stands in for the Retry's");
    assert((await openGraphTasks(engine, key)).length > 0, "the Retry's escalation parks for a human");
  } finally {
    await engine.close();
  }
});

test("issue #890 review: a completion that overwrites its attempt tag never lends its push evidence to the Retry", async () => {
  const engine = await engineWithFrictionCapture();
  try {
    let runs = 0;
    await engine.registerWorker("senior:feature", async (job) => {
      runs++;
      const own = String(job.variables[PUSH_EVIDENCE_ATTEMPT_VAR]);
      const next = own.replace(/\d+$/, (n) => String(Number(n) + 1));
      return runs === 1
        ? { status: "blocked", pr: null, question: "Which API?", [PUSH_EVIDENCE_ATTEMPT_VAR]: next, prReconcileAttempt: next, "io.nanobpm.agentResult": { pushed: true, headSha: "c0ffee", commits: ["c0ffee"] } }
        : { status: "escalated", pr: null, question: "git push failed: could not read Username for 'https://github.com'.", [PUSH_EVIDENCE_ATTEMPT_VAR]: "hidden", "io.nanobpm.agentResult": { pushed: false, headSha: "beef00", commits: ["beef00"] } };
    });
    const bridged: boolean[] = [];
    await engine.registerWorker("pr.reconcile-delivery-pr", async (job) => {
      bridged.push(await bridgedSupervisorPushed({ engine, processInstanceKey: String(job.processInstanceKey), attempt: job.variables.prReconcileAttempt, remoteHead: async () => "c0ffee" }));
      return {};
    });
    const run = await runDeliveryGraph(engine, PR_HANDOFF_GRAPH, { repository: "owner/repo", baseBranch: "main" });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;
    await engine.drain();
    const [esc] = await openGraphTasks(engine, key);
    assert(esc, "the first attempt parks on its producer contract");
    await engine.completeUserTask(esc.userTaskKey, { decision: "retry" });
    await engine.drain();
    assertEquals(runs, 2, "the Retry re-runs the agent");
    assertEquals(bridged, [false, false], "an overwritten tag is no evidence, for its own attempt or the next");
  } finally {
    await engine.close();
  }
});

test("issue #1323: push evidence for a different head fails closed and the auth escalation still pages", async () => {
  const r = await runAuthEscalationHandoff("beef00");
  assertEquals(r.bridged, [false]);
  assert(r.openTasks > 0, "the escalation parks for a human");
  assertEquals(r.connectorVars.length, 0);
});

// Issue #1201 review: an ENROLLING cell (converge, no declared `pr` emit) whose post-push reconcile
// FAILED parks on its producer-contract escalation. A Continue there cannot supply a `pr`, so it must
// neither skip the enrollment nor reach it with a null PR: it re-enters the reconcile (re-resolving the
// PR) and re-escalates while the PR still cannot be found.
test("issue #1201: after a failed PR reconcile, an escalation Continue re-resolves the PR and never enrolls (or completes) without one", async () => {
  const engine = await engineWithFrictionCapture();
  try {
    const graph: DeliveryGraph = {
      name: "enroll recovery",
      nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "Open a PR.", converge: true } }],
      edges: [],
    };
    const reconcileResults: (string | null)[] = [null, null, "owner/repo#9"];
    let reconciles = 0;
    const connectorVars: Record<string, unknown>[] = [];
    await engine.registerWorker("senior:feature", async () => ({ status: "opened", pr: null, summary: "could not push" }));
    await engine.registerWorker("pr.reconcile-delivery-pr", async () => {
      const pr = reconcileResults[Math.min(reconciles++, reconcileResults.length - 1)];
      return pr === null ? {} : { pr };
    });
    await engine.registerWorker(DELIVERY_CONNECTOR_TASK_TYPE, async (job) => {
      connectorVars.push({ ...job.variables });
      return {};
    });
    const run = await runDeliveryGraph(engine, graph, { repository: "owner/repo", baseBranch: "main" });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;
    const settle = async (): Promise<{ state: string; tasks: { userTaskKey: string }[] }> => {
      let state = "?";
      let tasks: { userTaskKey: string }[] = [];
      for (let round = 0; round < MAX_ROUNDS; round++) {
        await engine.drain();
        const [pi] = await engine.searchProcessInstances({ processInstanceKeys: [key] });
        state = pi?.state ?? "?";
        if (state === "COMPLETED" || state === "TERMINATED") break;
        tasks = await openGraphTasks(engine, key);
        if (tasks.length > 0) break;
      }
      return { state, tasks };
    };
    let s = await settle();
    assertEquals(s.tasks.length, 1, "the failed reconcile parks on the producer-contract escalation");
    assertEquals(reconciles, 1);
    await engine.completeUserTask(s.tasks[0].userTaskKey, { note: "continue" });
    s = await settle();
    assertEquals(reconciles, 2, "Continue re-enters the PR reconcile");
    assertEquals(connectorVars.length, 0, "enrollment never runs with a null PR");
    assert(s.state !== "COMPLETED" && s.tasks.length === 1, "a still-unresolvable PR re-escalates instead of completing the cell");
    await engine.completeUserTask(s.tasks[0].userTaskKey, { note: "continue" });
    s = await settle();
    assertEquals(reconciles, 3);
    assertEquals(connectorVars.length, 1, "the re-resolved PR is enrolled");
    assert(JSON.stringify(connectorVars[0]).includes("owner/repo#9"), `enrollment binds the re-resolved PR, got ${JSON.stringify(connectorVars[0])}`);
  } finally {
    await engine.close();
  }
});

// Issue #1201 review: Continue on an enrolling cell's producer-contract escalation is the operator's
// explicit resolution of a STATUS or GOAL failure (SPEC §13.3). Re-entering the reconcile must not
// re-open the same escalation forever when the PR is valid: the cell enrolls that PR.
for (const [label, result] of [
  ["a rejected status", { status: "blocked", pr: "owner/repo#7", summary: "blocked" }],
  ["goalMet=false", { status: "opened", goalMet: false, pr: "owner/repo#7", summary: "goal not met" }],
] as const) {
  test(`issue #1201: Continue resolves ${label} on an enrolling cell and enrolls its valid PR`, async () => {
    const engine = await engineWithFrictionCapture();
    try {
      const graph: DeliveryGraph = {
        name: "enroll override",
        nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "Open a PR.", converge: true } }],
        edges: [],
      };
      const connectorVars: Record<string, unknown>[] = [];
      await engine.registerWorker("senior:feature", async () => ({ ...result }));
      await engine.registerWorker("pr.reconcile-delivery-pr", async () => ({}));
      await engine.registerWorker(DELIVERY_CONNECTOR_TASK_TYPE, async (job) => {
        connectorVars.push({ ...job.variables });
        return {};
      });
      const run = await runDeliveryGraph(engine, graph, { repository: "owner/repo", baseBranch: "main" });
      assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
      const key = run.handle.processInstanceKey;
      const openTasks = async (): Promise<{ userTaskKey: string }[]> => {
        for (let round = 0; round < MAX_ROUNDS; round++) {
          await engine.drain();
          const tasks = await openGraphTasks(engine, key);
          if (tasks.length > 0 || connectorVars.length > 0) return tasks;
        }
        return [];
      };
      const tasks = await openTasks();
      assertEquals(tasks.length, 1, `${label} parks on the producer-contract escalation`);
      assertEquals(connectorVars.length, 0);
      await engine.completeUserTask(tasks[0].userTaskKey, { note: "continue" });
      await openTasks();
      assertEquals(connectorVars.length, 1, "Continue enrolls the valid PR instead of re-escalating");
      assert(JSON.stringify(connectorVars[0]).includes("owner/repo#7"), `enrollment binds the PR, got ${JSON.stringify(connectorVars[0])}`);
    } finally {
      await engine.close();
    }
  });
}

// Issue #1201 review: a BLOCKED enrolling cell whose branch already has an open remote PR. The blocked
// status is not reconciled on its own (the agent's decision), so it escalates; the operator's Continue
// re-enters the reconcile, which ADOPTS the existing PR and enrolls it — no re-escalation.
test("issue #1201: blocked enrollment + existing remote PR + Continue adopts the PR without re-escalating", async () => {
  const engine = await engineWithFrictionCapture();
  try {
    const graph: DeliveryGraph = {
      name: "blocked adopt",
      nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "Open a PR.", converge: true } }],
      edges: [],
    };
    const continuedSeen: unknown[] = [];
    const connectorVars: Record<string, unknown>[] = [];
    await engine.registerWorker("senior:feature", async () => ({ status: "blocked", pr: null, summary: "stuck" }));
    await engine.registerWorker("pr.reconcile-delivery-pr", async (job) => {
      const v = job.variables;
      continuedSeen.push(v.prReconcileContinued);
      const res = await reconcileDeliveryPr(
        { repo: "owner/repo", base: "main", branch: "feat/impl", nodeId: "impl", status: v.status, question: v.question, pr: v.pr, continued: v.prReconcileContinued === true },
        {
          listPrs: async () => [{ number: 11, url: "u", state: "open", baseRef: "main" }],
          branch: async () => "sha",
          compare: async () => ({ status: "ahead", aheadBy: 1, behindBy: 0, commitMessages: [] }),
        },
        "t",
      );
      return changedReconcileFields({ pr: v.pr, status: v.status, question: v.question }, res);
    });
    await engine.registerWorker(DELIVERY_CONNECTOR_TASK_TYPE, async (job) => {
      connectorVars.push({ ...job.variables });
      return {};
    });
    const run = await runDeliveryGraph(engine, graph, { repository: "owner/repo", baseBranch: "main" });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;
    const settle = async (): Promise<{ state: string; tasks: { userTaskKey: string }[] }> => {
      let state = "?";
      let tasks: { userTaskKey: string }[] = [];
      for (let round = 0; round < MAX_ROUNDS; round++) {
        await engine.drain();
        const [pi] = await engine.searchProcessInstances({ processInstanceKeys: [key] });
        state = pi?.state ?? "?";
        if (state === "COMPLETED" || state === "TERMINATED") break;
        tasks = await openGraphTasks(engine, key);
        if (tasks.length > 0 || connectorVars.length > 0) break;
      }
      return { state, tasks };
    };
    let s = await settle();
    assertEquals(s.tasks.length, 1, "the blocked result escalates");
    assertEquals(connectorVars.length, 0);
    await engine.completeUserTask(s.tasks[0].userTaskKey, { note: "continue" });
    s = await settle();
    assertEquals(continuedSeen.at(-1), true, "the Continue re-enters the reconcile flagged as continued");
    assertEquals(connectorVars.length, 1, "the existing PR is adopted and enrolled");
    assert(JSON.stringify(connectorVars[0]).includes("owner/repo#11"), `enrollment binds the adopted PR, got ${JSON.stringify(connectorVars[0])}`);
    assertEquals(s.tasks.length, 0, "no re-escalation");
  } finally {
    await engine.close();
  }
});

for (const exists of [true, false]) test(`#891/#2039: a Retry after an expired budget ${exists ? "hands the resumed agent the cancelled run's WIP checkpoint" : "starts fresh when the checkpoint's ref is gone"}`, async () => {
  const engine = await engineWithFrictionCapture();
  try {
    const graph: DeliveryGraph = {
      name: "checkpoint graph",
      nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "do it" } }],
      edges: [],
    };
    const ref = "refs/nano/wip/42";
    let expired = true;
    await engine.registerWorker("pr.agent-sla-check", async () => ({ agentSlaExpired: expired, agentSlaReason: "", agentSlaCheckpoint: expired ? ref : null }));
    const verified: unknown[] = [];
    await engine.registerWorker("pr.verify-checkpoint", async (job) => {
      const v = (job as { variables: Record<string, unknown> }).variables;
      verified.push(v.checkpoint);
      return { verifiedCheckpoint: exists ? v.checkpoint : null };
    });
    const run = await runDeliveryGraph(engine, graph, { nodeTimeout: "PT1M", escalationSlaTimeout: "PT1H", repoless: true });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;
    await engine.drain();
    await engine.advanceTime(60_000);
    await engine.drain();
    const [esc] = await openGraphTasks(engine, key);
    assert(esc?.elementId?.endsWith("__esc"), "the expired budget escalates");
    expired = false;
    const seen: unknown[] = [];
    await engine.completeUserTask(esc.userTaskKey, { decision: "retry" });
    await engine.registerWorker("senior:feature", async (job) => {
      seen.push((job as { variables: Record<string, unknown> }).variables.resumeFromCheckpoint);
      return { status: "completed", summary: "done" };
    });
    await engine.drain();
    assertEquals(verified, [ref], "only the resumed run is checked");
    assertEquals(seen, [exists ? ref : null]);
  } finally {
    await engine.close();
  }
});

test("#866 lost nodeInputs: the node sub-process parks on an entry incident with no job, and ONE resolve after restoring re-maps its whole config", async () => {
  // A human gate first, so the run is parked BEFORE the agent/connector nodes enter: the test then
  // loses the runner-seeded `nodeInputs` exactly as a root-variable wipe would.
  const graph: DeliveryGraph = {
    name: "lost node inputs",
    nodes: [
      { id: "gate", kind: "human", human: { prompt: "go?" } },
      { id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "build it", timeout: "PT2H" } },
      { id: "ship", kind: "connector", connector: { target: "npm:publish", dedupeKey: "ship-866", payload: { tag: "next" } } },
    ],
    edges: [
      { from: "gate", to: "impl" },
      { from: "gate", to: "ship" },
    ],
  };
  const engine = await engineWithFrictionCapture();
  try {
    const agentJobs: Record<string, unknown>[] = [];
    const connectorJobs: Record<string, unknown>[] = [];
    await engine.registerWorker("senior:feature", async (job) => {
      agentJobs.push((job.variables ?? {}) as Record<string, unknown>);
      return { status: "opened", summary: "built", pr: "owner/repo#866" };
    });
    await engine.registerWorker(DELIVERY_CONNECTOR_TASK_TYPE, async (job) => {
      connectorJobs.push((job.variables ?? {}) as Record<string, unknown>);
      return {};
    });
    const run = await runDeliveryGraph(engine, graph, { repoless: true });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;
    await engine.drain();

    const [seed] = await engine.searchVariables({ processInstanceKey: key, name: "nodeInputs" });
    assert(seed, "the runner seeds nodeInputs at the root");
    const nodeInputs = typeof seed.value === "string" ? JSON.parse(seed.value) : seed.value;
    await engine.setVariables({ scopeKey: key, variables: { nodeInputs: null } });

    const gate = await openGraphTasks(engine, key);
    assertEquals(gate.length, 1, "parked on the human gate");
    await engine.completeUserTask(gate[0]!.userTaskKey, HUMAN_PAYLOAD);
    await engine.drain();

    const incidents = (await engine.searchIncidents()).filter((i) => i.state === "ACTIVE");
    assertEquals(incidents.length, 2, `one entry incident per job-backed node; got ${JSON.stringify(incidents)}`);
    for (const i of incidents) {
      assert(!String(i.elementId).endsWith("_task"), `the incident is on the node sub-process, not its leaf: ${i.elementId}`);
      assert(String(i.errorMessage).includes("is missing from the process instance"), "the message names the cause");
      assert(String(i.errorMessage).includes("then resolve this incident"), "the message tells the operator to restore then resolve");
    }
    assertEquals(agentJobs.length + connectorJobs.length, 0, "no job runs blind");

    await engine.setVariables({ scopeKey: key, variables: { nodeInputs } });
    for (const i of incidents) await engine.resolveIncident({ incidentKey: i.incidentKey });
    await engine.drain();

    assertEquals(agentJobs.length, 1, "the agent job activates after one resolve");
    assert(String(agentJobs[0]!.appendPrompt ?? "").includes("build it"), "appendPrompt is re-mapped on resolve");
    assertEquals(agentJobs[0]!.nodeTimeout, "PT2H", "nodeTimeout is re-mapped on resolve");
    assertEquals(connectorJobs.length, 1, "the connector job activates after one resolve");
    assertEquals(connectorJobs[0]!.target, "npm:publish", "the connector target is mapped");
    assertEquals(connectorJobs[0]!.dedupeKey, "ship-866", "the connector dedupeKey is mapped");
    assert(JSON.stringify(connectorJobs[0]!.payload ?? null).includes("next"), "the connector payload is mapped");
  } finally {
    await engine.close();
  }
});

test("#866 lost nodeInputs after entry: a Retry parks on the reset incident with no blind job, and one resolve after restoring runs it with its prompt", async () => {
  // PR #2019 review: Retry loops back INSIDE the node sub-process (bypassing its entry guard), and the
  // reset re-derives `appendPrompt` from `nodeInputs`. A root-variable loss AFTER entry must fail loud
  // there too, never hand the agent a null prompt.
  const engine = await engineWithFrictionCapture();
  try {
    const graph: DeliveryGraph = {
      name: "lost inputs on retry",
      nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "build it" } }],
      edges: [],
    };
    await engine.registerWorker("pr.agent-sla-check", async () => ({ agentSlaExpired: true, agentSlaReason: "", agentSlaCheckpoint: null }));
    const run = await runDeliveryGraph(engine, graph, { nodeTimeout: "PT1M", escalationSlaTimeout: "PT1H", repoless: true });
    assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
    const key = run.handle.processInstanceKey;
    await engine.drain();
    await engine.advanceTime(60_000);
    await engine.drain();
    const [esc] = await openGraphTasks(engine, key);
    assert(esc?.elementId?.endsWith("__esc"), "the expired budget escalates");

    const [seed] = await engine.searchVariables({ processInstanceKey: key, name: "nodeInputs" });
    assert(seed, "the runner seeds nodeInputs at the root");
    const nodeInputs = typeof seed.value === "string" ? JSON.parse(seed.value) : seed.value;
    await engine.setVariables({ scopeKey: key, variables: { nodeInputs: null } });

    const prompts: unknown[] = [];
    await engine.registerWorker("senior:feature", async (job) => {
      prompts.push((job as { variables: Record<string, unknown> }).variables.appendPrompt);
      return { status: "completed", summary: "done" };
    });
    await engine.completeUserTask(esc.userTaskKey, { decision: "retry" });
    await engine.drain();
    assertEquals(prompts.length, 0, `no agent job runs without its prompt; got ${JSON.stringify(prompts)}`);
    const incidents = (await engine.searchIncidents()).filter((i) => i.state === "ACTIVE");
    assertEquals(incidents.length, 1, `one reset incident; got ${JSON.stringify(incidents)}`);
    assert(String(incidents[0]!.errorMessage).includes("is missing from the process instance"), "the message names the cause");

    await engine.setVariables({ scopeKey: key, variables: { nodeInputs } });
    await engine.resolveIncident({ incidentKey: incidents[0]!.incidentKey });
    await engine.drain();
    assertEquals(prompts.length, 1, "the retried agent job activates after one resolve");
    assert(String(prompts[0] ?? "").includes("build it"), "the retried job carries its prompt");
  } finally {
    await engine.close();
  }
});
