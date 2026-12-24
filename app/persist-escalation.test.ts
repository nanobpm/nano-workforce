import { validateRoundResult } from "./roundResult.ts";
// Red/green regression for pr.persist-escalation's round-recording (PR #32 review).
//
// The "review stalled" timer arm runs *after* `persist-round` has already inserted an
// `addressed` row for this `round`. Re-inserting a `rounds` row there would record one round as
// both `addressed` and `blocked`, making round history/UI ambiguous. The stalled arm therefore
// passes `recordRound=false`, which must suppress the round insert while still opening the
// escalation. After #786/#789 the max-rounds arm ALSO runs after `persist-round` (the round-cap
// guard moved downstream of progress classification) and likewise passes `recordRound=false`; an
// agent-raised arm with no prior round row omits the flag and must still record the round.
import { test } from "node:test";
import { assertEquals, assertRejects } from "#test-assert";
import { serialTx } from "./serialTx.ts";
import handler from "../workers/persist-escalation/worker.ts";

// `failOn` forces the named table's `update` to throw, so a test can assert the escalation-insert +
// PR-stamp transaction rolls back as a unit (issue #829 — the insert-before-timestamp window).
function fakeApp(opts: { failOn?: string } = {}) {
  const inserts: Record<string, unknown[]> = { rounds: [], escalations: [] };
  const updates: Record<string, unknown[]> = { pull_requests: [] };
  const rows: Record<string, Map<string, unknown>> = {};
  // `apply` decides WHEN a staged write lands: outside a transaction it applies immediately; inside
  // `open().tx()` it is buffered and flushed only on a clean return, so a throw discards it (rollback).
  const makeTable = (name: string, apply: (fn: () => void) => void) => {
    const store = (rows[name] ??= new Map());
    return {
      async get(key: string) {
        return store.get(key);
      },
      async find(where: Record<string, unknown> = {}) {
        return [...store.values()].filter((r: any) => Object.entries(where).every(([k, v]) => r[k] === v));
      },
      async insert(row: unknown) {
        const pk = name === "escalations" ? "id" : name === "rounds" ? "id" : "pr_key";
        const id = name === "escalations" ? 42 : name === "rounds" ? 1 : (row as any).pr_key;
        const stored = pk === "id" ? { id, ...(row as Record<string, unknown>) } : row;
        apply(() => {
          (inserts[name] ??= []).push(row);
          store.set((stored as any)[pk], stored);
        });
        return id;
      },
      async update(key: string, patch: unknown) {
        if (opts.failOn === name) throw new Error(`simulated ${name} update failure`);
        apply(() => {
          (updates[name] ??= []).push({ key, patch });
        });
      },
    };
  };
  const applyNow = (fn: () => void) => fn();
  const app = {
    data: {
      table(name: string, _key?: string) {
        return makeTable(name, applyNow);
      },
      open() {
        return {
          async tx<T>(fn: (t: unknown) => Promise<T>): Promise<T> {
            const staged: Array<() => void> = [];
            const stage = (fn2: () => void) => staged.push(fn2);
            const handle = { table: (name: string, _key?: string) => makeTable(name, stage) };
            const result = await fn(handle); // a throw here skips the flush below — the staged writes roll back
            for (const s of staged) s();
            return result;
          },
        };
      },
    },
  };
  return { app, inserts, updates, rows };
}

test("stalled arm (recordRound=false) does not insert a duplicate rounds row", async () => {
  const { app, inserts } = fakeApp();
  const job = {
    variables: { prKey: "o/r#1", round: 3, status: "blocked", question: "stalled", recordRound: false },
  };
  const out = await handler(job as any, app as any);
  assertEquals(inserts.rounds.length, 0, "no round row when the round was already recorded");
  assertEquals(inserts.escalations.length, 1, "escalation is still opened");
  assertEquals((out as any).escalationId, 42);
});

