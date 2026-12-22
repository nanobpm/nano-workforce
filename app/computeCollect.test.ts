// Issue #1555: the compute-usage projection is resumable and idempotent. Synthetic, wire-shaped
// history fixtures prove duplicate reads, restarts, failed transactions, budget exhaustion, equal
// timestamps, PENDING → DISCARDED/COMMITTED transitions and reused call ids neither skip nor
// double-charge work.
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { AgentHistoryRecord, AgentInstanceSummary, SqliteDb } from "@nanobpm/urban";
import { assert, assertEquals } from "#test-assert";
import { applyMigrationSet, readMigrationSetFromDisk } from "../test/migrations.ts";
import { type ComputeEngine, collectComputeUsage, activationKey, compareHistoryKeys, computeCollectEnabled, errCode } from "./computeCollect.ts";

const MIGRATIONS = new Set(["230_compute_usage.sql", "276_compute_usage_memory_sample.sql", "288_compute_collect_runs_first_seen.sql"]);

function freshDb(failOn?: { pattern: RegExp; times: number }): { db: SqliteDb; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  const files = readMigrationSetFromDisk().filter((f) => MIGRATIONS.has(f.name));
  applyMigrationSet(raw, files);
  type P = (string | number | null)[];
  const db = {
    exec: (sql: string) => raw.exec(sql),
    run: (sql: string, p: unknown[] = []) => {
      if (failOn && failOn.times > 0 && failOn.pattern.test(sql)) {
        failOn.times -= 1;
        throw new Error("injected write failure");
      }
      return raw.prepare(sql).run(...(p as P));
    },
    all: (sql: string, p: unknown[] = []) => raw.prepare(sql).all(...(p as P)),
    close: () => raw.close(),
  };
  return { db: db as unknown as SqliteDb, raw };
}

const RES = (cpu: number) => ({ kind: "nano.toolResources.v1", wallUs: 1000, userUs: cpu, systemUs: 0, maxRssBytes: 4096 });

function call(agent: string, key: string, callId: string, command: string, lease = "L1", status = "COMMITTED"): AgentHistoryRecord {
  return {
    historyItemKey: key,
    agentInstanceKey: agent,
    loopIteration: 1,
    role: "ASSISTANT",
    content: [],
    toolCalls: [{ toolCallId: callId, toolName: "Bash", arguments: { command } }],
    commitStatus: status,
    jobKey: "J1",
    jobLeaseToken: lease,
    producedAt: "2026-12-20T00:00:00.000Z",
  };
}

function result(agent: string, key: string, callId: string, cpu: number | null, lease = "L1", status = "COMMITTED"): AgentHistoryRecord {
  return {
    historyItemKey: key,
    agentInstanceKey: agent,
    loopIteration: 1,
    role: "TOOL_RESULT",
    content: [{ contentType: "TEXT", text: "secret-output /home/user/path" }, ...(cpu === null ? [] : [{ contentType: "OBJECT", object: RES(cpu) }])],
    toolCalls: [{ toolCallId: callId, toolName: "Bash", arguments: {} }],
    commitStatus: status,
    jobKey: "J1",
    jobLeaseToken: lease,
    // Equal producedAt timestamps on purpose — the cursor, not the clock, orders reads.
    producedAt: "2026-12-20T00:00:00.000Z",
  } as unknown as AgentHistoryRecord;
}

/** A scripted engine: instances + per-instance history, paged by an index cursor. */
function fakeEngine(state: { instances: AgentInstanceSummary[]; history: Map<string, AgentHistoryRecord[]>; failHistory?: number }) {
  const calls = { history: 0, listing: 0 };
  const engine: ComputeEngine = {
    searchAgentInstancesPage: async (q) => {
      calls.listing += 1;
      const f = (q?.filter ?? {}) as { lastUpdatedDate?: { $gt: string; $lte: string } };
      const rows = state.instances
        .filter((r) => {
          const t = Date.parse(r.lastUpdatedDate ?? "");
          return !f.lastUpdatedDate || (t > Date.parse(f.lastUpdatedDate.$gt) && t <= Date.parse(f.lastUpdatedDate.$lte));
        })
        .sort((x, y) => Date.parse(x.lastUpdatedDate ?? "") - Date.parse(y.lastUpdatedDate ?? ""));
      const limit = q?.page && "limit" in q.page && q.page.limit ? q.page.limit : 100;
      const start = q?.page && "after" in q.page && q.page.after ? Number(q.page.after) : 0;
      const items = rows.slice(start, start + limit);
      const end = start + items.length;
      return { items, page: { endCursor: end < rows.length ? String(end) : null, totalItems: rows.length, hasMoreTotalItems: false, startCursor: null } };
    },
    searchAgentInstanceHistoryPage: async (key, q) => {
      calls.history += 1;
      if (state.failHistory && state.failHistory > 0) {
        state.failHistory -= 1;
        throw new Error("transient engine failure");
      }
      const filter = (q?.filter ?? {}) as { historyItemKey?: { $in: string[] } };
      let rows = state.history.get(key) ?? [];
      if (filter.historyItemKey) rows = rows.filter((r) => filter.historyItemKey?.$in.includes(r.historyItemKey));
      const limit = q?.page && "limit" in q.page && q.page.limit ? q.page.limit : 100;
      const start = q?.page && "after" in q.page && q.page.after ? Number(q.page.after) : 0;
      const items = rows.slice(start, start + limit);
      const end = start + items.length;
      // Like a real cursor: the end cursor of the last page is still returned (empty next page ends it).
      return { items, page: { endCursor: items.length > 0 ? String(end) : null, totalItems: rows.length, hasMoreTotalItems: false, startCursor: null } };
    },
  };
  return { engine, calls };
}

