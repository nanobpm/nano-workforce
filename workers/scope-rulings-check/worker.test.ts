// Issue #1821: the convergence commit re-checks the live scope-ruling set and reports a change.
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { assertEquals } from "#test-assert";
import { adjudicationFingerprint } from "../../app/adjudications.ts";
import { scopeRulingQuestion } from "../../app/scopeRuling.ts";
import handler, { scopeRulingsChanged } from "./worker.ts";
import { loadLiveScopeRulings } from "../scope-rulings/worker.ts";

test("scopeRulingsChanged treats blank and null as equal and flags any ledger/advisory difference", () => {
  assertEquals(scopeRulingsChanged({ scopeRulings: "", scopeAdvisories: undefined }, { scopeRulings: null, scopeAdvisories: null }), false);
  assertEquals(scopeRulingsChanged({ scopeRulings: "[1]" }, { scopeRulings: "[1]", scopeAdvisories: null }), false);
  assertEquals(scopeRulingsChanged({ scopeRulings: "[1]" }, { scopeRulings: "[2]", scopeAdvisories: null }), true);
  assertEquals(scopeRulingsChanged({ scopeRulings: null }, { scopeRulings: null, scopeAdvisories: "[a]" }), true);
});

test("SQLite: a ruling recorded after classification is detected at the commit re-check", async () => {
  const dir = testTmpDir("nwf-scope-rulings-check-");
  const app = await bootPreMigrated(resolve(import.meta.dirname, "..", ".."), { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    const ts = "2026-01-01T00:00:00Z";
    const prKey = "o/r#1";
    const question = scopeRulingQuestion({ repo: "o/r", prNumber: 1, req: { issue: 12, remainder: "CLI deferred", evidence: [] } });
    await app.db.table("pull_requests", "pr_key").insert({ pr_key: prKey, repo: "o/r", number: 1, url: "u", status: "converging", current_round: 1, created_at: ts, updated_at: ts });
    const ctx = { data: app.db, log: { info: () => {}, warn: () => {}, error: () => {} } } as never;
    const check = async (scopeRulings: string | null) =>
      ((await handler({ jobKey: "C", type: "pr.scope-rulings-check", processInstanceKey: "PI", variables: { prKey, scopeRulings, scopeAdvisories: null } } as never, ctx)) as { scopeRulingsChanged: boolean }).scopeRulingsChanged;
    assertEquals(await check(null), false);
    await app.db.table("pr_adjudications", "id").insert({ pr_key: prKey, question_fingerprint: adjudicationFingerprint(question), answer: "close it", adjudicated_by: "op", adjudicated_kind: "human", adjudicated_at: ts, question });
    assertEquals(await check(null), true);
    const live = await loadLiveScopeRulings(app.db, { prKey });
    assertEquals(await check(live.scopeRulings), false);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
});
