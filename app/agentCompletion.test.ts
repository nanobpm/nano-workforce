// Red/green unit coverage for the agent-answerable escalation completer (epic #156, slice U6;
// ADR 0046). Drives the canonical attributed completer + the agent/revert entry points against an
// in-memory data layer and a stub engine, asserting the three things U6 promises:
//
//   1. an AGENT assignee completes the SAME typed form a human would — the engine `completeUserTask`
//      is called with the EXACT variables (no parallel path), and the process resume is driven;
//   2. attribution is recorded — a `task_completions` ledger row captures actor_kind=agent + the
//      agent id + the submitted variables;
//   3. the completion is reversible — a human can revert an agent completion (recording who + when),
//      while a human completion is NOT reversible and a completion can be reverted only once.
//
// The taxonomy/spine slices proved the form + resume round-trip end to end (the e2e does too, on the
// real process); this suite pins the host-side attribution + reversibility contract in isolation.

import { test } from "node:test";
import { assert, assertEquals, assertRejects } from "#test-assert";
import { isEligibleEscalation } from "./escalationSteward.ts";
import { ESCALATION_CONTEXT_UNAVAILABLE_QUESTION } from "./humanAssessment.ts";
import {
  completeEscalationAsAgent,
  completeEscalationAutoApplied,
  completeEscalationAsHuman,
  escalationTaskGate,
  CompletionFenceLostError,
  completeUserTaskAttributed,
  escalationFormId,
  latestCompletion,
  revertAgentCompletion,
  snapshotEscalationFormOptions,
  snapshotUserTaskFormOptions,
  type TaskCompletion,
  validateEscalationVariables,
} from "./agentCompletion.ts";
import { serialSection } from "./serialTx.ts";

/** A minimal in-memory `Table<T>`: AUTOINCREMENT ids on insert, structural `find`, `get`, `update`. */
function memTable(rows: any[], key: string) {
  let seq = rows.reduce((m, r) => Math.max(m, Number(r[key]) || 0), 0);
  return {
    insert: (row: any) => {
      const id = ++seq;
      const stored = key === "id" ? { ...row, id } : { ...row };
      rows.push(stored);
      return Promise.resolve(key === "id" ? id : stored[key]);
    },
    get: (k: any) => Promise.resolve(rows.find((r) => r[key] === k)),
    find: (q: any = {}) =>
      Promise.resolve(rows.filter((r) => Object.entries(q).every(([f, v]) => r[f] === v))),
    findOne: (q: any = {}) =>
      Promise.resolve(rows.find((r) => Object.entries(q).every(([f, v]) => r[f] === v))),
    update: (k: any, patch: any) => {
      const r = rows.find((x) => x[key] === k);
      if (r) Object.assign(r, patch);
      return Promise.resolve(r ? 1 : 0);
    },
    delete: (k: any) => {
      const i = rows.findIndex((r) => r[key] === k);
      if (i >= 0) rows.splice(i, 1);
      return Promise.resolve(i >= 0 ? 1 : 0);
    },
    count: (q: any = {}) =>
      Promise.resolve(rows.filter((r) => Object.entries(q).every(([f, v]) => r[f] === v)).length),
    all: () => Promise.resolve(rows.slice()),
  };
}

function memData(
  stores: Record<string, { rows: any[]; key: string }>,
  opts: { failExec?: (sql: string) => boolean; failUpdate?: (table: string) => boolean } = {},
) {
  // Minimal `open().exec` emulating ONLY the tombstone `UPDATE "pr_adjudications" SET "invalidated_at"
  // = ? WHERE "id" = ? AND "invalidated_at" IS NULL` that `revertAgentCompletion` issues via
  // `invalidateAdjudication` (Copilot review of #806). A revert TOMBSTONES the source adjudication (it
  // does NOT delete it) so a redelivered `record-answer` cannot re-insert the same fingerprint and
  // resurrect the reverted decision. The SQL itself is validated against real SQLite in
  // app/adjudications.test.ts; here it need only mutate the in-memory store so a revert-invalidation
  // assertion can observe the row being tombstoned. `open().tx(fn)` runs `fn` against the same store and
  // ROLLS BACK (restores a pre-tx snapshot) on throw, mirroring the real SQLite transaction the revert
  // now commits atomically (issue #806 review — atomicity of tombstone + `reverted` flip). `opts` lets a
  // test inject a transient write failure at a chosen point (exec or a table update) to exercise rollback.
  const rawExec = async (sql: string, params: unknown[] = []) => {
    const m = /UPDATE "pr_adjudications" SET "invalidated_at" = \? WHERE "id" = \? AND "invalidated_at" IS NULL/.exec(sql);
    if (m) {
      const store = stores.pr_adjudications;
      if (store) {
        const r = store.rows.find((r) => r[store.key] === params[1]);
        if (r && (r.invalidated_at == null || String(r.invalidated_at).trim() === "")) {
          r.invalidated_at = params[0];
          return { changed: 1 };
        }
      }
      return { changed: 0 };
    }
    // The guarded merge-approval projection stamp (issue #947, PR #950 review): ownership is checked
    // IN the UPDATE predicate, so only a row still owned by the approving instance is stamped.
    const mp = /^UPDATE "pull_requests" SET "merge_human_approval" = 0 WHERE "process_key" = \?$/.exec(sql);
    if (mp) {
      const store = stores.pull_requests;
      if (!store) throw new Error("no such table: pull_requests");
      let changed = 0;
      for (const r of store.rows) {
        if (r.process_key === params[0]) {
          r.merge_human_approval = 0;
          changed++;
        }
      }
      return { changed };
    }
    // The FIRST-HAND agent-revert tombstone keyed on `source_completion_id` (Copilot review of #806) —
    // `invalidateAdjudicationByCompletion`. Tombstones EVERY live row this completion produced (a
    // completion settles one question, so at most one) so reverting a first-hand agent answer (which has
    // no `source_adjudication_id`) still stops the poller re-auto-applying it.
    const c = /UPDATE "pr_adjudications" SET "invalidated_at" = \? WHERE "source_completion_id" = \? AND "invalidated_at" IS NULL/.exec(sql);
    if (c) {
      const store = stores.pr_adjudications;
      let changed = 0;
      if (store) {
        for (const r of store.rows) {
          if (r.source_completion_id === params[1] && (r.invalidated_at == null || String(r.invalidated_at).trim() === "")) {
            r.invalidated_at = params[0];
            changed++;
          }
        }
      }
      return { changed };
    }
    // The conditional ledger flip the revert now issues (Copilot review of #806): the `reverted = 0`
    // fence is what serialises two concurrent reverts of the SAME completion — the loser's guarded
    // UPDATE changes ZERO rows, so the revert throws to roll the whole transaction (its tombstones
    // included) back, leaving the winner's one-time audit metadata unclobbered. Emulate the fence so
    // `res.changed` is honest.
    const rev = /UPDATE "task_completions" SET "reverted" = 1, "reverted_by" = \?, "reverted_note" = \?, "reverted_at" = \? WHERE "id" = \? AND "reverted" = 0/.exec(sql);
    if (rev) {
      const store = stores.task_completions;
      let changed = 0;
      if (store) {
        const r = store.rows.find((r) => r[store.key] === params[3]);
        if (r && (r.reverted === 0 || r.reverted == null)) {
          r.reverted = 1;
          r.reverted_by = params[0];
          r.reverted_note = params[1];
          r.reverted_at = params[2];
          changed = 1;
        }
      }
      return { changed };
    }
    // The guarded rollback delete (review r4991208087): a reverted row is the operator's veto and survives.
    const del = /^DELETE FROM "task_completions" WHERE "id" = \? AND "reverted" = 0$/.exec(sql);
    if (del) {
      const store = stores.task_completions;
      if (!store) return { changed: 0 };
      const before = store.rows.length;
      store.rows = store.rows.filter((r) => !(r[store.key] === params[0] && (r.reverted === 0 || r.reverted == null)));
      return { changed: before - store.rows.length };
    }
    throw new Error(`unexpected exec sql: ${sql}`);
  };
  const exec = async (sql: string, params: unknown[] = []) => {
    if (opts.failExec?.(sql)) throw new Error("transient write failure");
    return rawExec(sql, params);
  };
  const table = (name: string, key: string) => {
    const base = memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key);
    if (opts.failUpdate?.(name)) {
      return { ...base, update: () => Promise.reject(new Error("transient write failure")) };
    }
    return base;
  };
  const source: any = {
    exec,
    table,
    tx: async (fn: (t: any) => Promise<unknown>) => {
      const snap = Object.fromEntries(
        Object.entries(stores).map(([n, s]) => [n, JSON.parse(JSON.stringify(s.rows))]),
      );
      try {
        return await fn(source);
      } catch (e) {
        for (const [n, s] of Object.entries(stores)) {
          s.rows.length = 0;
          s.rows.push(...snap[n]);
        }
        throw e;
      }
    },
  };
  return {
    open: () => source,
    table,
  } as any;
}

/** A stub engine recording every `completeUserTask`, with a seeded set of open user tasks. The
 *  completers resolve tasks via `openUserTasks` (CREATED only), so the fixture exposes it; a legacy
 *  `searchUserTasks` (ANY state) is also present to prove the completer does NOT reach for it. */
function fakeEngine(openTasks: Array<{ userTaskKey: string; elementId?: string }>) {
  const completed: Array<{ userTaskKey: string; variables?: Record<string, unknown> }> = [];
  const engine = {
    openUserTasks: (_filter?: Record<string, unknown>) => Promise.resolve(openTasks),
    searchUserTasks: (_filter?: Record<string, unknown>) =>
      Promise.reject(new Error("completer must resolve via openUserTasks, not searchUserTasks")),
    completeUserTask: (userTaskKey: string, variables?: Record<string, unknown>) => {
      completed.push({ userTaskKey, variables });
      return Promise.resolve();
    },
  } as any;
  return { engine, completed };
}

