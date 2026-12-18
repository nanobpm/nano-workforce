// Read-model coverage for the feature-run pipeline projection (issues #412 → #439 → #422), now
// authored via Urban's ADR-0065 declare-once primitive (`defineReadModel`, app/featureReadModel.ts).
//
// 039_feature_pipeline_stage.sql denormalised the projection (`stage`/`stage_state`/`stage_skipped`/
// `attention`/`list_bucket`) onto the `feature_runs` row at WRITE TIME; 073 retired that into a VIEW
// over each row's own columns; 075 moved `attention` onto ENGINE TRUTH (an OPEN `user_tasks` row,
// issue #422). Each of those hand-wired the derived columns TWICE — the SQL CASE/EXISTS AND the TS
// oracle (`deriveStage`/`deriveListBucket`) — kept in lockstep by a bespoke parity test (drift
// surface #2). 076_feature_read_model_declare_once.sql supersedes them: every derived column is now
// emitted from the ONE `featureReadModel` declaration, which ALSO drives the TS via `fnFor`. This
// suite therefore guards THREE things:
//
//   1. DRIFT GUARD — migration 080 embeds each derived column's SQL VERBATIM from
//      `featureReadModel.sqlSelectFor(...)`, so the checked-in VIEW cannot drift from the declaration.
//   2. FRAMEWORK PARITY GUARD — `assertReadModelParity` proves the SQL and TS lowerings the ONE
//      declaration compiles to agree (the role the old hand-written lockstep test played, now
//      framework-owned).
//   3. END-TO-END BEHAVIOUR on the REAL migration VIEW (080 applied to an in-memory DB): the full
//      status × open-task matrix vs the model-derived oracle, the stale-stored-column ignore, the
//      reconciler `status`-bypass, the #422 answered-escalation drift, and the page binding.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertReadModelParity, type ParityDb, type ParitySample } from "@nanobpm/urban";
import { assert, assertEquals } from "#test-assert";
import { FEATURE_RUN_STATUSES } from "./feature.ts";
import { runCancellationByKey } from "./runTerminal.ts";
import { FEATURE_READ_MODEL_BASE_ALIAS, FEATURE_READ_MODEL_DERIVED, featureReadModel } from "./featureReadModel.ts";
import { deriveListBucket, deriveStage } from "./stage.ts";

const MIG = (name: string) => readFileSync(fileURLToPath(new URL(`../db/migrations/${name}`, import.meta.url)), "utf8");
const PAGE = (name: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`../pages/${name}`, import.meta.url)), "utf8"));

const MIGRATION_LATEST = "182_run_read_models_cancelled_status.sql";

// The base `feature_runs` shape the VIEW reads, plus the `user_tasks` inbox (034) the `attention`
// derivation `EXISTS`-reads, plus a stand-in for the managed `feature_runs__tracking` derived VIEW
// (ADR-0065) the read model now reads its terminal-folded `derived_status` off. The stored derived
// columns are present precisely so the tests can seed STALE values and prove the VIEW ignores them;
// `derived_status_override` lets a test model the reconciler's derive edge (a terminated instance ⇒
// `abandoned` while base `status` stays frozen).
function viewDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(
    `CREATE TABLE feature_runs (
       feature_key TEXT PRIMARY KEY, repo TEXT, issue_number INTEGER, issue_url TEXT, title TEXT,
       base_branch TEXT, status TEXT, process_key TEXT, pr_key TEXT, converge INTEGER, auto_merge INTEGER,
       outcome TEXT, delivery_label TEXT, acknowledged_at TEXT, engine_completed_at TEXT, created_at TEXT, updated_at TEXT,
       stage TEXT, stage_state TEXT, stage_skipped TEXT, attention TEXT, list_bucket TEXT,
       derived_status_override TEXT);`,
  );
  db.exec(
    `CREATE TABLE user_tasks (
       user_task_key TEXT PRIMARY KEY, element_id TEXT NOT NULL, subject_type TEXT NOT NULL,
       subject_key TEXT NOT NULL);`,
  );
  // Stand-in for the managed `feature_runs__tracking` VIEW urban provisions at mount: re-exports
  // `feature_runs.*` plus the terminal-folded `derived_status` the read model (migration 080) reads. A
  // test seeds `derived_status_override` to model the reconciler's derive edge; absent, it falls through
  // to the base `status`, exactly as the real VIEW's `ELSE base.status` branch does.
  db.exec(
    `CREATE VIEW feature_runs__tracking AS
       SELECT f.*, COALESCE(f.derived_status_override, f.status) AS derived_status FROM feature_runs f;`,
  );
  // 161 provisions `run_agent_sla` (the VIEW's `agent_sla` subquery). From the latest migration apply
  // only its `feature_read_model` VIEW — its `delivery_units` mirror DDL (181) is covered by
  // app/deliveryUnit.test.ts; `engine_completed_at` is declared on the stand-in table above.
  db.exec(MIG("161_run_agent_sla.sql"));
  db.exec(MIG("178_run_agent_sla_implement.sql").split("DROP VIEW")[0]);
  db.exec(MIG("143_run_cancellations.sql"));
  db.exec(MIG("145_run_cancellations_committed.sql"));
  db.exec(runCancellationByKey.viewDdl());
  db.exec(MIG(MIGRATION_LATEST));
  return db;
}