function instance(key: string, updated: string, status = "TOOL_CALLING"): AgentInstanceSummary {
  return { agentInstanceKey: key, status, processInstanceKey: `P-${key}`, rootProcessInstanceKey: "ROOT", processDefinitionId: "feature", lastUpdatedDate: updated };
}

const NOW = new Date("2026-12-20T01:00:00.000Z");
const at = (mins: number) => new Date(NOW.getTime() + mins * 60_000);

interface Row {
  history_item_key: string;
  commit_status: string;
  command_family: string;
  command_kind: string;
  measurement_state: string;
  cpu_us: number | null;
}
function rows(db: SqliteDb): Row[] {
  return db.all<Row>("SELECT history_item_key, commit_status, command_family, command_kind, measurement_state, cpu_us FROM compute_command_usage ORDER BY history_item_key");
}
function cpuTotal(db: SqliteDb): number {
  return db.all<{ s: number | null }>("SELECT SUM(cpu_us) AS s FROM compute_command_usage WHERE commit_status <> 'DISCARDED'")[0]?.s ?? 0;
}

test("collection is on by default and can be switched off", () => {
  assert(computeCollectEnabled({}));
  assert(!computeCollectEnabled({ NANO_COMPUTE_COLLECT: "off" }));
});

test("projects measured and unmeasured Bash results with classification; no raw text stored", async () => {
  const { db, raw } = freshDb();
  const history = new Map([["A1", [call("A1", "10", "c1", "npm test --secret=abc"), result("A1", "11", "c1", 500), call("A1", "12", "c2", "git status"), result("A1", "13", "c2", null)]]]);
  const { engine } = fakeEngine({ instances: [instance("A1", "2026-12-20T00:30:00.000Z")], history });
  const r = await collectComputeUsage({ db, engine, now: NOW });
  assertEquals(r.itemsWritten, 2);
  const out = rows(db);
  assertEquals(
    out.map((x) => [x.history_item_key, x.measurement_state, x.cpu_us]),
    [
      ["11", "measured", 500],
      ["13", "absent", null],
    ],
  );
  assertEquals(out[0]?.command_family, "npm");
  // No raw command, output or path anywhere in the projection.
  const dump = JSON.stringify(raw.prepare("SELECT * FROM compute_command_usage").all()) + JSON.stringify(raw.prepare("SELECT * FROM compute_tool_calls").all());
  assert(!dump.includes("secret") && !dump.includes("/home") && !dump.includes("npm test"), dump);
});

test("duplicate reads and a restart neither skip nor double-charge", async () => {
  const { db } = freshDb();
  const history = new Map([["A1", [call("A1", "10", "c1", "cargo build"), result("A1", "11", "c1", 700)]]]);
  const state = { instances: [instance("A1", "2026-12-20T00:30:00.000Z")], history };
  await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: NOW });
  // Same data re-listed (overlap) and re-read by a "restarted" collector over the same DB.
  state.instances = [instance("A1", "2026-12-20T00:59:00.000Z")];
  await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: at(1) });
  await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: at(2) });
  assertEquals(rows(db).length, 1);
  assertEquals(cpuTotal(db), 700);
  // New items after a restart are read incrementally and counted once.
  history.get("A1")?.push(call("A1", "12", "c2", "cargo test"), result("A1", "13", "c2", 300));
  state.instances = [instance("A1", "2026-12-20T01:02:30.000Z")];
  await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: at(3) });
  assertEquals(rows(db).length, 2);
  assertEquals(cpuTotal(db), 1000);
});

test("a failed transaction rolls back the cursor; the next pass re-reads without double counting", async () => {
  const fail = { pattern: /INSERT INTO compute_command_usage/, times: 1 };
  const { db } = freshDb(fail);
  const history = new Map([["A1", [result("A1", "11", "c1", 100), result("A1", "12", "c2", 200)]]]);
  const state = { instances: [instance("A1", "2026-12-20T00:30:00.000Z")], history };
  const first = await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: NOW });
  assertEquals(first.errors, 1);
  assertEquals(rows(db).length, 0, "rolled back entirely");
  await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: at(1) });
  assertEquals(rows(db).length, 2);
  assertEquals(cpuTotal(db), 300);
});