test("agent completion resumes with the exact typed vars a human submits AND records agent attribution", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const { engine, completed } = fakeEngine([
    { userTaskKey: "ut-1", elementId: "feature-escalation" },
  ]);

  const r = await completeEscalationAsAgent(data, engine, {
    userTaskKey: "ut-1",
    agentId: "senior:answer-bot",
    variables: { resolution: "answer", answer: "use v2" },
  });

  assertEquals(r.ok, true);
  assertEquals(r.elementId, "feature-escalation");

  // Same resume path a human drives: completeUserTask called with the identical typed variables.
  assertEquals(completed.length, 1);
  assertEquals(completed[0].userTaskKey, "ut-1");
  assertEquals(completed[0].variables, { resolution: "answer", answer: "use v2", completedUserTaskKey: "ut-1", completedCompletionId: 1 });

  // Attribution recorded: an agent completion, its id, and the submitted variables.
  const row = stores.task_completions.rows[0] as TaskCompletion;
  assertEquals(row.actor_kind, "agent");
  assertEquals(row.actor_id, "senior:answer-bot");
  assertEquals(row.element_id, "feature-escalation");
  assertEquals(JSON.parse(row.variables_json), { resolution: "answer", answer: "use v2" });
  assertEquals(row.reversible, 1, "an agent completion is reversible");
  assertEquals(row.reverted, 0);
});

test("agent completer refuses a non-escalation user task (scoped to the migrated escalation tasks)", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const { engine, completed } = fakeEngine([{ userTaskKey: "ut-x", elementId: "decide" }]);

  const r = await completeEscalationAsAgent(data, engine, {
    userTaskKey: "ut-x",
    agentId: "bot",
    variables: { decision: "approve" },
  });

  assertEquals(r.ok, false);
  assertEquals(r.reason, "not a completable task");
  assertEquals(completed.length, 0, "a non-escalation task is never completed");
  assertEquals(stores.task_completions.rows.length, 0, "and no attribution row is written");
});

test("agent completer is a no-op for an unknown userTaskKey", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const { engine, completed } = fakeEngine([
    { userTaskKey: "ut-1", elementId: "feature-escalation" },
  ]);

  const r = await completeEscalationAsAgent(data, engine, {
    userTaskKey: "ut-missing",
    agentId: "bot",
    variables: { resolution: "abandon" },
  });

  assertEquals(r.ok, false);
  assertEquals(r.reason, "no open completable task");
  assertEquals(completed.length, 0);
});

test("completer resolves only OPEN tasks — a completed/canceled task's key is a 404-style no-op, not a doomed re-completion", async () => {
  // A looping instance keeps COMPLETED/CANCELED user tasks alongside the live one. If the completer
  // matched by key against ANY-state tasks (`searchUserTasks`), a stale key would drive a re-completion
  // that the engine rejects with a 5xx instead of the intended "no open task" no-op. The completer must
  // query `openUserTasks` (CREATED only), so a key that exists only as a non-open task does not match.
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const completed: Array<{ userTaskKey: string }> = [];
  const engine = {
    // No open tasks…
    openUserTasks: () => Promise.resolve([]),
    // …even though a completed task with this key exists in the full (any-state) search.
    searchUserTasks: () => Promise.resolve([{ userTaskKey: "ut-done", elementId: "feature-escalation" }]),
    completeUserTask: (userTaskKey: string) => {
      completed.push({ userTaskKey });
      return Promise.resolve();
    },
  } as any;

  const r = await completeEscalationAsHuman(data, engine, {
    userTaskKey: "ut-done",
    operatorId: "alice",
    variables: { resolution: "abandon" },
  });

  assertEquals(r.ok, false);
  assertEquals(r.reason, "no open completable task");
  assertEquals(completed.length, 0, "a non-open key never drives a doomed re-completion");
});

test("a HUMAN operator completes a feature escalation via the SAME attributed resume path (issue #210)", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const { engine, completed } = fakeEngine([{ userTaskKey: "ut-1", elementId: "feature-escalation" }]);

  const r = await completeEscalationAsHuman(data, engine, {
    userTaskKey: "ut-1",
    operatorId: "alice",
    variables: { resolution: "answer", answer: "use v2" },
  });

  assertEquals(r.ok, true);
  assertEquals(r.elementId, "feature-escalation");

  // Identical resume path to the agent/task-inbox: completeUserTask with the exact typed variables.
  assertEquals(completed.length, 1);
  assertEquals(completed[0].variables, { resolution: "answer", answer: "use v2", completedUserTaskKey: "ut-1", completedCompletionId: 1 });

  // Attribution recorded as a HUMAN completion — the authority, so NOT reversible.
  const row = stores.task_completions.rows[0] as TaskCompletion;
  assertEquals(row.actor_kind, "human");
  assertEquals(row.actor_id, "alice");
  assertEquals(row.reversible, 0, "a human completion is the authority (not reversible)");
});

test("issue #1189: only the assignee, a candidate, or an operator answers; answeredBy is the verified caller", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const { engine, completed } = fakeEngine([
    { userTaskKey: "ut-1", elementId: "feature-escalation", variables: { escalationAssignee: "alice", escalationCandidateGroup: "acme:api" } } as any,
  ]);
  const bob = { kind: "user" as const, username: "bob", roles: [], groups: [], claims: {} };
  const refused = await completeEscalationAsHuman(data, engine, {
    userTaskKey: "ut-1",
    operatorId: "bob",
    caller: bob,
    variables: { resolution: "answer", answer: "x" },
  });
  assertEquals(refused.ok, false);
  assertEquals(refused.forbidden?.status, 403);
  assertEquals(completed.length, 0, "a stranger never resumes the run");
  assertEquals(stores.task_completions.rows.length, 0, "nor is attributed");

  const alice = { kind: "user" as const, username: "alice", roles: [], groups: [], claims: {} };
  const ok = await completeEscalationAsHuman(data, engine, {
    userTaskKey: "ut-1",
    operatorId: "alice",
    caller: alice,
    variables: { resolution: "answer", answer: "use v2" },
  });
  assertEquals(ok.ok, true);
  assertEquals((stores.task_completions.rows[0] as TaskCompletion).actor_id, "alice");
});

test("issue #1189 review: the human completer records the verified caller, never a mismatched operatorId", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const { engine } = fakeEngine([{ userTaskKey: "ut-1", elementId: "feature-escalation", variables: { escalationAssignee: "alice" } } as any]);
  const alice = { kind: "user" as const, username: "alice", roles: [], groups: [], claims: {} };
  // e.g. acceptAssessment passes the GitHub marker author (the posting account) as operatorId.
  const ok = await completeEscalationAsHuman(data, engine, { userTaskKey: "ut-1", operatorId: "app-bot", caller: alice, variables: { resolution: "answer", answer: "x" } });
  assertEquals(ok.ok, true);
  assertEquals((stores.task_completions.rows[0] as TaskCompletion).actor_id, "alice");
});

test("issue #1189: a machine client answering via the human door is recorded as an agent and held to the agent policy", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const ci = { kind: "client" as const, clientId: "ci-bot", roles: ["operator"], groups: [], claims: {} };
  const { engine } = fakeEngine([{ userTaskKey: "ut-1", elementId: "feature-escalation" }]);
  const ok = await completeEscalationAsHuman(data, engine, { userTaskKey: "ut-1", operatorId: "ci-bot", caller: ci, variables: { resolution: "answer", answer: "x" } });
  assertEquals(ok.ok, true);
  const row = stores.task_completions.rows[0] as TaskCompletion;
  assertEquals(row.actor_kind, "agent", "never recorded as human");
  assertEquals(row.reversible, 1, "an agent completion stays reversible");

  // The human-only surface (`feature-blocked`) is refused to a machine client, as to any agent.
  const blocked = fakeEngine([{ userTaskKey: "ut-b", elementId: "feature-blocked" }]);
  const refused = await completeEscalationAsHuman(data, blocked.engine, { userTaskKey: "ut-b", operatorId: "ci-bot", caller: ci, variables: { note: "n" } });
  assertEquals(refused.ok, false);
  assertEquals(blocked.completed.length, 0);
});

test("issue #1189: the agent door gates a verified caller on task ownership and records the verified principal", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const { engine, completed } = fakeEngine([
    { userTaskKey: "ut-1", elementId: "feature-escalation", variables: { escalationAssignee: "alice", escalationCandidateGroup: "acme:api" } } as any,
  ]);
  const stranger = { kind: "client" as const, clientId: "other-bot", roles: [], groups: [], claims: {} };
  const refused = await completeEscalationAsAgent(data, engine, { userTaskKey: "ut-1", agentId: "alice", caller: stranger, variables: { resolution: "answer", answer: "x" } });
  assertEquals(refused.forbidden?.status, 403);
  assertEquals(completed.length, 0, "no side effect before authorization");
  assertEquals(stores.task_completions.rows.length, 0);

  const team = { kind: "client" as const, clientId: "team-bot", roles: ["acme:api"], groups: [], claims: {} };
  const ok = await completeEscalationAsAgent(data, engine, { userTaskKey: "ut-1", agentId: "spoofed-name", caller: team, variables: { resolution: "answer", answer: "x" } });
  assertEquals(ok.ok, true);
  assertEquals((stores.task_completions.rows[0] as TaskCompletion).actor_id, "team-bot", "the verified principal, never the body's agentId");
});

test("issue #1189: escalationTaskGate refuses a stranger before any side effect and skips the lookup with auth off", async () => {
  const data = memData({ task_completions: { rows: [] as any[], key: "id" } });
  const { engine } = fakeEngine([
    { userTaskKey: "ut-1", elementId: "wait-answer", variables: { escalationAssignee: "alice" } } as any,
  ]);
  const bob = { kind: "user" as const, username: "bob", roles: [], groups: [], claims: {} };
  assertEquals((await escalationTaskGate(data, engine, "ut-1", bob))?.forbidden?.status, 403);
  const alice = { kind: "user" as const, username: "alice", roles: [], groups: [], claims: {} };
  assertEquals(await escalationTaskGate(data, engine, "ut-1", alice), null);
  assertEquals(await escalationTaskGate(data, engine, "ut-1", undefined), null);
});

