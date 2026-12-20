// Issue #1679: the readiness auto-acknowledge (issue #1637, app/readinessAutoAck.ts) driven against the
// REAL testkit engine instead of mocked engine reads/commands. The app boots with `bootPreMigrated`, a
// `feature` run stalls on its readiness preflight until it opens a real `readiness-escalation-pf` user
// task, and the steward's acknowledge path then resolves the task's probe through the engine's scope
// chain, completes it through the attributed door, and — when the completion response is lost —
// recovers through `reconcileReadinessAutoAcks` reading the engine's real task state.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { EngineClient } from "@nanobpm/urban";
import type { TestApp } from "@nanobpm/urban-testkit";
import { assert, assertEquals } from "#test-assert";
import { bootPreMigrated } from "#test-boot";
import { taskCompletions } from "./agentCompletion.ts";
import { escalationAutoResolutions } from "./escalationSteward.ts";
import { autoAcknowledgeClearedReadiness, hasSelfRecheckLoop, readEscalatedProbe, reconcileReadinessAutoAcks } from "./readinessAutoAck.ts";
import { READINESS_ESCALATION_PF_ELEMENT, type UserTaskRow } from "./userTasks.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const FEATURE = "octo/cat#1679";
const PROBE = { kind: "command", target: "upstream-landed", onTimeout: "escalate" };

async function withEscalation(fn: (app: TestApp, row: UserTaskRow) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "nwf-readiness-autoack-engine-"));
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    app.mockWorker("pr.readiness-probe").completeWith({ ready: false });
    const started = await app.engine.createInstance({
      processDefinitionId: "feature",
      awaitCompletion: false,
      variables: {
        featureKey: FEATURE,
        readinessProbes: [PROBE],
        probeTimeout: "PT1M",
        probePollEvery: "PT6H",
        gateKey: `feature-readiness:${FEATURE}`,
        resolvedArtifacts: null,
        escalationAssignee: null,
      },
    });
    const pik = String(started.processInstanceKey);
    await app.engine.advanceTime(2 * 60_000);
    const open = (await app.engine.openUserTasks()).filter((t) => t.elementId === READINESS_ESCALATION_PF_ELEMENT);
    assertEquals(open.length, 1, "the stalled probe opened a real readiness escalation");
    const ts = new Date(Date.now() - 60 * 60_000).toISOString();
    await app.db.table("user_tasks", "user_task_key").insert({
      user_task_key: open[0].userTaskKey, element_id: READINESS_ESCALATION_PF_ELEMENT, kind_label: "Readiness",
      subject_type: "feature", subject_key: FEATURE, subject_title: "t", subject_url: "u", question: "q",
      process_key: pik, form_key: "readiness-escalation", created_at: ts, updated_at: ts,
    });
    const [row] = await app.db.open().query<UserTaskRow>(`SELECT * FROM "user_tasks" WHERE "user_task_key" = ?`, [open[0].userTaskKey]);
    await fn(app, row);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function isOpen(app: TestApp, key: string): Promise<boolean> {
  return (await app.engine.openUserTasks()).some((t) => t.userTaskKey === key);
}

const ready = () => Promise.resolve({ ready: true, detail: "upstream landed" });

test("#1679: the real engine resolves the escalated probe and the self-recheck loop for a real readiness-escalation-pf task", async () => {
  await withEscalation(async (app, row) => {
    const probe = await readEscalatedProbe(app.engine, row, () => Promise.resolve(undefined));
    assert(probe !== null && typeof probe === "object" && "target" in probe, "the probe is read through the task's scope chain");
    assertEquals(probe.target, PROBE.target);
    // The current feature definition re-checks its own probe while escalated (issue #1431): the steward stays out.
    assertEquals(await hasSelfRecheckLoop(app.engine, row), true);
    const out = await autoAcknowledgeClearedReadiness(
      { data: app.db, engine: app.engine, readProbe: (r) => readEscalatedProbe(app.engine, r, () => Promise.resolve(undefined)), runProbe: ready, selfRechecks: (r) => hasSelfRecheckLoop(app.engine, r) },
      [row],
      "TICK-1",
    );
    assertEquals(out.map((o) => o.outcome), ["self-rechecking"]);
    assertEquals(await isOpen(app, row.user_task_key), true);
  });
});

