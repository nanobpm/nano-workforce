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
import handler from "./worker.ts";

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