// Red/green regression for the insert-before-timestamp race (issue #829, Copilot review). The
// escalated-PR self-heal snapshots the PR generation + open-escalation ids and fences its repair on
// them. If this worker inserted the fresh `open` escalation BEFORE stamping the PR's `updated_at`
// (two separate writes), a heal snapshot landing between them would see the new escalation under the
// OLD generation and could retire it, orphaning a live user task. The insert and the PR stamp are now
// one transaction, so they are all-or-nothing: a failed PR stamp must roll the escalation insert back
// — proving no `open` row is ever visible while the PR still carries the pre-escalation generation.
test("persist-escalation opens the escalation and stamps the PR atomically — a failed PR stamp rolls back the escalation insert (issue #829)", async () => {
  const { app, inserts } = fakeApp({ failOn: "pull_requests" });
  const job = { variables: { prKey: "o/r#1", round: 3, status: "blocked", question: "needs input" } };
  await assertRejects(() => handler(job as any, app as any));
  assertEquals(inserts.escalations.length, 0, "the escalation insert rolls back with the failed PR stamp — no orphan open row under the old generation");
});

test("an agent-raised arm without the flag still records the round", async () => {
  const { app, inserts } = fakeApp();
  const job = { variables: { prKey: "o/r#1", round: 3, status: "blocked", question: "needs input" } };
  await handler(job as any, app as any);
  assertEquals(inserts.rounds.length, 1);
  assertEquals((inserts.rounds[0] as any).round_no, 3);
});

// The servicing worker name (harness `agent` var) is stamped on both the round it recorded and
// the escalation it opened, so the durable history identifies who did the work.
test("persist-escalation records the servicing worker on the round and escalation", async () => {
  const { app, inserts } = fakeApp();
  const job = {
    variables: { prKey: "o/r#1", round: 3, status: "blocked", question: "max rounds", agent: "senior" },
  };
  await handler(job as any, app as any);
  assertEquals((inserts.rounds[0] as any).worker, "senior", "the round carries the worker name");
  assertEquals((inserts.escalations[0] as any).worker, "senior", "the escalation carries the worker name");
});

// Issue #1424: the harness completed fix rounds WITHOUT an `agent` variable, so `escalations.worker`
// stayed NULL and nobody could tell which host had serviced the round. The recorder falls back to the
// poller's activation ledger — the leasing worker of the latest activated agent job in the instance.
test("persist-escalation falls back to the activation ledger's leasing worker when `agent` is absent", async () => {
  const { app, inserts, rows } = fakeApp();
  const attempts = (rows.agent_job_attempts ??= new Map());
  attempts.set("j1", { job_key: "j1", process_instance_key: "77", job_type: "senior:pr-review", activated_at: "2026-01-01T00:00:00Z", worker: "old-host" });
  attempts.set("j2", { job_key: "j2", process_instance_key: "77", job_type: "senior:pr-review", activated_at: "2026-01-01T01:00:00Z", worker: "worker-b" });
  attempts.set("j3", { job_key: "j3", process_instance_key: "77", job_type: "senior:pr-review", activated_at: null, worker: null });
  attempts.set("j4", { job_key: "j4", process_instance_key: "99", job_type: "senior:pr-review", activated_at: "2026-01-02T00:00:00Z", worker: "other-run" });
  const job = { processInstanceKey: 77, variables: { prKey: "o/r#1", round: 2, status: "blocked", question: "no workspace" } };
  await handler(job as any, app as any);
  assertEquals((inserts.escalations[0] as any).worker, "worker-b", "the escalation names the latest leasing worker");
  assertEquals((inserts.rounds[0] as any).worker, "worker-b", "the round names it too");
});