test("#1679: a passing probe acknowledges the real task through the claim fence and the attributed door", async () => {
  await withEscalation(async (app, row) => {
    const out = await autoAcknowledgeClearedReadiness(
      { data: app.db, engine: app.engine, readProbe: (r) => readEscalatedProbe(app.engine, r, () => Promise.resolve(undefined)), runProbe: ready, selfRechecks: () => Promise.resolve(false) },
      [row],
      "TICK-1",
    );
    assertEquals(out.map((o) => o.outcome), ["acknowledged"]);
    await app.engine.drain();
    assertEquals(await isOpen(app, row.user_task_key), false, "the engine completed the escalation");
    assertEquals((await escalationAutoResolutions(app.db).find({ user_task_key: row.user_task_key })).map((r) => r.outcome), ["resolved"]);
    assertEquals((await taskCompletions(app.db).find({ user_task_key: row.user_task_key })).map((c) => c.actor_id), ["escalation-steward:TICK-1"]);
  });
});

/** The real engine, but `completeUserTask` loses its response — after (`applied`) or before it lands. */
function lossy(engine: EngineClient, applied: boolean): EngineClient {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      if (prop === "completeUserTask") {
        return async (...args: Parameters<EngineClient["completeUserTask"]>) => {
          if (applied) await target.completeUserTask(...args);
          throw new Error("socket hang up");
        };
      }
      const v: unknown = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

test("#1679: an ambiguous completion that DID land is finalised by the next tick's reconcile from the real engine state", async () => {
  await withEscalation(async (app, row) => {
    const out = await autoAcknowledgeClearedReadiness(
      { data: app.db, engine: lossy(app.engine, true), readProbe: () => Promise.resolve(PROBE), runProbe: ready, selfRechecks: () => Promise.resolve(false) },
      [row],
      "TICK-1",
    );
    assertEquals(out.map((o) => o.outcome), ["fenced"]);
    await app.engine.drain();
    assertEquals(await isOpen(app, row.user_task_key), false, "the completion landed despite the lost response");
    assertEquals((await escalationAutoResolutions(app.db).find({ user_task_key: row.user_task_key })).map((r) => r.outcome), ["claimed"]);
    assertEquals(await reconcileReadinessAutoAcks(app.db, app.engine), 1);
    assertEquals((await escalationAutoResolutions(app.db).find({ user_task_key: row.user_task_key })).map((r) => r.outcome), ["resolved"]);
    assertEquals((await taskCompletions(app.db).find({ user_task_key: row.user_task_key })).map((c) => c.actor_id), ["escalation-steward:TICK-1"]);
  });
});

test("#1679: an ambiguous completion that never landed is re-driven from the ledger against the real engine", async () => {
  await withEscalation(async (app, row) => {
    const out = await autoAcknowledgeClearedReadiness(
      { data: app.db, engine: lossy(app.engine, false), readProbe: () => Promise.resolve(PROBE), runProbe: ready, selfRechecks: () => Promise.resolve(false) },
      [row],
      "TICK-1",
    );
    assertEquals(out.map((o) => o.outcome), ["fenced"]);
    assertEquals(await isOpen(app, row.user_task_key), true, "the task is still open in the engine");
    assertEquals(await reconcileReadinessAutoAcks(app.db, app.engine), 1);
    await app.engine.drain();
    assertEquals(await isOpen(app, row.user_task_key), false, "reconcile re-drove the acknowledgement");
    assertEquals((await escalationAutoResolutions(app.db).find({ user_task_key: row.user_task_key })).map((r) => r.outcome), ["resolved"]);
  });
});
