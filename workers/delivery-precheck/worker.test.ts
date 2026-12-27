import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { noopLog } from "../../test/log.ts";
import { recordDeferredFollowUp } from "../../app/deferredFollowUp.ts";
import { settlePrecheckedFeatureRun, settleSkippedFeatureRun } from "../../app/feature.ts";
import handler from "./worker.ts";

// A minimal store whose exec honours the CAS predicate, so a re-seed between read and write is modelled.
function store(rows: Array<Record<string, unknown>>) {
  return {
    open: () => ({
      exec: (sql: string, params: unknown[]) => {
        assert.match(sql, /WHERE "feature_key" = \? AND "process_key" = \?$/);
        const [outcome, label, updated_at, fk, pk] = params;
        let changed = 0;
        for (const r of rows) {
          if (r.feature_key === fk && r.process_key === pk) {
            Object.assign(r, { status: "skipped", outcome, delivery_label: label, updated_at });
            changed += 1;
          }
        }
        return Promise.resolve({ changed });
      },
      query: (_sql: string, params: unknown[]) => Promise.resolve(rows.filter((r) => r.feature_key === params[0])),
    }),
  } as unknown as Parameters<typeof settleSkippedFeatureRun>[0];
}

test("delivery-precheck: settles only the job's own run incarnation, atomically (#1254 review)", async () => {
  const rows: Array<Record<string, unknown>> = [{ feature_key: "o/r#1", process_key: "42", status: "running" }];
  assert.equal(await settleSkippedFeatureRun(store(rows), "o/r#1", "42", "ev", "already delivered"), true);
  assert.equal(rows[0].status, "skipped");
});

test("delivery-precheck: a replacement incarnation (new or NULL key) is never clobbered", async () => {
  for (const key of ["43", null]) {
    const rows: Array<Record<string, unknown>> = [{ feature_key: "o/r#1", process_key: key, status: "running" }];
    assert.equal(await settleSkippedFeatureRun(store(rows), "o/r#1", "42", "ev", "x"), false);
    assert.equal(rows[0].status, "running");
  }
});

test("delivery-precheck: an unknown job instance key fails closed without writing", async () => {
  const rows: Array<Record<string, unknown>> = [{ feature_key: "o/r#1", process_key: "", status: "running" }];
  assert.equal(await settleSkippedFeatureRun(store(rows), "o/r#1", "", "ev", "x"), false);
  assert.equal(rows[0].status, "running");
});

test("delivery-precheck: completion before key publication is deferred (retry), never dropped (PR #1258 review)", async () => {
  const rows: Array<Record<string, unknown>> = [{ feature_key: "o/r#1", process_key: null, status: "running" }];
  assert.equal(await settlePrecheckedFeatureRun(store(rows), "o/r#1", "42", "ev", "superseded"), "pending-key");
  assert.equal(rows[0]?.status, "running");
  rows[0] = { ...rows[0], process_key: "42" };
  assert.equal(await settlePrecheckedFeatureRun(store(rows), "o/r#1", "42", "ev", "superseded"), "settled");
  assert.equal(rows[0]?.delivery_label, "superseded");
});

test("delivery-precheck: a replacement incarnation or missing row is stale, not retried", async () => {
  assert.equal(await settlePrecheckedFeatureRun(store([{ feature_key: "o/r#1", process_key: "43" }]), "o/r#1", "42", "ev", "x"), "stale");
  assert.equal(await settlePrecheckedFeatureRun(store([]), "o/r#1", "42", "ev", "x"), "stale");
  assert.equal(await settlePrecheckedFeatureRun(store([{ feature_key: "o/r#1", process_key: null }]), "o/r#1", "", "ev", "x"), "stale");
});

// Issue #2028: run the real handler over a stubbed GitHub and a real Deferred read model.
async function precheckDeferred(issue: Record<string, unknown>, opts: { failComment?: boolean; duringReads?: (reopen: () => void) => void } = {}) {
  const raw = new DatabaseSync(":memory:");
  for (const f of ["265_deferred_followups.sql", "267_deferred_followups_filed_at_provenance.sql"]) {
    raw.exec(readFileSync(new URL(`../../db/migrations/${f}`, import.meta.url), "utf8"));
  }
  const db = {
    run: (sql: string, params: unknown[] = []) => raw.prepare(sql).run(...(params as never[])),
    all: <T>(sql: string, params: unknown[] = []) => raw.prepare(sql).all(...(params as never[])) as T[],
  };
  const row = { repo: "o/r", number: 1, url: "https://github.com/o/r/issues/1", title: "t", sourcePrUrl: null, sourceSha7: null };
  recordDeferredFollowUp(db, row);
  const rows = [{ feature_key: "o/r#1", process_key: "42", status: "running" }];
  const env = { transport: process.env.NANO_PR_GITHUB_TRANSPORT, token: process.env.GITHUB_TOKEN };
  const prevFetch = globalThis.fetch;
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  process.env.GITHUB_TOKEN = "t";
  const calls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = `${(init?.method ?? "GET").toUpperCase()} ${new URL(String(url)).pathname}`;
    calls.push(call);
    if (call === "GET /repos/o/r/issues/1") return Response.json(issue);
    if (call === "GET /repos/o/r/issues/1/timeline") opts.duringReads?.(() => recordDeferredFollowUp(db, row, { authoritative: true }));
    if (call.startsWith("POST")) return opts.failComment ? new Response("{}", { status: 403 }) : Response.json({ id: 1 }, { status: 201 });
    return Response.json([]);
  }) as typeof fetch;
  try {
    const app = { data: { ...(store(rows) as object), source: () => ({ db }) }, log: noopLog() };
    const job = { jobKey: "j", processInstanceKey: "42", variables: { featureKey: "o/r#1", repo: "o/r", issueNumber: 1, claimIssue: true } };
    const out = await handler(job as never, app as never);
    return { verdict: out.deliveryVerdict, calls, open: db.all<{ issue_key: string }>("SELECT issue_key FROM deferred_followups_open").map((r) => r.issue_key) };
  } finally {
    globalThis.fetch = prevFetch;
    if (env.transport === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = env.transport;
    if (env.token === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = env.token;
  }
}

test("#2028 delivery-precheck: an already-closed issue closes its Deferred row, with no re-read or PATCH, even when the comment fails", async () => {
  for (const failComment of [false, true]) {
    const r = await precheckDeferred({ state: "closed" }, { failComment });
    assert.equal(r.verdict, "already-delivered");
    assert.deepEqual(r.open, []);
    assert.equal(r.calls.filter((c) => c === "GET /repos/o/r/issues/1").length, 1);
    assert.ok(!r.calls.some((c) => c.startsWith("PATCH")));
  }
});

test("#2028 delivery-precheck: an open superseded issue keeps its Deferred row open", async () => {
  const r = await precheckDeferred({ state: "open", sub_issues_summary: { total: 1 } });
  assert.equal(r.verdict, "superseded");
  assert.deepEqual(r.open, ["o/r#1"]);
});

test("#2028 delivery-precheck: a reopen a refresh recorded during the reads is not overwritten by the older 'closed'", async () => {
  const r = await precheckDeferred({ state: "closed" }, { duringReads: (reopen) => reopen() });
  assert.deepEqual(r.open, ["o/r#1"]);
});
