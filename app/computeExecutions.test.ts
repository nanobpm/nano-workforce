// Tests for the compute drill-down (issue #1560): stable ordering and ties, keyset pagination over a
// pinned window, validated filters, status filters, missing measurements, expired history and the
// Velocity-row → executions → history link chain. No command text is ever returned.
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { SqliteDb } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { applyMigrationSet, readMigrationSetFromDisk } from "../test/migrations.ts";
import { computeBreakdown, computeExecutions, computeExecutionsUrl, computeHistoryUrl, parseComputeExecutionsQuery } from "./computeUsage.ts";

function freshDb(): SqliteDb {
  const raw = new DatabaseSync(":memory:");
  applyMigrationSet(raw, readMigrationSetFromDisk());
  type P = (string | number | null)[];
  const db = {
    exec: (sql: string) => raw.exec(sql),
    run: (sql: string, p: unknown[] = []) => raw.prepare(sql).run(...(p as P)),
    all: (sql: string, p: unknown[] = []) => raw.prepare(sql).all(...(p as P)),
  };
  return db as unknown as SqliteDb;
}

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

function insert(db: SqliteDb, r: { inst?: string; key: string; cpuUs?: number; wallUs?: number; rss?: number; state?: string; status?: string; family?: string; at?: string; collectedAt?: string; element?: string | null }): void {
  const measured = (r.state ?? "measured") === "measured";
  const at = r.at ?? iso(60_000);
  db.run(
    `INSERT INTO compute_command_usage (agent_instance_key, history_item_key, job_key, element_instance_key, element_id, produced_at, commit_status,
       command_family, measurement_state, wall_us, cpu_us, max_rss_bytes, collected_at, updated_at)
     VALUES (?, ?, 'J1', ?, 'implement', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      r.inst ?? "A",
      r.key,
      r.element === undefined ? "E1" : r.element,
      at,
      r.status ?? "COMMITTED",
      r.family ?? "npm",
      r.state ?? "measured",
      measured ? (r.wallUs ?? 1_000_000) : null,
      measured ? (r.cpuUs ?? 1_000_000) : null,
      measured ? (r.rss ?? 100) : null,
      r.collectedAt ?? at,
      at,
    ],
  );
}

function q(query: Record<string, string>) {
  const p = parseComputeExecutionsQuery(query);
  if (!p.ok) throw new Error(p.error);
  return p.value;
}

test("orders by CPU, wall or RSS highest first; unmeasured last; ties by agent instance then history item", () => {
  const db = freshDb();
  insert(db, { inst: "B", key: "2", cpuUs: 5_000_000, wallUs: 1, rss: 10 });
  insert(db, { inst: "A", key: "9", cpuUs: 5_000_000, wallUs: 3, rss: 30 });
  insert(db, { inst: "A", key: "1", cpuUs: 5_000_000, wallUs: 2, rss: 20 });
  insert(db, { inst: "A", key: "0", state: "absent" });
  insert(db, { inst: "C", key: "1", cpuUs: 9_000_000, wallUs: 0, rss: 0 });
  const keys = (order: string) => computeExecutions(db, { ...q({ order }), nowMs: NOW }).items.map((e) => `${e.agentInstanceKey}/${e.historyItemKey}`);
  assertEquals(keys("cpu"), ["C/1", "A/1", "A/9", "B/2", "A/0"]);
  assertEquals(keys("wall"), ["A/9", "A/1", "B/2", "C/1", "A/0"]);
  assertEquals(keys("rss"), ["A/9", "A/1", "B/2", "C/1", "A/0"]);
});

test("missing measurements are listed with null counters, never zero", () => {
  const db = freshDb();
  insert(db, { key: "1", state: "malformed" });
  const [e] = computeExecutions(db, { ...q({}), nowMs: NOW }).items;
  assertEquals([e?.measurementState, e?.cpuSeconds, e?.wallSeconds, e?.maxRssBytes], ["malformed", null, null, null]);
});

test("pagination is stable across equal values and a moving clock, never skipping or repeating", () => {
  const db = freshDb();
  for (let i = 0; i < 7; i++) insert(db, { inst: `I${i % 3}`, key: String(i), cpuUs: 1_000_000 });
  insert(db, { key: "u", state: "absent" });
  const seen: string[] = [];
  let page = computeExecutions(db, { ...q({ limit: "3" }), nowMs: NOW });
  const total = page.page.totalItems;
  for (;;) {
    for (const e of page.items) seen.push(`${e.agentInstanceKey}/${e.historyItemKey}`);
    if (!page.page.endCursor) break;
    // A row arriving after the first page is outside the pinned window and cannot shift the pages.
    insert(db, { inst: "Z", key: String(seen.length), cpuUs: 9_000_000, at: new Date(NOW + 1000).toISOString() });
    page = computeExecutions(db, { ...q({ limit: "3", cursor: page.page.endCursor }), nowMs: NOW + 3_600_000 });
  }
  assertEquals(total, 8);
  assertEquals(seen.length, 8);
  assertEquals(new Set(seen).size, 8);
  assertEquals(seen.at(-1), "A/u");
});

test("a row collected late INSIDE the pinned window does not skip or shift later pages", () => {
  const db = freshDb();
  insert(db, { key: "10", cpuUs: 10_000_000 });
  insert(db, { key: "05", cpuUs: 5_000_000 });
  insert(db, { key: "01", cpuUs: 1_000_000 });
  const first = computeExecutions(db, { ...q({ limit: "1" }), nowMs: NOW });
  assertEquals(first.items.map((e) => e.historyItemKey), ["10"]);
  // Produced inside the window (and ahead of the cursor's sort key), but collected after page 1.
  insert(db, { key: "20", cpuUs: 20_000_000, at: iso(30_000), collectedAt: new Date(NOW + 60_000).toISOString() });
  const seen = ["10"];
  let page = first;
  while (page.page.endCursor) {
    page = computeExecutions(db, { ...q({ limit: "1", cursor: page.page.endCursor }), nowMs: NOW + 120_000 });
    assertEquals(page.page.totalItems, 3);
    seen.push(...page.items.map((e) => e.historyItemKey));
  }
  assertEquals(seen, ["10", "05", "01"]);
});

test("a row inserted after page 1 by an in-flight pass stamped BEFORE the read is still excluded", () => {
  const db = freshDb();
  insert(db, { key: "10", cpuUs: 10_000_000 });
  insert(db, { key: "05", cpuUs: 5_000_000 });
  const first = computeExecutions(db, { ...q({ limit: "1" }), nowMs: NOW });
  // collectComputeUsage captures its timestamp before awaiting history, so this insert lands after
  // page 1 yet carries a collected_at earlier than the first-page read.
  insert(db, { key: "20", cpuUs: 20_000_000, at: iso(30_000), collectedAt: iso(10_000) });
  const next = computeExecutions(db, { ...q({ limit: "5", cursor: first.page.endCursor ?? "" }), nowMs: NOW + 1_000 });
  assertEquals(next.page.totalItems, 2);
  assertEquals(next.items.map((e) => e.historyItemKey), ["05"]);
});

test("the history link also selects the correlated ASSISTANT call item that carries the command", () => {
  const db = freshDb();
  insert(db, { inst: "A", key: "7" });
  db.run("UPDATE compute_command_usage SET activation_key = 'L1', tool_call_id = 'c1' WHERE history_item_key = '7'");
  // A same-id call in ANOTHER activation must not be picked: correlation is within the activation.
  db.run(
    `INSERT INTO compute_tool_calls (agent_instance_key, history_item_key, activation_key, tool_call_id, command_family, command_kind, command_scope)
     VALUES ('A', '5', 'L0', 'c1', 'npm', 'test', 'repo'), ('A', '6', 'L1', 'c1', 'npm', 'test', 'repo')`,
  );
  const [e] = computeExecutions(db, { ...q({}), nowMs: NOW }).items;
  assertEquals(e?.historyUrl, "app/api/agentic/agent-instances/A/history?historyItemKey=7&callHistoryItemKey=6");
});

test("a reused tool-call id links the LATEST call at or before the result, never an earlier or later one", () => {
  const db = freshDb();
  insert(db, { inst: "A", key: "7" });
  db.run("UPDATE compute_command_usage SET activation_key = 'L1', tool_call_id = 'c1' WHERE history_item_key = '7'");
  db.run(
    `INSERT INTO compute_tool_calls (agent_instance_key, history_item_key, activation_key, tool_call_id, command_family, command_kind, command_scope)
     VALUES ('A', '3', 'L1', 'c1', 'git', 'other', 'repo'), ('A', '6', 'L1', 'c1', 'npm', 'test', 'repo'), ('A', '9', 'L1', 'c1', 'rm', 'other', 'repo')`,
  );
  const [e] = computeExecutions(db, { ...q({}), nowMs: NOW }).items;
  assertEquals(e?.historyUrl, "app/api/agentic/agent-instances/A/history?historyItemKey=7&callHistoryItemKey=6");
});

test("a result whose only same-id call comes LATER links no call item", () => {
  const db = freshDb();
  insert(db, { inst: "A", key: "7" });
  db.run("UPDATE compute_command_usage SET activation_key = 'L1', tool_call_id = 'c1' WHERE history_item_key = '7'");
  db.run(
    `INSERT INTO compute_tool_calls (agent_instance_key, history_item_key, activation_key, tool_call_id, command_family, command_kind, command_scope)
     VALUES ('A', '10', 'L1', 'c1', 'npm', 'test', 'repo')`,
  );
  const [e] = computeExecutions(db, { ...q({}), nowMs: NOW }).items;
  assertEquals(e?.historyUrl, "app/api/agentic/agent-instances/A/history?historyItemKey=7");
});

test("invalid inputs are rejected, not ignored", () => {
  for (const bad of [{ since: "1y" }, { order: "tokens" }, { limit: "0" }, { limit: "201" }, { limit: "x" }, { status: "DONE" }, { cursor: "not-a-cursor" }]) {
    assertEquals(parseComputeExecutionsQuery(bad).ok, false, JSON.stringify(bad));
  }
  const db = freshDb();
  insert(db, { key: "1" });
  insert(db, { key: "2" });
  const cursor = computeExecutions(db, { ...q({ limit: "1" }), nowMs: NOW }).page.endCursor ?? "";
  assertEquals(parseComputeExecutionsQuery({ cursor, order: "rss" }).ok, false);
  assertEquals(parseComputeExecutionsQuery({ cursor }).ok, true);
  assertEquals(parseComputeExecutionsQuery({ cursor, since: "7d" }).ok, false, "cursor window must match since");
});

test("a pinned window (from/to or a crafted cursor) must span exactly the supported range", () => {
  const from = "2026-12-19T12:00:00.000Z";
  assertEquals(parseComputeExecutionsQuery({ from, to: "2026-12-20T12:00:00.000Z" }).ok, true);
  for (const bad of [
    { from },
    { to: from },
    { from, to: "2026-12-20T13:00:00.000Z" },
    { from: "2026-12-20T12:00:00.000Z", to: from },
    { from: "nope", to: "2026-12-20T12:00:00.000Z" },
  ]) {
    assertEquals(parseComputeExecutionsQuery(bad).ok, false, JSON.stringify(bad));
  }
  const crafted = (f: string, t: string) => Buffer.from(JSON.stringify({ o: "cpu", f, t, s: 5, v: 1, a: "A", h: "1", q: {} }), "utf8").toString("base64url");
  assertEquals(parseComputeExecutionsQuery({ cursor: crafted("1900-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z") }).ok, false);
  assertEquals(parseComputeExecutionsQuery({ cursor: crafted("2026-12-20T12:00:00.000Z", from) }).ok, false);
  assertEquals(parseComputeExecutionsQuery({ cursor: crafted(from, "2026-12-20T12:00:00.000Z") }).ok, true);
  assertEquals(
    parseComputeExecutionsQuery({ cursor: crafted(from, "2026-12-20T12:00:00.000Z"), from: "2026-12-18T12:00:00.000Z", to: "2026-12-19T12:00:00.000Z" }).ok,
    false,
    "cursor and explicit window must agree",
  );
});

test("status and dimension filters select the contributing commands, including superseded ones", () => {
  const db = freshDb();
  insert(db, { key: "1", status: "COMMITTED" });
  insert(db, { key: "2", status: "DISCARDED" });
  insert(db, { key: "3", status: "PENDING", family: "git" });
  const keys = (query: Record<string, string>) => computeExecutions(db, { ...q(query), nowMs: NOW }).items.map((e) => e.historyItemKey);
  assertEquals(keys({ status: "DISCARDED" }), ["2"]);
  assertEquals(keys({ command: "git" }), ["3"]);
  assertEquals(keys({ status: "COMMITTED", command: "git" }), []);
});

test("rows carry identifiers, classification and counters only, plus the authorized history link", () => {
  const db = freshDb();
  insert(db, { key: "7", cpuUs: 2_500_000 });
  insert(db, { inst: "B/x", key: "8", element: null });
  const out = computeExecutions(db, { ...q({}), nowMs: NOW });
  const e = out.items[0];
  assertEquals(Object.keys(e ?? {}).sort(), [
    "agent", "agentInstanceKey", "command", "cpuSeconds", "elementInstanceKey", "historyItemKey", "historyUrl", "jobKey", "kind", "maxRssBytes",
    "measurementState", "model", "processInstanceKey", "producedAt", "repo", "rootProcessInstanceKey", "scope", "stage", "status", "wallSeconds", "worker",
  ]);
  assertEquals(e?.cpuSeconds, 2.5);
  assertEquals(e?.historyUrl, "app/api/agentic/agent-instances/A/history?historyItemKey=7");
  assertEquals(computeHistoryUrl({ agentInstanceKey: "B/x", historyItemKey: "8" }), "app/api/agentic/agent-instances/B%2Fx/history?historyItemKey=8");
});

test("deleted history: an execution whose engine history expired is still listed from the projection", () => {
  // The projection outlives engine transcript retention; the row stays traceable by its keys and
  // the history link reads as empty rather than failing.
  const db = freshDb();
  insert(db, { key: "old", at: iso(10 * 24 * 3_600_000) });
  const e = computeExecutions(db, { ...q({ since: "30d" }), nowMs: NOW }).items[0];
  assertEquals([e?.historyItemKey, e?.cpuSeconds], ["old", 1]);
});

test("a Velocity breakdown row links to exactly the executions behind its aggregate", () => {
  const db = freshDb();
  insert(db, { key: "1", family: "npm" });
  insert(db, { key: "2", family: "git" });
  const g = computeBreakdown(db, { since: "7d", by: "command", nowMs: NOW, filters: { status: "COMMITTED" } }).groups.find((x) => x.key === "git");
  assertEquals(
    g?.executionsUrl,
    `app/api/compute/executions?since=7d&from=${encodeURIComponent(iso(7 * 24 * 3_600_000))}&to=${encodeURIComponent(iso(0))}&command=git&status=COMMITTED&asOf=2`,
  );
  const query = Object.fromEntries(new URL(g?.executionsUrl ?? "", "http://localhost").searchParams);
  // Followed later: the link carries the breakdown's exact window, so a newer command in the new
  // "last 7d" does not join it and the drill-down still matches the aggregate.
  insert(db, { key: "3", family: "git", at: new Date(NOW + 60_000).toISOString() });
  const out = computeExecutions(db, { ...q(query), nowMs: NOW + 3_600_000 });
  assertEquals([out.from, out.to], [iso(7 * 24 * 3_600_000), iso(0)]);
  assertEquals([out.page.totalItems, out.items[0]?.historyItemKey], [g?.commands, "2"]);
  assertEquals(computeExecutionsUrl({ since: "24h", filters: {}, order: "rss" }), "app/api/compute/executions?since=24h&order=rss");
});

test("retention deleting the watermark row between pages cannot let a reused rowid join the pinned set", () => {
  const db = freshDb();
  insert(db, { key: "10", cpuUs: 10_000_000 });
  insert(db, { key: "05", cpuUs: 5_000_000 });
  insert(db, { key: "old", cpuUs: 1_000_000, at: iso(2 * 3_600_000) });
  const first = computeExecutions(db, { ...q({ limit: "1" }), nowMs: NOW });
  // Retention removes the highest-rowid row (the page-1 watermark); SQLite would then hand its rowid
  // to the next insert, which must still be excluded from the pinned membership.
  db.run("DELETE FROM compute_command_usage WHERE history_item_key = 'old'");
  insert(db, { key: "20", cpuUs: 20_000_000, at: iso(30_000) });
  const next = computeExecutions(db, { ...q({ limit: "5", cursor: first.page.endCursor ?? "" }), nowMs: NOW + 1_000 });
  assertEquals(next.page.totalItems, 2);
  assertEquals(next.items.map((e) => e.historyItemKey), ["05"]);
});

test("following page.endCursor alone continues a non-24h listing (since inferred from the cursor's span)", () => {
  const db = freshDb();
  insert(db, { key: "1", cpuUs: 3_000_000, at: iso(3 * 86_400_000) });
  insert(db, { key: "2", cpuUs: 2_000_000, at: iso(4 * 86_400_000) });
  insert(db, { key: "3", cpuUs: 1_000_000, at: iso(5 * 86_400_000) });
  const first = computeExecutions(db, { ...q({ since: "7d", limit: "1" }), nowMs: NOW });
  assertEquals(first.items.map((e) => e.historyItemKey), ["1"]);
  const cursor = first.page.endCursor ?? "";
  const parsed = parseComputeExecutionsQuery({ cursor, order: "cpu", limit: "1" });
  assertEquals(parsed.ok, true);
  if (!parsed.ok) return;
  assertEquals(parsed.value.since, "7d");
  const next = computeExecutions(db, { ...parsed.value, nowMs: NOW + 60_000 });
  assertEquals(next.items.map((e) => e.historyItemKey), ["2"]);
  assertEquals(parseComputeExecutionsQuery({ cursor, since: "24h" }).ok, false, "an explicit since must still agree with the cursor");
});

test("following page.endCursor alone keeps the listing's filters; a conflicting filter is rejected", () => {
  const db = freshDb();
  insert(db, { key: "1", cpuUs: 5_000_000, family: "npm" });
  insert(db, { key: "2", cpuUs: 4_000_000, family: "git" });
  insert(db, { key: "3", cpuUs: 3_000_000, family: "npm" });
  const first = computeExecutions(db, { ...q({ command: "npm", limit: "1" }), nowMs: NOW });
  assertEquals(first.items.map((e) => e.historyItemKey), ["1"]);
  assertEquals(first.page.totalItems, 2);
  const cursor = first.page.endCursor ?? "";
  const parsed = parseComputeExecutionsQuery({ cursor, limit: "1" });
  assertEquals(parsed.ok, true);
  if (!parsed.ok) return;
  assertEquals(parsed.value.filters, { command: "npm" });
  const next = computeExecutions(db, { ...parsed.value, nowMs: NOW });
  assertEquals(next.items.map((e) => e.historyItemKey), ["3"]);
  assertEquals(next.page.totalItems, 2);
  assertEquals(parseComputeExecutionsQuery({ cursor, command: "npm" }).ok, true, "restating the same filters is fine");
  assertEquals(parseComputeExecutionsQuery({ cursor, command: "git" }).ok, false, "a different filter value conflicts");
  assertEquals(parseComputeExecutionsQuery({ cursor, command: "npm", kind: "x" }).ok, false, "an extra filter conflicts");
});

test("a cursor with a missing or invalid filter record is malformed", () => {
  const enc = (o: Record<string, unknown>) => Buffer.from(JSON.stringify(o), "utf8").toString("base64url");
  const base = { o: "cpu", f: "2026-12-19T12:00:00.000Z", t: "2026-12-20T12:00:00.000Z", s: 1, v: 1, a: "A", h: "1" };
  for (const q of [undefined, null, [], { bogus: "x" }, { command: 1 }, { command: "" }]) {
    assertEquals(parseComputeExecutionsQuery({ cursor: enc({ ...base, q }) }).ok, false, JSON.stringify(q));
  }
  assertEquals(parseComputeExecutionsQuery({ cursor: enc({ ...base, q: { command: "npm" } }) }).ok, true);
});

test("cursor-only continuation keeps a wall or RSS ordering (order inferred from the cursor)", () => {
  const db = freshDb();
  for (let i = 0; i < 5; i++) insert(db, { inst: "A", key: String(i), cpuUs: 1_000_000 * (5 - i), wallUs: 1_000 * i, rss: 10 * i });
  for (const order of ["wall", "rss"] as const) {
    const first = computeExecutions(db, { ...q({ order, limit: "2" }), nowMs: NOW });
    const cursor = first.page.endCursor ?? "";
    const p = parseComputeExecutionsQuery({ cursor, limit: "2" });
    assertEquals(p.ok, true, order);
    if (!p.ok) return;
    assertEquals(p.value.order, order);
    const next = computeExecutions(db, { ...p.value, nowMs: NOW });
    assertEquals([...first.items, ...next.items].map((e) => e.historyItemKey), ["4", "3", "2", "1"]);
    assertEquals(parseComputeExecutionsQuery({ cursor, order: "cpu" }).ok, false, "explicit mismatched order still rejected");
  }
});

test("a breakdown link pins its insertion watermark: a late insert inside the window does not join the drill-down", () => {
  const db = freshDb();
  insert(db, { key: "1", family: "git" });
  const g = computeBreakdown(db, { since: "24h", by: "command", nowMs: NOW }).groups.find((x) => x.key === "git");
  assertEquals(g?.commands, 1);
  // Collected later, but produced INSIDE the breakdown's window.
  insert(db, { key: "2", family: "git", at: iso(60_000) });
  const query = Object.fromEntries(new URL(g?.executionsUrl ?? "", "http://localhost/").searchParams);
  const out = computeExecutions(db, { ...q(query), nowMs: NOW + 60_000 });
  assertEquals([out.page.totalItems, out.items.map((e) => e.historyItemKey)], [1, ["1"]]);
  // Without the watermark the same window would see both — the pin is what keeps the counts equal.
  const { asOf: _drop, ...unpinned } = query;
  assertEquals(computeExecutions(db, { ...q(unpinned), nowMs: NOW + 60_000 }).page.totalItems, 2);
  for (const bad of ["-1", "1.5", "x", "99999999999999999999"]) assertEquals(parseComputeExecutionsQuery({ asOf: bad }).ok, false, bad);
});

test("an asOf that disagrees with the cursor's membership snapshot is rejected", () => {
  const db = freshDb();
  insert(db, { key: "1" });
  insert(db, { key: "2" });
  const cursor = computeExecutions(db, { ...q({ limit: "1" }), nowMs: NOW }).page.endCursor ?? "";
  assertEquals(parseComputeExecutionsQuery({ cursor, asOf: "2" }).ok, true);
  assertEquals(parseComputeExecutionsQuery({ cursor, asOf: "1" }).ok, false);
});

test("drill-down links are app-mount-relative: they resolve under the embedded console mount and standalone", () => {
  const db = freshDb();
  insert(db, { inst: "A", key: "7", family: "git" });
  const g = computeBreakdown(db, { since: "24h", by: "command", nowMs: NOW }).groups[0];
  const e = computeExecutions(db, { ...q({}), nowMs: NOW }).items[0];
  for (const link of [g?.executionsUrl ?? "", e?.historyUrl ?? ""]) {
    assertEquals(link.startsWith("/"), false, link);
    const mounted = new URL(link, "https://example.com/console/app-view/Workforce/");
    assertEquals(mounted.pathname.startsWith("/console/app-view/Workforce/app/api/"), true, mounted.href);
    assertEquals(new URL(link, "https://example.com/").pathname.startsWith("/app/api/"), true);
  }
  // The embedded round trip: the mounted executions link parses back to the same listing.
  const back = Object.fromEntries(new URL(g?.executionsUrl ?? "", "https://example.com/console/app-view/Workforce/").searchParams);
  assertEquals(computeExecutions(db, { ...q(back), nowMs: NOW }).page.totalItems, g?.commands);
});