// When the convergence-loop passes repo/prNumber and the FK parent is missing (engine/app.db
// desync), persist-escalation reconstructs the `pull_requests` row before the rounds/escalations
// inserts so opening an escalation never dies with an opaque FOREIGN KEY constraint failure.
test("persist-escalation heals a missing pull_requests parent before recording", async () => {
  const { app, inserts, updates } = fakeApp();
  const job = {
    variables: {
      prKey: "o/r#8",
      round: 4,
      status: "blocked",
      question: "max rounds",
      repo: "o/r",
      prNumber: 8,
    },
  };
  await handler(job as any, app as any);
  assertEquals(inserts.pull_requests?.length, 1, "the missing parent is reconstructed");
  // Assert against the reconstruction insert payload (ensurePr) rather than the stored row: the
  // fake update() doesn't apply patches, so the row would otherwise still read the insert's
  // "converging" status and mask the worker's real final state.
  const healed = inserts.pull_requests![0] as any;
  assertEquals(healed.status, "converging", "the healed parent starts in the converging aggregate");
  assertEquals(inserts.rounds.length, 1, "the round is still recorded");
  assertEquals(inserts.escalations.length, 1, "the escalation is still opened");
  // And the worker still moves the (now-present) PR to escalated as its final state.
  assertEquals(updates.pull_requests!.length, 1, "the PR is updated once after the heal");
  assertEquals((updates.pull_requests![0] as any).patch.status, "escalated");
});


test("a padded question is persisted trimmed and returned trimmed (no whitespace drift)", async () => {
  const { app, inserts, updates } = fakeApp();
  const job = { variables: { prKey: "o/r#1", round: 4, status: "needs_input", question: "  needs a decision  " } };
  const out = await handler(job as any, app as any);
  assertEquals((inserts.escalations[0] as any).question, "needs a decision", "escalation stores the trimmed question");
  // The trimmed question is returned as a process variable so the downstream `wait-answer`
  // userTask + `pr-escalation.form` can display it (there is no denormalised PR-row pointer).
  assertEquals((out as any).question, "needs a decision", "the returned question is trimmed too");
  const patch = (updates.pull_requests![0] as any).patch;
  assertEquals(patch.open_escalation_question, undefined, "no denormalised question pointer is written");
  assertEquals(patch.open_escalation_id, undefined, "no denormalised id pointer is written");
});

// REGRESSION (nano-workforce ADR 0002 §1 — retire the blank-question fabrication failure mode).
//
// A blank/absent question must be treated as a NON-escalation: no escalation row, no PR status
// flip to `escalated`, no wait. The worker previously FABRICATED a concrete question from the
// transcript and opened an answerable escalation — that is exactly the failure mode this slice
// retires. This test reproduces that defect (it fails against the old fabricating worker, which
// opened an escalation with `escalationId:42`) and pins the new non-escalation behaviour.
//
// The `gw-status` gateway is the primary guard (its `f_escalate` arm now requires a non-blank
// question — see roundResultDefault.test.ts), so a blank-question round never reaches this worker
// in practice; this asserts the worker's defence-in-depth via the canonical taxonomy.
test("blank question is a non-escalation (no row fabricated, no status flip)", async () => {
  for (const question of [undefined, "", "   "]) {
    const { app, inserts, updates } = fakeApp();
    const job = {
      variables: {
        prKey: "o/r#1",
        round: 2,
        status: "needs_input",
        ...(question === undefined ? {} : { question }),
        "io.nanobpm.agentResult": { output: "the agent's prose review, no result file" },
      },
    };
    const out = await handler(job as any, app as any);
    assertEquals((out as any).escalated, false, "the job reports no escalation");
    assertEquals((out as any).escalationId, null, "no escalation id is minted");
    assertEquals(inserts.escalations.length, 0, "no escalation row is fabricated");
    assertEquals(inserts.rounds.length, 0, "no round row is written for a non-escalation");
    assertEquals(updates.pull_requests?.length ?? 0, 0, "the PR is never flipped to escalated");
  }
});

