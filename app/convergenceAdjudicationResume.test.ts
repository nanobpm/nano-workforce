// Red/green regression for issue #806 — the convergence loop must not re-escalate an already-answered
// `wait-answer` question. When a durable adjudication exists for (this PR, this question fingerprint),
// the poller (`pollUserTasks`) auto-resumes the parked `wait-answer` with the recorded answer through
// the SAME `completeEscalationAsHuman` door a human uses — attributed to the prior adjudicator —
// instead of re-parking a human (PR #800 / proc 46310: the same design question escalated at round 2
// and again at round 13, both answered identically).
//
// A materially different question (no matching adjudication) still escalates normally.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { questionFingerprint } from "./github.ts";
import { pollUserTasks } from "./escalationPasses.ts";

// biome-ignore lint/suspicious/noExplicitAny: in-memory table double, mirrors pollUserTasks.test.ts
function memData(seed: Record<string, any[]> = {}): { data: DataLayer; stores: Record<string, any[]> } {
  // biome-ignore lint/suspicious/noExplicitAny: see above
  const stores: Record<string, any[]> = {};
  for (const [k, v] of Object.entries(seed)) stores[k] = v.map((r) => ({ ...r }));
  function tbl(name: string, pk = "id") {
    // biome-ignore lint/suspicious/noExplicitAny: see above
    const rows = (stores[name] ??= [] as any[]);
    // biome-ignore lint/suspicious/noExplicitAny: see above
    const match = (r: any, where: any) => Object.entries(where).every(([k, v]) => r[k] === v);
    return {
      async all() {
        return rows.slice();
      },
      // biome-ignore lint/suspicious/noExplicitAny: see above
      async get(id: any) {
        return rows.find((r) => r[pk] === id);
      },
      // biome-ignore lint/suspicious/noExplicitAny: see above
      async find(where: any = {}) {
        return rows.filter((r) => match(r, where));
      },
      // biome-ignore lint/suspicious/noExplicitAny: see above
      async insert(r: any) {
        rows.push({ ...r });
        return r[pk];
      },
      // biome-ignore lint/suspicious/noExplicitAny: see above
      async update(id: any, patch: any) {
        const r = rows.find((row) => row[pk] === id);
        if (r) Object.assign(r, patch);
      },
      // biome-ignore lint/suspicious/noExplicitAny: see above
      async delete(id: any) {
        const i = rows.findIndex((r) => r[pk] === id);
        if (i >= 0) rows.splice(i, 1);
      },
    };
  }
  const data = { table: (n: string, pk?: string) => tbl(n, pk) } as unknown as DataLayer;
  return { data, stores };
}

type FakeTask = { userTaskKey: string; elementId: string; processInstanceKey: string };

/** A fake engine backing BOTH the poller's per-instance `openUserTasks({processInstanceKey})` scan AND
 *  the `completeEscalationAsHuman` door's unfiltered `openUserTasks()` resolve. `completeUserTask`
 *  removes the task (a resumed task is no longer open) and records the completion for assertions. */
function fakeEngine(tasks: FakeTask[]) {
  const open = tasks.slice();
  const completions: { userTaskKey: string; variables: Record<string, unknown> }[] = [];
  // Every `openUserTasks` filter seen this run, so a test can assert the auto-apply resolve scans a
  // single instance (`{processInstanceKey}`) rather than an engine-wide unfiltered scan (issue #806).
  const scans: (undefined | { processInstanceKey?: string; rootProcessInstanceKey?: string })[] = [];
  const engine = {
    openUserTasks: (filter?: { processInstanceKey?: string; rootProcessInstanceKey?: string }) => {
      scans.push(filter);
      return Promise.resolve(
        open.filter((t) => {
          if (filter?.processInstanceKey) return t.processInstanceKey === filter.processInstanceKey;
          if (filter?.rootProcessInstanceKey) return t.processInstanceKey === filter.rootProcessInstanceKey;
          return true;
        }),
      );
    },
    completeUserTask: (userTaskKey: string, variables: Record<string, unknown>) => {
      const i = open.findIndex((t) => t.userTaskKey === userTaskKey);
      if (i < 0) return Promise.reject(new Error("no such open task"));
      open.splice(i, 1);
      completions.push({ userTaskKey, variables });
      return Promise.resolve();
    },
  } as unknown as EngineClient;
  return { engine, completions, scans };
}

