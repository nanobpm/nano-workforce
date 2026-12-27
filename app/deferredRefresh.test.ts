// Issue #2025: the poller's periodic Deferred refresh, without any release gate.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, test } from "node:test";
import { type DeferredIssue, markDeferredClosed, recordDeferredFollowUp } from "./deferredFollowUp.ts";
import { DEFERRED_REFRESH_INTERVAL_MS, pollDeferredRefresh, resetDeferredRefreshForTests } from "./deferredRefresh.ts";
import { serialTx } from "./serialTx.ts";

function freshDb() {
  const db = new DatabaseSync(":memory:");
  for (const f of ["265_deferred_followups.sql", "267_deferred_followups_filed_at_provenance.sql"]) {
    db.exec(readFileSync(new URL(`../db/migrations/${f}`, import.meta.url), "utf8"));
  }
  return {
    run: (sql: string, params: unknown[] = []) => db.prepare(sql).run(...(params as never[])),
    all: <T>(sql: string, params: unknown[] = []) => db.prepare(sql).all(...(params as never[])) as T[],
  };
}
const openKeys = (db: ReturnType<typeof freshDb>) =>
  db.all<{ issue_key: string }>("SELECT issue_key FROM deferred_followups_open ORDER BY issue_key").map((r) => r.issue_key);
const row = (repo: string, number: number) => ({ repo, number, url: `https://github.com/${repo}/issues/${number}`, title: `t${number}`, sourcePrUrl: null, sourceSha7: null });
const gh = (repo: string, number: number): DeferredIssue => ({ number, url: `https://github.com/${repo}/issues/${number}`, title: `t${number}`, body: "", createdAt: "2026-12-01T00:00:00Z" });

beforeEach(() => resetDeferredRefreshForTests());

test("#2025 a closed issue leaves deferred_followups_open on the first refresh (stale rows clear after deploy)", async () => {
  const db = freshDb();
  recordDeferredFollowUp(db, row("o/a", 1));
  recordDeferredFollowUp(db, row("o/a", 2));
  const res = await pollDeferredRefresh(db, { listOpenDeferred: async () => [gh("o/a", 2)] }, 1_000);
  assert.deepEqual(res, { refreshed: ["o/a"], failed: [] });
  assert.deepEqual(openKeys(db), ["o/a#2"]);
});

test("#2025 a reopened issue comes back on a later refresh; refreshes are paced", async () => {
  const db = freshDb();
  recordDeferredFollowUp(db, row("o/a", 1));
  recordDeferredFollowUp(db, row("o/a", 2));
  let open = [gh("o/a", 2)];
  await pollDeferredRefresh(db, { listOpenDeferred: async () => open }, 0);
  open = [gh("o/a", 1), gh("o/a", 2)];
  assert.equal(await pollDeferredRefresh(db, { listOpenDeferred: async () => open }, DEFERRED_REFRESH_INTERVAL_MS - 1), null, "not due yet");
  assert.deepEqual(openKeys(db), ["o/a#2"]);
  await pollDeferredRefresh(db, { listOpenDeferred: async () => open }, DEFERRED_REFRESH_INTERVAL_MS);
  assert.deepEqual(openKeys(db), ["o/a#1", "o/a#2"]);
});

test("#2025 a listing error leaves that repo unchanged and other repos still refresh", async () => {
  const db = freshDb();
  recordDeferredFollowUp(db, row("o/a", 1));
  recordDeferredFollowUp(db, row("o/b", 1));
  recordDeferredFollowUp(db, row("o/c", 1));
  const res = await pollDeferredRefresh(db, {
    listOpenDeferred: async (repo) => {
      if (repo === "o/b") throw new Error("HTTP 502");
      return [];
    },
  });
  assert.deepEqual(res, { refreshed: ["o/a", "o/c"], failed: ["o/b"] });
  assert.deepEqual(openKeys(db), ["o/b#1"]);
});

test("#2025 a follow-up filed while a listing is in flight stays open", async () => {
  const db = freshDb();
  recordDeferredFollowUp(db, row("o/a", 1));
  await pollDeferredRefresh(db, {
    listOpenDeferred: async () => {
      recordDeferredFollowUp(db, row("o/a", 7)); // filed mid-listing, absent from the snapshot
      return [gh("o/a", 1)];
    },
  });
  assert.deepEqual(openKeys(db), ["o/a#1", "o/a#7"]);
});

test("#2025 markDeferredClosed closes the row nwf closed, and a stale in-flight listing cannot reopen it", async () => {
  const db = freshDb();
  recordDeferredFollowUp(db, row("O/A", 3));
  await pollDeferredRefresh(db, {
    listOpenDeferred: async () => {
      markDeferredClosed(db, "o/a", 3);
      return [gh("o/a", 3)];
    },
  });
  assert.deepEqual(openKeys(db), []);
});

test("#2025 a stale listing cannot reopen a row that was already closed when nwf closed it again", async () => {
  const db = freshDb();
  recordDeferredFollowUp(db, row("o/a", 3));
  markDeferredClosed(db, "o/a", 3); // locally closed; GitHub then reopens it
  await pollDeferredRefresh(db, {
    listOpenDeferred: async () => {
      markDeferredClosed(db, "o/a", 3); // nwf closes it again while the listing is in flight
      return [gh("o/a", 3)];
    },
  });
  assert.deepEqual(openKeys(db), []);
});

test("#2025 reopening a repo's sole issue after an empty listing restores it on a later refresh", async () => {
  const db = freshDb();
  recordDeferredFollowUp(db, row("o/a", 1));
  let open: DeferredIssue[] = [];
  await pollDeferredRefresh(db, { listOpenDeferred: async () => open }, 0);
  assert.deepEqual(openKeys(db), []);
  open = [gh("o/a", 1)];
  const res = await pollDeferredRefresh(db, { listOpenDeferred: async () => open }, DEFERRED_REFRESH_INTERVAL_MS);
  assert.deepEqual(res, { refreshed: ["o/a"], failed: [] });
  assert.deepEqual(openKeys(db), ["o/a#1"]);
});

test("#2025 a refresh never joins (and is rolled back with) another handler's suspended serialTx", async () => {
  const raw = new DatabaseSync(":memory:");
  for (const f of ["265_deferred_followups.sql", "267_deferred_followups_filed_at_provenance.sql"]) {
    raw.exec(readFileSync(new URL(`../db/migrations/${f}`, import.meta.url), "utf8"));
  }
  const db = {
    run: (sql: string, params: unknown[] = []) => raw.prepare(sql).run(...(params as never[])),
    all: <T>(sql: string, params: unknown[] = []) => raw.prepare(sql).all(...(params as never[])) as T[],
  };
  recordDeferredFollowUp(db, row("o/a", 1));
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const txSrc = {
    async tx<T>(fn: (t: unknown) => Promise<T>): Promise<T> {
      raw.exec("BEGIN");
      try {
        const out = await fn(raw);
        raw.exec("COMMIT");
        return out;
      } catch (err) {
        raw.exec("ROLLBACK");
        throw err;
      }
    },
  };
  const suspended = serialTx(txSrc, async () => {
    await gate;
    throw new Error("handler fails");
  });
  const refresh = pollDeferredRefresh(db, { listOpenDeferred: async () => [] });
  await new Promise((r) => setTimeout(r, 10));
  release();
  await assert.rejects(suspended);
  await refresh;
  assert.deepEqual(openKeys(db), []);
});