// A non-human-blocking status (never routed here by `gw-status`, but defensively handled) is a
// transient signal, not a decision-required escalation: it opens nothing.
test("a non-decision status is a non-escalation even with no question", async () => {
  const { app, inserts, updates } = fakeApp();
  const job = { variables: { prKey: "o/r#1", round: 3, status: "in_progress" } };
  const out = await handler(job as any, app as any);
  assertEquals((out as any).escalated, false);
  assertEquals(inserts.escalations.length, 0, "no escalation is opened for a transient status");
  assertEquals(updates.pull_requests?.length ?? 0, 0, "the PR is not flipped to escalated");
});

// When repo/prNumber process variables are absent the heal still runs by parsing the canonical
// `owner/repo#N` prKey, so the escalation's FK parent is never left unguarded.
test("persist-escalation heals from the prKey when repo/prNumber are absent", async () => {
  const { app, inserts } = fakeApp();
  const job = {
    variables: {
      prKey: "o/r#12",
      round: 2,
      status: "needs_input",
      question: "decide",
      abandonUrl: "https://host/app/api/hooks/abandon?token=TOK-en_123",
    },
  };
  await handler(job as any, app as any);
  assertEquals(inserts.pull_requests?.length, 1, "the parent is reconstructed from the prKey");
  const healed = inserts.pull_requests![0] as any;
  assertEquals(healed.repo, "o/r");
  assertEquals(healed.number, 12);
  assertEquals(healed.url, "https://github.com/o/r/pull/12", "URL is derived from the parsed prKey");
  assertEquals(
    healed.abandon_token,
    "TOK-en_123",
    "the running agent's abandon token is preserved from abandonUrl, not re-minted",
  );
});

// #333 — the control-flow escalation arms (no-progress / review-stalled / unaddressed-comments /
// max-rounds) each set an explicit `status="blocked"` + a concrete `question` via `zeebe:input`
// (recordRound=false on every arm that runs after `persist-round` — which, after #786/#789 moved the
// round-cap guard downstream of progress classification, now INCLUDES max-rounds). They route through
// `gw-escalated`, which branches on the worker's `escalated` output. This pins the contract that
// gateway depends on: a control-flow arm with a real question OPENS an escalation and returns
// `escalated:true` + the (trimmed) question, so gw-escalated parks a wait carrying that question —
// never a dead wait with a null question (the #333 defect).
test("a control-flow arm with a concrete question opens an escalation gw-escalated can park", async () => {
  const { app, inserts } = fakeApp();
  const question = "No review arrived within the review-wait timeout (PT30M). A human must decide how to proceed.";
  const job = { variables: { prKey: "o/r#5", round: 2, status: "blocked", question, recordRound: false } };
  const out = await handler(job as any, app as any);
  assertEquals((out as any).escalated, true, "a real control-flow escalation reports escalated:true");
  assertEquals((out as any).question, question, "the question is returned for the wait-answer form");
  assertEquals(inserts.escalations.length, 1, "an escalation row is opened");
  assertEquals(inserts.rounds.length, 0, "recordRound=false suppresses a duplicate round row");
});

// #333 — conversely, the `persist-escalation-blockedcomments` arm maps its question from the
// OPTIONAL `convergeBlockReason`. A blank reason is a NON-escalation: the worker opens nothing and
// returns `escalated:false`, so gw-escalated's default RE-ENTERS the loop instead of parking a dead
// `wait-answer` with a null question. This is the exact wedge the guard eliminates.
test("a control-flow arm with a blank question opens nothing so gw-escalated re-enters", async () => {
  const { app, inserts, updates } = fakeApp();
  const job = { variables: { prKey: "o/r#5", round: 2, status: "blocked", question: "  ", recordRound: false } };
  const out = await handler(job as any, app as any);
  assertEquals((out as any).escalated, false, "a blank-reason arm reports escalated:false");
  assertEquals((out as any).escalationId, null, "no escalation id is minted");
  assertEquals(inserts.escalations.length, 0, "no dead escalation is fabricated");
  assertEquals(updates.pull_requests?.length ?? 0, 0, "the PR is never flipped to escalated");
});

