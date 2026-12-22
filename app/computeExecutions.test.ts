// Tests for the compute executions drill-down (issue #1560): stable ties and keyset pages, invalid
// filters, status filters, expired (deleted) history, missing measurements, and that a filtered
// execution list adds up to the filtered aggregate. Access control is tested on the door
// (operations/listComputeExecutions.test.ts).
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { SqliteDb } from "@nanobpm/urban";
import { assert, assertEquals } from "#test-assert";
import { applyMigrationSet, readMigrationSetFromDisk } from "../test/migrations.ts";
import { decodeCursor, encodeCursor, HISTORY_RETENTION_MS, listComputeExecutions, parseExecutionFilters, parseExecutionSort, parseExecutionsLimit } from "./computeExecutions.ts";
import { computeSummary } from "./computeUsage.ts";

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

interface Ins {
  aik?: string;
  key: string;
  at?: string;
  cpuUs?: number;
  wallUs?: number;
  rss?: number | null;
  state?: string;
  status?: string;
  root?: string | null;
}

function insert(db: SqliteDb, r: Ins): void {
  const measured = (r.state ?? "measured") === "measured";
  const at = r.at ?? iso(60_000);
  db.run(
    `INSERT INTO compute_command_usage (agent_instance_key, history_item_key, job_key, root_process_instance_key, process_instance_key, element_id, produced_at, commit_status,
       command_family, measurement_state, wall_us, cpu_us, max_rss_bytes, collected_at, updated_at)
     VALUES (?, ?, 'J1', ?, ?, 'implement', ?, ?, 'npm', ?, ?, ?, ?, ?, ?)`,
    [
      r.aik ?? "A",
      r.key,
      r.root === undefined ? "P1" : r.root,
      r.root === undefined ? "P1" : r.root,
      at,
      r.status ?? "COMMITTED",
      r.state ?? "measured",
      measured ? (r.wallUs ?? 2_000_000) : null,
      measured ? (r.cpuUs ?? 1_000_000) : null,
      measured ? (r.rss === undefined ? 100 : r.rss) : null,
      at,
      at,
    ],
  );
}

test("parsers validate sort, limit, cursor and closed-domain filters", () => {
  assertEquals(parseExecutionSort(undefined), "cpu");
  assertEquals(parseExecutionSort("rss"), "rss");
  assertEquals(parseExecutionSort("memory"), null);
  assertEquals(parseExecutionsLimit(undefined), 50);
  assertEquals(parseExecutionsLimit("200"), 200);
  for (const bad of ["0", "201", "-1", "1.5", "x", "", "  "]) assertEquals(parseExecutionsLimit(bad), null);
  assertEquals(decodeCursor(undefined), { ok: true, value: null });
  assertEquals(decodeCursor("not-a-cursor").ok, false);
  assertEquals(decodeCursor(Buffer.from('["x","a","h"]').toString("base64url")).ok, false);
  // A blank cursor is not "no cursor": it must not silently restart at page 1.
  for (const blank of ["", "  "]) assertEquals(decodeCursor(blank).ok, false);
  // A cursor without its window bounds (or with an inverted window) is rejected.
  assertEquals(decodeCursor(Buffer.from('[5,"A","h"]').toString("base64url")).ok, false);
  assertEquals(decodeCursor(Buffer.from('[5,"A","h",10,5]').toString("base64url")).ok, false);
  // A cursor must name a known sort, and its window must lie inside the JavaScript Date range.
  assertEquals(decodeCursor(Buffer.from('[5,"A","h",1,2]').toString("base64url")).ok, false);
  assertEquals(decodeCursor(Buffer.from('[5,"A","h","memory",1,2]').toString("base64url")).ok, false);
  const max = Number.MAX_SAFE_INTEGER;
  assertEquals(decodeCursor(encodeCursor({ v: 5, a: "A", h: "h", sort: "cpu", fromMs: max - 86_400_000, toMs: max })).ok, false);
  assertEquals(decodeCursor(encodeCursor({ v: 5, a: "A", h: "h", sort: "cpu", fromMs: -max, toMs: -max + 1 })).ok, false);
  const k = { v: 5, a: "A", h: "h", sort: "cpu" as const, fromMs: 1, toMs: 2 };
  assertEquals(decodeCursor(encodeCursor(k)), { ok: true, value: k });
  assertEquals(parseExecutionFilters({ status: "COMMITTED", repo: "o/r", since: "7d" }), { ok: true, value: { status: "COMMITTED", repo: "o/r" } });
  assertEquals(parseExecutionFilters({ status: "unknown" }).ok, true);
  assertEquals(parseExecutionFilters({ status: "DONE" }).ok, false);
  assertEquals(parseExecutionFilters({ repoSource: "guess" }).ok, false);
  assertEquals(parseExecutionFilters({ agent: "  " }).ok, false);
});