// Simulate `pollUserTasks` opening one native user task for a feature run: the presence of this row is
// the engine truth the VIEW's `attention` derives from (its deletion = the task answered/closed).
function openUserTask(db: DatabaseSync, feature_key: string, element_id: "feature-escalation" | "feature-blocked"): void {
  db.prepare(
    "INSERT INTO user_tasks (user_task_key, element_id, subject_type, subject_key) VALUES (?, ?, 'feature', ?)",
  ).run(`${feature_key}:${element_id}`, element_id, feature_key);
}

interface SampleRun {
  status: string;
  pr_key?: string | null;
  converge?: number;
  auto_merge?: number;
  acknowledged_at?: string | null;
  engine_completed_at?: string | null;
  // Deliberately-stale STORED projection columns (simulating a row the gateway last projected while
  // in a different status). The VIEW must ignore these and re-derive.
  stored?: Partial<Record<"stage" | "stage_state" | "stage_skipped" | "attention" | "list_bucket", string>>;
}

function addRun(db: DatabaseSync, feature_key: string, run: SampleRun): void {
  const s = run.stored ?? {};
  db.prepare(
    `INSERT INTO feature_runs
       (feature_key, repo, issue_number, issue_url, title, base_branch, status, pr_key, converge,
        auto_merge, acknowledged_at, created_at, updated_at,
        stage, stage_state, stage_skipped, attention, list_bucket)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    feature_key,
    "o/r",
    1,
    `https://gh/${feature_key}`,
    `Feature ${feature_key}`,
    "main",
    run.status,
    run.pr_key ?? null,
    run.converge ?? 0,
    run.auto_merge ?? 0,
    run.acknowledged_at ?? null,
    "2026-01-01T00:00:00Z",
    "2026-01-01T00:00:00Z",
    s.stage ?? null,
    s.stage_state ?? null,
    s.stage_skipped ?? null,
    s.attention ?? null,
    s.list_bucket ?? null,
  );
  if (run.engine_completed_at) {
    db.prepare("UPDATE feature_runs SET engine_completed_at = ? WHERE feature_key = ?").run(run.engine_completed_at, feature_key);
  }
}

function projection(db: DatabaseSync, feature_key: string): Record<string, unknown> {
  const r = db
    .prepare(
      "SELECT stage, stage_state, stage_skipped, attention, list_bucket, ack_open FROM feature_read_model WHERE feature_key = ?",
    )
    .get(feature_key) as Record<string, unknown>;
  return { ...r };
}

// A `ParityDb` over node:sqlite's `DatabaseSync` for `assertReadModelParity` (which needs positional
// `exec`/`all`/`run`, whereas `DatabaseSync` exposes query methods on prepared statements).
function parityDb(db: DatabaseSync): ParityDb {
  return {
    exec: (sql) => db.exec(sql),
    all: <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
      db.prepare(sql).all(...(params as never[])) as T[],
    run: (sql, params: unknown[] = []) => {
      const r = db.prepare(sql).run(...(params as never[]));
      return { changes: Number(r.changes), lastInsertRowid: r.lastInsertRowid };
    },
  };
}

