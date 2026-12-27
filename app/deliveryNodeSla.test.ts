// Issue #1016: a delivery-graph agent node's work SLA must not count queue time. The poller records each
// delivery node's job activation under a node-qualified ledger key, and `deliveryNodeSlaCheck` reports the
// work SLA expired ONLY once it has elapsed since activation, with a reason stating the facts.
import { test } from "node:test";
import { assertEquals, assertRejects, assertStringIncludes } from "#test-assert";
import { deliveryNodeActivationJobType, getAgentJobActivation, recordAgentJobObservation } from "./agentActivationLedger.ts";
import { deliveryNodeSlaCheck } from "./agentSlaEscalation.ts";
import { pollAgentActivationsImpl } from "./activationPasses.ts";
import slaCheckHandler, { callerInstanceKey, currentWatchedJobKey, watchedTaskElement } from "../workers/agent-sla-check/worker.ts";
import { AGENT_SLA_CHECK_MAX_INTERVAL } from "./deliveryGraphCompiler.ts";
import { agentSlaCheckEvery } from "./deliveryRunner.ts";
import { memDataFor } from "../test/worldDb.ts";

const MIG = ["119_agent_job_activations.sql", "173_capacity_samples.sql"];
const key = deliveryNodeActivationJobType("senior:feature", "n0_task");

test("never-activated delivery node job → not expired (queue time never escalates)", async () => {
  const { data } = memDataFor(MIG);
  await recordAgentJobObservation(data, { processInstanceKey: "PI", jobType: key, worker: null, jobKey: "J1", now: "2026-11-22T00:00:00Z" });
  const r = await deliveryNodeSlaCheck(data, { processInstanceKey: "PI", activationJobType: key, jobType: "senior:feature", currentJobKey: "J1", sla: "PT1H", now: "2026-11-22T05:00:00Z" });
  assertEquals(r.expired, false);
});

test("unobserved delivery node job → not expired (activation not provable, nothing is cancelled)", async () => {
  const { data } = memDataFor(MIG);
  const r = await deliveryNodeSlaCheck(data, { processInstanceKey: "PI", activationJobType: key, jobType: "senior:feature", currentJobKey: "J1", sla: "PT1H" });
  assertEquals(r.expired, false);
});

test("activated shortly before the ENTRY deadline → full work budget from activation, then escalate with the facts", async () => {
  const { data } = memDataFor(MIG);
  await recordAgentJobObservation(data, { processInstanceKey: "PI", jobType: key, worker: null, jobKey: "J1", now: "2026-11-22T00:00:00Z" });
  await recordAgentJobObservation(data, { processInstanceKey: "PI", jobType: key, worker: "worker-a-1", jobKey: "J1", now: "2026-11-22T00:59:00Z" });
  // The entry-anchored boundary fires at 01:00 — one minute into the work: must NOT expire.
  const early = await deliveryNodeSlaCheck(data, { processInstanceKey: "PI", activationJobType: key, jobType: "senior:feature", currentJobKey: "J1", sla: "PT1H", now: "2026-11-22T01:00:00Z" });
  assertEquals(early.expired, false);
  const late = await deliveryNodeSlaCheck(data, { processInstanceKey: "PI", activationJobType: key, jobType: "senior:feature", currentJobKey: "J1", sla: "PT1H", now: "2026-11-22T02:00:00Z" });
  assertEquals(late.expired, true);
  assertStringIncludes(late.reason, "worker-a-1");
  assertStringIncludes(late.reason, "2026-11-22T00:59:00Z");
  assertEquals(late.reason.includes("may already exist"), false);
});