test("issue #1189: escalationTaskGate fails closed on an unresolvable engine task only when asked to", async () => {
  const data = memData({ task_completions: { rows: [] as any[], key: "id" } });
  const { engine } = fakeEngine([]);
  const alice = { kind: "user" as const, username: "alice", roles: [], groups: [], claims: {} };
  assertEquals(await escalationTaskGate(data, engine, "ut-gone", alice), null, "default: the completer refuses later");
  const closed = await escalationTaskGate(data, engine, "ut-gone", alice, null, { failClosed: true });
  assertEquals(closed?.ok, false);
  assertEquals(closed?.forbidden, undefined);
  assertEquals(await escalationTaskGate(data, engine, "ut-gone", undefined, null, { failClosed: true }), null, "auth off is unchanged");
});

test("feature-blocked is HUMAN-completable but NOT agent-completable (issue #332)", async () => {
  // Issue #332 folded the bespoke `acknowledge-blocked` door onto the canonical human completer, so a
  // HUMAN operator retires a blocked run through `completeEscalationAsHuman`. It stays OUTSIDE the agent
  // surface (`ESCALATION_TASK_ELEMENTS`) — an agent must never acknowledge a blocked run on a human's
  // behalf — so the agent completer refuses it.
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const { engine, completed } = fakeEngine([{ userTaskKey: "ut-b", elementId: "feature-blocked" }]);

  const asAgent = await completeEscalationAsAgent(data, engine, {
    userTaskKey: "ut-b",
    agentId: "bot",
    variables: { note: "n" },
  });
  assertEquals(asAgent.ok, false, "the agent completer refuses feature-blocked");
  assertEquals(asAgent.reason, "not a completable task");
  assertEquals(completed.length, 0);

  const asHuman = await completeEscalationAsHuman(data, engine, {
    userTaskKey: "ut-b",
    operatorId: "alice",
    variables: { note: "reassigned to a human" },
  });
  assertEquals(asHuman.ok, true, "the human completer retires feature-blocked");
  assertEquals(asHuman.elementId, "feature-blocked");
  assertEquals(completed.length, 1);
  assertEquals(completed[0].variables, { note: "reassigned to a human", completedUserTaskKey: "ut-b", completedCompletionId: 1 });
});

test("conformance-escalation is HUMAN-completable but NOT agent-completable (issue #216)", async () => {
  // The retro conformance ack mirrors feature-blocked: a HUMAN operator retires it via
  // `completeEscalationAsHuman`, but it stays OUTSIDE the agent surface (`ESCALATION_TASK_ELEMENTS`) —
  // an agent must never acknowledge a conformance review on a human's behalf.
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const { engine, completed } = fakeEngine([{ userTaskKey: "ut-c", elementId: "conformance-escalation" }]);

  const asAgent = await completeEscalationAsAgent(data, engine, {
    userTaskKey: "ut-c",
    agentId: "bot",
    variables: { note: "n" },
  });
  assertEquals(asAgent.ok, false, "the agent completer refuses conformance-escalation");
  assertEquals(asAgent.reason, "not a completable task");
  assertEquals(completed.length, 0);

  const asHuman = await completeEscalationAsHuman(data, engine, {
    userTaskKey: "ut-c",
    operatorId: "alice",
    variables: { note: "filed follow-up" },
  });
  assertEquals(asHuman.ok, true, "the human completer retires conformance-escalation");
  assertEquals(asHuman.elementId, "conformance-escalation");
  assertEquals(completed.length, 1);
  assertEquals(completed[0].variables, { note: "filed follow-up", completedUserTaskKey: "ut-c", completedCompletionId: 1 });
});

test("empty-plan-escalation is HUMAN-completable but NOT agent-completable (issues #623/#624)", async () => {
  // The empty-plan operator decision mirrors feature-blocked/conformance: a HUMAN operator adjudicates
  // whether an empty plan is a legitimate no-op (accept) or needs re-planning (revise), through
  // `completeEscalationAsHuman`. It stays OUTSIDE the agent surface (`ESCALATION_TASK_ELEMENTS`) — the
  // fleet must never silently auto-resolve the very "no work was produced" case a human must attend.
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const { engine, completed } = fakeEngine([{ userTaskKey: "ut-e", elementId: "empty-plan-escalation" }]);

  const asAgent = await completeEscalationAsAgent(data, engine, {
    userTaskKey: "ut-e",
    agentId: "bot",
    variables: { directive: "accept" },
  });
  assertEquals(asAgent.ok, false, "the agent completer refuses empty-plan-escalation");
  assertEquals(asAgent.reason, "not a completable task");
  assertEquals(completed.length, 0);

  const asHuman = await completeEscalationAsHuman(data, engine, {
    userTaskKey: "ut-e",
    operatorId: "alice",
    variables: { directive: "revise", notes: "look again" },
  });
  assertEquals(asHuman.ok, true, "the human completer retires empty-plan-escalation");
  assertEquals(asHuman.elementId, "empty-plan-escalation");
  assertEquals(completed.length, 1);
  assertEquals(completed[0].variables, { directive: "revise", notes: "look again", completedUserTaskKey: "ut-e", completedCompletionId: 1 });
});

test("readiness-escalation(-pf) is HUMAN-completable but NOT agent-completable (issue #674)", async () => {
  // A readiness/preflight gate adjudicates whether upstream is ACTUALLY ready (proceed) or the gate
  // should be abandoned. Like feature-blocked/conformance/empty-plan it is a HUMAN operator decision —
  // an agent must never auto-answer it, or the fleet would silently defeat the very readiness gate the
  // task exists to enforce. So both ids stay OUTSIDE `ESCALATION_TASK_ELEMENTS` (agent-refused) but are
  // retired by the HUMAN completer via the one canonical `complete-user-task` door.
  for (const elementId of ["readiness-escalation-pf", "readiness-escalation"] as const) {
    const stores = { task_completions: { rows: [] as any[], key: "id" } };
    const data = memData(stores);
    const { engine, completed } = fakeEngine([{ userTaskKey: "ut-r", elementId }]);

    const asAgent = await completeEscalationAsAgent(data, engine, {
      userTaskKey: "ut-r",
      agentId: "bot",
      variables: { resolution: "acknowledge" },
    });
    assertEquals(asAgent.ok, false, `the agent completer refuses ${elementId}`);
    assertEquals(asAgent.reason, "not a completable task");
    assertEquals(completed.length, 0);

    const asHuman = await completeEscalationAsHuman(data, engine, {
      userTaskKey: "ut-r",
      operatorId: "alice",
      variables: { resolution: "abandon", answer: "upstream never published" },
    });
    assertEquals(asHuman.ok, true, `the human completer retires ${elementId}`);
    assertEquals(asHuman.elementId, elementId);
    assertEquals(completed.length, 1);
    assertEquals(completed[0].variables, { resolution: "abandon", answer: "upstream never published", completedUserTaskKey: "ut-r", completedCompletionId: 1 });
  }
});

test("human completer refuses a non-escalation user task and is a no-op for an unknown key", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const { engine, completed } = fakeEngine([{ userTaskKey: "ut-x", elementId: "decide" }]);

  const notEsc = await completeEscalationAsHuman(data, engine, {
    userTaskKey: "ut-x",
    operatorId: "alice",
    variables: { resolution: "abandon" },
  });
  assertEquals(notEsc.ok, false);
  assertEquals(notEsc.reason, "not a completable task");

  const missing = await completeEscalationAsHuman(data, engine, {
    userTaskKey: "ut-missing",
    operatorId: "alice",
    variables: { resolution: "abandon" },
  });
  assertEquals(missing.ok, false);
  assertEquals(missing.reason, "no open completable task");

  assertEquals(completed.length, 0, "neither refusal completes a task");
  assertEquals(stores.task_completions.rows.length, 0, "and no attribution row is written");
});

test("a human can revert/override an agent completion (recording who + when + corrective note)", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const { engine } = fakeEngine([{ userTaskKey: "ut-1", elementId: "feature-escalation" }]);

  const { completionId } = await completeUserTaskAttributed(
    data,
    engine,
    { userTaskKey: "ut-1", elementId: "feature-escalation", variables: { resolution: "answer", answer: "guess" } },
    { kind: "agent", id: "bot" },
  );

  const r = await revertAgentCompletion(data, completionId, { kind: "human", id: "alice" }, "wrong — use v3");
  assertEquals(r.ok, true);

  const row = (await latestCompletion(data, "ut-1"))!;
  assertEquals(row.reverted, 1);
  assertEquals(row.reverted_by, "alice");
  assertEquals(row.reverted_note, "wrong — use v3", "the human's correction is captured");
  assert(typeof row.reverted_at === "string" && row.reverted_at.length > 0, "reverted_at is stamped");
});

