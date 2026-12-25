// Issue #1020: a never-activated delivery-graph agent node job raises a capacity-specific queue-wait
// alert (never a cancellation). These cover the pure reason builder, the ledger-backed check, and the
// best-effort capacity observation; the engine-level wiring is covered in deliveryGraphDeploy.test.ts.
import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "#test-assert";
import { deliveryNodeActivationJobType, recordAgentJobObservation } from "./agentActivationLedger.ts";
import { buildQueueWaitAlertReason, deliveryNodeQueueWaitCheck, observeAgentTypeCapacity } from "./agentSlaEscalation.ts";
import { compileDeliveryGraph } from "./deliveryGraphCompiler.ts";
import { reservedDeliveryFactNames } from "./deliveryGraph.ts";
import { agentQueueWait, agentSlaCheckEvery } from "./deliveryRunner.ts";
import { isoDurationToMs } from "./reviewWait.ts";
import { escalationFormId } from "./agentCompletion.ts";
import { GENERIC_HUMAN_FORM, isDeliveryEscalationTwin, isDeliveryQueueEscalationTwin, needsLiveDeliveryPrompt, stripDeliveryEscalationTwinSuffix } from "./deliveryHuman.ts";
import { leaseOf, watchedJobAttempt, watchedTaskElement } from "../workers/agent-sla-check/worker.ts";
import { memDataFor } from "../test/worldDb.ts";

const MIG = ["119_agent_job_activations.sql", "173_capacity_samples.sql"];
const key = deliveryNodeActivationJobType("senior:feature", "n0_task");

test("the alert names the job type, the wait and the worker capacity, and says the job was not cancelled", () => {
  const r = buildQueueWaitAlertReason({
    jobType: "senior:feature",
    queueWait: "PT2H",
    firstSeenAt: "2026-11-22T00:00:00Z",
    capacity: { serving: 3, busy: 3 },
    now: "2026-11-22T02:05:00Z",
  });
  assertStringIncludes(r, "No worker picked up `senior:feature` for 2h 5m");
  assertStringIncludes(r, "at least 3 workers are on record serving it, at least 3 are busy");
  assertStringIncludes(r, "NOT been cancelled");
});

test("the alert degrades honestly when capacity is unknown or zero", () => {
  const base = { jobType: "senior:x", queueWait: "PT1H", firstSeenAt: null, now: "2026-11-22T02:00:00Z" };
  assertStringIncludes(buildQueueWaitAlertReason({ ...base, capacity: { serving: null, busy: null } }), "worker capacity for senior:x is unknown");
  assertStringIncludes(buildQueueWaitAlertReason({ ...base, capacity: { serving: 0, busy: 0 } }), "no worker is currently on record serving senior:x");
  assertStringIncludes(buildQueueWaitAlertReason({ ...base, capacity: { serving: 1, busy: 0 } }), "at least 1 worker is on record serving it, at least 0 are busy");
});

test("still-queued current attempt → starved with the capacity reason", async () => {
  const { data } = memDataFor(MIG);
  await recordAgentJobObservation(data, { processInstanceKey: "PI", jobType: key, worker: null, jobKey: "J1", now: "2026-11-22T00:00:00Z" });
  const r = await deliveryNodeQueueWaitCheck(data, { processInstanceKey: "PI", activationJobType: key, jobType: "senior:feature", queueWait: "PT2H", currentJobKey: "J1", capacity: { serving: 2, busy: 2 }, now: "2026-11-22T02:00:00Z" });
  assertEquals(r.starved, true);
  assertStringIncludes(r.reason, "at least 2 workers are on record serving it, at least 2 are busy");
});

test("an activated current attempt is never alerted; a gone job (no current key) is never alerted", async () => {
  const { data } = memDataFor(MIG);
  await recordAgentJobObservation(data, { processInstanceKey: "PI", jobType: key, worker: "w1", jobKey: "J1", now: "2026-11-22T00:00:00Z" });
  const cap = { serving: 1, busy: 1 };
  assertEquals((await deliveryNodeQueueWaitCheck(data, { processInstanceKey: "PI", activationJobType: key, jobType: "senior:feature", queueWait: "PT2H", currentJobKey: "J1", capacity: cap })).starved, false);
  assertEquals((await deliveryNodeQueueWaitCheck(data, { processInstanceKey: "PI", activationJobType: key, jobType: "senior:feature", queueWait: "PT2H", currentJobKey: null, capacity: cap })).starved, false);
  // A Retry's fresh attempt (different key) is not covered by the previous activation → alerted.
  assertEquals((await deliveryNodeQueueWaitCheck(data, { processInstanceKey: "PI", activationJobType: key, jobType: "senior:feature", queueWait: "PT2H", currentJobKey: "J2", capacity: cap })).starved, true);
});