test("a transient engine read failure is a partial read resumed next pass", async () => {
  const { db } = freshDb();
  const history = new Map([["A1", [result("A1", "11", "c1", 100)]]]);
  const state = { instances: [instance("A1", "2026-12-20T00:30:00.000Z")], history, failHistory: 1 };
  const first = await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: NOW });
  assert(first.partial);
  assertEquals(db.all<{ partial: number }>("SELECT partial FROM compute_collect_state")[0]?.partial, 1);
  await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: at(1) });
  assertEquals(cpuTotal(db), 100);
});

test("budget exhaustion resumes from a safe cursor: every item counted exactly once", async () => {
  const { db } = freshDb();
  const items: AgentHistoryRecord[] = [];
  for (let i = 0; i < 30; i++) items.push(result("A1", String(100 + i), `c${i}`, 10));
  const state = { instances: [instance("A1", "2026-12-20T00:30:00.000Z")], history: new Map([["A1", items]]) };
  const limits = { historyPages: 2, pageSize: 4 };
  const first = await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: NOW, limits });
  assert(first.budgetExhausted && first.partial);
  assert(rows(db).length < 30);
  for (let i = 1; i < 20; i++) await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: at(i), limits });
  assertEquals(rows(db).length, 30);
  assertEquals(cpuTotal(db), 300);
});

test("equal timestamps: a late-visible instance sharing the watermark instant is still discovered", async () => {
  const { db } = freshDb();
  const T = "2026-12-20T01:00:00.000Z";
  const history = new Map([
    ["A1", [result("A1", "11", "c1", 1)]],
    ["A2", [result("A2", "21", "c1", 2)]],
  ]);
  const state = { instances: [instance("A1", T)], history };
  await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: NOW });
  state.instances = [instance("A1", T), instance("A2", T)];
  await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: at(1) });
  assertEquals(cpuTotal(db), 3);
});

test("PENDING → COMMITTED / DISCARDED transitions update in place", async () => {
  const { db } = freshDb();
  const history = new Map([["A1", [result("A1", "11", "c1", 100, "L1", "PENDING"), result("A1", "12", "c2", 50, "L1", "PENDING")]]]);
  const state = { instances: [instance("A1", "2026-12-20T00:30:00.000Z")], history };
  await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: NOW });
  assertEquals(
    rows(db).map((r) => r.commit_status),
    ["PENDING", "PENDING"],
  );
  // The engine flips statuses without bumping the instance's lastUpdatedDate.
  history.set("A1", [result("A1", "11", "c1", 100, "L1", "COMMITTED"), result("A1", "12", "c2", 50, "L1", "DISCARDED")]);
  await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: at(1) });
  assertEquals(
    rows(db).map((r) => r.commit_status),
    ["COMMITTED", "DISCARDED"],
  );
  assertEquals(rows(db).length, 2, "superseded attempts are kept, not duplicated");
});

test("reused tool call ids are correlated within their activation only", async () => {
  const { db } = freshDb();
  const history = new Map([
    [
      "A1",
      [
        // Interleaved attempts: the nearest preceding "c1" is the OTHER activation's call.
        call("A1", "10", "c1", "cargo build", "L1", "DISCARDED"),
        call("A1", "11", "c1", "npm test", "L2"),
        result("A1", "12", "c1", 100, "L1", "DISCARDED"),
        result("A1", "13", "c1", 200, "L2"),
      ],
    ],
  ]);
  const { engine } = fakeEngine({ instances: [instance("A1", "2026-12-20T00:30:00.000Z")], history });
  await collectComputeUsage({ db, engine, now: NOW });
  assertEquals(
    rows(db).map((r) => [r.history_item_key, r.command_family]),
    [
      ["12", "cargo"],
      ["13", "npm"],
    ],
  );
});

test("a completed instance gets one final reconciliation and is then never re-read", async () => {
  const { db } = freshDb();
  const history = new Map([["A1", [result("A1", "11", "c1", 100)]]]);
  const state = { instances: [instance("A1", "2026-12-20T00:30:00.000Z", "COMPLETED")], history };
  const r = await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: NOW });
  assertEquals(r.finalized, 1);
  const later = fakeEngine(state);
  await collectComputeUsage({ db, engine: later.engine, now: at(1) });
  assertEquals(later.calls.history, 0);
  assertEquals(cpuTotal(db), 100);
});

interface StateOut {
  partial: number;
  last_error: string | null;
  last_complete_at: string | null;
  budget_exhausted: number;
}
function collectState(db: SqliteDb): StateOut | undefined {
  return db.all<StateOut>("SELECT partial, last_error, last_complete_at, budget_exhausted FROM compute_collect_state")[0];
}

test("errors are stored as allowlisted codes only — never a raw message or thrown value", () => {
  const leaky = Object.assign(new Error("401 body={token: ghp_abc} at /home/user/x"), { status: 401 });
  assertEquals(errCode("history_read", leaky), "history_read:Error:401");
  class WeirdError extends Error {
    override name = "Leaky /home/user secret";
  }
  assertEquals(errCode("write", new WeirdError("x")), "write:Error");
  assertEquals(errCode("discovery", "raw string with /home/user/path"), "discovery:Error");
  assertEquals(errCode("discovery", new TypeError("boom")), "discovery:TypeError");
});