test("issue #1016 review: a Retry checked BEFORE the poller observes the new attempt never reads the previous attempt's activation", async () => {
  const { data } = memDataFor(MIG);
  // Attempt J1 activated long ago (its expiry escalated); the retried job J2 is live but not yet polled.
  await recordAgentJobObservation(data, { processInstanceKey: "PI", jobType: key, worker: "old-worker", jobKey: "J1", now: "2026-11-22T00:00:00Z" });
  const r = await deliveryNodeSlaCheck(data, { processInstanceKey: "PI", activationJobType: key, jobType: "senior:feature", currentJobKey: "J2", sla: "PT1H", now: "2026-11-22T05:00:00Z" });
  assertEquals(r.expired, false);
  assertEquals(r.reason.includes("old-worker"), false);
  // Once the poller observes J2 activating, ITS activation (not J1's) drives the budget.
  await recordAgentJobObservation(data, { processInstanceKey: "PI", jobType: key, worker: "new-worker", jobKey: "J2", now: "2026-11-22T05:01:00Z" });
  const within = await deliveryNodeSlaCheck(data, { processInstanceKey: "PI", activationJobType: key, jobType: "senior:feature", currentJobKey: "J2", sla: "PT1H", now: "2026-11-22T05:30:00Z" });
  assertEquals(within.expired, false);
  const over = await deliveryNodeSlaCheck(data, { processInstanceKey: "PI", activationJobType: key, jobType: "senior:feature", currentJobKey: "J2", sla: "PT1H", now: "2026-11-22T06:01:00Z" });
  assertEquals(over.expired, true);
  assertStringIncludes(over.reason, "new-worker");
});

test("issue #1016 review: an unknown current job key (or a keyless ledger row) fails closed — never expired", async () => {
  const { data } = memDataFor(MIG);
  await recordAgentJobObservation(data, { processInstanceKey: "PI", jobType: key, worker: "w", jobKey: "J1", now: "2026-11-22T00:00:00Z" });
  const unknown = await deliveryNodeSlaCheck(data, { processInstanceKey: "PI", activationJobType: key, jobType: "senior:feature", currentJobKey: null, sla: "PT1H", now: "2026-11-22T05:00:00Z" });
  assertEquals(unknown.expired, false);
  const { data: d2 } = memDataFor(MIG);
  await recordAgentJobObservation(d2, { processInstanceKey: "PI", jobType: key, worker: "w", jobKey: null, now: "2026-11-22T00:00:00Z" });
  const keyless = await deliveryNodeSlaCheck(d2, { processInstanceKey: "PI", activationJobType: key, jobType: "senior:feature", currentJobKey: "J1", sla: "PT1H", now: "2026-11-22T05:00:00Z" });
  assertEquals(keyless.expired, false);
});

test("currentWatchedJobKey pins exactly one live job of the watched element, else null", async () => {
  const mk = (jobs: { jobKey: string; elementId?: string }[] | Error) => ({
    searchJobs: async () => {
      if (jobs instanceof Error) throw jobs;
      return jobs.map((j) => ({ type: "senior:feature", state: "CREATED", processInstanceKey: "PI", ...j }));
    },
  });
  assertEquals(await currentWatchedJobKey(mk([{ jobKey: "J2", elementId: "n0_task" }]), "PI", "n0_task"), "J2");
  assertEquals(await currentWatchedJobKey(mk([]), "PI", "n0_task"), null);
  assertEquals(await currentWatchedJobKey(mk([{ jobKey: "A" }, { jobKey: "B" }]), "PI", "n0_task"), null);
  assertEquals(await currentWatchedJobKey(mk([{ jobKey: "X", elementId: "other_task" }]), "PI", "n0_task"), null);
  assertEquals(await currentWatchedJobKey(mk(new Error("down")), "PI", "n0_task"), null);
  assertEquals(await currentWatchedJobKey(mk([{ jobKey: "J2" }]), "", "n0_task"), null);
});

