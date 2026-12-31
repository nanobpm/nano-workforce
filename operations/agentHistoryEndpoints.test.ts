// Testkit-boot read-back tests for the engine agent-history endpoints (issue #745/#747):
//   GET /agentic/agent-instances                          → listAgentInstances
//   GET /agentic/agent-instances/{agentInstanceKey}/history → getAgentInstanceHistory
//
// These drive the REAL door through `bootPreMigrated`'s api driver against the testkit's `EngineClient`,
// which runs the `@nanobpm/engine-wasm/readmodel` engine: agent instances and history are recorded and
// searched by the same pipeline the gateway serves. The read-back test runs one of the app's own
// `agentType="external"` tasks to completion; an engine with nothing recorded reads as absence (200, empty).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import type { AppApi } from "@nanobpm/urban";
import { assert, assertEquals } from "#test-assert";
import { type TestApp } from "@nanobpm/urban-testkit";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { AGENT_INSTANCES_MAX_ELEMENT_KEYS, type AgentHistoryReader, workerElementInstanceKeys } from "../app/agentic/agent-history.ts";
import { AgenticCorrelationStore } from "../app/agentic/correlation-store.ts";
import { currentRelayService, type RelayService, setCurrentRelayService } from "../app/agentic/families/relay.family.ts";
import { agentHistoryView, agentSessionsView } from "../app/agentic/cockpit/agent-history-view.ts";
import { noopLog } from "../test/log.ts";
import type { AgentHistory, AgentInstanceList } from "../nano-generated/api-io.d.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");

