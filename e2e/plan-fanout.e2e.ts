// End-to-end proof for the plan-fanout escalations migrated to native user tasks + forms
// (epic #156, slice U2). Boots the whole app against the WASM engine and drives the REAL
// plan-fanout.bpmn to each of its three human-decision points — the implementation-phase task
// escalation, the plan-review cap escalation, and the trial-merge escalation — by registering stub
// `senior:*` agent workers that steer the process. At each park it asserts the escalation is a
// native `userTask`, then completes it via the engine's user-task API and asserts the TYPED
// completion variables routed the downstream decision gateway.
//
// The gateway assertions are the falsifiable core (mirroring the U0 spine): the WASM engine folds a
// completed instance's variables away, so we assert on the cumulative taken sequence flows instead
// — an empty/wrong completion would take a different (default) branch. Each scenario boots its own
// app so `takenSequenceFlows` (engine-global, cumulative) reflects exactly one instance's routing.
//
// Run with `npm run e2e`.

import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { EngineJob } from "@nanobpm/urban/runtime";
import { assertThatDb, assertThatResponse, type TestApp } from "@nanobpm/urban-testkit";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { recoverBranchCreate } from "../app/repoEnvelope.ts";
import { admitGithubState, installAdmitGithub } from "./support/github-admit.ts";
import { advancePastTimer, settleFully } from "./support/time.ts";

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const GITHUB_ENV_OVERRIDES: Record<string, string> = {
  NANO_PR_GITHUB_TRANSPORT: "token",
  GITHUB_TOKEN: "",
};

interface InboxTask {
  userTaskKey: string;
  elementId?: string;
  variables?: Record<string, unknown>;
}

interface TakenFlow {
  from: string;
  to: string;
}

function takenFlows(app: TestApp): string[] {
  const snapshot = app.snapshot();
  const flows = Array.isArray(snapshot.takenSequenceFlows) ? snapshot.takenSequenceFlows : [];
  return flows
    .filter((f): f is TakenFlow => typeof f === "object" && f !== null && "from" in f && "to" in f)
    .map((f) => `${f.from}->${f.to}`);
}

/** A stub `senior:*` agent worker. Handlers are keyed by job type; each returns the process
 *  variables the real agent would emit. */
type Stub = (job: EngineJob) => Record<string, unknown> | void;