test("a history-read failure is recorded (sanitised) on the run and in the collector state", async () => {
  const { db } = freshDb();
  const history = new Map([["A1", [result("A1", "11", "c1", 100)]]]);
  const state = { instances: [instance("A1", "2026-12-20T00:30:00.000Z")], history, failHistory: 1 };
  await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: NOW });
  const s = collectState(db);
  assertEquals(s?.last_error, "history_read:Error");
  assertEquals(s?.partial, 1);
  assertEquals(s?.last_complete_at, null);
  const run = db.all<{ last_error: string | null }>("SELECT last_error FROM compute_collect_runs")[0];
  assertEquals(run?.last_error, "history_read:Error");
  assert(!JSON.stringify(s).includes("transient"), "no raw message stored");
});

test("a rolled-back write marks the pass partial and records the failure", async () => {
  const { db } = freshDb({ pattern: /INSERT INTO compute_command_usage/, times: 1 });
  const history = new Map([["A1", [result("A1", "11", "c1", 100)]]]);
  const state = { instances: [instance("A1", "2026-12-20T00:30:00.000Z")], history };
  const r = await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: NOW });
  assert(r.partial);
  const s = collectState(db);
  assertEquals(s?.partial, 1);
  assertEquals(s?.last_error, "write:Error");
  assertEquals(s?.last_complete_at, null, "a failed write never records a complete pass");
  assert(!JSON.stringify(s).includes("injected"));
});

test("reaching the run cap is reported as deferred work, not a complete pass", async () => {
  const { db } = freshDb();
  const history = new Map([
    ["A1", [result("A1", "11", "c1", 1)]],
    ["A2", [result("A2", "21", "c1", 2)]],
  ]);
  const state = { instances: [instance("A1", "2026-12-20T00:30:00.000Z"), instance("A2", "2026-12-20T00:31:00.000Z")], history };
  const r = await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: NOW, limits: { runsPerPass: 1 } });
  assert(r.partial && r.budgetExhausted);
  assertEquals(collectState(db)?.last_complete_at, null);
  const r2 = await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: at(1), limits: { runsPerPass: 1 } });
  assertEquals(cpuTotal(db), 3);
  assert(!r2.partial, "nothing left deferred");
});

test("runs that stay eligible rotate: they cannot starve a newer run", async () => {
  const { db } = freshDb();
  const history = new Map([
    ["A1", [result("A1", "11", "c1", 1, "L1", "PENDING")]],
    ["A2", [result("A2", "21", "c1", 2, "L1", "PENDING")]],
    ["A3", [result("A3", "31", "c1", 4)]],
  ]);
  const state = {
    instances: [instance("A1", "2026-12-20T00:10:00.000Z"), instance("A2", "2026-12-20T00:11:00.000Z"), instance("A3", "2026-12-20T00:50:00.000Z")],
    history,
  };
  const limits = { runsPerPass: 2 };
  // A1 and A2 stay PENDING (eligible) forever; A3 must still be read within a bounded number of passes.
  for (let i = 0; i < 3; i++) await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: at(i), limits });
  assertEquals(cpuTotal(db), 7);
});

test("a page larger than the per-pass byte budget still makes progress every pass", async () => {
  const { db } = freshDb();
  const items: AgentHistoryRecord[] = [];
  for (let i = 0; i < 10; i++) items.push(result("A1", String(100 + i), `c${i}`, 10));
  const state = { instances: [instance("A1", "2026-12-20T00:30:00.000Z")], history: new Map([["A1", items]]) };
  const one = Buffer.byteLength(JSON.stringify(items[0]), "utf8");
  // A single 10-item page; the budget fits ~3 items per pass.
  const limits = { pageSize: 10, historyBytes: one * 3 + 10 };
  for (let i = 0; i < 8; i++) await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: at(i), limits });
  assertEquals(rows(db).length, 10);
  assertEquals(cpuTotal(db), 100);
});

test("PENDING re-reads rotate so every pending item is eventually reconciled", async () => {
  const { db } = freshDb();
  const mk = (st: string) => Array.from({ length: 7 }, (_, i) => result("A1", String(100 + i), `c${i}`, 10, "L1", st));
  const history = new Map([["A1", mk("PENDING")]]);
  const state = { instances: [instance("A1", "2026-12-20T00:30:00.000Z")], history };
  const limits = { pageSize: 2, historyPages: 100 };
  await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: NOW, limits });
  assertEquals(rows(db).length, 7);
  // The first two items STAY pending; the rest flip with no instance timestamp change (only the tail
  // page is re-read incrementally), so a scan stuck on the first keys would never see them.
  history.set("A1", [...mk("PENDING").slice(0, 2), ...mk("COMMITTED").slice(2)]);
  for (let i = 1; i < 8; i++) await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: at(i), limits });
  assertEquals(
    rows(db)
      .filter((r) => r.commit_status === "PENDING")
      .map((r) => r.history_item_key),
    ["100", "101"],
  );
});