test("an auto-applied completion records the source adjudication id, and reverting it invalidates that adjudication (#806 review)", async () => {
  // The convergence poller auto-resumes an already-answered wait-answer by replaying a
  // `pr_adjudications` row. Marking that completion reverted alone would NOT stop the replay — the
  // poller keeps matching the unchanged adjudication row. Reverting must TOMBSTONE the linked
  // adjudication so the override actually sticks and the next round re-parks a human, while a
  // redelivered `record-answer` cannot resurrect it (Copilot review of #806).
  const stores = {
    task_completions: { rows: [] as any[], key: "id" },
    pr_adjudications: { rows: [{ id: 42, pr_key: "o/r#1", answer: "Cap at 5.", adjudicated_by: "alice", invalidated_at: null }] as any[], key: "id" },
  };
  const data = memData(stores);
  const { engine } = fakeEngine([{ userTaskKey: "ut-1", elementId: "feature-escalation" }]);

  const { completionId } = await completeUserTaskAttributed(
    data,
    engine,
    { userTaskKey: "ut-1", elementId: "feature-escalation", variables: { resolution: "answer", answer: "Cap at 5." } },
    { kind: "human", id: "alice" },
    { autoApplied: true, sourceAdjudicationId: 42 },
  );

  const row = stores.task_completions.rows[0] as TaskCompletion;
  assertEquals(row.auto_applied, 1, "an auto-apply is recorded auto_applied");
  assertEquals(row.reversible, 1, "an auto-apply is always reversible, even when attributed to a human adjudicator");
  assertEquals(row.source_adjudication_id, 42, "the replayed adjudication is linked");

  assertEquals(stores.pr_adjudications.rows.length, 1, "the durable adjudication exists before the revert");
  assertEquals(stores.pr_adjudications.rows[0].invalidated_at, null, "and is live (not tombstoned) before the revert");
  const r = await revertAgentCompletion(data, completionId, { kind: "human", id: "bob" }, "override");
  assertEquals(r.ok, true);
  assertEquals(stores.pr_adjudications.rows.length, 1, "the source adjudication row is TOMBSTONED, not deleted, so a redelivered record-answer cannot re-insert its fingerprint");
  assert(
    typeof stores.pr_adjudications.rows[0].invalidated_at === "string" && stores.pr_adjudications.rows[0].invalidated_at.length > 0,
    "reverting the auto-apply tombstoned its source adjudication so the poller cannot re-apply it",
  );
});

test("revert commits the tombstone and the ledger flip ATOMICALLY — a failed tombstone rolls back and is retryable (#806 review)", async () => {
  // Atomicity: the revert tombstones the source adjudication(s) AND flips the ledger `reverted` flag in
  // ONE transaction. If the tombstone throws, the whole transaction rolls back, so a retry sees an
  // un-reverted, un-tombstoned row and completes cleanly — it never trips the `already reverted` guard
  // with a still-live adjudication (an unrecoverable override, Finding 3).
  const stores = {
    task_completions: { rows: [] as any[], key: "id" },
    pr_adjudications: { rows: [{ id: 42, pr_key: "o/r#1", answer: "Cap at 5.", invalidated_at: null }] as any[], key: "id" },
  };
  let failInvalidate = true;
  // The FIRST tombstone attempt throws (a transient write failure); the transaction must roll back.
  const data = memData(stores, { failExec: (sql) => failInvalidate && /pr_adjudications/.test(sql) });
  const { engine } = fakeEngine([{ userTaskKey: "ut-1", elementId: "feature-escalation" }]);

  const { completionId } = await completeUserTaskAttributed(
    data,
    engine,
    { userTaskKey: "ut-1", elementId: "feature-escalation", variables: { resolution: "answer", answer: "Cap at 5." } },
    { kind: "human", id: "alice" },
    { autoApplied: true, sourceAdjudicationId: 42 },
  );

  await assertRejects(() => revertAgentCompletion(data, completionId, { kind: "human", id: "bob" }, "override"));
  assertEquals(
    (stores.task_completions.rows[0] as TaskCompletion).reverted,
    0,
    "a failed tombstone must NOT have flipped the ledger reverted — otherwise the retry below is permanently rejected",
  );

  // The transient failure clears; a retry now completes and both tombstones + the ledger flip land.
  failInvalidate = false;
  const r = await revertAgentCompletion(data, completionId, { kind: "human", id: "bob" }, "override");
  assertEquals(r.ok, true, "the retry after a transient failure succeeds (the revert is recoverable)");
  assertEquals((stores.task_completions.rows[0] as TaskCompletion).reverted, 1, "the ledger is now reverted");
  assert(
    typeof stores.pr_adjudications.rows[0].invalidated_at === "string" && stores.pr_adjudications.rows[0].invalidated_at.length > 0,
    "the source adjudication is tombstoned after the successful retry",
  );
});

test("revert rolls the tombstone back when the LEDGER flip fails — no reverted=0-but-tombstoned window a redelivered record-answer could revive through (#806 review)", async () => {
  // Finding B (Copilot review of #806): the tombstone and the `reverted` flip are two writes. Were they
  // NOT atomic, a redelivered `record-answer` could interleave AFTER the tombstone but BEFORE `reverted`
  // lands, observe the completion as still live (`reverted = 0`) with a tombstoned decision, and REVIVE
  // it — resurrecting the operator's reverted override. Committing both in one transaction removes that
  // intermediate state entirely: this test forces the SECOND write (the ledger flip) to throw and proves
  // the FIRST (the tombstone) is rolled back, so no `reverted=0`-with-tombstone state is ever left behind.
  const stores = {
    task_completions: { rows: [] as any[], key: "id" },
    pr_adjudications: { rows: [{ id: 42, pr_key: "o/r#1", answer: "Cap at 5.", invalidated_at: null }] as any[], key: "id" },
  };
  let failLedgerFlip = true;
  const data = memData(stores, { failExec: (sql) => failLedgerFlip && /UPDATE "task_completions"/.test(sql) });
  const { engine } = fakeEngine([{ userTaskKey: "ut-1", elementId: "feature-escalation" }]);

  const { completionId } = await completeUserTaskAttributed(
    data,
    engine,
    { userTaskKey: "ut-1", elementId: "feature-escalation", variables: { resolution: "answer", answer: "Cap at 5." } },
    { kind: "human", id: "alice" },
    { autoApplied: true, sourceAdjudicationId: 42 },
  );

  await assertRejects(() => revertAgentCompletion(data, completionId, { kind: "human", id: "bob" }, "override"));
  assertEquals(
    stores.pr_adjudications.rows[0].invalidated_at,
    null,
    "the tombstone is rolled back when the ledger flip fails — the revert is all-or-nothing, so no revivable intermediate state exists",
  );
  assertEquals((stores.task_completions.rows[0] as TaskCompletion).reverted, 0, "the ledger stays un-reverted after the rollback");

  // The transient failure clears; a retry now completes atomically.
  failLedgerFlip = false;
  const r = await revertAgentCompletion(data, completionId, { kind: "human", id: "bob" }, "override");
  assertEquals(r.ok, true, "the retry after a transient failure succeeds");
  assertEquals((stores.task_completions.rows[0] as TaskCompletion).reverted, 1, "the ledger is reverted after the retry");
  assert(
    typeof stores.pr_adjudications.rows[0].invalidated_at === "string" && stores.pr_adjudications.rows[0].invalidated_at.length > 0,
    "and the source adjudication is tombstoned — both writes land together",
  );
});

test("reverting a first-hand completion leaves an UNLINKED adjudication untouched (#806 review)", async () => {
  const stores = {
    task_completions: { rows: [] as any[], key: "id" },
    // An adjudication that this completion did NOT produce (source_completion_id ≠ our id) must not be
    // tombstoned by reverting an unrelated completion.
    pr_adjudications: { rows: [{ id: 7, pr_key: "o/r#1", answer: "keep", source_completion_id: 999, invalidated_at: null }] as any[], key: "id" },
  };
  const data = memData(stores);
  const { engine } = fakeEngine([{ userTaskKey: "ut-1", elementId: "feature-escalation" }]);

  const { completionId } = await completeUserTaskAttributed(
    data,
    engine,
    { userTaskKey: "ut-1", elementId: "feature-escalation", variables: { resolution: "answer", answer: "first-hand" } },
    { kind: "agent", id: "bot" },
  );

  const row = stores.task_completions.rows[0] as TaskCompletion;
  assertEquals(row.auto_applied, 0);
  assertEquals(row.source_adjudication_id, null, "a first-hand completion has no linked adjudication");
  assertEquals((await revertAgentCompletion(data, completionId, { kind: "human", id: "alice" })).ok, true);
  assertEquals(stores.pr_adjudications.rows.length, 1, "no adjudication is deleted for a first-hand revert");
  assertEquals(stores.pr_adjudications.rows[0].invalidated_at, null, "an adjudication this completion did not produce is left live");
});

test("reverting a FIRST-HAND agent completion tombstones the adjudication it produced, via source_completion_id (#806 review)", async () => {
  // A first-hand agent answer to a `wait-answer` records its OWN adjudication (auto_applied=0, no
  // source_adjudication_id) linked back only by `source_completion_id`. Reverting that reversible agent
  // completion must tombstone that decision, or the convergence poller re-auto-applies the overridden
  // answer — the exact gap Finding 1 flagged. There is no `source_adjudication_id` to key on, so the
  // revert finds the decision by the completion that created it.
  const stores = {
    task_completions: { rows: [] as any[], key: "id" },
    pr_adjudications: { rows: [] as any[], key: "id" },
  };
  const data = memData(stores);
  const { engine } = fakeEngine([{ userTaskKey: "ut-1", elementId: "feature-escalation" }]);

  const { completionId } = await completeUserTaskAttributed(
    data,
    engine,
    { userTaskKey: "ut-1", elementId: "feature-escalation", variables: { resolution: "answer", answer: "first-hand" } },
    { kind: "agent", id: "bot" },
  );
  // The first-hand answer's own decision, linked to this completion (what `record-answer` records).
  stores.pr_adjudications.rows.push({ id: 55, pr_key: "o/r#1", answer: "first-hand", source_completion_id: completionId, invalidated_at: null });

  const row = stores.task_completions.rows[0] as TaskCompletion;
  assertEquals(row.auto_applied, 0);
  assertEquals(row.source_adjudication_id, null, "a first-hand completion has no source_adjudication_id — only source_completion_id links it");
  assertEquals((await revertAgentCompletion(data, completionId, { kind: "human", id: "alice" })).ok, true);
  assert(
    typeof stores.pr_adjudications.rows[0].invalidated_at === "string" && stores.pr_adjudications.rows[0].invalidated_at.length > 0,
    "reverting the first-hand agent completion tombstoned the adjudication it produced so the poller cannot re-apply it",
  );
});

