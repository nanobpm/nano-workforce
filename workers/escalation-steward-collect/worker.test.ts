// Unit coverage for the pr.escalation-steward-collect worker (issue #889) — the steward tick's first
// step. Drives the handler against the real data layer + a searchProcessInstances stub and asserts:
//   • only OPTED-IN, past-min-age, answerable, unclaimed escalations are collected + claimed;
//   • an escalation on non-opted-in work is NEVER collected (the core safety invariant);
//   • the overlap guard: a still-ACTIVE prior steward instance makes the tick a no-op.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { DataLayer } from "@nanobpm/urban";
import { bootPreMigrated } from "#test-boot";
import { escalationAutoResolutions } from "../../app/escalationSteward.ts";
import { assessmentQuestion } from "../../app/humanAssessment.ts";
import handler, { __setCapReconcileDepsForTest, hasSubmittedReviewOf, latestSubmittedReview } from "./worker.ts";

const APP_ROOT = resolve(import.meta.dirname, "..", "..");

/** A user task's EFFECTIVE variable rows (one per name, nearest scope wins), keyed by user task key and
 *  served by the stub's `searchVariables({ userTaskKey })` like the engine's effective-variables search. */
const engineVars: Record<string, { name: string; value: string; scopeKey: string }[]> = {};

async function withApp(
  fn: (data: DataLayer, run: (vars?: Record<string, unknown>, activeSteward?: string[]) => Promise<{ eligibleCount: number; claimed: string[]; skippedOverlap: boolean }>) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "nwf-steward-col-"));
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    const run = async (vars: Record<string, unknown> = {}, activeSteward: string[] = []) => {
      const engine = {
        searchProcessInstances: (filter?: { processDefinitionId?: string; state?: string }) => {
          // Report the listed keys as ACTIVE steward instances (the overlap probe).
          const list = filter?.processDefinitionId === "escalation-steward"
            ? activeSteward.map((k) => ({ processInstanceKey: k, state: "ACTIVE" }))
            : [];
          return Promise.resolve(list);
        },
        // Only the effective (per-user-task) search is served: a process-wide read would see retained
        // task-local and sibling scopes, so the reader must never fall back to it (#1638 review).
        searchVariables: (filter: { userTaskKey?: string; name: string }) =>
          Promise.resolve(filter.userTaskKey ? (engineVars[filter.userTaskKey] ?? []).filter((r) => r.name === filter.name) : []),
      };
      const job = { jobKey: "J-1", processInstanceKey: "PI-THIS", variables: vars };
      return (await handler(job as never, { data: app.db, engine: engine as never, log: { info: () => {}, warn: () => {}, error: () => {} } } as never)) as {
        eligibleCount: number;
        claimed: string[];
        skippedOverlap: boolean;
      };
    };
    await fn(app.db, run);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Seed an open user_tasks row + its owning subject (with the given opt-in flag). */
async function seedEscalation(
  data: DataLayer,
  opts: { userTaskKey: string; processKey: string; optedIn: boolean; elementId?: string; ageMinutes?: number; subjectKey?: string; formKey?: string; question?: string },
): Promise<void> {
  const ts = new Date().toISOString();
  const created = new Date(Date.now() - (opts.ageMinutes ?? 10) * 60 * 1000).toISOString();
  await data.table("pull_requests", "pr_key").insert({
    pr_key: opts.subjectKey ?? "o/r#1", repo: "o/r", number: 1, url: "u", status: "converging", current_round: 0,
    process_key: opts.processKey, auto_resolve_escalations: opts.optedIn ? 1 : 0, created_at: ts, updated_at: ts,
  });
  await data.table("user_tasks", "user_task_key").insert({
    user_task_key: opts.userTaskKey, element_id: opts.elementId ?? "wait-answer", kind_label: "PR review",
    subject_type: "pr", subject_key: opts.subjectKey ?? "o/r#1", subject_title: "t", subject_url: "u",
    question: opts.question ?? "q", process_key: opts.processKey, form_key: opts.formKey ?? "pr-escalation", created_at: created, updated_at: ts,
  });
}

test("collect worker: collects + claims an opted-in, past-min-age, answerable escalation", async () => {
  await withApp(async (data, run) => {
    await seedEscalation(data, { userTaskKey: "UT-1", processKey: "PI-PR", optedIn: true });
    const out = await run();
    assertEquals(out.skippedOverlap, false);
    assertEquals(out.eligibleCount, 1);
    assertEquals(out.claimed.length, 1);
    // The claim is recorded (a `claimed` placeholder row) so a racing tick is fenced out.
    const rows = await escalationAutoResolutions(data).find({ user_task_key: "UT-1" });
    assertEquals(rows.length, 1);
    assertEquals(rows[0].outcome, "claimed");
  });
});

test("collect worker: an escalation on NON-opted-in work is never collected (safety invariant)", async () => {
  await withApp(async (data, run) => {
    await seedEscalation(data, { userTaskKey: "UT-1", processKey: "PI-PR", optedIn: false });
    const out = await run();
    assertEquals(out.eligibleCount, 0, "non-opted-in work is never touched");
    assertEquals(out.claimed.length, 0);
    const rows = await escalationAutoResolutions(data).all();
    assertEquals(rows.length, 0, "no claim row is written");
  });
});

test("collect worker: a human-only kind (merge-approval) is never collected even when opted in", async () => {
  await withApp(async (data, run) => {
    await seedEscalation(data, { userTaskKey: "UT-1", processKey: "PI-PR", optedIn: true, elementId: "merge-approval" });
    const out = await run();
    assertEquals(out.eligibleCount, 0, "a human-only kind is never steward-collected");
  });
});

test("collect worker: a delivery-human CREDENTIAL/manual task is never collected even when opted in", async () => {
  // A dynamic delivery-human task whose resolved form is the manual OTP/OIDC credential publish form
  // must fail closed — the agent completer does NOT validate dynamic delivery-human forms, so a
  // mis-prompted steward could otherwise blind-complete a credential task (issue #889 review).
  for (const formKey of ["delivery-human-publish", "delivery-human-ack", "no-such-form"]) {
    await withApp(async (data, run) => {
      await seedEscalation(data, { userTaskKey: "UT-DG", processKey: "PI-PR", optedIn: true, elementId: "delivery-human-task__publish", formKey });
      const out = await run();
      assertEquals(out.eligibleCount, 0, `delivery-human + ${formKey} is never steward-collected`);
      assertEquals((await escalationAutoResolutions(data).all()).length, 0, "no claim row is written");
    });
  }
});

test("collect worker: a delivery-human task on a steward-safe form IS collected when opted in", async () => {
  await withApp(async (data, run) => {
    await seedEscalation(data, { userTaskKey: "UT-DG", processKey: "PI-PR", optedIn: true, elementId: "delivery-human-task__step", formKey: "delivery-human-generic" });
    const out = await run();
    assertEquals(out.eligibleCount, 1, "delivery-human + generic (typed-value) form is steward-answerable");
  });
});

test("collect worker: a too-fresh escalation (under min age) is left for a human already answering", async () => {
  await withApp(async (data, run) => {
    await seedEscalation(data, { userTaskKey: "UT-1", processKey: "PI-PR", optedIn: true, ageMinutes: 0 });
    const out = await run({ minAgeMs: 300_000 });
    assertEquals(out.eligibleCount, 0, "a just-opened escalation is not yet eligible");
  });
});