// Issue #1193: a sandboxed agent whose own `git push` failed escalates "restore GitHub auth", but the
// supervisor already pushed the round's commit — that escalation is false and must not page a human.
test("an auth-fault escalation on a round the supervisor pushed is auto-resolved, not surfaced (issue #1193)", async () => {
  const { app, inserts } = fakeApp();
  const question = "git push failed: fatal: could not read Username for 'https://github.com'. Please restore GitHub auth for this worker.";
  const job = {
    elementId: "persist-escalation",
    variables: {
      prKey: "o/r#1",
      round: 3,
      status: "needs_input",
      question,
      "io.nanobpm.agentResult": { pushed: true, headSha: "e5560b60c2" },
    },
  };
  const out = await handler(job as any, app as any);
  assertEquals((out as any).escalated, false, "re-enters the review loop instead of paging");
  assertEquals(inserts.escalations.length, 0, "no escalation row opened");
  // Issue #1951: the suppressed outcome is normalized so re-entry into pr.persist-round records it.
  assertEquals((out as any).status, "addressed");
  assertEquals(validateRoundResult({ status: (out as any).status, question }), "addressed");
  // Without a successful supervisor push the same question is a real escalation (fail closed).
  const second = fakeApp();
  const out2 = await handler({ variables: { prKey: "o/r#1", round: 3, status: "needs_input", question } } as any, second.app as any);
  assertEquals((out2 as any).escalated, true);
  assertEquals(second.inserts.escalations.length, 1);
});

// Issue #1193 (scope): any OTHER raise site — e.g. a merge-loop failure forwarding a host `gh auth login`
// error — can carry a STALE `io.nanobpm.agentResult` from an earlier fix-ci/rebase push. It must never
// suppress: only the review loop's agent-verdict element reads the envelope as the round's own push.
test("a stale supervisor push never suppresses an auth fault raised by a non-agent-verdict element (issue #1193)", async () => {
  for (const elementId of ["merge-esc-attempt", "merge-esc-conflict", "persist-escalation-noprogress", undefined]) {
    const { app, inserts } = fakeApp();
    const job = {
      elementId,
      variables: {
        prKey: "o/r#1",
        round: 3,
        status: "blocked",
        question: "gh: To get started with GitHub CLI, please run:  gh auth login",
        recordRound: false,
        "io.nanobpm.agentResult": { pushed: true, headSha: "e5560b60c2" },
      },
    };
    const out = await handler(job as any, app as any);
    assertEquals((out as any).escalated, true, String(elementId));
    assertEquals(inserts.escalations.length, 1, String(elementId));
  }
});

// Issue #1139 (PR #1457 review): every escalation arm — a converge-gate `superseded` block, a stale
// pre-change merge-loop's deps-timeout — funnels through pr.persist-escalation. A job whose instance no
// longer owns the PR row must open nothing and never stamp the replacement run's row `escalated`.
test("superseded instance (PR row owned by another run) opens no escalation", async () => {
  const { app, inserts, updates, rows } = fakeApp();
  (rows.pull_requests ??= new Map()).set("o/r#1", { pr_key: "o/r#1", process_key: "999", status: "merging" });
  const job = { processInstanceKey: 111, elementId: "merge-esc-deps", variables: { prKey: "o/r#1", round: 3, status: "blocked", question: "deps stuck" } };
  const out = (await handler(job as any, app as any)) as any;
  assertEquals(out.escalated, false);
  assertEquals(out.escalationId, null);
  assertEquals(inserts.escalations.length, 0);
  assertEquals(inserts.rounds.length, 0);
  assertEquals(updates.pull_requests.length, 0, "the replacement run's row is never stamped escalated");
});

