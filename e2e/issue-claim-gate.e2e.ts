// End-to-end proof of the issue claim on the two non-feature paths (issue #1668): plan-fanout epics and
// delivery-graph agent steps that close an issue. Both call the ONE callable `issue-claim-gate.bpmn`
// (the canonical `pr.issue-claim` worker + `issue-claim-escalation` lock warning), against the WASM
// engine with a stubbed GitHub (e2e/support/github-admit.ts): an unassigned issue is assigned to the nwf
// login before the first agent job; one assigned only to another login escalates and creates no agent
// job; a release removes only the assignment nwf added.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type TestApp } from "@nanobpm/urban-testkit";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import type { DeliveryGraph } from "../nano-generated/api-io.d.ts";
import { resetViewerLoginCache } from "../app/issueClaim.ts";
import { runDeliveryGraph } from "../app/deliveryRunner.ts";
import { acquireRepoLock, releaseRepoLock } from "../app/repoLockStore.ts";
import { type AdmitGithubState, admitGithubState, installAdmitGithub } from "./support/github-admit.ts";
import { settleFully } from "./support/time.ts";

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const US = "nwf-bot";
const OTHER = "someone-else";

interface TakenFlow {
  from: string;
  to: string;
}

function takenFlows(app: TestApp): string[] {
  const snapshot = app.snapshot();
  const flows = Array.isArray(snapshot.takenSequenceFlows) ? snapshot.takenSequenceFlows : [];
  return flows.filter((f): f is TakenFlow => typeof f === "object" && f !== null && "from" in f && "to" in f).map((f) => `${f.from}->${f.to}`);
}

function planVars(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    planKey: "owner/repo#7",
    repo: "owner/repo",
    issue: "owner/repo#7",
    issueNumber: 7,
    issueUrl: "https://github.com/owner/repo/issues/7",
    planFindings: null,
    planReviewEpoch: 0,
    escalationSlaTimeout: "PT24H",
    escalationAssignee: null,
    blackboardUrl: "http://blackboard.local/x",
    blackboardBrief: "",
    baseBranch: "epic/e2e",
    baseBranchBrief: "",
    waveCount: 1,
    readinessProbes: null,
    probeTimeout: null,
    probePollEvery: null,
    gateKey: null,
    resolvedArtifacts: null,
    ...overrides,
  };
}

const PLANNING = "lock-wait->ensure-base-branch";