test("issue #1016 review: the SLA check cadence is capped independently of the SLA", () => {
  assertEquals(agentSlaCheckEvery("PT2H"), AGENT_SLA_CHECK_MAX_INTERVAL);
  assertEquals(agentSlaCheckEvery("PT1M"), "PT1M");
  assertEquals(agentSlaCheckEvery(AGENT_SLA_CHECK_MAX_INTERVAL), AGENT_SLA_CHECK_MAX_INTERVAL);
  // Zero-length budgets must never become a zero-delay re-firing cadence.
  for (const zero of ["PT0S", "P0D", "PT0M", "PT0H"]) assertEquals(agentSlaCheckEvery(zero), AGENT_SLA_CHECK_MAX_INTERVAL, zero);
});

test("watchedTaskElement maps the check element to the agent leaf", () => {
  assertEquals(watchedTaskElement("n0_slaChk"), "n0_task");
});

test("poll records delivery-graph agent jobs under a node-qualified key (parallel same-type nodes stay distinct)", async () => {
  const { data } = memDataFor(MIG);
  let calls = 0;
  const items = [
    { type: "senior:feature", processInstanceKey: "PI", processDefinitionId: "delivery-graph-abc", elementId: "n0_task", jobKey: "A", worker: "w1", state: "CREATED" },
    { type: "senior:feature", processInstanceKey: "PI", processDefinitionId: "delivery-graph-abc", elementId: "n1_task", jobKey: "B", state: "CREATED" },
    { type: "senior:feature", processInstanceKey: "PX", processDefinitionId: "other", elementId: "x_task", jobKey: "C", state: "CREATED" },
  ];
  const prev = globalThis.fetch;
  globalThis.fetch = ((_u: string, init?: { body?: string }) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    const out = body.filter?.type ? [] : items;
    calls++;
    return Promise.resolve(new Response(JSON.stringify({ items: out }), { status: 200 }));
  }) as typeof fetch;
  try {
    await pollAgentActivationsImpl(data, "http://engine/v2", {});
  } finally {
    globalThis.fetch = prev;
  }
  assertEquals((await getAgentJobActivation(data, "PI", deliveryNodeActivationJobType("senior:feature", "n0_task")))?.worker, "w1");
  assertEquals((await getAgentJobActivation(data, "PI", deliveryNodeActivationJobType("senior:feature", "n1_task")))?.activated_at, null);
  assertEquals(await getAgentJobActivation(data, "PX", deliveryNodeActivationJobType("senior:feature", "x_task")), undefined);
  // One canonical sweep: a single search, and a fixed-type delivery leaf is NOT also recorded bare.
  assertEquals(calls, 1);
  assertEquals(await getAgentJobActivation(data, "PI", "senior:feature"), undefined);
  // A non-delivery fixed-type job is still recorded under its bare type.
  assertEquals((await getAgentJobActivation(data, "PX", "senior:feature"))?.job_key, "C");
});

test("currentWatchedJobKey still sees a retry-exhausted (FAILED) or ERROR_THROWN attempt", async () => {
  for (const st of ["FAILED", "ERROR_THROWN"]) {
    const eng = {
      searchJobs: async (f: { state?: string }) =>
        f.state === st ? [{ type: "senior:feature", state: st, processInstanceKey: "PI", elementId: "n0_task", jobKey: "J9" }] : [],
    };
    // biome-ignore lint/suspicious/noExplicitAny: minimal engine stub
    assertEquals(await currentWatchedJobKey(eng as any, "PI", "n0_task"), "J9", st);
  }
});

test("issue #1016 review: a retry's live attempt wins over a historical ERROR_THROWN attempt", async () => {
  const byState: Record<string, { jobKey: string }[]> = {
    CREATED: [{ jobKey: "RETRY" }],
    ERROR_THROWN: [{ jobKey: "OLD1" }, { jobKey: "OLD2" }],
  };
  const eng = {
    searchJobs: async (f: { state?: string }) =>
      (byState[f.state ?? ""] ?? []).map((j) => ({ type: "senior:feature", state: f.state, processInstanceKey: "PI", elementId: "n0_task", ...j })),
  };
  // biome-ignore lint/suspicious/noExplicitAny: minimal engine stub
  assertEquals(await currentWatchedJobKey(eng as any, "PI", "n0_task"), "RETRY");
  byState.CREATED = [];
  // Several historical errored attempts and no live one: not pinnable → null (fail closed).
  // biome-ignore lint/suspicious/noExplicitAny: minimal engine stub
  assertEquals(await currentWatchedJobKey(eng as any, "PI", "n0_task"), null);
});

