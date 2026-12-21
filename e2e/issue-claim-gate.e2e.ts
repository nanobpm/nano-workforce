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
import { type AdmitGithubState, admitGithubState, installAdmitGithub } from "./support/github-admit.ts";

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
    await startPlan();
    assert.deepEqual(state.assignees.get(7), [US]);
    const flows = takenFlows(app);
    assert.ok(flows.includes("gw-readiness->issue-claim-call"), `the claim runs first (flows: ${flows.join(", ")})`);
    assert.ok(flows.includes("gw-plan-claim->gw-lock-join"), "then the repo lock");
    assert.ok(flows.includes(PLANNING), "and the plan proceeds");
    const ledger = await app.db.open().query<{ run_key: string }>(`SELECT run_key FROM issue_claims`);
    assert.deepEqual(
      ledger.map((r) => r.run_key),
      ["plan:owner/repo#7"],
      "owned under the plan's run key",
    );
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
    assert.ok(takenFlows(app).includes("n0_clNeed->n0_lock"), "skips the claim gate");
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
    assert.ok(takenFlows(app).includes("n0_clGw->n0_end"), `the step ends skipped (flows: ${takenFlows(app).join(", ")})`);
    assert.deepEqual(state.assignees.get(7), [OTHER]);
  });
});
