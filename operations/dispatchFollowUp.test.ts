// Issue #1259: the Follow-ups page's Dispatch row action — the operator door that approves a held /
// listed / review / skipped follow-up for the poller's dispatch loop.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { type TestApp } from "@nanobpm/urban-testkit";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { openRolledBackTx } from "../test/rollbackTx.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const dirs: string[] = [];
const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.stop?.();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function boot(status: string): Promise<TestApp> {
  const d = testTmpDir("nwf-fu-dispatch-");
  dirs.push(d);
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_PR_GITHUB_TRANSPORT: "token", GITHUB_TOKEN: "", NANO_APP_DB_URL: `file:${join(d, "app.db")}` } });
  apps.push(app);
  await app.db.table("followups", "pr_key").insert({
    pr_key: "o/r#7", issue_ref: "o/r#12", issue_url: "https://github.com/o/r/issues/12", source: "linked", parent_ref: "o/r#1",
    depth: 0, policy: "task", status, reason: "held by the operator", base_branch: "main", converge: 1, auto_merge: 0, created_at: "t", updated_at: "t",
  });
  return app;
}

const call = (app: TestApp, body: Record<string, unknown>) => {
  assert.ok(app.api);
  return app.api.call<{ ok: boolean; error?: string }>("dispatchFollowUp", { body });
};
const statusOf = (app: TestApp) => app.db.source().db.all<{ status: string }>("SELECT status FROM followups WHERE issue_ref = 'o/r#12'")[0]?.status;

for (const status of ["held", "listed", "review", "skipped"]) {
  test(`#1259 Dispatch approves a ${status} follow-up for the dispatch loop`, async () => {
    const app = await boot(status);
    const res = await call(app, { prKey: "o/r#7", issueRef: "o/r#12" });
    assert.equal(res.status, 200);
    assert.equal(statusOf(app), "approved");
  });
}

test("#2021 an approval survives another handler's rolled-back transaction", async () => {
  const app = await boot("held");
  const other = await openRolledBackTx(app.db, 500);
  assert.equal((await call(app, { prKey: "o/r#7", issueRef: "o/r#12" })).status, 200);
  await other.done;
  assert.equal(statusOf(app), "approved");
});

test("#1259 Dispatch refuses a follow-up that is already dispatched (409) and changes nothing", async () => {
  const app = await boot("dispatched");
  const res = await call(app, { prKey: "o/r#7", issueRef: "o/r#12" });
  assert.equal(res.status, 409);
  assert.equal(statusOf(app), "dispatched");
});

test("#1259 Dispatch rejects a missing key (400) and an unknown follow-up (404)", async () => {
  const app = await boot("held");
  assert.equal((await call(app, { prKey: "o/r#7" })).status, 400);
  assert.equal((await call(app, { prKey: "o/r#7", issueRef: "o/r#99" })).status, 404);
  assert.equal(statusOf(app), "held");
});

test("#1259 the Follow-ups page wires a Dispatch row action to the operation's path", () => {
  const page = readFileSync(join(APP_ROOT, "pages/followups.page.json"), "utf8");
  assert.match(page, /"path": "\/app\/api\/actions\/followups\/dispatch"/);
  assert.match(readFileSync(join(APP_ROOT, "openapi.yaml"), "utf8"), /\/actions\/followups\/dispatch:\n {4}post:\n {6}operationId: dispatchFollowUp/);
});
