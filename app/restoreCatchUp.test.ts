// The catch-up after a restore, against the shipping schema and a scripted engine (issue #2041).
// The same step against a real engine: e2e/app-recovery.e2e.ts and e2e/gateway/app-recovery.gateway.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import type { DataLayer } from "@nanobpm/urban";
import { freshData, sqliteDb } from "../test/reconcileDb.ts";
import { readCloserLook, writeCloserLook } from "./closerLook.ts";
import convergeFeature from "../workers/converge-feature/worker.ts";
import { resetDefaultBranchCache } from "./github.ts";
import { serialTx } from "./serialTx.ts";
import { pollFeatureDelivery } from "./deliveryPasses.ts";
import { pollPromotion } from "./gatePasses.ts";
import { unmanagedTrackedIndex } from "./unmanagedPrPass.ts";
import { acquireRepoLock, releaseRepoLock, resumeRepoLock } from "./repoLockStore.ts";
import { awaitsResubmit, type CatchUpDeps, type CatchUpReport, catchUpAfterRestore, FEATURE_ABANDON_ENDS, FEATURE_READINESS, livePrStatus } from "./restoreCatchUp.ts";
import { closeCancelledHold, engineSuspension, type HoldEngine, heldRuns, maintainRestoreHolds, resumeHeld, type SetSuspension, withHold } from "./restoreHolds.ts";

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
  /** Element instances with their engine keys: [key, element id, state]. */
  /** The engine's searches do not show it (yet). */
  hidden?: boolean;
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
  const report = await catchUpAfterRestore({ data, engine: fakeEngine(instances), suspension: suspender(instances), prLiveness: async () => "open", sleep: async () => {}, ...more });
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
  await assert.rejects(catchUpAfterRestore({ data, engine, fullVariable: async () => undefined }), /could not read the variable prKey of process instance 1/);
  assert.equal(owed(raw), 1);
  assert.equal(statusOf(raw, 1), undefined);

  await assert.rejects(catchUpAfterRestore({ data, engine: { ...engine, searchProcessInstancesPage: () => Promise.reject(new Error("engine down")) } }), /engine down/);
  assert.equal(owed(raw), 1);

  await lock(data, "owner/repo#1", "1");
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

