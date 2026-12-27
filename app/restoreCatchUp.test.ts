// The catch-up after a restore, against the shipping schema and a scripted engine (issue #2041).
// The same step against a real engine: e2e/app-recovery.e2e.ts and e2e/gateway/app-recovery.gateway.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { DataLayer } from "@nanobpm/urban";
import { freshData, sqliteDb } from "../test/reconcileDb.ts";
import { ownedAssessmentWait, readCloserLook, writeCloserLook } from "./closerLook.ts";
import { selectFreshReview } from "./reviewStage.ts";
import { acquireRepoLock } from "./repoLockStore.ts";
import { type CatchUpDeps, catchUpAfterRestore, FEATURE_ABANDON_ENDS, livePrStatus, LOCK_ELEMENTS } from "./restoreCatchUp.ts";

const BACKUP_AT = "2026-01-01T00:00:00.000Z";

interface FakeInstance {
  key: string;
  process: string;
  state?: "ACTIVE" | "COMPLETED" | "TERMINATED";
  startDate?: string;
  vars?: Record<string, unknown>;
  at?: string[];
  /** Element instances with their engine keys: [key, element id, state]. */
  steps?: [number, string, ("ACTIVE" | "COMPLETED" | "TERMINATED")?][];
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
    searchElementInstances: async (f: Record<string, any>) => {
      const i = instances.find((x) => x.key === f.processInstanceKey);
      return [
        ...(i?.at ?? []).map((elementId) => ({ elementId, elementInstanceKey: "0", state: "ACTIVE" })),
        ...(i?.steps ?? []).map(([key, elementId, state]) => ({ elementId, elementInstanceKey: String(key), state: state ?? "COMPLETED" })),
      ].filter((e) => f.elementId === undefined || e.elementId === f.elementId);
    },
    openUserTasks: async () => [],
  };
  return engine as unknown as CatchUpDeps["engine"];
}