test("DRIFT GUARD: migration 080 embeds each derived column VERBATIM from featureReadModel.sqlSelectFor (the VIEW cannot drift from the declaration)", () => {
  const sql = MIG(MIGRATION_LATEST);
  for (const col of FEATURE_READ_MODEL_DERIVED) {
    const emitted = featureReadModel.sqlSelectFor(col, { baseAlias: FEATURE_READ_MODEL_BASE_ALIAS });
    assert(
      sql.includes(`${emitted} AS ${col}`),
      `migration ${MIGRATION_LATEST} no longer embeds the declaration's SQL for "${col}" — regenerate it ` +
        `from featureReadModel (or add a new superseding migration). Expected to contain:\n  ${emitted} AS ${col}`,
    );
  }
  // The VIEW is a DROP+CREATE that supersedes 073/075, and keeps every base column as an aliased
  // pass-through so the static pages↔schema contract guard still sees them.
  assert(/DROP VIEW IF EXISTS feature_read_model;/.test(sql), "080 must DROP the superseded VIEW first");
  assert(/CREATE VIEW feature_read_model AS/.test(sql), "080 must (re)create feature_read_model");
  assert(sql.includes("LEFT JOIN delivery_graph_cancellations cx ON fr.process_key = cx.process_key"), "the VIEW must join the shared cancellation rollup on process_key");
  for (const base of ["feature_key", "pr_key", "converge", "auto_merge", "acknowledged_at", "title", "repo"]) {
    assert(sql.includes(`fr.${base} AS ${base}`), `080 must pass base column "${base}" through the VIEW`);
  }
});

const CANCELLATION_SAMPLES: Array<Array<Record<string, unknown>>> = [
  [],
  [{ process_key: "pk-self", cancelled_at: "2026-12-01T00:00:00Z", cancelled_by: "operator", cancel_reason: "no longer needed", committed: 1 }],
  [{ process_key: "pk-self", cancelled_at: "2026-12-01T00:00:00Z", cancelled_by: "operator", cancel_reason: "provisional", committed: 0 }],
];

test("FRAMEWORK PARITY GUARD: featureReadModel's SQL and TS lowerings agree over the full status × open-task matrix (assertReadModelParity)", () => {
  const samples: ParitySample[] = [];
  for (const status of FEATURE_RUN_STATUSES) {
    for (const converge of [0, 1]) {
      for (const auto_merge of [0, 1]) {
        for (const pr_key of [null, "o/r#pr"]) {
          for (const acknowledged_at of [null, "2026-02-02T00:00:00Z"]) {
            const el = status === "escalated" ? "feature-escalation" : status === "awaiting_operator" ? "feature-blocked" : null;
            for (const openTask of el !== null ? [false, true] : [false]) {
              const userTasks =
                openTask && el !== null ? [{ subject_type: "feature", subject_key: "self", element_id: el }] : [];
              for (const cx of CANCELLATION_SAMPLES) samples.push({
                // The status-classifying derivations read the tracking VIEW's terminal-folded
                // `derived_status`; for a live (non-terminated) run it equals the base transient, so
                // parity samples set it from `status`. (The parity guard's fixture table is named for the
                // model's baseTable, `feature_runs__tracking`.)
                baseRow: { feature_key: "self", process_key: "pk-self", status, derived_status: status, pr_key, converge, auto_merge, acknowledged_at },
                projections: { user_tasks: userTasks },
                lookups: { cx },
              });
            }
          }
        }
      }
    }
  }
  // A bare in-memory handle: the guard builds/drops its OWN TEMP fixtures, so it needs no schema.
  const db = new DatabaseSync(":memory:");
  assertReadModelParity(featureReadModel, parityDb(db), samples);
  db.close();
});