test("owning instance still escalates", async () => {
  const { app, inserts } = fakeApp();
  (await app.data.table("pull_requests").insert({ pr_key: "o/r#1", process_key: "111" }));
  const job = { processInstanceKey: 111, elementId: "converge-gate-esc", variables: { prKey: "o/r#1", round: 3, status: "blocked", question: "blocked" } };
  const out = (await handler(job as any, app as any)) as any;
  assertEquals(out.escalated, true);
  assertEquals(inserts.escalations.length, 1);
});

// PR #1457 review: a rejected delivery must TERMINATE its stale instance (not return an ordinary retry
// result that routes on to pr.arm-merge / pr.persist-round), and a RESOLVED row (merged / abandoned /
// orphaned) still owned by this instance must never be re-stamped `escalated`.
function withEngine(app: any) {
  const cancelled: string[] = [];
  app.engine = { async cancelInstance(req: { processInstanceKey: string }) { cancelled.push(String(req.processInstanceKey)); } };
  return cancelled;
}

test("superseded delivery terminates its own stale instance, never the owner", async () => {
  const { app, updates, rows } = fakeApp();
  const cancelled = withEngine(app);
  (rows.pull_requests ??= new Map()).set("o/r#1", { pr_key: "o/r#1", process_key: "999", status: "merging" });
  const job = { processInstanceKey: 111, elementId: "merge-esc-deps", variables: { prKey: "o/r#1", round: 3, status: "blocked", question: "deps stuck" } };
  const out = (await handler(job as any, app as any)) as any;
  assertEquals(out.escalated, false);
  assertEquals(cancelled, ["111"], "the superseded instance is cancelled; the replacement run is untouched");
  assertEquals(updates.pull_requests.length, 0);
});

for (const status of ["merged", "abandoned", "orphaned"]) {
  test(`resolved row (${status}) owned by this instance: no escalation, status not overwritten, instance terminated`, async () => {
    const { app, inserts, updates, rows } = fakeApp();
    const cancelled = withEngine(app);
    (rows.pull_requests ??= new Map()).set("o/r#1", { pr_key: "o/r#1", process_key: "111", status });
    const job = { processInstanceKey: 111, elementId: "merge-esc-deps", variables: { prKey: "o/r#1", round: 3, status: "blocked", question: "deps stuck" } };
    const out = (await handler(job as any, app as any)) as any;
    assertEquals(out.escalated, false);
    assertEquals(inserts.escalations.length, 0);
    assertEquals(inserts.rounds.length, 0);
    assertEquals(
      updates.pull_requests.filter((u: any) => u.patch?.status === "escalated").length,
      0,
      "the resolved row is never overwritten with escalated",
    );
    assertEquals(cancelled, ["111"]);
  });
}

test("superseded delivery: a failed cancel fails the job instead of completing it", async () => {
  const { app, inserts, updates, rows } = fakeApp();
  (app as any).engine = { async cancelInstance() { throw new Error("engine unavailable"); } };
  (rows.pull_requests ??= new Map()).set("o/r#1", { pr_key: "o/r#1", process_key: "999", status: "merging" });
  const job = { processInstanceKey: 111, elementId: "merge-esc-deps", variables: { prKey: "o/r#1", round: 3, status: "blocked", question: "deps stuck" } };
  let threw = false;
  try { await handler(job as any, app as any); } catch { threw = true; }
  assertEquals(threw, true, "a cancel failure must not complete the stale job");
  assertEquals(inserts.escalations.length, 0);
  assertEquals(updates.pull_requests.length, 0);
});

