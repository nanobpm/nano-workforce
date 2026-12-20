// Migration-path regression proof for retiring the bespoke escalation subsystem (epic #156, slice
// U7 — the destructive CONTRACT phase). Boots the whole app against the WASM engine so migration
// `027_retire_escalation_subsystem.sql` is applied on top of the full ledger, then proves three
// things about the retired surface:
//
//   1. Schema contract — the superseded tables (`plan_escalations`, `plan_review_escalations`) and
//      the denormalised pointer columns (`pull_requests.open_escalation_*`, `plans.open_task_*` /
//      `open_plan_*`) are GONE, while the kept audit surface (`escalations`) survives intact. This
//      is the falsifiable core of the contract phase — an over-drop or an un-applied migration
//      fails here.
//   2. No resurrected answer surface — the retired out-of-band answer webhooks
//      (`/app/api/hooks/feature-answer`, `/app/api/hooks/plan-answer`) 404. The task inbox is now
//      the single answer place; a stray bespoke route must not linger.
//   3. Post-migration round-trip — an escalation still round-trips through a native `userTask` + the
//      task inbox with the drained-old / re-issued-new path intact: the open escalation is DERIVED
//      from the `escalations` audit row (no denormalised pointer resurfaces), answering it via the
//      inbox resumes the loop, and no addressed escalation lingers afterwards.
//
// Run with `npm run e2e`.

import { relativeDbUrl, testTmpDir } from "#test-boot";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertThatResponse, type TestApp } from "@nanobpm/urban-testkit";
import { bootMigrating } from "#test-boot";
import { pollUserTasks } from "../app/escalationPasses.ts";

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DB_DIR = testTmpDir("nwf-u7-");

const GITHUB_ENV_OVERRIDES: Record<string, string> = {
  NANO_PR_GITHUB_TRANSPORT: "token",
  GITHUB_TOKEN: "",
};
const savedEnv = new Map<string, string | undefined>();

// This suite needs the REAL migrating boot (bootTestApp, not bootPreMigrated), so it must confine
// the absolute testTmpDir() path to an app-root-relative URL itself: urban rejects absolute
// datasource paths, and only bootPreMigrated applies that rewrite automatically.
const HARNESS_ENV = {
  NANO_APP_DB_URL: relativeDbUrl(`file:${join(DB_DIR, "app.db")}`, APP_ROOT) ?? "",
};

interface InboxTask {
  userTaskKey: string;
  elementId?: string;
  variables?: Record<string, unknown>;
}

interface StatusBody {
  items: Array<{
    prKey: string;
    status: string;
    openEscalation: { userTaskKey: string; kind: string; summary: string | null } | null;
  }>;
}

interface TableInfoRow {
  name: string;
}

interface MasterRow {
  name: string;
}

async function columnNames(app: TestApp, table: string): Promise<string[]> {
  const rows = await app.db.open().query<TableInfoRow>(`PRAGMA table_info(${table})`);
  return rows.map((r) => r.name);
}

async function tableExists(app: TestApp, table: string): Promise<boolean> {
  const rows = await app.db
    .open()
    .query<MasterRow>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [table]);
  return rows.length > 0;
}

