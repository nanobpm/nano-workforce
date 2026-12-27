// The catch-up after a restore, against the shipping schema and a scripted engine (issue #2041).
// The same step against a real engine: e2e/app-recovery.e2e.ts and e2e/gateway/app-recovery.gateway.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { DataLayer } from "@nanobpm/urban";
import { freshData } from "../test/reconcileDb.ts";
import { type CatchUpDeps, catchUpAfterRestore, livePrStatus } from "./restoreCatchUp.ts";

const BACKUP_AT = "2026-01-01T00:00:00.000Z";

interface FakeInstance {
  key: string;
  process: string;
  state?: "ACTIVE" | "COMPLETED" | "TERMINATED";
  startDate?: string;
  vars?: Record<string, unknown>;
  at?: string[];
}

function fakeEngine(instances: FakeInstance[], clipped: string[] = []): CatchUpDeps["engine"] {
  const page = (items: unknown[]) => ({ items, page: { totalItems: items.length } });
  const engine = {
    searchProcessInstancesPage: async ({ filter }: { filter: Record<string, any> }) =>
      page(
        instances
          .filter((i) => filter.state === undefined || (i.state ?? "ACTIVE") === filter.state)
          .filter((i) => filter.processInstanceKeys === undefined || filter.processInstanceKeys.includes(i.key))
          .filter((i) => filter.startDate === undefined || (i.startDate ?? "") >= filter.startDate.$gte)
          .map((i) => ({ processInstanceKey: i.key, processDefinitionId: i.process, state: i.state ?? "ACTIVE" })),
      ),
    searchVariablesPage: async ({ filter }: { filter: Record<string, any> }) =>
      page(
        Object.entries(instances.find((i) => i.key === filter.processInstanceKey)?.vars ?? {}).map(([name, value]) => ({
          name,
          variableKey: `v-${name}`,
          value: clipped.includes(name) ? JSON.stringify(value).slice(0, 5) : JSON.stringify(value),
          isTruncated: clipped.includes(name),
        })),
      ),
    searchElementInstances: async (f: Record<string, any>) =>
      (instances.find((i) => i.key === f.processInstanceKey)?.at ?? []).filter((e) => f.elementId === undefined || e === f.elementId).map((elementId) => ({ elementId })),
    openUserTasks: async () => [],
  };
  return engine as unknown as CatchUpDeps["engine"];
}

function restored(): { data: DataLayer; raw: DatabaseSync } {
  const { data, raw } = freshData();
  const gw = data.open();
  raw.prepare("INSERT INTO app_restores (backup_at) VALUES (?)").run(BACKUP_AT);
  return { data: { open: () => gw, table: (n: string, pk: string) => gw.table(n, pk) } as unknown as DataLayer, raw };
}
function seedPr(raw: DatabaseSync, n: number, status: string): void {
  raw
    .prepare("INSERT INTO pull_requests (pr_key, repo, number, url, status, process_key, created_at, updated_at) VALUES (?, 'owner/repo', ?, 'https://example.com', ?, ?, ?, ?)")
    .run(`owner/repo#${n}`, n, status, String(n), BACKUP_AT, BACKUP_AT);
}
const statusOf = (raw: DatabaseSync, n: number) => raw.prepare("SELECT status FROM pull_requests WHERE number = ?").get(n)?.status;
const owed = (raw: DatabaseSync) => raw.prepare("SELECT count(*) AS n FROM app_restores WHERE caught_up_at IS NULL").get()?.n;

test("the element a live loop is parked on gives the status its poller selects by", () => {
  const cases: [string, string, string][] = [
    ["convergence-loop", "wait-answer", "escalated"],
    ["convergence-loop", "gw-review-wait", "waiting_review"],
    ["merge-loop", "wait-merge-answer", "escalated"],
    ["merge-loop", "gw-deps-wait", "waiting_deps"],
    ["merge-loop", "gw-merge-wait", "waiting_merge"],
    ["merge-loop", "eg-landed", "queued"],
  ];
  for (const [process, element, want] of cases) {
    assert.equal(livePrStatus(process, new Set([element])), want);
    // A renamed element would silently park the PR on a status no poller wakes.
    const model = readFileSync(new URL(`../resources/processes/${process}.bpmn`, import.meta.url), "utf8");
    assert.ok(model.includes(`id="${element}"`), `${process} has no element ${element}`);
  }
  assert.equal(livePrStatus("convergence-loop", new Set(["round"])), "converging");
  assert.equal(livePrStatus("merge-loop", new Set(["merge"])), "merging");
});

test("a PR whose run completed takes its end from GitHub; a terminated or unknown one is left to the reconcilers", async () => {
  const { data, raw } = restored();
  for (const n of [1, 2, 3, 4, 5, 6]) seedPr(raw, n, "converging");
  const engine = fakeEngine([
    ...[1, 2, 3, 4].map((n): FakeInstance => ({ key: String(n), process: "convergence-loop", state: "COMPLETED" })),
    { key: "5", process: "convergence-loop", state: "TERMINATED" },
  ]);
  const says = { 1: "merged", 2: "closed", 3: "open", 4: "unknown" } as const;
  const report = await catchUpAfterRestore({ data, engine, prLiveness: async (_r, n) => says[n as 1 | 2 | 3 | 4] });
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => statusOf(raw, n)), ["merged", "abandoned", "converged", "converged", "converging", "converging"]);
  assert.deepEqual(report?.notRecoverable.map((i) => i.key), ["owner/repo#4"], "only the unreadable PR needs a look");
  assert.equal(owed(raw), 0);
  assert.equal(await catchUpAfterRestore({ data, engine }), null, "once");
});