test("pollUserTasks: auto-resumes an already-answered wait-answer instead of re-parking a human (#806)", async () => {
  const question = "Should the timeout be a boundary event or a poller sentinel?";
  const { data, stores } = memData({
    pull_requests: [{ pr_key: "o/r#800", status: "escalated", process_key: "rp-800", url: "https://github.com/o/r/pull/800", title: "Converge" }],
    escalations: [{ id: 1, pr_key: "o/r#800", status: "open", question }],
    pr_adjudications: [
      {
        id: 1,
        pr_key: "o/r#800",
        // Whitespace/case variant — the canonical fingerprint normalises it to the same key.
        question_fingerprint: questionFingerprint(`  ${question.toUpperCase()}  `),
        answer: "Option A: a bounded boundary event.",
        adjudicated_by: "alice",
        adjudicated_at: "2025-01-01T00:00:00.000Z",
      },
    ],
  });
  const { engine, completions } = fakeEngine([{ userTaskKey: "ut-800", elementId: "wait-answer", processInstanceKey: "rp-800" }]);

  await pollUserTasks(data, engine);

  assertEquals(completions.length, 1, "the parked wait-answer is auto-resumed");
  assertEquals(completions[0].userTaskKey, "ut-800");
  assertEquals(completions[0].variables.answer, "Option A: a bounded boundary event.", "resumed with the recorded answer");
  assertEquals((stores.user_tasks ?? []).length, 0, "no wait-answer row is projected — the human is NOT re-parked");
  const ledger = stores.task_completions ?? [];
  assertEquals(ledger.length, 1, "the auto-resume is recorded in the completion ledger");
  assertEquals(ledger[0].actor_id, "alice", "attributed to the prior adjudicator");
  assertEquals(ledger[0].actor_kind, "human", "the prior adjudicator's kind is preserved (a human-settled decision)");
  assertEquals(ledger[0].auto_applied, 1, "the replay is marked auto_applied — distinguishable from a first-hand submission");
  assertEquals(ledger[0].reversible, 1, "an auto-applied replay is human-overridable");
});

test("pollUserTasks: auto-resume PRESERVES an agent adjudicator's kind and stays reversible (#806 review)", async () => {
  // A prior AGENT-settled adjudication (ADR 0046) must replay as an agent completion, never laundered
  // into an irreversible human authority — the whole point of recording `adjudicated_kind`.
  const question = "Which retry cap should the husk loop use?";
  const { data, stores } = memData({
    pull_requests: [{ pr_key: "o/r#801", status: "escalated", process_key: "rp-801", url: "https://github.com/o/r/pull/801", title: "Converge" }],
    escalations: [{ id: 1, pr_key: "o/r#801", status: "open", question }],
    pr_adjudications: [
      {
        id: 1,
        pr_key: "o/r#801",
        question_fingerprint: questionFingerprint(question),
        answer: "Cap at 3.",
        adjudicated_by: "senior-agent",
        adjudicated_kind: "agent",
        adjudicated_at: "2025-01-01T00:00:00.000Z",
      },
    ],
  });
  const { engine, completions } = fakeEngine([{ userTaskKey: "ut-801", elementId: "wait-answer", processInstanceKey: "rp-801" }]);

  await pollUserTasks(data, engine);

  assertEquals(completions.length, 1, "the parked wait-answer is auto-resumed");
  const ledger = stores.task_completions ?? [];
  assertEquals(ledger[0].actor_kind, "agent", "the agent adjudicator's kind is preserved — not laundered into a human");
  assertEquals(ledger[0].actor_id, "senior-agent");
  assertEquals(ledger[0].auto_applied, 1, "still marked auto_applied");
  assertEquals(ledger[0].reversible, 1, "still reversible — a human may override the replayed agent answer");
});