test("collect worker: an explicit process-key opt-OUT is trusted, never overridden by a colliding opted-in subject key in another table", async () => {
  await withApp(async (data, run) => {
    // The PR's OWN run opted OUT (auto_resolve=0). Its escalation parks with process_key=PI-PR,
    // subject_type="pr", subject_key="o/r#1".
    await seedEscalation(data, { userTaskKey: "UT-1", processKey: "PI-PR", optedIn: false });
    // A DIFFERENT subject table has a row whose run_key COLLIDES with the PR's subject_key but opted IN.
    const ts = new Date().toISOString();
    await data.table("delivery_graph_runs", "run_key").insert({
      run_key: "o/r#1", process_key: "PI-DELIVERY", digest: "d", status: "running",
      auto_resolve_escalations: 1, created_at: ts, updated_at: ts,
    });
    const out = await run();
    // Old bug: the un-scoped subject fallback matched the colliding delivery row (opted in) and OR-ed
    // PAST the PR's explicit opt-OUT, collecting a task the PR owner opted OUT of. Fix: a direct opt-OUT
    // is trusted (only an ABSENT direct lookup falls back) AND the fallback is compound-keyed by
    // subject_type, so a cross-table key collision can never make a non-opted-in task eligible.
    assertEquals(out.eligibleCount, 0, "an explicit opt-OUT is never overridden by a colliding opted-in subject key");
    assertEquals(out.claimed.length, 0);
    const rows = await escalationAutoResolutions(data).all();
    assertEquals(rows.length, 0, "no claim row is written for an opted-out subject");
  });
});

test("collect worker: the overlap guard makes a tick a no-op while a prior steward run is ACTIVE", async () => {
  await withApp(async (data, run) => {
    await seedEscalation(data, { userTaskKey: "UT-1", processKey: "PI-PR", optedIn: true });
    const out = await run({}, ["PI-PRIOR"]);
    assertEquals(out.skippedOverlap, true, "a still-active prior run skips this tick");
    assertEquals(out.eligibleCount, 0);
    assertEquals(out.claimed.length, 0);
  });
});

test("collect worker: an escalation the steward ALREADY abstained/resolved is never re-claimed (no repeated abstentions)", async () => {
  await withApp(async (data, run) => {
    const { recordResolution } = await import("../../app/escalationSteward.ts");
    await seedEscalation(data, { userTaskKey: "UT-1", processKey: "PI-PR", optedIn: true });
    // First tick claims + abstains (the task stays OPEN — an abstention does not complete it).
    const first = await run({});
    assertEquals(first.claimed.length, 1, "the first tick claims the eligible escalation");
    await recordResolution(data, "UT-1", { outcome: "abstained", rationale: "unclear — needs a human" });
    // The NEXT tick must NOT re-claim the same `user_task_key`: the partial claim fence no longer
    // covers the finalised row, so without the final-record exclusion the steward would abstain the
    // same open task every tick forever (issue #889 review).
    const second = await run({});
    assertEquals(second.claimed.length, 0, "an already-abstained task is never re-claimed");
    assertEquals(second.eligibleCount, 0);
    const rows = await escalationAutoResolutions(data).find({ user_task_key: "UT-1" });
    assertEquals(rows.length, 1, "exactly ONE durable row — no repeated abstention records");
    assertEquals(rows[0].outcome, "abstained");
  });
});

test("collect worker: an opted-in closer-look gate is claimed with its round context (#1358)", async () => {
  await withApp(async (data, run) => {
    const question = assessmentQuestion({ repo: "o/r", prNumber: 1, head: "68de21c0aa", verdict: "naming nit" });
    await seedEscalation(data, { userTaskKey: "UT-CL", processKey: "PI-PR", optedIn: true, question });
    const out = await run();
    assertEquals(out.claimed.length, 1);
    const claim: unknown = JSON.parse(out.claimed[0]);
    const cl = typeof claim === "object" && claim !== null && "closerLook" in claim ? claim.closerLook : null;
    assertEquals(cl, { head: "68de21c0aa", round: 1, maxRounds: 3, capReached: false });
  });
});

test("collect worker: a closer-look gate on NON-opted-in work stays human-only (#1358)", async () => {
  await withApp(async (data, run) => {
    const question = assessmentQuestion({ repo: "o/r", prNumber: 1, head: "68de21c0aa", verdict: "naming nit" });
    await seedEscalation(data, { userTaskKey: "UT-CL", processKey: "PI-PR", optedIn: false, question });
    assertEquals((await run()).claimed.length, 0);
  });
});

test("collect worker: emits the gh repo scope for every claimed subject (issue #1660)", async () => {
  await withApp(async (data, run) => {
    await seedEscalation(data, { userTaskKey: "UT-A", processKey: "PI-A", optedIn: true, subjectKey: "o/r#1" });
    await seedEscalation(data, { userTaskKey: "UT-B", processKey: "PI-B", optedIn: true, subjectKey: "o/s#2" });
    const out = (await run()) as Record<string, unknown>;
    assertEquals(out.eligibleCount, 2);
    assertEquals(out["io.nanobpm.agentTask"], { task: { repos: ["https://github.com/o/r", "https://github.com/o/s"] } });
  });
});

test("collect worker: no gh scope on an empty tick (issue #1660)", async () => {
  await withApp(async (_data, run) => {
    const out = (await run()) as Record<string, unknown>;
    assertEquals(out.eligibleCount, 0);
    assertEquals("io.nanobpm.agentTask" in out, false);
  });
});

// ── Issue #1637: readiness auto-acknowledge ──────────────────────────────────────────────────────

