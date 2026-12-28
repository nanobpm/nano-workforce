// Issue #1020: a never-activated delivery-graph agent node job raises a capacity-specific queue-wait
// alert (never a cancellation). These cover the pure reason builder, the ledger-backed check, and the
// best-effort capacity observation; the engine-level wiring is covered in deliveryGraphDeploy.test.ts.
import { test } from "node:test";
import type { DataLayer } from "@nanobpm/urban";
import { assertEquals, assertStringIncludes } from "#test-assert";
import { deliveryNodeActivationJobType, recordAgentJobObservation } from "./agentActivationLedger.ts";
import { type AgentTypeCapacity, buildQueueWaitAlertReason, deliveryNodeQueueWaitCheck, observeAgentTypeCapacity, readLiveJobs } from "./agentSlaEscalation.ts";
import { compileDeliveryGraph } from "./deliveryGraphCompiler.ts";
import { reservedDeliveryFactNames } from "./deliveryGraph.ts";
import { agentQueueWait, agentSlaCheckEvery } from "./deliveryRunner.ts";
import { isoDurationToMs } from "./reviewWait.ts";
import { escalationFormId } from "./agentCompletion.ts";
import { GENERIC_HUMAN_FORM, isDeliveryEscalationTwin, isDeliveryQueueEscalationTwin, needsLiveDeliveryPrompt, stripDeliveryEscalationTwinSuffix } from "./deliveryHuman.ts";
import { leaseOf, watchedJobAttempt, watchedTaskElement } from "../workers/agent-sla-check/worker.ts";
import { memDataFor } from "../test/worldDb.ts";

const MIG = ["119_agent_job_activations.sql", "173_capacity_samples.sql", "234_agent_job_attempts_worker_changed.sql", "294_job_activation_events.sql"];
const cap = (serving: number | null, busy: number | null, busyWith: [string, number][] = []): AgentTypeCapacity =>
  ({ serving, onRecord: serving, busy, busyWith: busyWith.map(([jobType, workers]) => ({ jobType, workers })) });
const key = deliveryNodeActivationJobType("senior:feature", "n0_task");

test("the alert names the job type, the wait and the worker capacity, and says the job was not cancelled", () => {
  const r = buildQueueWaitAlertReason({
    jobType: "senior:feature",
    queueWait: "PT2H",
    firstSeenAt: "2026-11-22T00:00:00Z",
    capacity: cap(3, 3, [["senior:pr-review", 2], ["senior:fix-ci", 1]]),
    now: "2026-11-22T02:05:00Z",
  });
  assertStringIncludes(r, "No worker picked up `senior:feature` for 2h 5m");
  assertStringIncludes(r, "at least 3 recently active workers serve it; all 3 are busy with other jobs (senior:pr-review 2, senior:fix-ci 1)");
  assertStringIncludes(r, "NOT been cancelled");
});

test("the alert degrades honestly when capacity is unknown or zero", () => {
  const base = { jobType: "senior:x", queueWait: "PT1H", firstSeenAt: null, now: "2026-11-22T02:00:00Z" };
  assertStringIncludes(buildQueueWaitAlertReason({ ...base, capacity: cap(null, null) }), "the worker supply for senior:x is unknown");
  assertStringIncludes(buildQueueWaitAlertReason({ ...base, capacity: cap(0, 0) }), "no worker is on record serving senior:x");
  assertStringIncludes(buildQueueWaitAlertReason({ ...base, capacity: cap(1, 0) }), "at least 1 recently active worker serves it; none of them is busy");
  assertStringIncludes(buildQueueWaitAlertReason({ ...base, capacity: cap(2, null) }), "at least 2 recently active workers serve it; how many are busy is unknown");
  assertStringIncludes(buildQueueWaitAlertReason({ ...base, capacity: { ...cap(0, 0), onRecord: 47 } }), "no worker known to serve senior:x was active in the last 1h (47 on record from earlier)");
  assertStringIncludes(buildQueueWaitAlertReason({ ...base, capacity: cap(5, 4, [["a", 1], ["b", 1], ["c", 1], ["d", 1]]) }), "4 of them are busy with other jobs (a 1, b 1, c 1, 1 more type)");
});

