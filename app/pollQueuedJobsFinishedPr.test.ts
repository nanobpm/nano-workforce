// Regression for issue #2089: a PR merged while its `senior:fix-ci` job was still queued. GitHub deleted
// the head branch, so the worker that later leased the job could not provision and raised an incident.
// The poller must take the queued job off the queue by ending the PR loop through the canonical
// terminal-PR retirement. A one-task process stands in for each loop on the real WASM engine: the pass
// reads only the job queue and the PR row.
import { afterEach, test } from "node:test";
import { emptySearchPageInfo } from "@nanobpm/urban";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { assertEquals } from "#test-assert";
import { memOpen, memTable } from "../test/serviceHarness.ts";
import { withTrackingViews } from "../test/trackingViews.ts";
import { pollIncidentsImpl, pollQueuedJobsOfFinishedPrs } from "./activationPasses.ts";

const REPO = "owner/repo";
const NUMBER = 2089;

const model = (jobType: string) => `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="d" targetNamespace="t">
  <bpmn:process id="loop" isExecutable="true">
    <bpmn:startEvent id="s"><bpmn:outgoing>a</bpmn:outgoing></bpmn:startEvent>
    <bpmn:serviceTask id="agent">
      <bpmn:extensionElements><zeebe:taskDefinition type="${jobType}" /></bpmn:extensionElements>
      <bpmn:incoming>a</bpmn:incoming><bpmn:outgoing>b</bpmn:outgoing>
    </bpmn:serviceTask>
    <bpmn:endEvent id="e"><bpmn:incoming>b</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="a" sourceRef="s" targetRef="agent" />
    <bpmn:sequenceFlow id="b" sourceRef="agent" targetRef="e" />
  </bpmn:process>
</bpmn:definitions>`;

const engines: WasmEngineClient[] = [];
afterEach(async () => {
  await Promise.all(engines.splice(0).map((e) => e.close()));
});

async function run(jobType: string, prState: { merged: boolean; state: string } | null, opts: { leased?: boolean; unreadableQueue?: boolean; status?: string; duringPrRead?: "lease" | "queue-unreadable"; mergedAt?: string; jobFails?: boolean } = {}) {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "loop.bpmn", content: model(jobType), contentType: "text/xml" }]);
  const { processInstanceKey } = await engine.createInstance({ processDefinitionId: "loop", awaitCompletion: false, variables: {} });
  let leased: ReturnType<typeof engine.leaseJobs> = [];
  const lease = () => {
    leased = engine.leaseJobs(jobType);
    assertEquals(leased.length, 1);
  };
  if (opts.leased) lease();
  if (opts.unreadableQueue) engine.searchJobsPage = () => Promise.reject(new Error("engine unavailable"));
  const row: any = { pr_key: `${REPO}#${NUMBER}`, repo: REPO, number: NUMBER, status: opts.status ?? "merging", process_key: String(processInstanceKey), updated_at: "t0", merged_at: opts.mergedAt ?? null };
  const stores: Record<string, { rows: any[]; key: string }> = {
    pull_requests: { rows: [row], key: "pr_key" },
    merges: { rows: [], key: "id" },
    plan_tasks: { rows: [], key: "id" },
  };
  const data = {
    table: withTrackingViews((name: string, key = "") => {
      stores[name] ??= { rows: [], key };
      return memTable(stores[name].rows, stores[name].key);
    }),
    open: () => memOpen(stores),
  } as any;
  const prevFetch = globalThis.fetch;
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  let prReads = 0;
  globalThis.fetch = ((url: string | URL | Request) => {
    if (!String(url).endsWith(`/pulls/${NUMBER}`)) return Promise.resolve(new Response("{}", { status: 404 }));
    prReads++;
    if (prReads === 1 && opts.duringPrRead === "lease") {
      lease();
      // The engine's REST API reports a leased job as CREATED with a `worker`; the WASM engine as ACTIVATED.
      engine.searchJobsPage = async () => ({ items: (await engine.searchJobs({})).map((j) => ({ ...j, state: "CREATED" as const, worker: "w1" })), page: emptySearchPageInfo() });
    }
    if (prReads === 1 && opts.duringPrRead === "queue-unreadable") engine.searchJobsPage = () => Promise.reject(new Error("engine unavailable"));
    const body = prState ? { ...prState, merged_at: prState.merged ? "2026-12-30T00:00:00Z" : null, mergeable_state: "clean", head: { sha: "abc" } } : {};
    return Promise.resolve(new Response(JSON.stringify(body), { status: prState ? 200 : 502 }));
  }) as typeof fetch;
  try {
    await pollQueuedJobsOfFinishedPrs(data, engine, "t");
    if (opts.jobFails) {
      // The worker cannot clone the deleted branch, and the next incident pass sees the failure.
      for (const job of leased) await engine.failLeasedJob(job, 0, "Remote branch not found");
      // The engine's REST API links the incident to its job, which stays searchable as FAILED; the WASM engine does neither.
      const jobKey = leased[0]?.jobKey ?? "";
      const page = engine.searchIncidentsPage.bind(engine);
      engine.searchIncidentsPage = async (q) => { const r = await page(q); return { ...r, items: r.items.map((i) => ({ ...i, jobKey })) }; };
      engine.searchJobs = async (f) => (f?.jobKey === jobKey ? [{ jobKey, type: jobType, state: "FAILED", processInstanceKey: String(processInstanceKey) }] : []);
      assertEquals((await engine.searchIncidents({ state: "ACTIVE" })).length, 1);
      await pollIncidentsImpl(data, "http://engine/v2", {}, { engine, token: "t" });
    }
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode !== undefined) process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
    else delete process.env["NANO_PR_GITHUB_TRANSPORT"];
  }
  const [instance] = await engine.searchProcessInstances({ processInstanceKeys: [String(processInstanceKey)] });
  return {
    row,
    prReads,
    merges: stores.merges.rows,
    /** What a worker polling the queue after the pass would receive. */
    leasable: engine.leaseJobs(jobType).length,
    cancelled: instance?.state === "TERMINATED",
    incidents: (await engine.searchIncidents({})).length,
  };
}