function restored(): { data: DataLayer; raw: DatabaseSync } {
  const { data, raw } = freshData();
  const gw = data.open();
  raw.prepare("INSERT INTO app_restores (backup_at) VALUES (?)").run(BACKUP_AT);
  return { data: { open: () => gw, source: () => ({ db: sqliteDb(raw) }), table: (n: string, pk: string) => gw.table(n, pk) } as unknown as DataLayer, raw };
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

test("an assessment wait is woken by the review poller", () => {
  for (const element of ["gw-assessment-wait", "wait-assessment"]) {
    assert.equal(livePrStatus("convergence-loop", new Set([element])), "waiting_review");
    const model = readFileSync(new URL("../resources/processes/convergence-loop.bpmn", import.meta.url), "utf8");
    assert.ok(model.includes(`id="${element}"`));
  }
});

test("a rebuilt PR gets its declared dependencies back, and unknown discovered ones are reported", async () => {
  const { data, raw } = restored();
  const report = await catchUpAfterRestore({
    data,
    engine: fakeEngine([{ key: "7", process: "merge-loop", vars: { prKey: "owner/repo#7", dependsOn: ["owner/repo#3"] }, at: ["gw-deps-wait"] }]),
  });
  assert.deepEqual(raw.prepare("SELECT pr_key, depends_on_key FROM pr_dependencies").all().map((r) => Object.values(r)), [["owner/repo#7", "owner/repo#3"]]);
  assert.ok(report?.notRecoverable.some((i) => i.table === "pr_dependencies" && i.key === "owner/repo#7"));
});

test("an epic's task set cut short by a crash is completed, and an escalated result is a draft, not opened", async () => {
  const { data, raw } = restored();
  const task = (id: string, dependsOn: string[] = []) => ({ id, title: id, prompt: id, dependsOn });
  raw.prepare("INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, task_count, created_at, updated_at) VALUES ('owner/repo#14', 'owner/repo', 14, 'https://example.com', 'dispatched', '50', 3, ?, ?)").run(BACKUP_AT, BACKUP_AT);
  raw.prepare("INSERT INTO plan_tasks (plan_key, task_index, task_id, title, prompt, status, wave, created_at, updated_at) VALUES ('owner/repo#14', 0, 'a', 'a', 'a', 'pending', 0, ?, ?)").run(BACKUP_AT, BACKUP_AT);
  const engine = fakeEngine([
    {
      key: "50",
      process: "plan-fanout",
      vars: {
        planKey: "owner/repo#14",
        waveCount: 3,
        currentWave: 1,
        hasMoreWaves: true,
        trialMergeWave: 0,
        tasks: [task("a"), task("b", ["a"]), task("c", ["b"])],
        waveTasks: [task("a")],
        waveResults: [{ status: "escalated", pr: "owner/repo#22" }],
      },
    },
  ]);
  await catchUpAfterRestore({ data, engine, branchPrs: async () => [] });
  assert.deepEqual(
    raw.prepare("SELECT task_id, status, pr_key, draft_pr_key FROM plan_tasks ORDER BY task_index").all().map((r) => Object.values(r)),
    [["a", "blocked", null, "owner/repo#22"], ["b", "pending", null, null], ["c", "pending", null, null]],
  );
  assert.equal(raw.prepare("SELECT count(*) AS n FROM plan_task_deps").get()?.n, 2);
  assert.equal(raw.prepare("SELECT gate_wave FROM plans").get()?.gate_wave, 0, "the wave-merge barrier is armed again");
});

test("an abandoned run is restored as abandoned; a completed epic settles its pending tasks", async () => {
  const { data, raw } = restored();
  seedPr(raw, 1, "converging");
  raw.prepare("INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, task_count, created_at, updated_at) VALUES ('owner/repo#14', 'owner/repo', 14, 'https://example.com', 'dispatched', '50', 1, ?, ?)").run(BACKUP_AT, BACKUP_AT);
  raw.prepare("INSERT INTO plan_tasks (plan_key, task_index, task_id, title, prompt, status, wave, created_at, updated_at) VALUES ('owner/repo#14', 0, 'a', 'a', 'a', 'pending', 0, ?, ?)").run(BACKUP_AT, BACKUP_AT);
  const engine = fakeEngine([
    { key: "1", process: "convergence-loop", state: "COMPLETED", at: ["EndLockAbandoned"] },
    {
      key: "50",
      process: "plan-fanout",
      state: "COMPLETED",
      at: ["End"],
      vars: { planKey: "owner/repo#14", tasks: [{ id: "a", title: "a", prompt: "a" }], waveTasks: [{ id: "a" }], waveResults: [{ status: "opened", pr: "owner/repo#30" }] },
    },
  ]);
  await catchUpAfterRestore({ data, engine, prLiveness: async () => "open" });
  assert.equal(statusOf(raw, 1), "abandoned");
  assert.equal(raw.prepare("SELECT status FROM plans").get()?.status, "done");
  assert.deepEqual({ ...raw.prepare("SELECT status, pr_key FROM plan_tasks").get() }, { status: "opened", pr_key: "owner/repo#30" });
});

test("a restored triage wait only resumes on a reply after the restore, and shows the newest video", async () => {
  const { data, raw } = restored();
  const now = new Date("2026-02-01T00:00:00.000Z");
  raw.prepare("INSERT INTO triage_runs (triage_key, repo, issue_number, issue_url, status, issue_author, info_requested_at, video_url, created_at, updated_at) VALUES ('owner/repo#5', 'owner/repo', 5, 'https://example.com', 'triaging', 'alice', NULL, 'https://example.com/old', ?, ?)").run(BACKUP_AT, BACKUP_AT);
  raw.prepare("INSERT INTO triage_runs (triage_key, repo, issue_number, issue_url, status, video_url, created_at, updated_at) VALUES ('owner/repo#6', 'owner/repo', 6, 'https://example.com', 'recording', 'https://example.com/old', ?, ?)").run(BACKUP_AT, BACKUP_AT);
  await catchUpAfterRestore({
    data,
    now: () => now,
    engine: fakeEngine([
      { key: "5", process: "issue-triage", vars: { triageKey: "owner/repo#5" }, at: ["wait-reply"] },
      { key: "6", process: "issue-triage", vars: { triageKey: "owner/repo#6", videoUrl: "https://example.com/new" }, at: ["triage-review"] },
    ]),
  });
  assert.equal(raw.prepare("SELECT info_requested_at FROM triage_runs WHERE issue_number = 5").get()?.info_requested_at, now.toISOString());
  assert.equal(raw.prepare("SELECT video_url FROM triage_runs WHERE issue_number = 6").get()?.video_url, "https://example.com/new");
});

const locks = (raw: DatabaseSync) =>
  raw.prepare("SELECT run_key, mode, state, process_key FROM repo_locks ORDER BY requested_at, run_key").all().map((r) => Object.values(r).join(" "));
const feature = (key: string, n: number, lockMode: string, steps: FakeInstance["steps"], more: Partial<FakeInstance> = {}): FakeInstance => ({
  key,
  process: "feature",
  steps,
  ...more,
  vars: { featureKey: `owner/repo#${n}`, repo: "owner/repo", lockMode, ...more.vars },
});

test("every element that takes or releases a repo lock is known to the catch-up", () => {
  for (const [process, known] of Object.entries(LOCK_ELEMENTS)) {
    const model = readFileSync(new URL(`../resources/processes/${process}.bpmn`, import.meta.url), "utf8");
    const releases = [...model.matchAll(/<bpmn:serviceTask id="([^"]+)"(?:(?!<\/bpmn:serviceTask>)[\s\S])*?type="lock\.release"/g)].map((m) => m[1]);
    assert.ok(releases.length > 0);
    assert.deepEqual(Object.keys(known).sort(), ["lock-wait", ...releases].sort(), process);
    assert.match(model, /<bpmn:subProcess id="lock-wait"/);
  }
});

test("an exclusive feature started since the backup holds its lock, and the runs behind it stay queued in order", async () => {
  const { data, raw } = restored();
  const engine = fakeEngine([
    feature("30", 3, "shared", [[320, "lock-wait", "ACTIVE"]]),
    feature("20", 2, "shared", [[310, "lock-wait", "ACTIVE"]]),
    feature("10", 1, "exclusive", [[300, "lock-wait"]]),
    feature("40", 4, "shared", []),
  ]);
  await catchUpAfterRestore({ data, engine });
  assert.deepEqual(locks(raw), ["owner/repo#1 exclusive held 10", "owner/repo#2 shared queued 20", "owner/repo#3 shared queued 30"]);
  // The derived views the runtime creates at boot, after the catch-up.
  for (const t of ["feature_runs", "plans", "pull_requests"]) raw.exec(`CREATE VIEW ${t}__tracking AS SELECT *, NULL AS owner_terminated, status AS derived_status FROM ${t}`);
  const shared = await acquireRepoLock(data, engine as never, { repo: "owner/repo", runKey: "owner/repo#4", mode: "shared", processKey: "40", jobKey: "400" });
  assert.equal(shared.granted, false, "nothing starts beside the exclusive run");
});

test("the newest lock step decides: parked, taken again, drained, released", async () => {
  const { data, raw } = restored();
  const engine = fakeEngine([
    feature("1", 1, "shared", [[10, "lock-wait"], [11, "lock-release-parked"]]),
    feature("2", 2, "shared", [[20, "lock-wait"], [21, "lock-release-parked"], [22, "lock-wait"]]),
    feature("3", 3, "shared", [[30, "lock-wait", "TERMINATED"]]),
    feature("4", 4, "shared", [[40, "lock-wait"], [41, "lock-release-blocked"]]),
    { key: "5", process: "plan-fanout", steps: [[50, "lock-wait"]], vars: { planKey: "owner/repo#5", lockMode: "exclusive", tasks: [] } },
  ]);
  await catchUpAfterRestore({ data, engine });
  assert.deepEqual(locks(raw).sort(), [
    "owner/repo#1 shared parked 1",
    "owner/repo#2 shared held 2",
    "owner/repo#3 shared queued 3",
    "owner/repo#4 shared released 4",
    "plan:owner/repo#5 exclusive held 5",
  ]);
});

test("an ended exclusive feature still protects its live PR", async () => {
  const { data, raw } = restored();
  const engine = fakeEngine([
    feature("1", 1, "exclusive", [[10, "lock-wait"], [11, "lock-release"]], { state: "COMPLETED", startDate: "2026-01-02T00:00:00.000Z", vars: { pr: "owner/repo#7" } }),
    { key: "7", process: "convergence-loop", steps: [[70, "lock-wait"]], vars: { prKey: "owner/repo#7", repo: "owner/repo" } },
  ]);
  await catchUpAfterRestore({ data, engine });
  assert.equal(locks(raw).filter((l) => l.includes("exclusive held")).length, 1, locks(raw).join("; "));
});

test("an ended exclusive feature protects its PR in the merge loop too", async () => {
  const { data, raw } = restored();
  const engine = fakeEngine([
    { key: "8", process: "merge-loop", vars: { prKey: "owner/repo#7", repo: "owner/repo" }, at: ["gw-merge-wait"] },
    feature("1", 1, "exclusive", [[10, "lock-wait"], [11, "lock-release"]], { state: "COMPLETED", startDate: "2026-01-02T00:00:00.000Z", vars: { pr: "owner/repo#7" } }),
  ]);
  await catchUpAfterRestore({ data, engine });
  assert.deepEqual(locks(raw), ["owner/repo#7 exclusive held 8"]);
});

test("a lock an operator released before the backup stays released", async () => {
  const release = (raw: DatabaseSync, runKey: string, processKey: string) =>
    raw.prepare("INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, process_key) VALUES ('owner/repo', ?, 'exclusive', 'released', ?, ?)").run(runKey, BACKUP_AT, processKey);
  const pr = { prKey: "owner/repo#7", repo: "owner/repo" };
  const taken: FakeInstance["steps"] = [[10, "lock-wait"]];
  const later = { state: "COMPLETED", startDate: "2026-01-02T00:00:00.000Z" } as const;
  const merge: FakeInstance = { key: "9", process: "merge-loop", vars: pr, at: ["gw-merge-wait"] };
  const cases: [string, string, FakeInstance[], string][] = [
    ["the same instance", "owner/repo#1", [feature("5", 1, "exclusive", taken)], "owner/repo#1 exclusive released 5"],
    ["a new instance", "owner/repo#1", [feature("6", 1, "exclusive", taken)], "owner/repo#1 exclusive held 6"],
    ["a convergence loop", "owner/repo#7", [{ key: "5", process: "convergence-loop", steps: taken, vars: pr }], "owner/repo#7 exclusive released 5"],
    ["its merge loop", "owner/repo#7", [{ key: "5", process: "convergence-loop", vars: pr, ...later }, merge], "owner/repo#7 exclusive released 5"],
    ["a later run's merge loop", "owner/repo#7", [{ key: "6", process: "convergence-loop", vars: pr, ...later }, merge], "owner/repo#7 shared held 9"],
  ];
  for (const [name, runKey, instances, want] of cases) {
    const { data, raw } = restored();
    release(raw, runKey, "5");
    await catchUpAfterRestore({ data, engine: fakeEngine(instances) });
    assert.deepEqual(locks(raw), [want], name);
  }
});

test("a delivery graph's step locks come from its own config and steps", async () => {
  const { data, raw } = restored();
  const lock = (el: string) => ({ lock: { repo: "owner/repo", runKey: `run:${el}:lock` } });
  const engine = fakeEngine([
    {
      key: "9",
      process: "delivery-graph-abc",
      vars: { nodeInputs: { n1: lock("n1"), n2: lock("n2"), n3: lock("n3"), c: { handoffLocks: [{ repo: "owner/repo", runKey: "run:n3:lock" }] } } },
      steps: [[90, "n1_lock"], [91, "n2_lock"], [92, "n2_unlock"], [93, "n3_lock"], [94, "c"]],
    },
  ]);
  const report = await catchUpAfterRestore({ data, engine });
  assert.deepEqual(locks(raw).sort(), ["run:n1:lock shared held 9", "run:n2:lock shared released 9", "run:n3:lock shared released 9"]);
  assert.ok(report?.notRecoverable.some((i) => i.key === "run:n1:lock"), "its owner row is lost, so the operator is told");
});

test("declared dependencies: any separator the worker accepts, and an automatic edge becomes a declared one", async () => {
  const { data, raw } = restored();
  raw.prepare("INSERT INTO pr_dependencies (pr_key, depends_on_key, created_at, source) VALUES ('owner/repo#7', 'owner/repo#3', ?, 'overlap')").run(BACKUP_AT);
  await catchUpAfterRestore({
    data,
    engine: fakeEngine([{ key: "7", process: "merge-loop", vars: { prKey: "owner/repo#7", dependsOn: "owner/repo#3 owner/repo#4\nowner/repo#5" }, at: ["gw-deps-wait"] }]),
  });
  assert.deepEqual(raw.prepare("SELECT depends_on_key, source FROM pr_dependencies ORDER BY depends_on_key").all().map((r) => Object.values(r)), [
    ["owner/repo#3", null],
    ["owner/repo#4", null],
    ["owner/repo#5", null],
  ]);
});

test("an interrupted catch-up still adds the second package needed from one capability", async () => {
  const { data, raw } = restored();
  const need = (pkg: string) => ({ capabilityRef: "owner/up#1", package: pkg });
  raw.prepare("INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, task_count, created_at, updated_at) VALUES ('owner/repo#14', 'owner/repo', 14, 'https://example.com', 'dispatched', '50', 1, ?, ?)").run(BACKUP_AT, BACKUP_AT);
  raw.prepare("INSERT INTO plan_task_needs (plan_key, task_id, capability_ref, package) VALUES ('owner/repo#14', 'a', 'owner/up#1', '@x/one')").run();
  await catchUpAfterRestore({
    data,
    engine: fakeEngine([{ key: "50", process: "plan-fanout", vars: { planKey: "owner/repo#14", waveCount: 1, currentWave: 0, tasks: [{ id: "a", title: "a", prompt: "a", dependsOn: [], needs: [need("@x/one"), need("@x/two")] }] } }]),
  });
  assert.deepEqual(raw.prepare("SELECT package FROM plan_task_needs ORDER BY package").all().map((r) => r.package), ["@x/one", "@x/two"]);
});

test("a PR that record-feature recovered itself (prKey) is linked to its live feature", async () => {
  const { data, raw } = restored();
  await catchUpAfterRestore({ data, engine: fakeEngine([feature("1", 1, "shared", [[10, "lock-wait"]], { vars: { prKey: "owner/repo#8" } })]) });
  assert.equal(raw.prepare("SELECT pr_key FROM feature_runs").get()?.pr_key, "owner/repo#8");
});

test("an operator abandon keeps its release mark, so the open PR is not raised as an orphan", async () => {
  for (const [end, source] of [["EndLockAbandoned", "lock-abandon:1"], ["EndPrClaimCancelled", "claim-cancel:1"]]) {
    const { data, raw } = restored();
    seedPr(raw, 1, "converging");
    await catchUpAfterRestore({ data, engine: fakeEngine([{ key: "1", process: "convergence-loop", state: "COMPLETED", at: [end] }]), prLiveness: async () => "open" });
    assert.equal(statusOf(raw, 1), "abandoned");
    assert.deepEqual(raw.prepare("SELECT pr_key, source, cleared_at FROM pr_releases").all().map((r) => Object.values(r)), [["owner/repo#1", source, null]]);
  }
});

test("a delivery graph that began and ended since the backup is reported", async () => {
  const { data } = restored();
  const report = await catchUpAfterRestore({ data, engine: fakeEngine([{ key: "9", process: "delivery-graph-abc", state: "COMPLETED", startDate: "2026-01-02T00:00:00.000Z" }]) });
  assert.deepEqual(report?.notRecoverable.map((i) => i.table), ["delivery_graph_runs"]);
});

test("a run that began to wait for an assessment since the backup is not taken for an ordinary review wait", async () => {
  const waiting = (vars: Record<string, unknown>) =>
    fakeEngine([{ key: "1", process: "convergence-loop", vars: { prKey: "owner/repo#1", ...vars }, at: ["gw-assessment-wait"] }]);
  const waitKey = "owner/repo#1@wait:77";
  const { data, raw } = restored();
  seedPr(raw, 1, "waiting_review");
  raw.prepare("UPDATE pull_requests SET waiting_since = ?").run(BACKUP_AT);
  await catchUpAfterRestore({ data, engine: waiting({ roundEntryHead: "abc123", readinessWaitKey: waitKey }) });
  const wait = ownedAssessmentWait(readCloserLook(data, "owner/repo#1"), "1");
  assert.deepEqual([wait?.head, wait?.jobKey], ["abc123", "77"]);
  assert.match(wait?.result ?? "", new RegExp(waitKey), "the gate clears this wait's key when it ends");
  const since = String(raw.prepare("SELECT waiting_since FROM pull_requests").get()?.waiting_since);
  assert.equal(selectFreshReview([{ id: 5, submitted_at: "2026-01-02T00:00:00Z" }], 0, since), undefined, "the verdict being assessed is not consumed again");

  // Without the head, the poller must see a changed one and send the run back to the gate.
  const old = restored();
  await catchUpAfterRestore({ data: old.data, engine: waiting({}) });
  assert.equal(ownedAssessmentWait(readCloserLook(old.data, "owner/repo#1"), "1")?.head, "unknown");

  // A record the backup has for the same wait is exact, so it stays.
  const same = restored();
  seedPr(same.raw, 1, "waiting_review");
  writeCloserLook(same.data, "owner/repo#1", { phase: "awaiting", head: "exact", jobKey: "77", owner: "1" });
  await catchUpAfterRestore({ data: same.data, engine: waiting({ roundEntryHead: "abc123", readinessWaitKey: waitKey }) });
  assert.equal(readCloserLook(same.data, "owner/repo#1")?.head, "exact");
});

test("an assessment wait that ended since the backup does not hold up the run's next review wait", async () => {
  const { data, raw } = restored();
  seedPr(raw, 1, "waiting_review");
  writeCloserLook(data, "owner/repo#1", { phase: "awaiting", head: "abc123", jobKey: "77", owner: "1" });
  await catchUpAfterRestore({ data, engine: fakeEngine([{ key: "1", process: "convergence-loop", vars: { prKey: "owner/repo#1" }, at: ["gw-review-wait"] }]) });
  assert.equal(readCloserLook(data, "owner/repo#1")?.phase, "escalated");
});

test("a feature run a human abandoned since the backup stays abandoned, with the reason", async () => {
  const model = readFileSync(new URL("../resources/processes/feature.bpmn", import.meta.url), "utf8");
  // Every top-level end event of the model but the normal one and the MCP start's.
  const ends = [...model.matchAll(/^ {4}<bpmn:endEvent id="(\w+)"/gm)].map((m) => m[1]).filter((e) => e !== "End" && e !== "EndMcp");
  assert.deepEqual(ends.sort(), Object.keys(FEATURE_ABANDON_ENDS).sort());
  const labels: Record<string, string> = {
    EndReadinessAbandoned: "upstream never ready (abandoned)",
    EndClaimCancelled: "issue claimed elsewhere (cancelled)",
    EndLockAbandoned: "repo lock never drained (abandoned)",
  };
  const { data, raw } = restored();
  const cases = ends.flatMap((end) => ["running", "waiting_lock"].map((status) => ({ end, status })));
  for (const [i, { status }] of cases.entries()) {
    raw
      .prepare("INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, created_at, updated_at) VALUES (?, 'owner/repo', ?, 'https://example.com', 'main', ?, ?, ?, ?)")
      .run(`owner/repo#${i + 1}`, i + 1, status, String(i + 1), BACKUP_AT, BACKUP_AT);
  }
  const report = await catchUpAfterRestore({ data, engine: fakeEngine(cases.map(({ end }, i): FakeInstance => ({ key: String(i + 1), process: "feature", state: "COMPLETED", steps: [[5, end]] }))) });
  const rows = raw.prepare("SELECT status, delivery_label FROM feature_runs ORDER BY issue_number").all();
  assert.deepEqual(rows.map((r) => Object.values(r)), cases.map(({ end }) => ["abandoned", labels[end]]));
  assert.deepEqual(report?.notRecoverable, []);
});
