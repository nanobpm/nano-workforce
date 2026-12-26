// Issue #2028: every nwf close path marks the issue's Deferred row closed, with no extra GitHub call.
// (The observed-closed follow-up paths are covered in followUps.test.ts.)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { checkDeliveredIssue, closeDeliveredIssue, noteRemainingScope } from "./deliveredIssue.ts";
import { deferredRevision, recordDeferredFollowUp, syncDeferredFollowUps } from "./deferredFollowUp.ts";
import { type Rest, settleIssueWithEvidence } from "./deliveryPrecheck.ts";
import { defaultCloseCompleted, defaultIssueClosure } from "./followUpGithub.ts";

function freshDb() {
  const db = new DatabaseSync(":memory:");
  for (const f of ["265_deferred_followups.sql", "267_deferred_followups_filed_at_provenance.sql"]) {
    db.exec(readFileSync(new URL(`../db/migrations/${f}`, import.meta.url), "utf8"));
  }
  const d = {
    run: (sql: string, params: unknown[] = []) => db.prepare(sql).run(...(params as never[])),
    all: <T>(sql: string, params: unknown[] = []) => db.prepare(sql).all(...(params as never[])) as T[],
  };
  recordDeferredFollowUp(d, { repo: "o/r", number: 7, url: "https://github.com/o/r/issues/7", title: "t", sourcePrUrl: null, sourceSha7: null });
  return d;
}
const openKeys = (db: ReturnType<typeof freshDb>) => db.all<{ issue_key: string }>("SELECT issue_key FROM deferred_followups_open").map((r) => r.issue_key);

function fakeRest(routes: Record<string, unknown>): { rest: Rest; calls: string[] } {
  const calls: string[] = [];
  const rest: Rest = async (method, path) => {
    const key = `${method} ${path.split("?")[0]}`;
    calls.push(key);
    if (!(key in routes)) throw new Error(`404 ${key}`);
    return routes[key];
  };
  return { rest, calls };
}

test("#2028 closeDeliveredIssue closes the Deferred row, with no extra GitHub call", async () => {
  const db = freshDb();
  const routes = { "GET repos/o/r/issues/7": { state: "open" }, "GET repos/o/r/issues/7/comments": [], "POST repos/o/r/issues/7/comments": { id: 1 }, "PATCH repos/o/r/issues/7": { state: "closed" } };
  const { rest, calls } = fakeRest(routes);
  await closeDeliveredIssue(rest, "o/r", 7, ["https://github.com/o/r/pull/9"], null, "classifier", db);
  assert.deepEqual(openKeys(db), []);
  const without = fakeRest(routes);
  await closeDeliveredIssue(without.rest, "o/r", 7, ["https://github.com/o/r/pull/9"], null, "classifier");
  assert.deepEqual(calls, without.calls);
});

// An already-closed read (closed by a human, or a retry after a PATCH whose response was lost): the row
// closes from that one read, with no evidence comment and no re-close.
const observers: Array<[string, (rest: Rest, db: ReturnType<typeof freshDb>) => Promise<unknown>]> = [
  ["closeDeliveredIssue", (rest, db) => closeDeliveredIssue(rest, "o/r", 7, ["u"], null, "classifier", db)],
  ["noteRemainingScope", (rest, db) => noteRemainingScope(rest, "o/r", 7, ["u"], "docs", db)],
  ["checkDeliveredIssue", (rest, db) => checkDeliveredIssue(rest, "o/r", 7, ["o/r#9"], db)],
  ["defaultIssueClosure", (rest, db) => defaultIssueClosure("", rest, db)("o/r", 7)],
];
for (const [name, observe] of observers) {
  test(`#2028 ${name}: an issue observed already closed closes its Deferred row from the one read`, async () => {
    const db = freshDb();
    const { rest, calls } = fakeRest({ "GET repos/o/r/issues/7": { state: "closed", state_reason: "not_planned" } });
    await observe(rest, db);
    assert.deepEqual(openKeys(db), []);
    assert.deepEqual(calls, ["GET repos/o/r/issues/7"]);
  });
}

// The read's "closed" is older than a reopen a refresh recorded while it was in flight: the reopen wins.
for (const [name, observe] of observers) {
  test(`#2028 ${name}: an older 'closed' read never overwrites a reopen recorded while it was in flight`, async () => {
    const db = freshDb();
    await observe(async () => {
      syncDeferredFollowUps(db, "o/r", [{ number: 7, url: "u", title: "t", body: "", createdAt: "2026-01-01T00:00:00Z" }], deferredRevision(db));
      return { state: "closed", state_reason: "not_planned" };
    }, db);
    assert.deepEqual(openKeys(db), ["o/r#7"]);
  });
}

test("#2028 settleIssueWithEvidence closes the Deferred row only when it closes the issue", async () => {
  const db = freshDb();
  const routes = { "POST repos/o/r/issues/7/comments": {}, "PATCH repos/o/r/issues/7": {} };
  await settleIssueWithEvidence(fakeRest(routes).rest, "o/r", 7, "superseded", "E", false, 0, db);
  assert.deepEqual(openKeys(db), ["o/r#7"]);
  const { rest, calls } = fakeRest(routes);
  await settleIssueWithEvidence(rest, "o/r", 7, "already-delivered", "E", true, 0, db);
  assert.deepEqual(openKeys(db), []);
  assert.equal(calls.filter((c) => c.startsWith("PATCH")).length, 1);
});

test("#2028 defaultCloseCompleted closes the Deferred row after the one PATCH", async () => {
  const db = freshDb();
  const calls: string[] = [];
  const close = defaultCloseCompleted("", async (method, path) => {
    calls.push(`${method} ${path}`);
    return {};
  }, db);
  await close("o/r", 7);
  assert.deepEqual(calls, ["PATCH repos/o/r/issues/7"]);
  assert.deepEqual(openKeys(db), []);
});
