// Issue #879: `pollAgentActivationsImpl` must persist, for every bounded agent job type, whether a
// worker ever leased the job — keyed by (processInstanceKey, jobType) — so a later SLA escalation can
// tell a never-activated (queue-starved) job from an activated one even after the boundary cancels it.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { getAgentJobActivation } from "./agentActivationLedger.ts";
import { pollAgentActivationsImpl } from "./activationPasses.ts";
import { memDataFor } from "../test/worldDb.ts";

// biome-ignore lint/suspicious/noExplicitAny: test stub over the engine job-search wire shape.
type JobItem = any;

function jobsFetch(items: JobItem[], opts: { ignoreTypeFilter?: boolean } = {}) {
  return (_url: string, init?: { body?: string }) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    const t = body.filter?.type;
    const wanted: string[] | null = Array.isArray(t?.$in) ? t.$in : typeof t === "string" ? [t] : null;
    const matched = opts.ignoreTypeFilter || wanted == null ? items : items.filter((j) => wanted.includes(j.type ?? ""));
    // Honour the `page: { from, limit }` paging contract so a pagination regression can observe
    // whether the poller actually advances past the first page.
    const from = typeof body.page?.from === "number" ? body.page.from : 0;
    const limit = typeof body.page?.limit === "number" ? body.page.limit : matched.length;
    const out = matched.slice(from, from + limit);
    return Promise.resolve(
      new Response(JSON.stringify({ items: out }), { status: 200, headers: { "content-type": "application/json" } }),
    );
  };
}

const headers = { "content-type": "application/json" };

test("poll records a queued (unleased) agent job as not-yet-activated", async () => {
  const { data } = memDataFor(["119_agent_job_activations.sql", "173_capacity_samples.sql"]);
  const prev = globalThis.fetch;
  globalThis.fetch = jobsFetch([
    { type: "senior:feature", processInstanceKey: "PI-10", state: "CREATED" },
  ]) as typeof fetch;
  try {
    await pollAgentActivationsImpl(data, "http://engine/v2", headers);
  } finally {
    globalThis.fetch = prev;
  }
  const row = await getAgentJobActivation(data, "PI-10", "senior:feature");
  assertEquals(row?.activated_at, null);
  assertEquals(row?.worker, null);
});

test("poll records an activation when a leasing worker appears, across passes", async () => {
  const { data } = memDataFor(["119_agent_job_activations.sql", "173_capacity_samples.sql"]);
  const prev = globalThis.fetch;
  try {
    globalThis.fetch = jobsFetch([
      { type: "senior:trial-merge", processInstanceKey: "PI-11", state: "CREATED" },
    ]) as typeof fetch;
    await pollAgentActivationsImpl(data, "http://engine/v2", headers);
    assertEquals((await getAgentJobActivation(data, "PI-11", "senior:trial-merge"))?.activated_at, null);

    globalThis.fetch = jobsFetch([
      { type: "senior:trial-merge", processInstanceKey: "PI-11", worker: "agent-m", deadline: "2024-01-01T00:15:00Z", state: "CREATED" },
    ]) as typeof fetch;
    await pollAgentActivationsImpl(data, "http://engine/v2", headers);
    const row = await getAgentJobActivation(data, "PI-11", "senior:trial-merge");
    assertEquals(row?.worker, "agent-m");
    assertEquals(typeof row?.activated_at === "string", true);
  } finally {
    globalThis.fetch = prev;
  }
});

test("poll defensively excludes a non-agent job even if the wire $in filter is ignored", async () => {
  const { data } = memDataFor(["119_agent_job_activations.sql", "173_capacity_samples.sql"]);
  const prev = globalThis.fetch;
  globalThis.fetch = jobsFetch(
    [{ type: "pr.capture-head", processInstanceKey: "PI-12", worker: "host-internal", state: "CREATED" }],
    { ignoreTypeFilter: true },
  ) as typeof fetch;
  try {
    await pollAgentActivationsImpl(data, "http://engine/v2", headers);
  } finally {
    globalThis.fetch = prev;
  }
  assertEquals(await getAgentJobActivation(data, "PI-12", "pr.capture-head"), undefined);
});

test("poll skips an item with no process instance to key on", async () => {
  const { data } = memDataFor(["119_agent_job_activations.sql", "173_capacity_samples.sql"]);
  const prev = globalThis.fetch;
  globalThis.fetch = jobsFetch([{ type: "senior:feature", state: "CREATED" }]) as typeof fetch;
  try {
    await pollAgentActivationsImpl(data, "http://engine/v2", headers);
  } finally {
    globalThis.fetch = prev;
  }
  assertEquals(await getAgentJobActivation(data, "", "senior:feature"), undefined);
});

