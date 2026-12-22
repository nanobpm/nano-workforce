// Issue #1794 review: the scope classifier's ruling view is rebuilt from LIVE `pr_adjudications`
// before every classifier run, never trusted from the process-scoped caches.
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { assertEquals } from "#test-assert";
import { adjudicationFingerprint, type PrAdjudicationRow, rebuildScopeRulings } from "../../app/adjudications.ts";
import { parseScopeRulings, recordScopeRuling, scopeRulingQuestion } from "../../app/scopeRuling.ts";
import handler from "./worker.ts";

const q = (issue: number) => scopeRulingQuestion({ repo: "o/r", prNumber: 1, req: { issue, remainder: "CLI deferred", evidence: [] } });
const ctx = (answer: string, question: string) => `${answer}\n\n---\nRuling context (the scope question this answer decided; honour it only for the same affected issue and material scope):\n${question}`;

let nextId = 1;
function row(question: string, answer: string, over: Partial<PrAdjudicationRow> = {}): PrAdjudicationRow {
  return {
    id: nextId++,
    pr_key: "o/r#1",
    question_fingerprint: adjudicationFingerprint(question),
    answer,
    adjudicated_by: "op",
    adjudicated_kind: "human",
    adjudicated_at: "2026-01-01T00:00:00Z",
    invalidated_at: null,
    source_completion_id: null,
    ...over,
  };
}

test("a reverted (tombstoned) ruling is dropped from the ledger AND the legacy scopeAnswer", () => {
  const ledger = recordScopeRuling(null, { question: q(12), answer: "close it", answeredBy: "operator" });
  const view = rebuildScopeRulings([row(q(12), "close it", { invalidated_at: "2026-01-02T00:00:00Z" })], parseScopeRulings(ledger).map((e) => e.question), {
    scopeAnswer: ctx("close it", q(12)),
    scopeAnsweredBy: "operator",
  });
  assertEquals(view, { scopeRulings: null, scopeAnswer: null, scopeAnsweredBy: null });
});

test("a ruling with no adjudication row at all is dropped (fails closed)", () => {
  const ledger = recordScopeRuling(null, { question: q(12), answer: "close it", answeredBy: "operator" });
  const view = rebuildScopeRulings([], parseScopeRulings(ledger).map((e) => e.question), { scopeAnswer: "close it", scopeAnsweredBy: "operator" });
  assertEquals(view, { scopeRulings: null, scopeAnswer: null, scopeAnsweredBy: null });
});

test("a live legacy scopeAnswer is kept verbatim", () => {
  const view = rebuildScopeRulings([row(q(12), "close it")], [], { scopeAnswer: ctx("close it", q(12)), scopeAnsweredBy: "operator" });
  assertEquals(view.scopeAnswer, ctx("close it", q(12)));
  assertEquals(view.scopeAnsweredBy, "operator");
});

test("the live row's answer wins over an older answer re-folded into the cached ledger (auto-apply overwrite)", () => {
  // The cache holds the stale auto-applied answer; the store holds the operator's newer correction.
  const stale = recordScopeRuling(null, { question: q(12), answer: "keep it open", answeredBy: "operator" });
  const view = rebuildScopeRulings([row(q(12), "close it, rest is a non-goal")], parseScopeRulings(stale).map((e) => e.question), {});
  const entries = parseScopeRulings(view.scopeRulings);
  assertEquals(entries.length, 1);
  assertEquals(entries[0]?.answer, "close it, rest is a non-goal");
  assertEquals(entries[0]?.answeredBy, "operator");
});

test("a live operator ruling the cache lost (crash before the result persisted) is restored from the escalation question", () => {
  const view = rebuildScopeRulings([row(q(12), "close it"), row(q(13), "part of")], [q(12), q(13)], {});
  const entries = parseScopeRulings(view.scopeRulings);
  assertEquals(entries.map((e) => [e.issue, e.answer]).sort(), [
    [12, "close it"],
    [13, "part of"],
  ]);
});

test("an agent-kind adjudication never becomes a ledger ruling", () => {
  const view = rebuildScopeRulings([row(q(12), "close it", { adjudicated_kind: "agent" })], [q(12)], {});
  assertEquals(view.scopeRulings, null);
});

test("non-scope escalation questions never enter the ledger", () => {
  const other = "Should getUser() throw or return null?";
  const view = rebuildScopeRulings([row(other, "throw")], [other], {});
  assertEquals(view.scopeRulings, null);
});

test("a cached legacy scopeAnswer is dropped when the live row is agent-authored", () => {
  const view = rebuildScopeRulings([row(q(12), "close it", { adjudicated_kind: "agent" })], [], { scopeAnswer: ctx("close it", q(12)), scopeAnsweredBy: "operator" });
  assertEquals(view, { scopeRulings: null, scopeAnswer: null, scopeAnsweredBy: null });
});