test("an unchanged re-observation does not rewrite the row (no per-pass write churn)", async () => {
  const { data } = memDataFor(MIG);
  await recordAgentJobObservation(data, { processInstanceKey: "PI", jobType: key, worker: null, jobKey: "J1", now: "2026-11-22T00:00:00Z" });
  await recordAgentJobObservation(data, { processInstanceKey: "PI", jobType: key, worker: null, jobKey: "J1", now: "2026-11-22T00:59:00Z" });
  assertEquals((await getAgentJobActivation(data, "PI", key))?.updated_at, "2026-11-22T00:00:00Z");
});

// Issue #1159: the implement-cell's activation-anchored SLA adds a separate, longer queue-starvation limit.
test("#1159: starved + never activated → expired (fails closed); starved + activated within budget → not expired", async () => {
  const { data } = memDataFor(MIG);
  await recordAgentJobObservation(data, { processInstanceKey: "PI", jobType: "senior:feature", worker: null, jobKey: "J1", now: "2026-11-22T00:00:00Z" });
  const starvedQueued = await deliveryNodeSlaCheck(data, { processInstanceKey: "PI", activationJobType: "senior:feature", jobType: "senior:feature", currentJobKey: "J1", sla: "PT2H", starved: true, now: "2026-11-22T04:00:00Z" });
  assertEquals(starvedQueued.expired, true);
  assertStringIncludes(starvedQueued.reason, "No worker was ever observed");
  await recordAgentJobObservation(data, { processInstanceKey: "PI", jobType: "senior:feature", worker: "w1", jobKey: "J1", now: "2026-11-22T03:00:00Z" });
  const starvedRunning = await deliveryNodeSlaCheck(data, { processInstanceKey: "PI", activationJobType: "senior:feature", jobType: "senior:feature", currentJobKey: "J1", sla: "PT2H", starved: true, now: "2026-11-22T04:00:00Z" });
  assertEquals(starvedRunning.expired, false);
});

test("#1159: an unavailable activation ledger never expires on the work budget, but fails closed once starved", async () => {
  const broken = { table: () => { throw new Error("ledger unavailable"); } } as unknown as Parameters<typeof deliveryNodeSlaCheck>[0];
  const input = { processInstanceKey: "PI", activationJobType: "senior:feature", jobType: "senior:feature", currentJobKey: "J1", sla: "PT2H", now: "2026-11-22T04:00:00Z" };
  assertEquals((await deliveryNodeSlaCheck(broken, input)).expired, false);
  const starved = await deliveryNodeSlaCheck(broken, { ...input, starved: true });
  assertEquals(starved.expired, true);
  assertStringIncludes(starved.reason, "no worker-activation was ever recorded");
});

test("#1159: implement-cell's work-SLA check cadence is the shared AGENT_SLA_CHECK_MAX_INTERVAL", async () => {
  const { readFileSync } = await import("node:fs");
  const xml = readFileSync(new URL("../resources/processes/implement-cell.bpmn", import.meta.url), "utf8");
  const m = /<bpmn:timerEventDefinition id="iw_check_ted">\s*<bpmn:timeDuration[^>]*>([^<]*)<\/bpmn:timeDuration>/.exec(xml);
  assertEquals(m?.[1], AGENT_SLA_CHECK_MAX_INTERVAL);
});