test("an unscoped result (no activation identifiers) is never correlated by toolCallId alone", async () => {
  const { db } = freshDb();
  const strip = (r: AgentHistoryRecord): AgentHistoryRecord => {
    const { jobKey: _j, jobLeaseToken: _l, elementInstanceKey: _e, ...rest } = r;
    return rest;
  };
  const history = new Map([["A1", [strip(call("A1", "10", "c1", "cargo build")), strip(result("A1", "11", "c1", 100))]]]);
  const { engine } = fakeEngine({ instances: [instance("A1", "2026-12-20T00:30:00.000Z")], history });
  await collectComputeUsage({ db, engine, now: NOW });
  assertEquals(
    rows(db).map((r) => r.command_family),
    ["unknown"],
  );
});

test("a capped discovery pass advances: the overlap never starves forward listing", async () => {
  const { db } = freshDb();
  const instances: AgentInstanceSummary[] = [];
  const history = new Map<string, AgentHistoryRecord[]>();
  // 150 instances inside one minute: less than the overlap window.
  for (let i = 0; i < 150; i++) {
    const k = `A${i}`;
    instances.push(instance(k, new Date(Date.parse("2026-12-20T00:58:00.000Z") + i * 100).toISOString()));
    history.set(k, [result(k, "1", "c1", 1)]);
  }
  const limits = { discoveryPages: 1, runsPerPass: 500, historyPages: 1000 };
  const first = await collectComputeUsage({ db, engine: fakeEngine({ instances, history }).engine, now: NOW, limits });
  assert(first.budgetExhausted);
  await collectComputeUsage({ db, engine: fakeEngine({ instances, history }).engine, now: at(1), limits });
  assertEquals(cpuTotal(db), 150);
});

test("a completed instance whose final scan spans several passes still finalises", async () => {
  const { db } = freshDb();
  const items: AgentHistoryRecord[] = [];
  for (let i = 0; i < 30; i++) items.push(result("A1", String(100 + i), `c${i}`, 10));
  const state = { instances: [instance("A1", "2026-12-20T00:30:00.000Z", "COMPLETED")], history: new Map([["A1", items]]) };
  const limits = { historyPages: 2, pageSize: 4 };
  let finalized = 0;
  for (let i = 0; i < 20 && finalized === 0; i++) finalized = (await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: at(i), limits })).finalized;
  assertEquals(finalized, 1);
  const later = fakeEngine(state);
  await collectComputeUsage({ db, engine: later.engine, now: at(30), limits });
  assertEquals(later.calls.history, 0);
  assertEquals(cpuTotal(db), 300);
});

test("migration applies on a fresh database and on an existing one (forward-only)", () => {
  const all = readMigrationSetFromDisk();
  const fresh = new DatabaseSync(":memory:");
  applyMigrationSet(fresh, all);
  assert(fresh.prepare("SELECT name FROM sqlite_master WHERE name = 'compute_command_usage'").all().length === 1);
  const existing = new DatabaseSync(":memory:");
  // An install from before this migration: everything earlier applied; it and any later ones pending.
  applyMigrationSet(
    existing,
    all.filter((f) => f.name < "230_compute_usage.sql"),
  );
  const pending = all.filter((f) => f.name >= "230_compute_usage.sql").map((f) => f.name);
  assertEquals(pending[0], "230_compute_usage.sql");
  assertEquals(applyMigrationSet(existing, all), pending);
  assertEquals(applyMigrationSet(existing, all), [], "re-boot is a no-op");
});

test("discovery: an equal-timestamp tie larger than the discovery budget is finished before the watermark advances", async () => {
  const { db } = freshDb();
  const T = "2026-12-20T00:30:00.000Z";
  const instances = Array.from({ length: 150 }, (_, i) => instance(`A${String(i).padStart(3, "0")}`, T));
  const history = new Map(instances.map((r) => [r.agentInstanceKey, [result(r.agentInstanceKey, "11", "c1", 1)]]));
  const state = { instances, history };
  const limits = { discoveryPages: 1, overlapPages: 1, runsPerPass: 500 };
  for (let i = 0; i < 4; i++) await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: at(i), limits });
  assertEquals(cpuTotal(db), 150);
});

test("history resume position survives a pass in which no page was fetched", async () => {
  const { db, raw } = freshDb();
  const items = Array.from({ length: 6 }, (_, i) => result("A1", String(10 + i), `c${i}`, 10));
  const state = { instances: [instance("A1", "2026-12-20T00:30:00.000Z")], history: new Map([["A1", items]]) };
  raw.exec(
    "INSERT INTO compute_collect_runs (agent_instance_key, process_instance_key, instance_status, last_updated_date, resume_after, resume_key, updated_at) VALUES ('A1', 'P-A1', 'TOOL_CALLING', '2026-12-20T00:30:00.000Z', '2', '13', 'x')",
  );
  await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: NOW, limits: { historyPages: 0 } });
  const row = raw.prepare("SELECT resume_after, resume_key FROM compute_collect_runs WHERE agent_instance_key = 'A1'").get() as { resume_after: string; resume_key: string };
  assertEquals([row.resume_after, row.resume_key], ["2", "13"]);
});