describe("plan-fanout escalations (U2 — task + plan-review + trial-merge → userTask + form)", () => {
  const savedEnv = new Map<string, string | undefined>();
  let restoreGithub: (() => void) | undefined;
  // The shared hermetic GitHub state (issue #907 asserts NO epic-slice comment lands on the parent).
  const githubState = admitGithubState("owner/repo", "main");

  before(() => {
    for (const [k, v] of Object.entries(GITHUB_ENV_OVERRIDES)) {
      savedEnv.set(k, process.env[k]);
      process.env[k] = v;
    }
    // ADR 0003: `startPlanFanout` + the `pr.ensure-base-branch` head task now pass through base
    // admission, which reads/creates the base ref. Pin the hermetic `token` transport + fetch stub.
    restoreGithub = installAdmitGithub(githubState);
  });

  after(() => {
    restoreGithub?.();
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  /** Boot a fresh app (isolated engine + DB), register the given `senior:*` stubs, run `body`, and
   *  tear down. Each scenario gets its own engine so `takenSequenceFlows` is that run's alone. */
  async function withApp(
    stubs: Record<string, Stub>,
    body: (ctx: { app: TestApp; planKey: string; processKey: string }) => Promise<void>,
  ): Promise<void> {
    const dbDir = testTmpDir("nwf-u2-");
    const app = await bootPreMigrated(APP_ROOT, {
      env: { NANO_APP_DB_URL: `file:${join(dbDir, "app.db")}` },
    });
    try {
      for (const [jobType, stub] of Object.entries(stubs)) {
        await app.engine.registerWorker(jobType, async (job) => stub(job) ?? undefined);
      }
      const planKey = "owner/repo#1";
      const started = await app.api?.call("startPlanFanout", { body: { issue: planKey, baseBranch: "epic/e2e" } });
      assert.ok(started, "the OpenAPI driver is available");
      assertThatResponse(started).hasStatus(202);
      // Drive the whole fanout to quiescence: a wave whose PRs open enrolls each PR via
      // `pr.record-wave` -> `submitPr` -> nested `createInstance`, whose re-entrant drain leaves the
      // enroller undrained for a tick (issue #786's `pr.capture-head`). A single settle parks the
      // plan one tick early (before the trial-merge gate opens), so settle to true quiescence.
      await settleFully(app);
      const plan = await app.db
        .table<{ plan_key: string; process_key: string | null }>("plans", "plan_key")
        .findOne({ plan_key: planKey });
      assert.ok(plan?.process_key, "the plan row carries the engine process-instance key");
      await body({ app, planKey, processKey: plan!.process_key! });
    } finally {
      await app.stop();
      rmSync(dbDir, { recursive: true, force: true });
    }
  }

  async function openTask(app: TestApp, processKey: string, elementId: string): Promise<InboxTask> {
    // Root-scoped: the implement-stage escalation now parks on a `human-escalation` grandchild the
    // shared `implement-cell` spawns (ADR 0006 S4); plan-level tasks (plan-review, empty-plan,
    // trial-merge, the caps-timeout `feature-escalation`) still park on the root and remain
    // discoverable under a root-scoped search (a superset of the parent's own tasks).
    const tasks = await app.engine.searchUserTasks({ rootProcessInstanceKey: processKey });
    const match = tasks.find((t) => t.elementId === elementId);
    assert.ok(match, `expected an open ${elementId} user task (open: ${tasks.map((t) => t.elementId).join(", ")})`);
    return match!;
  }

  // A planner that emits a single independent task, and a reviewer that approves — the shortest
  // path to the implementation phase where the task escalation lives.
  const singleTaskPlan: Stub = () => ({ tasks: [{ id: "t1", title: "T1", prompt: "do t1" }] });
  const approveReview: Stub = () => ({ approved: true, findings: "" });

  test("host-git provisioning: each slice's implement-cell agent job carries the repository envelope AND the deterministic branch.create (#684/#945)", async () => {
    // The whole-epic seed emits `io.nanobpm.agentTask.repository` so every slice's `senior:feature`
    // agent gets an ISOLATED clone instead of clobbering the worker's launch dir. The process variable
    // rides down through the wave subprocess + `implement-cell-call` callActivity into each agent job.
    // The epic seed carries the BASE branch as `ref` but NO `branch.create` — each slice's
    // `feat/<task.id>` differs per MI child, so it can't be named at seed time. Issue #945: the
    // per-instance `slice-branch` worker (first step of each implement-cell) now stamps the deterministic `branch.create` (`feat/<task.id>`)
    // onto the envelope as a FLAT dotted process variable (`io.nanobpm.agentTask.branch.create`), which
    // the c8ctl harness deep-merges with the whole-object seed — so a retry re-derives the SAME branch
    // and the durable WIP checkpoint restore matches (previously every retry cut a random
    // `nano/agent-work/*` fallback and discarded the prior session's work).
    let agentVars: Record<string, unknown> = {};
    await withApp(
      {
        "senior:plan": singleTaskPlan,
        "senior:plan-review": approveReview,
        "senior:feature": (job) => {
          agentVars = job.variables as Record<string, unknown>;
          return { status: "blocked", summary: "n/a" };
        },
      },
      async ({ app }) => {
        await app.settle();
        const agentTask = agentVars["io.nanobpm.agentTask"] as Record<string, any> | undefined;
        assert.ok(agentTask, "the epic slice's senior:feature job carried the io.nanobpm.agentTask envelope");
        const agentRepo = agentTask.repository;
        assert.equal(agentRepo.url, "https://github.com/owner/repo.git", "the harness clones the target repo");
        assert.equal(agentRepo.ref, "epic/e2e", "the epic seed checks out the BASE (integration) branch");
        assert.equal(agentRepo.singleBranch, true, "the blobless/single-branch monorepo shaping rides along");
        assert.equal(agentRepo.filter, "blob:none");
        // The whole-object seed still omits `branch` (it can't name a per-child branch)…
        assert.equal("branch" in agentTask, false, "the whole-object seed carries no per-slice branch");
        // …but the per-instance slice-branch worker stamps it as a FLAT dotted variable, which the harness
        // merges onto the SAME envelope. Assert the dotted variable is present and names the
        // deterministic `feat/<task.id>` branch (the single task here is `t1`).
        assert.equal(
          agentVars["io.nanobpm.agentTask.branch.create"],
          "feat/t1",
          "slice-branch stamps the deterministic per-slice branch.create as a flat dotted variable (#945)",
        );
        // Round-trip through the harness normalizer shape: the merged envelope must recover
        // `branch.create` from the top level (proving the dotted variable and the whole-object seed
        // merge into one envelope the harness reads).
        assert.equal(
          recoverBranchCreate({}, agentVars),
          "feat/t1",
          "the harness merges the dotted branch.create with the whole-object seed envelope (#945)",
        );
      },
    );
  });

  test("sibling isolation: two parallel slices each see their OWN branch.create, never a sibling's (#945)", async () => {
    // A per-slice branch emitted into the SHARED plan-fanout MI body lands on the epic root, so a
    // sibling's emission overwrites it and a slice can inherit `feat/<sibling>` — sending its work and
    // checkpoint to the wrong branch. The emitter runs inside each implement-cell instance instead, so
    // every activation's recovered branch must be `feat/<its own task.id>`.
    const seen: Array<{ id: unknown; branch: string | undefined }> = [];
    await withApp(
      {
        "senior:plan": () => ({
          tasks: [
            { id: "t1", title: "T1", prompt: "do t1" },
            { id: "t2", title: "T2", prompt: "do t2" },
          ],
        }),
        "senior:plan-review": approveReview,
        "senior:feature": (job) => {
          const vars = job.variables as Record<string, any>;
          seen.push({ id: vars.task?.id, branch: recoverBranchCreate({}, vars) });
          return { status: "blocked", summary: "n/a" };
        },
      },
      async ({ app }) => {
        await app.settle();
        assert.deepEqual(
          seen.map((s) => s.id).sort(),
          ["t1", "t2"],
          "both sibling slices activated their implement-task",
        );
        for (const s of seen) {
          assert.equal(s.branch, `feat/${String(s.id)}`, `slice ${String(s.id)} must see its OWN branch.create`);
        }
      },
    );
  });

  test("retry determinism: a re-dispatched implement-task names the SAME branch.create, so the WIP checkpoint restore matches (#945)", async () => {
    // Issue #945's field failure: every c8ctl retry of an implement-cell slice cut a NEW random
    // `nano/agent-work/*` fallback branch, so the durable WIP checkpoint (keyed on the deterministic
    // `feat/<task.id>`) was NEVER restored — each retry started from the epic base and discarded the
    // prior session's work. The fix makes `branch.create` a pure function of `task.id`, so a retry
    // re-derives the SAME branch and the checkpoint restore matches. Drive the implement-task through
    // TWO activations of the SAME slice (an escalation parks it; answering re-dispatches it — the same
    // re-activation an idle-kill retry produces) and assert both carry the identical recovered
    // `branch.create`.
    const seenBranches: Array<string | undefined> = [];
    await withApp(
      {
        "senior:plan": singleTaskPlan,
        "senior:plan-review": approveReview,
        "senior:feature": (job) => {
          seenBranches.push(recoverBranchCreate({}, job.variables as Record<string, unknown>));
          // First activation escalates (parks for a human); the resume (second activation) blocks.
          return seenBranches.length === 1
            ? { status: "escalated", question: "Which API should I use?", summary: "parked for a human" }
            : { status: "blocked", summary: "resumed after answer" };
        },
      },
      async ({ app, processKey }) => {
        // First activation parked on the human-escalation task; answer it to re-dispatch the SAME slice.
        const task = await openTask(app, processKey, "escalation");
        await app.engine.completeUserTask(task.userTaskKey, { resolution: "answer", answer: "use v2" });
        await app.settle();
        assert.equal(seenBranches.length, 2, "the implement-task was activated twice (initial + retry)");
        assert.equal(seenBranches[0], "feat/t1", "the FIRST activation carries the deterministic branch.create");
        assert.equal(
          seenBranches[1],
          seenBranches[0],
          "the RETRY activation re-derives the SAME branch.create — the WIP checkpoint restore matches (#945)",
        );
      },
    );
  });

  test("task escalation: a native userTask parks the child; answering routes back to implement-task", async () => {
    let featureCalls = 0;
    await withApp(
      {
        "senior:plan": singleTaskPlan,
        "senior:plan-review": approveReview,
        "senior:feature": () => {
          featureCalls += 1;
          return featureCalls === 1
            ? { status: "escalated", question: "Which API should I use?", summary: "parked for a human" }
            : { status: "blocked", summary: "resumed after answer" };
        },
      },
      async ({ app, processKey }) => {
        const task = await openTask(app, processKey, "escalation");
        assert.ok(task.userTaskKey, "the human-escalation cell task carries a completable userTaskKey");

        // Answer it: the typed resolution loops the cell back to re-dispatch the SAME task.
        await app.engine.completeUserTask(task.userTaskKey, { resolution: "answer", answer: "use v2" });
        await app.settle();

        const flows = takenFlows(app);
        assert.ok(
          flows.includes("ic_gw_answer->record-implementing") && flows.includes("record-implementing->implement-sla-arm"),
          `answer routed back to implement-task through the cell reset (flows: ${flows.join(", ")})`,
        );
        assert.ok(
          !flows.includes("ic_gw_answer->ic_end"),
          "the abandon (default) flow was NOT taken",
        );
      },
    );
  });

  test("task escalation: abandoning routes to the task-done end (default flow)", async () => {
    await withApp(
      {
        "senior:plan": singleTaskPlan,
        "senior:plan-review": approveReview,
        "senior:feature": () => ({
          status: "escalated",
          question: "Blocked — abandon?",
          summary: "parked",
        }),
      },
      async ({ app, processKey }) => {
        const task = await openTask(app, processKey, "escalation");
        await app.engine.completeUserTask(task.userTaskKey, { resolution: "abandon" });
        await app.settle();

        const flows = takenFlows(app);
        assert.ok(
          flows.includes("ic_gw_answer->ic_end"),
          `abandon routed to the cell's task-done end (flows: ${flows.join(", ")})`,
        );
        assert.ok(
          !flows.includes("ic_gw_answer->record-implementing"),
          "the answer loop was NOT taken",
        );
      },
    );
  });

  test("plan-review escalation: proceed overrides the gate and routes to select-wave", async () => {
    await withApp(
      {
        "senior:plan": singleTaskPlan,
        "senior:plan-review": () => ({ approved: false, findings: "not good enough" }),
        "senior:feature": () => ({ status: "blocked", summary: "n/a" }),
      },
      async ({ app, processKey }) => {
        const task = await openTask(app, processKey, "plan-review-decision");
        await app.engine.completeUserTask(task.userTaskKey, { directive: "proceed", notes: "ship it" });
        await app.settle();

        const flows = takenFlows(app);
        assert.ok(
          flows.includes("gw-plan-answer->gw-pr-slot-needed"),
          `proceed routed to the wave (flows: ${flows.join(", ")})`,
        );
        assert.ok(flows.includes("pr-slot-call->select-wave"), "the PR limit is asked, then the wave runs");
        assert.ok(
          !flows.includes("gw-plan-answer->discover-sub-issues"),
          "the revise (default) flow was NOT taken",
        );
      },
    );
  });

  test("plan-review escalation: revise loops back to plan and resets the review epoch", async () => {
    await withApp(
      {
        "senior:plan": singleTaskPlan,
        "senior:plan-review": () => ({ approved: false, findings: "still not good" }),
        "senior:feature": () => ({ status: "blocked", summary: "n/a" }),
      },
      async ({ app, planKey, processKey }) => {
        const task = await openTask(app, processKey, "plan-review-decision");
        await app.engine.completeUserTask(task.userTaskKey, { directive: "revise", notes: "narrow scope" });
        await app.settle();

        const flows = takenFlows(app);
        assert.ok(
          flows.includes("gw-plan-answer->discover-sub-issues"),
          `revise routed back to plan (flows: ${flows.join(", ")})`,
        );

        // The user task bumped `planReviewEpoch`; record-plan-review derived the fresh epoch and
        // reset the round budget — proving the epoch is computed from completed plan-review tasks
        // across rounds (epoch 0's rounds, then a fresh epoch 1 round 0 after the human revise).
        const reviews = await app.db
          .table<{ plan_key: string; epoch: number; round: number }>("plan_reviews", "plan_key")
          .find({ plan_key: planKey });
        assert.ok(
          reviews.some((r) => r.epoch === 0),
          "the first review epoch (0) was recorded",
        );
        assert.ok(
          reviews.some((r) => r.epoch === 1 && r.round === 0),
          `a fresh epoch 1 round 0 was recorded after revise (epochs: ${reviews.map((r) => `${r.epoch}.${r.round}`).join(", ")})`,
        );
      },
    );
  });

  // Empty-plan escalation (issues #623/#624 — regression for production instance-46 / epic #1067). A
  // planner that legitimately emits `{tasks:[]}` (meta/tracking epic, or all sub-issues closed) must
  // NOT enter the adversarial plan-review loop (feeding an empty plan into review caused a
  // plan↔plan-review livelock — it can neither be approved nor produce findings), and must NOT
  // auto-terminate from an intermediate signal while the instance is still live (#624). Instead it is
  // parked for OPERATOR ATTENTION at the `empty-plan-escalation` user task; a human then Accepts
  // (no-op done) or Revises (re-plan).
  test("empty plan parks at the operator escalation (non-terminal), never entering plan-review (issues #623/#624)", async () => {
    let reviewCalls = 0;
    await withApp(
      {
        "senior:plan": () => ({ tasks: [], note: "all sub-issues closed" }),
        // If this ever fires, the empty plan wrongly entered the review loop.
        "senior:plan-review": () => {
          reviewCalls += 1;
          return { approved: false, findings: "" };
        },
        "senior:feature": () => ({ status: "blocked", summary: "n/a" }),
      },
      async ({ app, planKey, processKey }) => {
        const flows = takenFlows(app);
        assert.ok(
          flows.includes("gw-plan-empty->empty-plan-escalation"),
          `empty plan routed to the operator escalation (flows: ${flows.join(", ")})`,
        );
        assert.ok(
          !flows.includes("gw-plan-empty->review-plan"),
          "the has-tasks flow into plan-review was NOT taken",
        );
        assert.equal(reviewCalls, 0, "the plan-review agent must never run for an empty plan");

        // The instance is parked at the operator user task — a completable escalation exists.
        const task = await openTask(app, processKey, "empty-plan-escalation");
        assert.ok(task.userTaskKey, "the empty-plan escalation carries a completable userTaskKey");

        // While parked, the plan is NON-terminal: the instance is still live (#624), so terminal
        // `done` is owned by the poller on COMPLETED, not written here from the empty-plan signal.
        await assertThatDb(app)
          .table("plans")
          .hasRow({ plan_key: planKey, status: "planning", outcome: "all sub-issues closed" });
      },
    );
  });

  test("empty-plan escalation: accept routes to the taskless-done end (no-op epic)", async () => {
    await withApp(
      {
        "senior:plan": () => ({ tasks: [], note: "all sub-issues closed" }),
        "senior:plan-review": () => ({ approved: true, findings: "" }),
        "senior:feature": () => ({ status: "blocked", summary: "n/a" }),
      },
      async ({ app, processKey }) => {
        const task = await openTask(app, processKey, "empty-plan-escalation");
        await app.engine.completeUserTask(task.userTaskKey, { directive: "accept", notes: "meta epic" });
        await app.settle();

        const flows = takenFlows(app);
        assert.ok(
          flows.includes("gw-empty-plan-answer->lock-release-taskless"),
          `accept routed to the taskless-done end (flows: ${flows.join(", ")})`,
        );
        assert.ok(
          !flows.includes("gw-empty-plan-answer->discover-sub-issues"),
          "the revise (default) flow was NOT taken",
        );
      },
    );
  });

  test("empty-plan escalation: revise re-plans, re-parking a still-empty plan at the operator (never auto-terminating)", async () => {
    let reviewCalls = 0;
    const planPrompts: Array<string | undefined> = [];
    await withApp(
      {
        "senior:plan": (job) => {
          planPrompts.push((job.variables as Record<string, unknown>).appendPrompt as string | undefined);
          return { tasks: [], note: "all sub-issues closed" };
        },
        "senior:plan-review": () => {
          reviewCalls += 1;
          return { approved: true, findings: "" };
        },
        "senior:feature": () => ({ status: "blocked", summary: "n/a" }),
      },
      async ({ app, processKey }) => {
        const task = await openTask(app, processKey, "empty-plan-escalation");
        await app.engine.completeUserTask(task.userTaskKey, { directive: "revise", notes: "look again" });
        await app.settle();

        const flows = takenFlows(app);
        assert.ok(
          flows.includes("gw-empty-plan-answer->discover-sub-issues"),
          `revise routed back to the planner (flows: ${flows.join(", ")})`,
        );
        // The operator's revision guidance must actually reach the re-plan: `empty-plan-escalation`
        // folds `notes` into `planFindings`, which the `plan` task renders into its `appendPrompt`.
        const rePlanPrompt = planPrompts.at(-1);
        assert.ok(
          rePlanPrompt?.includes("look again"),
          `operator revise notes were delivered to the re-plan appendPrompt (got: ${JSON.stringify(rePlanPrompt)})`,
        );
        // The re-plan is still empty, so it re-parks at a fresh operator escalation — it neither
        // enters plan-review nor auto-terminates.
        const reparked = await openTask(app, processKey, "empty-plan-escalation");
        assert.ok(reparked.userTaskKey, "a still-empty re-plan re-parks at the operator escalation");
        assert.equal(reviewCalls, 0, "the plan-review agent must never run for an empty plan");
      },
    );
  });

  // A two-task wave whose PRs both open triggers the D3 trial-merge gate; a suite-failed trial
  // parks on the trial-merge decision user task.
  const twoTaskPlan: Stub = () => ({
    tasks: [
      { id: "t1", title: "T1", prompt: "do t1" },
      { id: "t2", title: "T2", prompt: "do t2" },
    ],
  });
  const openBothPrs: Stub = (job) => {
    const taskId = (job.variables as { task?: { id?: string } }).task?.id;
    return taskId === "t2"
      ? { status: "opened", pr: "owner/repo#102", summary: "opened t2" }
      : { status: "opened", pr: "owner/repo#101", summary: "opened t1" };
  };
  const trialSuiteFailed: Stub = () => ({ result: "suite-failed", failing: "combined suite red" });

  async function driveToTrialDecision(
    action: string,
  ): Promise<string[]> {
    let flows: string[] = [];
    await withApp(
      {
        "senior:plan": twoTaskPlan,
        "senior:plan-review": approveReview,
        "senior:feature": openBothPrs,
        "senior:trial-merge": trialSuiteFailed,
      },
      async ({ app, processKey }) => {
        const task = await openTask(app, processKey, "trial-merge-decision");
        await app.engine.completeUserTask(task.userTaskKey, { action, notes: `chose ${action}` });
        await app.settle();
        flows = takenFlows(app);
      },
    );
    return flows;
  }

  test("trial-merge escalation: proceed routes through the wave-converge gate toward the more-waves gate", async () => {
    const flows = await driveToTrialDecision("proceed");
    // F3 (#1007 review): proceed now routes to the wave-converge gate (which enrolls the wave's opened
    // PRs after the trial-merge gate), then on toward gw-more — no longer directly to gw-more.
    assert.ok(
      flows.includes("gw-trial-answer->gw-converge-wave"),
      `proceed routed to the wave-converge gate (flows: ${flows.join(", ")})`,
    );
  });

  test("trial-merge escalation: rebase re-runs the trial merge (default flow)", async () => {
    const flows = await driveToTrialDecision("rebase");
    assert.ok(
      flows.includes("gw-trial-answer->trial-merge"),
      `rebase routed back to trial-merge (flows: ${flows.join(", ")})`,
    );
  });

  test("trial-merge escalation: abandon enrolls the wave converge-only, then finalizes the plan (#1007 round 3)", async () => {
    const flows = await driveToTrialDecision("abandon");
    // Round 3 (#1007 review): abandon no longer short-circuits to record-results — that left the
    // wave's opened PRs unenrolled (their missing pull_requests rows wedged the delivery rollup at
    // "converging" forever). It routes THROUGH the wave-converge gate, which enrolls every opened
    // slice (converge-only, the operator's merge opt-out), then on toward gw-more → record-results.
    assert.ok(
      flows.includes("gw-trial-answer->gw-converge-wave"),
      `abandon routed to the wave-converge gate (flows: ${flows.join(", ")})`,
    );
    assert.ok(
      !flows.includes("gw-trial-answer->record-results"),
      `abandon no longer short-circuits record-results (flows: ${flows.join(", ")})`,
    );
  });

  // Issue #1998: a diagnosed mechanical failure is fixed and retried before a human is asked.
  const diagnosed = (target: string) => ({
    result: "suite-failed",
    failing: ["build"],
    regressed: ["build"],
    inherited: [],
    inheritedHeads: [],
    remediation: "build-order",
    remediationTarget: target,
    summary: "codegen runs after tsc",
  });

  async function driveAutoFix(opts: { trial: (attempt: number) => Record<string, unknown>; fix: Stub }) {
    githubState.branches.set("epic/e2e", "1".repeat(40));
    let trials = 0;
    const fixes: EngineJob[] = [];
    let flows: string[] = [];
    let summary = "";
    let decisions = 0;
    try {
      await withApp(
        {
          "senior:plan": twoTaskPlan,
          "senior:plan-review": approveReview,
          "senior:feature": openBothPrs,
          "senior:trial-merge": () => opts.trial(++trials),
          "senior:integration-fix": (job) => {
            fixes.push(job);
            return opts.fix(job);
          },
        },
        async ({ app, planKey }) => {
          await settleFully(app);
          flows = takenFlows(app);
          const open = await app.engine.searchUserTasks({ state: "CREATED" });
          decisions = open.filter((t: InboxTask) => t.elementId === "trial-merge-decision").length;
          const rows = await app.db.table<{ id: number; plan_key: string; summary: string | null }>("plan_trial_merges", "id").find({ plan_key: planKey });
          summary = rows.sort((x, y) => y.id - x.id)[0]?.summary ?? "";
        },
      );
    } finally {
      githubState.branches.delete("epic/e2e");
    }
    return { trials, fixes, flows, summary, decisions };
  }
  const pushFix: Stub = () => {
    githubState.branches.set("epic/e2e", "2".repeat(40));
    return { status: "fixed", summary: "moved codegen first" };
  };

  test("trial-merge auto-fix: a pushed fix reruns the trial and no human is asked (issue #1998)", async () => {
    const r = await driveAutoFix({ trial: (n) => (n === 1 ? diagnosed("epic-base") : { result: "clean" }), fix: pushFix });
    assert.equal(r.trials, 2);
    assert.equal(r.fixes.length, 1);
    assert.equal(r.decisions, 0);
    assert.ok(r.flows.includes("gw-trial-fixed->trial-merge"), r.flows.join(", "));
  });

  test("trial-merge auto-fix: a rerun that is still red asks the human after one attempt", async () => {
    const r = await driveAutoFix({ trial: () => diagnosed("epic-base"), fix: pushFix });
    assert.equal(r.trials, 2);
    assert.equal(r.fixes.length, 1, "one automatic attempt per wave");
    assert.equal(r.decisions, 1);
    assert.match(r.summary, /was pushed: moved codegen first/);
  });

  test("trial-merge auto-fix: a blocked agent asks the human without a rerun", async () => {
    const r = await driveAutoFix({
      trial: () => diagnosed("epic-base"),
      fix: () => ({ status: "blocked", summary: "not a build-order defect", question: "Which contract wins?" }),
    });
    assert.equal(r.trials, 1);
    assert.equal(r.decisions, 1);
    assert.match(r.summary, /Which contract wins\?/);
  });

  test("trial-merge auto-fix: a claimed fix that never reached the branch asks the human", async () => {
    const r = await driveAutoFix({ trial: () => diagnosed("epic-base"), fix: () => ({ status: "fixed", summary: "done" }) });
    assert.equal(r.trials, 1);
    assert.equal(r.decisions, 1);
    assert.match(r.summary, /gained no commit/);
  });

  test("an epic slice that opens a PR posts NO comment on the parent epic (issue #907)", async () => {
    // The "PR opened" issue link is gated on `claimIssue`, which only a single-issue feature run
    // seeds (app/feature.ts). An epic slice's `issue` is the SHARED parent epic, which must never be
    // claimed or commented per-slice — so a slice that opens its PR leaves the epic's thread empty.
    const before = (githubState.issueComments.get(1) ?? []).length;
    await withApp(
      {
        "senior:plan": singleTaskPlan,
        "senior:plan-review": approveReview,
        "senior:feature": () => ({ status: "opened", pr: "owner/repo#101", summary: "opened the slice" }),
      },
      async () => {
        assert.equal(
          (githubState.issueComments.get(1) ?? []).length,
          before,
          "the parent epic gained NO comment from the slice's delivered PR",
        );
      },
    );
  });

  test("keyless opened: a wave-1 slice that omits `pr` is reconciled from GitHub, so wave 2 still dispatches (issue #1011)", async () => {
    // The #1011 defect: wave-1's agent reported `opened` without a `pr` key; the empty merge-target set
    // cleared the wave vacuously and the dependant was skipped ("dependency not opened") → NO_WORK_DISPATCHED.
    // The wave-1 slice uses a globally-unique `issue-<N>` id: since #1198 an open PR on a PLAN-LOCAL branch
    // (`feat/t1`) is adopted only with per-run ownership proof, which a keyless result without a supervisor
    // push cannot supply — that fail-closed path is covered in app/implementReconcile.test.ts.
    githubState.openPrs.set("feat/issue-71", { number: 225, base: "epic/e2e" });
    const dispatched: string[] = [];
    try {
      await withApp(
        {
          "senior:plan": () => ({
            tasks: [
              { id: "issue-71", title: "T1", prompt: "do t1" },
              { id: "t2", title: "T2", prompt: "do t2", dependsOn: ["issue-71"] },
            ],
          }),
          "senior:plan-review": approveReview,
          "senior:feature": (job) => {
            const task = (job.variables as { task?: { id?: string } }).task;
            dispatched.push(String(task?.id));
            // t1 omits `pr` (the defect); t2 reports a keyed PR.
            return task?.id === "issue-71" ? { status: "opened", summary: "opened via gh" } : { status: "opened", pr: "owner/repo#226" };
          },
        },
        async ({ app, planKey }) => {
          await assertThatDb(app)
            .table("plan_tasks")
            .hasRow({ plan_key: planKey, task_id: "issue-71", status: "opened", pr_key: "owner/repo#225" });
          // The wave gate (poller) releases wave 2 once t1's PR merges — publish it directly here.
          await app.engine.publishMessage({ name: "wave-merged", correlationKey: planKey, variables: {} });
          await settleFully(app);
          assert.deepEqual(dispatched, ["issue-71", "t2"], "wave 2's dependant was dispatched");
        },
      );
    } finally {
      githubState.openPrs.delete("feat/issue-71");
    }
  });

  // Capability edge (issue #289): a task that declares cross-repo `needs` must PARK at the
  // `wait-caps-resolved` barrier (never take the no-needs shortcut), and publishing `caps-resolved`
  // correlated on the per-task barrier key `<planKey>:<taskId>` must release it into `implement-task`
  // with the late-bound resolved-deps brief appended to the agent prompt. This ALSO proves the
  // subprocess-level `capsGateKey = planKey + ":" + task.id` ioMapping resolves (the correlation would
  // never match otherwise).
  test("capability edge: a task with needs parks at wait-caps-resolved and caps-resolved releases it (#289)", async () => {
    const capTaskPlan: Stub = () => ({
      tasks: [
        {
          id: "t1",
          title: "T1",
          prompt: "do t1",
          needs: [{ capabilityRef: "nanobpm/nano-ide#274", package: "@nanobpm/urban" }],
        },
      ],
    });
    let featureBrief: unknown;
    await withApp(
      {
        "senior:plan": capTaskPlan,
        "senior:plan-review": approveReview,
        "senior:feature": (job) => {
          featureBrief = (job.variables as Record<string, unknown>)?.["resolvedDepsBrief"];
          return { status: "opened", summary: "built t1", pr: "owner/repo#2" };
        },
      },
      async ({ app, planKey, processKey }) => {
        const needRows = await app.db
          .table<{ plan_key: string; task_id: string; capability_ref: string }>("plan_task_needs", "plan_key")
          .find({ plan_key: planKey });
        assert.ok(needRows.length > 0, "the task's capability need was persisted");
        // The fan-out must have reached the barrier gateway's needs branch, NOT the no-needs shortcut,
        // and must be parked at `wait-caps-resolved` (the feature agent has NOT run yet).
        const parked = takenFlows(app);
        assert.ok(
          // engine-wasm 0.22+: the token parks AT the event-based gateway; an arm's flow is taken only
          // when that arm's event fires.
          parked.includes("w_gw_needs->w_gw_caps") && !parked.includes("w_gw_caps->wait-caps-resolved"),
          `task with needs routed through the barrier gateway to wait-caps-resolved (flows: ${parked.join(", ")})`,
        );
        assert.ok(
          !parked.includes("w_gw_needs->implement-cell-call"),
          "the no-needs shortcut was NOT taken for a task that declares needs",
        );
        assert.equal(featureBrief, undefined, "the agent has not been dispatched while parked at the barrier");

        // Release the barrier exactly as the host reconciler would: publish `caps-resolved` correlated
        // on the per-task barrier key with the late-bound resolved-deps brief.
        const barrierKey = `${planKey}:t1`;
        await app.engine.publishMessage({
          name: "caps-resolved",
          correlationKey: barrierKey,
          variables: { resolvedDepsBrief: "\n\nRESOLVED: @nanobpm/urban@0.54.0" },
        });
        await app.settle();

        const flows = takenFlows(app);
        assert.ok(
          flows.includes("wait-caps-resolved->implement-cell-call") && flows.includes("ic_entry_gw->implement-sla-arm"),
          `caps-resolved released the barrier into the implement cell (flows: ${flows.join(", ")})`,
        );
        assert.equal(
          featureBrief,
          "\n\nRESOLVED: @nanobpm/urban@0.54.0",
          `the late-bound resolved-deps brief reached the agent (got: ${JSON.stringify(featureBrief)})`,
        );
        assert.ok(processKey, "processKey resolved");
      },
    );
  });

  // Capability barrier liveness (issue #289): a task whose declared cross-repo capability NEVER
  // resolves (the reviewer's `UnresolvableCapabilityRefError` wedge: a `caps-resolved` message the
  // host reconciler can never publish) must NOT park at `wait-caps-resolved` forever. The barrier is
  // an event-based gateway racing the resolve message against a bounded `capsWaitTimeout` timer; when
  // the bound elapses the timer arm fires and the token escalates to the `feature-escalation` operator
  // user task (with a seeded operator `question`). We never publish `caps-resolved` — advancing the
  // virtual clock past the seeded bound is the only way the token can move, so a green here proves the
  // durable in-process bound (a barrier with no timer would simply hang, taking no flow).
  test("capability edge: an unresolvable barrier escalates to the operator when the bound elapses (#289)", async () => {
    const capTaskPlan: Stub = () => ({
      tasks: [
        {
          id: "t1",
          title: "T1",
          prompt: "do t1",
          // A bare handle names no owner/repo releases source — unresolvable, so caps-resolved never comes.
          needs: [{ capabilityRef: "#274", package: "@nanobpm/urban" }],
        },
      ],
    });
    let featureRan = false;
    await withApp(
      {
        "senior:plan": capTaskPlan,
        "senior:plan-review": approveReview,
        "senior:feature": () => {
          featureRan = true;
          return { status: "opened", summary: "built t1", pr: "owner/repo#2" };
        },
      },
      async ({ app, processKey }) => {
        // Parked at the barrier: the agent has not run and no timeout flow has been taken yet.
        assert.equal(featureRan, false, "the agent is not dispatched while parked at the barrier");
        const parked = takenFlows(app);
        assert.ok(
          // engine-wasm 0.22+: the token waits AT the event-based gateway (both arms armed there); no arm
          // flow is taken until one event fires.
          parked.includes("w_gw_needs->w_gw_caps") &&
            !parked.includes("w_gw_caps->wait-caps-resolved") &&
            !parked.includes("w_gw_caps->wait-caps-timeout"),
          `the token is parked at the barrier event-based gateway (flows: ${parked.join(", ")})`,
        );
        assert.ok(!parked.includes("wait-caps-timeout->feature-escalation"), "the timeout has not fired yet");

        // Never publish caps-resolved — let the bound (default P1D) elapse. Advancing past it is the
        // ONLY way the token can move, so this proves the wait is genuinely bounded.
        await advancePastTimer(app, 25 * 60 * 60 * 1000);

        const flows = takenFlows(app);
        assert.ok(
          flows.includes("wait-caps-timeout->feature-escalation"),
          `the caps bound escalated the parked task to the operator (flows: ${flows.join(", ")})`,
        );
        assert.ok(
          !flows.includes("wait-caps-resolved->implement-cell-call"),
          "the resolve arm was withdrawn — the token did not also proceed as if resolved",
        );
        assert.equal(featureRan, false, "the agent was NOT dispatched — the unresolved task escalated instead");

        // The escalation is a genuine, operable operator decision point: answering it releases the
        // caps barrier into the implement cell (the operator having unblocked/decided), proving this is
        // a real bounded wait + operator escalation, not a dead end. This is the plan-fanout's OWN
        // caps-timeout `feature-escalation` task (the fan-out-specific barrier is surrounding
        // orchestration, retained per ADR 0006 S4), distinct from the implement cell's `escalation`.
        const task = await openTask(app, processKey, "feature-escalation");
        assert.ok(task.userTaskKey, "the caps-timeout escalation carries a completable userTaskKey");
        await app.engine.completeUserTask(task.userTaskKey, { resolution: "answer", answer: "shipped it manually" });
        await app.settle();

        const answered = takenFlows(app);
        assert.ok(
          answered.includes("w_gw_answer->record-task-implementing") &&
            answered.includes("record-task-implementing->implement-cell-call") &&
            answered.includes("ic_entry_gw->implement-sla-arm"),
          `answering the caps escalation reset the stale question and released the barrier into the implement cell (flows: ${answered.join(", ")})`,
        );
        assert.equal(featureRan, true, "the agent was dispatched once the operator answered the caps escalation");
      },
    );
  });

  // Regression (review: "Reset stale result fields on initial implementation entry"). The capability
  // barrier's timeout seeds an operator `question` (`wait-caps-timeout`), and answering the
  // `feature-escalation` loops back into the implement cell (`w_answerLoop`). The cell's
  // `record-implementing` reset clears the result fields only on its OWN retry/answer re-entry — the
  // INITIAL `Start -> implement-task` entry bypasses it, so the inherited caps-timeout question would
  // still be in scope. If the agent then returns an off-vocabulary `completed` (no PR delivered), a
  // stale question makes `shouldReconcileImplement` honour it as a genuine escalation — skipping the
  // auto-retry and re-escalating the ALREADY-ANSWERED caps question. The fix clears `question` on the
  // plan-fanout answer loop-back, so the cell is entered clean and the claimed completion auto-retries.
  test("capability edge: an answered caps escalation enters the cell clean — a claimed completion auto-retries, not re-escalates the stale question", async () => {
    const capTaskPlan: Stub = () => ({
      tasks: [
        {
          id: "t1",
          title: "T1",
          prompt: "do t1",
          // A bare handle names no owner/repo releases source — unresolvable, so the barrier times out.
          needs: [{ capabilityRef: "#274", package: "@nanobpm/urban" }],
        },
      ],
    });
    let featureCalls = 0;
    await withApp(
      {
        "senior:plan": capTaskPlan,
        "senior:plan-review": approveReview,
        // The implement agent claims completion WITHOUT opening a PR (the github stub lists none) — the
        // #865 claimed-completion-without-delivery the reconcile step auto-retries ONCE.
        "senior:feature": () => {
          featureCalls += 1;
          return { status: "completed", summary: "done, no PR" };
        },
      },
      async ({ app, processKey }) => {
        // Let the unresolvable barrier time out into the operator escalation.
        await advancePastTimer(app, 25 * 60 * 60 * 1000);
        const task = await openTask(app, processKey, "feature-escalation");
        await app.engine.completeUserTask(task.userTaskKey, { resolution: "answer", answer: "shipped it manually" });
        await settleFully(app);

        // The answered barrier released the token through the answer loop-back's reset into the
        // implement cell, and the agent ran.
        const entered = takenFlows(app);
        assert.ok(
          entered.includes("w_gw_answer->record-task-implementing") &&
            entered.includes("record-task-implementing->implement-cell-call") &&
            entered.includes("ic_entry_gw->implement-sla-arm"),
          `answering the caps escalation reset the stale question and released the barrier into the implement cell (flows: ${entered.join(", ")})`,
        );

        // With the stale caps-timeout question cleared on cell entry, the off-vocabulary `completed`
        // (no adoptable PR) takes the reconcile AUTO-RETRY arm — re-dispatching the agent once — rather
        // than re-escalating the ALREADY-ANSWERED caps question. `settleFully` above drove the whole
        // loop to quiescence: the agent ran exactly TWICE (the initial dispatch + the one bounded
        // auto-retry), and only then — the retry consumed — did the cell escalate (the bounded
        // claimed-completion behaviour of #865). The retry is the proof the stale question was cleared:
        // an inherited question would have routed the FIRST `completed` straight to escalation.
        const flows = takenFlows(app);
        assert.ok(
          flows.includes("ic_reconcile_gw->record-implementing"),
          `the claimed completion auto-retried through the cell's reset (flows: ${flows.join(", ")})`,
        );
        assert.ok(
          flows.includes("record-implementing->implement-sla-arm"),
          `the retry re-entered the implement task (flows: ${flows.join(", ")})`,
        );
        assert.equal(featureCalls, 2, "the auto-retry re-dispatched the implement agent exactly once");
      },
    );
  });
  test("issue #1007: a two-wave plan converges each slice PR INSIDE the epic (converge-cell) and runs through to record-results", async () => {
    // Wave 1 = t1, wave 2 = t2 (dependsOn t1). Each slice that opens a PR must be enrolled into the
    // convergence loop by the wave body's converge-cell call — rooted under the epic, merge intent =
    // the epic's auto-merge policy, t2 declaring t1's PR as its merge dependency — with NO manual
    // `nwf converge`. The wave gate is released by publishing `wave-merged` (what the poller does once
    // the cell-driven loops have merged the wave's PRs on GitHub).
    const twoWavePlan: Stub = () => ({
      tasks: [
        { id: "t1", title: "T1", prompt: "do t1" },
        { id: "t2", title: "T2", prompt: "do t2", dependsOn: ["t1"] },
      ],
    });
    await withApp(
      {
        "senior:plan": twoWavePlan,
        "senior:plan-review": approveReview,
        "senior:feature": openBothPrs,
      },
      async ({ app, planKey }) => {
        const prs = app.db.table<{ pr_key: string; root_request_key: string | null }>("pull_requests", "pr_key");
        // Wave 1's slice PR was enrolled into a convergence loop (no manual converge), rolled up under the epic.
        await assertThatDb(app).table("pull_requests").hasRow({ pr_key: "owner/repo#101", root_request_key: planKey });
        assert.equal(await prs.findOne({ pr_key: "owner/repo#102" }), undefined, "wave 2 has not run yet");
        const flows = takenFlows(app);
        // F3 (#1007 review): the converge-cell call is a wave-scoped step after record-wave + the
        // trial-merge gate, not a per-slice inline step. Assert the wave-converge gate fed it.
        assert.ok(flows.includes("gw-converge-wave->converge-cell-call"), `the wave body called converge-cell after record-wave (flows: ${flows.join(", ")})`);
        assert.ok(flows.includes("cc_gw_kind->converge-slice"), "converge-cell took the epic-slice arm");
        assert.ok(flows.includes("gw-more->wait-wave-merged"), "the epic parks at the wave gate");

        await app.engine.publishMessage({ name: "wave-merged", correlationKey: planKey, variables: {} });
        await settleFully(app);

        await assertThatDb(app).table("pull_requests").hasRow({ pr_key: "owner/repo#102", root_request_key: planKey });
        // t2's loop declares t1's PR as its merge dependency.
        await assertThatDb(app)
          .table("pr_dependencies")
          .hasRow({ pr_key: "owner/repo#102", depends_on_key: "owner/repo#101" });
        assert.ok(takenFlows(app).includes("gw-more->record-results"), "the epic reaches record-results");
      },
    );
  });
});