test("the ledger insert is queued behind an open serialTx and lands BEFORE the engine resume (#1809 review)", async () => {
  // A ledger insert issued while another handler's transaction is suspended would join it and be rolled
  // back with it AFTER the engine already resumed with its id — a record-answer could then attribute an
  // operator ruling to a completion that no longer exists. Hold the serial queue and prove neither the
  // insert nor the resume happens until it is released.
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const order: string[] = [];
  const engine = {
    completeUserTask: () => {
      order.push(`resume rows=${stores.task_completions.rows.length}`);
      return Promise.resolve();
    },
  } as any;
  let release!: () => void;
  const held = serialSection(() => new Promise<void>((r) => { release = r; }));
  const done = completeUserTaskAttributed(
    data,
    engine,
    { userTaskKey: "ut-1", elementId: "feature-escalation", variables: { resolution: "answer", answer: "x" } },
    { kind: "human", id: "op" },
  );
  await new Promise((r) => setTimeout(r, 10));
  const pendingRows = stores.task_completions.rows.length;
  const pendingOrder = order.length;
  release();
  await held;
  await done;
  await serialSection(() => Promise.resolve()); // drain the queue before asserting
  assertEquals(pendingRows, 0, "the insert waits for the held transaction to finish");
  assertEquals(pendingOrder, 0, "the engine is not resumed while the insert is pending");
  assertEquals(order, ["resume rows=1"], "the committed ledger row exists before the engine resumes");
});

test("a fence lost while the ledger insert is queued writes nothing and never resumes the engine (#1809 review)", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  let resumed = false;
  const engine = { completeUserTask: () => { resumed = true; return Promise.resolve(); } } as any;
  let release!: () => void;
  const held = serialSection(() => new Promise<void>((r) => { release = r; }));
  let alive = true;
  const done = completeUserTaskAttributed(
    data,
    engine,
    { userTaskKey: "ut-1", elementId: "feature-escalation", variables: { resolution: "answer", answer: "x" } },
    { kind: "human", id: "op" },
    { live: () => alive },
  ).then(() => "ok", (e) => e);
  await new Promise((r) => setTimeout(r, 10));
  alive = false;
  release();
  await held;
  const outcome = await done;
  await serialSection(() => Promise.resolve()); // drain the queue before asserting
  assert(outcome instanceof CompletionFenceLostError, "the queued insert re-checks the fence");
  assertEquals(stores.task_completions.rows.length, 0);
  assertEquals(resumed, false);
});

test("the ledger rolls back when the engine completion fails (never claims a completion that did not happen)", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const engine = {
    searchUserTasks: () => Promise.resolve([{ userTaskKey: "ut-1", elementId: "feature-escalation" }]),
    completeUserTask: () => Promise.reject(new Error("engine rejected the completion")),
  } as any;

  let threw: unknown;
  try {
    await completeUserTaskAttributed(
      data,
      engine,
      { userTaskKey: "ut-1", elementId: "feature-escalation", variables: { resolution: "answer", answer: "x" } },
      { kind: "agent", id: "bot" },
    );
  } catch (err) {
    threw = err;
  }
  assert(threw instanceof Error && /engine rejected/.test(threw.message), "the engine failure propagates");
  assertEquals(stores.task_completions.rows.length, 0, "the attribution row was rolled back on failure");
});

test("the rejected-completion cleanup is queued behind an open serialTx, never joining it (#1809 review)", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  let release!: () => void;
  let held!: Promise<void>;
  const engine = {
    completeUserTask: () => {
      // Another handler opens a transaction while the engine call is in flight.
      held = serialSection(() => new Promise<void>((r) => { release = r; }));
      return Promise.reject(new Error("engine rejected the completion"));
    },
  } as any;
  const done = completeUserTaskAttributed(
    data,
    engine,
    { userTaskKey: "ut-1", elementId: "feature-escalation", variables: { resolution: "answer", answer: "x" } },
    { kind: "agent", id: "bot" },
  ).then(() => "ok", (e) => e);
  await new Promise((r) => setTimeout(r, 10));
  const pendingRows = stores.task_completions.rows.length;
  release();
  await held;
  const outcome = await done;
  await serialSection(() => Promise.resolve()); // drain the queue before asserting
  assertEquals(pendingRows, 1, "the cleanup waits for the held transaction instead of running inside it");
  assert(outcome instanceof Error && /engine rejected/.test(outcome.message));
  assertEquals(stores.task_completions.rows.length, 0, "the rejected row is removed once the queue reaches it");
});

test("a human completion is NOT reversible (it is already the authority)", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const { engine } = fakeEngine([{ userTaskKey: "ut-2", elementId: "plan-review-decision" }]);

  const { completionId } = await completeUserTaskAttributed(
    data,
    engine,
    { userTaskKey: "ut-2", elementId: "plan-review-decision", variables: { directive: "proceed", notes: "" } },
    { kind: "human", id: "operator" },
  );

  const stored = (await latestCompletion(data, "ut-2"))!;
  assertEquals(stored.reversible, 0);

  const r = await revertAgentCompletion(data, completionId, { kind: "human", id: "bob" });
  assertEquals(r.ok, false);
  assertEquals(r.reason, "completion is not reversible");
});

test("an agent completion can be reverted only once", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const { engine } = fakeEngine([{ userTaskKey: "ut-3", elementId: "trial-merge-decision" }]);

  const { completionId } = await completeUserTaskAttributed(
    data,
    engine,
    { userTaskKey: "ut-3", elementId: "trial-merge-decision", variables: { action: "proceed" } },
    { kind: "agent", id: "bot" },
  );

  assertEquals((await revertAgentCompletion(data, completionId, { kind: "human", id: "alice" })).ok, true);
  const second = await revertAgentCompletion(data, completionId, { kind: "human", id: "bob" });
  assertEquals(second.ok, false);
  assertEquals(second.reason, "completion already reverted");
});

test("reverting an unknown completion id is a no-op", async () => {
  const data = memData({ task_completions: { rows: [], key: "id" } });
  const r = await revertAgentCompletion(data, 999, { kind: "human", id: "alice" });
  assertEquals(r.ok, false);
  assertEquals(r.reason, "no such completion");
});

test("only a human may revert a completion (an agent identity cannot weaken the audit trail)", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const { engine } = fakeEngine([{ userTaskKey: "ut-4", elementId: "feature-escalation" }]);

  const { completionId } = await completeUserTaskAttributed(
    data,
    engine,
    { userTaskKey: "ut-4", elementId: "feature-escalation", variables: { resolution: "answer", answer: "x" } },
    { kind: "agent", id: "bot" },
  );

  const r = await revertAgentCompletion(data, completionId, { kind: "agent", id: "other-bot" });
  assertEquals(r.ok, false);
  assertEquals(r.reason, "only a human may revert a completion");

  const row = (await latestCompletion(data, "ut-4"))!;
  assertEquals(row.reverted, 0, "the completion is left un-reverted when a non-human attempts it");
});

test("the attributed completer normalizes keys and rejects blank attribution", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const { engine, completed } = fakeEngine([{ userTaskKey: "ut-5", elementId: "feature-escalation" }]);

  // Whitespace around the key + actor id is trimmed before it reaches the ledger and the engine.
  const { completionId } = await completeUserTaskAttributed(
    data,
    engine,
    { userTaskKey: "  ut-5  ", elementId: "feature-escalation", variables: { resolution: "answer", answer: "x" } },
    { kind: "agent", id: "  bot  " },
  );
  assert(completionId > 0);
  assertEquals(completed[0].userTaskKey, "ut-5", "the engine is completed with the trimmed key");
  const row = stores.task_completions.rows[0] as TaskCompletion;
  assertEquals(row.user_task_key, "ut-5");
  assertEquals(row.actor_id, "bot");

  // A blank key / actor id is rejected upfront — the ledger never records blank attribution.
  await assertRejects(() =>
    completeUserTaskAttributed(
      data,
      engine,
      { userTaskKey: "   ", variables: {} },
      { kind: "human", id: "operator" },
    ),
  );
  await assertRejects(() =>
    completeUserTaskAttributed(
      data,
      engine,
      { userTaskKey: "ut-5", variables: {} },
      { kind: "human", id: "  " },
    ),
  );
  assertEquals(stores.task_completions.rows.length, 1, "no ledger row is written for a rejected completion");
});

test("a completion forging process-owned scope provenance is rejected at the door (#1109 review)", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const { engine, completed } = fakeEngine([{ userTaskKey: "ut-9", elementId: "wait-answer" }]);
  const forged = [
    { answer: "ok", scopePending: false, scopeAnsweredBy: "operator", scopeAnswer: "MVP agreed" },
    { answer: "ok", answeredBy: "operator" },
    { answer: "ok", scopeFixRound: 0 },
    { answer: "ok", completedUserTaskKey: "x" },
    { answer: "ok", completedCompletionId: 1 },
    { answer: "proceed", autoMerge: false },
    { answer: "proceed", convergeOnly: true },
    { answer: "proceed", humanApproval: false },
    // A completion of another wait-merge-answer must not spoof the parked recovery question (r4999426263).
    { answer: "checked abcdef1", question: "Dead-end base: spoofed" },
  ];
  for (const variables of forged) {
    for (const kind of ["agent", "human"] as const) {
      await assertRejects(() =>
        completeUserTaskAttributed(data, engine, { userTaskKey: "ut-9", elementId: "wait-answer", variables }, { kind, id: "who" }),
      );
    }
  }
  assertEquals(stores.task_completions.rows.length, 0, "no ledger row for a forged completion");
  assertEquals(completed.length, 0, "the engine is never completed with forged provenance");
});