test("orders by the chosen measure with stable ties and unmeasured last, paging without gaps or repeats", () => {
  const db = freshDb();
  insert(db, { key: "h3", cpuUs: 5_000_000 });
  insert(db, { key: "h1", cpuUs: 5_000_000 });
  insert(db, { aik: "B", key: "h0", cpuUs: 5_000_000 });
  insert(db, { key: "h2", cpuUs: 9_000_000 });
  insert(db, { key: "h4", state: "absent" });
  insert(db, { key: "h5", rss: null });
  const all: string[] = [];
  let cursor = null;
  for (;;) {
    const p = listComputeExecutions(db, { since: "24h", nowMs: NOW, limit: 2, cursor });
    if (cursor === null) assertEquals(p.page.totalItems, 6);
    all.push(...p.items.map((i) => `${i.agentInstanceKey}/${i.historyItemKey}`));
    if (p.page.nextCursor === null) break;
    const d = decodeCursor(p.page.nextCursor);
    assert(d.ok);
    cursor = d.value;
    // A row arriving between page reads ranks first and never shifts the following pages.
    insert(db, { key: `late-${all.length}`, cpuUs: 99_000_000, at: iso(1000) });
  }
  assertEquals(all, ["A/h2", "A/h1", "A/h3", "B/h0", "A/h5", "A/h4"]);
  const rss = listComputeExecutions(db, { since: "24h", nowMs: NOW, sort: "rss", filters: { command: "npm" } });
  // h5 is measured but has no RSS, h4 is unmeasured: both sort last, on the primary key.
  assertEquals(rss.items.slice(-2).map((i) => i.historyItemKey), ["h4", "h5"]);
  const unmeasured = rss.items.find((i) => i.historyItemKey === "h4");
  assertEquals([unmeasured?.cpuSeconds, unmeasured?.wallSeconds, unmeasured?.maxRssBytes, unmeasured?.measurementState], [null, null, null, "absent"]);
});

test("status filters select the matching commit status and the list adds up to the aggregate", () => {
  const db = freshDb();
  insert(db, { key: "a", status: "COMMITTED", cpuUs: 2_000_000 });
  insert(db, { key: "b", status: "DISCARDED", cpuUs: 3_000_000 });
  insert(db, { key: "c", status: "PENDING", cpuUs: 4_000_000 });
  const p = listComputeExecutions(db, { since: "24h", nowMs: NOW, filters: { status: "DISCARDED" } });
  assertEquals(
    p.items.map((i) => [i.historyItemKey, i.status]),
    [["b", "DISCARDED"]],
  );
  const s = computeSummary(db, { since: "24h", nowMs: NOW, filters: { status: "DISCARDED" } });
  assertEquals(
    p.items.reduce((n, i) => n + (i.cpuSeconds ?? 0), 0),
    s.totals.cpuSeconds,
  );
  assertEquals(p.page.totalItems, s.totals.commands);
});

test("carries identifiers and a transcript link, never command text; expired or unlinked history has no link", () => {
  const db = freshDb();
  insert(db, { key: "fresh", at: iso(60_000) });
  insert(db, { key: "old", at: iso(HISTORY_RETENTION_MS + 60_000) });
  insert(db, { key: "orphan", root: null });
  const p = listComputeExecutions(db, { since: "7d", nowMs: NOW });
  const by = new Map(p.items.map((i) => [i.historyItemKey, i]));
  const fresh = by.get("fresh");
  assertEquals([fresh?.history, fresh?.transcriptPath, fresh?.agentInstanceKey, fresh?.jobKey, fresh?.rootProcessInstanceKey, fresh?.stage], ["available", "/app/pages/cockpit#/cockpit/P1/agent/A", "A", "J1", "P1", "implement"]);
  assertEquals([by.get("old")?.history, by.get("old")?.transcriptPath], ["expired", null]);
  assertEquals([by.get("orphan")?.history, by.get("orphan")?.transcriptPath], ["available", null]);
  for (const i of p.items) for (const k of Object.keys(i)) assert(!/output|argv|stdout|stderr|env|commandLine/i.test(k), `unexpected field ${k}`);
});

test("an empty window returns an empty last page", () => {
  const p = listComputeExecutions(freshDb(), { since: "24h", nowMs: NOW });
  assertEquals([p.page.totalItems, p.items, p.page.nextCursor], [0, [], null]);
});

test("later pages keep page 1's time window even as the clock advances", () => {
  const db = freshDb();
  const DAY = 24 * 3600_000;
  // h-old sits just inside the 24h window at page 1 and would age out by page 2 on a clock-relative window.
  insert(db, { key: "h-new", cpuUs: 9_000_000, at: iso(60_000) });
  insert(db, { key: "h-old", cpuUs: 1_000_000, at: iso(DAY - 1000) });
  const p1 = listComputeExecutions(db, { since: "24h", nowMs: NOW, limit: 1 });
  assertEquals(p1.items.map((i) => i.historyItemKey), ["h-new"]);
  const d = decodeCursor(p1.page.nextCursor);
  assert(d.ok);
  const p2 = listComputeExecutions(db, { since: "24h", nowMs: NOW + 3600_000, limit: 1, cursor: d.value });
  assertEquals(p2.items.map((i) => i.historyItemKey), ["h-old"]);
  assertEquals([p2.from, p2.to], [p1.from, p1.to]);
});