test("still-queued current attempt → starved with the capacity reason", async () => {
  const { data } = memDataFor(MIG);
  await recordAgentJobObservation(data, { processInstanceKey: "PI", jobType: key, worker: null, jobKey: "J1", now: "2026-11-22T00:00:00Z" });
  const r = await deliveryNodeQueueWaitCheck(data, { processInstanceKey: "PI", activationJobType: key, jobType: "senior:feature", queueWait: "PT2H", currentJobKey: "J1", capacity: cap(2, 2, [["senior:fix-ci", 2]]), now: "2026-11-22T02:00:00Z" });
  assertEquals(r.starved, true);
  assertStringIncludes(r.reason, "at least 2 recently active workers serve it; all 2 are busy with other jobs (senior:fix-ci 2)");
});

test("an activated current attempt is never alerted; a gone job (no current key) is never alerted", async () => {
  const { data } = memDataFor(MIG);
  await recordAgentJobObservation(data, { processInstanceKey: "PI", jobType: key, worker: "w1", jobKey: "J1", now: "2026-11-22T00:00:00Z" });
  const capacity = cap(1, 1);
  assertEquals((await deliveryNodeQueueWaitCheck(data, { processInstanceKey: "PI", activationJobType: key, jobType: "senior:feature", queueWait: "PT2H", currentJobKey: "J1", capacity })).starved, false);
  assertEquals((await deliveryNodeQueueWaitCheck(data, { processInstanceKey: "PI", activationJobType: key, jobType: "senior:feature", queueWait: "PT2H", currentJobKey: null, capacity })).starved, false);
  // A Retry's fresh attempt (different key) is not covered by the previous activation → alerted.
  assertEquals((await deliveryNodeQueueWaitCheck(data, { processInstanceKey: "PI", activationJobType: key, jobType: "senior:feature", queueWait: "PT2H", currentJobKey: "J2", capacity })).starved, true);
});

const at = { window: "PT1H", now: "2026-11-22T02:00:00Z" };
async function lease(data: DataLayer, worker: string, jobType: string, jobKey: string, now: string): Promise<void> {
  await recordAgentJobObservation(data, { processInstanceKey: `P${jobKey}`, jobType, worker, jobKey, now });
}

test("#2069 a worker busy on another job type counts as busy, and the types are named busiest first", async () => {
  const { data } = memDataFor(MIG);
  for (const [i, w] of ["a", "b", "c"].entries()) await lease(data, w, i === 0 ? key : "senior:feature", String(i), "2026-11-22T01:30:00Z");
  await lease(data, "other", "senior:other", "9", "2026-11-22T01:30:00Z");
  const live = [
    { type: "senior:plan", worker: "a" }, { type: "senior:pr-review", worker: "b" }, { type: "senior:pr-review", worker: "c" },
    { type: "senior:other", worker: "other" }, { type: "senior:feature" },
  ];
  assertEquals(await observeAgentTypeCapacity(data, live, "senior:feature", at), cap(3, 3, [["senior:pr-review", 2], ["senior:plan", 1]]));
});

test("#2069 a worker not seen within the window is on record, not current supply, unless it holds a live job", async () => {
  const { data } = memDataFor(MIG);
  await lease(data, "gone", "senior:feature", "1", "2026-11-20T00:00:00Z");
  await lease(data, "long-run", "senior:feature", "2", "2026-11-20T00:00:00Z");
  await lease(data, "recent", "senior:feature", "3", "2026-11-22T01:30:00Z");
  // Served the type long ago, active on another type since: still supply.
  await lease(data, "switched", "senior:feature", "4", "2026-11-20T00:00:00Z");
  await lease(data, "switched", "senior:plan", "5", "2026-11-22T01:30:00Z");
  const got = await observeAgentTypeCapacity(data, [{ type: "senior:plan", worker: "long-run" }], "senior:feature", at);
  assertEquals(got, { serving: 3, onRecord: 4, busy: 1, busyWith: [{ jobType: "senior:plan", workers: 1 }] });
});