test("history resume is key-based: an expired page prefix never skips unread items", async () => {
  const { db, raw } = freshDb();
  // Keys 10 and 11 were consumed; 10 then expired, so the resumed page is [11, 12, 13].
  const items = ["11", "12", "13"].map((k, i) => result("A1", k, `c${i}`, 10));
  const state = { instances: [instance("A1", "2026-12-20T00:30:00.000Z")], history: new Map([["A1", items]]) };
  raw.exec(
    "INSERT INTO compute_collect_runs (agent_instance_key, process_instance_key, instance_status, last_updated_date, resume_after, resume_key, partial, updated_at) VALUES ('A1', 'P-A1', 'TOOL_CALLING', '2026-12-20T00:30:00.000Z', NULL, '11', 1, 'x')",
  );
  await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: NOW });
  const keys = (raw.prepare("SELECT history_item_key AS k FROM compute_command_usage ORDER BY k").all() as { k: string }[]).map((r) => r.k);
  assertEquals(keys, ["12", "13"]);
});

test("compareHistoryKeys orders decimal keys numerically", () => {
  assert(compareHistoryKeys("9", "10") < 0);
  assert(compareHistoryKeys("12", "11") > 0);
  assertEquals(compareHistoryKeys("7", "7"), 0);
});

test("discovery: a truncated overlap window is resumed, so a late instance past the overlap budget is reached", async () => {
  const { db, raw } = freshDb();
  const W = "2026-12-20T00:50:00.000Z";
  const T = "2026-12-20T00:49:00.000Z";
  raw.exec(`INSERT INTO compute_collect_state (id, watermark) VALUES (1, '${W}')`);
  const instances = Array.from({ length: 250 }, (_, i) => instance(`K${String(i).padStart(3, "0")}`, T));
  instances.push(instance("LATE", T));
  const history = new Map(instances.map((r) => [r.agentInstanceKey, [result(r.agentInstanceKey, "11", "c1", 1)]]));
  const limits = { overlapPages: 1, runsPerPass: 1000 };
  for (let i = 0; i < 4; i++) await collectComputeUsage({ db, engine: fakeEngine({ instances, history }).engine, now: at(i * 0.01), limits });
  assertEquals((raw.prepare("SELECT COUNT(*) AS n FROM compute_collect_runs WHERE agent_instance_key = 'LATE'").get() as { n: number }).n, 1);
});

test("a budget-stopped PENDING re-read advances past the keys it did read", async () => {
  const { db, raw } = freshDb();
  const pend = Array.from({ length: 4 }, (_, i) => result("A1", String(10 + i), `c${i}`, 1, "L1", "PENDING"));
  const state = { instances: [instance("A1", "2026-12-20T00:30:00.000Z")], history: new Map([["A1", pend]]) };
  const limits = { pageSize: 2 };
  await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: NOW, limits });
  // Pending batch [10, 11] is fetched as one page; stop the scan after that page (byte budget too small for more).
  raw.exec("UPDATE compute_collect_runs SET pending_after = NULL");
  const sz = Buffer.byteLength(JSON.stringify(pend[0]), "utf8");
  await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: at(1), limits: { pageSize: 1, historyBytes: sz * 50, historyPages: 4 } });
  const row = raw.prepare("SELECT pending_after FROM compute_collect_runs").get() as { pending_after: string | null };
  assert(row.pending_after !== null, "the scan position moved off the start");
});

test("backfill uses the latest preceding call, never a later call reusing the id", async () => {
  const { db } = freshDb();
  const state = {
    instances: [instance("A1", "2026-12-20T00:30:00.000Z")],
    history: new Map([["A1", [result("A1", "11", "c1", 5)]]]),
  };
  await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: NOW });
  state.history.set("A1", [call("A1", "10", "c1", ""), result("A1", "11", "c1", 5), call("A1", "12", "c1", "npm test")]);
  state.instances = [instance("A1", at(0.5).toISOString())];
  await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: at(1) });
  const fam = rows(db).map((r) => r.command_family);
  assertEquals(fam.length, 1);
  assertEquals(fam[0], "unknown", `result 11 must not take call 12's classification, got ${fam[0]}`);
});