test("a cached legacy scopeAnswer is dropped when the live operator row decided a different answer", () => {
  const view = rebuildScopeRulings([row(q(12), "keep it open")], [], { scopeAnswer: ctx("close it", q(12)), scopeAnsweredBy: "operator" });
  assertEquals(view.scopeAnswer, null);
  assertEquals(view.scopeAnsweredBy, null);
});

test("a question with a RETIRED/unsupported marker is rejected in the ledger and the scopeAnswer fallback, but a markerless one is kept", () => {
  const fresh = q(12);
  const retired = fresh.replace(/nwf:scope-ruling v=\d+/, "nwf:scope-ruling v=1");
  assertEquals(retired === fresh, false, "fixture must carry a retired marker version");
  const view = rebuildScopeRulings([row(retired, "close it")], [retired], { scopeAnswer: ctx("close it", retired), scopeAnsweredBy: "operator" });
  assertEquals(view, { scopeRulings: null, scopeAnswer: null, scopeAnsweredBy: null });
  assertEquals(recordScopeRuling(null, { question: retired, answer: "close it", answeredBy: "operator" }), undefined);
  const plain = "Scope integrity: may this PR close #12?";
  const kept = rebuildScopeRulings([row(plain, "close it")], [plain], { scopeAnswer: ctx("close it", plain), scopeAnsweredBy: "operator" });
  assertEquals(parseScopeRulings(kept.scopeRulings).map((e) => e.answer), ["close it"]);
  assertEquals(kept.scopeAnswer, ctx("close it", plain));
});

test("two historical wordings of one markerless question (case/whitespace only) yield ONE entry, the newest wording", () => {
  const older = "Scope integrity: may this PR close o/r#12 while the CLI is deferred?";
  const newer = "Scope integrity:  MAY this PR close o/r#12 while the CLI is deferred?";
  const view = rebuildScopeRulings([row(older, "close it")], [older, newer], {});
  const entries = parseScopeRulings(view.scopeRulings);
  assertEquals(entries.length, 1);
  assertEquals(entries[0]?.question, newer);
});

test("the pr.scope-rulings handler reads only the requested PR's adjudications and escalations", async () => {
  const dir = testTmpDir("nwf-scope-rulings-");
  const app = await bootPreMigrated(resolve(import.meta.dirname, "..", ".."), { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    const ts = "2026-01-01T00:00:00Z";
    const seeds: [string, number, number][] = [
      ["o/r#1", 1, 12],
      ["o/r#2", 2, 34],
    ];
    for (const [prKey, num, issue] of seeds) {
      const question = scopeRulingQuestion({ repo: "o/r", prNumber: num, req: { issue, remainder: "CLI deferred", evidence: [] } });
      await app.db.table("pull_requests", "pr_key").insert({ pr_key: prKey, repo: "o/r", number: num, url: "u", status: "converging", current_round: 1, created_at: ts, updated_at: ts });
      await app.db.table("escalations", "id").insert({ pr_key: prKey, round_no: 1, kind: "question", question, answer: `ruling ${issue}`, status: "answered", asked_at: ts });
      await app.db.table("pr_adjudications", "id").insert({
        pr_key: prKey, question_fingerprint: adjudicationFingerprint(question), answer: `ruling ${issue}`,
        adjudicated_by: "op", adjudicated_kind: "human", adjudicated_at: ts,
      });
    }
    const job = { jobKey: "J-1", type: "pr.scope-rulings", processInstanceKey: "PI-1", variables: { prKey: "o/r#1", scopeRulings: null, scopeAnswer: null, scopeAnsweredBy: null } };
    const out = (await handler(job as never, { data: app.db, log: { info: () => {}, warn: () => {}, error: () => {} } } as never)) as { scopeRulings: string | null };
    const entries = parseScopeRulings(out.scopeRulings);
    assertEquals(entries.map((e) => [e.issue, e.answer]), [[12, "ruling 12"]]);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the same ruling escalated twice (identical question, cached ledger already holding it) is recorded ONCE", () => {
  const cached = recordScopeRuling(null, { question: q(12), answer: "close it", answeredBy: "operator" });
  const questions = [...parseScopeRulings(cached).map((e) => e.question), q(12), q(12)];
  const view = rebuildScopeRulings([row(q(12), "close it"), row(q(12), "close it")], questions, {});
  assertEquals(parseScopeRulings(view.scopeRulings).map((e) => [e.issue, e.answer]), [[12, "close it"]]);
});
