// PR #1314 review: the held-PR queue-withdrawal pass must NOT scan the ever-growing history of
// review-only loops (every `merge_requested = 0` row) with one ledger read per row. These run the REAL
// SQL of `heldQueueWithdrawalCandidates` against SQLite and pin (1) the bound — only held, unmerged rows
// that ever recorded a queue attempt, live or recently updated, with an OUTSTANDING entry — and (2) the
// batching: exactly two statements per pass however many rows exist (no N+1).
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { DataLayer } from "@nanobpm/urban";
import { HELD_WITHDRAWAL_TERMINAL_WINDOW_MS, heldQueueWithdrawalCandidates } from "./mergeStage.ts";

const NOW = Date.parse("2026-12-17T00:00:00Z");
const RECENT = new Date(NOW - 60_000).toISOString();
const OLD = new Date(NOW - HELD_WITHDRAWAL_TERMINAL_WINDOW_MS - 60_000).toISOString();

function db(): { data: DataLayer; statements: string[]; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`CREATE TABLE pull_requests (pr_key TEXT PRIMARY KEY, repo TEXT, number INTEGER, status TEXT NOT NULL,
              merge_requested INTEGER, updated_at TEXT NOT NULL, process_key TEXT);
            CREATE TABLE merges (id INTEGER PRIMARY KEY AUTOINCREMENT, pr_key TEXT NOT NULL, outcome TEXT NOT NULL,
              method TEXT, detail TEXT, at TEXT NOT NULL);
            CREATE INDEX idx_merges_pr ON merges(pr_key);`);
  const statements: string[] = [];
  const data = {
    open: () => ({
      query: async (sql: string, params: unknown[] = []) => {
        statements.push(sql);
        // biome-ignore lint/suspicious/noExplicitAny: node:sqlite binds untyped params
        return raw.prepare(sql).all(...(params as any[]));
      },
    }),
  } as unknown as DataLayer;
  return { data, statements, raw };
}

function pr(raw: DatabaseSync, key: string, status: string, mergeRequested: number | null, updatedAt = RECENT) {
  raw.prepare("INSERT INTO pull_requests (pr_key, repo, number, status, merge_requested, updated_at) VALUES (?, 'o/r', 1, ?, ?, ?)")
    .run(key, status, mergeRequested, updatedAt);
}
function ledger(raw: DatabaseSync, key: string, outcome: string, at = RECENT) {
  raw.prepare("INSERT INTO merges (pr_key, outcome, at) VALUES (?, ?, ?)").run(key, outcome, at);
}

test("heldQueueWithdrawalCandidates: only held rows with an outstanding queue entry, live or recent", async () => {
  const { data, raw } = db();
  pr(raw, "live", "escalated", 0); ledger(raw, "live", "enqueue-posted");
  pr(raw, "queued", "queued", 0); ledger(raw, "queued", "queued");
  pr(raw, "recent-terminal", "abandoned", 0, RECENT); ledger(raw, "recent-terminal", "queued");
  pr(raw, "old-terminal", "converged", 0, OLD); ledger(raw, "old-terminal", "queued", OLD);
  pr(raw, "review-only", "converged", 0, RECENT); // never queued: historical review-only loop
  pr(raw, "cleared", "escalated", 0); ledger(raw, "cleared", "queued"); ledger(raw, "cleared", "dequeued");
  pr(raw, "merged", "merged", 0); ledger(raw, "merged", "queued");
  pr(raw, "not-held", "queued", 1); ledger(raw, "not-held", "queued");
  const keys = (await heldQueueWithdrawalCandidates(data, NOW)).map((r) => r.pr_key);
  assertEquals(keys, ["live", "queued", "recent-terminal"]);
});

test("heldQueueWithdrawalCandidates: two statements per pass regardless of row count (no N+1)", async () => {
  const { data, statements, raw } = db();
  for (let i = 0; i < 50; i++) {
    pr(raw, `h${i}`, "escalated", 0);
    ledger(raw, `h${i}`, "queued");
  }
  for (let i = 0; i < 200; i++) pr(raw, `ro${i}`, "converged", 0, OLD);
  assertEquals((await heldQueueWithdrawalCandidates(data, NOW)).length, 50);
  assertEquals(statements.length, 2);
});

test("heldQueueWithdrawalCandidates: no held candidate → one statement, no ledger read", async () => {
  const { data, statements, raw } = db();
  for (let i = 0; i < 20; i++) pr(raw, `ro${i}`, "converged", 0, RECENT);
  assertEquals(await heldQueueWithdrawalCandidates(data, NOW), []);
  assertEquals(statements.length, 1);
});