test("discovery: a finished resumed overlap chains a gap window, so an instance visible mid-resume is found", async () => {
  const { db, raw } = freshDb();
  // An old overlap (00:45, 00:50] is mid-resume while the watermark has moved on to 00:57.
  raw.exec(
    "INSERT INTO compute_collect_state (id, watermark, overlap_start, overlap_end, overlap_after) VALUES (1, '2026-12-20T00:57:00.000Z', '2026-12-20T00:45:00.000Z', '2026-12-20T00:50:00.000Z', '0')",
  );
  // Timestamped 00:51 (after the old overlap, and before the next default overlap (00:55, 01:00]).
  const instances = [instance("GAP", "2026-12-20T00:51:00.000Z")];
  const history = new Map([["GAP", [result("GAP", "11", "c1", 1)]]]);
  for (let i = 0; i < 3; i++) await collectComputeUsage({ db, engine: fakeEngine({ instances, history }).engine, now: at(i), limits: { runsPerPass: 100 } });
  assertEquals((raw.prepare("SELECT COUNT(*) AS n FROM compute_collect_runs WHERE agent_instance_key = 'GAP'").get() as { n: number }).n, 1);
});

test("discovery: the overlap cursor is not advanced when the discovery transaction rolls back", async () => {
  const { db, raw } = freshDb({ pattern: /INSERT INTO compute_collect_runs/, times: 1 });
  raw.exec(
    "INSERT INTO compute_collect_state (id, watermark, overlap_start, overlap_end, overlap_after) VALUES (1, '2026-12-20T00:57:00.000Z', '2026-12-20T00:45:00.000Z', '2026-12-20T00:50:00.000Z', '0')",
  );
  const instances = [instance("OLD", "2026-12-20T00:46:00.000Z")];
  const history = new Map([["OLD", [result("OLD", "11", "c1", 1)]]]);
  await collectComputeUsage({ db, engine: fakeEngine({ instances, history }).engine, now: NOW });
  const st = raw.prepare("SELECT overlap_start, overlap_end, overlap_after FROM compute_collect_state").get() as Record<string, string>;
  assertEquals([st.overlap_start, st.overlap_end, st.overlap_after], ["2026-12-20T00:45:00.000Z", "2026-12-20T00:50:00.000Z", "0"]);
  await collectComputeUsage({ db, engine: fakeEngine({ instances, history }).engine, now: at(1) });
  assertEquals((raw.prepare("SELECT COUNT(*) AS n FROM compute_collect_runs WHERE agent_instance_key = 'OLD'").get() as { n: number }).n, 1);
});

test("the job lease token (a fence credential) is never stored raw — only a deterministic hash", async () => {
  const { db, raw } = freshDb();
  const lease = "LEASE-SECRET-TOKEN-xyz";
  const history = new Map([["A1", [call("A1", "10", "c1", "npm test", lease), result("A1", "11", "c1", 5, lease)]]]);
  const { engine } = fakeEngine({ instances: [instance("A1", "2026-12-20T00:30:00.000Z")], history });
  await collectComputeUsage({ db, engine, now: NOW });
  const out = rows(db);
  assertEquals(out[0]?.command_family, "npm"); // still correlated within the activation
  const dump = JSON.stringify(raw.prepare("SELECT * FROM compute_command_usage").all()) + JSON.stringify(raw.prepare("SELECT * FROM compute_tool_calls").all());
  assert(!dump.includes(lease), dump);
  assertEquals(activationKey({ jobLeaseToken: lease }), activationKey({ jobLeaseToken: lease }));
  assert(activationKey({ jobLeaseToken: lease }) !== activationKey({ jobLeaseToken: "other" }));
});

test("an incremental tail that fills the budget every pass cannot starve PENDING reconciliation", async () => {
  const { db, raw } = freshDb();
  const big = (r: AgentHistoryRecord, n: number) => ({ ...r, content: [{ contentType: "TEXT", text: "x".repeat(n) }] }) as unknown as AgentHistoryRecord;
  const pending = big(result("A1", "10", "c1", null, "L1", "PENDING"), 8000);
  const tail = big(result("A1", "20", "c2", null), 10000);
  const state = { instances: [instance("A1", "2026-12-20T00:30:00.000Z")], history: new Map([["A1", [pending, tail]]]) };
  await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: NOW, limits: { pageSize: 1 } });
  assertEquals(rows(db).find((r) => r.history_item_key === "10")?.commit_status, "PENDING");
  // The pending result commits; every pass re-reads the tail page, which alone nearly fills the budget.
  state.history.set("A1", [{ ...pending, commitStatus: "COMMITTED" }, tail]);
  const tailSize = Buffer.byteLength(JSON.stringify(tail), "utf8");
  const pendSize = Buffer.byteLength(JSON.stringify(pending), "utf8");
  const limits = { pageSize: 1, historyBytes: Math.max(tailSize, pendSize) + 100 };
  for (let i = 1; i <= 3; i++) await collectComputeUsage({ db, engine: fakeEngine(state).engine, now: at(i), limits });
  assertEquals(rows(db).find((r) => r.history_item_key === "10")?.commit_status, "COMMITTED");
  assert(raw.prepare("SELECT 1 FROM compute_collect_runs").get() !== undefined);
});

