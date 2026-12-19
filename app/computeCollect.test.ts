// Issue #1555: the compute-usage projection is resumable and idempotent. Synthetic, wire-shaped
// history fixtures prove duplicate reads, restarts, failed transactions, budget exhaustion, equal
// timestamps, PENDING → DISCARDED/COMMITTED transitions and reused call ids neither skip nor
// double-charge work.
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { AgentHistoryRecord, AgentInstanceSummary, SqliteDb } from "@nanobpm/urban";
import { assert, assertEquals } from "#test-assert";
import { applyMigrationSet, readMigrationSetFromDisk } from "../test/migrations.ts";
import { type ComputeEngine, collectComputeUsage, computeCollectEnabled } from "./computeCollect.ts";

const MIGRATION = "230_compute_usage.sql";

function freshDb(failOn?: { pattern: RegExp; times: number }): { db: SqliteDb; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  const files = readMigrationSetFromDisk().filter((f) => f.name === MIGRATION);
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
      const rows = state.instances.filter((r) => {
        const t = Date.parse(r.lastUpdatedDate ?? "");
        return !f.lastUpdatedDate || (t > Date.parse(f.lastUpdatedDate.$gt) && t <= Date.parse(f.lastUpdatedDate.$lte));
      });
      return { items: rows, page: { endCursor: null, totalItems: rows.length, hasMoreTotalItems: false, startCursor: null } };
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

test("migration applies on a fresh database and on an existing one (forward-only)", () => {
  const all = readMigrationSetFromDisk();
  const fresh = new DatabaseSync(":memory:");
  applyMigrationSet(fresh, all);
  assert(fresh.prepare("SELECT name FROM sqlite_master WHERE name = 'compute_command_usage'").all().length === 1);
  const existing = new DatabaseSync(":memory:");
  applyMigrationSet(
    existing,
    all.filter((f) => f.name !== MIGRATION),
  );
  assertEquals(applyMigrationSet(existing, all), [MIGRATION]);
  assertEquals(applyMigrationSet(existing, all), [], "re-boot is a no-op");
});
