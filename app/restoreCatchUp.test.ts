// The catch-up after a restore, against the shipping schema and a scripted engine (issue #2041).
// The same step against a real engine: e2e/app-recovery.e2e.ts and e2e/gateway/app-recovery.gateway.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { mock, test } from "node:test";
import type { DataLayer } from "@nanobpm/urban";
import { freshData, sqliteDb } from "../test/reconcileDb.ts";
import { readCloserLook, writeCloserLook } from "./closerLook.ts";
import { recordRunPriority } from "./priority.ts";
import { changeRunPriority } from "./priorityPasses.ts";
import { serialTx } from "./serialTx.ts";
import { acquireRepoLock, admitRepoLock, releaseRepoLock, resumeRepoLock } from "./repoLockStore.ts";
import { type CatchUpDeps, type CatchUpReport, catchUpAfterRestore, FEATURE_ABANDON_ENDS, livePrStatus } from "./restoreCatchUp.ts";
import { closeCancelledHold, endRestore, enforceHolds, engineReadsCurrent, engineSuspension, heldRuns, type HoldEngine, openHold, resumeHeld, type SetSuspension, withHold } from "./restoreHolds.ts";

/** These fake engines are never behind, unless a test says so. */
const readsCurrent = (): Promise<void> => Promise.resolve();

const BACKUP_AT = "2026-01-01T00:00:00.000Z";

interface FakeInstance {
  key: string;
  process: string;
  state?: "ACTIVE" | "SUSPENDED" | "COMPLETED" | "TERMINATED";
  parent?: string;
  startDate?: string;
  vars?: Record<string, unknown>;
  at?: string[];
  /** The elements of its open user tasks. */
  tasks?: string[];
  /** The engine's searches do not show it (yet). */
  hidden?: boolean;
  /** Element instances with their engine keys: [key, element id, state]. */
  steps?: [number, string, ("ACTIVE" | "COMPLETED" | "TERMINATED")?][];
}