describe("issue claim on plan-fanout and delivery-graph agent steps (issue #1668)", () => {
  let state: AdmitGithubState;
  let restore: (() => void) | undefined;
  let app: TestApp;
  let dbDir: string;

  beforeEach(async () => {
    state = admitGithubState("owner/repo", "main");
    state.viewerLogin = US;
    resetViewerLoginCache();
    restore = installAdmitGithub(state);
    dbDir = testTmpDir("nwf-claim-gate-");
    app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dbDir, "app.db")}` } });
  });
  afterEach(async () => {
    await app.stop();
    rmSync(dbDir, { recursive: true, force: true });
    restore?.();
    resetViewerLoginCache();
  });
  after(() => resetViewerLoginCache());

  async function claimTasks() {
    return (await app.engine.searchUserTasks({ state: "CREATED" })).filter((t) => t.elementId === "issue-claim-escalation");
  }

  async function startPlan(overrides: Record<string, unknown> = {}): Promise<string> {
    const { processInstanceKey } = await app.engine.createInstance({ processDefinitionId: "plan-fanout", variables: planVars(overrides) });
    await app.settle();
    return String(processInstanceKey);
  }

  test("plan-fanout: an unassigned epic issue is assigned to the nwf login before the plan agent", async () => {
    const planInstance = await startPlan();
    assert.deepEqual(state.assignees.get(7), [US]);
    const flows = takenFlows(app);
    assert.ok(flows.includes("gw-readiness->issue-claim-call"), `the claim runs first (flows: ${flows.join(", ")})`);
    assert.ok(flows.includes("gw-plan-claim->gw-lock-join"), "then the repo lock");
    assert.ok(flows.includes(PLANNING), "and the plan proceeds");
    const ledger = await app.db.open().query<{ run_key: string; instance_key: string | null }>(`SELECT run_key, instance_key FROM issue_claims`);
    assert.deepEqual(
      ledger.map((r) => r.run_key),
      ["plan:owner/repo#7"],
      "owned under the plan's run key",
    );
    // PR #1792 review: bound to the CALLER (the plan instance), never left unbound or bound to the gate.
    assert.equal(ledger[0]?.instance_key, planInstance, "the claim is bound to the plan instance that called the gate");
  });

  test("plan-fanout: a claim from a replaced plan instance is fenced and assigns nothing", async () => {
    // PR #1792 review: the plan key is reused by a relaunch; a gate called by a stale instance must not
    // acquire the claim the CURRENT instance (here a different one, bound on the plan row) owns.
    const ts = new Date().toISOString();
    await app.db
      .open()
      .exec(`INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [
        "owner/repo#7",
        "owner/repo",
        7,
        "https://github.com/owner/repo/issues/7",
        "planning",
        "999999",
        ts,
        ts,
      ]);
    await startPlan();
    assert.equal(state.assignees.get(7)?.length ?? 0, 0, "a stale caller never assigns the issue");
  });

  test("plan-fanout: an issue held by another login escalates with the lock warning and never plans", async () => {
    state.assignees.set(7, [OTHER]);
    await startPlan();
    assert.equal((await claimTasks()).length, 1, `lock warning raised (flows: ${takenFlows(app).join(", ")})`);
    assert.ok(!takenFlows(app).includes("gw-plan-claim->gw-lock-join"), "no repo lock");
    assert.ok(!takenFlows(app).includes(PLANNING), "no plan agent job");
    assert.deepEqual(state.assignees.get(7), [OTHER]);
  });

  test("plan-fanout: take over adds us beside the other login and plans", async () => {
    state.assignees.set(7, [OTHER]);
    await startPlan();
    const [task] = await claimTasks();
    await app.engine.completeUserTask(task.userTaskKey, { resolution: "takeover" });
    await app.settle();
    assert.deepEqual(state.assignees.get(7), [OTHER, US]);
    assert.ok(takenFlows(app).includes(PLANNING));
  });

  test("plan-fanout: wait continues once the issue is unassigned", async () => {
    state.assignees.set(7, [OTHER]);
    await startPlan();
    const [task] = await claimTasks();
    await app.engine.completeUserTask(task.userTaskKey, { resolution: "wait" });
    await app.settle();
    await app.advanceTime(5 * 60_000 + 1_000);
    assert.ok(!takenFlows(app).includes(PLANNING), "still held → keeps waiting");
    state.assignees.set(7, []);
    await app.advanceTime(5 * 60_000 + 1_000);
    await app.settle();
    assert.deepEqual(state.assignees.get(7), [US]);
    assert.ok(takenFlows(app).includes(PLANNING), `the wait ends on release (flows: ${takenFlows(app).join(", ")})`);
  });

  test("plan-fanout: cancel records the plan as cancelled and never touches the other login", async () => {
    state.assignees.set(7, [OTHER]);
    await startPlan();
    const [task] = await claimTasks();
    await app.engine.completeUserTask(task.userTaskKey, { resolution: "cancel" });
    await app.settle();
    const flows = takenFlows(app);
    assert.ok(flows.includes("gw-plan-claim->record-plan-claim-cancelled"), `flows: ${flows.join(", ")}`);
    assert.ok(flows.includes("record-plan-claim-cancelled->EndPlanClaimCancelled"));
    assert.ok(!flows.includes(PLANNING));
    assert.deepEqual(state.assignees.get(7), [OTHER]);
  });

  test("plan-fanout: abandoning the lock drain releases only the assignment nwf added", async () => {
    await app.db.open().exec(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at) VALUES ('owner/repo', 'owner/repo#99', 'exclusive', 'held', 't0', 't0')`);
    await startPlan({ lockDrainTimeout: "PT2M" });
    assert.deepEqual(state.assignees.get(7), [US]);
    for (let i = 0; i < 3; i++) await app.advanceTime(61_000);
    await app.settle();
    const [drain] = (await app.engine.searchUserTasks({ state: "CREATED" })).filter((t) => t.elementId === "lock-drain-escalation");
    assert.ok(drain, "the lock drain escalates");
    await app.engine.completeUserTask(drain.userTaskKey, { resolution: "abandon" });
    await app.settle();
    assert.ok(takenFlows(app).includes("lock-release-abandoned->issue-claim-release-abandoned"));
    assert.deepEqual(state.assignees.get(7), [], "our own claim is dropped");
  });

  test("plan-fanout: a pre-existing assignment to us is never removed on abandon", async () => {
    state.assignees.set(7, [US]);
    await app.db.open().exec(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at) VALUES ('owner/repo', 'owner/repo#99', 'exclusive', 'held', 't0', 't0')`);
    await startPlan({ lockDrainTimeout: "PT2M" });
    for (let i = 0; i < 3; i++) await app.advanceTime(61_000);
    await app.settle();
    const [drain] = (await app.engine.searchUserTasks({ state: "CREATED" })).filter((t) => t.elementId === "lock-drain-escalation");
    await app.engine.completeUserTask(drain.userTaskKey, { resolution: "abandon" });
    await app.settle();
    assert.deepEqual(state.assignees.get(7), [US], "not ours to remove");
  });

  async function startPlanViaApi(): Promise<string> {
    const started = await app.api?.call("startPlanFanout", { body: { issue: "owner/repo#7", baseBranch: "epic/e2e" } });
    assert.equal(started?.status, 202, JSON.stringify(started));
    await settleFully(app);
    const [plan] = await app.db.open().query<{ process_key: string | null }>(`SELECT process_key FROM plans WHERE plan_key = ?`, ["owner/repo#7"]);
    assert.ok(plan?.process_key, "the plan row is bound");
    return String(plan.process_key);
  }

  // Issue #1795: an adopted sub-issue (`Closes #8`) is claimed before its slice's implementation agent.
  const childSlicePlan = () => ({ tasks: [{ id: "issue-8", title: "Child", prompt: "Deliver the full stated scope of #8. Closes #8." }] });

  test("plan-fanout: an adopted sub-issue is claimed before its slice's agent and NOT released by the slice (siblings share the plan's claim; PR #1844 review)", async () => {
    let childAtJob: string[] | undefined;
    await app.engine.registerWorker("senior:plan", async () => childSlicePlan());
    await app.engine.registerWorker("senior:plan-review", async () => ({ approved: true, findings: "" }));
    await app.engine.registerWorker("senior:feature", async () => {
      childAtJob = [...(state.assignees.get(8) ?? [])];
      return { status: "blocked", summary: "cannot proceed" };
    });
    const planInstance = await startPlanViaApi();
    assert.deepEqual(childAtJob, [US], `the child is assigned before the slice agent (flows: ${takenFlows(app).join(", ")})`);
    const rows = await app.db.open().query<{ run_key: string; instance_key: string | null; state: string }>(`SELECT run_key, instance_key, state FROM issue_claims WHERE issue_number = 8`);
    assert.equal(rows[0]?.run_key, "plan:owner/repo#7", "owned under the plan's run key");
    assert.equal(rows[0]?.instance_key, planInstance, "bound to the plan instance, two levels above the gate");
    assert.ok(!takenFlows(app).some((f) => f.includes("slice-claim-release")), `no per-slice release (flows: ${takenFlows(app).join(", ")})`);
    assert.deepEqual(state.assignees.get(8), [US], "a slice never drops the shared plan claim a sibling may rely on; the plan's run-ended reconcile does");
    assert.deepEqual(state.assignees.get(7), [US], "the epic claim is untouched");
  });

  test("plan-fanout: an adopted sub-issue held by another login escalates and runs no agent; cancel skips the slice (issue #1795)", async () => {
    state.assignees.set(8, [OTHER]);
    let ran = 0;
    await app.engine.registerWorker("senior:plan", async () => childSlicePlan());
    await app.engine.registerWorker("senior:plan-review", async () => ({ approved: true, findings: "" }));
    await app.engine.registerWorker("senior:feature", async () => {
      ran++;
      return { status: "blocked" };
    });
    await startPlanViaApi();
    const tasks = await claimTasks();
    assert.equal(tasks.length, 1, `lock warning for the held child (flows: ${takenFlows(app).join(", ")})`);
    assert.equal(ran, 0, "no implementation agent while the child is claimed elsewhere");
    await app.engine.completeUserTask(tasks[0].userTaskKey, { resolution: "cancel" });
    await settleFully(app);
    assert.equal(ran, 0, "a cancelled child claim never runs the agent");
    assert.ok(takenFlows(app).includes("ic_claim_out_gw->slice-claim-skip"), `the slice is skipped (flows: ${takenFlows(app).join(", ")})`);
    assert.deepEqual(state.assignees.get(8), [OTHER], "another login's assignment is never touched");
  });

  const closingStep = (prompt: string): DeliveryGraph => ({
    name: "claim graph",
    nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt } }],
    edges: [],
  });

  test("delivery graph: a step that closes an issue claims it before its first agent job", async () => {
    let assignedAtJob: string[] | undefined;
    await app.engine.registerWorker("senior:feature", async () => {
      assignedAtJob = [...(state.assignees.get(7) ?? [])];
      return { status: "done" };
    });
    const run = await runDeliveryGraph(app.engine, closingStep("Deliver the full stated scope of owner/repo#7. Closes owner/repo#7."), { repository: "owner/repo", baseBranch: "main" });
    assert.ok(run.ok, JSON.stringify(run));
    await app.settle();
    assert.deepEqual(assignedAtJob, [US], `assigned before the agent job (flows: ${takenFlows(app).join(", ")})`);
  });

  test("delivery graph: a step that closes several issues claims every one before its first agent job (issue #1795)", async () => {
    let assignedAtJob: [string[], string[]] | undefined;
    await app.engine.registerWorker("senior:feature", async () => {
      assignedAtJob = [[...(state.assignees.get(7) ?? [])], [...(state.assignees.get(8) ?? [])]];
      return { status: "done" };
    });
    const run = await runDeliveryGraph(app.engine, closingStep("Deliver the full stated scope of owner/repo#7. Deliver the full stated scope of owner/repo#8. Closes owner/repo#7. Closes owner/repo#8."), { repository: "owner/repo", baseBranch: "main" });
    assert.ok(run.ok, JSON.stringify(run));
    await app.settle();
    assert.deepEqual(assignedAtJob, [[US], [US]], `both targets assigned before the agent job (flows: ${takenFlows(app).join(", ")})`);
    const ledger = await app.db.open().query<{ issue_number: number }>(`SELECT issue_number FROM issue_claims ORDER BY issue_number`);
    assert.deepEqual(ledger.map((r) => Number(r.issue_number)), [7, 8], "one ledger row per target");
  });

  test("delivery graph: a later closing target held by another login escalates once and blocks the agent; cancel skips the step (issue #1795)", async () => {
    state.assignees.set(8, [OTHER]);
    let ran = 0;
    await app.engine.registerWorker("senior:feature", async () => {
      ran++;
      return { status: "done" };
    });
    const run = await runDeliveryGraph(app.engine, closingStep("Deliver the full stated scope of owner/repo#7. Deliver the full stated scope of owner/repo#8. Closes owner/repo#7. Closes owner/repo#8."), { repository: "owner/repo", baseBranch: "main" });
    assert.ok(run.ok, JSON.stringify(run));
    await app.settle();
    const tasks = await claimTasks();
    assert.equal(tasks.length, 1, `one lock warning, for the held target only (flows: ${takenFlows(app).join(", ")})`);
    assert.equal(ran, 0, "no agent job while a later target is claimed elsewhere");
    assert.deepEqual(state.assignees.get(7), [US], "the free target is claimed");
    await app.engine.completeUserTask(tasks[0].userTaskKey, { resolution: "cancel" });
    await app.settle();
    assert.equal(ran, 0, "a cancelled claim never runs the agent");
    // Issue #2017: the skipped step hands back the free target it had already claimed.
    assert.deepEqual(state.assignees.get(7) ?? [], [], "the claim taken before the cancel is released");
    assert.deepEqual(await claimStates(), ["7:released"]);
    assert.ok(takenFlows(app).includes("n0_clGw->n0_clRel"), `the cancel skips the step (flows: ${takenFlows(app).join(", ")})`);
    assert.deepEqual(state.assignees.get(8), [OTHER]);
  });

  test("delivery graph: with two held targets, cancelling ONE warning skips the step and withdraws the other (PR #1844 review)", async () => {
    state.assignees.set(7, [OTHER]);
    state.assignees.set(8, [OTHER]);
    let ran = 0;
    await app.engine.registerWorker("senior:feature", async () => {
      ran++;
      return { status: "done" };
    });
    const run = await runDeliveryGraph(app.engine, closingStep("Deliver the full stated scope of owner/repo#7. Deliver the full stated scope of owner/repo#8. Closes owner/repo#7. Closes owner/repo#8."), { repository: "owner/repo", baseBranch: "main" });
    assert.ok(run.ok, JSON.stringify(run));
    await app.settle();
    const tasks = await claimTasks();
    assert.equal(tasks.length, 2, "one lock warning per held target");
    await app.engine.completeUserTask(tasks[0].userTaskKey, { resolution: "cancel" });
    await settleFully(app);
    assert.equal(ran, 0, "a cancelled claim never runs the agent");
    assert.ok(takenFlows(app).includes("n0_clGw->n0_clRel"), `one cancel skips the step without answering the other (flows: ${takenFlows(app).join(", ")})`);
    assert.equal((await claimTasks()).length, 0, "the sibling target's warning is withdrawn");
  });

  test("delivery graph: a step that closes no issue takes no claim", async () => {
    let ran = 0;
    await app.engine.registerWorker("senior:feature", async () => {
      ran++;
      return { status: "done" };
    });
    const run = await runDeliveryGraph(app.engine, closingStep("Refactor the parser."), { repository: "owner/repo", baseBranch: "main" });
    assert.ok(run.ok);
    await app.settle();
    assert.equal(ran, 1);
    assert.ok(takenFlows(app).includes("n0_clNeed->n0_psNeed"), "skips the claim gate");
    assert.equal(state.assignees.size, 0);
  });

  test("delivery graph: an issue held by another login escalates and creates no agent job; cancel skips the step", async () => {
    state.assignees.set(7, [OTHER]);
    let ran = 0;
    await app.engine.registerWorker("senior:feature", async () => {
      ran++;
      return { status: "done" };
    });
    const run = await runDeliveryGraph(app.engine, closingStep("Deliver the full stated scope of owner/repo#7. Closes owner/repo#7."), { repository: "owner/repo", baseBranch: "main" });
    assert.ok(run.ok);
    await app.settle();
    const [task] = await claimTasks();
    assert.ok(task, `lock warning raised (flows: ${takenFlows(app).join(", ")})`);
    assert.equal(ran, 0, "no agent job while claimed elsewhere");
    await app.engine.completeUserTask(task.userTaskKey, { resolution: "cancel" });
    await app.settle();
    assert.equal(ran, 0, "a cancelled claim never runs the agent");
    // PR #1792 review: the cancelled step ends `skipped` THROUGH the producer-contract gate (no required
    // emits here, so the skip satisfies it), never straight to the end.
    assert.ok(takenFlows(app).includes("n0_clGw->n0_clRel"), `the cancel releases the step's claims first (flows: ${takenFlows(app).join(", ")})`);
    assert.ok(takenFlows(app).includes("n0_clSkipCt->n0_gate"), `the cancel routes through the contract gate (flows: ${takenFlows(app).join(", ")})`);
    assert.ok(takenFlows(app).includes("n0_gate->n0_unlockGw"), `a contract-safe skip proceeds (flows: ${takenFlows(app).join(", ")})`);
    assert.deepEqual(state.assignees.get(7), [OTHER]);
  });

  test("delivery graph: a cancelled claim whose skip would strand a routing split parks on the producer-contract escalation", async () => {
    // PR #1792 review: a skipped step leaves its routing fact null, which matches no arm of a true/false
    // split without a default. The cancel must take the producer-contract gate, not end the node.
    state.assignees.set(7, [OTHER]);
    const graph: DeliveryGraph = {
      name: "claim split graph",
      nodes: [
        { id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "Deliver the full stated scope of owner/repo#7. Closes owner/repo#7." }, emits: [{ name: "approved", type: "boolean" }] },
        { id: "yes", kind: "agent", agent: { jobType: "senior:yes" } },
        { id: "no", kind: "agent", agent: { jobType: "senior:no" } },
      ],
      edges: [
        { from: "impl", to: "yes", when: "impl.approved", equals: true },
        { from: "impl", to: "no", when: "impl.approved", equals: false },
      ],
    };
    const run = await runDeliveryGraph(app.engine, graph, { repository: "owner/repo", baseBranch: "main" });
    assert.ok(run.ok, JSON.stringify(run));
    await app.settle();
    const [task] = await claimTasks();
    assert.ok(task, "lock warning raised");
    await app.engine.completeUserTask(task.userTaskKey, { resolution: "cancel" });
    await app.settle();
    const flows = takenFlows(app);
    assert.ok(flows.includes("n0_clGw->n0_clRel"), `the cancel releases the step's claims first (flows: ${flows.join(", ")})`);
    assert.ok(flows.includes("n0_clSkipCt->n0_gate"), `the cancel routes through the contract gate (flows: ${flows.join(", ")})`);
    assert.ok(!flows.includes("n0_gate->n0_unlockGw"), "a skip that strands the split never proceeds");
    const parked = (await app.engine.searchUserTasks({ state: "CREATED" })).map((t) => t.elementId);
    assert.ok(parked.some((id) => id?.endsWith("__contract") || id?.includes("__n0")), `parks on the producer-contract escalation (open: ${parked.join(", ")})`);
    assert.deepEqual(state.assignees.get(7), [OTHER]);
  });

  // Issue #2017: a step skipped while a sibling still waits on a human must not keep its claims — the graph
  // is live, so the run-ended reconcile would leave the issue looking held.
  const CLOSES_7_8 = "Deliver the full stated scope of owner/repo#7. Deliver the full stated scope of owner/repo#8. Closes owner/repo#7. Closes owner/repo#8.";
  const HUMAN_SIBLING: DeliveryGraph["nodes"][number] = { id: "review", kind: "human", human: { prompt: "check the rollout" } };
  const openTasks = async () => await app.engine.searchUserTasks({ state: "CREATED" });
  const claimStates = async () =>
    (await app.db.open().query<{ issue_number: number; run_key: string; state: string }>(`SELECT issue_number, run_key, state FROM issue_claims ORDER BY issue_number, run_key`)).map((r) => `${r.issue_number}:${r.state}`);

  /** Start `graph` behind a queued exclusive run and wait for `count` lock-drain escalations. */
  async function drainTasks(graph: DeliveryGraph, count = 1) {
    assert.ok((await acquireRepoLock(app.db, app.engine, { repo: "owner/repo", runKey: "holder", mode: "shared" })).granted);
    assert.equal((await acquireRepoLock(app.db, app.engine, { repo: "owner/repo", runKey: "excl", mode: "exclusive" })).granted, false);
    const run = await runDeliveryGraph(app.engine, graph, { repository: "owner/repo", baseBranch: "main", lockDrainTimeout: "PT1M" });
    assert.ok(run.ok, JSON.stringify(run));
    await app.settle();
    const drains = async () => (await openTasks()).filter((t) => t.elementId === "lock-drain-escalation");
    for (let i = 0; i < 5 && (await drains()).length < count; i++) {
      await app.advanceTime(61_000);
      await app.settle();
    }
    const tasks = await drains();
    assert.equal(tasks.length, count, `lock-drain escalations (flows: ${takenFlows(app).join(", ")})`);
    return tasks;
  }

  test("delivery graph: abandoning the lock wait releases every claim of that step while a sibling still waits on a human (issue #2017)", async () => {
    state.assignees.set(9, [US]);
    const impl = closingStep(CLOSES_7_8).nodes[0];
    const [drain] = await drainTasks({ name: "abandon graph", nodes: [impl, HUMAN_SIBLING], edges: [] });
    assert.deepEqual([state.assignees.get(7), state.assignees.get(8)], [[US], [US]], "claimed before the lock wait");
    await app.engine.completeUserTask(drain.userTaskKey, { resolution: "abandon" });
    await settleFully(app);
    assert.ok((await openTasks()).length > 0, "the sibling still waits on a human, so the graph is live");
    assert.deepEqual([state.assignees.get(7) ?? [], state.assignees.get(8) ?? []], [[], []], `both claims are released (flows: ${takenFlows(app).join(", ")})`);
    assert.deepEqual(await claimStates(), ["7:released", "8:released"]);
    assert.deepEqual(state.assignees.get(9), [US], "an assignment this step never made is untouched");
    const flows = takenFlows(app);
    assert.ok(flows.includes("n0_ldMark->n0_clRel") && flows.includes("n0_clRel->n0_clSkipCt"), `released before the skip contract (flows: ${flows.join(", ")})`);
  });

  test("delivery graph: abandoning never removes an assignment the step did not add (issue #2017)", async () => {
    state.assignees.set(7, [US]);
    const impl = closingStep(CLOSES_7_8).nodes[0];
    const [drain] = await drainTasks({ name: "abandon pre-assigned", nodes: [impl, HUMAN_SIBLING], edges: [] });
    await app.engine.completeUserTask(drain.userTaskKey, { resolution: "abandon" });
    await settleFully(app);
    assert.deepEqual(state.assignees.get(7), [US], "assigned before the run: not ours to remove");
    assert.deepEqual(state.assignees.get(8) ?? [], [], "the step's own claim is released");
  });

  test("delivery graph: an abandoned step keeps a claim another step of the graph also closes (issue #2017)", async () => {
    const [a] = closingStep(CLOSES_7_8).nodes;
    const [b] = closingStep("Deliver the full stated scope of Owner/Repo#7. Deliver the full stated scope of owner/repo#9. Closes Owner/Repo#7. Closes owner/repo#9.").nodes;
    const tasks = await drainTasks({ name: "abandon shared", nodes: [{ ...a, id: "a" }, { ...b, id: "b" }], edges: [] }, 2);
    // Abandon whichever step's claim added the shared assignment: its ledger row is the one a release would act on.
    const owners = await app.db.open().query<{ run_key: string }>(`SELECT run_key FROM issue_claims WHERE issue_number = 7 AND state = 'held'`);
    assert.equal(owners.length, 1, "one step added the shared assignment");
    const [element, own, other] = owners[0].run_key.endsWith(":n0:lock") ? ["n0", 8, 9] : ["n1", 9, 8];
    const mine: typeof tasks = [];
    for (const t of tasks) {
      const vars = await app.engine.searchVariables({ userTaskKey: t.userTaskKey, name: "nodeElement" });
      if (vars.some((v) => String(v.value).includes(element))) mine.push(t);
    }
    assert.equal(mine.length, 1);
    await app.engine.completeUserTask(mine[0].userTaskKey, { resolution: "abandon" });
    await settleFully(app);
    assert.deepEqual(state.assignees.get(7), [US], "the sibling still relies on the shared assignment");
    assert.deepEqual(state.assignees.get(own) ?? [], [], "the abandoned step's unshared claim is released");
    assert.deepEqual(state.assignees.get(other), [US], "the sibling's own claim is untouched");
  });

  test("delivery graph: Retry after an abandon re-claims the released issue before its agent runs (issue #2017)", async () => {
    let atJob: string[] | undefined;
    await app.engine.registerWorker("senior:feature", async () => {
      atJob = [...(state.assignees.get(7) ?? [])];
      return { status: "done", approved: true };
    });
    await app.engine.registerWorker("senior:yes", async () => ({ status: "done" }));
    const [drain] = await drainTasks({
      name: "abandon retry",
      nodes: [
        { id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "Deliver the full stated scope of owner/repo#7. Closes owner/repo#7." }, emits: [{ name: "approved", type: "boolean" }] },
        { id: "yes", kind: "agent", agent: { jobType: "senior:yes" } },
        { id: "no", kind: "agent", agent: { jobType: "senior:no" } },
      ],
      edges: [
        { from: "impl", to: "yes", when: "impl.approved", equals: true },
        { from: "impl", to: "no", when: "impl.approved", equals: false },
      ],
    });
    await app.engine.completeUserTask(drain.userTaskKey, { resolution: "abandon" });
    await settleFully(app);
    assert.deepEqual(state.assignees.get(7) ?? [], [], "released while the skip contract waits on a human");
    const contract = (await openTasks()).find((t) => t.elementId?.startsWith("delivery-human-task"));
    assert.ok(contract, "the stranded split parks on the producer-contract escalation");
    await releaseRepoLock(app.db, app.engine, { repo: "owner/repo", runKey: "holder" });
    await releaseRepoLock(app.db, app.engine, { repo: "owner/repo", runKey: "excl" });
    await app.engine.completeUserTask(contract.userTaskKey, { decision: "retry" });
    await settleFully(app);
    assert.deepEqual(atJob, [US], `re-claimed before the agent job (flows: ${takenFlows(app).join(", ")})`);
  });
});