async function withReadinessApp(
  probeReady: boolean | "fail-open",
  fn: (data: DataLayer, completed: { key: string; vars: Record<string, unknown> }[], out: { eligibleCount: number }) => Promise<void>,
  opts: {
    optedIn?: boolean;
    beforeTick?: (data: DataLayer) => Promise<void>;
    engineExtra?: (data: DataLayer) => Record<string, unknown>;
    selfRechecks?: () => Promise<boolean>;
    onProbe?: () => void;
  } = {},
): Promise<void> {
  const { __setReadinessAutoAckDepsForTest } = await import("./worker.ts");
  const dir = mkdtempSync(join(tmpdir(), "nwf-steward-rd-"));
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  const completed: { key: string; vars: Record<string, unknown> }[] = [];
  __setReadinessAutoAckDepsForTest({
    readProbe: () => Promise.resolve({ kind: "issue", target: "o/up#7" }),
    selfRechecks: opts.selfRechecks,
    runProbe: () => {
      opts.onProbe?.();
      return Promise.resolve(
        probeReady === "fail-open"
          ? { ready: true, failOpen: true, detail: "dependency o/up#7: unreadable (HTTP 404) (fail open)" }
          : { ready: probeReady, detail: probeReady ? "o/up#7 closed" : "o/up#7 open (not ready)" },
      );
    },
  });
  try {
    await seedEscalation(app.db, {
      userTaskKey: "UT-RD", processKey: "PI-F", optedIn: opts.optedIn ?? true,
      elementId: "readiness-escalation-pf", formKey: "readiness-escalation",
    });
    const engine = {
      searchProcessInstances: () => Promise.resolve([]),
      completeUserTask: (key: string, vars: Record<string, unknown>) => {
        completed.push({ key, vars });
        return Promise.resolve();
      },
      ...opts.engineExtra?.(app.db),
    };
    await opts.beforeTick?.(app.db);
    const job = { jobKey: "J-1", processInstanceKey: "PI-THIS", variables: {} };
    const out = (await handler(job as never, { data: app.db, engine: engine as never, log: { info: () => {}, warn: () => {}, error: () => {} } } as never)) as {
      eligibleCount: number;
    };
    await fn(app.db, completed, out);
  } finally {
    __setReadinessAutoAckDepsForTest(undefined);
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("collect worker: a readiness escalation whose probe now passes is acknowledged and recorded in one tick", async () => {
  await withReadinessApp(true, async (data, completed, out) => {
    assertEquals(completed.length, 1);
    assertEquals(completed[0].key, "UT-RD");
    assertEquals(completed[0].vars.resolution, "acknowledge");
    // Never handed to the agent.
    assertEquals(out.eligibleCount, 0);
    const rows = await escalationAutoResolutions(data).find({ user_task_key: "UT-RD" });
    assertEquals(rows.length, 1);
    assertEquals(rows[0].outcome, "resolved");
    assertEquals(rows[0].selected_option, "acknowledge");
    // The claim-time options snapshot survives finalisation (review r4990850311).
    assertEquals(rows[0].options != null && rows[0].options.includes("acknowledge"), true);
  });
});

test("collect worker: an unreadable dependency (fail-open probe) is never auto-acknowledged (fail closed)", async () => {
  await withReadinessApp("fail-open", async (data, completed) => {
    assertEquals(completed.length, 0);
    assertEquals((await escalationAutoResolutions(data).find({ user_task_key: "UT-RD" })).length, 0);
  });
});

test("collect worker: a readiness escalation whose probe still fails is left untouched", async () => {
  await withReadinessApp(false, async (data, completed, out) => {
    assertEquals(completed.length, 0);
    assertEquals(out.eligibleCount, 0);
    assertEquals((await escalationAutoResolutions(data).find({ user_task_key: "UT-RD" })).length, 0);
  });
});

// Issue #1431 review: a run on a definition that re-checks its own probe while escalated is left to the
// process — no duplicate steward probe, no acknowledgement racing the process's own auto-cancellation.
test("collect worker: a readiness escalation whose run self-rechecks (#1431) is neither probed nor acknowledged", async () => {
  let probes = 0;
  await withReadinessApp(true, async (data, completed) => {
    assertEquals(probes, 0, "no duplicate external probe");
    assertEquals(completed.length, 0);
    assertEquals((await escalationAutoResolutions(data).find({ user_task_key: "UT-RD" })).length, 0);
  }, { selfRechecks: () => Promise.resolve(true), onProbe: () => probes++ });
});

test("collect worker: a self-recheck lookup failure skips the task this tick (no probe, no ack)", async () => {
  let probes = 0;
  await withReadinessApp(true, async (_data, completed) => {
    assertEquals(probes, 0);
    assertEquals(completed.length, 0);
  }, { selfRechecks: () => Promise.reject(new Error("engine down")), onProbe: () => probes++ });
});

test("collect worker: a run pinned to a pre-#1431 definition (no self-recheck loop) is still auto-acknowledged", async () => {
  await withReadinessApp(true, async (_data, completed) => {
    assertEquals(completed.length, 1);
    assertEquals(completed[0].vars.resolution, "acknowledge");
  }, { selfRechecks: () => Promise.resolve(false) });
});

test("collect worker: a readiness escalation on non-opted-in work is never auto-acknowledged", async () => {
  await withReadinessApp(true, async (_data, completed) => {
    assertEquals(completed.length, 0);
  }, { optedIn: false });
});

test("reconcileReadinessAutoAcks: finalises only on positive engine completion + matching steward attribution; keeps inconclusive claims", async () => {
  const { reconcileReadinessAutoAcks } = await import("../../app/readinessAutoAck.ts");
  const { taskCompletions } = await import("../../app/agentCompletion.ts");
  await withReadinessApp(false, async (data) => {
    const claim = (key: string) => ({
      user_task_key: key, escalation_kind: null, element_id: "readiness-escalation-pf", subject_type: null, subject_key: null,
      subject_url: null, process_instance_key: "PI-F", question: null, options: JSON.stringify(["acknowledge", "abandon"]),
      outcome: "claimed" as const, submitted_variables: JSON.stringify({ resolution: "acknowledge" }), selected_option: "acknowledge",
      rationale: "r", evidence: "o/up#7 closed", steward_instance_key: "OLD", agent_job_key: null, worker: "escalation-steward-collect",
      model: null, created_at: "2026-12-20T00:00:00Z", review_state: "pending" as const, reviewed_by: null, reviewed_at: null,
      review_note: null, claimed_by: "OLD", claimed_until: "2099-01-01T00:00:00Z",
    });
    const ledger = (key: string, actorId = "escalation-steward:OLD") =>
      taskCompletions(data).insert({
        user_task_key: key, process_instance_key: "PI-F", element_id: "readiness-escalation-pf", actor_kind: "agent",
        actor_id: actorId, variables_json: "{}", reversible: 1, auto_applied: 0, source_adjudication_id: null, reverted: 0,
        reverted_by: null, reverted_note: null, reverted_at: null, created_at: "2026-12-20T00:00:00Z",
      });
    // DONE: completed in the engine (even though a stale inbox might still list it) → finalised.
    // STALE: ledger row but engine reports neither terminal state yet → claim + intent kept.
    // CANCELED: ledger row written, then the run was canceled → released, never `resolved`.
    // NOLEDGER: completion never attempted → released.
    // OTHER: completed by a DIFFERENT steward run → not ours → released.
    for (const k of ["UT-DONE", "UT-STALE", "UT-CANCELED", "UT-NOLEDGER", "UT-OTHER"]) await escalationAutoResolutions(data).insert(claim(k));
    await ledger("UT-DONE");
    await ledger("UT-STALE");
    await ledger("UT-CANCELED");
    await ledger("UT-OTHER", "escalation-steward:SOMEONE-ELSE");
    const engine = {
      searchUserTasks: (q: { state: string }) =>
        Promise.resolve(
          q.state === "COMPLETED" ? [{ userTaskKey: "UT-DONE" }, { userTaskKey: "UT-OTHER" }] : q.state === "CANCELED" ? [{ userTaskKey: "UT-CANCELED" }] : [],
        ),
    };
    assertEquals(await reconcileReadinessAutoAcks(data, engine as never), 1);
    const outcome = async (k: string) => (await escalationAutoResolutions(data).find({ user_task_key: k })).map((r) => r.outcome);
    assertEquals(await outcome("UT-DONE"), ["resolved"]);
    const done = await escalationAutoResolutions(data).find({ user_task_key: "UT-DONE" });
    assertEquals(done[0].options, JSON.stringify(["acknowledge", "abandon"]));
    assertEquals(await outcome("UT-STALE"), ["claimed"]);
    const stale = await escalationAutoResolutions(data).find({ user_task_key: "UT-STALE" });
    assertEquals(stale[0].submitted_variables, JSON.stringify({ resolution: "acknowledge" }));
    assertEquals(await outcome("UT-CANCELED"), []);
    // The canceled task's unapplied steward ledger row is dropped too (review r4991147741).
    assertEquals((await taskCompletions(data).find({ user_task_key: "UT-CANCELED" })).length, 0);
    assertEquals(await outcome("UT-NOLEDGER"), []);
    assertEquals(await outcome("UT-OTHER"), []);

    // An engine read failure is inconclusive: the claim is kept, nothing finalised.
    const broken = { searchUserTasks: () => Promise.reject(new Error("engine down")) };
    assertEquals(await reconcileReadinessAutoAcks(data, broken as never), 0);
    assertEquals(await outcome("UT-STALE"), ["claimed"]);
  });
});

test("reconcileReadinessAutoAcks: a crash between the ledger insert and the engine completion re-drives it from the ledger (review r4990971356)", async () => {
  const { reconcileReadinessAutoAcks } = await import("../../app/readinessAutoAck.ts");
  const { taskCompletions } = await import("../../app/agentCompletion.ts");
  await withReadinessApp(false, async (data) => {
    for (const key of ["UT-OPEN", "UT-REDRIVE-FAILS"]) {
      await escalationAutoResolutions(data).insert({
        user_task_key: key, escalation_kind: null, element_id: "readiness-escalation-pf", subject_type: null, subject_key: null,
        subject_url: null, process_instance_key: "PI-F", question: null, options: null, outcome: "claimed",
        submitted_variables: JSON.stringify({ resolution: "acknowledge" }), selected_option: "acknowledge", rationale: "r",
        evidence: "o/up#7 closed", steward_instance_key: "OLD", agent_job_key: null, worker: "escalation-steward-collect", model: null,
        created_at: "2026-12-20T00:00:00Z", review_state: "pending", reviewed_by: null, reviewed_at: null, review_note: null,
        claimed_by: "OLD", claimed_until: "2099-01-01T00:00:00Z",
      });
      await taskCompletions(data).insert({
        user_task_key: key, process_instance_key: "PI-F", element_id: "readiness-escalation-pf", actor_kind: "agent",
        actor_id: "escalation-steward:OLD", variables_json: JSON.stringify({ resolution: "acknowledge" }), reversible: 1, auto_applied: 0,
        source_adjudication_id: null, reverted: 0, reverted_by: null, reverted_note: null, reverted_at: null, created_at: "2026-12-20T00:00:00Z",
      });
    }
    const redriven: { key: string; vars: Record<string, unknown> }[] = [];
    const engine = {
      searchUserTasks: () => Promise.resolve([]),
      openUserTasks: () =>
        Promise.resolve([
          { userTaskKey: "UT-OPEN", elementId: "readiness-escalation-pf", processInstanceKey: "PI-F" },
          { userTaskKey: "UT-REDRIVE-FAILS", elementId: "readiness-escalation-pf", processInstanceKey: "PI-F" },
        ]),
      completeUserTask: (key: string, vars: Record<string, unknown>) => {
        if (key === "UT-REDRIVE-FAILS") return Promise.reject(new Error("engine busy"));
        redriven.push({ key, vars });
        return Promise.resolve();
      },
    };
    assertEquals(await reconcileReadinessAutoAcks(data, engine as never), 1);
    assertEquals(redriven.map((c) => [c.key, c.vars.resolution]), [["UT-OPEN", "acknowledge"]]);
    const outcome = async (k: string) => (await escalationAutoResolutions(data).find({ user_task_key: k })).map((r) => r.outcome);
    assertEquals(await outcome("UT-OPEN"), ["resolved"]);
    // A failed re-drive is inconclusive: the claim and its intent survive for a later tick.
    assertEquals(await outcome("UT-REDRIVE-FAILS"), ["claimed"]);
    // An open-task read failure is inconclusive too.
    const broken = { searchUserTasks: () => Promise.resolve([]), openUserTasks: () => Promise.reject(new Error("down")) };
    assertEquals(await reconcileReadinessAutoAcks(data, broken as never), 0);
    assertEquals(await outcome("UT-REDRIVE-FAILS"), ["claimed"]);
  });
});

test("collect worker: an EXPIRED inconclusive readiness claim keeps its intent and is not re-eligible (review r4990935211)", async () => {
  const { taskCompletions } = await import("../../app/agentCompletion.ts");
  await withReadinessApp(
    true,
    async (data, completed, out) => {
      // The engine cannot confirm completion (the mock has no searchUserTasks) → inconclusive: the
      // expired claim must survive the tick's expiry cleanup and block a re-acknowledge.
      assertEquals(completed.length, 0);
      assertEquals(out.eligibleCount, 0);
      const rows = await escalationAutoResolutions(data).find({ user_task_key: "UT-RD" });
      assertEquals(rows.map((r) => r.outcome), ["claimed"]);
      assertEquals(rows[0].submitted_variables, JSON.stringify({ resolution: "acknowledge" }));
    },
    {
      beforeTick: async (data) => {
        await escalationAutoResolutions(data).insert({
          user_task_key: "UT-RD", escalation_kind: null, element_id: "readiness-escalation-pf", subject_type: null, subject_key: null,
          subject_url: null, process_instance_key: "PI-F", question: null, options: null, outcome: "claimed",
          submitted_variables: JSON.stringify({ resolution: "acknowledge" }), selected_option: "acknowledge", rationale: "r",
          evidence: "o/up#7 closed", steward_instance_key: "OLD", agent_job_key: null, worker: "escalation-steward-collect", model: null,
          created_at: "2026-12-20T00:00:00Z", review_state: "pending", reviewed_by: null, reviewed_at: null, review_note: null,
          claimed_by: "OLD", claimed_until: "2000-01-01T00:00:00Z",
        });
        await taskCompletions(data).insert({
          user_task_key: "UT-RD", process_instance_key: "PI-F", element_id: "readiness-escalation-pf", actor_kind: "agent",
          actor_id: "escalation-steward:OLD", variables_json: "{}", reversible: 1, auto_applied: 0, source_adjudication_id: null,
          reverted: 0, reverted_by: null, reverted_note: null, reverted_at: null, created_at: "2026-12-20T00:00:00Z",
        });
      },
    },
  );
});

test("reconcileReadinessAutoAcks: a human completion after an interrupted steward attempt wins — the steward row is discarded (review r4991017864)", async () => {
  const { reconcileReadinessAutoAcks } = await import("../../app/readinessAutoAck.ts");
  const { taskCompletions } = await import("../../app/agentCompletion.ts");
  await withReadinessApp(false, async (data) => {
    await escalationAutoResolutions(data).insert({
      user_task_key: "UT-HUMAN", escalation_kind: null, element_id: "readiness-escalation-pf", subject_type: null, subject_key: null,
      subject_url: null, process_instance_key: "PI-F", question: null, options: null, outcome: "claimed",
      submitted_variables: JSON.stringify({ resolution: "acknowledge" }), selected_option: "acknowledge", rationale: "r",
      evidence: "o/up#7 closed", steward_instance_key: "OLD", agent_job_key: null, worker: "escalation-steward-collect", model: null,
      created_at: "2026-12-20T00:00:00Z", review_state: "pending", reviewed_by: null, reviewed_at: null, review_note: null,
      claimed_by: "OLD", claimed_until: "2099-01-01T00:00:00Z",
    });
    const base = {
      user_task_key: "UT-HUMAN", process_instance_key: "PI-F", element_id: "readiness-escalation-pf", reversible: 1, auto_applied: 0,
      source_adjudication_id: null, reverted: 0, reverted_by: null, reverted_note: null, reverted_at: null, created_at: "2026-12-20T00:00:00Z",
    };
    await taskCompletions(data).insert({ ...base, actor_kind: "agent", actor_id: "escalation-steward:OLD", variables_json: JSON.stringify({ resolution: "acknowledge" }) });
    await taskCompletions(data).insert({ ...base, actor_kind: "human", actor_id: "operator", variables_json: JSON.stringify({ resolution: "abandon" }) });
    const engine = { searchUserTasks: (q: { state: string }) => Promise.resolve(q.state === "COMPLETED" ? [{ userTaskKey: "UT-HUMAN" }] : []) };
    assertEquals(await reconcileReadinessAutoAcks(data, engine as never), 0);
    assertEquals((await escalationAutoResolutions(data).find({ user_task_key: "UT-HUMAN" })).length, 0);
    const rows = await taskCompletions(data).find({ user_task_key: "UT-HUMAN" });
    assertEquals(rows.map((r) => r.actor_kind), ["human"]);
  });
});

test("reconcileReadinessAutoAcks: a human completion landing DURING the engine read still wins — the ledger is re-read (review r4991061564)", async () => {
  const { reconcileReadinessAutoAcks } = await import("../../app/readinessAutoAck.ts");
  const { taskCompletions } = await import("../../app/agentCompletion.ts");
  await withReadinessApp(false, async (data) => {
    await escalationAutoResolutions(data).insert({
      user_task_key: "UT-RACE", escalation_kind: null, element_id: "readiness-escalation-pf", subject_type: null, subject_key: null,
      subject_url: null, process_instance_key: "PI-F", question: null, options: null, outcome: "claimed",
      submitted_variables: JSON.stringify({ resolution: "acknowledge" }), selected_option: "acknowledge", rationale: "r",
      evidence: "o/up#7 closed", steward_instance_key: "OLD", agent_job_key: null, worker: "escalation-steward-collect", model: null,
      created_at: "2026-12-20T00:00:00Z", review_state: "pending", reviewed_by: null, reviewed_at: null, review_note: null,
      claimed_by: "OLD", claimed_until: "2099-01-01T00:00:00Z",
    });
    const base = {
      user_task_key: "UT-RACE", process_instance_key: "PI-F", element_id: "readiness-escalation-pf", reversible: 1, auto_applied: 0,
      source_adjudication_id: null, reverted: 0, reverted_by: null, reverted_note: null, reverted_at: null, created_at: "2026-12-20T00:00:00Z",
    };
    await taskCompletions(data).insert({ ...base, actor_kind: "agent", actor_id: "escalation-steward:OLD", variables_json: JSON.stringify({ resolution: "acknowledge" }) });
    let raced = false;
    const engine = {
      searchUserTasks: async (q: { state: string }) => {
        if (!raced) {
          raced = true;
          await taskCompletions(data).insert({ ...base, actor_kind: "human", actor_id: "operator", variables_json: JSON.stringify({ resolution: "abandon" }) });
        }
        return q.state === "COMPLETED" ? [{ userTaskKey: "UT-RACE" }] : [];
      },
    };
    assertEquals(await reconcileReadinessAutoAcks(data, engine as never), 0);
    assertEquals((await escalationAutoResolutions(data).find({ user_task_key: "UT-RACE" })).length, 0);
    const rows = await taskCompletions(data).find({ user_task_key: "UT-RACE" });
    assertEquals(rows.map((r) => r.actor_kind), ["human"]);
  });
});

test("collect worker: an ambiguous completion failure keeps the attribution row and the claim; the next reconcile finalises it (review r4991017893)", async () => {
  const { autoAcknowledgeClearedReadiness, reconcileReadinessAutoAcks } = await import("../../app/readinessAutoAck.ts");
  const { taskCompletions } = await import("../../app/agentCompletion.ts");
  await withReadinessApp(false, async (data) => {
    const [row] = await data.open().query<UserTaskRowForTest>(`SELECT * FROM "user_tasks" WHERE "user_task_key" = 'UT-RD'`);
    // The engine APPLIES the completion but the response is lost.
    const engine = {
      completeUserTask: () => Promise.reject(new Error("socket hang up")),
      searchUserTasks: (q: { state: string }) => Promise.resolve(q.state === "COMPLETED" ? [{ userTaskKey: "UT-RD" }] : []),
    };
    const out = await autoAcknowledgeClearedReadiness(
      { data, engine: engine as never, readProbe: () => Promise.resolve({ kind: "issue" }), runProbe: () => Promise.resolve({ ready: true, detail: "closed" }) },
      [row as never],
      "NEW",
    );
    assertEquals(out[0].outcome, "fenced");
    assertEquals((await escalationAutoResolutions(data).find({ user_task_key: "UT-RD" })).map((r) => r.outcome), ["claimed"]);
    const ledger = await taskCompletions(data).find({ user_task_key: "UT-RD" });
    assertEquals(ledger.map((r) => r.actor_id), ["escalation-steward:NEW"]);
    assertEquals(await reconcileReadinessAutoAcks(data, engine as never), 1);
    assertEquals((await escalationAutoResolutions(data).find({ user_task_key: "UT-RD" })).map((r) => r.outcome), ["resolved"]);
  });
});

type UserTaskRowForTest = Record<string, unknown>;

test("reconcileReadinessAutoAcks: an operator revert landing DURING the open-task read is honoured — no replay, claim released (review r4991109090)", async () => {
  const { reconcileReadinessAutoAcks } = await import("../../app/readinessAutoAck.ts");
  const { taskCompletions } = await import("../../app/agentCompletion.ts");
  await withReadinessApp(false, async (data) => {
    await escalationAutoResolutions(data).insert({
      user_task_key: "UT-REVERTED", escalation_kind: null, element_id: "readiness-escalation-pf", subject_type: null, subject_key: null,
      subject_url: null, process_instance_key: "PI-F", question: null, options: null, outcome: "claimed",
      submitted_variables: JSON.stringify({ resolution: "acknowledge" }), selected_option: "acknowledge", rationale: "r",
      evidence: "o/up#7 closed", steward_instance_key: "OLD", agent_job_key: null, worker: "escalation-steward-collect", model: null,
      created_at: "2026-12-20T00:00:00Z", review_state: "pending", reviewed_by: null, reviewed_at: null, review_note: null,
      claimed_by: "OLD", claimed_until: "2099-01-01T00:00:00Z",
    });
    await taskCompletions(data).insert({
      user_task_key: "UT-REVERTED", process_instance_key: "PI-F", element_id: "readiness-escalation-pf", actor_kind: "agent",
      actor_id: "escalation-steward:OLD", variables_json: JSON.stringify({ resolution: "acknowledge" }), reversible: 1, auto_applied: 0,
      source_adjudication_id: null, reverted: 0, reverted_by: null, reverted_note: null, reverted_at: null, created_at: "2026-12-20T00:00:00Z",
    });
    const replayed: string[] = [];
    const engine = {
      searchUserTasks: () => Promise.resolve([]),
      openUserTasks: async () => {
        // The operator reverts the steward's pending completion while the engine read is in flight.
        await data.open().exec(`UPDATE "task_completions" SET "reverted" = 1, "reverted_by" = 'alice', "reverted_at" = ? WHERE "user_task_key" = ?`, [
          "2026-12-20T00:01:00Z",
          "UT-REVERTED",
        ]);
        return [{ userTaskKey: "UT-REVERTED", elementId: "readiness-escalation-pf", processInstanceKey: "PI-F" }];
      },
      completeUserTask: (key: string) => {
        replayed.push(key);
        return Promise.resolve();
      },
    };
    assertEquals(await reconcileReadinessAutoAcks(data, engine as never), 0);
    assertEquals(replayed, []);
    assertEquals((await escalationAutoResolutions(data).find({ user_task_key: "UT-REVERTED" })).length, 0);
  });
});

test("collect worker: a revert during the open-task read is not undone by a fresh acknowledge in the same tick (review r4991147755)", async () => {
  const { taskCompletions } = await import("../../app/agentCompletion.ts");
  await withReadinessApp(
    true,
    async (data, completed) => {
      assertEquals(completed.length, 0);
      assertEquals((await escalationAutoResolutions(data).find({ user_task_key: "UT-RD" })).length, 0);
      const ledger = await taskCompletions(data).find({ user_task_key: "UT-RD" });
      assertEquals(ledger.map((r) => r.reverted), [1]);
    },
    {
      beforeTick: async (data) => {
        await escalationAutoResolutions(data).insert({
          user_task_key: "UT-RD", escalation_kind: null, element_id: "readiness-escalation-pf", subject_type: null, subject_key: null,
          subject_url: null, process_instance_key: "PI-F", question: null, options: null, outcome: "claimed",
          submitted_variables: JSON.stringify({ resolution: "acknowledge" }), selected_option: "acknowledge", rationale: "r",
          evidence: "o/up#7 closed", steward_instance_key: "OLD", agent_job_key: null, worker: "escalation-steward-collect", model: null,
          created_at: "2026-12-20T00:00:00Z", review_state: "pending", reviewed_by: null, reviewed_at: null, review_note: null,
          claimed_by: "OLD", claimed_until: "2099-01-01T00:00:00Z",
        });
        await taskCompletions(data).insert({
          user_task_key: "UT-RD", process_instance_key: "PI-F", element_id: "readiness-escalation-pf", actor_kind: "agent",
          actor_id: "escalation-steward:OLD", variables_json: JSON.stringify({ resolution: "acknowledge" }), reversible: 1, auto_applied: 0,
          source_adjudication_id: null, reverted: 0, reverted_by: null, reverted_note: null, reverted_at: null, created_at: "2026-12-20T00:00:00Z",
        });
      },
      engineExtra: (data) => ({
        searchUserTasks: () => Promise.resolve([]),
        openUserTasks: async () => {
          await data.open().exec(`UPDATE "task_completions" SET "reverted" = 1, "reverted_by" = 'alice' WHERE "user_task_key" = 'UT-RD'`);
          return [{ userTaskKey: "UT-RD", elementId: "readiness-escalation-pf", processInstanceKey: "PI-F" }];
        },
      }),
    },
  );
});

/** Wrap `data` so every SQL `DELETE FROM "task_completions"` (the guarded rollback in
 *  `completeUserTaskAttributed`, issued through `open().exec`) fails; `faults()` counts the injections
 *  so a test can assert the failure path was really exercised (review r4991262106). */
function failTaskCompletionDeletes<D extends { open: () => unknown }>(data: D): { data: D; faults: () => number } {
  let faults = 0;
  const wrapped = new Proxy(data, {
    get(target, prop, recv) {
      const v: unknown = Reflect.get(target, prop, recv);
      if (prop !== "open" || typeof v !== "function") return typeof v === "function" ? v.bind(target) : v;
      return (...args: unknown[]) => {
        const db: unknown = Reflect.apply(v, target, args);
        if (typeof db !== "object" || db === null) return db;
        return new Proxy(db, {
          get(dt, p, r) {
            const f: unknown = Reflect.get(dt, p, r);
            if (typeof f !== "function") return f;
            if (p !== "exec") return f.bind(dt);
            return (sql: string, ...rest: unknown[]) => {
              if (/^\s*DELETE FROM "task_completions"/.test(sql)) {
                faults++;
                return Promise.reject(new Error("db locked"));
              }
              return Reflect.apply(f, dt, [sql, ...rest]);
            };
          },
        });
      };
    },
  });
  return { data: wrapped, faults: () => faults };
}

test("autoAcknowledgeClearedReadiness: a failed rollback delete never leaves two attribution rows (review r4991147770)", async () => {
  const { autoAcknowledgeClearedReadiness } = await import("../../app/readinessAutoAck.ts");
  const { taskCompletions } = await import("../../app/agentCompletion.ts");
  await withReadinessApp(false, async (data) => {
    const [row] = await data.open().query<UserTaskRowForTest>(`SELECT * FROM "user_tasks" WHERE "user_task_key" = 'UT-RD'`);
    // The rollback DELETE fails, so the attribution row written before the engine call survives.
    const failingDelete = failTaskCompletionDeletes(data);
    const engine = { completeUserTask: () => Promise.reject(new Error("socket hang up")) };
    const out = await autoAcknowledgeClearedReadiness(
      { data: failingDelete.data, engine: engine as never, readProbe: () => Promise.resolve({ kind: "issue" }), runProbe: () => Promise.resolve({ ready: true, detail: "closed" }) },
      [row as never],
      "NEW",
    );
    assertEquals(out[0].outcome, "fenced");
    assertEquals(failingDelete.faults() > 0, true, "the rollback DELETE fault must actually fire");
    const ledger = await taskCompletions(data).find({ user_task_key: "UT-RD" });
    assertEquals(ledger.map((r) => r.actor_id), ["escalation-steward:NEW"]);
  });
});

test("autoAcknowledgeClearedReadiness: a reverted row surviving a failed rollback is never re-attributed (review r4991179055)", async () => {
  const { autoAcknowledgeClearedReadiness } = await import("../../app/readinessAutoAck.ts");
  const { taskCompletions } = await import("../../app/agentCompletion.ts");
  await withReadinessApp(false, async (data) => {
    const [row] = await data.open().query<UserTaskRowForTest>(`SELECT * FROM "user_tasks" WHERE "user_task_key" = 'UT-RD'`);
    // The rollback DELETE fails, so the attribution row written before the engine call survives.
    const failingDelete = failTaskCompletionDeletes(data);
    const engine = {
      completeUserTask: async () => {
        await data.open().exec(`UPDATE "task_completions" SET "reverted" = 1, "reverted_by" = 'alice' WHERE "user_task_key" = 'UT-RD'`);
        throw new Error("socket hang up");
      },
    };
    const out = await autoAcknowledgeClearedReadiness(
      { data: failingDelete.data, engine: engine as never, readProbe: () => Promise.resolve({ kind: "issue" }), runProbe: () => Promise.resolve({ ready: true, detail: "closed" }) },
      [row as never],
      "NEW",
    );
    assertEquals(out[0].outcome, "fenced");
    assertEquals(failingDelete.faults() > 0, true, "the rollback DELETE fault must actually fire");
    const ledger = await taskCompletions(data).find({ user_task_key: "UT-RD" });
    assertEquals(ledger.map((r) => [r.actor_id, r.reverted]), [["escalation-steward:NEW", 1]]);
  });
});

test("autoAcknowledgeClearedReadiness: an operator revert during a SUCCESSFUL engine call is never recorded (review r4991262091)", async () => {
  const { autoAcknowledgeClearedReadiness } = await import("../../app/readinessAutoAck.ts");
  const { taskCompletions } = await import("../../app/agentCompletion.ts");
  await withReadinessApp(false, async (data) => {
    const [row] = await data.open().query<UserTaskRowForTest>(`SELECT * FROM "user_tasks" WHERE "user_task_key" = 'UT-RD'`);
    const engine = {
      completeUserTask: async () => {
        await data.open().exec(`UPDATE "task_completions" SET "reverted" = 1, "reverted_by" = 'alice' WHERE "user_task_key" = 'UT-RD'`);
      },
    };
    const out = await autoAcknowledgeClearedReadiness(
      { data, engine: engine as never, readProbe: () => Promise.resolve({ kind: "issue" }), runProbe: () => Promise.resolve({ ready: true, detail: "closed" }) },
      [row as never],
      "NEW",
    );
    assertEquals(out[0].outcome, "fenced");
    assertEquals((await escalationAutoResolutions(data).find({ user_task_key: "UT-RD" })).length, 0);
    const ledger = await taskCompletions(data).find({ user_task_key: "UT-RD" });
    assertEquals(ledger.map((r) => [r.actor_id, r.reverted]), [["escalation-steward:NEW", 1]]);
  });
});

test("autoAcknowledgeClearedReadiness: a successful rollback keeps an operator-reverted row as the veto (review r4991208087)", async () => {
  const { autoAcknowledgeClearedReadiness } = await import("../../app/readinessAutoAck.ts");
  const { taskCompletions } = await import("../../app/agentCompletion.ts");
  await withReadinessApp(false, async (data) => {
    const [row] = await data.open().query<UserTaskRowForTest>(`SELECT * FROM "user_tasks" WHERE "user_task_key" = 'UT-RD'`);
    const engine = {
      completeUserTask: async () => {
        await data.open().exec(`UPDATE "task_completions" SET "reverted" = 1, "reverted_by" = 'alice' WHERE "user_task_key" = 'UT-RD'`);
        throw new Error("socket hang up");
      },
    };
    const out = await autoAcknowledgeClearedReadiness(
      { data, engine: engine as never, readProbe: () => Promise.resolve({ kind: "issue" }), runProbe: () => Promise.resolve({ ready: true, detail: "closed" }) },
      [row as never],
      "NEW",
    );
    assertEquals(out[0].outcome, "fenced");
    const ledger = await taskCompletions(data).find({ user_task_key: "UT-RD" });
    assertEquals(ledger.map((r) => [r.actor_id, r.reverted]), [["escalation-steward:NEW", 1]]);
  });
});

for (const elementId of ["wait-merge-answer", "wait-answer", "escalation"]) {
  test(`collect worker: attaches priorAgentResult for a ${elementId} task (issue #1635)`, async () => {
    await withApp(async (data, run) => {
      const pk = `PI-PRIOR-${elementId}`;
      engineVars[`UT-${elementId}`] = [
        { name: "status", value: JSON.stringify("escalated"), scopeKey: pk },
        { name: "summary", value: JSON.stringify("x".repeat(5000) + " duplicates o/r#1608 which already merged"), scopeKey: "EI-1" },
        { name: "question", value: JSON.stringify("could not resolve conflicts"), scopeKey: pk },
      ];
      await seedEscalation(data, { userTaskKey: `UT-${elementId}`, processKey: pk, optedIn: true, elementId, formKey: elementId === "escalation" ? "escalation" : "pr-escalation" });
      const out = await run();
      assertEquals(out.claimed.length, 1);
      const prior = JSON.parse(out.claimed[0]).priorAgentResult;
      assertEquals(prior.status, "escalated");
      assertEquals(prior.question, "could not resolve conflicts");
      assertEquals(prior.summary.endsWith("which already merged"), true);
      assertEquals(Buffer.byteLength(prior.summary.slice(1), "utf8") <= 4096, true);
    });
  });
}

test("collect worker: priorAgentResult is null when the agent reported nothing", async () => {
  await withApp(async (data, run) => {
    await seedEscalation(data, { userTaskKey: "UT-NONE", processKey: "PI-NONE", optedIn: true });
    const out = await run();
    assertEquals(JSON.parse(out.claimed[0]).priorAgentResult, null);
  });
});

test("latestSubmittedReview skips a pending (unsubmitted) review even when its id is highest (issue #1702)", () => {
  const r = latestSubmittedReview([{ id: 1, submitted_at: "2026-01-01T00:00:00Z" }, { id: 3 }, { id: 2, submitted_at: "2026-01-02T00:00:00Z" }]);
  assertEquals(r?.id, 2);
  assertEquals(latestSubmittedReview([{ id: 5, submitted_at: null }]), null);
  // r4993543977: selection is by SUBMISSION time — a lower-id review submitted later wins.
  assertEquals(latestSubmittedReview([{ id: 9, submitted_at: "2026-01-03T00:00:00Z" }, { id: 12, submitted_at: "2026-01-02T00:00:00Z" }])?.id, 9);
});

// Issue #1703: per-task eligibility diagnostics + per-tick totals (read-only, no question text).
test("collect worker: records per-task outcomes and per-tick totals, never the question text (#1703)", async () => {
  await withApp(async (data, run) => {
    await seedEscalation(data, { userTaskKey: "UT-OK", processKey: "PI-1", optedIn: true, subjectKey: "o/r#1", question: "SECRET-QUESTION" });
    await seedEscalation(data, { userTaskKey: "UT-OFF", processKey: "PI-2", optedIn: false, subjectKey: "o/r#2" });
    await seedEscalation(data, { userTaskKey: "UT-YOUNG", processKey: "PI-3", optedIn: true, subjectKey: "o/r#3", ageMinutes: 0 });
    await seedEscalation(data, { userTaskKey: "UT-HUMAN", processKey: "PI-4", optedIn: true, subjectKey: "o/r#4", elementId: "merge-approval" });
    await run();
    const { listStewardTicks } = await import("../../app/escalationSteward.ts");
    const [tick] = await listStewardTicks(data);
    assertEquals(tick.skippedOverlap, false);
    assertEquals(tick.open, 4);
    assertEquals(tick.totals.processed, 1);
    assertEquals(tick.totals.opt_out, 1);
    assertEquals(tick.totals.too_young, 1);
    assertEquals(tick.totals.unsupported, 1);
    const byKey = Object.fromEntries(tick.tasks.map((t) => [t.userTaskKey, t.outcome]));
    assertEquals(byKey, { "UT-OK": "processed", "UT-OFF": "opt_out", "UT-YOUNG": "too_young", "UT-HUMAN": "unsupported" });
    const raw = await data.table<{ tick_key: string; tasks: string; totals: string }>("escalation_steward_ticks", "tick_key").all();
    assertEquals(JSON.stringify(raw).includes("SECRET-QUESTION"), false);
  });
});

test("collect worker: a replayed tick reports the prior claim, then a recorded decision, as such (#1703)", async () => {
  await withApp(async (data, run) => {
    await seedEscalation(data, { userTaskKey: "UT-1", processKey: "PI-1", optedIn: true });
    await run();
    const { listStewardTicks, recordResolution } = await import("../../app/escalationSteward.ts");
    // Replay of the same collect job (same tick key) while the claim is live: overwrites its own row.
    await run();
    let ticks = await listStewardTicks(data);
    assertEquals(ticks.length, 1);
    assertEquals(ticks[0].tasks[0].outcome, "claimed");
    await recordResolution(data, "UT-1", { outcome: "abstained", rationale: "r" });
    await run();
    ticks = await listStewardTicks(data);
    assertEquals(ticks[0].tasks[0].outcome, "prior_decision");
  });
});

test("collect worker: a tick with no eligible tasks records explicit zero totals (#1703)", async () => {
  await withApp(async (data, run) => {
    await seedEscalation(data, { userTaskKey: "UT-OFF", processKey: "PI-2", optedIn: false });
    const out = await run();
    assertEquals(out.eligibleCount, 0);
    const { listStewardTicks } = await import("../../app/escalationSteward.ts");
    const [tick] = await listStewardTicks(data);
    assertEquals(tick.totals.processed, 0);
    assertEquals(tick.totals.eligible_not_processed, 0);
    assertEquals(tick.totals.opt_out, 1);
  });
});

test("collect worker: an overlap no-op tick is recorded as skipped (#1703)", async () => {
  await withApp(async (data, run) => {
    await seedEscalation(data, { userTaskKey: "UT-1", processKey: "PI-1", optedIn: true });
    await run({}, ["PI-OLDER"]);
    const { listStewardTicks } = await import("../../app/escalationSteward.ts");
    const [tick] = await listStewardTicks(data);
    assertEquals(tick.skippedOverlap, true);
  });
});

test("collect worker: a closer-look gate refused by the abstain policy is reported as policy_filter (#1703)", async () => {
  await withApp(async (data, run) => {
    const question = assessmentQuestion({ repo: "o/r", prNumber: 1, head: "68de21c0aa", verdict: "a breaking change to the public api" });
    await seedEscalation(data, { userTaskKey: "UT-CL", processKey: "PI-PR", optedIn: true, question });
    assertEquals((await run()).claimed.length, 0);
    const { listStewardTicks } = await import("../../app/escalationSteward.ts");
    const [tick] = await listStewardTicks(data);
    assertEquals(tick.tasks[0].outcome, "policy_filter");
    assertEquals(tick.totals.policy_filter, 1);
  });
});

// Review r4992539488: a readiness task's own skip reason is reported, not `unsupported`.
test("readinessSkipReason: reports the readiness path's own skip reason (#1703)", async () => {
  const { readinessSkipReason } = await import("./worker.ts");
  const at = Date.parse("2026-12-20T01:00:00Z");
  const row = { user_task_key: "UT-R", created_at: "2026-12-20T00:59:00Z" };
  const base = { optedIn: true, minAgeMs: 5 * 60_000, claimedUserTaskKeys: new Set<string>(), at };
  assertEquals(readinessSkipReason(row, { ...base, optedIn: false }), "opt_out");
  assertEquals(readinessSkipReason(row, base), "too_young");
  assertEquals(readinessSkipReason(row, { ...base, claimedUserTaskKeys: new Set(["UT-R"]) }), "claimed");
  assertEquals(readinessSkipReason(row, { ...base, priorDecisionKeys: new Set(["UT-R"]), claimedUserTaskKeys: new Set(["UT-R"]) }), "prior_decision");
  assertEquals(readinessSkipReason({ ...row, created_at: "garbage" }, base), "stale");
});

function resolvedRow(key: string, subjectKey: string, question: string) {
  return {
    user_task_key: key, escalation_kind: null, element_id: "wait-answer", subject_type: "pr", subject_key: subjectKey,
    subject_url: null, process_instance_key: "PI-X", question, options: null, outcome: "resolved" as const,
    submitted_variables: null, selected_option: null, rationale: "r", evidence: null, steward_instance_key: "OLD",
    agent_job_key: null, worker: "escalation-steward-collect", model: null, created_at: "2026-12-20T00:00:00Z",
    review_state: "pending" as const, reviewed_by: null, reviewed_at: null, review_note: null, claimed_by: null, claimed_until: null,
  };
}

// Review r4992539517: a closer-look task uses its own round cap, not the generic loop guard.
test("collect worker: a closer-look task under its round cap is processed, not budget (#1703)", async () => {
  await withApp(async (data, run) => {
    const question = assessmentQuestion({ repo: "o/r", prNumber: 1, head: "68de21c0aa", verdict: "naming nit" });
    for (const k of ["UT-P1", "UT-P2"]) await escalationAutoResolutions(data).insert(resolvedRow(k, "o/r#1", question));
    await seedEscalation(data, { userTaskKey: "UT-CL", processKey: "PI-1", optedIn: true, question });
    await run();
    const { listStewardTicks } = await import("../../app/escalationSteward.ts");
    const [tick] = await listStewardTicks(data);
    assertEquals(tick.tasks.find((t) => t.userTaskKey === "UT-CL")?.outcome, "processed");
  });
});

test("collect worker: a generic task past the loop guard is reported as budget (#1703)", async () => {
  await withApp(async (data, run) => {
    for (const k of ["UT-P1", "UT-P2"]) await escalationAutoResolutions(data).insert(resolvedRow(k, "o/r#1", "q"));
    await seedEscalation(data, { userTaskKey: "UT-G", processKey: "PI-1", optedIn: true });
    await run();
    const { listStewardTicks } = await import("../../app/escalationSteward.ts");
    const [tick] = await listStewardTicks(data);
    assertEquals(tick.tasks.find((t) => t.userTaskKey === "UT-G")?.outcome, "budget");
  });
});

test("hasSubmittedReviewOf finds a current-head review even when a later stale-head review is the latest (r4994377783)", () => {
  const cp = { login: "copilot-pull-request-reviewer[bot]" };
  const reviews = [{ id: 1, commit_id: "B", submitted_at: "2026-12-20T06:00:00Z", user: cp }, { id: 2, commit_id: "A", submitted_at: "2026-12-20T06:30:00Z", user: cp }, { id: 3, commit_id: "C", user: cp }];
  assertEquals(hasSubmittedReviewOf(reviews, "B"), true);
  assertEquals(hasSubmittedReviewOf(reviews, "C"), false);
  assertEquals(hasSubmittedReviewOf(reviews, "D"), false);
});

// ── Handler-level cap-task coverage (issue #1702, review r4994838393) ─────────────────────────────
// The PRODUCTION snapshot read (owning `escalationId` lookup + read-model rows) and claim release stay
// real; only GitHub/engine live state is stubbed through the test seam.
const CAP_Q = "Not converged after 20 rounds";
const HEAD = "a".repeat(40);

async function seedCap(data: DataLayer, opts: { escalationId?: number | null } = {}): Promise<void> {
  await seedEscalation(data, { userTaskKey: "UT-CAP", processKey: "PI-PR", optedIn: true, question: CAP_Q });
  const db = data.open();
  await db.exec(`UPDATE "pull_requests" SET "last_round_head" = ?, "max_rounds" = 20 WHERE "pr_key" = 'o/r#1'`, [HEAD]);
  await db.exec(
    `INSERT INTO "escalations" ("id","pr_key","round_no","kind","question","status","asked_at") VALUES (7,'o/r#1',20,'question',?,'open',?)`,
    [CAP_Q, new Date(Date.now() - 60 * 60 * 1000).toISOString()],
  );
  for (const s of ["same thing", "same thing"]) {
    await db.exec(
      `INSERT INTO "rounds" ("pr_key","round_no","status","summary","started_at","process_instance_key") VALUES ('o/r#1',1,'addressed',?,?, 'PI-PR')`,
      [s, new Date().toISOString()],
    );
  }
  engineVars["UT-CAP"] = opts.escalationId === null ? [] : [{ name: "escalationId", value: JSON.stringify(opts.escalationId ?? 7), scopeKey: "PI-PR" }];
}

type Live = Partial<{ taskOpen: boolean; headSha: string | null; latestReview: { id: number; submittedAt: string | null; commitId: string | null } | null; currentHeadReviewed: boolean; latestCopilotReviewCommit: string | null; reviewPending: boolean }>;

function stubLive(liveSeq: (Live | Error)[], openSeq: boolean[] = [true]): { requests: number } {
  const counters = { requests: 0, live: 0, open: 0 };
  __setCapReconcileDepsForTest({
    readLive: () => {
      const l = liveSeq[Math.min(counters.live++, liveSeq.length - 1)];
      if (l instanceof Error) return Promise.reject(l);
      return Promise.resolve({ taskOpen: true, headSha: HEAD, latestReview: null, currentHeadReviewed: false, latestCopilotReviewCommit: null, reviewPending: false, ...l });
    },
    isTaskOpen: () => Promise.resolve(openSeq[Math.min(counters.open++, openSeq.length - 1)]),
    requestReview: () => {
      counters.requests++;
      return Promise.resolve("requested");
    },
  });
  return counters;
}

test("collect worker: a genuine cap exhaustion is published with its capExhaustion payload (#1702)", async () => {
  try {
    await withApp(async (data, run) => {
      await seedCap(data);
      stubLive([{}]);
      const out = await run();
      assertEquals(out.claimed.length, 1);
      const payload = JSON.parse(out.claimed[0]) as { capExhaustion?: { whatChanged: string; whatRepeated: string[]; decisionNeeded: string } };
      assertEquals(payload.capExhaustion?.whatRepeated, ["same thing (×2)"]);
      assertEquals(payload.capExhaustion?.decisionNeeded.includes("20 rounds"), true);
      assertEquals((await escalationAutoResolutions(data).find({ user_task_key: "UT-CAP" }))[0]?.outcome, "claimed");
    });
  } finally {
    __setCapReconcileDepsForTest(undefined);
  }
});

test("collect worker: a superseded cap task records an abstention and is not dispatched (#1702)", async () => {
  try {
    await withApp(async (data, run) => {
      await seedCap(data);
      const c = stubLive([{ headSha: "b".repeat(40) }]);
      const out = await run();
      assertEquals(out.claimed.length, 0, "a superseded cap task is never handed to the agent");
      assertEquals(c.requests, 1, "the moved head gets a fresh review request");
      const rows = await escalationAutoResolutions(data).find({ user_task_key: "UT-CAP" });
      assertEquals(rows.length, 1);
      assertEquals(rows[0].outcome, "abstained");
    });
  } finally {
    __setCapReconcileDepsForTest(undefined);
  }
});

test("collect worker: a gone or unreadable cap task is withheld without a claim (#1702)", async () => {
  for (const live of [{ taskOpen: false }, new Error("current head unreadable")]) {
    try {
      await withApp(async (data, run) => {
        await seedCap(data);
        stubLive([live]);
        const out = await run();
        assertEquals(out.claimed.length, 0);
        assertEquals((await escalationAutoResolutions(data).find({ user_task_key: "UT-CAP" })).length, 0, "no claim row is left");
      });
    } finally {
      __setCapReconcileDepsForTest(undefined);
    }
  }
});

test("collect worker: a cap task with no identifiable owning escalation is deferred (production ownership lookup, #1702)", async () => {
  try {
    await withApp(async (data, run) => {
      await seedCap(data, { escalationId: null });
      stubLive([{}]);
      const out = await run();
      assertEquals(out.claimed.length, 0);
      assertEquals((await escalationAutoResolutions(data).find({ user_task_key: "UT-CAP" })).length, 0);
    });
  } finally {
    __setCapReconcileDepsForTest(undefined);
  }
});

test("collect worker: a cap task completed after claiming has its claim released, not published (#1702)", async () => {
  try {
    await withApp(async (data, run) => {
      await seedCap(data);
      // Reconcile sees it open; the post-claim publish re-check sees it completed.
      stubLive([{}], [false]);
      const out = await run();
      assertEquals(out.claimed.length, 0);
      assertEquals((await escalationAutoResolutions(data).find({ user_task_key: "UT-CAP" })).length, 0, "the claim is released");
    });
  } finally {
    __setCapReconcileDepsForTest(undefined);
  }
});

test("hasSubmittedReviewOf ignores a human review of the head — only Copilot evidence suppresses the request (r4995043751)", () => {
  const reviews = [{ id: 1, commit_id: "B", submitted_at: "2026-12-20T06:00:00Z", user: { login: "octocat" } }, { id: 2, commit_id: "C", submitted_at: "2026-12-20T06:00:00Z", user: null }];
  assertEquals(hasSubmittedReviewOf(reviews, "B"), false);
  assertEquals(hasSubmittedReviewOf(reviews, "C"), false);
  assertEquals(hasSubmittedReviewOf([{ commit_id: "B", submitted_at: "2026-12-20T06:00:00Z", user: { login: "Copilot" } }], "B"), true);
});