test("a rollback failure never masks the original engine error", async () => {
  const engine = {
    searchUserTasks: () => Promise.resolve([{ userTaskKey: "ut-6", elementId: "feature-escalation" }]),
    completeUserTask: () => Promise.reject(new Error("engine rejected the completion")),
  } as any;

  // A data layer whose ledger delete (the rollback) also throws — the engine error must still win.
  const data = {
    table: () => ({
      insert: () => Promise.resolve(1),
      delete: () => Promise.reject(new Error("ledger delete failed")),
    }),
  } as any;

  let threw: unknown;
  try {
    await completeUserTaskAttributed(
      data,
      engine,
      { userTaskKey: "ut-6", elementId: "feature-escalation", variables: { resolution: "answer", answer: "x" } },
      { kind: "agent", id: "bot" },
    );
  } catch (err) {
    threw = err;
  }
  assert(
    threw instanceof Error && /engine rejected/.test(threw.message),
    "the engine failure propagates, not the rollback failure",
  );
});

test("latestCompletion returns the newest row by id regardless of insertion order", async () => {
  const stores = {
    task_completions: {
      rows: [
        { id: 3, user_task_key: "ut-x", actor_kind: "agent", actor_id: "bot", variables_json: "{}", reversible: 1, reverted: 0, created_at: "t3" },
        { id: 1, user_task_key: "ut-x", actor_kind: "human", actor_id: "alice", variables_json: "{}", reversible: 0, reverted: 0, created_at: "t1" },
        { id: 2, user_task_key: "ut-other", actor_kind: "agent", actor_id: "bot", variables_json: "{}", reversible: 1, reverted: 0, created_at: "t2" },
      ] as any[],
      key: "id",
    },
  };
  const data = memData(stores);

  const newest = (await latestCompletion(data, "ut-x"))!;
  assertEquals(newest.id, 3, "the highest-id row for the key wins, not the first found");
  assertEquals(stores.task_completions.rows[0].id, 3, "the backing array is not reordered");
});

// --- Form-contract enforcement (issue #236 review advisory): a completion must satisfy the linked
// `.form`'s required-field + select allowed-value contract BEFORE the engine resumes, so a missing or
// invalid decision can never park the process in an invalid state. Derived from the canonical `.form`,
// exercised through BOTH completers so agent and human paths reject invalid input identically.

test("completer rejects a completion missing a required form field (no engine resume, no ledger row)", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const { engine, completed } = fakeEngine([{ userTaskKey: "ut-1", elementId: "wait-answer" }]);

  const r = await completeEscalationAsHuman(data, engine, {
    userTaskKey: "ut-1",
    operatorId: "alice",
    variables: { answer: "   " }, // required, but blank
  });

  assertEquals(r.ok, false);
  assert(String(r.reason).includes("answer"), "the reason names the missing required field");
  assertEquals(completed.length, 0, "an invalid completion never resumes the process");
  assertEquals(stores.task_completions.rows.length, 0, "and no attribution row is written");
});

test("completer rejects a select value outside the form's allowed set", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const { engine, completed } = fakeEngine([{ userTaskKey: "ut-2", elementId: "trial-merge-decision" }]);

  const r = await completeEscalationAsAgent(data, engine, {
    userTaskKey: "ut-2",
    agentId: "bot",
    variables: { action: "explode" }, // not one of proceed/rebase/abandon
  });

  assertEquals(r.ok, false);
  assert(String(r.reason).includes("action"), "the reason names the invalid select field");
  assertEquals(completed.length, 0, "an out-of-range decision never resumes the process");
});

test("completer accepts variables that satisfy the form contract (required present + allowed value)", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores);
  const { engine, completed } = fakeEngine([{ userTaskKey: "ut-3", elementId: "plan-review-decision" }]);

  const r = await completeEscalationAsHuman(data, engine, {
    userTaskKey: "ut-3",
    operatorId: "alice",
    variables: { directive: "revise", notes: "narrow scope" },
  });

  assertEquals(r.ok, true);
  assertEquals(completed.length, 1, "a contract-valid completion resumes the process");
  assertEquals(completed[0].variables, { directive: "revise", notes: "narrow scope", completedUserTaskKey: "ut-3", completedCompletionId: 1 });
});

test("validateEscalationVariables derives its contract from the canonical .form files", async () => {
  // wait-answer -> pr-escalation.form (answer required)
  assertEquals(validateEscalationVariables("wait-answer", { answer: "ok" }), null);
  assert(validateEscalationVariables("wait-answer", {}) !== null);
  // trial-merge-decision -> action required, allowed proceed/rebase/abandon
  assertEquals(validateEscalationVariables("trial-merge-decision", { action: "abandon" }), null);
  assert(validateEscalationVariables("trial-merge-decision", { action: "nope" }) !== null);
  // plan-review-decision -> directive required, allowed proceed/revise
  assertEquals(validateEscalationVariables("plan-review-decision", { directive: "proceed" }), null);
  assert(validateEscalationVariables("plan-review-decision", { directive: "" }) !== null);
  // empty-plan-escalation -> directive required, allowed accept/revise
  assertEquals(validateEscalationVariables("empty-plan-escalation", { directive: "accept" }), null);
  assertEquals(validateEscalationVariables("empty-plan-escalation", { directive: "revise" }), null);
  assert(validateEscalationVariables("empty-plan-escalation", { directive: "" }) !== null);
  // an element with no linked form contract is not enforced
  assertEquals(validateEscalationVariables("some-other-task", { whatever: 1 }), null);
});

test("validateEscalationVariables enforces the `decision` select on a delivery-graph service-escalation twin (retry-node)", async () => {
  // A delivery-graph service-node escalation twin (`…__esc`/`…__contract`) ALWAYS renders the fixed
  // `delivery-escalation` form, whose `decision` select is {continue, retry}. The canonical completers
  // must therefore reject a present-but-invalid `decision` (e.g. an agent/direct-API typo `retrry`),
  // instead of silently computing `retryRequested=false` and taking the deadlock-safe Continue default
  // — which would skip the node (PR #863 review — MEDIUM "Validate decision values" advisory).
  const escTwin = "delivery-human-task__n1__esc";
  const contractTwin = "delivery-human-task__n2__contract";
  // present-but-invalid decision → rejected on BOTH twin kinds
  assert(validateEscalationVariables(escTwin, { decision: "retrry" }) !== null, "invalid decision rejected on __esc twin");
  assert(validateEscalationVariables(contractTwin, { decision: "nope" }) !== null, "invalid decision rejected on __contract twin");
  // valid decisions pass
  assertEquals(validateEscalationVariables(escTwin, { decision: "retry" }), null);
  assertEquals(validateEscalationVariables(escTwin, { decision: "continue" }), null);
  // decision OMITTED → still valid (defaults to Continue); the generic-form wait-escalation twins, which
  // never submit `decision`, must not be false-rejected (the form has no required fields).
  assertEquals(validateEscalationVariables(escTwin, { value: "something", escalationNote: "n" }), null);
  // the bare per-node human task (NOT a twin) stays unenforced — it renders a different form per node.
  assertEquals(validateEscalationVariables("delivery-human-task__n1", { decision: "retrry" }), null);
  // a node literally named `esc` has base id `delivery-human-task__esc` — NOT misread as a twin.
  assertEquals(validateEscalationVariables("delivery-human-task__esc", { decision: "retrry" }), null);
});

test("escalationFormId derives the COMPILED form per twin kind — wait-gate twins get the generic form, not the retry form (PR #863 review)", () => {
  // Regression guard (Copilot thread app/agentCompletion.ts:186): the bare `__esc` suffix is shared by a
  // service-node timeout twin (retry-capable → `delivery-escalation`) AND a `wait`-gate twin (no retry
  // path → `delivery-human-generic`). Inferring one form from the suffix misclassified the wait gate, so
  // the #461 Tasks-inbox `form_key` fallback rendered a bogus "Retry this step" the wait process silently
  // ignores. The compiler now stamps a `__wait` kind marker into the wait twin's id so the form is
  // DERIVED from the id.
  // service-node twins → retry-capable escalation form
  assertEquals(escalationFormId("delivery-human-task__n1__esc"), "delivery-escalation");
  assertEquals(escalationFormId("delivery-human-task__n2__contract"), "delivery-escalation");
  // wait-gate twin (kind marker) → select-less generic form
  assertEquals(escalationFormId("delivery-human-task__gate__esc__wait"), "delivery-human-generic");
  // a bare per-node human task (variable form per node) has no static contract
  assertEquals(escalationFormId("delivery-human-task__n1"), undefined);
  // a node literally named `esc`/`esc__wait` is NOT misread as a twin (needs a non-empty base before the suffix)
  assertEquals(escalationFormId("delivery-human-task__esc"), undefined);
  assertEquals(escalationFormId("delivery-human-task__esc__wait"), undefined);
});

test("validateEscalationVariables: a wait-gate twin is validated against the generic form (no `decision` select to enforce)", () => {
  // The wait-gate twin renders the select-less generic form, so a `decision` value is out of contract
  // there — but the generic form declares no `decision` allowed-set, so the completer does not enforce
  // one (the wait process ignores `decision` entirely; there is no retry path to guard).
  const waitTwin = "delivery-human-task__gate__esc__wait";
  assertEquals(validateEscalationVariables(waitTwin, { value: "pkg@1.2.3" }), null, "a value-only wait-gate resume is valid");
  assertEquals(validateEscalationVariables(waitTwin, {}), null, "the generic form has no required fields");
});