for (const jobType of ["senior:fix-ci", "senior:rebase", "senior:pr-review"]) {
  test(`#2089: merging the PR while ${jobType} is queued takes the job off the queue and leaves no incident`, async () => {
    const r = await run(jobType, { merged: true, state: "closed" });
    assertEquals(r.leasable, 0);
    assertEquals(r.incidents, 0);
    assertEquals(r.row.status, "merged");
  });
}

test("#2089: closing the PR unmerged while fix-ci is queued cancels the job and abandons the PR", async () => {
  const r = await run("senior:fix-ci", { merged: false, state: "closed" });
  assertEquals(r.leasable, 0);
  assertEquals(r.incidents, 0);
  assertEquals(r.merges.some((m) => m.outcome === "abandoned" && m.method === "pr-closed"), true);
});

test("#2089: an OPEN PR's queued job stays queued", async () => {
  const r = await run("senior:fix-ci", { merged: false, state: "open" });
  assertEquals(r.leasable, 1);
  assertEquals(r.row.status, "merging");
});

test("#2089: an unreadable PR state cancels nothing", async () => {
  const r = await run("senior:fix-ci", null);
  assertEquals(r.leasable, 1);
  assertEquals(r.row.status, "merging");
});

test("#2089: an unreadable job queue cancels nothing", async () => {
  const r = await run("senior:fix-ci", { merged: true, state: "closed" }, { unreadableQueue: true });
  assertEquals(r.leasable, 1);
  assertEquals(r.row.status, "merging");
});

test("#2089: a job a worker already leased is left to finish, and costs no PR read", async () => {
  const r = await run("senior:fix-ci", { merged: true, state: "closed" }, { leased: true });
  assertEquals(r.row.status, "merging");
  assertEquals(r.prReads, 0);
});

test("#2089: a queued non-agent job (e.g. mark-merged) is not a reason to end the loop", async () => {
  const r = await run("pr.mark-merged", { merged: true, state: "closed" });
  assertEquals(r.leasable, 1);
  assertEquals(r.row.status, "merging");
});

for (const [name, prState] of [
  ["merged", { merged: true, state: "closed" }],
  ["closed", { merged: false, state: "closed" }],
] as const) {
  test(`#2089: a job leased while its ${name} PR is being read keeps running`, async () => {
    const r = await run("senior:fix-ci", prState, { duringPrRead: "lease" });
    assertEquals(r.prReads > 0, true);
    assertEquals(r.cancelled, false);
    assertEquals(r.row.status, "merging");
    assertEquals(r.row.termination_reason, undefined);
  });
}

test("#2089: a queue that becomes unreadable before the cancel cancels nothing", async () => {
  const r = await run("senior:fix-ci", { merged: true, state: "closed" }, { duringPrRead: "queue-unreadable" });
  assertEquals(r.leasable, 1);
  assertEquals(r.row.status, "merging");
});

for (const [status, prState] of [
  ["abandoned", { merged: false, state: "closed" }],
  ["merged", { merged: true, state: "closed" }],
  ["converged", { merged: true, state: "closed" }],
] as const) {
  test(`#2089: a queued job is cancelled although its PR row already reads ${status}`, async () => {
    const r = await run("senior:fix-ci", prState, { status, mergedAt: status === "merged" ? "2026-12-30T00:00:00Z" : undefined });
    assertEquals(r.leasable, 0);
    assertEquals(r.incidents, 0);
    assertEquals(r.row.status, prState.merged ? "merged" : "abandoned");
    if (status === "merged") assertEquals(r.row.merged_at, "2026-12-30T00:00:00Z");
  });
}

for (const [status, prState] of [
  ["abandoned", { merged: false, state: "closed" }],
  ["merged", { merged: true, state: "closed" }],
  ["converged", { merged: true, state: "closed" }],
] as const) {
  test(`#2089: a job of a PR row reading ${status}, leased during the PR read, is retired once it fails to provision`, async () => {
    const r = await run("senior:fix-ci", prState, { status, duringPrRead: "lease", jobFails: true });
    assertEquals(r.cancelled, true);
    assertEquals(r.incidents, 0);
    assertEquals(r.row.status, prState.merged ? "merged" : "abandoned");
  });
}

test("#2089: a settled PR row's incident on a host job is not retired", async () => {
  const r = await run("pr.mark-merged", { merged: true, state: "closed" }, { status: "merged", leased: true, jobFails: true });
  assertEquals(r.incidents, 1);
  assertEquals(r.prReads, 0);
});
