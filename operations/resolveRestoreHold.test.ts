// Issue #2041: who may decide about a held run that the app has no row for, and how one without a row is cancelled.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AppApi } from "@nanobpm/urban";
import { baseStatusFieldFor, engineBackedBindings } from "../app/instanceTracking.ts";
import { resumeRepoLock } from "../app/repoLockStore.ts";
import { heldRuns, recordHold } from "../app/restoreHolds.ts";
import { freshData, sqliteDb } from "../test/reconcileDb.ts";
import resolveRestoreHold, { heldRunRepos } from "./resolveRestoreHold.ts";

const app = (vars: Record<string, unknown>): AppApi => {
  const engine = { searchVariables: async ({ name }: { name: string }) => (name in vars ? [{ name, value: JSON.stringify(vars[name]) }] : []) };
  // No tracked row anywhere: the run started after the backup.
  return { engine, data: { table: () => ({ findOne: async () => undefined }) } } as unknown as AppApi;
};

test("a delivery graph without a row is checked against every repository it works on, not its repo variable", async () => {
  const hold = { root_key: "1", process_id: "delivery-graph-abc" };
  const nodeInputs = { a: { lock: { repo: "acme/api" } }, b: { lock: { repo: "acme/web" } } };
  assert.deepEqual((await heldRunRepos(app({ repo: "acme/api", nodeInputs }), hold))?.sort(), ["acme/api", "acme/web"]);
  assert.equal(await heldRunRepos(app({ repo: "acme/api" }), hold), undefined, "an unreadable graph is refused");
});

test("another run without a row is checked against its own repository", async () => {
  assert.deepEqual(await heldRunRepos(app({ repo: "acme/api" }), { root_key: "1", process_id: "friction-sweep" }), ["acme/api"]);
});

test("the hold of a convergence loop whose PR row went to its merge loop can be cancelled, and the merge loop keeps its lock and question", async (t) => {
  const { data: base, raw } = freshData();
  const gw = base.open();
  const data = { open: () => gw, source: () => ({ db: sqliteDb(raw) }), table: (n: string, pk: string) => gw.table(n, pk), hasDefaultSource: () => true };
  for (const { table } of engineBackedBindings()) raw.exec(`CREATE VIEW ${table}__tracking AS SELECT *, NULL AS owner_terminated, ${baseStatusFieldFor(table)} AS derived_status FROM ${table}`);
  const AT = "2026-01-01T00:00:00.000Z";
  raw.prepare("INSERT INTO pull_requests (pr_key, repo, number, url, status, process_key, created_at, updated_at) VALUES ('owner/repo#1', 'owner/repo', 1, 'https://example.com', 'escalated', '2', ?, ?)").run(AT, AT);
  raw.prepare("INSERT INTO escalations (pr_key, round_no, kind, question, status, asked_at) VALUES ('owner/repo#1', 1, 'question', 'Which one?', 'open', ?)").run(AT);
  await resumeRepoLock(data as never, { repo: "owner/repo", runKey: "owner/repo#1", mode: "shared", processKey: "1", now: AT });
  for (const [root_key, process_id] of [["1", "convergence-loop"], ["2", "merge-loop"]]) {
    await recordHold(data as never, { root_key, process_id, table_name: "pull_requests", row_key: "owner/repo#1", repo: "owner/repo", lock_run_key: null, run_key: "owner/repo#1", exclusive: 0, reason: "why", resumable: 1, instances: "[]", held_at: AT });
  }
  const cancelled: string[] = [];
  const engine = {
    cancelInstance: async ({ processInstanceKey }: { processInstanceKey: string }) => void cancelled.push(processInstanceKey),
    searchProcessInstances: async ({ processInstanceKeys = ["1", "2"] }: { processInstanceKeys?: string[] }) =>
      processInstanceKeys.map((k) => ({ processInstanceKey: k, state: cancelled.includes(k) ? "TERMINATED" : "SUSPENDED" })),
  };
  t.mock.method(globalThis, "fetch", async (url: unknown) => (String(url).endsWith("/suspension") ? new Response(null, { status: 204 }) : Response.json({ state: "SUSPENDED", items: [] })));
  const app = { data, engine, log: Object.assign(() => {}, { info() {}, warn() {}, error() {} }) };
  const values = (sql: string) => raw.prepare(sql).all().map((r) => Object.values(r)[0]);

  const body = { processInstanceKey: "1", action: "cancel", actor: "op" };
  const res = await resolveRestoreHold({ req: new Request("http://localhost/"), body } as never, app as never);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(cancelled, ["1"]);
  assert.deepEqual((await heldRuns(data as never)).map((h) => h.processInstanceKey), ["2"]);
  assert.deepEqual(values("SELECT status FROM pull_requests"), ["escalated"]);
  assert.deepEqual(values("SELECT status FROM escalations"), ["open"]);
  assert.deepEqual(values("SELECT state FROM repo_locks"), ["held"], "the merge loop goes on under it");
  assert.deepEqual(values("SELECT pr_key FROM restore_lost_prs"), []);
});