test("pollUserTasks: a DIFFERENT question with no adjudication still escalates to a human (#806)", async () => {
  const { data, stores } = memData({
    pull_requests: [{ pr_key: "o/r#800", status: "escalated", process_key: "rp-800", url: "https://github.com/o/r/pull/800", title: "Converge" }],
    escalations: [{ id: 1, pr_key: "o/r#800", status: "open", question: "A brand-new question nobody has answered." }],
    pr_adjudications: [
      {
        id: 1,
        pr_key: "o/r#800",
        question_fingerprint: questionFingerprint("Some other, already-settled question."),
        answer: "Prior answer.",
        adjudicated_by: "alice",
        adjudicated_at: "2025-01-01T00:00:00.000Z",
      },
    ],
  });
  const { engine, completions } = fakeEngine([{ userTaskKey: "ut-800", elementId: "wait-answer", processInstanceKey: "rp-800" }]);

  await pollUserTasks(data, engine);

  assertEquals(completions.length, 0, "no auto-resume — the question is materially different");
  const rows = stores.user_tasks ?? [];
  assertEquals(rows.length, 1, "the new question is projected for a human to answer");
  assertEquals(rows[0].user_task_key, "ut-800");
  assertEquals(rows[0].question, "A brand-new question nobody has answered.");
});

test("pollUserTasks: an adjudication with UNKNOWN provenance fails open to a human, not a synthetic actor (#806 review)", async () => {
  // A settled row whose `adjudicated_by` is blank (completed out of band, so `latestAdjudicator`
  // returned no actor) must NOT be auto-replayed as a manufactured `human` actor — that would audit an
  // unknown-provenance replay as a first-hand human decision. It fails open to a fresh human task.
  const question = "Should the cache be write-through or write-back?";
  const { data, stores } = memData({
    pull_requests: [{ pr_key: "o/r#802", status: "escalated", process_key: "rp-802", url: "https://github.com/o/r/pull/802", title: "Converge" }],
    escalations: [{ id: 1, pr_key: "o/r#802", status: "open", question }],
    pr_adjudications: [
      {
        id: 1,
        pr_key: "o/r#802",
        question_fingerprint: questionFingerprint(question),
        answer: "Write-through.",
        adjudicated_by: null,
        adjudicated_kind: null,
        adjudicated_at: "2025-01-01T00:00:00.000Z",
      },
    ],
  });
  const { engine, completions } = fakeEngine([{ userTaskKey: "ut-802", elementId: "wait-answer", processInstanceKey: "rp-802" }]);

  await pollUserTasks(data, engine);

  assertEquals(completions.length, 0, "no auto-resume — a synthetic human actor is never manufactured");
  const rows = stores.user_tasks ?? [];
  assertEquals(rows.length, 1, "the question projects for a human to answer (fail-open)");
  assertEquals(rows[0].user_task_key, "ut-802");
});

test("pollUserTasks: a transient adjudication-lookup error fails open and never aborts the pass (#806 review)", async () => {
  // The adjudication LOOKUP is inside the fail-open try, so a transient `pr_adjudications.find` error
  // must NOT reject `project`/abort `pollUserTasks` — the task still projects and reaches a human.
  const question = "Should retries be capped?";
  const { data, stores } = memData({
    pull_requests: [{ pr_key: "o/r#803", status: "escalated", process_key: "rp-803", url: "https://github.com/o/r/pull/803", title: "Converge" }],
    escalations: [{ id: 1, pr_key: "o/r#803", status: "open", question }],
  });
  const base = data.table.bind(data);
  const failing = {
    table(name: string, pk?: string) {
      const t = base(name, pk);
      if (name === "pr_adjudications") {
        return { ...t, find: () => Promise.reject(new Error("transient db error")) };
      }
      return t;
    },
  } as unknown as DataLayer;
  const { engine, completions } = fakeEngine([{ userTaskKey: "ut-803", elementId: "wait-answer", processInstanceKey: "rp-803" }]);

  await pollUserTasks(failing, engine);

  assertEquals(completions.length, 0, "no auto-resume on a lookup error");
  const rows = stores.user_tasks ?? [];
  assertEquals(rows.length, 1, "the task still projects — the poller did not abort (fail-open)");
  assertEquals(rows[0].user_task_key, "ut-803");
});