test("the migration 080 VIEW derives stage/stage_state/stage_skipped/attention EXACTLY like deriveStage, over every status × converge/auto_merge/pr_key × open-task combination", () => {
  const db = viewDb();
  const cases: Array<{ key: string; run: SampleRun; hasOpenBlockedTask: boolean; hasOpenEscalationTask: boolean }> = [];
  let i = 0;
  for (const status of FEATURE_RUN_STATUSES) {
    for (const converge of [0, 1]) {
      for (const auto_merge of [0, 1]) {
        for (const pr_key of [null, `o/r#pr${i}`]) {
          // The open-task dimension only matters for the two human-wait statuses (escalated/
          // awaiting_operator); every other status ignores open tasks, so iterate [false] alone there.
          const el = status === "escalated" ? "feature-escalation" : status === "awaiting_operator" ? "feature-blocked" : null;
          for (const openTask of el !== null ? [false, true] : [false]) {
            const key = `o/r#${i++}`;
            const hasTask = openTask && el !== null;
            cases.push({
              key,
              run: { status, converge, auto_merge, pr_key },
              hasOpenBlockedTask: hasTask && el === "feature-blocked",
              hasOpenEscalationTask: hasTask && el === "feature-escalation",
            });
            addRun(db, key, { status, converge, auto_merge, pr_key });
            if (hasTask && el !== null) openUserTask(db, key, el);
          }
        }
      }
    }
  }

  for (const { key, run, hasOpenBlockedTask, hasOpenEscalationTask } of cases) {
    const oracle = deriveStage({
      status: run.status,
      pr_key: run.pr_key ?? null,
      converge: run.converge ?? 0,
      auto_merge: run.auto_merge ?? 0,
      hasOpenBlockedTask,
      hasOpenEscalationTask,
    });
    const row = projection(db, key);
    assertEquals(row.stage, oracle.stage, `${key} (status=${run.status}): stage`);
    assertEquals(row.stage_state, oracle.state, `${key} (status=${run.status}): stage_state`);
    assertEquals(row.stage_skipped, oracle.skipped, `${key} (status=${run.status}): stage_skipped`);
    assertEquals(row.attention, oracle.attention, `${key} (status=${run.status}, openBlocked=${hasOpenBlockedTask}, openEsc=${hasOpenEscalationTask}): attention`);
  }
});

test("the migration 080 VIEW derives list_bucket EXACTLY like deriveListBucket (history iff terminal AND acknowledged)", () => {
  const db = viewDb();
  let i = 0;
  const cases: Array<{ key: string; status: string; ackAt: string | null }> = [];
  for (const status of FEATURE_RUN_STATUSES) {
    for (const ackAt of [null, "2026-02-02T00:00:00Z"]) {
      const key = `o/r#lb${i++}`;
      cases.push({ key, status, ackAt });
      addRun(db, key, { status, acknowledged_at: ackAt });
    }
  }
  for (const { key, status, ackAt } of cases) {
    assertEquals(
      projection(db, key).list_bucket,
      deriveListBucket(status, ackAt),
      `${key} (status=${status}, acknowledged=${ackAt !== null}): list_bucket`,
    );
  }
});