async function withApp(fn: (app: TestApp) => Promise<void>): Promise<void> {
  const dir = testTmpDir("nwf-agenthist-");
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    await fn(app);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("listAgentInstances: read-as-absence → 200 with an empty instance list", async () => {
  await withApp(async (app) => {
    const res = await app.api.call<AgentInstanceList>("listAgentInstances", {});
    assertEquals(res.status, 200);
    assertEquals(res.body.page.totalItems, 0);
    assertEquals(res.body.items.length, 0);
  });
});

test("getAgentInstanceHistory: an unknown key → 200 with an empty history (read-as-absence)", async () => {
  await withApp(async (app) => {
    const res = await app.api.call<AgentHistory>("getAgentInstanceHistory", {
      params: { agentInstanceKey: "2251799813685999" },
    });
    assertEquals(res.status, 200);
    assertEquals(res.body.agentInstanceKey, "2251799813685999");
    assertEquals(res.body.page.totalItems, 0);
    assertEquals(res.body.items.length, 0);
  });
});

test("a completed external agent job reads back per turn, with metrics, keyed by engine keys (#747)", async () => {
  await withApp(async (app) => {
    app.mockWorker("pr.issue-labelling-collect").completeWith({ candidateCount: 1, candidates: ["{}"], agentSlaTimeout: "PT1H" });
    app.mockWorker("pr.issue-labelling-apply").completeWith({ appliedCount: 0, escalatedCount: 0, rejectedCount: 0 });
    const { processInstanceKey } = await app.engine.createInstance({ processDefinitionId: "issue-labelling" });
    await app.settle();

    // The worker harness's side of the contract: lease the job, record its turns, complete it.
    const job = app.engine.leaseJobs("senior:issue-labelling", 10).find((j) => j.processInstanceKey === processInstanceKey);
    assert(job, "the external agent task emitted a leasable job");
    const { elementInstanceKey, jobKey, jobLeaseToken } = job;
    const attempt = { elementInstanceKey, jobKey, jobLeaseToken };
    const text = (t: string) => [{ contentType: "TEXT", text: t }];
    const created = app.engine.createAgentInstance({
      ...attempt,
      history: [
        { historyItemId: "h1", loopIteration: 1, role: "CONFIGURATION", producedAt: "2026-01-01T00:00:00Z", content: [], model: "m", provider: "p", systemPrompt: text("sys") },
        { historyItemId: "h2", loopIteration: 1, role: "USER", producedAt: "2026-01-01T00:00:01Z", content: text("label these") },
      ],
    });
    const agentInstanceKey = String(created["agentInstanceKey"]);
    app.engine.updateAgentInstance(agentInstanceKey, {
      ...attempt,
      history: [
        {
          historyItemId: "h3",
          loopIteration: 1,
          role: "ASSISTANT",
          producedAt: "2026-01-01T00:00:02Z",
          content: text("reading"),
          toolCalls: [{ toolCallId: "t1", toolName: "grep", elementId: null, arguments: { q: "bug" } }],
          metrics: { inputTokens: 100, outputTokens: 20, durationMs: 1500 },
        },
        { historyItemId: "h4", loopIteration: 1, role: "TOOL_RESULT", producedAt: "2026-01-01T00:00:03Z", content: text("found"), toolCalls: [{ toolCallId: "t1", toolName: "grep", elementId: null, arguments: null }] },
        { historyItemId: "h5", loopIteration: 2, role: "ASSISTANT", producedAt: "2026-01-01T00:00:04Z", content: text("done"), metrics: { inputTokens: 50, outputTokens: 5, durationMs: 500 } },
      ],
    });
    await app.engine.completeLeasedJob(job, { proposals: "[]" });
    await app.settle();

    const list = await app.api.call<AgentInstanceList>("listAgentInstances", { query: { processInstanceKey } });
    assertEquals(list.status, 200);
    assertEquals(
      list.body.items.map((i) => [i.agentInstanceKey, i.processInstanceKey, i.elementId, i.elementInstanceKeys]),
      [[agentInstanceKey, processInstanceKey, "triage-agent", [elementInstanceKey]]],
    );
    assertEquals(agentSessionsView(list.body).sessions[0]?.agentInstanceKey, agentInstanceKey);

    const read = await app.api.call<AgentHistory>("getAgentInstanceHistory", { params: { agentInstanceKey }, query: { elementInstanceKey } });
    assertEquals(read.status, 200);
    assertEquals(
      read.body.items.map((r) => [r.loopIteration, r.role, r.commitStatus, r.jobKey, r.metrics?.inputTokens, r.metrics?.outputTokens, r.metrics?.durationMs]),
      [
        [1, "CONFIGURATION", "COMMITTED", jobKey, undefined, undefined, undefined],
        [1, "USER", "COMMITTED", jobKey, undefined, undefined, undefined],
        [1, "ASSISTANT", "COMMITTED", jobKey, 100, 20, 1500],
        [1, "TOOL_RESULT", "COMMITTED", jobKey, undefined, undefined, undefined],
        [2, "ASSISTANT", "COMMITTED", jobKey, 50, 5, 500],
      ],
    );
    assertEquals(read.body.items[2]?.toolCalls, [{ toolCallId: "t1", toolName: "grep", arguments: { q: "bug" } }]);
    assertEquals(read.body.instance?.status, "COMPLETED");

    // The Cockpit's settled view renders those turns.
    const view = agentHistoryView(read.body);
    assertEquals(
      view.turns.map((turn) => [turn.role, turn.text, turn.metrics]),
      [
        ["CONFIGURATION", "", undefined],
        ["USER", "label these", undefined],
        ["ASSISTANT", "reading", "100 in \u00b7 20 out \u00b7 1.5s"],
        ["TOOL_RESULT", "found", undefined],
        ["ASSISTANT", "done", "50 in \u00b7 5 out \u00b7 500ms"],
      ],
    );
    assertEquals(view.instance?.metrics, "150 in \u00b7 25 out \u00b7 2 calls \u00b7 1 tools");
  });
});

test("listAgentInstances: `instance` returns only the runs that worker's attributed jobs own (#755)", async () => {
  const db = new DatabaseSync(":memory:");
  const store = new AgenticCorrelationStore({
    exec: (sql) => db.exec(sql),
    run: (sql, params = []) => db.prepare(sql).run(...(params as SQLInputValue[])) as { changes: number; lastInsertRowid: number | bigint },
    all: <T,>(sql: string, params: unknown[] = []) => db.prepare(sql).all(...(params as SQLInputValue[])) as T[],
  });
  const prev = currentRelayService();
  try {
    await withApp(async (app) => {
      setCurrentRelayService({ correlationStore: store } as unknown as RelayService);
      app.mockWorker("pr.issue-labelling-collect").completeWith({ candidateCount: 1, candidates: ["{}"], agentSlaTimeout: "PT1H" });
      await app.engine.createInstance({ processDefinitionId: "issue-labelling" });
      await app.engine.createInstance({ processDefinitionId: "issue-labelling" });
      await app.settle();
      const jobs = app.engine.leaseJobs("senior:issue-labelling", 10);
      assertEquals(jobs.length, 2);
      const runs = jobs.map((job, i) => {
        const { elementInstanceKey, jobKey, jobLeaseToken } = job;
        store.record({
          jobKey,
          stream: `worker-${i}/${jobKey}`,
          instance: `worker-${i}`,
          completedAt: "2026-01-01T00:00:00Z",
          elementInstanceKey,
        });
        const created = app.engine.createAgentInstance({
          elementInstanceKey,
          jobKey,
          jobLeaseToken,
          history: [
            { historyItemId: `h${i}`, loopIteration: 1, role: "CONFIGURATION", producedAt: "2026-01-01T00:00:00Z", content: [], model: "m", provider: "p", systemPrompt: [{ contentType: "TEXT", text: "sys" }] },
          ],
        });
        return String(created["agentInstanceKey"]);
      });
      const keysFor = async (query: Record<string, string>) => {
        const res = await app.api.call<AgentInstanceList>("listAgentInstances", { query });
        assertEquals(res.status, 200);
        return res.body.items.map((i) => i.agentInstanceKey);
      };
      assertEquals(await keysFor({ instance: "worker-0" }), [runs[0]]);
      assertEquals(await keysFor({ instance: "worker-1" }), [runs[1]]);
      assertEquals(await keysFor({ instance: "never-seen" }), [], "an unknown worker reads as absence, never as the full list");
      assertEquals((await keysFor({})).length, 2);
    });
  } finally {
    setCurrentRelayService(prev);
    db.close();
  }
});

test("workerElementInstanceKeys: distinct, bounded, skips unplaced rows, and is empty without a store", () => {
  const rows = [{ elementInstanceKey: "a" }, {}, { elementInstanceKey: "a" }, { elementInstanceKey: "b" }];
  assertEquals(workerElementInstanceKeys({ byInstance: () => rows }, "w"), ["a", "b"]);
  const many = Array.from({ length: AGENT_INSTANCES_MAX_ELEMENT_KEYS + 5 }, (_, i) => ({ elementInstanceKey: String(i) }));
  assertEquals(workerElementInstanceKeys({ byInstance: () => many }, "w").length, AGENT_INSTANCES_MAX_ELEMENT_KEYS);
  assertEquals(workerElementInstanceKeys(undefined, "w"), []);
});

// Shared-secret guard regression coverage. Both endpoints implement the same optional guard the other
// agentic reads pin (x-hook-secret when NANO_PR_WEBHOOK_SECRET is set; unset -> open). `SECRET` is
// captured at module load, so set the env and re-import with a cache-buster to re-capture it, exactly
// as the sibling operation guard tests do. A lightweight stub engine (read-as-absence) is enough for
// the authorised path — the point is to pin 401-without-header / non-401-with-header, so a future
// refactor can't silently invert the condition or rename the header.
const stubEngine: AgentHistoryReader = {
  searchAgentInstancesPage: async () => ({ items: [], page: { totalItems: 0 } }),
  searchAgentInstanceHistoryPage: async () => ({ items: [], page: {} }),
  getAgentInstance: async () => null,
};
const guardApp = { log: noopLog(), engine: stubEngine } as unknown as AppApi;

function guardInput(headers: Record<string, string>, params: Record<string, string> = {}) {
  return {
    req: { method: "GET", headers: new Headers(headers), text: async () => "" } as never,
    params,
    query: {},
    body: undefined,
  };
}

test("listAgentInstances: shared-secret guard rejects a missing/invalid secret, admits the correct one", async () => {
  const prev = process.env["NANO_PR_WEBHOOK_SECRET"];
  process.env["NANO_PR_WEBHOOK_SECRET"] = "s3cr3t";
  try {
    const mod = await import(`./listAgentInstances.ts?guard=${Date.now()}`);
    const handler = mod.default as (i: ReturnType<typeof guardInput>, app: AppApi) => Promise<{ status: number }>;
    assertEquals((await handler(guardInput({}), guardApp)).status, 401);
    assertEquals((await handler(guardInput({ "x-hook-secret": "wrong" }), guardApp)).status, 401);
    assertEquals((await handler(guardInput({ "x-hook-secret": "s3cr3t" }), guardApp)).status, 200);
  } finally {
    if (prev === undefined) delete process.env["NANO_PR_WEBHOOK_SECRET"];
    else process.env["NANO_PR_WEBHOOK_SECRET"] = prev;
  }
});

test("getAgentInstanceHistory: shared-secret guard rejects a missing/invalid secret, admits the correct one", async () => {
  const prev = process.env["NANO_PR_WEBHOOK_SECRET"];
  process.env["NANO_PR_WEBHOOK_SECRET"] = "s3cr3t";
  try {
    const mod = await import(`./getAgentInstanceHistory.ts?guard=${Date.now()}`);
    const handler = mod.default as (i: ReturnType<typeof guardInput>, app: AppApi) => Promise<{ status: number }>;
    const params = { agentInstanceKey: "ai-1" };
    assertEquals((await handler(guardInput({}, params), guardApp)).status, 401);
    assertEquals((await handler(guardInput({ "x-hook-secret": "wrong" }, params), guardApp)).status, 401);
    assertEquals((await handler(guardInput({ "x-hook-secret": "s3cr3t" }, params), guardApp)).status, 200);
  } finally {
    if (prev === undefined) delete process.env["NANO_PR_WEBHOOK_SECRET"];
    else process.env["NANO_PR_WEBHOOK_SECRET"] = prev;
  }
});