test("capacity: serving = distinct workers ever seen on the type (incl. node-qualified rows); busy = distinct live leasers", async () => {
  const { data } = memDataFor(MIG);
  await recordAgentJobObservation(data, { processInstanceKey: "P1", jobType: "senior:feature", worker: "a", jobKey: "1", now: "2026-11-22T00:00:00Z" });
  await recordAgentJobObservation(data, { processInstanceKey: "P2", jobType: key, worker: "b", jobKey: "2", now: "2026-11-22T00:00:00Z" });
  await recordAgentJobObservation(data, { processInstanceKey: "P3", jobType: "senior:other", worker: "c", jobKey: "3", now: "2026-11-22T00:00:00Z" });
  const engine = { searchJobs: async () => [{ worker: "b" }, { worker: "b" }, {}] };
  assertEquals(await observeAgentTypeCapacity(data, engine, "senior:feature"), { serving: 2, busy: 1 });
  const broken = { searchJobs: async (): Promise<{ worker?: string }[]> => { throw new Error("down"); } };
  assertEquals(await observeAgentTypeCapacity(data, broken, "senior:feature"), { serving: 2, busy: null });
});

test("#2003 the queue-wait threshold is the agent queue limit, offset by half a check tick", () => {
  assertEquals(agentQueueWait("PT1H", "PT1H"), "PT3750S");
  assertEquals(agentQueueWait("PT2S", "PT1H"), "PT3601S");
  assertEquals(agentQueueWait("garbage", "PT1H"), "PT3750S");
});

test("#2003 a queued PT2H node escalates at NANO_PR_AGENT_QUEUE_LIMIT, not after four hours", () => {
  const prev = process.env.NANO_PR_AGENT_QUEUE_LIMIT;
  process.env.NANO_PR_AGENT_QUEUE_LIMIT = "PT45M";
  try {
    assertEquals(agentQueueWait("PT2H"), "PT2850S");
  } finally {
    if (prev === undefined) delete process.env.NANO_PR_AGENT_QUEUE_LIMIT;
    else process.env.NANO_PR_AGENT_QUEUE_LIMIT = prev;
  }
  assertEquals(isoDurationToMs(agentQueueWait("PT2H"), "PT0S") < isoDurationToMs("PT2H", "PT0S"), true);
});

test("the queue-wait timer never coincides with a work-SLA check tick (the SLA boundary cannot cancel an in-flight queue check)", () => {
  for (const timeout of ["PT1S", "PT2S", "PT10S", "PT1M", "PT5M", "PT1H", "PT2H"]) {
    const every = isoDurationToMs(agentSlaCheckEvery(timeout), "PT0S");
    const wait = isoDurationToMs(agentQueueWait(timeout), "PT0S");
    assertEquals(wait % every !== 0, true, `${timeout}: queueWait ${wait}ms lands on an SLA tick (every ${every}ms)`);
  }
});

test("#2003 a limit not aligned to the cadence still never lands on an SLA tick, and never fires before the limit", () => {
  for (const limit of ["PT1H", "PT45M", "PT7M", "PT1001S", "PT0S"]) {
    for (const timeout of ["PT1S", "PT2M40S", "PT7S", "PT3S", "PT1M", "PT1H", "PT2H"]) {
      const every = isoDurationToMs(agentSlaCheckEvery(timeout), "PT0S");
      const wait = isoDurationToMs(agentQueueWait(timeout, limit), "PT0S");
      assertEquals(wait % every !== 0, true, `${limit}/${timeout}: ${wait}ms lands on a tick (every ${every}ms)`);
      assertEquals(wait >= isoDurationToMs(limit, "PT0S") && wait < isoDurationToMs(limit, "PT0S") + every, true, `${limit}/${timeout}: ${wait}ms`);
    }
  }
  assertEquals(agentQueueWait("PT2M40S", "PT1H"), "PT3600S");
});

test("#2003 a one-second timeout checks on a two-second floor, so its queue wait stays off the tick grid", () => {
  assertEquals(agentSlaCheckEvery("PT1S"), "PT2S");
  assertEquals(agentQueueWait("PT1S", "PT1H"), "PT3601S");
});

test("the compiled agent node carries a non-cancelling queue-wait branch inside its work scope", async () => {
  const compiled = await compileDeliveryGraph({ name: "g", nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "p" } }], edges: [] });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled));
  const xml = compiled.semanticBpmn;
  const work = xml.slice(xml.indexOf("_work\" name="), xml.indexOf("</bpmn:subProcess>"));
  assertStringIncludes(work, ">=queueWait</bpmn:timeDuration>");
  assertStringIncludes(work, '<zeebe:input source="=queueWait" target="queueCheck" />');
  assertStringIncludes(work, "__esc__queue");
  // The alert sits INSIDE the scope on a plain (non-terminate) end — no boundary cancels the job for queue time.
  assertEquals(/attachedToRef="[^"]*_task"/.test(xml), false);
});