test("a merge loop started since the backup takes over its PR's row", async () => {
  const { data, raw } = restored();
  seedPr(raw, 1, "converging");
  const engine = fakeEngine([
    { key: "1", process: "convergence-loop", state: "COMPLETED" },
    { key: "9", process: "merge-loop", vars: { prKey: "owner/repo#1" }, at: ["gw-merge-wait"] },
  ]);
  await catchUpAfterRestore({ data, engine });
  const row = raw.prepare("SELECT status, process_key, merge_requested FROM pull_requests").get();
  assert.deepEqual({ ...row }, { status: "waiting_merge", process_key: "9", merge_requested: 1 });
});

test("a question answered since the backup is not asked again", async () => {
  const { data, raw } = restored();
  seedPr(raw, 1, "escalated");
  raw.prepare("INSERT INTO escalations (pr_key, round_no, kind, question, status, asked_at) VALUES ('owner/repo#1', 1, 'question', 'Old?', 'open', ?)").run(BACKUP_AT);
  await catchUpAfterRestore({ data, engine: fakeEngine([{ key: "1", process: "convergence-loop", vars: { prKey: "owner/repo#1" }, at: ["gw-review-wait"] }]) });
  assert.equal(statusOf(raw, 1), "waiting_review");
  assert.equal(raw.prepare("SELECT status FROM escalations").get()?.status, "stale");
});

test("an epic's tasks that ended since the backup get their outcome from the wave, or from GitHub", async () => {
  const { data, raw } = restored();
  const task = (id: string, dependsOn: string[] = []) => ({ id, title: id, prompt: id, dependsOn });
  const engine = fakeEngine([
    {
      key: "50",
      process: "plan-fanout",
      vars: {
        planKey: "owner/repo#14",
        baseBranch: "epic/e2e",
        waveCount: 3,
        currentWave: 2,
        tasks: [task("a"), task("lost"), task("b", ["a"]), task("c", ["b"])],
        waveTasks: [task("b", ["a"])],
        waveResults: [{ status: "opened", pr: "owner/repo#22", summary: "built b" }],
      },
    },
  ]);
  const branches: string[] = [];
  const report = await catchUpAfterRestore({
    data,
    engine,
    branchPrs: async (_repo, branch, base) => {
      branches.push(`${branch} -> ${base}`);
      return branch === "feat/a" ? [3, 21] : [3]; // #3 is older than the epic: another epic's task of the same name
    },
  });
  assert.deepEqual(
    raw.prepare("SELECT task_id, wave, status, pr_key FROM plan_tasks ORDER BY task_index").all().map((r) => Object.values(r)),
    [["a", 0, "opened", "owner/repo#21"], ["lost", 0, "blocked", null], ["b", 1, "opened", "owner/repo#22"], ["c", 2, "pending", null]],
  );
  assert.deepEqual(branches, ["feat/a -> epic/e2e", "feat/lost -> epic/e2e"]);
  assert.deepEqual(report?.notRecoverable.map((i) => i.key), ["owner/repo#14/lost"]);
});

test("runs that began and ended since the backup are reported; one the backup knows is not", async () => {
  const { data, raw } = restored();
  seedPr(raw, 1, "converged");
  const report = await catchUpAfterRestore({
    data,
    engine: fakeEngine([
      { key: "1", process: "convergence-loop", state: "COMPLETED", startDate: "2025-12-31T23:59:00.000Z", vars: { prKey: "owner/repo#1" } },
      // Started after the backup, but the engine's clock is two minutes behind the app's.
      { key: "2", process: "convergence-loop", state: "COMPLETED", startDate: "2025-12-31T23:58:30.000Z", vars: { prKey: "owner/repo#2" } },
    ]),
  });
  assert.deepEqual(report?.notRecoverable.map((i) => i.key), ["owner/repo#2"]);
});

test("a clipped variable is read in full; what cannot be read stops the start and keeps the debt", async () => {
  const { data, raw } = restored();
  const engine = fakeEngine([{ key: "1", process: "convergence-loop", vars: { prKey: "owner/repo#1" }, at: ["round"] }], ["prKey"]);
  await assert.rejects(catchUpAfterRestore({ data, engine, fullVariable: async () => undefined }), /could not read the variable prKey of process instance 1/);
  assert.equal(owed(raw), 1);
  assert.equal(statusOf(raw, 1), undefined);

  await assert.rejects(catchUpAfterRestore({ data, engine: { ...engine, searchProcessInstancesPage: () => Promise.reject(new Error("engine down")) } }), /engine down/);
  assert.equal(owed(raw), 1);

  await catchUpAfterRestore({ data, engine, fullVariable: async () => '"owner/repo#1"' });
  assert.equal(statusOf(raw, 1), "converging");
  assert.equal(owed(raw), 0);
});