describe("retire escalation subsystem (U7 — destructive contract phase)", () => {
  let app: TestApp;
  let reviewCalls = 0;
  let capturedAnswer: unknown;

  before(async () => {
    for (const [k, v] of Object.entries(GITHUB_ENV_OVERRIDES)) {
      savedEnv.set(k, process.env[k]);
      process.env[k] = v;
    }
    // A real migrating boot: this test asserts migration 027 is in the applied ledger,
    // which a pre-migrated boot (no migrations applied) can never satisfy.
    app = await bootMigrating(APP_ROOT, { env: HARNESS_ENV });
    await app.engine.registerWorker("senior:pr-review", (job) => {
      reviewCalls += 1;
      if (reviewCalls === 1) {
        return { status: "needs_input", summary: "need a human decision", question: "Which retry cap?" };
      }
      capturedAnswer = (job.variables as Record<string, unknown>).answer;
      return { status: "converged", summary: "resolved after the human answer" };
    });
    // The converged round runs the deterministic `pr.converge-gate` app worker (and then
    // `senior:scope-classify`), both of which FAIL CLOSED / park without a live transport (sealed
    // here). This e2e isolates the escalation round-trip — the gate/classifier have their own tests
    // — so stub both as "converged cleanly" so the resumed round finalizes rather than parking on a
    // second escalation. (Before engine-wasm 0.7.2, a blocked gate's escalation *question* silently
    // blanked through ioMapping and was suppressed as a non-escalation, hiding this; the
    // IO_MAPPING_ERROR fix now renders it, so it must be stubbed out.)
    await app.engine.registerWorker("pr.converge-gate", () => {
      return { convergeBlocked: false, convergeBlockReason: "" };
    });
    // `pr.capture-head` now resolves the PR's head/base refs from GitHub for the per-round agent-task
    // envelope and FAILS the task when they are unresolvable (issue #1118). GitHub is sealed here and
    // this suite does not exercise the envelope (worker.test.ts does), so stub a blank round-entry head.
    await app.engine.registerWorker("pr.capture-head", () => ({ roundEntryHead: "" }));
    await app.engine.registerWorker("senior:scope-classify", () => {
      return { scopeBlocked: false, scopeBlockReason: "" };
    });
  });

  after(async () => {
    await app?.stop();
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(DB_DIR, { recursive: true, force: true });
  });

  test("migration 023 drops the superseded tables and denormalised columns but keeps the audit surface", async () => {
    // The retirement migration is recorded in the ledger (it actually ran on top of the full stack).
    const applied = app.db.source().migrationsApplied;
    assert.ok(
      applied.some((m) => m.includes("027_retire_escalation_subsystem")),
      `migration 023 is in the applied ledger (applied: ${applied.join(", ")})`,
    );

    // Superseded escalation tables are gone.
    assert.equal(await tableExists(app, "plan_escalations"), false, "plan_escalations table dropped");
    assert.equal(
      await tableExists(app, "plan_review_escalations"),
      false,
      "plan_review_escalations table dropped",
    );

    // Denormalised pointer columns on pull_requests are gone (the open escalation is derived, not stored).
    const prCols = await columnNames(app, "pull_requests");
    assert.ok(prCols.length > 0, "pull_requests table still exists");
    for (const dropped of ["open_escalation_id", "open_escalation_question"]) {
      assert.ok(!prCols.includes(dropped), `pull_requests.${dropped} column dropped`);
    }

    // Denormalised pointer columns on plans are gone.
    const planCols = await columnNames(app, "plans");
    assert.ok(planCols.length > 0, "plans table still exists");
    for (const dropped of [
      "open_task_escalation_id",
      "open_task_question",
      "open_task_corr_key",
      "open_task_id",
      "open_plan_escalation_id",
      "open_plan_findings",
      "open_plan_round",
    ]) {
      assert.ok(!planCols.includes(dropped), `plans.${dropped} column dropped`);
    }

    // The kept audit surface survives — over-dropping it would break the merge-loop escalation.
    assert.equal(await tableExists(app, "escalations"), true, "escalations audit table is retained");
    const escCols = await columnNames(app, "escalations");
    assert.ok(escCols.includes("pr_key"), "escalations retains its pr_key column");
    assert.ok(escCols.includes("question"), "escalations retains its question column");
  });

  test("the retired out-of-band answer webhooks are gone — the task inbox is the single answer place", async () => {
    for (const path of ["/app/api/hooks/feature-answer", "/app/api/hooks/plan-answer"]) {
      const res = await app.callRoute({
        method: "POST",
        path,
        body: JSON.stringify({ answer: "x" }),
      });
      assertThatResponse(res).hasStatus(404);
    }
  });

  test("issue #332 contract phase: feature_runs escalation columns + bespoke feature doors are gone", async () => {
    // The destructive contract phase of #305 dropped the denormalised feature-run escalation surface now
    // that escalation state lives on the native `user_tasks` inbox + the `feature_escalations` audit log.
    const featureCols = await columnNames(app, "feature_runs");
    assert.ok(featureCols.length > 0, "feature_runs table still exists");
    for (const dropped of [
      "escalation_question",
      "escalation_user_task_key",
      "blocked_user_task_key",
      "escalation_open",
    ]) {
      assert.ok(!featureCols.includes(dropped), `feature_runs.${dropped} column dropped (#332)`);
    }

    // The bespoke feature-run answer doors are gone — the ONE canonical `/actions/complete-user-task`
    // door now completes `feature-escalation` / `feature-blocked` alongside the epic/PR kinds.
    for (const path of ["/app/api/actions/answer-escalation", "/app/api/actions/acknowledge-blocked"]) {
      const res = await app.callRoute({
        method: "POST",
        path,
        body: JSON.stringify({ userTaskKey: "x" }),
      });
      assertThatResponse(res).hasStatus(404);
    }
  });

  test("an escalation still round-trips via userTask + inbox with no denormalised pointer or dead form", async () => {
    const api = app.api;
    assert.ok(api, "the OpenAPI driver is available");

    const prKey = "acme/widgets#701";
    const started = await api.call<{ prKey: string }>("startConvergenceLoop", {
      body: { pr: prKey, convergeOnly: true },
    });
    assertThatResponse(started).hasStatus(201); // start returns 201 Created (issue #1125)

    const prs = app.db.table<{ pr_key: string; status: string; process_key: string | null }>(
      "pull_requests",
      "pr_key",
    );
    const row = await prs.findOne({ pr_key: prKey });
    assert.ok(row?.process_key, "the PR row carries the engine process-instance key");
    const processInstanceKey = row!.process_key!;

    // Drain the first review round: it parks on the native `wait-answer` userTask.
    await app.settle();

    // The escalation is a native userTask surfaced through the inbox — not a bespoke answer form.
    const listed = await app.callRoute<InboxTask[]>({
      method: "GET",
      path: "/tasks/api/tasks",
      query: { processInstanceKey },
    });
    assertThatResponse(listed).hasStatus(200);
    assert.equal(listed.body.length, 1, "exactly one escalation userTask is open");
    const task = listed.body[0];
    assert.equal(task.elementId, "wait-answer", "the open task is the review-loop escalation userTask");
    assert.ok(task.userTaskKey, "the task carries a completable userTaskKey");

    // The open escalation is DERIVED from the `user_tasks` read model — no denormalised pointer is
    // written. That read model is projected by `pollUserTasks` (part of the imperative main.ts poll
    // loop the testkit does not run), so drive it explicitly (mirrors feature-run.e2e.ts) to project
    // the parked `wait-answer` task before reading /status.
    await pollUserTasks(app.db, app.engine);
    const status = await app.callRoute<StatusBody>({ method: "GET", path: "/app/api/status" });
    const statusRow = status.body.items.find((p) => p.prKey === prKey);
    assert.equal(statusRow?.status, "escalated", "the PR reads as escalated");
    assert.equal(
      statusRow?.openEscalation?.summary,
      "Which retry cap?",
      "the open escalation question is derived from the user_tasks read model",
    );

    // Answer through the inbox completion route with the typed `answer` (the re-issued-new path).
    const answer = "Cap the retries at 5 and proceed.";
    const completed = await app.callRoute<{ ok: boolean }>({
      method: "POST",
      path: "/tasks/api/complete",
      body: JSON.stringify({ userTaskKey: task.userTaskKey, variables: { answer } }),
    });
    assertThatResponse(completed).hasStatus(200);
    assert.equal(completed.body.ok, true, "the userTask was completed");

    // The answer resumed the loop and reached the resumed review round (drained-old path).
    await app.settle();
    assert.equal(reviewCalls, 2, "the review agent ran a second round after the answer");
    assert.equal(capturedAnswer, answer, "the typed answer reached the resumed review round");

    // No addressed escalation lingers — the completed task's `user_tasks` row reconciles away. Re-run
    // the projection (as the durable poller would) so the closed task's read-model row is deleted
    // before re-reading /status.
    await pollUserTasks(app.db, app.engine);
    const afterStatus = await app.callRoute<StatusBody>({ method: "GET", path: "/app/api/status" });
    const afterRow = afterStatus.body.items.find((p) => p.prKey === prKey);
    if (afterRow) {
      assert.equal(afterRow.openEscalation, null, "no open escalation lingers after the answer");
    }
  });
});