test("pollUserTasks: auto-resume resolves the task per-instance, never an engine-wide scan (#806 review)", async () => {
  // Copilot review of #806: `completeEscalationAutoApplied` -> `resolveEscalationTask` used an
  // UNFILTERED `openUserTasks()` scan, run once per already-adjudicated PR in a single poll pass — so
  // N parked-and-answered PRs cost N full engine scans (O(N²) work/REST). The poller already knows each
  // task's owning instance, so the resolve must scan THAT instance (`{processInstanceKey}`) only. Seed
  // several answered PRs and assert the pass issues ZERO unfiltered scans.
  const q = "Boundary event or poller sentinel?";
  const prKeys = ["o/r#810", "o/r#811", "o/r#812"];
  const { data } = memData({
    pull_requests: prKeys.map((pr_key, i) => ({
      pr_key,
      status: "escalated",
      process_key: `rp-81${i}`,
      url: `https://github.com/o/r/pull/81${i}`,
      title: "Converge",
    })),
    escalations: prKeys.map((pr_key, i) => ({ id: i + 1, pr_key, status: "open", question: q })),
    pr_adjudications: prKeys.map((pr_key, i) => ({
      id: i + 1,
      pr_key,
      question_fingerprint: questionFingerprint(q),
      answer: "Option A: a bounded boundary event.",
      adjudicated_by: "alice",
      adjudicated_at: "2025-01-01T00:00:00.000Z",
    })),
  });
  const { engine, completions, scans } = fakeEngine(
    prKeys.map((_, i) => ({ userTaskKey: `ut-81${i}`, elementId: "wait-answer", processInstanceKey: `rp-81${i}` })),
  );

  await pollUserTasks(data, engine);

  assertEquals(completions.length, 3, "all three answered wait-answers auto-resume");
  const unfiltered = scans.filter((f) => !f?.processInstanceKey && !f?.rootProcessInstanceKey);
  assertEquals(unfiltered.length, 0, "no engine-wide (unfiltered) openUserTasks scan — the resolve is per-instance");
});

// ── Issue #1037: a human-assessment park resumes from the trusted PR-comment marker ──────────────
const ASSESS_Q =
  'The head-current Copilot review of 68de21c0aaaa says "Needs a closer look" with no open thread … post a PR ' +
  "comment on o/r#900 starting `nano-assessment: accept 68de21c` to accept this head (68de21c) as-is.";
const assessSeed = (pk: string) => ({
  pull_requests: [{ pr_key: "o/r#900", status: "escalated", process_key: pk, url: "https://github.com/o/r/pull/900", title: "Converge" }],
  escalations: [{ id: 1, pr_key: "o/r#900", status: "open", question: ASSESS_Q }],
  // A settled adjudication for the SAME question must NOT be replayed onto a human-only assessment.
  pr_adjudications: [
    { id: 1, pr_key: "o/r#900", question_fingerprint: questionFingerprint(ASSESS_Q), answer: "accept", adjudicated_by: "bot", adjudicated_kind: "agent", adjudicated_at: "2025-01-01T00:00:00.000Z" },
  ],
});
const marker = (login: string, association: string, body: string) => [{ id: 7, login, association, body, createdAt: "2026-01-01T00:00:00Z" }];

for (const elementId of ["wait-merge-answer", "wait-answer"]) {
  test(`pollUserTasks: a trusted same-head accept marker resumes the parked ${elementId} as a HUMAN completion (#1037)`, async () => {
    const { data, stores } = memData(assessSeed("rp-900"));
    const { engine, completions } = fakeEngine([{ userTaskKey: "ut-900", elementId, processInstanceKey: "rp-900" }]);
    await pollUserTasks(data, engine, undefined, { readAssessmentComments: async () => marker("jwulf", "OWNER", "nano-assessment: accept 68de21c0aaaa") });
    assertEquals(completions.length, 1);
    assertEquals(completions[0].variables.answer, "accept");
    // The convergence loop routes back to the converge-gate instead of dispatching another round.
    assertEquals(completions[0].variables.assessmentResume, elementId === "wait-answer" ? true : undefined);
    const ledger = stores.task_completions ?? [];
    assertEquals(ledger.map((r) => [r.actor_kind, r.actor_id, r.auto_applied]), [["human", "jwulf", 0]]);
    assertEquals((stores.user_tasks ?? []).length, 0, "a resumed task is not projected into the inbox");
  });

  test(`pollUserTasks: no / other-head / untrusted / quoted marker leaves the ${elementId} assessment for a human, and never replays an adjudication (#1037)`, async () => {
    for (const comments of [
      [],
      marker("jwulf", "OWNER", "nano-assessment: accept 1111111"),
      marker("rando", "NONE", "nano-assessment: accept 68de21c"),
      marker("github-actions[bot]", "MEMBER", "nano-assessment: accept 68de21c"),
      marker("jwulf", "OWNER", "> nano-assessment: accept 68de21c"),
    ]) {
      const { data, stores } = memData(assessSeed("rp-901"));
      const { engine, completions } = fakeEngine([{ userTaskKey: "ut-901", elementId, processInstanceKey: "rp-901" }]);
      await pollUserTasks(data, engine, undefined, { readAssessmentComments: async () => comments });
      assertEquals(completions.length, 0);
      assertEquals((stores.user_tasks ?? []).map((r) => r.user_task_key), ["ut-901"]);
    }
  });
}