function fakeEngine(instances: FakeInstance[], clipped: string[] = []): CatchUpDeps["engine"] {
  const page = (items: unknown[]) => ({ items, page: { totalItems: items.length } });
  const engine = {
    searchProcessInstancesPage: async ({ filter }: { filter: Record<string, any> }) =>
      page(
        instances
          .filter((i) => !i.hidden)
          .filter((i) => filter.state === undefined || (i.state ?? "ACTIVE") === filter.state)
          .filter((i) => filter.processInstanceKeys === undefined || filter.processInstanceKeys.includes(i.key))
          .filter((i) => filter.startDate === undefined || (i.startDate ?? "") >= filter.startDate.$gte)
          .map((i) => ({ processInstanceKey: i.key, processDefinitionId: i.process, state: i.state ?? "ACTIVE", parentProcessInstanceKey: i.parent ?? null })),
      ),
    searchVariablesPage: async ({ filter }: { filter: Record<string, any> }) =>
      page(
        Object.entries(instances.find((i) => i.key === filter.processInstanceKey)?.vars ?? {}).filter(([, value]) => value !== undefined).map(([name, value]) => ({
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
      ].filter((e) => (f.elementId === undefined || e.elementId === f.elementId) && (f.state === undefined || e.state === f.state));
    },
    openUserTasks: async ({ processInstanceKey }: { processInstanceKey: string }) =>
      (instances.find((i) => i.key === processInstanceKey)?.tasks ?? []).map((elementId) => ({ elementId, userTaskKey: `t-${elementId}` })),
  };
  return engine as unknown as CatchUpDeps["engine"];
}

/** Suspends the scripted instances, as the engine would: a parent does not suspend its children. */
const suspender =
  (instances: FakeInstance[]): SetSuspension =>
  async (key, action) => {
    const i = instances.find((x) => x.key === key);
    if (!i || i.state === "COMPLETED" || i.state === "TERMINATED") return false;
    i.state = action === "suspension" ? "SUSPENDED" : "ACTIVE";
    return true;
  };

async function catchUp(data: DataLayer, instances: FakeInstance[], more: Partial<CatchUpDeps> = {}): Promise<CatchUpReport> {
  const report = await catchUpAfterRestore({ data, readsCurrent, engine: fakeEngine(instances), suspension: suspender(instances), prLiveness: async () => "open", ...more });
  assert.ok(report);
  return report;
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

test("runs that began and ended since the backup are reported; one the backup knows is not", async () => {
  const { data, raw } = restored();
  seedPr(raw, 1, "converged");
  const report = await catchUpAfterRestore({
    readsCurrent,
    data,
    engine: fakeEngine([
      { key: "1", process: "convergence-loop", state: "COMPLETED", startDate: "2025-12-31T23:59:00.000Z", vars: { prKey: "owner/repo#1" } },
      // Started after the backup, but the engine's clock is two minutes behind the app's.
      { key: "2", process: "convergence-loop", state: "COMPLETED", startDate: "2025-12-31T23:58:30.000Z", vars: { prKey: "owner/repo#2" } },
    ]),
  });
  assert.deepEqual(report?.notRecoverable.map((i) => i.key), ["owner/repo#2"]);
});

test("a run that is lost is reported although an earlier or unrelated run has the row, not when a later run has it", async () => {
  const lost: FakeInstance = { key: "20", process: "feature", state: "COMPLETED", startDate: "2026-01-01T01:00:00.000Z", vars: { featureKey: "owner/repo#5" } };
  const earlier = restored();
  seedFeature(earlier.raw, "10", "merged");
  assert.deepEqual((await catchUp(earlier.data, [lost])).notRecoverable.map((i) => i.key), ["owner/repo#5"]);
  assert.deepEqual(rows(earlier.raw, "SELECT process_key, status FROM feature_runs"), [["10", "merged"]], "not rebuilt");

  const later = restored();
  seedFeature(later.raw, "10", "merged");
  await lock(later.data, "owner/repo#5", "30");
  const report = await catchUp(later.data, [lost, feature({ key: "30", startDate: "2026-01-01T02:00:00.000Z" })]);
  assert.deepEqual(report.notRecoverable, []);
});

test("a clipped variable is read in full; what cannot be read stops the start and keeps the debt", async () => {
  const { data, raw } = restored();
  const engine = fakeEngine([{ key: "1", process: "convergence-loop", vars: { prKey: "owner/repo#1", autoMerge: false }, at: ["round"] }], ["prKey"]);
  await assert.rejects(catchUpAfterRestore({ data, readsCurrent, engine, suspension: async () => true, fullVariable: async () => undefined }), /could not read the variable prKey of process instance 1/);
  assert.equal(owed(raw), 1);
  assert.equal(statusOf(raw, 1), undefined);

  await assert.rejects(catchUpAfterRestore({ data, readsCurrent, suspension: async () => true, engine: { ...engine, searchProcessInstancesPage: () => Promise.reject(new Error("engine down")) } }), /engine down/);
  assert.equal(owed(raw), 1);

  await lock(data, "owner/repo#1", "1");
  await catchUpAfterRestore({ data, readsCurrent, engine, suspension: async () => true, fullVariable: async () => '"owner/repo#1"' });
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

test("a delivery graph that began and ended since the backup is reported", async () => {
  const { data } = restored();
  const report = await catchUpAfterRestore({ data, readsCurrent, engine: fakeEngine([{ key: "9", process: "delivery-graph-abc", state: "COMPLETED", startDate: "2026-01-02T00:00:00.000Z" }]) });
  assert.deepEqual(report?.notRecoverable.map((i) => i.table), ["delivery_graph_runs"]);
});

const PR_VARS = { prKey: "owner/repo#1", autoMerge: false };
/** A PR run that will not merge, past its lock step. */
const loop = (more: Partial<FakeInstance> = {}): FakeInstance => ({ key: "1", process: "convergence-loop", at: ["gw-review-wait"], ...more, vars: { ...PR_VARS, ...more.vars } });
const feature = (more: Partial<FakeInstance> = {}): FakeInstance => ({ key: "10", process: "feature", ...more, vars: { featureKey: "owner/repo#5", lockMode: "shared", ...more.vars } });
const PAST_LOCK: FakeInstance["steps"] = [[300, "lock-wait"]];
const lock = (data: DataLayer, runKey: string, processKey: string, mode: "shared" | "exclusive" = "shared") =>
  resumeRepoLock(data, { repo: "owner/repo", runKey, mode, processKey, now: BACKUP_AT });
const rows = (raw: DatabaseSync, sql: string) => raw.prepare(sql).all().map((r) => Object.values(r));
function seedRow(raw: DatabaseSync, table: string, values: Record<string, string | number>): void {
  const all = { created_at: BACKUP_AT, updated_at: BACKUP_AT, ...values };
  raw.prepare(`INSERT INTO ${table} (${Object.keys(all).join(", ")}) VALUES (${Object.keys(all).map(() => "?").join(", ")})`).run(...Object.values(all));
}
const seedPlan = (raw: DatabaseSync, key: string, status = "dispatched") =>
  seedRow(raw, "plans", { plan_key: "owner/repo#14", repo: "owner/repo", issue_number: 14, issue_url: "https://example.com", status, process_key: key, task_count: 1 });
const seedFeature = (raw: DatabaseSync, key: string, status = "running") =>
  seedRow(raw, "feature_runs", { feature_key: "owner/repo#5", repo: "owner/repo", issue_number: 5, issue_url: "https://example.com", base_branch: "main", status, process_key: key });
/** The derived views the runtime creates at boot, after the catch-up. */
function trackingViews(raw: DatabaseSync): void {
  for (const t of ["feature_runs", "plans", "pull_requests", "delivery_graph_runs"]) raw.exec(`CREATE VIEW ${t}__tracking AS SELECT *, NULL AS owner_terminated, status AS derived_status FROM ${t}`);
}

/** The run `key` is held: nothing of it runs on the engine, somebody setting it going is undone, and the report and
 *  the operator's list say why. */
async function assertHeld(at: { data: DataLayer }, instances: FakeInstance[], report: CatchUpReport, key: string, reason: RegExp, resumable = true): Promise<void> {
  assert.match(report.held.find((h) => h.key === key)?.detail ?? "", reason);
  const listed = (await heldRuns(at.data)).find((r) => r.processInstanceKey === key);
  assert.match(listed?.reason ?? "", reason);
  assert.equal(listed?.resumable, resumable);
  const ofRun = instances.filter((i) => (i.key === key || i.parent === key) && i.state !== "COMPLETED");
  for (const i of ofRun) assert.equal(i.state, "SUSPENDED", i.key);
  for (const i of ofRun) i.state = "ACTIVE";
  await enforceHolds(at.data, fakeEngine(instances) as HoldEngine, suspender(instances));
  for (const i of ofRun) assert.equal(i.state, "SUSPENDED", `${i.key} is suspended again`);
}
const resumeRun = (data: DataLayer, instances: FakeInstance[], rootKey: string, set: SetSuspension = suspender(instances)) =>
  resumeHeld(data, fakeEngine(instances) as HoldEngine, { rootKey, by: "op" }, set);
async function cancelRun(data: DataLayer, key: string): Promise<void> {
  const hold = await openHold(data, key);
  assert.ok(hold);
  await closeCancelledHold(data, hold, "op");
}
const lostPrs = (raw: DatabaseSync) => rows(raw, "SELECT pr_key FROM restore_lost_prs ORDER BY pr_key").flat();

// ── Rebuilt ──────────────────────────────────────────────────────────────────────────────────────

test("a live PR run gets its row, its keys and its open question back, and is held", async () => {
  const at = restored();
  const run = loop({ at: ["wait-answer"], vars: { round: 3, escalationId: 42, question: "Which one?", dependsOn: ["owner/repo#3"], prUrl: "https://example.com/pull/1", abandonUrl: "https://example.com/abandon?token=t1" } });
  await lock(at.data, "owner/repo#1", "1");
  await assertHeld(at, [run], await catchUp(at.data, [run]), "1", /check the PR for prerequisites/);
  assert.deepEqual(rows(at.raw, "SELECT pr_key, status, process_key, current_round, url, abandon_token, merge_requested FROM pull_requests"), [
    ["owner/repo#1", "escalated", "1", 3, "https://example.com/pull/1", "t1", 0],
  ]);
  assert.deepEqual(rows(at.raw, "SELECT id, question, status FROM escalations"), [[42, "Which one?", "open"]]);
  assert.deepEqual(rows(at.raw, "SELECT depends_on_key FROM pr_dependencies"), [["owner/repo#3"]]);
});

test("a declared dependency is not left on an edge the app may release by itself", async () => {
  const { data, raw } = restored();
  raw.prepare("INSERT INTO pr_dependencies (pr_key, depends_on_key, created_at, source) VALUES ('owner/repo#1', 'owner/repo#3', ?, 'overlap')").run(BACKUP_AT);
  await catchUp(data, [{ key: "1", process: "merge-loop", vars: { prKey: "owner/repo#1", dependsOn: "owner/repo#3 owner/repo#4\nowner/repo#5" }, at: ["gw-merge-wait"] }]);
  assert.deepEqual(rows(raw, "SELECT depends_on_key, source FROM pr_dependencies ORDER BY depends_on_key"), [["owner/repo#3", null], ["owner/repo#4", null], ["owner/repo#5", null]]);
});

test("a live feature run is linked to its PR, and its open questions come back", async () => {
  const at = restored();
  const run = feature({ vars: { prKey: "owner/repo#8" }, tasks: ["feature-blocked"] });
  const child: FakeInstance = { key: "11", parent: "10", process: "human-escalation", vars: { subjectKey: "owner/repo#5", question: "How?" }, tasks: ["escalation"] };
  await lock(at.data, "owner/repo#5", "10");
  await assertHeld(at, [run, child], await catchUp(at.data, [run, child]), "10", /check the issue/);
  assert.deepEqual(rows(at.raw, "SELECT feature_key, status, process_key, pr_key FROM feature_runs"), [["owner/repo#5", "escalated", "10", "owner/repo#8"]]);
  assert.deepEqual(rows(at.raw, "SELECT feature_key, question FROM feature_escalations"), [["owner/repo#5", "How?"]]);
});

test("a PR submitted again after the backup takes the settings of its new run; a merge stage keeps those it does not carry", async () => {
  const again = loop({ vars: { maxRounds: 9, humanApproval: false, autoResolveEscalations: false } });
  const merge: FakeInstance = { key: "1", process: "merge-loop", vars: { prKey: "owner/repo#1", autoMerge: true, humanApproval: false }, at: ["gw-merge-wait"] };
  for (const [run, want] of [[again, [0, 0, 9, 0]], [merge, [1, 1, 5, 1]]] as const) {
    const { data, raw } = restored();
    seedPr(raw, 1, "merged");
    raw.prepare("UPDATE pull_requests SET process_key = '0', merge_requested = 1, merge_human_approval = 1, max_rounds = 5, auto_resolve_escalations = 1, merged_at = ?, acknowledged_at = ?, last_round_head = 'old'").run(BACKUP_AT, BACKUP_AT);
    await catchUp(data, [run]);
    assert.deepEqual(rows(raw, "SELECT process_key, merge_requested, merge_human_approval, max_rounds, auto_resolve_escalations, merged_at, acknowledged_at, last_round_head FROM pull_requests"), [["1", ...want, null, null, null]]);
    if (run === merge) assert.match((await heldRuns(data))[0].reason, /human approval/);
  }
});

test("a live feature run about to end keeps the ending the app would otherwise take for nothing to do", async () => {
  const cases: [string, FakeInstance["vars"], string][] = [
    ["lock-release", { featureStatus: "blocked" }, "blocked"],
    ["record-blocked-ack", { featureStatus: "blocked" }, "awaiting_operator"],
    ["lock-release", { featureStatus: "opened" }, "opened"],
    ["lock-release", {}, "running"],
  ];
  for (const [step, vars, want] of cases) {
    const { data, raw } = restored();
    seedFeature(raw, "10", "awaiting_operator");
    await catchUp(data, [feature({ at: [step], vars })]);
    assert.equal(raw.prepare("SELECT status FROM feature_runs").get()?.status, want);
  }
});

test("a question answered since the backup is not asked again", async () => {
  const { data, raw } = restored();
  seedPr(raw, 1, "escalated");
  raw.prepare("INSERT INTO escalations (pr_key, round_no, kind, question, status, asked_at) VALUES ('owner/repo#1', 1, 'question', 'Old?', 'open', ?)").run(BACKUP_AT);
  writeCloserLook(data, "owner/repo#1", { phase: "awaiting", head: "abc123", jobKey: "77", owner: "1" });
  await lock(data, "owner/repo#1", "1");
  await catchUp(data, [loop()]);
  assert.equal(statusOf(raw, 1), "waiting_review");
  assert.equal(raw.prepare("SELECT status FROM escalations").get()?.status, "stale");
  assert.equal(readCloserLook(data, "owner/repo#1")?.phase, "escalated", "an assessment wait that ended does not hold up the next review wait");
});

test("runs that plainly completed are finished; a terminated one is left to instance tracking", async () => {
  const { data, raw } = restored();
  for (const n of [1, 2, 3, 5]) seedPr(raw, n, "converging");
  seedFeature(raw, "10", "waiting_lock");
  const ended = (n: number): FakeInstance => ({ key: String(n), process: "convergence-loop", state: "COMPLETED", steps: [[n, "End"]] });
  const says: Record<number, "merged" | "closed" | "open"> = { 1: "merged", 2: "closed", 3: "open" };
  const instances = [ended(1), ended(2), ended(3), { ...ended(5), state: "TERMINATED" as const }, feature({ state: "COMPLETED", steps: [[9, "End"]], vars: { pr: "owner/repo#8" } })];
  const report = await catchUp(data, instances, { prLiveness: async (_r, n) => says[n] });
  assert.deepEqual([1, 2, 3, 5].map((n) => statusOf(raw, n)), ["merged", "abandoned", "converged", "converging"]);
  assert.deepEqual(rows(raw, "SELECT status, pr_key FROM feature_runs"), [["running", "owner/repo#8"]], "the delivery poller settles it from its PR");
  assert.deepEqual([report.held, owed(raw)], [[], 0]);
  assert.equal(await catchUpAfterRestore({ data, readsCurrent, engine: fakeEngine(instances) }), null, "once");
});

test("a feature dispatched again after the backup keeps nothing of the run the backup knows", async () => {
  const { data, raw } = restored();
  seedFeature(raw, "9", "merged");
  raw.prepare("UPDATE feature_runs SET pr_key = 'owner/repo#8', converge = 1, auto_merge = 1, human_approval = 0, outcome = 'merged', delivery_label = 'merged', acknowledged_at = ?, engine_completed_at = ?, custom_instructions = 'old'").run(BACKUP_AT, BACKUP_AT);
  await lock(data, "owner/repo#5", "10");
  await catchUp(data, [feature({ vars: { converge: false, autoMerge: false, humanApproval: true, priority: 2, agentSlaTimeout: "PT3H", agentSlaSource: "explicit", autoResolveEscalations: false, autoResolveEscalationsSource: "default" } })]);
  assert.deepEqual(rows(raw, "SELECT status, process_key, pr_key, converge, auto_merge, human_approval, outcome, delivery_label, acknowledged_at, engine_completed_at, custom_instructions FROM feature_runs"), [
    ["running", "10", null, 0, 0, 1, null, null, null, null, null],
  ]);
  assert.deepEqual(rows(raw, "SELECT timeout, source FROM run_agent_sla WHERE subject_key = 'owner/repo#5'"), [["PT3H", "explicit"]]);
  assert.deepEqual(rows(raw, "SELECT priority, source FROM run_priorities WHERE subject_key = 'owner/repo#5'"), [[2, "explicit"]]);
  assert.deepEqual(rows(raw, "SELECT source FROM auto_resolve_escalations_sources WHERE subject_key = 'feature:owner/repo#5'"), [["default"]]);
});

test("a row of the very run that is live keeps its settings and its PR", async () => {
  const { data, raw } = restored();
  seedFeature(raw, "10", "waiting_lock");
  raw.prepare("UPDATE feature_runs SET pr_key = 'owner/repo#8', converge = 1, human_approval = 1").run();
  await lock(data, "owner/repo#5", "10");
  await catchUp(data, [feature({ vars: { converge: false } })]);
  assert.deepEqual(rows(raw, "SELECT pr_key, converge, human_approval FROM feature_runs"), [["owner/repo#8", 1, 1]]);
});

test("a priority changed since the backup is taken from the live run, and its source is kept", async () => {
  const { data, raw } = restored();
  seedFeature(raw, "10", "running");
  seedPr(raw, 1, "converging");
  await recordRunPriority(data, "owner/repo#5", { priority: 0, source: "label" });
  await recordRunPriority(data, "owner/repo#1", { priority: 0, source: "inherited" });
  await catchUp(data, [feature({ vars: { priority: 2 } }), loop({ vars: { priority: 2 } })]);
  assert.deepEqual(rows(raw, "SELECT subject_key, priority, source FROM run_priorities ORDER BY subject_key"), [["owner/repo#1", 2, "inherited"], ["owner/repo#5", 2, "label"]]);
});

test("an epic and a delivery graph take their live priority too, and keep its source", async () => {
  const { data, raw } = restored();
  seedPlan(raw, "14");
  seedRow(raw, "delivery_graph_runs", { run_key: "graph-1", digest: "d", status: "running", process_key: "20" });
  await recordRunPriority(data, "owner/repo#14", { priority: 0, source: "label" });
  await recordRunPriority(data, "graph-1", { priority: 0, source: "inherited" });
  await catchUp(data, [
    { key: "14", process: "plan-fanout", vars: { planKey: "owner/repo#14", repo: "owner/repo", priority: 2 } },
    { key: "20", process: "delivery-graph-abc", vars: { priority: 2 } },
  ]);
  assert.deepEqual(rows(raw, "SELECT subject_key, priority, source FROM run_priorities ORDER BY subject_key"), [["graph-1", 2, "inherited"], ["owner/repo#14", 2, "label"]]);
});

test("a PR started after the backup follows the priority of the run that opened it, not one submitted by itself", async () => {
  const { data, raw } = restored();
  seedFeature(raw, "10", "running");
  await catchUp(data, [
    feature({ vars: { priority: 0 } }),
    loop({ vars: { priority: 0, rootRequestKey: "owner/repo#5" } }),
    loop({ key: "2", vars: { prKey: "owner/repo#2", priority: 0, rootRequestKey: "owner/repo#2" } }),
  ]);
  assert.deepEqual(rows(raw, "SELECT subject_key, source FROM run_priorities ORDER BY subject_key"), [["owner/repo#1", "inherited"], ["owner/repo#2", "explicit"], ["owner/repo#5", "explicit"]]);
  trackingViews(raw);
  raw.exec("CREATE VIEW batch_runs__tracking AS SELECT *, status AS derived_status FROM batch_runs");
  const fetched = mock.method(globalThis, "fetch", async () => Response.json({ items: [], page: { totalItems: 0 } }));
  try {
    const change = await changeRunPriority(data, { base: "http://localhost", headers: {} }, "owner/repo#5", 2);
    assert.deepEqual([change?.keys, change?.instances], [["owner/repo#5", "owner/repo#1"], 2]);
  } finally {
    fetched.mock.restore();
  }
  assert.deepEqual(rows(raw, "SELECT subject_key, priority FROM run_priorities ORDER BY subject_key"), [["owner/repo#1", 2], ["owner/repo#2", 0], ["owner/repo#5", 2]]);
});

// ── Held, one test per category ──────────────────────────────────────────────────────────────────

test("held: every live run, whatever it is and wherever it is, its children included", async () => {
  const runs: [FakeInstance, RegExp][] = [
    [loop({ key: "1" }), /assessment or a readiness wait/],
    [loop({ key: "2", at: ["gw-assessment-wait"], vars: { prKey: "owner/repo#2" } }), /assessment or a readiness wait/],
    [loop({ key: "3", vars: { prKey: "owner/repo#3", readinessWaitKey: "owner/repo#3@wait:77" } }), /assessment or a readiness wait/],
    [{ key: "4", process: "merge-loop", vars: { prKey: "owner/repo#4" }, at: ["gw-merge-wait"] }, /a dependency/],
    [loop({ key: "5", state: "SUSPENDED", vars: { prKey: "owner/repo#5" } }), /a dependency/],
    [feature({ key: "6", vars: { featureKey: "owner/repo#6" } }), /a prerequisite/],
    [{ key: "7", process: "friction-sweep" }, /may be missing/],
  ];
  const at = restored();
  const instances = runs.flatMap(([run]): FakeInstance[] => [run, { key: `${run.key}0`, parent: run.key, process: "human-escalation" }]);
  const report = await catchUp(at.data, instances);
  for (const [run, reason] of runs) await assertHeld(at, instances, report, run.key, reason);
  assert.equal(report.held.length, runs.length, "one hold per run");
});

test("held: a run whose repo lock the database does not show takes it when it is resumed", async () => {
  // Nothing the engine shows of its steps proves that it has the lock, or that it has not.
  for (const steps of [PAST_LOCK, [], [[300, "lock-wait", "ACTIVE"]]] as FakeInstance["steps"][]) {
    const at = restored();
    const instances = [loop({ steps }), feature({ steps })];
    const report = await catchUp(at.data, instances);
    await assertHeld(at, instances, report, "1", /check the PR/);
    await assertHeld(at, instances, report, "10", /check the issue/);
    for (const key of ["1", "10"]) assert.deepEqual(await resumeRun(at.data, instances, key), { ok: true });
    assert.deepEqual(rows(at.raw, "SELECT run_key, state, process_key FROM repo_locks ORDER BY run_key"), [["owner/repo#1", "held", "1"], ["owner/repo#5", "held", "10"]]);
  }
});

test("held: an exclusive run; once it is resumed, its lock protects it", async () => {
  const at = restored();
  const instances = [feature({ steps: PAST_LOCK, vars: { lockMode: "exclusive" } })];
  await assertHeld(at, instances, await catchUp(at.data, instances), "10", /check the issue/);
  trackingViews(at.raw);
  const ask = () => acquireRepoLock(at.data, fakeEngine(instances) as never, { repo: "owner/repo", runKey: "owner/repo#4", mode: "shared", processKey: "40", jobKey: "400" });
  assert.equal((await ask()).granted, false, "no lock is granted before the recovery ends");
  assert.deepEqual(await resumeRun(at.data, instances, "10"), { ok: true });
  assert.equal(instances[0].state, "ACTIVE");
  assert.deepEqual(rows(at.raw, "SELECT mode, state, process_key FROM repo_locks WHERE run_key = 'owner/repo#5'"), [["exclusive", "held", "10"]]);
  assert.equal(await endRestore(at.data, fakeEngine(instances) as HoldEngine, suspender(instances)), null);
  assert.equal((await ask()).granted, false, "now behind the lock itself");
});

test("held: a queued lock of the feature run does not protect its PR run", async () => {
  const at = restored();
  seedFeature(at.raw, "10", "waiting_lock");
  at.raw.prepare("UPDATE feature_runs SET pr_key = 'owner/repo#1'").run();
  await lock(at.data, "owner/repo#5", "10");
  at.raw.prepare("UPDATE repo_locks SET mode = 'exclusive', state = 'queued', granted_at = NULL").run();
  const run = loop({ steps: PAST_LOCK });
  await assertHeld(at, [run], await catchUp(at.data, [run]), "1", /check the PR/);
  const resumed = await resumeRun(at.data, [run], "1");
  assert.deepEqual([resumed.ok, rows(at.raw, "SELECT run_key FROM repo_locks WHERE state = 'held'")], [true, [["owner/repo#1"]]], "it takes its own");
});

test("held: a run waiting for prerequisites the app has no record of can only be cancelled", async () => {
  const at = restored();
  const instances = [feature(), { key: "11", parent: "10", process: "prerequisite-wait" }];
  await assertHeld(at, instances, await catchUp(at.data, instances), "10", /no record of the prerequisites/, false);
});

test("held: a run with no readable key can only be cancelled, and the row it had is not settled", async () => {
  const at = restored();
  seedPr(at.raw, 1, "waiting_review");
  const instances = [loop({ vars: { prKey: undefined } }), feature({ vars: { featureKey: undefined } })];
  const report = await catchUp(at.data, instances);
  await assertHeld(at, instances, report, "1", /no readable prKey/, false);
  await assertHeld(at, instances, report, "10", /no readable featureKey/, false);
  assert.equal(statusOf(at.raw, 1), "waiting_review");
});

test("held: a live feature run whose PR has no record can only be cancelled, and its PR is on the lost list", async () => {
  const at = restored();
  const instances = [
    feature({ at: ["converge-feature"], vars: { featureStatus: "opened", prKey: "owner/repo#1", converge: true, autoMerge: true } }),
    loop({ state: "TERMINATED", startDate: "2026-01-02T00:00:00.000Z" }),
  ];
  await assertHeld(at, instances, await catchUp(at.data, instances), "10", /no record of its PR owner\/repo#1/, false);
  assert.deepEqual(lostPrs(at.raw), ["owner/repo#1"]);
});

test("held: epics, batches, delivery graphs, retrospectives, triage and release gates, with their children", async () => {
  const cases: [string, string, (raw: DatabaseSync) => void, Record<string, unknown>][] = [
    ["plan-fanout", "plans", (raw) => seedPlan(raw, "1"), { planKey: "owner/repo#14" }],
    ["batch-plan", "batch_runs", () => {}, {}],
    ["delivery-graph-abc", "delivery_graph_runs", () => {}, {}],
    ["retro", "plan_conformance", () => {}, { planKey: "owner/repo#14", repo: "owner/repo" }],
    ["issue-triage", "triage_runs", (raw) => seedRow(raw, "triage_runs", { triage_key: "owner/repo#5", repo: "owner/repo", issue_number: 5, issue_url: "https://example.com", status: "triaging", process_key: "1" }), { repo: "owner/repo" }],
    ["release-gate", "release_gates", () => {}, { repo: "owner/repo" }],
  ];
  for (const [process, table, seed, vars] of cases) {
    const at = restored();
    seed(at.raw);
    const known = Number(at.raw.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n) > 0;
    const instances: FakeInstance[] = [
      { key: "1", process, vars },
      { key: "2", parent: "1", process: "human-escalation" },
    ];
    await assertHeld(at, instances, await catchUp(at.data, instances), "1", known ? /recorded in the app since the backup is lost/ : /only be cancelled/, known);
  }
});

test("held: a retrospective, whose question can be answered once it is resumed", async () => {
  for (const [element, status] of [["conformance-escalation", "reviewing"], ["synthesize", "reviewed"]]) {
    const { data, raw } = restored();
    seedPlan(raw, "90", "done");
    raw.prepare("INSERT INTO plan_conformance (plan_key, created_at, updated_at, status, review_status, process_key) VALUES ('owner/repo#14', ?, ?, 'filed', 'reviewing', '1')").run(BACKUP_AT, BACKUP_AT);
    const run: FakeInstance = { key: "1", process: "retro", vars: { planKey: "owner/repo#14", repo: "owner/repo" }, at: [element] };
    await catchUp(data, [run]);
    assert.deepEqual([run.state, raw.prepare("SELECT review_status AS s FROM plan_conformance").get()?.s], ["SUSPENDED", status]);
    assert.deepEqual(await resumeRun(data, [run], "1"), { ok: true });
  }
});

test("held: a run that was cancelled, abandoned or otherwise did not plainly complete", async () => {
  const model = readFileSync(new URL("../resources/processes/feature.bpmn", import.meta.url), "utf8");
  const ends = [...model.matchAll(/^ {4}<bpmn:endEvent id="(\w+)"/gm)].map((m) => m[1]).filter((e) => e !== "End" && e !== "EndMcp");
  assert.deepEqual(ends.sort(), [...FEATURE_ABANDON_ENDS].sort(), "every other end of the model is one");
  const cases: [FakeInstance["steps"], FakeInstance["vars"], RegExp][] = ends.map((end) => [[[5, end]], {}, /cancelled or abandoned/]);
  // Blocked and acknowledged, or with nothing to show for it: the poller would report "nothing to do" or a success.
  for (const vars of [{ featureStatus: "blocked" }, { featureStatus: "blocked", prKey: "owner/repo#8" }, {}]) cases.push([[[5, "End"]], vars, /completed without a PR or was blocked/]);
  for (const [steps, vars, reason] of cases) {
    const at = restored();
    seedFeature(at.raw, "10");
    const instances = [feature({ state: "COMPLETED", steps, vars })];
    await assertHeld(at, instances, await catchUp(at.data, instances), "10", reason, false);
  }
  for (const [step, live, mergeRequested, reason] of [
    ["EndLockAbandoned", "open", 0, /without converging/],
    ["End", "unknown", 0, /GitHub could not be read/],
    ["End", "open", 1, /its merge was still to come/],
  ] as const) {
    const at = restored();
    seedPr(at.raw, 1, "converging");
    at.raw.prepare("UPDATE pull_requests SET merge_requested = ?").run(mergeRequested);
    const run: FakeInstance = { key: "1", process: "convergence-loop", state: "COMPLETED", steps: [[5, step]] };
    await assertHeld(at, [run], await catchUp(at.data, [run], { prLiveness: async () => live }), "1", reason, false);
  }
  const at = restored();
  seedPlan(at.raw, "1");
  const epic: FakeInstance[] = [{ key: "1", process: "plan-fanout", state: "COMPLETED" }];
  await assertHeld(at, epic, await catchUp(at.data, epic), "1", /completed after the backup/, false);
});

test("held: a run in the backup that the engine no longer has", async () => {
  const at = restored();
  seedPr(at.raw, 1, "waiting_review");
  assert.match((await catchUp(at.data, [])).held[0].detail, /does not say how its run ended/);
});

test("a run in the backup that the searches for live runs miss is suspended by its key, and held once they show it", async () => {
  // Out of date once: the suspension brings the next search up to date.
  const once = restored();
  seedPr(once.raw, 1, "waiting_review");
  const run = loop({ hidden: true });
  const shows: SetSuspension = async (key, action) => {
    run.hidden = false;
    return await suspender([run])(key, action);
  };
  const report = await catchUp(once.data, [run], { suspension: shows });
  await assertHeld(once, [run], report, "1", /recorded since the backup/);

  // Only the search by key shows it: it is suspended, and the start stops with the catch-up still owed.
  const never = restored();
  seedPr(never.raw, 1, "waiting_review");
  const missed = loop();
  const engine = fakeEngine([missed]);
  const search = engine.searchProcessInstancesPage;
  const stale = { ...engine, searchProcessInstancesPage: (async (q: { filter: Record<string, unknown> }) => (q.filter.state === undefined ? await search(q as never) : { items: [], page: { totalItems: 0 } })) as typeof search };
  await assert.rejects(catchUp(never.data, [missed], { engine: stale }), /process instance 1 is live, but the engine's searches do not show it/);
  assert.deepEqual([missed.state, owed(never.raw), statusOf(never.raw, 1)], ["SUSPENDED", 1, "waiting_review"]);
});

test("a live run the catch-up did not see is held by the next pass, and restore-pending cannot end before that", async () => {
  const { data } = restored();
  const run = feature({ hidden: true });
  assert.deepEqual((await catchUp(data, [run])).held, []);
  run.hidden = false;
  assert.match((await endRestore(data, fakeEngine([run]) as HoldEngine, suspender([run]))) ?? "", /1 held run\(s\) are undecided: resume or cancel 10 first/);
  assert.equal(run.state, "SUSPENDED");
  assert.equal((await heldRuns(data))[0].resumable, false);
});

test("a PR run, or a feature run with an unknown PR, that is found after the catch-up puts its PR on the lost list when it is cancelled", async () => {
  for (const [run, lost] of [
    [loop({ hidden: true }), ["owner/repo#1"]],
    [feature({ hidden: true, vars: { pr: "https://github.com/owner/repo/pull/2" } }), ["owner/repo#2"]],
    [feature({ hidden: true }), []],
  ] as const) {
    const { data, raw } = restored();
    await catchUp(data, [run]);
    run.hidden = false;
    await enforceHolds(data, fakeEngine([run]) as HoldEngine, suspender([run]));
    assert.equal((await heldRuns(data))[0].subject, lost[0] ?? null);
    await cancelRun(data, run.key);
    assert.deepEqual(lostPrs(raw), lost);
  }
  // A PR with a record has a run of its own, which goes on.
  const { data, raw } = restored();
  seedPr(raw, 2, "converged");
  const run = feature({ hidden: true, vars: { pr: "https://github.com/owner/repo/pull/2" } });
  await catchUp(data, [run]);
  run.hidden = false;
  await enforceHolds(data, fakeEngine([run]) as HoldEngine, suspender([run]));
  await cancelRun(data, run.key);
  assert.deepEqual(lostPrs(raw), []);
});

test("a run that drops out of sight while it is suspended is held all the same", async () => {
  const { data } = restored();
  const run = loop();
  const set: SetSuspension = async (key, action) => {
    run.hidden = true;
    return await suspender([run])(key, action);
  };
  assert.deepEqual((await catchUp(data, [run], { suspension: set })).held.map((h) => h.key), ["1"]);
});

test("held: a run of a kind the app does not track; one started after the backup can only be cancelled", async () => {
  for (const [startDate, resumable] of [["2025-12-01T00:00:00.000Z", true], ["2026-01-02T00:00:00.000Z", false]] as const) {
    const at = restored();
    const instances: FakeInstance[] = [{ key: "1", process: "friction-sweep", startDate }];
    await assertHeld(at, instances, await catchUp(at.data, instances), "1", resumable ? /may be missing/ : /only be cancelled/, resumable);
  }
});

// ── The operator's decision ──────────────────────────────────────────────────────────────────────

test("restore-pending ends only when every held run is decided, and an engine that cannot be read does not end it", async () => {
  const { data, raw } = restored();
  const instances = [loop(), feature()];
  const engine = fakeEngine(instances) as HoldEngine;
  const end = (e = engine) => endRestore(data, e, suspender(instances));
  const pending = () => Number(raw.prepare("SELECT count(*) AS n FROM app_restores WHERE ended_at IS NULL").get()?.n);
  assert.match((await end()) ?? "", /catch-up has not finished/);
  await catchUp(data, instances);
  assert.match((await end()) ?? "", /2 held run\(s\) are undecided/);
  assert.deepEqual(await resumeRun(data, instances, "10"), { ok: true });
  assert.match((await end()) ?? "", /resume or cancel 1 first/);
  instances[0].state = "TERMINATED";
  await cancelRun(data, "1");
  await assert.rejects(end({ ...engine, searchProcessInstancesPage: () => Promise.reject(new Error("engine down")) }), /engine down/);
  assert.equal(pending(), 1);
  assert.equal(await end(), null);
  assert.equal(pending(), 0);
  assert.equal(instances[1].state, "ACTIVE", "a resumed run stays resumed");
  assert.match((await end()) ?? "", /no recovery is pending/);
});

test("a cancelled run ends its row and its open question, and its PR goes on the lost list", async () => {
  const { data, raw } = restored();
  await catchUp(data, [loop({ at: ["wait-answer"], vars: { question: "Which one?" } }), feature()]);
  assert.deepEqual(lostPrs(raw), []);
  // Also for a run the engine no longer has.
  await cancelRun(data, "1");
  await cancelRun(data, "10");
  assert.equal(statusOf(raw, 1), "abandoned");
  assert.deepEqual(rows(raw, "SELECT status FROM escalations"), [["stale"]]);
  assert.deepEqual(rows(raw, "SELECT status FROM feature_runs"), [["abandoned"]]);
  assert.deepEqual([lostPrs(raw), await heldRuns(data)], [["owner/repo#1"], []]);
});

test("a held run whose instance has ended can only be cancelled", async () => {
  const { data } = restored();
  const run = loop();
  await catchUp(data, [run]);
  run.state = "COMPLETED"; // somebody resumed it on the engine
  const refused = await resumeRun(data, [run], "1");
  assert.ok(!refused.ok && /no longer has this run: cancel it/.test(refused.error));
  assert.equal((await heldRuns(data)).length, 1);
  await cancelRun(data, "1");
  assert.deepEqual(await heldRuns(data), []);
});

test("a held run the engine's searches do not show stays held, and is resumed whole", async () => {
  const { data } = restored();
  const instances: FakeInstance[] = [loop(), { key: "2", parent: "1", process: "human-escalation" }];
  await catchUp(data, instances);
  for (const i of instances) i.hidden = true;
  await enforceHolds(data, fakeEngine(instances) as HoldEngine, suspender(instances));
  assert.equal((await heldRuns(data)).length, 1);
  assert.deepEqual(await resumeRun(data, instances, "1"), { ok: true });
  assert.deepEqual(instances.map((i) => i.state), ["ACTIVE", "ACTIVE"]);
});

test("a resume that stopped half-way is completed although the engine refuses the instances that already run", async (t) => {
  const { data } = restored();
  const instances: FakeInstance[] = [loop(), { key: "2", parent: "1", process: "human-escalation" }];
  await catchUp(data, instances);
  // The engine's REST answers: 409 when the instance is already in that state.
  let broken = true;
  t.mock.method(globalThis, "fetch", async (url: unknown) => {
    if (String(url).endsWith("/jobs/search")) return Response.json({ items: [] });
    const [, key, action] = String(url).match(/process-instances\/(\w+)(?:\/(\w+))?$/) ?? [];
    const i = instances.find((x) => x.key === key);
    if (i && action === undefined) return Response.json({ state: i.state });
    const want = action === "suspension" ? "SUSPENDED" : "ACTIVE";
    if (!i) return new Response("", { status: 404 });
    if (key === "2" && broken) return new Response("", { status: 503 });
    if (i.state === want) return new Response("", { status: 409 });
    i.state = want;
    return new Response(null, { status: 204 });
  });
  await assert.rejects(resumeRun(data, instances, "1", engineSuspension), /refused the resumption of process instance 2: HTTP 503/);
  assert.equal((await heldRuns(data)).length, 1);
  broken = false;
  instances[1].state = "ACTIVE";
  assert.deepEqual(await resumeRun(data, instances, "1", engineSuspension), { ok: true });
  assert.deepEqual(instances.map((i) => i.state), ["ACTIVE", "ACTIVE"]);
  assert.equal(await engineSuspension("404", "suspension"), false);
});

test("another handler's rolled-back transaction does not undo the decision about a held run", async () => {
  for (const action of ["resume", "cancel"] as const) {
    const { data } = restored();
    const run = loop();
    await catchUp(data, [run]);
    let fail = () => {};
    const failing = new Promise<void>((_, reject) => (fail = () => reject(new Error("rolled back"))));
    const other = serialTx(data.open(), async () => await failing);
    const decided = action === "resume" ? resumeRun(data, [run], "1") : cancelRun(data, "1");
    for (let n = 0; n < 5; n++) await new Promise((r) => setImmediate(r));
    fail();
    await assert.rejects(other, /rolled back/);
    await decided;
    assert.deepEqual(await heldRuns(data), [], action);
  }
});

test("a held run is resumed with the status its loop is parked on, whole tree included, and only once", async () => {
  const { data, raw } = restored();
  const instances: FakeInstance[] = [{ key: "1", process: "merge-loop", vars: { prKey: "owner/repo#1" }, at: ["gw-merge-wait"] }, { key: "2", parent: "1", process: "human-escalation" }];
  await lock(data, "owner/repo#1", "1");
  await catchUp(data, instances);
  assert.deepEqual(instances.map((i) => i.state), ["SUSPENDED", "SUSPENDED"]);
  const resume = () => withHold("1", () => resumeHeld(data, fakeEngine(instances) as HoldEngine, { rootKey: "1", by: "op" }, suspender(instances)));
  // An engine that fails half-way leaves the hold unresolved, and the next try completes it.
  const failing = resumeHeld(data, fakeEngine(instances) as HoldEngine, { rootKey: "1", by: "op" }, () => Promise.reject(new Error("engine down")));
  await assert.rejects(failing, /engine down/);
  assert.equal((await heldRuns(data)).length, 1);
  const [first, second] = await Promise.all([resume(), resume()]);
  assert.deepEqual([first, second.ok || second.status], [{ ok: true }, 404]);
  assert.deepEqual(instances.map((i) => i.state), ["ACTIVE", "ACTIVE"]);
  assert.equal(statusOf(raw, 1), "waiting_merge");
  raw.prepare("UPDATE pull_requests SET status = 'merged'").run();
  assert.equal(statusOf(raw, 1), "merged", "the pollers move it again");
  await enforceHolds(data, fakeEngine(instances) as HoldEngine, suspender(instances));
  assert.equal(instances[0].state, "ACTIVE", "and it is not suspended again");
});

test("a resume waits for a lock that excludes the run", async () => {
  const { data, raw } = restored();
  const run = feature({ steps: PAST_LOCK });
  await catchUp(data, [run]);
  trackingViews(raw);
  await lock(data, "owner/repo#9", "90", "exclusive");
  const resume = () => resumeHeld(data, fakeEngine([run]) as HoldEngine, { rootKey: "10", by: "op" }, suspender([run]));
  const refused = await resume();
  assert.ok(!refused.ok && refused.status === 409 && /owner\/repo#9 holds a lock/.test(refused.error));
  assert.equal(run.state, "SUSPENDED");
  await releaseRepoLock(data, null, { repo: "owner/repo", runKey: "owner/repo#9" });
  assert.deepEqual(await resume(), { ok: true });
});

test("a second restore works the holds out again", async () => {
  const { data, raw } = restored();
  const run = loop({ vars: { autoMerge: true } });
  await catchUp(data, [run]);
  raw.prepare("INSERT INTO app_restores (backup_at) VALUES (?)").run(BACKUP_AT);
  const report = await catchUp(data, [run]);
  assert.equal(report.held.length, 1);
  assert.match((await heldRuns(data))[0].reason, /dependency/);
});

test("a poll pass and a resume take turns, so no suspension lands after the resume", async () => {
  const { data } = restored();
  const run = loop({ vars: { autoMerge: true } });
  await catchUp(data, [run]);
  run.state = "ACTIVE"; // somebody set it going: the pass wants to suspend it
  const set = suspender([run]);
  let reached = () => {};
  const suspending = new Promise<void>((r) => (reached = r));
  let land = () => {};
  const landed = new Promise<void>((r) => (land = r));
  const slow: SetSuspension = async (key, action) => {
    reached();
    await landed;
    return await set(key, action);
  };
  const pass = enforceHolds(data, fakeEngine([run]) as HoldEngine, slow);
  await suspending;
  const resume = withHold("1", () => resumeHeld(data, fakeEngine([run]) as HoldEngine, { rootKey: "1", by: "op" }, set));
  await new Promise((r) => setImmediate(r));
  land();
  assert.deepEqual([(await resume).ok, await pass, run.state], [true, undefined, "ACTIVE"]);
});

test("of two runs resumed together, the exclusive one never runs beside the other", async () => {
  const { data, raw } = restored();
  const a = feature({ steps: PAST_LOCK, vars: { lockMode: "exclusive" } });
  const b = feature({ key: "20", steps: PAST_LOCK, vars: { featureKey: "owner/repo#6" } });
  await catchUp(data, [a, b]);
  trackingViews(raw);
  const resume = (key: string) => withHold(key, () => resumeHeld(data, fakeEngine([a, b]) as HoldEngine, { rootKey: key, by: "op" }, suspender([a, b])));
  const done = await Promise.all([resume("10"), resume("20")]);
  assert.deepEqual(done.map((d) => d.ok).sort(), [false, true]);
  assert.deepEqual([a, b].map((i) => i.state).sort(), ["ACTIVE", "SUSPENDED"]);
  assert.equal(rows(raw, "SELECT run_key FROM repo_locks WHERE state = 'held'").length, 1);
});

test("a PR run is resumed under the exclusive lock of the feature run that handed it over", async () => {
  const { data, raw } = restored();
  const parent = feature({ steps: PAST_LOCK, vars: { lockMode: "exclusive", prKey: "owner/repo#1", converge: true } });
  const pr = loop({ steps: PAST_LOCK, vars: { lockMode: "exclusive" } });
  await catchUp(data, [parent, pr]);
  trackingViews(raw);
  for (const key of ["10", "1"]) {
    assert.deepEqual(await resumeHeld(data, fakeEngine([parent, pr]) as HoldEngine, { rootKey: key, by: "op" }, suspender([parent, pr])), { ok: true });
  }
  assert.deepEqual(rows(raw, "SELECT run_key, mode FROM repo_locks WHERE state = 'held'"), [["owner/repo#5", "exclusive"]]);
});

// ── A protection ends only on positive evidence ──────────────────────────────────────────────────

test("an exclusive resume waits for an active run that has no lock row", async () => {
  const { data, raw } = restored();
  const run = feature({ steps: PAST_LOCK, vars: { lockMode: "exclusive" } });
  await catchUp(data, [run]);
  trackingViews(raw);
  seedPr(raw, 9, "converging");
  const refused = await resumeRun(data, [run], "10");
  assert.ok(!refused.ok && refused.status === 409 && /owner\/repo#9 holds a lock/.test(refused.error));
  assert.equal(run.state, "SUSPENDED");
  raw.prepare("UPDATE pull_requests SET status = 'merged' WHERE number = 9").run();
  assert.deepEqual(await resumeRun(data, [run], "10"), { ok: true });
});

test("an exclusive resume checks and upgrades a shared lock that was not missing, its own or its feature run's", async () => {
  for (const own of [true, false]) {
    const { data, raw } = restored();
    const holder = own ? "owner/repo#1" : "owner/repo#5";
    if (!own) {
      seedFeature(raw, "10", "converging");
      raw.prepare("UPDATE feature_runs SET pr_key = 'owner/repo#1'").run();
    }
    await lock(data, holder, own ? "1" : "10");
    await lock(data, "owner/repo#9", "9");
    const run = loop({ steps: PAST_LOCK, vars: { autoMerge: true } });
    const parent = feature({ steps: PAST_LOCK, vars: { prKey: "owner/repo#1", converge: true } });
    const instances = own ? [run] : [run, parent];
    await catchUp(data, instances);
    trackingViews(raw);
    const exclusive = () => resumeHeld(data, fakeEngine(instances) as HoldEngine, { rootKey: "1", exclusive: true, by: "op" }, suspender(instances));
    const refused = await exclusive();
    assert.ok(!refused.ok && refused.status === 409 && /owner\/repo#9 holds a lock/.test(refused.error), JSON.stringify(refused));
    assert.equal(run.state, "SUSPENDED");
    await releaseRepoLock(data, fakeEngine(instances) as never, { repo: "owner/repo", runKey: "owner/repo#9", processKey: "9" });
    assert.deepEqual(await exclusive(), { ok: true });
    assert.deepEqual(rows(raw, "SELECT run_key, mode FROM repo_locks WHERE state = 'held'"), [[holder, "exclusive"]]);
  }
  // A run without a lock of its own cannot promise it.
  const { data } = restored();
  const run: FakeInstance = { key: "7", process: "retrospective" };
  await catchUp(data, [run]);
  const refused = await resumeHeld(data, fakeEngine([run]) as HoldEngine, { rootKey: "7", exclusive: true, by: "op" }, suspender([run]));
  assert.ok(!refused.ok && refused.status === 409);
  assert.equal(run.state, "SUSPENDED");
});

test("an exclusive resume that fails half-way keeps its exclusive lock when it is repeated without the flag", async () => {
  const { data, raw } = restored();
  const run = loop();
  await catchUp(data, [run]);
  trackingViews(raw);
  const failing: SetSuspension = async (key, action) => {
    if (action === "resumption") throw new Error("engine down");
    return await suspender([run])(key, action);
  };
  await assert.rejects(resumeHeld(data, fakeEngine([run]) as HoldEngine, { rootKey: "1", exclusive: true, by: "op" }, failing), /engine down/);
  const locks = () => rows(raw, "SELECT run_key, mode, state FROM repo_locks");
  assert.deepEqual(locks(), [["owner/repo#1", "exclusive", "held"]]);
  assert.deepEqual(await resumeRun(data, [run], "1"), { ok: true });
  assert.deepEqual(locks(), [["owner/repo#1", "exclusive", "held"]]);
});

test("a child that ended while the run was held does not keep it from being resumed", async () => {
  const { data } = restored();
  const instances: FakeInstance[] = [loop({ vars: { autoMerge: true } }), { key: "2", parent: "1", process: "human-escalation" }];
  await catchUp(data, instances);
  instances[1].state = "TERMINATED";
  assert.deepEqual(await resumeRun(data, instances, "1"), { ok: true });
});

test("a keyless row that a live run claims is rebuilt, not closed", async () => {
  const at = restored();
  seedPr(at.raw, 1, "converging");
  at.raw.exec("UPDATE pull_requests SET process_key = NULL");
  await lock(at.data, "owner/repo#1", "1");
  await catchUp(at.data, [loop()]);
  assert.deepEqual(rows(at.raw, "SELECT status, process_key FROM pull_requests"), [["waiting_review", "1"]]);
});

test("held: a PR covered only by its epic's lock; resumed, it has its own lock when that of the epic ends", async () => {
  for (const mode of ["shared", "exclusive"] as const) {
    const at = restored();
    trackingViews(at.raw);
    seedPr(at.raw, 1, "waiting_review");
    seedPlan(at.raw, "14", "done");
    seedRow(at.raw, "plan_tasks", { plan_key: "owner/repo#14", task_id: "a", task_index: 0, title: "a", status: "opened", pr_key: "owner/repo#1" });
    // The PR's row is left over from an earlier run.
    await lock(at.data, "owner/repo#1", "old");
    await releaseRepoLock(at.data, null, { repo: "owner/repo", runKey: "owner/repo#1" });
    await lock(at.data, "plan:owner/repo#14", "14", mode);
    const run = loop();
    await assertHeld(at, [run], await catchUp(at.data, [run]), "1", /check the PR/);
    assert.deepEqual(await resumeRun(at.data, [run], "1"), { ok: true });
    await releaseRepoLock(at.data, null, { repo: "owner/repo", runKey: "plan:owner/repo#14" });
    assert.deepEqual(rows(at.raw, "SELECT run_key, process_key FROM repo_locks WHERE state = 'held'"), [["owner/repo#1", "1"]]);
    const other = await acquireRepoLock(at.data, null, { repo: "owner/repo", runKey: "owner/repo#9", mode: "exclusive" });
    assert.equal(other.granted, false);
  }
});

test("a PR whose feature run's lock covered it only until the catch-up unlinked them takes its own lock when it is resumed", async () => {
  const { data, raw } = restored();
  trackingViews(raw);
  // In the backup, the feature run holds its lock and is linked to its PR, whose own row is only admitted.
  seedFeature(raw, "10", "converging");
  raw.prepare("UPDATE feature_runs SET pr_key = 'owner/repo#1'").run();
  seedPr(raw, 1, "converging");
  await lock(data, "owner/repo#5", "10");
  await admitRepoLock(data, { repo: "owner/repo", runKey: "owner/repo#1" });
  // Both ended. Then the feature run was dispatched again, without that PR, and the PR was submitted again.
  const pr = loop({ key: "2" });
  const instances = [pr, feature({ key: "30" })];
  await catchUp(data, instances);
  assert.deepEqual(await resumeRun(data, instances, "2"), { ok: true });
  assert.deepEqual(rows(raw, "SELECT state, process_key FROM repo_locks WHERE run_key = 'owner/repo#1'"), [["held", "2"]]);
  await cancelRun(data, "30");
  await releaseRepoLock(data, null, { repo: "owner/repo", runKey: "owner/repo#5" });
  assert.equal(await lock(data, "owner/repo#9", "90", "exclusive"), "owner/repo#1", "no exclusive run goes on beside it");
});

test("a resumed exclusive epic keeps the lock it has although its own PRs hold theirs", async () => {
  const { data, raw } = restored();
  trackingViews(raw);
  seedPlan(raw, "14");
  seedPr(raw, 1, "converging");
  seedRow(raw, "plan_tasks", { plan_key: "owner/repo#14", task_id: "a", task_index: 0, title: "a", status: "opened", pr_key: "owner/repo#1" });
  await lock(data, "owner/repo#1", "1");
  await lock(data, "plan:owner/repo#14", "14");
  raw.exec("UPDATE repo_locks SET mode = 'exclusive' WHERE run_key = 'plan:owner/repo#14'");
  const instances: FakeInstance[] = [loop(), { key: "14", process: "plan-fanout", vars: { planKey: "owner/repo#14", repo: "owner/repo", lockMode: "exclusive", waveCount: 1 } }];
  await catchUp(data, instances);
  assert.deepEqual(await resumeRun(data, instances, "1"), { ok: true });
  assert.deepEqual(await resumeRun(data, instances, "14"), { ok: true });
  assert.deepEqual(rows(raw, "SELECT run_key, mode, state FROM repo_locks ORDER BY run_key"), [["owner/repo#1", "shared", "held"], ["plan:owner/repo#14", "exclusive", "held"]]);
});

test("a suspension revokes the lease of every job, whether or not the search names its worker, and fails when it cannot", async (t) => {
  let answer = 204;
  const revoked: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    const path = String(url);
    if (path.endsWith("/suspension")) return new Response("", { status: 409 });
    if (path.endsWith("/process-instances/1")) return Response.json({ state: "SUSPENDED" });
    if (path.endsWith("/jobs/search")) {
      assert.equal(JSON.parse(String(init?.body)).filter.processInstanceKey, "1");
      return Response.json({ items: [{ jobKey: "7", worker: "agent" }, { jobKey: "8", worker: "" }] });
    }
    assert.deepEqual([init?.method, JSON.parse(String(init?.body))], ["PATCH", { changeset: { timeout: 0 } }]);
    const job = path.split("/").at(-1) ?? "";
    if (revoked.includes(job) && answer === 204) return new Response("", { status: 400 }); // its lease is gone
    revoked.push(job);
    return new Response(answer === 204 ? null : "", { status: answer });
  });
  assert.equal(await engineSuspension("1", "suspension"), true, "already suspended: its jobs are revoked all the same");
  assert.deepEqual(revoked, ["7", "8"], "the engine does not record who holds a job, so its search cannot tell");
  answer = 409;
  assert.equal(await engineSuspension("1", "suspension"), true, "the job has ended");
  answer = 503;
  await assert.rejects(engineSuspension("1", "suspension"), /did not revoke the lease of job 7: HTTP 503/);
});

test("a suspension revokes the leases on every page of the job search", async (t) => {
  const revoked: string[] = [];
  const pages: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    const path = String(url);
    if (path.endsWith("/suspension")) return new Response(null, { status: 204 });
    if (path.endsWith("/process-instances/1")) return Response.json({ state: "SUSPENDED" });
    if (path.endsWith("/jobs/search")) {
      const { page } = JSON.parse(String(init?.body));
      pages.push(page);
      if (page.after === undefined) return Response.json({ items: [{ jobKey: "7" }], page: { totalItems: 2, endCursor: "c1" } });
      return Response.json({ items: page.after === "c1" ? [{ jobKey: "8" }] : [], page: { totalItems: 2, endCursor: page.after === "c1" ? "c2" : null } });
    }
    revoked.push(path.slice(path.lastIndexOf("/") + 1));
    return new Response("", { status: 400 });
  });
  assert.equal(await engineSuspension("1", "suspension"), true);
  assert.deepEqual(revoked, ["7", "8"]);
  assert.deepEqual(pages, [{ limit: 1000 }, { after: "c1", limit: 1000 }, { after: "c2", limit: 1000 }]);
});

test("the jobs of a suspended instance are listed only once the engine's reads show the suspension", async (t) => {
  t.mock.method(globalThis, "setTimeout", (fn: () => void) => queueMicrotask(fn));
  let reads: (string | null)[] = [];
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown) => {
    const path = String(url);
    if (path.endsWith("/suspension")) return new Response(null, { status: 204 });
    if (path.endsWith("/process-instances/1")) {
      const state = reads.length > 1 ? reads.shift() : reads[0];
      calls.push(state ?? "none");
      return state ? Response.json({ state }) : new Response("", { status: 404 });
    }
    calls.push(path.endsWith("/jobs/search") ? "jobs" : "revoke");
    return path.endsWith("/jobs/search") ? Response.json({ items: [{ jobKey: "7" }] }) : new Response("", { status: 400 });
  });
  reads = [null, "ACTIVE", "SUSPENDED"];
  assert.equal(await engineSuspension("1", "suspension"), true);
  assert.deepEqual(calls, ["none", "ACTIVE", "SUSPENDED", "jobs", "revoke"]);
  reads = ["COMPLETED"];
  assert.equal(await engineSuspension("1", "suspension"), false, "it has ended");
  reads = ["ACTIVE"];
  calls.length = 0;
  await assert.rejects(engineSuspension("1", "suspension"), /do not show the suspension of process instance 1/);
  assert.ok(!calls.includes("jobs"));
});

test("the catch-up searches only once the engine's reads are up to date, and is still owed when they are not", async () => {
  const { data, raw } = restored();
  // It started after the backup, so only a search can tell of it.
  const run = loop();
  const engine = fakeEngine([run]);
  let current = false;
  const search = engine.searchProcessInstancesPage;
  engine.searchProcessInstancesPage = async (q) => (current ? await search(q) : { items: [], endCursor: null });
  await assert.rejects(catchUp(data, [run], { engine, readsCurrent: () => Promise.reject(new Error("the reads are behind")) }), /the reads are behind/);
  assert.equal(raw.prepare("SELECT caught_up_at FROM app_restores").get()?.caught_up_at, null, "still owed");
  await catchUp(data, [run], {
    engine,
    readsCurrent: async () => {
      current = true;
    },
  });
  assert.deepEqual((await heldRuns(data)).map((h) => h.processInstanceKey), ["1"]);
});

test("the engine's reads are up to date once they show a marker written before", async (t) => {
  t.mock.method(globalThis, "setTimeout", (fn: () => void) => queueMicrotask(fn));
  let create = 200;
  let behind = 2;
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    calls.push(String(init?.method));
    if (init?.method === "POST") return new Response("{}", { status: create });
    if (init?.method === "GET") return new Response("{}", { status: behind-- > 0 ? 404 : 200 });
    return new Response(null, { status: 204 });
  });
  await engineReadsCurrent();
  assert.deepEqual(calls, ["POST", "GET", "GET", "GET", "DELETE"]);
  behind = Number.POSITIVE_INFINITY;
  await assert.rejects(engineReadsCurrent(), /reads are behind/);
  create = 503;
  await assert.rejects(engineReadsCurrent(), /did not take the read marker: HTTP 503/);
  create = 404;
  await engineReadsCurrent(); // an engine without cluster variables: docs/recovery.md states the limit
});

test("a lease counts as revoked only once the engine refuses to change it", async (t) => {
  t.mock.method(globalThis, "setTimeout", (fn: () => void) => queueMicrotask(fn));
  // The engine takes a revoked lease away at its next expiry check, and an agent can still renew it before that.
  let accepted = 2;
  const tried: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown) => {
    const path = String(url);
    if (path.endsWith("/suspension")) return new Response(null, { status: 204 });
    if (path.endsWith("/process-instances/1")) return Response.json({ state: "SUSPENDED" });
    if (path.endsWith("/jobs/search")) return Response.json({ items: [{ jobKey: "7" }, { jobKey: "8" }] });
    tried.push(path.slice(path.lastIndexOf("/") + 1));
    return path.endsWith("/8") || accepted-- <= 0 ? new Response("", { status: 400 }) : new Response(null, { status: 204 });
  });
  assert.equal(await engineSuspension("1", "suspension"), true);
  assert.deepEqual(tried, ["7", "8", "7", "7"]);
  accepted = Number.POSITIVE_INFINITY;
  await assert.rejects(engineSuspension("1", "suspension"), /still lets an agent hold job 7/);
});