test("poll leaves the ledger untouched when the engine search fails", async () => {
  const { data } = memDataFor(["119_agent_job_activations.sql", "173_capacity_samples.sql"]);
  const prev = globalThis.fetch;
  globalThis.fetch = (() =>
    Promise.resolve(new Response("boom", { status: 500 }))) as typeof fetch;
  try {
    await pollAgentActivationsImpl(data, "http://engine/v2", headers);
  } finally {
    globalThis.fetch = prev;
  }
  assertEquals(await getAgentJobActivation(data, "PI-13", "senior:feature"), undefined);
});

test("poll records the merge-loop bounded agent jobs (senior:fix-ci, senior:rebase)", async () => {
  // Regression for the #881 adversarial finding: merge-loop.bpmn arms an interrupting SLA boundary
  // on its fix-ci and rebase agent tasks and routes the escalation through agentSlaEscalationQuestion
  // — but if AGENT_SLA_JOB_TYPES omits those job types the poller never observes them and every such
  // escalation degrades to "activation unknown" instead of the never-started/hung distinction.
  const { data } = memDataFor(["119_agent_job_activations.sql", "173_capacity_samples.sql"]);
  const prev = globalThis.fetch;
  globalThis.fetch = jobsFetch([
    { type: "senior:fix-ci", processInstanceKey: "PI-20", state: "CREATED" },
    { type: "senior:rebase", processInstanceKey: "PI-20", worker: "agent-r", deadline: "2024-01-01T00:15:00Z", state: "CREATED" },
  ]) as typeof fetch;
  try {
    await pollAgentActivationsImpl(data, "http://engine/v2", headers);
  } finally {
    globalThis.fetch = prev;
  }
  const fixCi = await getAgentJobActivation(data, "PI-20", "senior:fix-ci");
  assertEquals(fixCi?.activated_at, null);
  const rebase = await getAgentJobActivation(data, "PI-20", "senior:rebase");
  assertEquals(rebase?.worker, "agent-r");
  assertEquals(typeof rebase?.activated_at === "string", true);
});

test("poll records jobs BEYOND the first page (pagination)", async () => {
  // Issue #881 review: a single first-page read lets long-lived jobs occupy the page every pass while
  // later jobs time out with no activation recorded. 450 queued jobs > one 200-item page must all land.
  const { data } = memDataFor(["119_agent_job_activations.sql", "173_capacity_samples.sql"]);
  const many: JobItem[] = Array.from({ length: 450 }, (_v, i) => ({
    type: "senior:feature",
    processInstanceKey: `PI-${i}`,
    jobKey: `J-${i}`,
    state: "CREATED",
  }));
  const prev = globalThis.fetch;
  globalThis.fetch = jobsFetch(many) as typeof fetch;
  try {
    await pollAgentActivationsImpl(data, "http://engine/v2", headers);
  } finally {
    globalThis.fetch = prev;
  }
  // A job on the first page, one straddling the page boundary, and the very last job are all recorded.
  assertEquals((await getAgentJobActivation(data, "PI-0", "senior:feature"))?.first_seen_at != null, true);
  assertEquals((await getAgentJobActivation(data, "PI-200", "senior:feature"))?.first_seen_at != null, true);
  assertEquals((await getAgentJobActivation(data, "PI-449", "senior:feature"))?.first_seen_at != null, true);
});

test("poll resets the ledger to a retry (new jobKey) so an earlier attempt's activation is not replayed", async () => {
  // Issue #881 review: a retrying agent task reuses (instance, jobType); a new engine jobKey is a new
  // attempt and must reset the activation the recorder reads.
  const { data } = memDataFor(["119_agent_job_activations.sql", "173_capacity_samples.sql"]);
  const prev = globalThis.fetch;
  try {
    globalThis.fetch = jobsFetch([
      { type: "senior:feature", processInstanceKey: "PI-30", jobKey: "A1", worker: "agent-a", deadline: "2024-01-01T00:15:00Z", state: "CREATED" },
    ]) as typeof fetch;
    await pollAgentActivationsImpl(data, "http://engine/v2", headers);
    assertEquals((await getAgentJobActivation(data, "PI-30", "senior:feature"))?.worker, "agent-a");

    // The retry is a different jobKey, still queued → the recorder must see never-activated, not agent-a.
    globalThis.fetch = jobsFetch([
      { type: "senior:feature", processInstanceKey: "PI-30", jobKey: "A2", state: "CREATED" },
    ]) as typeof fetch;
    await pollAgentActivationsImpl(data, "http://engine/v2", headers);
    const row = await getAgentJobActivation(data, "PI-30", "senior:feature");
    assertEquals(row?.activated_at, null);
    assertEquals(row?.worker, null);
    assertEquals(row?.job_key, "A2");
  } finally {
    globalThis.fetch = prev;
  }
});