// PR #1457 review: the NON-escalation early return (supervisor-push suppression, blank question) must
// also run the ownership fence — otherwise a superseded instance returns `escalated:false`, routes on to
// pr.persist-round and overwrites the replacement run's `current_round`.
for (const [label, variables] of [
  ["supervisor-push suppression", { status: "needs_input", question: "git push failed: fatal: could not read Username for 'https://github.com'. Please restore GitHub auth for this worker.", "io.nanobpm.agentResult": { pushed: true, headSha: "e5560b60c2" } }],
  ["blank question", { status: "needs_input", question: "   " }],
] as const) {
  test(`superseded delivery on the non-escalation path (${label}) still terminates the stale instance`, async () => {
    const { app, inserts, updates, rows } = fakeApp();
    const cancelled = withEngine(app);
    (rows.pull_requests ??= new Map()).set("o/r#1", { pr_key: "o/r#1", process_key: "999", status: "reviewing" });
    const job = { processInstanceKey: 111, elementId: "persist-escalation", variables: { prKey: "o/r#1", round: 3, ...variables } };
    const out = (await handler(job as any, app as any)) as any;
    assertEquals(out.escalated, false);
    assertEquals(cancelled, ["111"], "the superseded instance is cancelled before it can reach persist-round");
    assertEquals(inserts.escalations.length, 0);
    assertEquals(updates.pull_requests.length, 0);
  });
}

test("owning instance on the supervisor-push path is not terminated", async () => {
  const { app, rows } = fakeApp();
  const cancelled = withEngine(app);
  (rows.pull_requests ??= new Map()).set("o/r#1", { pr_key: "o/r#1", process_key: "111", status: "reviewing" });
  const job = { processInstanceKey: 111, elementId: "persist-escalation", variables: { prKey: "o/r#1", round: 3, status: "needs_input", question: "git push failed: fatal: could not read Username for 'https://github.com'. Please restore GitHub auth for this worker.", "io.nanobpm.agentResult": { pushed: true, headSha: "e5560b60c2" } } };
  const out = (await handler(job as any, app as any)) as any;
  assertEquals(out.escalated, false);
  assertEquals(cancelled, []);
});

test("superseded delivery on the non-escalation path: a failed cancel fails the job", async () => {
  const { app, rows } = fakeApp();
  (app as any).engine = { async cancelInstance() { throw new Error("engine unavailable"); } };
  (rows.pull_requests ??= new Map()).set("o/r#1", { pr_key: "o/r#1", process_key: "999", status: "reviewing" });
  const job = { processInstanceKey: 111, elementId: "persist-escalation", variables: { prKey: "o/r#1", round: 3, status: "needs_input", question: "" } };
  await assertRejects(() => handler(job as any, app as any));
});

test("#1366 review: persist-escalation's heal binds the recovering job's instance as the PR owner", async () => {
  const { app, inserts } = fakeApp();
  const job = { processInstanceKey: "proc-REC", variables: { prKey: "o/r#8", round: 4, status: "blocked", question: "q", repo: "o/r", prNumber: 8 } };
  await handler(job as any, app as any);
  assertEquals((inserts.pull_requests![0] as any).process_key, "proc-REC");
});

// Issue #1564: a takeover between pr.persist-round (which recorded this instance's blocked /
// needs_input round) and pr.persist-escalation leaves that round a human hold with no escalation.
// The rejection must retire ONLY this instance's hold row to `superseded`.
function seedRound(rows: Record<string, Map<string, unknown>>, id: number, row: Record<string, unknown>) {
  (rows.rounds ??= new Map()).set(String(id), { id, ...row });
}

test("superseded rejection marks this instance's human-hold round superseded (takeover interleaved after persist-round)", async () => {
  const { app, updates, rows } = fakeApp();
  const cancelled = withEngine(app);
  (rows.pull_requests ??= new Map()).set("o/r#1", { pr_key: "o/r#1", process_key: "111", status: "reviewing" });
  // persist-round (instance 111) records the blocked round …
  seedRound(rows, 7, { pr_key: "o/r#1", round_no: 3, status: "blocked", process_instance_key: "111" });
  // … the replacement run's own row and an unrelated earlier round must stay untouched.
  seedRound(rows, 8, { pr_key: "o/r#1", round_no: 3, status: "blocked", process_instance_key: "999" });
  seedRound(rows, 6, { pr_key: "o/r#1", round_no: 2, status: "needs_input", process_instance_key: "111" });
  // … then a replacement run takes the PR row over before persist-escalation runs.
  (rows.pull_requests as Map<string, unknown>).set("o/r#1", { pr_key: "o/r#1", process_key: "999", status: "reviewing" });
  const job = { processInstanceKey: 111, elementId: "persist-escalation", variables: { prKey: "o/r#1", round: 3, status: "blocked", question: "stuck", recordRound: false } };
  const out = (await handler(job as any, app as any)) as any;
  assertEquals(out.escalated, false);
  assertEquals(cancelled, ["111"]);
  const roundUpdates = (updates.rounds ?? []) as Array<{ key: unknown; patch: any }>;
  assertEquals(roundUpdates.map((u) => u.key), [7]);
  assertEquals(roundUpdates[0].patch.status, "superseded");
  assertEquals(updates.pull_requests.length, 0);
});