test("a delivery graph that began and ended since the backup is reported", async () => {
  const { data } = restored();
  const report = await catchUpAfterRestore({ data, engine: fakeEngine([{ key: "9", process: "delivery-graph-abc", state: "COMPLETED", startDate: "2026-01-02T00:00:00.000Z" }]) });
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

/** The run `key` is held: nothing on the engine runs, no status a poller or worker writes sticks, no lock is
 *  granted beside it, and the report says why. */
async function assertHeld(at: { data: DataLayer; raw: DatabaseSync }, instances: FakeInstance[], report: CatchUpReport, key: string, reason: RegExp, table?: string): Promise<void> {
  const entry = report.held.find((h) => h.key === key);
  assert.match(entry?.detail ?? "", reason);
  assert.equal((await heldRuns(at.data)).some((r) => r.processInstanceKey === key && reason.test(r.reason)), true, "listed for the operator");
  const ofRun = instances.filter((i) => i.key === key || i.parent === key);
  for (const i of ofRun) assert.ok(i.state === "SUSPENDED" || i.state === "COMPLETED", `${i.key} is ${i.state ?? "ACTIVE"}`);
  // A poll pass changes nothing, and suspends what somebody set going again.
  const root = ofRun.find((i) => i.key === key);
  if (root?.state === "SUSPENDED") root.state = "ACTIVE";
  await maintainRestoreHolds(at.data, fakeEngine(instances) as HoldEngine, suspender(instances));
  if (root) assert.notEqual(root.state, "ACTIVE");
  if (table === undefined) return;
  const status = () => at.raw.prepare(`SELECT status FROM ${table} WHERE process_key = ?`).get(key)?.status;
  assert.equal(status(), "held");
  for (const late of ["running", "waiting_review", "waiting_merge", "converged", "merged", "done"]) {
    at.raw.prepare(`UPDATE ${table} SET status = ? WHERE process_key = ?`).run(late, key);
    assert.equal(status(), "held", `a late write of ${late} is ignored`);
  }
}

// ── Rebuilt ──────────────────────────────────────────────────────────────────────────────────────

test("a live PR run that cannot merge gets its row, its keys and its open question back, and goes on", async () => {
  const { data, raw } = restored();
  const run = loop({ at: ["wait-answer"], vars: { round: 3, escalationId: 42, question: "Which one?", dependsOn: ["owner/repo#3"], prUrl: "https://example.com/pull/1", abandonUrl: "https://example.com/abandon?token=t1" } });
  await lock(data, "owner/repo#1", "1");
  const report = await catchUp(data, [run]);
  assert.deepEqual(report.held, []);
  assert.equal(run.state ?? "ACTIVE", "ACTIVE");
  assert.deepEqual(rows(raw, "SELECT pr_key, status, process_key, current_round, url, abandon_token, merge_requested FROM pull_requests"), [
    ["owner/repo#1", "escalated", "1", 3, "https://example.com/pull/1", "t1", 0],
  ]);
  assert.deepEqual(rows(raw, "SELECT id, question, status FROM escalations"), [[42, "Which one?", "open"]]);
  assert.deepEqual(rows(raw, "SELECT depends_on_key FROM pr_dependencies"), [["owner/repo#3"]]);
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

test("a live feature run is linked to its PR, and its open questions come back", async () => {
  const { data, raw } = restored();
  const run = feature({ vars: { prKey: "owner/repo#8" }, tasks: ["feature-blocked"] });
  const child: FakeInstance = { key: "11", parent: "10", process: "human-escalation", vars: { subjectKey: "owner/repo#5", question: "How?" }, tasks: ["escalation"] };
  await lock(data, "owner/repo#5", "10");
  const report = await catchUp(data, [run, child]);
  assert.deepEqual(report.held, []);
  assert.deepEqual(rows(raw, "SELECT feature_key, status, process_key, pr_key FROM feature_runs"), [["owner/repo#5", "escalated", "10", "owner/repo#8"]]);
  assert.deepEqual(rows(raw, "SELECT feature_key, question FROM feature_escalations"), [["owner/repo#5", "How?"]]);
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
  assert.equal(await catchUpAfterRestore({ data, engine: fakeEngine(instances) }), null, "once");
});

test("a feature dispatched again after the backup keeps nothing of the run the backup knows", async () => {
  const { data, raw } = restored();
  seedFeature(raw, "9", "merged");
  raw.prepare("UPDATE feature_runs SET pr_key = 'owner/repo#8', converge = 1, auto_merge = 1, human_approval = 0, outcome = 'merged', delivery_label = 'merged', acknowledged_at = ?, engine_completed_at = ?, custom_instructions = 'old'").run(BACKUP_AT, BACKUP_AT);
  await lock(data, "owner/repo#5", "10");
  await catchUp(data, [feature({ vars: { converge: false, autoMerge: false, humanApproval: true, agentSlaTimeout: "PT3H", agentSlaSource: "explicit", autoResolveEscalations: false, autoResolveEscalationsSource: "default" } })]);
  assert.deepEqual(rows(raw, "SELECT status, process_key, pr_key, converge, auto_merge, human_approval, outcome, delivery_label, acknowledged_at, engine_completed_at, custom_instructions FROM feature_runs"), [
    ["running", "10", null, 0, 0, 1, null, null, null, null, null],
  ]);
  assert.deepEqual(rows(raw, "SELECT timeout, source FROM run_agent_sla WHERE subject_key = 'owner/repo#5'"), [["PT3H", "explicit"]]);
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

test("a PR submitted again after the backup takes the settings of its new run; a merge stage keeps those it does not carry", async () => {
  const seed = (raw: DatabaseSync) => {
    seedPr(raw, 1, "merged");
    raw.prepare("UPDATE pull_requests SET process_key = '0', merge_requested = 1, merge_human_approval = 1, max_rounds = 5, auto_resolve_escalations = 1, merged_at = ?, acknowledged_at = ?, last_round_head = 'old'").run(BACKUP_AT, BACKUP_AT);
  };
  const settings = (raw: DatabaseSync) => rows(raw, "SELECT process_key, merge_requested, merge_human_approval, max_rounds, auto_resolve_escalations, merged_at, acknowledged_at, last_round_head FROM pull_requests");
  const again = restored();
  seed(again.raw);
  await lock(again.data, "owner/repo#1", "1");
  assert.deepEqual((await catchUp(again.data, [loop({ vars: { maxRounds: 9, humanApproval: false, autoResolveEscalations: false } })])).held, []);
  assert.deepEqual(settings(again.raw), [["1", 0, 0, 9, 0, null, null, null]]);

  const at = restored();
  seed(at.raw);
  const merge: FakeInstance = { key: "1", process: "merge-loop", vars: { prKey: "owner/repo#1", autoMerge: true, humanApproval: false }, at: ["gw-merge-wait"] };
  await assertHeld(at, [merge], await catchUp(at.data, [merge]), "1", /check these settings/, "pull_requests");
  assert.deepEqual(settings(at.raw), [["1", 1, 1, 5, 1, null, null, null]]);
});

// ── Held, one test per category ──────────────────────────────────────────────────────────────────

test("held: a PR run that waits for an assessment", async () => {
  const at = restored();
  const instances = [loop({ at: ["gw-assessment-wait"] })];
  await assertHeld(at, instances, await catchUp(at.data, instances), "1", /human assessment/, "pull_requests");
});

test("held: a PR run that waits for a readiness check", async () => {
  const at = restored();
  const instances = [loop({ vars: { readinessWaitKey: "owner/repo#1@wait:77" } })];
  await assertHeld(at, instances, await catchUp(at.data, instances), "1", /readiness check/, "pull_requests");
});

test("held: every run that may merge, because a dependency recorded since the backup is lost", async () => {
  const merge: FakeInstance = { key: "1", process: "merge-loop", vars: { prKey: "owner/repo#1", dependsOn: "owner/repo#3 owner/repo#4\nowner/repo#5" }, at: ["gw-merge-wait"] };
  for (const run of [merge, loop({ vars: { autoMerge: true } }), loop({ vars: { autoMerge: undefined } })]) {
    const at = restored();
    if (run === merge) at.raw.prepare("INSERT INTO pr_dependencies (pr_key, depends_on_key, created_at, source) VALUES ('owner/repo#1', 'owner/repo#3', ?, 'overlap')").run(BACKUP_AT);
    await assertHeld(at, [run], await catchUp(at.data, [run]), "1", /dependency recorded since the backup/, "pull_requests");
    // The declared ones are known, and none is left on an edge the app may release by itself.
    if (run === merge) assert.deepEqual(rows(at.raw, "SELECT depends_on_key, source FROM pr_dependencies ORDER BY depends_on_key"), [["owner/repo#3", null], ["owner/repo#4", null], ["owner/repo#5", null]]);
  }
});

test("held: a run past its lock step whose repo lock the database does not show", async () => {
  for (const [table, run] of [["pull_requests", loop({ steps: PAST_LOCK })], ["feature_runs", feature({ steps: PAST_LOCK })]] as const) {
    const at = restored();
    await assertHeld(at, [run], await catchUp(at.data, [run]), run.key, /repo lock/, table);
  }
  // The engine's search does not show the lock step (yet): that is no proof that the run has no lock.
  const unseen = restored();
  const run = feature({ steps: [], vars: { lockMode: "exclusive" } });
  await assertHeld(unseen, [run], await catchUp(unseen.data, [run]), "10", /repo lock/, "feature_runs");
  // Nor is a step before the lock, which an out-of-date search may still show, proof that the run did not go on.
  for (const step of ["lock-wait", "issue-claim"]) {
    const early = restored();
    const at = feature({ steps: [[300, step, "ACTIVE"]] });
    await assertHeld(early, [at], await catchUp(early.data, [at]), "10", /repo lock/, "feature_runs");
  }
  // With its lock it goes on.
  for (const steps of [PAST_LOCK, []] as FakeInstance["steps"][]) {
    const { data } = restored();
    await lock(data, "owner/repo#5", "10");
    assert.deepEqual((await catchUp(data, [feature({ steps })])).held, []);
  }
});

test("a run that one search for live runs leaves out stops the start when a later one shows it, and the next start holds it", async () => {
  // `missed`: how many searches for live runs leave it out. The last case shows it only while another run is held.
  for (const [startDate, process, missed] of [
    ["2026-01-02T00:00:00.000Z", "feature", 1],
    ["2025-12-01T00:00:00.000Z", "friction-sweep", 1],
    ["2025-12-01T00:00:00.000Z", "friction-sweep", 2],
  ] as const) {
    const { data, raw } = restored();
    const other = loop({ vars: { autoMerge: true } });
    const run = feature({ process, startDate });
    const engine = fakeEngine([other, run]);
    let searches = 0;
    const stale: CatchUpDeps["engine"] = {
      ...engine,
      searchProcessInstancesPage: async (q) => {
        const filter: Record<string, unknown> = { ...q?.filter };
        const page = await engine.searchProcessInstancesPage(q);
        if (filter.state !== "ACTIVE" || filter.startDate !== undefined || ++searches > missed) return page;
        return { ...page, items: page.items.filter((i) => i.processInstanceKey !== run.key) };
      },
    };
    await assert.rejects(catchUp(data, [other, run], { engine: stale }), /process instance 10 is live, but an earlier search did not show it/);
    assert.equal(owed(raw), 1);
    const report = await catchUp(data, [other, run]);
    assert.deepEqual([report.held.some((h) => h.key === "10"), run.state, owed(raw)], [true, "SUSPENDED", 0]);
  }
});

test("held: an exclusive run; nothing is granted beside it until it is resumed, and then its lock protects it", async () => {
  const { data, raw } = restored();
  const run = feature({ steps: PAST_LOCK, vars: { lockMode: "exclusive" } });
  const instances = [run];
  await assertHeld({ data, raw }, instances, await catchUp(data, instances), "10", /repo lock/, "feature_runs");
  trackingViews(raw);
  const ask = () => acquireRepoLock(data, fakeEngine(instances) as never, { repo: "owner/repo", runKey: "owner/repo#4", mode: "shared", processKey: "40", jobKey: "400" });
  assert.equal((await ask()).granted, false);
  assert.deepEqual(await resumeHeld(data, fakeEngine(instances) as HoldEngine, { rootKey: "10", by: "op" }, suspender(instances)), { ok: true });
  assert.equal(run.state, "ACTIVE");
  assert.deepEqual(rows(raw, "SELECT mode, state, process_key FROM repo_locks WHERE run_key = 'owner/repo#5'"), [["exclusive", "held", "10"]]);
  assert.equal(raw.prepare("SELECT status FROM feature_runs").get()?.status, "running");
  assert.equal((await ask()).granted, false, "now behind the lock itself");
});

test("held: a feature run that waits for a prerequisite", async () => {
  const model = readFileSync(new URL("../resources/processes/feature.bpmn", import.meta.url), "utf8");
  const elements = [...model.matchAll(/<bpmn:\w+ id="([^"]+)"/g)].map((m) => m[1]).filter((e) => FEATURE_READINESS.test(e));
  assert.ok(elements.length > 0, "the model still has these elements");
  const at = restored();
  const instances = [feature({ at: [elements[0]] })];
  await assertHeld(at, instances, await catchUp(at.data, instances), "10", /prerequisite or a readiness check/, "feature_runs");
});

test("held: epics, batches, delivery graphs, triage and release gates, with their children", async () => {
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
    const report = await catchUp(at.data, instances);
    await assertHeld(at, instances, report, "1", known ? /recorded in the app since the backup is lost/ : /only be cancelled/, known ? table : undefined);
    if (!known) assert.equal((await heldRuns(at.data))[0].resumable, false, "nothing to go on with");
    trackingViews(at.raw);
    const grant = async (repo: string) => (await acquireRepoLock(at.data, null, { repo, runKey: `${repo}#4`, mode: "shared", processKey: "40", jobKey: "400" })).granted;
    assert.equal(await grant("Owner/Repo"), false, `${process}: nothing new starts in its repository`);
    // Elsewhere only when the run says which repository is its own.
    assert.equal(await grant("other/repo"), "planKey" in vars || "repo" in vars, process);
  }
});

test("held: a retrospective with its conformance record, whose question can be answered once it is resumed", async () => {
  for (const [element, status] of [["conformance-escalation", "reviewing"], ["synthesize", "reviewed"]]) {
    const { data, raw } = restored();
    seedPlan(raw, "90", "done");
    raw.prepare("INSERT INTO plan_conformance (plan_key, created_at, updated_at, status, review_status, process_key) VALUES ('owner/repo#14', ?, ?, 'filed', ?, '1')").run(BACKUP_AT, BACKUP_AT, status);
    const run: FakeInstance = { key: "1", process: "retro", vars: { planKey: "owner/repo#14", repo: "owner/repo" }, at: [element] };
    await catchUp(data, [run]);
    const now = () => raw.prepare("SELECT review_status AS s FROM plan_conformance").get()?.s;
    assert.deepEqual([run.state, now()], ["SUSPENDED", "held"]);
    assert.deepEqual(await resumeHeld(data, fakeEngine([run]) as HoldEngine, { rootKey: "1", by: "op" }, suspender([run])), { ok: true });
    assert.deepEqual([run.state, now()], ["ACTIVE", status]);
  }
});

test("held: a run of a kind the app does not track; one started after the backup can only be cancelled", async () => {
  for (const [startDate, resumable] of [["2025-12-01T00:00:00.000Z", true], ["2026-01-02T00:00:00.000Z", false]] as const) {
    const at = restored();
    const instances: FakeInstance[] = [{ key: "1", process: "friction-sweep", startDate }];
    await assertHeld(at, instances, await catchUp(at.data, instances), "1", resumable ? /may be missing/ : /only be cancelled/);
    assert.equal((await heldRuns(at.data))[0].resumable, resumable);
  }
});

test("held: a run that was cancelled, abandoned or otherwise did not plainly complete", async () => {
  const model = readFileSync(new URL("../resources/processes/feature.bpmn", import.meta.url), "utf8");
  const ends = [...model.matchAll(/^ {4}<bpmn:endEvent id="(\w+)"/gm)].map((m) => m[1]).filter((e) => e !== "End" && e !== "EndMcp");
  assert.deepEqual(ends.sort(), [...FEATURE_ABANDON_ENDS].sort(), "every other end of the model is one");
  for (const end of ends) {
    const at = restored();
    seedFeature(at.raw, "10");
    const instances = [feature({ state: "COMPLETED", steps: [[5, end]] })];
    await assertHeld(at, instances, await catchUp(at.data, instances), "10", /cancelled or abandoned/, "feature_runs");
  }
  // Blocked and acknowledged, or with nothing to show for it: the poller would report "nothing to do" or a success.
  for (const vars of [{ featureStatus: "blocked" }, { featureStatus: "blocked", prKey: "owner/repo#8" }, {}]) {
    const at = restored();
    seedFeature(at.raw, "10");
    const instances = [feature({ state: "COMPLETED", steps: [[5, "End"]], vars })];
    await assertHeld(at, instances, await catchUp(at.data, instances), "10", /completed without a PR or was blocked/, "feature_runs");
    assert.equal((await heldRuns(at.data))[0].resumable, false);
  }
  const completed = (step: string): FakeInstance => ({ key: "1", process: "convergence-loop", state: "COMPLETED", steps: [[5, step]] });
  for (const [step, live, mergeRequested, reason] of [
    ["EndLockAbandoned", "open", 0, /without converging/],
    ["End", "unknown", 0, /GitHub could not be read/],
    ["End", "open", 1, /its merge was still to come/],
  ] as const) {
    const at = restored();
    seedPr(at.raw, 1, "converging");
    at.raw.prepare("UPDATE pull_requests SET merge_requested = ?").run(mergeRequested);
    await assertHeld(at, [completed(step)], await catchUp(at.data, [completed(step)], { prLiveness: async () => live }), "1", reason, "pull_requests");
  }
  const at = restored();
  seedPlan(at.raw, "1");
  const epic: FakeInstance[] = [{ key: "1", process: "plan-fanout", state: "COMPLETED" }];
  await assertHeld(at, epic, await catchUp(at.data, epic), "1", /completed after the backup/, "plans");
});

test("held: a live feature run about to end without a PR or as blocked", async () => {
  const cases: [string, FakeInstance["vars"], string][] = [
    ["lock-release", { featureStatus: "blocked" }, "blocked"],
    ["record-blocked-ack", { featureStatus: "blocked" }, "awaiting_operator"],
    ["lock-release", { featureStatus: "opened" }, "opened"],
    ["lock-release", {}, "running"],
  ];
  for (const [step, vars, resumed] of cases) {
    const at = restored();
    seedFeature(at.raw, "10", "awaiting_operator");
    await lock(at.data, "owner/repo#5", "10");
    const run = feature({ at: [step], vars });
    await assertHeld(at, [run], await catchUp(at.data, [run]), "10", /about to end/, "feature_runs");
    trackingViews(at.raw);
    assert.deepEqual(await resumeRun(at.data, [run], "10"), { ok: true });
    assert.equal(at.raw.prepare("SELECT status FROM feature_runs").get()?.status, resumed);
  }
  // The open question, and the PR it delivered, are plain: it goes on.
  for (const more of [{ at: ["feature-blocked"], tasks: ["feature-blocked"], vars: { featureStatus: "blocked" } }, { at: ["lock-release"], vars: { featureStatus: "opened", prKey: "owner/repo#8" } }]) {
    const { data } = restored();
    await lock(data, "owner/repo#5", "10");
    assert.deepEqual((await catchUp(data, [feature(more)])).held, []);
  }
});

test("held: a run in the backup that the engine no longer has; one its searches only miss stops the start", async () => {
  const gone = restored();
  seedPr(gone.raw, 1, "waiting_review");
  await assertHeld(gone, [], await catchUp(gone.data, []), "1", /does not say how it ended/, "pull_requests");
  assert.equal((await heldRuns(gone.data))[0].resumable, false);
  assert.deepEqual(rows(gone.raw, "SELECT process_key FROM restore_held_instances"), []);

  const { data, raw } = restored();
  seedPr(raw, 1, "waiting_review");
  const run = loop({ hidden: true, vars: { autoMerge: true } });
  await assert.rejects(catchUp(data, [run]), /process instance 1 is live, but the engine's searches do not show it/);
  assert.deepEqual([owed(raw), run.state], [1, "SUSPENDED"]);
  await assert.rejects(catchUp(data, [run]), /process instance 1 was suspended/);
  run.hidden = false;
  await assertHeld({ data, raw }, [run], await catchUp(data, [run]), "1", /found suspended/, "pull_requests");

  // It had ended, and the search catches up. The engine may refuse to suspend it as it refuses a suspended one.
  for (const refuses of [false, true]) {
    for (const now of [true, false]) {
      const late = restored();
      seedPr(late.raw, 1, "converging");
      const ended: FakeInstance = { key: "1", process: "convergence-loop", state: "COMPLETED", steps: [[5, "End"]], hidden: true };
      const more: Partial<CatchUpDeps> = { prLiveness: async () => "merged", suspension: async () => refuses };
      if (!now && refuses) await assert.rejects(catchUp(late.data, [ended], more), /do not show it/);
      if (!now) ended.hidden = false;
      const report = await catchUp(late.data, [ended], { ...more, sleep: async () => void (ended.hidden = false) });
      assert.deepEqual([report.held, statusOf(late.raw, 1)], [[], "merged"]);
      assert.deepEqual(rows(late.raw, "SELECT process_key FROM restore_held_instances"), now ? [] : refuses ? [["1"]] : []);
    }
  }
});

test("held: a run found suspended, and one with no readable key", async () => {
  const at = restored();
  const instances = [loop({ state: "SUSPENDED" }), feature({ vars: { featureKey: undefined } })];
  const report = await catchUp(at.data, instances);
  await assertHeld(at, instances, report, "1", /found suspended/, "pull_requests");
  await assertHeld(at, instances, report, "10", /no readable featureKey/);
});

// ── The operator's decision ──────────────────────────────────────────────────────────────────────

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
  await maintainRestoreHolds(data, fakeEngine(instances) as HoldEngine, suspender(instances));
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

test("a held run whose instance has ended can only be cancelled", async () => {
  const { data, raw } = restored();
  seedFeature(raw, "10");
  const run = feature({ state: "COMPLETED", steps: [[5, "EndClaimCancelled"]] });
  await catchUp(data, [run]);
  const refused = await resumeHeld(data, fakeEngine([run]) as HoldEngine, { rootKey: "10", by: "op" }, suspender([run]));
  assert.ok(!refused.ok && refused.status === 409);
  await closeCancelledHold(data, "10", "op");
  assert.equal(raw.prepare("SELECT status FROM feature_runs").get()?.status, "abandoned");
  assert.deepEqual(await heldRuns(data), []);
});

test("a held run cancelled some other way leaves the list and no longer blocks the repository", async () => {
  const { data } = restored();
  const run = feature({ steps: PAST_LOCK });
  await catchUp(data, [run]);
  run.state = "TERMINATED";
  await maintainRestoreHolds(data, fakeEngine([run]) as HoldEngine, suspender([run]));
  assert.deepEqual(await heldRuns(data), []);
});

test("a held run that went on and ended on the engine stays on the list until its row is settled", async () => {
  for (const how of ["poll", "resume"] as const) {
    const { data, raw } = restored();
    seedRow(raw, "triage_runs", { triage_key: "owner/repo#5", repo: "owner/repo", issue_number: 5, issue_url: "https://example.com", status: "triaging", process_key: "1" });
    const run: FakeInstance = { key: "1", process: "issue-triage", vars: { repo: "owner/repo" } };
    await catchUp(data, [run]);
    run.state = "COMPLETED"; // somebody resumed it on the engine
    if (how === "poll") await maintainRestoreHolds(data, fakeEngine([run]) as HoldEngine, suspender([run]));
    else assert.equal((await resumeHeld(data, fakeEngine([run]) as HoldEngine, { rootKey: "1", by: "op" }, suspender([run]))).ok, false);
    const status = () => raw.prepare("SELECT status FROM triage_runs").get()?.status;
    assert.equal(status(), "held");
    const [left] = await heldRuns(data);
    assert.deepEqual([left?.processInstanceKey, left?.resumable], ["1", false], how);
    assert.match(left.reason, /how it ended is not known/);
    trackingViews(raw);
    assert.equal((await acquireRepoLock(data, null, { repo: "owner/repo", runKey: "owner/repo#4", mode: "shared", processKey: "40", jobKey: "400" })).granted, true, "a run that has ended blocks nothing");
    await closeCancelledHold(data, "1", "op", true);
    assert.notEqual(status(), "held");
    assert.deepEqual(await heldRuns(data), []);
  }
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
  const pass = maintainRestoreHolds(data, fakeEngine([run]) as HoldEngine, slow);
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

test("a resume that stopped half-way is completed although the engine refuses the instances that already run", async (t) => {
  const { data } = restored();
  const instances: FakeInstance[] = [loop({ vars: { autoMerge: true } }), { key: "2", parent: "1", process: "human-escalation" }];
  await catchUp(data, instances);
  // The engine's REST answers: 409 when the instance is already in that state.
  let broken = true;
  t.mock.method(globalThis, "fetch", async (url: unknown) => {
    const [, key, action] = String(url).match(/process-instances\/(\w+)\/(\w+)$/) ?? [];
    const i = instances.find((x) => x.key === key);
    const want = action === "suspension" ? "SUSPENDED" : "ACTIVE";
    if (!i) return new Response("", { status: 404 });
    if (key === "2" && broken) return new Response("", { status: 503 });
    if (i.state === want) return new Response("", { status: 409 });
    i.state = want;
    return new Response(null, { status: 204 });
  });
  const resume = () => resumeHeld(data, fakeEngine(instances) as HoldEngine, { rootKey: "1", by: "op" });
  await assert.rejects(resume(), /refused the resumption of process instance 2: HTTP 503/);
  assert.deepEqual(instances.map((i) => i.state), ["ACTIVE", "SUSPENDED"]);
  broken = false;
  assert.deepEqual(await resume(), { ok: true });
  assert.deepEqual(instances.map((i) => i.state), ["ACTIVE", "ACTIVE"]);
  assert.equal(await engineSuspension("404", "suspension"), false);
});

// ── A protection ends only on positive evidence ──────────────────────────────────────────────────

const resumeRun = (data: DataLayer, instances: FakeInstance[], rootKey: string, set: SetSuspension = suspender(instances)) =>
  resumeHeld(data, fakeEngine(instances) as HoldEngine, { rootKey, by: "op" }, set);

test("a run that drops out of sight while it is suspended is held once it shows, and stops the start if it never does", async () => {
  for (const shows of [true, false]) {
    const { data, raw } = restored();
    const run = loop({ vars: { autoMerge: true } });
    const set: SetSuspension = async (key, action) => {
      run.hidden = true;
      return await suspender([run])(key, action);
    };
    const started = catchUp(data, [run], { suspension: set, sleep: async () => void (run.hidden = !shows) });
    if (shows) {
      assert.equal((await started).held.length, 1);
      continue;
    }
    await assert.rejects(started, /does not show whether process instance 1/);
    assert.equal(owed(raw), 1);
    // The next start must not overlook it either: it is suspended, and nothing lists it.
    await assert.rejects(catchUp(data, [run]), /process instance 1 was suspended for the operator/);
    assert.equal(owed(raw), 1);
    run.hidden = false;
    assert.equal((await catchUp(data, [run])).held.length, 1);
  }
});

test("a row of the run's root is held although the run has no readable key", async () => {
  const at = restored();
  seedPr(at.raw, 1, "waiting_review");
  const run = loop({ vars: { prKey: undefined } });
  await assertHeld(at, [run], await catchUp(at.data, [run]), "1", /no readable prKey/, "pull_requests");
  const refused = await resumeRun(at.data, [run], "1");
  assert.ok(!refused.ok && refused.status === 409);
  assert.equal(statusOf(at.raw, 1), "held");
});

test("a queued lock of the feature run does not protect its PR run", async () => {
  const at = restored();
  seedFeature(at.raw, "10", "waiting_lock");
  at.raw.prepare("UPDATE feature_runs SET pr_key = 'owner/repo#1'").run();
  await lock(at.data, "owner/repo#5", "10");
  at.raw.prepare("UPDATE repo_locks SET mode = 'exclusive', state = 'queued', granted_at = NULL").run();
  const run = loop({ steps: PAST_LOCK });
  await assertHeld(at, [run], await catchUp(at.data, [run]), "1", /lock/, "pull_requests");
});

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

test("a held run the engine's searches do not show stays held, and is resumed whole", async () => {
  const { data, raw } = restored();
  const instances: FakeInstance[] = [loop({ vars: { autoMerge: true } }), { key: "2", parent: "1", process: "human-escalation" }];
  await catchUp(data, instances);
  for (const i of instances) i.hidden = true;
  await maintainRestoreHolds(data, fakeEngine(instances) as HoldEngine, suspender(instances));
  assert.equal((await heldRuns(data)).length, 1);
  assert.equal(statusOf(raw, 1), "held");
  // A child the engine does not confirm keeps the run on the list.
  const partly: SetSuspension = async (key, action) => key !== "2" && (await suspender(instances)(key, action));
  const refused = await resumeRun(data, instances, "1", partly);
  assert.ok(!refused.ok && /did not confirm that process instance 2 goes on/.test(refused.error));
  assert.equal((await heldRuns(data)).length, 1);
  assert.deepEqual(await resumeRun(data, instances, "1"), { ok: true });
  assert.deepEqual(instances.map((i) => i.state), ["ACTIVE", "ACTIVE"]);
  assert.deepEqual(rows(raw, "SELECT process_key FROM restore_held_instances"), []);
});

test("a child that ended while the run was held does not keep it from being resumed", async () => {
  const { data } = restored();
  const instances: FakeInstance[] = [loop({ vars: { autoMerge: true } }), { key: "2", parent: "1", process: "human-escalation" }];
  await catchUp(data, instances);
  instances[1].state = "TERMINATED";
  assert.deepEqual(await resumeRun(data, instances, "1"), { ok: true });
});

test("another handler's rolled-back transaction does not undo the decision about a held run", async () => {
  for (const action of ["resume", "cancel", "ended"] as const) {
    const { data, raw } = restored();
    const run = loop({ vars: { autoMerge: true } });
    await catchUp(data, [run]);
    if (action === "ended") run.state = "TERMINATED";
    let fail = () => {};
    const failing = new Promise<void>((_, reject) => (fail = () => reject(new Error("rolled back"))));
    const other = serialTx(data.open(), async () => await failing);
    const decided =
      action === "resume" ? resumeRun(data, [run], "1") : action === "cancel" ? closeCancelledHold(data, "1", "op") : maintainRestoreHolds(data, fakeEngine([run]) as HoldEngine, suspender([run]));
    for (let n = 0; n < 5; n++) await new Promise((r) => setImmediate(r));
    fail();
    await assert.rejects(other, /rolled back/);
    await decided;
    assert.deepEqual(await heldRuns(data), [], action);
    if (action === "resume") assert.deepEqual([statusOf(raw, 1), run.state], ["waiting_review", "ACTIVE"]);
  }
});

test("a held run the engine no longer has can be cancelled", async () => {
  const { data, raw } = restored();
  await catchUp(data, [loop({ vars: { autoMerge: true } })]);
  await closeCancelledHold(data, "1", "op", true);
  assert.equal(statusOf(raw, 1), "abandoned");
  assert.deepEqual(await heldRuns(data), []);
});

// ── Nothing the catch-up leaves behind is started again, and no agent works on a held run ───────

/** The delivery poller, with an engine that counts what it starts. */
async function startedByDelivery(at: { data: DataLayer; raw: DatabaseSync }): Promise<number> {
  trackingViews(at.raw);
  let started = 0;
  const engine = { searchProcessInstances: async () => [], createInstance: async () => ({ processInstanceKey: `new-${++started}` }) };
  await pollFeatureDelivery(at.data, engine as unknown as Parameters<typeof pollFeatureDelivery>[1]);
  return started;
}
const linkFeature = (raw: DatabaseSync) => raw.exec("UPDATE feature_runs SET pr_key = 'owner/repo#1', auto_merge = 1");

test("a PR the backup caught before its run was started is closed and reported, and nothing starts it again", async () => {
  const at = restored();
  seedPr(at.raw, 1, "converging");
  at.raw.exec("UPDATE pull_requests SET process_key = NULL");
  seedFeature(at.raw, "10", "converging");
  linkFeature(at.raw);
  const report = await catchUp(at.data, [feature({ state: "COMPLETED", steps: [[5, "End"]] })]);
  assert.equal(statusOf(at.raw, 1), "abandoned");
  assert.deepEqual(report.notRecoverable.map((i) => i.key), ["owner/repo#1"]);
  assert.equal(await startedByDelivery(at), 0);
  assert.ok((await unmanagedTrackedIndex(at.data, "owner/repo")).released?.has("owner/repo#1"), "not adopted automatically either");
});

test("a keyless row that a live run claims is rebuilt, not closed", async () => {
  const at = restored();
  seedPr(at.raw, 1, "converging");
  at.raw.exec("UPDATE pull_requests SET process_key = NULL");
  await lock(at.data, "owner/repo#1", "1");
  await catchUp(at.data, [loop()]);
  assert.deepEqual(rows(at.raw, "SELECT status, process_key FROM pull_requests"), [["waiting_review", "1"]]);
});

test("a feature run whose PR has no record is held, and its PR is not submitted again", async () => {
  const at = restored();
  seedFeature(at.raw, "10", "converging");
  linkFeature(at.raw);
  const instances = [feature({ state: "COMPLETED", steps: [[5, "End"]] })];
  await assertHeld(at, instances, await catchUp(at.data, instances), "10", /no record of its PR owner\/repo#1/, "feature_runs");
  assert.equal(await startedByDelivery(at), 0);
});

test("held: a live feature run whose PR has no record; one whose PR run is live goes on", async () => {
  for (const at of ["lock-release", "converge-feature"]) {
    const db = restored();
    seedFeature(db.raw, "10", "running");
    await lock(db.data, "owner/repo#5", "10");
    const instances = [
      feature({ at: [at], vars: { featureStatus: "opened", prKey: "owner/repo#1", converge: true, autoMerge: true } }),
      loop({ state: "TERMINATED", startDate: "2026-01-02T00:00:00.000Z" }),
    ];
    await assertHeld(db, instances, await catchUp(db.data, instances), "10", /no record of its PR owner\/repo#1/, "feature_runs");
    assert.equal(await startedByDelivery(db), 0);
    const resumed = await resumeRun(db.data, instances, "10");
    assert.ok(!resumed.ok, "it can only be cancelled");
  }
  const { data, raw } = restored();
  await lock(data, "owner/repo#5", "10");
  await lock(data, "owner/repo#1", "1");
  const report = await catchUp(data, [feature({ at: ["lock-release"], vars: { featureStatus: "opened", prKey: "owner/repo#1", converge: true } }), loop()]);
  assert.deepEqual(report.held, []);
  assert.deepEqual(rows(raw, "SELECT status FROM feature_runs"), [["converging"]]);
});

/** GitHub is read with `fetch`, which the test replaces, and never with `gh`. */
function noGithub(t: TestContext): void {
  const before = { NANO_PR_GITHUB_TRANSPORT: process.env.NANO_PR_GITHUB_TRANSPORT, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
  Object.assign(process.env, { NANO_PR_GITHUB_TRANSPORT: "token", GITHUB_TOKEN: "" });
  t.after(() => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

/** A database whose restore lost the run of owner/repo#1. */
async function lostPr(): Promise<{ data: DataLayer; raw: DatabaseSync }> {
  const at = restored();
  await catchUp(at.data, [loop({ state: "TERMINATED", startDate: "2026-01-02T00:00:00.000Z" })]);
  assert.equal(await awaitsResubmit(at.data, "Owner/Repo#1"), true);
  assert.equal(await awaitsResubmit(at.data, "owner/repo#2"), false);
  return at;
}

test("the promotion pass does not submit a promotion PR whose run was lost, recorded on the epic or found on GitHub", async (t) => {
  noGithub(t);
  for (const [recorded, number, want] of [["owner/repo#1", 1, 0], [null, 1, 0], ["owner/repo#2", 2, 1], [null, 2, 1]] as const) {
    const at = await lostPr();
    seedPlan(at.raw, "14", "done");
    at.raw.prepare("UPDATE plans SET base_branch = 'epic/x', promotion_pr = ?").run(recorded);
    seedPr(at.raw, 7, "merged");
    seedRow(at.raw, "plan_tasks", { plan_key: "owner/repo#14", task_id: "a", task_index: 0, title: "a", status: "opened", pr_key: "owner/repo#7" });
    trackingViews(at.raw);
    resetDefaultBranchCache();
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      const { pathname } = new URL(String(url));
      if (pathname === "/repos/owner/repo") return Response.json({ default_branch: "main" });
      if (pathname === "/repos/owner/repo/pulls") return Response.json([{ number, html_url: "https://example.com", state: "open", base: { ref: "main" } }]);
      return new Response("", { status: 404 });
    });
    let started = 0;
    const engine = { searchProcessInstances: async () => [], createInstance: async () => ({ processInstanceKey: `new-${++started}` }) };
    await pollPromotion(at.data, engine as unknown as Parameters<typeof pollPromotion>[1], "token");
    t.mock.restoreAll();
    assert.equal(rows(at.raw, "SELECT promotion_pr FROM plans")[0][0], `owner/repo#${number}`);
    assert.equal(started, want, `${recorded} ${number}`);
  }
});

test("a feature run does not hand over a PR whose run was lost until the operator has submitted it again", async (t) => {
  noGithub(t);
  t.mock.method(globalThis, "fetch", async () => new Response("", { status: 404 }));
  const at = await lostPr();
  seedFeature(at.raw, "10", "opened");
  let started = 0;
  const app = { data: at.data, engine: { createInstance: async () => ({ processInstanceKey: `new-${++started}` }) }, log: { info() {}, warn() {}, error() {} } };
  const job = { variables: { featureKey: "owner/repo#5", prKey: "owner/repo#1", autoMerge: true } };
  const run = () => convergeFeature(job as unknown as Parameters<typeof convergeFeature>[0], app as unknown as Parameters<typeof convergeFeature>[1]);
  await assert.rejects(async () => run(), /was lost in a restore/);
  assert.deepEqual([started, rows(at.raw, "SELECT status FROM feature_runs")], [0, [["opened"]]]);
  seedPr(at.raw, 1, "converging");
  trackingViews(at.raw);
  await run();
  assert.deepEqual([started, rows(at.raw, "SELECT status FROM feature_runs")], [0, [["converging"]]], "the operator's run is adopted");
});

test("only a new run of a lost PR counts as submitted again, not a change to the row the backup had", async () => {
  const { data, raw } = restored();
  seedPr(raw, 1, "converged");
  raw.exec("UPDATE pull_requests SET process_key = 'old', active_worker = 'agent'");
  await catchUp(data, [loop({ state: "TERMINATED", startDate: "2026-01-02T00:00:00.000Z" })]);
  assert.equal(await awaitsResubmit(data, "owner/repo#1"), true);
  trackingViews(raw);
  // The activation poller clears the stale worker, and with it moves `updated_at` on.
  const later = new Date(Date.now() + 60_000).toISOString();
  raw.prepare("UPDATE pull_requests SET active_worker = NULL, updated_at = ?").run(later);
  assert.equal(await awaitsResubmit(data, "owner/repo#1"), true);
  raw.exec("UPDATE pull_requests SET process_key = NULL, status = 'converging'");
  assert.equal(await awaitsResubmit(data, "owner/repo#1"), true, "a submission whose run did not start");
  raw.exec("UPDATE pull_requests SET process_key = 'new'");
  assert.equal(await awaitsResubmit(data, "owner/repo#1"), false);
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
    await assertHeld(at, [run], await catchUp(at.data, [run]), "1", /lock/);
    assert.deepEqual(await resumeRun(at.data, [run], "1"), { ok: true });
    await releaseRepoLock(at.data, null, { repo: "owner/repo", runKey: "plan:owner/repo#14" });
    assert.deepEqual(rows(at.raw, "SELECT run_key, process_key FROM repo_locks WHERE state = 'held'"), [["owner/repo#1", "1"]]);
    const other = await acquireRepoLock(at.data, null, { repo: "owner/repo", runKey: "owner/repo#9", mode: "exclusive" });
    assert.equal(other.granted, false);
  }
});

test("a PR whose held run was cancelled waits for the operator until it has a new run", async () => {
  const { data, raw } = restored();
  await catchUp(data, [loop()]);
  assert.equal(await awaitsResubmit(data, "owner/repo#1"), false);
  raw.exec("UPDATE restore_holds SET state = 'resolved', resolution = 'cancelled'");
  assert.equal(await awaitsResubmit(data, "owner/repo#1"), true);
  raw.exec("UPDATE pull_requests SET process_key = '2'");
  assert.equal(await awaitsResubmit(data, "owner/repo#1"), false);
});

test("a suspension revokes the lease of every job, whether or not the search names its worker, and fails when it cannot", async (t) => {
  let answer = 204;
  const revoked: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    const path = String(url);
    if (path.endsWith("/suspension")) return new Response("", { status: 409 });
    if (path.endsWith("/jobs/search")) {
      assert.equal(JSON.parse(String(init?.body)).filter.processInstanceKey, "1");
      return Response.json({ items: [{ jobKey: "7", worker: "agent" }, { jobKey: "8", worker: "" }] });
    }
    assert.deepEqual([init?.method, JSON.parse(String(init?.body))], ["PATCH", { changeset: { timeout: 0 } }]);
    revoked.push(path.split("/").at(-1) ?? "");
    return new Response(answer === 204 ? null : "", { status: answer });
  });
  assert.equal(await engineSuspension("1", "suspension"), true, "already suspended: its jobs are revoked all the same");
  assert.deepEqual(revoked, ["7", "8"], "the engine does not record who holds a job, so its search cannot tell");
  answer = 409;
  assert.equal(await engineSuspension("1", "suspension"), true, "the job has ended");
  answer = 503;
  await assert.rejects(engineSuspension("1", "suspension"), /did not revoke the lease of job 7: HTTP 503/);
});

test("the poll pass revokes again for a run that is already suspended, but not for a child that has ended", async () => {
  const { data } = restored();
  const instances: FakeInstance[] = [loop({ vars: { autoMerge: true } }), { key: "2", parent: "1", process: "human-escalation" }];
  await catchUp(data, instances);
  instances[1].state = "COMPLETED";
  const asked: string[] = [];
  await maintainRestoreHolds(data, fakeEngine(instances) as HoldEngine, async (key) => asked.push(key) > 0);
  assert.deepEqual(asked, ["1"]);
});