// ── The PRs whose run was lost (what starts them: app/restoreSwitch.test.ts) ─────────────────────

test("a PR the backup caught before its run was started is closed, reported and on the lost list", async () => {
  const { data, raw } = restored();
  seedPr(raw, 1, "converging");
  raw.exec("UPDATE pull_requests SET process_key = NULL");
  await catchUp(data, []);
  assert.deepEqual([statusOf(raw, 1), lostPrs(raw)], ["abandoned", ["owner/repo#1"]]);
});

test("a completed feature run whose PR has no record puts that PR on the lost list", async () => {
  const { data, raw } = restored();
  seedFeature(raw, "10", "converging");
  raw.exec("UPDATE feature_runs SET pr_key = 'owner/repo#1', converge = 1");
  await catchUp(data, [feature({ state: "COMPLETED", steps: [[5, "End"]] })]);
  assert.deepEqual(lostPrs(raw), ["owner/repo#1"]);
});

test("a catch-up cut short closes no row it did not report, and the next one puts the PR on the lost list", async () => {
  const { data, raw } = restored();
  seedPr(raw, 1, "converging");
  seedFeature(raw, "", "running");
  raw.exec("UPDATE pull_requests SET process_key = NULL");
  // The last search of a catch-up: for runs that ended since the backup.
  const engine = fakeEngine([]);
  const search = engine.searchProcessInstancesPage;
  const failing = (async (q: { filter: Record<string, unknown> }) => (q.filter.state === "TERMINATED" ? Promise.reject(new Error("crash")) : await search(q as never))) as typeof search;
  await assert.rejects(catchUp(data, [], { engine: { ...engine, searchProcessInstancesPage: failing } }), /crash/);
  assert.equal(statusOf(raw, 1), "converging");
  // Cut short while it settles.
  raw.exec("CREATE TRIGGER cut BEFORE UPDATE ON app_restores BEGIN SELECT RAISE(ABORT, 'crash'); END");
  await assert.rejects(catchUp(data, []), /crash/);
  assert.deepEqual([statusOf(raw, 1), lostPrs(raw)], ["converging", []]);
  raw.exec("DROP TRIGGER cut");
  const report = await catchUp(data, []);
  assert.deepEqual(report.notRecoverable.map((i) => i.key).sort(), ["owner/repo#1", "owner/repo#5"]);
  assert.deepEqual([statusOf(raw, 1), lostPrs(raw), owed(raw)], ["abandoned", ["owner/repo#1"], 0]);
});