test("pollUserTasks: two consecutive round-cap escalations on one PR both reach the inbox, even with a stored cap answer (#1860)", async () => {
  const question = "Not converged after 10 rounds. A human must decide how to proceed.";
  const { data, stores } = memData({
    pull_requests: [{ pr_key: "o/r#1860", status: "escalated", process_key: "rp-1860", url: "https://github.com/o/r/pull/1860", title: "Converge" }],
    escalations: [{ id: 1, pr_key: "o/r#1860", status: "open", question }],
    // A legacy row recorded before the guard existed — it must never be replayed.
    pr_adjudications: [
      { id: 1, pr_key: "o/r#1860", question_fingerprint: questionFingerprint(question), answer: "retry with head abc123", adjudicated_by: "alice", adjudicated_kind: "human", adjudicated_at: "2025-01-01T00:00:00.000Z" },
    ],
  });
  const first = fakeEngine([{ userTaskKey: "ut-cap-1", elementId: "wait-answer", processInstanceKey: "rp-1860" }]);
  await pollUserTasks(data, first.engine);
  assertEquals(first.completions.length, 0, "the first cap escalation is not auto-answered");
  assertEquals((stores.user_tasks ?? []).map((r) => r.user_task_key), ["ut-cap-1"]);

  // The operator answers it (out of band here); the loop runs more rounds and caps again.
  const second = fakeEngine([{ userTaskKey: "ut-cap-2", elementId: "wait-answer", processInstanceKey: "rp-1860" }]);
  await pollUserTasks(data, second.engine);
  assertEquals(second.completions.length, 0, "the second cap escalation is not auto-answered either");
  assertEquals((stores.user_tasks ?? []).some((r) => r.user_task_key === "ut-cap-2"), true, "the second cap reaches the inbox");
});

test("pollUserTasks: one adjudication replays at most MAX_ADJUDICATION_REPLAYS_PER_RUN times in a run, then returns to a human (#1860)", async () => {
  const { MAX_ADJUDICATION_REPLAYS_PER_RUN } = await import("./agentCompletion.ts");
  const question = "Should the timeout be a boundary event or a poller sentinel?";
  const { data, stores } = memData({
    pull_requests: [{ pr_key: "o/r#1861", status: "escalated", process_key: "rp-1861", url: "https://github.com/o/r/pull/1861", title: "Converge" }],
    escalations: [{ id: 1, pr_key: "o/r#1861", status: "open", question }],
    pr_adjudications: [
      { id: 7, pr_key: "o/r#1861", question_fingerprint: questionFingerprint(question), answer: "Boundary event.", adjudicated_by: "alice", adjudicated_kind: "human", adjudicated_at: "2025-01-01T00:00:00.000Z" },
    ],
  });
  for (let i = 0; i < MAX_ADJUDICATION_REPLAYS_PER_RUN; i++) {
    const { engine, completions } = fakeEngine([{ userTaskKey: `ut-r${i}`, elementId: "wait-answer", processInstanceKey: "rp-1861" }]);
    await pollUserTasks(data, engine);
    assertEquals(completions.length, 1, `replay ${i + 1} is within the limit`);
  }
  const over = fakeEngine([{ userTaskKey: "ut-over", elementId: "wait-answer", processInstanceKey: "rp-1861" }]);
  await pollUserTasks(data, over.engine);
  assertEquals(over.completions.length, 0, "the replay over the limit is refused");
  assertEquals((stores.user_tasks ?? []).some((r) => r.user_task_key === "ut-over"), true, "the question goes back to a human");

  // A different run (new process instance) gets a fresh budget.
  const next = fakeEngine([{ userTaskKey: "ut-next", elementId: "wait-answer", processInstanceKey: "rp-1861b" }]);
  stores.pull_requests[0].process_key = "rp-1861b";
  await pollUserTasks(data, next.engine);
  assertEquals(next.completions.length, 1, "a new run replays again");
});