test("RED/GREEN #808: a raise-only `opened` run is DISMISSABLE into History (ack_open=1, list_bucket active→history on ack) though the pipeline STILL renders `PR open`", () => {
  // A raise-only feature run (converge not requested) ends at status `opened`: a PR was raised and the
  // run is FINISHED. #808 folds a COMPLETED such run's frozen `running` status to `opened` so it stops
  // wedging in Active. But before the ack/History terminal set was decoupled from the stage-`Done` set,
  // `opened` (deliberately a LIVE `PR open` STAGE, excluded from STAGE_DONE_STATUSES) had `ack_open=0`
  // and `list_bucket='active'` forever — so `acknowledgeDone` 409'd and the run stayed wedged, the exact
  // bug #808 aims to fix. The wider FEATURE_ACK_TERMINAL_STATUSES makes `opened` dismissable while the
  // pipeline STAGE still classifies on STAGE_DONE_STATUSES (so it renders `PR open`, never `Done`).
  const db = viewDb();

  // Unacknowledged raise-only run: dismissable and still in Active (stays until the operator ticks off).
  addRun(db, "o/r#opened", { status: "opened", pr_key: "o/r#pr1", engine_completed_at: "2026-01-03T00:00:00Z" });
  const open = projection(db, "o/r#opened");
  assertEquals(open.stage, "PR open", "a raise-only `opened` run STILL renders the LIVE `PR open` stage, not Done");
  assertEquals(open.stage_state, null, "its stage is in-progress (no terminal render state) — it is not `Done`");
  assertEquals(open.ack_open, 1, "the finished raise-only run is dismissable (ack_open=1) — acknowledgeDone no longer 409s");
  assertEquals(open.list_bucket, "active", "an un-dismissed `opened` run sits in Active until the operator ticks it off");
  assertEquals(open.list_bucket, deriveListBucket("opened", null, { engine_completed_at: "2026-01-03T00:00:00Z" }), "matches the TS oracle");

  // Acknowledged raise-only run: dismissed to History (ack_open closes), pipeline still `PR open`.
  addRun(db, "o/r#openedAck", { status: "opened", pr_key: "o/r#pr2", acknowledged_at: "2026-02-02T00:00:00Z", engine_completed_at: "2026-01-03T00:00:00Z" });
  const acked = projection(db, "o/r#openedAck");
  assertEquals(acked.list_bucket, "history", "a dismissed `opened` run drops to History (no longer wedged in Active)");
  assertEquals(acked.list_bucket, deriveListBucket("opened", "2026-02-02T00:00:00Z", { engine_completed_at: "2026-01-03T00:00:00Z" }), "matches the TS oracle");
  assertEquals(acked.ack_open, 0, "an already-dismissed run offers no Dismiss affordance");
  assertEquals(acked.stage, "PR open", "dismissal does NOT reclassify the pipeline STAGE to Done — it stays `PR open`");
});

test("#808: a `converging` run stays LIVE (NOT dismissable) — the ack set excludes it (still in the convergence loop)", () => {
  // `converging` is terminal-for-redispatch but the PR is still in flight — `pollFeatureDelivery` keeps
  // reconciling it to merged/converged/abandoned — so it must NOT be dismissable (that is why the ack
  // set is NARROWER than FEATURE_TERMINAL_STATUSES: it adds `opened` but excludes `converging`).
  const db = viewDb();
  addRun(db, "o/r#conv", { status: "converging", pr_key: "o/r#pr3" });
  const row = projection(db, "o/r#conv");
  assertEquals(row.stage, "Converging", "a handed-off run renders the LIVE Converging stage");
  assertEquals(row.ack_open, 0, "a still-converging run is NOT dismissable");
  assertEquals(row.list_bucket, "active", "it stays in Active (live), never History");
});