// Issue #1814: an agent node's check loop runs in a CHILD `agent-work-sla` instance it CALLS. The check
// must watch the caller's `<el>_task` in the PARENT instance, under the node-qualified ledger key.
test("#1814: a check in a called agent-work-sla child watches the caller's <el>_task in the parent instance", async () => {
  const { data } = memDataFor(MIG);
  await recordAgentJobObservation(data, { processInstanceKey: "PI", jobType: key, worker: "worker-a-1", jobKey: "J1", now: "2026-11-22T00:00:00Z" });
  const jobSearches: { processInstanceKey?: string; elementId?: string }[] = [];
  const engine = {
    searchProcessInstances: async (f: { processInstanceKeys?: string[] }) =>
      f.processInstanceKeys?.[0] === "CHILD" ? [{ processInstanceKey: "CHILD", parentProcessInstanceKey: "PI", state: "ACTIVE" }] : [],
    searchJobs: async (f: { processInstanceKey?: string; elementId?: string; state?: string }) => {
      jobSearches.push(f);
      return f.processInstanceKey === "PI" && f.elementId === "n0_task" && f.state === "CREATED"
        ? [{ jobKey: "J1", elementId: "n0_task", type: "senior:feature", state: "CREATED", processInstanceKey: "PI", worker: "worker-a-1" }]
        : [];
    },
  };
  const app = { engine, data, now: () => Date.parse("2026-11-22T02:00:00Z"), log: { info() {}, warn() {}, error() {}, debug() {} } };
  const job = { processInstanceKey: "CHILD", elementId: "sla-check", variables: { nodeElement: "n0", jobType: "senior:feature", nodeTimeout: "PT1H" } };
  // biome-ignore lint/plugin: minimal job/app doubles for the handler under test
  const out = (await slaCheckHandler(job as never, app as never)) as { agentSlaExpired: boolean };
  assertEquals(out.agentSlaExpired, true);
  assertEquals(jobSearches.every((f) => f.processInstanceKey === "PI" && f.elementId === "n0_task"), true);
  // A child whose caller cannot be resolved fails loudly (retry → incident), never watches a guess.
  await assertRejects(() => callerInstanceKey(engine, "ORPHAN"));
});

test("#891: a fixed-type process without recorded provenance gets its job type's configured ceiling", async () => {
  const { readdirSync } = await import("node:fs");
  const { data } = memDataFor(readdirSync("db/migrations").filter((f) => f.endsWith(".sql")).sort());
  await recordAgentJobObservation(data, { processInstanceKey: "PI", jobType: "senior:retro", worker: "w1", jobKey: "J1", now: "2026-11-22T00:00:00Z" });
  const engine = {
    searchJobs: async (f: { elementId?: string; state?: string }) =>
      f.elementId === "synthesize" && f.state === "CREATED"
        ? [{ jobKey: "J1", elementId: "synthesize", type: "senior:retro", state: "CREATED", processInstanceKey: "PI", worker: "w1" }]
        : [],
    searchVariables: async () => [],
  };
  const app = { engine, data, now: () => Date.parse("2026-11-22T02:30:00Z"), log: { info() {}, warn() {}, error() {}, debug() {} } };
  // retro seeds only `agentSlaTimeout` (the global default), no `agentSlaSource`.
  const job = { processInstanceKey: "PI", elementId: "synthesize-sla-check", variables: { watchedElement: "synthesize", jobType: "senior:retro", nodeTimeout: "PT2H" } };
  const prior = process.env.NANO_PR_AGENT_CEILINGS;
  process.env.NANO_PR_AGENT_CEILINGS = "senior:retro=PT4H";
  try {
    // biome-ignore lint/plugin: minimal job/app doubles for the handler under test
    const out = (await slaCheckHandler(job as never, app as never)) as { agentSlaExpired: boolean };
    assertEquals(out.agentSlaExpired, false, "PT4H configured for senior:retro, 2h30 in");
  } finally {
    if (prior === undefined) delete process.env.NANO_PR_AGENT_CEILINGS;
    else process.env.NANO_PR_AGENT_CEILINGS = prior;
  }
});