test("feature-escalation demands non-blank answer on the answer path, but not on the hidden abandon path", async () => {
  // resolution=answer shows the conditional `answer` field, which is required → blank/missing rejected.
  assert(
    validateEscalationVariables("feature-escalation", { resolution: "answer" }) !== null,
    "resolution=answer with no guidance is rejected",
  );
  assert(
    validateEscalationVariables("feature-escalation", { resolution: "answer", answer: "   " }) !== null,
    "resolution=answer with whitespace-only guidance is rejected",
  );
  assertEquals(
    validateEscalationVariables("feature-escalation", { resolution: "answer", answer: "use v2" }),
    null,
    "resolution=answer with real guidance passes",
  );
  // resolution=abandon HIDES the `answer` field, so its required-ness is not enforced.
  assertEquals(
    validateEscalationVariables("feature-escalation", { resolution: "abandon" }),
    null,
    "the abandon path does not demand the hidden answer field",
  );
});

test("snapshotUserTaskFormOptions: resolves the engine form_key first (delivery-graph human tasks)", () => {
  // A delivery-graph human task's element id is dynamic and has NO static escalationFormId mapping, so
  // the element-only snapshot returns null — but its engine form_key names the real deployed form. The
  // form_key must win so the options are the REAL choices, not NULL (issue #889 review).
  assertEquals(snapshotEscalationFormOptions("delivery-human-task__publish"), null, "no static form for a dynamic element id");
  assertEquals(
    snapshotUserTaskFormOptions("delivery-escalation", "delivery-human-task__publish"),
    ["continue", "retry"],
    "the engine form_key resolves the deployed form's real options",
  );
});

test("snapshotUserTaskFormOptions: falls back to the element's static form when form_key is blank", () => {
  // No engine form_key — fall back to the fixed-form element's static linkage (trial-merge-decision →
  // [proceed, rebase, abandon]).
  assertEquals(snapshotUserTaskFormOptions(null, "trial-merge-decision"), ["proceed", "rebase", "abandon"]);
  assertEquals(snapshotUserTaskFormOptions("   ", "trial-merge-decision"), ["proceed", "rebase", "abandon"], "a blank form_key falls through to the element form");
});

test("snapshotUserTaskFormOptions: an unresolvable form_key never throws (safe read)", () => {
  // `formContract` does a readFileSync that THROWS on a missing file — a form_key that names no bundled
  // form must degrade to the element fallback / null, never throw (a throw in the claim loop wedges the
  // steward). With neither a resolvable form_key NOR a mappable element, the result is null.
  assertEquals(snapshotUserTaskFormOptions("no-such-form", "delivery-human-task__x"), null, "unresolvable key + dynamic element → null, no throw");
  assertEquals(
    snapshotUserTaskFormOptions("no-such-form", "trial-merge-decision"),
    ["proceed", "rebase", "abandon"],
    "an unresolvable form_key falls back to the element's static form",
  );
});

// ── Issue #947: a merge-approval APPROVE mirrors onto the durable /status merge-policy projection ──
// `submitPr` stamps `merge_human_approval = 1` when it gates a loop; the human's approve at the
// `merge-approval` task clears the loop's `humanApproval` variable via the task's output mapping.
// The canonical completer must stamp the SAME decision onto the row column `/status` reads, or the
// projection reports `blockedBy: "human-approval"` long after approval landed.

test("a merge-approval APPROVE stamps merge_human_approval=0 on the owning PR row (issue #947)", async () => {
  const stores = {
    task_completions: { rows: [] as any[], key: "id" },
    pull_requests: {
      rows: [
        { pr_key: "owner/repo#7", process_key: "PI-7", merge_requested: 1, merge_human_approval: 1 },
      ],
      key: "pr_key",
    },
  };
  const data = memData(stores);
  const { engine } = fakeEngine([{ userTaskKey: "ut-ma", elementId: "merge-approval", processInstanceKey: "PI-7" }]);

  const r = await completeEscalationAsHuman(data, engine, {
    userTaskKey: "ut-ma",
    operatorId: "alice",
    variables: { mergeDecision: "approve" },
  });

  assertEquals(r.ok, true);
  const row = stores.pull_requests.rows[0];
  assertEquals(row.merge_human_approval, 0, "the approval is mirrored onto the /status projection");
  assertEquals(row.merge_requested, 1, "the merge intent is untouched");
});

test("a merge-approval REVISE leaves the projection gated (issue #947)", async () => {
  const stores = {
    task_completions: { rows: [] as any[], key: "id" },
    pull_requests: {
      rows: [{ pr_key: "owner/repo#8", process_key: "PI-8", merge_requested: 1, merge_human_approval: 1 }],
      key: "pr_key",
    },
  };
  const data = memData(stores);
  const { engine } = fakeEngine([{ userTaskKey: "ut-mr", elementId: "merge-approval", processInstanceKey: "PI-8" }]);

  const r = await completeEscalationAsHuman(data, engine, {
    userTaskKey: "ut-mr",
    operatorId: "alice",
    variables: { mergeDecision: "revise", answer: "split the migration" },
  });

  assertEquals(r.ok, true);
  assertEquals(stores.pull_requests.rows[0].merge_human_approval, 1, "a revise keeps the gate outstanding");
});

test("a merge-approval approve against a SUPERSEDED instance never clears the fresh run's gate (issue #947)", async () => {
  // The stamp is ownership-guarded on the instance the task parked on: after a reopen re-pointed
  // `process_key` at the fresh run, a straggler completion resolved against the OLD instance must
  // not clear the new run's projection.
  const stores = {
    task_completions: { rows: [] as any[], key: "id" },
    pull_requests: {
      rows: [{ pr_key: "owner/repo#9", process_key: "PI-NEW", merge_requested: 1, merge_human_approval: 1 }],
      key: "pr_key",
    },
  };
  const data = memData(stores);
  const { engine } = fakeEngine([{ userTaskKey: "ut-stale", elementId: "merge-approval", processInstanceKey: "PI-OLD" }]);

  const r = await completeEscalationAsHuman(data, engine, {
    userTaskKey: "ut-stale",
    operatorId: "alice",
    variables: { mergeDecision: "approve" },
  });

  assertEquals(r.ok, true, "the engine completion itself still lands");
  assertEquals(stores.pull_requests.rows[0].merge_human_approval, 1, "the fresh run's gate is not cleared by a stale instance");
});

test("a reopen racing the approval stamp can never let the PREVIOUS run clear the successor's gate (PR #950 review)", async () => {
  // A reopen re-points `process_key` the moment the stamp looks the row up (simulated in the
  // table's `findOne`). A read-then-write stamp would then clear the FRESH run's gate; the guarded
  // single-statement UPDATE checks ownership atomically, so the successor's gate survives.
  const stores = {
    task_completions: { rows: [] as any[], key: "id" },
    pull_requests: {
      rows: [{ pr_key: "owner/repo#10", process_key: "PI-OLD", merge_requested: 1, merge_human_approval: 1 }],
      key: "pr_key",
    },
  };
  const base = memData(stores);
  const reopen = () => {
    const live = stores.pull_requests.rows[0];
    live.process_key = "PI-NEW";
    live.merge_human_approval = 1; // the fresh gated run restarts outstanding
  };
  const data: any = Object.create(base);
  data.table = (name: string, key: string) => {
    const t: any = base.table(name, key);
    if (name !== "pull_requests") return t;
    return {
      ...t,
      findOne: async (q: any) => {
        const row = await t.findOne(q);
        reopen(); // the reopen lands between a lookup and its write
        return row;
      },
    };
  };
  // An atomic statement leaves no window: the reopen can only land after it (and resets the gate).
  data.open = () => {
    const db: any = base.open();
    return { ...db, exec: async (sql: string, params?: unknown[]) => {
      const res = await db.exec(sql, params);
      reopen();
      return res;
    } };
  };
  const { engine } = fakeEngine([{ userTaskKey: "ut-race", elementId: "merge-approval", processInstanceKey: "PI-OLD" }]);
  const r = await completeEscalationAsHuman(data, engine, {
    userTaskKey: "ut-race",
    operatorId: "alice",
    variables: { mergeDecision: "approve" },
  });
  assertEquals(r.ok, true);
  assertEquals(stores.pull_requests.rows[0].merge_human_approval, 1, "the successor's gate stays outstanding");
});

test("a merge-approval projection-stamp failure never masks the engine completion (issue #947)", async () => {
  const stores = { task_completions: { rows: [] as any[], key: "id" } };
  const data = memData(stores); // no pull_requests store — the stamp's table read throws
  const { engine, completed } = fakeEngine([{ userTaskKey: "ut-mx", elementId: "merge-approval", processInstanceKey: "PI-X" }]);

  const r = await completeEscalationAsHuman(data, engine, {
    userTaskKey: "ut-mx",
    operatorId: "alice",
    variables: { mergeDecision: "approve" },
  });

  assertEquals(r.ok, true, "best-effort: the projection miss is swallowed");
  assertEquals(completed.length, 1, "the engine resume already happened");
});

// Issue #1037 review: a PR escalation parked on a HUMAN assessment of a "Needs a closer look" verdict
// is human-only — neither an agent/steward nor an auto-applied adjudication replay may answer it, on
// either PR escalation task. An ordinary PR escalation stays agent-answerable.
const ASSESS_Q =
  'The head-current Copilot review of 68de21c0 says "Needs a closer look" with no open thread … ' +
  "a PR comment starting `nano-assessment: accept 68de21c` on o/r#5 accepts this head.";
for (const elementId of ["wait-merge-answer", "wait-answer"]) {
  test(`${elementId}: a human-assessment park refuses agent and auto-applied completion; a human may answer (#1037)`, async () => {
    const stores = {
      task_completions: { rows: [] as any[], key: "id" },
      user_tasks: { rows: [{ user_task_key: "ut-a", element_id: elementId, question: ASSESS_Q }] as any[], key: "user_task_key" },
    };
    const data = memData(stores);
    const { engine, completed } = fakeEngine([{ userTaskKey: "ut-a", elementId }]);
    const asAgent = await completeEscalationAsAgent(data, engine, { userTaskKey: "ut-a", agentId: "steward", variables: { answer: "accept" } });
    assertEquals(asAgent.ok, false);
    const replay = await completeEscalationAutoApplied(data, engine, {
      userTaskKey: "ut-a",
      variables: { answer: "accept" },
      actor: { kind: "human", id: "jwulf" },
    });
    assertEquals(replay.ok, false);
    assertEquals(completed.length, 0);
    assertEquals(stores.task_completions.rows.length, 0);
    const asHuman = await completeEscalationAsHuman(data, engine, { userTaskKey: "ut-a", operatorId: "jwulf", variables: { answer: "accept" } });
    assertEquals(asHuman.ok, true);
    assertEquals(stores.task_completions.rows[0].actor_kind, "human");
  });
}