test("RED/GREEN #810 §B: an `opened` run is dismissable ONLY once its engine instance is known settled (engine_completed_at) — raise-only, keyless and mid-handoff alike", () => {
  // `record-feature` writes `status='opened'` BEFORE the instance runs `gw-blocked`/`gw-converge`/End,
  // so every freshly-`opened` row — converge-requested mid-handoff, raise-only (converge=0) AND keyless
  // (pr_key NULL) — is briefly backed by a still-ACTIVE instance. The old option-1a heuristic only
  // excluded `converge=1 AND pr_key`, leaving raise-only/keyless rows dismissable while live (#810 §B).
  // Dismissability is now gated on the persisted engine-completion marker the poller stamps.
  const db = viewDb();
  const shapes: Array<[string, Partial<SampleRun>]> = [
    ["mid", { converge: 1, pr_key: "o/r#pr1" }],
    ["raise", { converge: 0, pr_key: "o/r#pr3" }],
    ["keyless", { converge: 1, pr_key: null }],
    ["keylessRaise", { converge: 0, pr_key: null }],
  ];
  for (const [name, shape] of shapes) {
    // Engine still live (no marker): NOT dismissable, and a stray ack never drops it to History.
    addRun(db, `o/r#${name}Live`, { status: "opened", ...shape });
    const live = projection(db, `o/r#${name}Live`);
    assertEquals(live.stage, "PR open", `${name}: an engine-live \`opened\` renders the LIVE \`PR open\` stage`);
    assertEquals(live.ack_open, 0, `${name}: an engine-live \`opened\` run is NOT dismissable`);
    assertEquals(live.list_bucket, deriveListBucket("opened", null, {}), `${name}: TS oracle matches SQL (live)`);
    addRun(db, `o/r#${name}LiveAck`, { status: "opened", ...shape, acknowledged_at: "2026-02-02T00:00:00Z" });
    assertEquals(projection(db, `o/r#${name}LiveAck`).list_bucket, "active", `${name}: a stray ack on a live \`opened\` stays Active`);
    assertEquals(deriveListBucket("opened", "2026-02-02T00:00:00Z", {}), "active", `${name}: TS oracle agrees (live+acked)`);
    // Engine settled (marker stamped): dismissable; once acked, History.
    addRun(db, `o/r#${name}Done`, { status: "opened", ...shape, engine_completed_at: "2026-01-03T00:00:00Z" });
    assertEquals(projection(db, `o/r#${name}Done`).ack_open, 1, `${name}: a settled \`opened\` run is dismissable`);
    addRun(db, `o/r#${name}DoneAck`, { status: "opened", ...shape, engine_completed_at: "2026-01-03T00:00:00Z", acknowledged_at: "2026-02-02T00:00:00Z" });
    assertEquals(projection(db, `o/r#${name}DoneAck`).list_bucket, "history", `${name}: a settled+acked \`opened\` drops to History`);
    assertEquals(deriveListBucket("opened", "2026-02-02T00:00:00Z", { engine_completed_at: "2026-01-03T00:00:00Z" }), "history", `${name}: TS oracle agrees (settled+acked)`);
  }
  // The marker gates `opened` ONLY: a genuinely-terminal status is dismissable without it.
  addRun(db, "o/r#merged", { status: "merged", converge: 1, pr_key: "o/r#pr9" });
  assertEquals(projection(db, "o/r#merged").ack_open, 1, "a merged run is dismissable regardless of the marker");
});

test("the migration 080 VIEW IGNORES any stale STORED projection columns — it reads only from status et al.", () => {
  const db = viewDb();
  // A merged run whose STORED columns lie (frozen from when it was `running`). The VIEW must re-derive.
  addRun(db, "o/r#stale", {
    status: "merged",
    acknowledged_at: "2026-02-02T00:00:00Z",
    stored: { stage: "Implementing", stage_state: undefined, attention: "⚠", list_bucket: "active" },
  });
  assertEquals(projection(db, "o/r#stale"), {
    stage: "Done",
    stage_state: "ok",
    stage_skipped: "Converging Merging",
    attention: null,
    list_bucket: "history",
    ack_open: 0,
  });
});

test("RED/GREEN GUARD #422: an ANSWERED escalation (status sticky 'escalated', no open user task) shows NO ⚠; the badge tracks the OPEN task, not status", () => {
  // The `feature` process answer-loop returns the token to `implement-task` without resetting the
  // `status` variable, so a run whose escalation was already answered still reads `status="escalated"`
  // until its next agent job completes (observed live on the engine host: feature instance 31779). The badge
  // now derives from engine truth — the presence of an OPEN `feature-escalation` user task
  // (`pollUserTasks` deletes the row the moment it is answered) — so it clears immediately regardless
  // of the stale status.
  const db = viewDb();

  // Answered escalation: status STILL 'escalated' (stale) + a stored ⚠ that lied, but NO open task.
  addRun(db, "o/r#answered", { status: "escalated", stored: { attention: "⚠", stage: "Implementing" } });
  const answered = projection(db, "o/r#answered");
  assertEquals(answered.attention, null, "the stale ⚠ is gone once the escalation task is closed");
  assertEquals(answered.stage, "Implementing", "the run is back implementing (stage unchanged, correct either way)");

  // Genuinely-parked escalation: the SAME status, but its `feature-escalation` user task is OPEN → ⚠.
  addRun(db, "o/r#parked", { status: "escalated" });
  openUserTask(db, "o/r#parked", "feature-escalation");
  assertEquals(projection(db, "o/r#parked").attention, "⚠", "an OPEN escalation task shows ⚠");

  // Answering it (deleting the row — what `pollUserTasks` does) clears the badge with status untouched.
  db.prepare("DELETE FROM user_tasks WHERE subject_key = ?").run("o/r#parked");
  assertEquals(projection(db, "o/r#parked").attention, null, "closing the task clears ⚠ though status is still 'escalated'");

  // Symmetric operator/blocked wait: 'blocked' glyph IFF an open `feature-blocked` task exists.
  addRun(db, "o/r#stuck", { status: "awaiting_operator", stored: { attention: "blocked" } });
  assertEquals(projection(db, "o/r#stuck").attention, null, "no open feature-blocked task → no glyph despite awaiting_operator");
  openUserTask(db, "o/r#stuck", "feature-blocked");
  assertEquals(projection(db, "o/r#stuck").attention, "blocked", "an OPEN feature-blocked task shows the blocked glyph");
});