test("#2069 a lease that ended within the window keeps its worker in the supply, however long ago it began", async () => {
  const { data } = memDataFor(MIG);
  await lease(data, "w", "senior:feature", "1", "2026-11-21T20:00:00Z");
  await data.table("job_activation_events", "id").insert({
    id: "1:1", job_key: "1", attempt: 1, process_instance_key: "P1", job_type: "senior:feature", worker: "w",
    activated_at: "2026-11-21T20:00:00Z", last_seen_at: "2026-11-22T01:50:00Z",
  });
  assertEquals(await observeAgentTypeCapacity(data, [], "senior:feature", at), cap(1, 0));
});

test("capacity: a lease not yet recorded counts; unreadable live jobs leave busy unknown", async () => {
  const { data } = memDataFor(MIG);
  assertEquals(await observeAgentTypeCapacity(data, [{ type: "senior:feature", worker: "new" }], "senior:feature", at), cap(1, 1, [["senior:feature", 1]]));
  await lease(data, "w", "senior:feature", "1", "2026-11-22T01:30:00Z");
  assertEquals(await observeAgentTypeCapacity(data, null, "senior:feature", at), cap(1, null));
});

test("#2069 unreadable live jobs with no recent activity leave the supply unknown, never zero", async () => {
  const { data } = memDataFor(MIG);
  const alert = async (live: [] | null) =>
    buildQueueWaitAlertReason({ jobType: "senior:feature", queueWait: "PT1H", firstSeenAt: null, now: at.now, capacity: await observeAgentTypeCapacity(data, live, "senior:feature", at) });
  // No history at all: a lease the poller has not recorded yet may exist.
  assertStringIncludes(await alert(null), "the worker supply for senior:feature is unknown");
  assertStringIncludes(await alert([]), "no worker is on record serving senior:feature");
  // Stale history: the worker may still hold a long-running lease.
  await lease(data, "long-run", "senior:feature", "1", "2026-11-20T00:00:00Z");
  assertEquals(await observeAgentTypeCapacity(data, null, "senior:feature", at), { serving: null, onRecord: 1, busy: null, busyWith: [] });
  assertStringIncludes(await alert(null), "the worker supply for senior:feature is unknown");
  assertStringIncludes(await alert([]), "no worker known to serve senior:feature was active in the last 1h (1 on record from earlier)");
});

test("#2069 the live jobs are read past the first page; a failed read is unknown, not empty", async () => {
  const job = (worker: string) => ({ jobKey: worker, type: "t", state: "CREATED", processInstanceKey: "P", worker });
  const page = (endCursor: string | null) => ({ totalItems: 2, hasMoreTotalItems: false, startCursor: null, endCursor });
  const engine: Parameters<typeof readLiveJobs>[0] = {
    searchJobsPage: async (q) => (q?.page && "after" in q.page ? { items: [job("b")], page: page(null) } : { items: [job("a")], page: page("c1") }),
  };
  assertEquals((await readLiveJobs(engine))?.map((j) => j.worker), ["a", "b"]);
  assertEquals(await readLiveJobs({ searchJobsPage: async () => { throw new Error("down"); } }), null);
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
  const r = await deliveryNodeQueueWaitCheck(data, { processInstanceKey: "PI", activationJobType: key, jobType: "senior:feature", queueWait: "PT2H", currentJobKey: "J1", currentWorker: "w9", capacity: cap(1, 1), now: "2026-11-22T02:00:00Z" });
  assertEquals(r.starved, false);
});

test("capacity: an unreadable history leaves the supply unknown", async () => {
  const { data } = memDataFor([]);
  assertEquals(await observeAgentTypeCapacity(data, [], "senior:feature", at), cap(null, null));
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
