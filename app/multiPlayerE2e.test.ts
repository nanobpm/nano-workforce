// Issue #1944 (follow-up to #1189): the multi-player identity contract end to end — two users and
// one worker. User A submits a run (its escalation ownership is derived from A's verified identity
// by the canonical `escalationOwnership`), the one agent worker escalates on the REAL
// `implement-cell` → `human-escalation` processes, user B is refused (403) when answering, A answers,
// the run resumes, and the `task_completions` audit ledger (real migrated SQLite) records A.
import { after, test } from "node:test";
import { readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { assert, assertEquals } from "#test-assert";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { completeEscalationAsHuman, latestCompletion } from "./agentCompletion.ts";
import { escalationOwnership, operatorActionsFor, recordOperatorAction } from "./identity.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

const model = (name: string) => ({ name: `${name}.bpmn`, content: readFileSync(`resources/processes/${name}.bpmn`, "utf8"), contentType: "text/xml" });
const vars = (job: unknown): Record<string, unknown> => (job as { variables: Record<string, unknown> }).variables;
const settle = () => new Promise((r) => setTimeout(r, 300));

const alice = { kind: "user" as const, username: "alice", roles: [], groups: [], claims: {} };
const bob = { kind: "user" as const, username: "bob", roles: [], groups: [], claims: {} };

test("issue #1944: A submits, B is refused with 403, A answers, and the audit records A", async () => {
  const dir = testTmpDir("nwf-multiplayer-");
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    const engine = await createWasmEngineClient();
    engines.push(engine);
    await engine.deployResources([model("implement-cell"), model("prerequisite-wait"), model("human-escalation")]);

    // The ONE worker: escalates on its first run, delivers once it has the human's answer.
    const runs: Record<string, unknown>[] = [];
    await engine.registerWorker("senior:feature", (job) => {
      runs.push(vars(job));
      return runs.length === 1 ? { status: "escalated", question: "Which API?" } : { status: "opened", pr: "o/r#9" };
    });
    for (const t of ["pr.slice-branch", "pr.capture-friction", "pr.record-feature-implementing"]) await engine.registerWorker(t, () => ({}));
    await engine.registerWorker("pr.detect-prerequisite", () => ({ prerequisitePr: null }));
    await engine.registerWorker("pr.prerequisite-probe", () => ({ prerequisiteState: "open" }));
    await engine.registerWorker("pr.reconcile-implement", () => ({ reconciled: false, retry: false }));
    await engine.registerWorker("pr.record-feature-escalation", (job) => ({ question: vars(job).question }));

    // User A submits: the run carries A's ownership, exactly as every submit door seeds it.
    const ownership = escalationOwnership(alice, "o/r", {});
    assertEquals(ownership.submittedBy, "alice");
    await engine.createInstance({
      processDefinitionId: "implement-cell",
      awaitCompletion: false,
      variables: {
        task: { id: "t1", prompt: "Build it." },
        subjectKey: "o/r#1",
        agentSlaTimeout: "PT1H",
        escalationSlaTimeout: "PT1H",
        status: null,
        answer: null,
        question: null,
        escalationAssignee: ownership.escalationAssignee,
        escalationCandidateGroup: ownership.escalationCandidateGroup,
      },
    });
    await settle();

    const open = (await engine.openUserTasks()).filter((t) => t.elementId === "escalation");
    assertEquals(open.length, 1, "the worker's escalation reaches a human");
    const userTaskKey = String(open[0].userTaskKey);

    // User B is neither the assignee, a candidate, nor an operator: refused before any side effect.
    const refused = await completeEscalationAsHuman(app.db, engine, {
      userTaskKey,
      operatorId: "bob",
      caller: bob,
      variables: { resolution: "answer", answer: "use v1" },
    });
    assertEquals(refused.ok, false);
    assertEquals(refused.forbidden?.status, 403);
    assertEquals(await latestCompletion(app.db, userTaskKey), undefined, "B's refused answer is never audited");
    assertEquals((await engine.openUserTasks()).filter((t) => t.elementId === "escalation").length, 1, "B never resumes the run");
    assertEquals(runs.length, 1);

    // User A (the submitter and assignee) answers; the run resumes with A's answer.
    const ok = await completeEscalationAsHuman(app.db, engine, {
      userTaskKey,
      operatorId: "alice",
      caller: alice,
      variables: { resolution: "answer", answer: "use v2" },
    });
    assertEquals(ok.ok, true, JSON.stringify(ok));
    await settle();
    assertEquals((await engine.openUserTasks()).filter((t) => t.elementId === "escalation").length, 0);
    assertEquals(runs.length, 2, "the worker is re-dispatched");
    assertEquals(runs[1].answer, "use v2");

    const audit = await latestCompletion(app.db, userTaskKey);
    assert(audit, "A's completion is audited");
    assertEquals(audit.actor_id, "alice");
    assertEquals(audit.actor_kind, "human");
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Park one escalation owned by alice (repo group `team-r`) on the real processes; returns its key. */
async function parkAliceEscalation(engine: WasmEngineClient): Promise<string> {
  await engine.deployResources([model("implement-cell"), model("prerequisite-wait"), model("human-escalation")]);
  await engine.registerWorker("senior:feature", () => ({ status: "escalated", question: "Which API?" }));
  for (const t of ["pr.slice-branch", "pr.capture-friction", "pr.record-feature-implementing"]) await engine.registerWorker(t, () => ({}));
  await engine.registerWorker("pr.detect-prerequisite", () => ({ prerequisitePr: null }));
  await engine.registerWorker("pr.prerequisite-probe", () => ({ prerequisiteState: "open" }));
  await engine.registerWorker("pr.reconcile-implement", () => ({ reconciled: false, retry: false }));
  await engine.registerWorker("pr.record-feature-escalation", (job) => ({ question: vars(job).question }));
  await engine.createInstance({
    processDefinitionId: "implement-cell",
    awaitCompletion: false,
    variables: {
      task: { id: "t1", prompt: "Build it." },
      subjectKey: "o/r#1",
      agentSlaTimeout: "PT1H",
      escalationSlaTimeout: "PT1H",
      status: null,
      answer: null,
      question: null,
      escalationAssignee: "alice",
      escalationCandidateGroup: "team-r",
    },
  });
  await settle();
  const open = (await engine.openUserTasks()).filter((t) => t.elementId === "escalation");
  assertEquals(open.length, 1);
  return String(open[0].userTaskKey);
}

test("issue #1944: unreadable (truncated) ownership refuses an operators-group member instead of defaulting", async () => {
  const dir = testTmpDir("nwf-multiplayer-");
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    const real = await createWasmEngineClient();
    engines.push(real);
    const userTaskKey = await parkAliceEscalation(real);
    const engine = new Proxy(real, {
      get(t, k, r) {
        if (k === "searchVariables") return async (q: Parameters<WasmEngineClient["searchVariables"]>[0]) => (await t.searchVariables(q)).map((v) => ({ ...v, value: v.value.slice(0, 3), isTruncated: true }));
        const v = Reflect.get(t, k, r);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const carol = { kind: "user" as const, username: "carol", roles: [], groups: ["operators"], claims: {} };
    const refused = await completeEscalationAsHuman(app.db, engine, { userTaskKey, operatorId: "carol", caller: carol, variables: { resolution: "answer", answer: "x" } });
    assertEquals(refused.forbidden?.status, 403);
    assertEquals((await real.openUserTasks()).filter((t) => t.elementId === "escalation").length, 1);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("issue #1944: an operator completes without any ownership lookup (a failing variable read cannot block it)", async () => {
  const dir = testTmpDir("nwf-multiplayer-");
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    const real = await createWasmEngineClient();
    engines.push(real);
    const userTaskKey = await parkAliceEscalation(real);
    const engine = new Proxy(real, {
      get(t, k, r) {
        if (k === "searchVariables") return async () => { throw new Error("variable search unavailable"); };
        const v = Reflect.get(t, k, r);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const op = { kind: "user" as const, username: "olga", roles: ["operator"], groups: [], claims: {} };
    const ok = await completeEscalationAsHuman(app.db, engine, { userTaskKey, operatorId: "olga", caller: op, variables: { resolution: "answer", answer: "x" } });
    assertEquals(ok.ok, true, JSON.stringify(ok));
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("issue #2024: an answer and an operator command record the declared agent beside the verified actor", async () => {
  const dir = testTmpDir("nwf-declared-agent-");
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    const engine = await createWasmEngineClient();
    engines.push(engine);
    const userTaskKey = await parkAliceEscalation(engine);
    const ok = await completeEscalationAsHuman(app.db, engine, {
      userTaskKey,
      operatorId: "alice",
      caller: alice,
      declaredAgent: "nano-coder:sess-1a2b3c4d",
      variables: { resolution: "answer", answer: "use v2" },
    });
    assertEquals(ok.ok, true, JSON.stringify(ok));
    const audit = await latestCompletion(app.db, userTaskKey);
    assert(audit);
    assertEquals(audit.actor_id, "alice", "the claim never replaces the verified answerer");
    assertEquals(audit.declared_agent, "nano-coder:sess-1a2b3c4d");

    await recordOperatorAction(app.db, { command: "cancel-pr", subject: { kind: "pull_requests", key: "o/r#1" }, caller: undefined, declaredAgent: "nano-coder:release-steward" });
    await recordOperatorAction(app.db, { command: "acknowledge", subject: { kind: "pull_requests", key: "o/r#1" }, caller: undefined, declaredAgent: null });
    const actions = operatorActionsFor(app.db, { kind: "pull_requests", key: "o/r#1" });
    assertEquals(
      actions.map((a) => [a.command, a.actor, a.declaredAgent]),
      [
        ["cancel-pr", "operator", "nano-coder:release-steward"],
        ["acknowledge", "operator", null],
      ],
    );
    // A delivery run explicitly keyed like a PR is a different subject: never PR history.
    await recordOperatorAction(app.db, { command: "cancel", subject: { kind: "delivery_graph_runs", key: "o/r#1" }, caller: undefined, declaredAgent: "nano-coder:other" });
    assertEquals(operatorActionsFor(app.db, { kind: "pull_requests", key: "o/r#1" }).length, 2);
    assertEquals(operatorActionsFor(app.db, { kind: "delivery_graph_runs", key: "o/r#1" }).map((a) => a.command), ["cancel"]);

    // The Lineage page's "Declared agents" grid lists only rows that carried a declared agent.
    const grid = app.db
      .source()
      .db.all<{ action: string; recorded_actor: string; declared_agent: string }>("SELECT action, recorded_actor, declared_agent FROM declared_agent_activity ORDER BY at");
    assertEquals(grid.map((r) => r.declared_agent).sort(), ["nano-coder:other", "nano-coder:release-steward", "nano-coder:sess-1a2b3c4d"]);
    assert(grid.some((r) => r.recorded_actor === "alice" && r.action.startsWith("answer")));
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
});