test("the queue alert twin is a recognised, acknowledge-only escalation; its result vars and config are reserved", () => {
  const id = "delivery-human-task__n0__esc__queue";
  assertEquals(isDeliveryEscalationTwin(id), true);
  assertEquals(isDeliveryQueueEscalationTwin(id), true);
  assertEquals(escalationFormId(id), GENERIC_HUMAN_FORM);
  assertEquals(stripDeliveryEscalationTwinSuffix(id), "delivery-human-task__n0");
  assertEquals(watchedTaskElement("n0_qChk"), "n0_task");
  for (const name of ["queueWait", "agentQueueStarved", "agentQueueReason"]) {
    assertEquals(reservedDeliveryFactNames("agent").includes(name), true, name);
  }
});

test("a current attempt already leased by a worker is never alerted, even before its activation is ledgered", async () => {
  const { data } = memDataFor(MIG);
  await recordAgentJobObservation(data, { processInstanceKey: "PI", jobType: key, worker: null, jobKey: "J1", now: "2026-11-22T00:00:00Z" });
  const r = await deliveryNodeQueueWaitCheck(data, { processInstanceKey: "PI", activationJobType: key, jobType: "senior:feature", queueWait: "PT2H", currentJobKey: "J1", currentWorker: "w9", capacity: { serving: 1, busy: 1 }, now: "2026-11-22T02:00:00Z" });
  assertEquals(r.starved, false);
});

test("capacity: a ledger read failure leaves serving unknown even when busy is observed", async () => {
  const { data } = memDataFor([]);
  const engine = { searchJobs: async () => [] };
  assertEquals(await observeAgentTypeCapacity(data, engine, "senior:feature"), { serving: null, busy: 0 });
});

test("watchedJobAttempt distinguishes found (with lease), confirmed absent, and inconclusive lookups", async () => {
  const one = { searchJobs: async (f: { state?: string }) => (f.state === "CREATED" ? [{ jobKey: "J1", elementId: "n0_task", worker: "w1" }] : []) };
  assertEquals(await watchedJobAttempt(one as never, "PI", "n0_task"), { status: "found", jobKey: "J1", worker: "w1", state: "CREATED" });
  const none = { searchJobs: async () => [] };
  assertEquals(await watchedJobAttempt(none as never, "PI", "n0_task"), { status: "absent" });
  const two = { searchJobs: async (f: { state?: string }) => (f.state === "CREATED" ? [{ jobKey: "J1" }, { jobKey: "J2" }] : []) };
  assertEquals(await watchedJobAttempt(two as never, "PI", "n0_task"), { status: "inconclusive" });
  const broken = { searchJobs: async () => { throw new Error("down"); } };
  assertEquals(await watchedJobAttempt(broken as never, "PI", "n0_task"), { status: "inconclusive" });
});

test("#891 only an unleased CREATED attempt is exempt as queued; a FAILED one keeps its expiry", async () => {
  const failed = { searchJobs: async (f: { state?: string }) => (f.state === "FAILED" ? [{ jobKey: "J1", elementId: "n0_task" }] : []) };
  const attempt = await watchedJobAttempt(failed as never, "PI", "n0_task");
  assertEquals(attempt, { status: "found", jobKey: "J1", worker: null, state: "FAILED" });
  assertEquals(leaseOf(attempt), {});
  const queued = { searchJobs: async (f: { state?: string }) => (f.state === "CREATED" ? [{ jobKey: "J1", elementId: "n0_task" }] : []) };
  assertEquals(leaseOf(await watchedJobAttempt(queued as never, "PI", "n0_task")), { currentWorker: null });
});

test("the live delivery prompt is fetched for a queue-alert twin", () => {
  assertEquals(needsLiveDeliveryPrompt({}, "delivery-human-task__n0__esc__queue"), true);
});

test("the queue alert keeps its form answers task-local: an explicit output mapping stops an ack `note`/`value` leaking into agent results", async () => {
  const compiled = await compileDeliveryGraph({
    name: "g",
    nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "p" }, emits: [{ name: "note", type: "string" }] }],
    edges: [],
  });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled));
  const xml = compiled.semanticBpmn;
  const start = xml.indexOf('__esc__queue" name=');
  const task = xml.slice(start, xml.indexOf("</bpmn:userTask>", start));
  // Zeebe keeps completion variables task-local only when the task declares at least one output.
  assertEquals(/<zeebe:output /.test(task), true, task);
  for (const leaked of ["note", "value"]) assertEquals(new RegExp(`target="${leaked}"`).test(task), false, leaked);
});