test("takeover inside the escalation transaction also marks the hold round superseded", async () => {
  const { app, updates, rows } = fakeApp();
  withEngine(app);
  seedRound(rows, 7, { pr_key: "o/r#1", round_no: 3, status: "needs_input", process_instance_key: "111" });
  const prRows = (rows.pull_requests ??= new Map());
  let reads = 0;
  const realGet = prRows.get.bind(prRows);
  prRows.get = (k: string) => (++reads === 1 ? { pr_key: k, process_key: "111", status: "reviewing" } : { pr_key: k, process_key: "999", status: "reviewing" }) ?? realGet(k);
  const job = { processInstanceKey: 111, elementId: "persist-escalation", variables: { prKey: "o/r#1", round: 3, status: "needs_input", question: "which?", recordRound: false } };
  const out = (await handler(job as any, app as any)) as any;
  assertEquals(out.escalated, false);
  assertEquals(((updates.rounds ?? []) as any[]).map((u) => [u.key, u.patch.status]), [[7, "superseded"]]);
});

test("a resolved-row rejection does not relabel the owning run's rounds", async () => {
  const { app, updates, rows } = fakeApp();
  withEngine(app);
  (rows.pull_requests ??= new Map()).set("o/r#1", { pr_key: "o/r#1", process_key: "111", status: "merged" });
  seedRound(rows, 7, { pr_key: "o/r#1", round_no: 3, status: "blocked", process_instance_key: "111" });
  const job = { processInstanceKey: 111, elementId: "persist-escalation", variables: { prKey: "o/r#1", round: 3, status: "blocked", question: "x", recordRound: false } };
  await handler(job as any, app as any);
  assertEquals((updates.rounds ?? []).length, 0);
});

test("superseded-hold marking and cancellation wait for an open transaction to release (PR #1659 review)", async () => {
  const { app, updates, rows } = fakeApp();
  const cancelled = withEngine(app);
  (rows.pull_requests ??= new Map()).set("o/r#1", { pr_key: "o/r#1", process_key: "999", status: "reviewing" });
  seedRound(rows, 7, { pr_key: "o/r#1", round_no: 3, status: "blocked", process_instance_key: "111" });
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  // Another handler's transaction is OPEN (not yet released) while this handler runs: an unqueued
  // write would join it on the shared connection and be rolled back with it.
  const failing = serialTx(app.data.open() as any, async () => {
    await gate;
    throw new Error("boom");
  });
  const job = { processInstanceKey: 111, elementId: "persist-escalation", variables: { prKey: "o/r#1", round: 3, status: "blocked", question: "x", recordRound: false } };
  const done = handler(job as any, app as any);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assertEquals((updates.rounds ?? []).length, 0, "the hold mark must queue behind the open transaction");
  assertEquals(cancelled, [], "the stale instance is not cancelled before its hold is durably marked");
  release();
  await assertRejects(() => failing);
  await done;
  assertEquals(((updates.rounds ?? []) as any[]).map((u) => [u.key, u.patch.status]), [[7, "superseded"]]);
  assertEquals(cancelled, ["111"]);
});