for (const elementId of ["wait-merge-answer", "wait-answer"]) {
  test(`${elementId}: the steward record path (and only it) may answer a closer-look gate (#1358)`, async () => {
    const stores = {
      task_completions: { rows: [] as any[], key: "id" },
      user_tasks: { rows: [{ user_task_key: "ut-s", element_id: elementId, question: ASSESS_Q }] as any[], key: "user_task_key" },
    };
    const data = memData(stores);
    const { engine, completed } = fakeEngine([{ userTaskKey: "ut-s", elementId }]);
    // A non-steward agent asserting the steward flag is still refused.
    const forged = await completeEscalationAsAgent(data, engine, { userTaskKey: "ut-s", agentId: "implementer", variables: { answer: "accept" }, stewardAssessment: true });
    assertEquals(forged.ok, false);
    // The steward id without the record step's assertion is refused.
    const bare = await completeEscalationAsAgent(data, engine, { userTaskKey: "ut-s", agentId: "escalation-steward:42", variables: { answer: "accept" } });
    assertEquals(bare.ok, false);
    assertEquals(completed.length, 0);
    const steward = await completeEscalationAsAgent(data, engine, { userTaskKey: "ut-s", agentId: "escalation-steward:42", variables: { answer: "accept" }, stewardAssessment: true });
    assertEquals(steward.ok, true);
    assertEquals(stores.task_completions.rows[0].actor_kind, "agent");
    assertEquals(stores.task_completions.rows[0].actor_id, "escalation-steward:42");
  });
}

test("an ordinary PR escalation stays agent-answerable (#1037 refusal is assessment-scoped)", async () => {
  const stores = {
    task_completions: { rows: [] as any[], key: "id" },
    user_tasks: { rows: [{ user_task_key: "ut-b", element_id: "wait-answer", question: "Should getUser() throw?" }] as any[], key: "user_task_key" },
  };
  const data = memData(stores);
  const { engine } = fakeEngine([{ userTaskKey: "ut-b", elementId: "wait-answer" }]);
  const r = await completeEscalationAsAgent(data, engine, { userTaskKey: "ut-b", agentId: "steward", variables: { answer: "throw" } });
  assertEquals(r.ok, true);
});

test("a PR escalation whose user_tasks projection is not yet written refuses automated completion (#1037 review)", async () => {
  for (const elementId of ["wait-answer", "wait-merge-answer"]) {
    const stores = { task_completions: { rows: [] as any[], key: "id" }, user_tasks: { rows: [] as any[], key: "user_task_key" } };
    const data = memData(stores);
    const { engine, completed } = fakeEngine([{ userTaskKey: "ut-c", elementId }]);
    const asAgent = await completeEscalationAsAgent(data, engine, { userTaskKey: "ut-c", agentId: "steward", variables: { answer: "x" } });
    assertEquals(asAgent.ok, false);
    const replay = await completeEscalationAutoApplied(data, engine, { userTaskKey: "ut-c", variables: { answer: "x" }, actor: { kind: "human", id: "h" } });
    assertEquals(replay.ok, false);
    assertEquals(completed.length, 0);
  }
});

// Issue #940 review: an OLD recovered human-assessment task whose owning escalation id is missing or
// mismatched projects a null (or explicitly unavailable) question. It stays human-only: the steward
// never claims it, and neither the agent completer nor an auto-applied replay may complete it.
for (const question of [null, ESCALATION_CONTEXT_UNAVAILABLE_QUESTION]) {
  test(`an old human-assessment task with question ${question === null ? "null" : "unavailable"} is never claimed or completed by the steward (#940)`, async () => {
    for (const elementId of ["wait-answer", "wait-merge-answer"]) {
      const row = {
        user_task_key: "ut-old", element_id: elementId, kind_label: "PR review", subject_type: "pr", subject_key: "o/r#5",
        subject_title: null, subject_url: null, question, process_key: "mp-old", form_key: "pr-escalation",
        created_at: new Date(Date.now() - 3_600_000).toISOString(), updated_at: new Date().toISOString(),
      };
      assertEquals(
        isEligibleEscalation(row, { optedIn: true, minAgeMs: 0, claimedUserTaskKeys: new Set<string>(), at: Date.now() }),
        false,
        "the steward must not claim it",
      );
      const stores = { task_completions: { rows: [] as any[], key: "id" }, user_tasks: { rows: [row] as any[], key: "user_task_key" } };
      const data = memData(stores);
      const { engine, completed } = fakeEngine([{ userTaskKey: "ut-old", elementId }]);
      const asAgent = await completeEscalationAsAgent(data, engine, { userTaskKey: "ut-old", agentId: "steward", variables: { answer: "accept" } });
      assertEquals(asAgent.ok, false);
      const replay = await completeEscalationAutoApplied(data, engine, { userTaskKey: "ut-old", variables: { answer: "accept" }, actor: { kind: "human", id: "h" }, question });
      assertEquals(replay.ok, false);
      assertEquals(completed.length, 0);
      assertEquals(stores.task_completions.rows.length, 0);
      const asHuman = await completeEscalationAsHuman(data, engine, { userTaskKey: "ut-old", operatorId: "jwulf", variables: { answer: "accept" } });
      assertEquals(asHuman.ok, true, "a human may still answer it");
    }
  });
}

// Copilot review of #1109: a scope escalation re-raised after a NON-operator answer is operator-only —
// the replay path must not loop the classifier-rejected agent answer; an operator ruling still replays.
for (const [kind, ok] of [["agent", false], ["human", true]] as const) {
  test(`a scope escalation replays a ${kind} adjudication: ${ok ? "allowed" : "refused"} (#1109 review)`, async () => {
    const stores = {
      task_completions: { rows: [] as any[], key: "id" },
      user_tasks: { rows: [{ user_task_key: "ut-s", element_id: "wait-answer", question: "Scope integrity: #1960 is partly delivered" }] as any[], key: "user_task_key" },
    };
    const data = memData(stores);
    const { engine, completed } = fakeEngine([{ userTaskKey: "ut-s", elementId: "wait-answer" }]);
    const replay = await completeEscalationAutoApplied(data, engine, { userTaskKey: "ut-s", variables: { answer: "MVP agreed" }, actor: { kind, id: "x" } });
    assertEquals(replay.ok, ok);
    assertEquals(completed.length, ok ? 1 : 0);
  });
}

test("issue #1194: a bare-key HUMAN completion finds an escalation beyond the engine's first 100-task search page", async () => {
  // The engine had 114 CREATED user tasks, most unrelated (leftover test processes); the newest escalation
  // sat at index 113. An unfiltered `openUserTasks()` returns only the first page (100), so the resolve must
  // scope its scan to the task's own process instance (projected by the poller into `user_tasks`).
  const stores = {
    task_completions: { rows: [] as any[], key: "id" },
    user_tasks: { rows: [{ user_task_key: "ut-esc", element_id: "feature-escalation", process_key: "pi-esc" }] as any[], key: "user_task_key" },
  };
  const data = memData(stores);
  const all = [
    ...Array.from({ length: 113 }, (_, i) => ({ userTaskKey: `noise-${i}`, elementId: "Task_x", processInstanceKey: `pi-noise-${i}` })),
    { userTaskKey: "ut-esc", elementId: "feature-escalation", processInstanceKey: "pi-esc" },
  ];
  const completed: string[] = [];
  const engine = {
    // Mirrors the live SDK: one search page of 100, never paged.
    openUserTasks: (filter?: { processInstanceKey?: string }) =>
      Promise.resolve(all.filter((t) => !filter?.processInstanceKey || t.processInstanceKey === filter.processInstanceKey).slice(0, 100)),
    completeUserTask: (userTaskKey: string) => {
      completed.push(userTaskKey);
      return Promise.resolve();
    },
  } as any;

  const r = await completeEscalationAsHuman(data, engine, { userTaskKey: "ut-esc", operatorId: "alice", variables: { resolution: "abandon" } });

  assertEquals(r.ok, true, r.reason);
  assertEquals(completed, ["ut-esc"]);
});

// Issue #1479 review: the poller's enrichment deadline can expire while the auto-apply's completion
// lookup is stalled. The liveness fence must stop the ledger write and the engine completion, whether
// it expires before the insert or between the insert and the engine call (the row is rolled back).
for (const [label, flipAfter] of [["before the ledger insert", 0], ["between the ledger insert and the engine completion", 1]] as const) {
  test(`issue #1479: an expired liveness fence ${label} makes no completion and leaves no ledger row`, async () => {
    const stores = {
      task_completions: { rows: [] as any[], key: "id" },
      user_tasks: { rows: [{ user_task_key: "ut-f", element_id: "wait-answer", question: "Should getUser() throw?" }] as any[], key: "user_task_key" },
    };
    const data = memData(stores);
    const { engine, completed } = fakeEngine([{ userTaskKey: "ut-f", elementId: "wait-answer" }]);
    let checks = 0;
    const live = () => checks++ < flipAfter;
    const replay = await completeEscalationAutoApplied(data, engine, { userTaskKey: "ut-f", variables: { answer: "throw" }, actor: { kind: "human", id: "h" }, live });
    assertEquals(replay.ok, false);
    assertEquals(completed.length, 0);
    assertEquals(stores.task_completions.rows.length, 0);
  });
}