test("RED/GREEN GUARD: a RAW-datasource feature_runs.status write (the instanceTracking reconciler bypass) leaves the projection CORRECT (stage=Done, terminal stage_state, attention=null, Dismiss renderable, still Active)", () => {
  // Reproduce the framework `instanceTracking` reconciler class of bug: on a terminated (cancelled)
  // process instance it writes `{status:"abandoned"}` to `feature_runs` through the RAW datasource,
  // bypassing the (now retired) projecting `featureRuns` gateway. Because the projection is a VIEW over
  // `status`, the read model stays correct with no write-path for any writer to leave it stale.
  const db = viewDb();
  addRun(db, "o/r#kill", {
    status: "running",
    stored: { stage: "Implementing", stage_state: undefined, attention: undefined, list_bucket: "active" },
  });
  assertEquals(projection(db, "o/r#kill").stage, "Implementing", "precondition: live run renders Implementing");

  db.prepare("UPDATE feature_runs SET status = 'abandoned' WHERE feature_key = ?").run("o/r#kill");

  const row = projection(db, "o/r#kill");
  const oracle = deriveStage({ status: "abandoned", pr_key: null, converge: 0, auto_merge: 0 });
  assertEquals(row.stage, "Done", "an abandoned run is Done, not wedged at Implementing");
  assertEquals(row.stage, oracle.stage);
  assertEquals(row.stage_state, "failed", "abandoned renders a terminal FAILED state (was frozen NULL)");
  assertEquals(row.stage_state, oracle.state);
  assertEquals(row.attention, null, "the stale ⚠ badge is gone");
  assertEquals(row.attention, oracle.attention);
  assert(row.stage_state != null, "the run is terminal (stage_state is non-null)");
  assertEquals(row.ack_open, 1, "Dismiss is renderable (ack_open=1) so the run can be ticked off");
  assertEquals(row.list_bucket, "active", "a just-cancelled run sits in Active until dismissed");
  assertEquals(row.list_bucket, deriveListBucket("abandoned", null));
});

test("RED/GREEN #503: a DERIVE-ONLY terminated run (base status frozen at 'running', derived_status='abandoned') renders Done/failed, not wedged 'Implementing'", () => {
  // ADR-0065 (urban 0.81.0): cancel/terminate is DERIVE-ONLY — the reconciler feeds urban's projection
  // and `feature_runs__tracking.derived_status` recomputes `abandoned` on READ; it does NOT write the
  // terminal onto the base `feature_runs.status` column. So the base row stays frozen at its last
  // transient (`running`) while the run is really terminated. Before 080 the read model classified off
  // the frozen base `status` and rendered the dead run "Implementing" on the Feature history grid
  // forever (the #503 phantom). 080 reads the terminal-folded `derived_status`, so it renders Done/
  // failed with no worker write.
  const db = viewDb();
  // Seed a run whose engine instance was terminated out-of-band: base status still `running`, but the
  // derive edge reports `abandoned` (modelled via the feature_runs__tracking stand-in's override).
  addRun(db, "o/r#term", {
    status: "running",
    stored: { stage: "Implementing", stage_state: undefined, attention: "⚠", list_bucket: "active" },
  });
  assertEquals(projection(db, "o/r#term").stage, "Implementing", "precondition: the live transient renders Implementing");

  db.prepare("UPDATE feature_runs SET derived_status_override = 'abandoned' WHERE feature_key = ?").run("o/r#term");

  const row = projection(db, "o/r#term");
  const oracle = deriveStage({ status: "abandoned", pr_key: null, converge: 0, auto_merge: 0 });
  assertEquals(row.stage, "Done", "a derive-only terminated run is Done, not wedged at Implementing (the #503 phantom)");
  assertEquals(row.stage, oracle.stage);
  assertEquals(row.stage_state, "failed", "the derived terminal renders a FAILED state (was frozen NULL/Implementing)");
  assertEquals(row.stage_state, oracle.state);
  assertEquals(row.attention, null, "the stale ⚠ badge is gone once the run is terminated");
  assertEquals(row.list_bucket, "active", "a just-cancelled run sits in Active until dismissed");
  assertEquals(row.ack_open, 1, "the derive-only terminated run is dismissable (ack_open=1) though base status is frozen non-terminal");
});