test("issue #1706: wrapped test invocations reach the breakdown as tests; real mixes stay compound, charged once", async () => {
  const { computeBreakdown } = await import("./computeUsage.ts");
  const raw = new DatabaseSync(":memory:");
  applyMigrationSet(raw, readMigrationSetFromDisk());
  type P = (string | number | null)[];
  const db = {
    exec: (sql: string) => raw.exec(sql),
    run: (sql: string, p: unknown[] = []) => raw.prepare(sql).run(...(p as P)),
    all: (sql: string, p: unknown[] = []) => raw.prepare(sql).all(...(p as P)),
    close: () => raw.close(),
  } as unknown as SqliteDb;
  const history = new Map([
    [
      "A1",
      [
        call("A1", "10", "c1", "TZ=UTC /usr/bin/time -v npm test 2>&1 | ts | tail -50; exit ${PIPESTATUS[0]}"),
        result("A1", "11", "c1", 300),
        call("A1", "12", "c2", "ionice -c 3 cargo test -p engine-core || exit 1"),
        result("A1", "13", "c2", 200),
        call("A1", "14", "c3", "npm test && cargo test; exit $?"),
        result("A1", "15", "c3", 100),
        call("A1", "16", "c4", "npm test; exit $(cat rc)"),
        result("A1", "17", "c4", 50),
      ],
    ],
  ]);
  const { engine } = fakeEngine({ instances: [instance("A1", "2026-12-20T00:30:00.000Z")], history });
  await collectComputeUsage({ db, engine, now: NOW });
  const by = (dim: "command" | "kind" | "scope") =>
    Object.fromEntries(computeBreakdown(db, { since: "24h", nowMs: NOW.getTime(), by: dim }).groups.map((g) => [g.key, g.cpuSeconds]));
  // Each measured command is charged exactly once, to one category: no split, no double count.
  assertEquals(by("command"), { npm: 0.0003, cargo: 0.0002, compound: 0.0001, unknown: 0.00005 });
  assertEquals(by("kind"), { test: 0.0005, compound: 0.0001, unknown: 0.00005 });
  assertEquals(by("scope"), { workspace: 0.0003, package: 0.0002, unknown: 0.00015 });
  const dump = JSON.stringify(raw.prepare("SELECT * FROM compute_command_usage").all()) + JSON.stringify(raw.prepare("SELECT * FROM compute_tool_calls").all());
  assert(!dump.includes("PIPESTATUS") && !dump.includes("engine-core") && !dump.includes("ionice"), dump);
});

test("issue #1605: retention prunes usage rows with a NULL produced_at by their write time", async () => {
  const { db } = freshDb();
  const old = "2026-01-01T00:00:00.000Z";
  db.run(
    `INSERT INTO compute_command_usage (agent_instance_key, history_item_key, produced_at, commit_status, measurement_state, collected_at, updated_at)
     VALUES ('OLD', '1', NULL, 'COMMITTED', 'absent', ?, ?), ('NEW', '1', NULL, 'COMMITTED', 'absent', ?, ?)`,
    [old, old, NOW.toISOString(), NOW.toISOString()],
  );
  await collectComputeUsage({ db, engine: fakeEngine({ instances: [], history: new Map() }).engine, now: NOW });
  const keys = db.all<{ k: string }>("SELECT agent_instance_key AS k FROM compute_command_usage").map((r) => r.k);
  assertEquals(keys, ["NEW"]);
});

test("issue #1605: retention prunes never-finalized runs and their tool calls by age", async () => {
  const { db } = freshDb();
  const old = "2026-01-01T00:00:00.000Z";
  const fresh = "2026-12-19T00:00:00.000Z";
  for (const [k, lud, upd, seen] of [
    ["STALE", old, NOW.toISOString()],
    ["STALE_NULL", null, old],
    // Polled every pass: updated_at is fresh, but it was first seen long ago — must still age out.
    ["STALE_NULL_POLLED", null, NOW.toISOString(), old],
    ["LIVE", fresh, NOW.toISOString()],
    ["LIVE_NULL", null, NOW.toISOString(), fresh],
  ]) {
    db.run("INSERT INTO compute_collect_runs (agent_instance_key, last_updated_date, finalized, updated_at, first_seen_at) VALUES (?, ?, 0, ?, ?)", [
      k,
      lud,
      upd,
      seen ?? null,
    ]);
    db.run(
      "INSERT INTO compute_tool_calls (agent_instance_key, history_item_key, activation_key, tool_call_id, command_family, command_kind, command_scope) VALUES (?, '1', 'a', 'c', 'x', 'y', 'z')",
      [k],
    );
  }
  await collectComputeUsage({ db, engine: fakeEngine({ instances: [], history: new Map() }).engine, now: NOW });
  assertEquals(db.all<{ k: string }>("SELECT agent_instance_key AS k FROM compute_collect_runs ORDER BY k").map((r) => r.k), ["LIVE", "LIVE_NULL"]);
  assertEquals(db.all<{ k: string }>("SELECT agent_instance_key AS k FROM compute_tool_calls ORDER BY k").map((r) => r.k), ["LIVE", "LIVE_NULL"]);
});