test("#1336: agent_sla shows the implement budget beside the global one (and only the global when none)", () => {
  const db = viewDb();
  for (const k of ["o/r#1", "o/r#2"]) {
    db.prepare("INSERT INTO feature_runs (feature_key, status) VALUES (?, 'running')").run(k);
  }
  db.prepare("INSERT INTO run_agent_sla VALUES ('o/r#1', 'PT2H', 'default', 'now', 'PT3H', 'type:senior:feature')").run();
  db.prepare("INSERT INTO run_agent_sla (subject_key, timeout, source, updated_at) VALUES ('o/r#2', 'PT4H', 'explicit', 'now')").run();
  const sla = (k: string) => (db.prepare("SELECT agent_sla FROM feature_read_model WHERE feature_key = ?").get(k) as { agent_sla: string }).agent_sla;
  assertEquals(sla("o/r#1"), "PT2H (default); implement: PT3H (type:senior:feature)");
  assertEquals(sla("o/r#2"), "PT4H (explicit)");
});

test("the Feature page binds the derived feature_read_model VIEW (not the raw feature_runs table)", () => {
  // `feature.page.json`'s runs grid is the ONLY thing making the UI consume the derived projection.
  const page = PAGE("feature.page.json");
  const runs = (page.nodes ?? []).find((n: { id: string }) => n.id === "feature-runs");
  assert(runs, "feature page must keep the Feature runs grid");
  assertEquals(runs.props.data.table, "feature_read_model");
});

// ── issue #995: operator-cancel fold ───────────────────────────────────────────────────────────────

test("issue #995 — feature: an operator-cancelled run (terminated + COMMITTED run_cancellations row) reads `cancelled` with who/when/why; an uncommitted row or a plain out-of-band terminate stays `abandoned`", () => {
  const db = viewDb();
  const seed = (key: string, pk: string) =>
    db.prepare("INSERT INTO feature_runs (feature_key, process_key, status, derived_status_override) VALUES (?, ?, ?, 'abandoned')").run(key, pk, "running");
  seed("k-cancel", "pk-cancel");
  seed("k-prov", "pk-prov");
  seed("k-oob", "pk-oob");
  const cx = db.prepare("INSERT INTO run_cancellations (process_key, run_table, cancelled_by, cancel_reason, cancelled_at, committed) VALUES (?, 'feature_runs', 'jwulf', ?, '2026-12-01T00:00:00Z', ?)");
  cx.run("pk-cancel", "superseded", 1);
  cx.run("pk-prov", "provisional", 0);
  const row = (key: string) =>
    db.prepare("SELECT status, stage_state, cancelled_by, cancelled_at, cancel_reason FROM feature_read_model WHERE feature_key = ?").get(key) as Record<string, unknown>;
  // A committed cancel is a deliberate stop: NEUTRAL pipeline state (null), never failure styling.
  assertEquals({ ...row("k-cancel") }, { status: "cancelled", stage_state: null, cancelled_by: "jwulf", cancelled_at: "2026-12-01T00:00:00Z", cancel_reason: "superseded" });
  assertEquals({ ...row("k-prov") }, { status: "abandoned", stage_state: "failed", cancelled_by: null, cancelled_at: null, cancel_reason: null });
  assertEquals({ ...row("k-oob") }, { status: "abandoned", stage_state: "failed", cancelled_by: null, cancelled_at: null, cancel_reason: null });
  db.close();
});
