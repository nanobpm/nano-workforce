// End-to-end runtime proof for the AGENT-task liveness SLA boundary (issue #849, review round 2).
// The structural guard (`app/agentic/vocab/agent-sla-boundary.test.ts`) only proves every bounded
// external agent task CARRIES an interrupting timer boundary — it does not exercise the runtime
// behaviour. This suite boots the whole app against the WASM engine + virtual clock, parks the
// implementation agent (a hung/looping agent that never completes its job), advances the engine
// clock past the seeded `agentSlaTimeout` (PT2H), and asserts the token took the boundary's
// escalation arm — the durable in-process liveness the slice lands.
//
// Scope: the implement-cell's `implement-task`, driven through BOTH of its real parent call
// activities — a standalone `feature` run and a plan-fanout wave slice — so the parent→child
// `agentSlaTimeout` scope propagation added this round (the explicit callActivity input mapping) is
// covered, not just the boundary's existence. A too-short advance (under PT2H) leaves the agent
// parked and the escalation task absent; the full advance fires `be_implement_sla`, routes through
// `record-escalation-sla` (which synthesises the SLA question), and parks the shared
// `human-escalation` cell's `escalation` user task.
//
// The boundary path is the falsifiable core: the WASM engine folds a completed instance's variables
// away, so we assert on the cumulative taken sequence flows. A hung agent with NO SLA boundary would
// simply park forever — never taking `ic_sla` — so a green here proves the bound is real. Each
// scenario boots its own app so `takenSequenceFlows` (engine-global, cumulative) reflects exactly one
// instance's routing.
//
// Run with `npm run e2e`.

// MUST be the FIRST import: pins `NANO_PR_AGENT_SLA_TIMEOUT` before `app/agentSla.ts` freezes its
// import-time `AGENT_SLA_TIMEOUT` const, so the suite is isolated from ambient config (see module).
import { PAST_AGENT_SLA_MS, PINNED_AGENT_SLA_MS, PINNED_FEATURE_AGENT_SLA_MS } from "./support/pin-agent-sla.ts";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { TestApp } from "@nanobpm/urban-testkit";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { recordAgentJobObservation } from "../app/agentActivationLedger.ts";
import { AGENT_SLA_TIMEOUT } from "../app/agentSla.ts";
import { featureEscalations } from "../app/feature.ts";
import { DEFAULT_ESCALATION_SLA_TIMEOUT } from "../app/escalationSla.ts";
import { admitGithubState, installAdmitGithub } from "./support/github-admit.ts";
import { showJobLeased } from "./support/lease.ts";
import { settleFully } from "./support/time.ts";

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const GITHUB_ENV_OVERRIDES: Record<string, string> = {
  NANO_PR_GITHUB_TRANSPORT: "token",
  GITHUB_TOKEN: "",
};

// The agent SLA is pinned to a fixed duration (PT2H) for this suite via ./support/pin-agent-sla.ts,
// so `AGENT_SLA_TIMEOUT` is deterministic regardless of the ambient `NANO_PR_AGENT_SLA_TIMEOUT`.
// `PAST_AGENT_SLA_MS` (1.5×) advances just past it so the AGENT boundary fires while the downstream
// human-escalation SLA (PT24H) stays dormant — isolating the agent-SLA arm. Every agent SLA here is
// activation-anchored (#1159/#1161), so time moves via `stepTime` and multiples of the pinned SLA.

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

/** Park the implementation agent: a mock with a single never-matching clause resolves to
 *  `undefined`, so the dispatch falls through and (with no real `senior:*` handler registered) the
 *  job stays locked — the deterministic stand-in for a hung/looping agent that never completes. */
const FEATURE_KEY = "owner/repo#7";

/** Advance scheduler + engine together in 5-minute steps (the work-SLA check cadence). */
async function stepTime(app: TestApp, ms: number): Promise<void> {
  const step = 5 * 60_000;
  for (let t = 0; t < ms; t += step) {
    await app.advanceTime(Math.min(step, ms - t));
    await app.settle();
  }
}

const slaFired = (app: TestApp): boolean => takenFlows(app).includes("be_implement_sla->record-escalation-sla");

/** The one parked `jobType` job. */
async function parkedAgentJob(app: TestApp, jobType: string) {
  const jobs = (await app.engine.searchJobs({})).filter((j) => j.type === jobType && (j.state === "CREATED" || j.state === "ACTIVATED"));
  assert.equal(jobs.length, 1, `expected one parked ${jobType} job: ${JSON.stringify(jobs)}`);
  return jobs[0];
}

/** Play the worker only: the engine shows the parked `jobType` job leased, but the poller never recorded it,
 * so when the work started is unprovable and only the starvation limit (2× the SLA) bounds it. */
async function leaseUnobserved(app: TestApp, jobType: string): Promise<void> {
  showJobLeased(app, (await parkedAgentJob(app, jobType)).jobKey, "e2e-worker");
}

/** Play the worker and the poller: lease the parked `jobType` job to `worker` (`null` ⇒ it stays queued)
 * and record that observation on the ledger. */
async function observeAgentJob(app: TestApp, jobType: string, worker: string | null): Promise<void> {
  const job = await parkedAgentJob(app, jobType);
  if (worker !== null) showJobLeased(app, job.jobKey, worker);
  await recordAgentJobObservation(app.db, {
    processInstanceKey: String(job.processInstanceKey),
    jobType,
    worker,
    jobKey: job.jobKey,
    now: new Date(app.now()).toISOString(),
  });
}

/** Play the poller for the implement cell's parked `senior:feature` job. */
async function observeImplementJob(app: TestApp, _rootKey: string, worker: string | null): Promise<void> {
  await observeAgentJob(app, "senior:feature", worker);
}

async function latestQuestion(app: TestApp): Promise<string> {
  const rows = await featureEscalations(app.db).find({ feature_key: FEATURE_KEY });
  const q = rows.sort((a, b) => b.id - a.id)[0]?.question;
  assert.ok(q, "the SLA recorder wrote the escalation question");
  return q;
}

function parkAgent(app: TestApp, jobType: string): void {
  app.engine.mockWorker(jobType).when(() => false).completeWith({});
}

async function openEscalationTask(app: TestApp, processKey: string) {
  const tasks = await app.engine.searchUserTasks({ rootProcessInstanceKey: processKey });
  return tasks.find((t) => t.elementId === "escalation");
}

/** Find an open user task by element id on a (possibly standalone-cell) instance. Used by the
 *  rerouted-arm scenarios below, whose human-decision tasks live directly on the cell's own
 *  instance (`trial-merge-decision`, `conformance-escalation`) rather than on a `human-escalation`
 *  grandchild. */
async function openTaskById(app: TestApp, processKey: string, elementId: string) {
  const tasks = await app.engine.searchUserTasks({ rootProcessInstanceKey: processKey });
  return tasks.find((t) => t.elementId === elementId);
}

describe("agent-task SLA boundary — runtime escalation (#849)", () => {
  const savedEnv = new Map<string, string | undefined>();
  let restoreGithub: (() => void) | undefined;

  before(() => {
    for (const [k, v] of Object.entries(GITHUB_ENV_OVERRIDES)) {
      savedEnv.set(k, process.env[k]);
      process.env[k] = v;
    }
    restoreGithub = installAdmitGithub(admitGithubState("owner/repo", "main"));
  });

  after(() => {
    restoreGithub?.();
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  async function withApp(
    body: (ctx: { app: TestApp; processKey: string }) => Promise<void>,
    start: (app: TestApp) => Promise<string>,
  ): Promise<void> {
    const dbDir = testTmpDir("nwf-849sla-");
    const app = await bootPreMigrated(APP_ROOT, {
      env: { NANO_APP_DB_URL: `file:${join(dbDir, "app.db")}` },
    });
    try {
      const processKey = await start(app);
      await body({ app, processKey });
    } finally {
      await app.stop();
      rmSync(dbDir, { recursive: true, force: true });
    }
  }

  // Issue #1159: the implement-cell's agent SLA is ACTIVATION-anchored. The testkit boots no poller, so each
  // scenario plays the poller's role on the activation ledger (`observeImplementJob`). Time moves via
  // `app.advanceTime` (scheduler + engine in lockstep) because the SLA check compares the ledger against
  // the app's injected clock, which an engine-only jump would not move.

  async function startFeatureRun(app: TestApp): Promise<string> {
    parkAgent(app, "senior:feature");
    const started = await app.api?.call("startFeature", { body: { issue: FEATURE_KEY, baseBranch: "epic/e2e" } });
    assert.equal(started?.status, 202, "startFeature accepted the issue");
    await settleFully(app);
    const run = await app.db
      .table<{ feature_key: string; process_key: string | null }>("feature_runs", "feature_key")
      .findOne({ feature_key: FEATURE_KEY });
    assert.ok(run?.process_key, "the feature_runs row carries the engine process-instance key");
    return run!.process_key!;
  }

  // Issue #1336: the implement job gets its own per-type ceiling (pinned to PT3H here) — it survives past the global
  // PT2H and fires only past 3h, and the escalation names the per-type source.
  test("implement-cell (via a feature run): the senior:feature per-type ceiling survives 2h and fires past 3h (#1336)", async () => {
    await withApp(async ({ app, processKey }) => {
      await observeImplementJob(app, processKey, "e2e-worker");
      await stepTime(app, PINNED_AGENT_SLA_MS * 1.25); // 2.5h: past the global PT2H
      assert.equal(slaFired(app), false, "the implement job is not cut off at the global 2h");
      await stepTime(app, PINNED_AGENT_SLA_MS * 0.5); // 3.5h: past the per-type PT3H
      assert.equal(slaFired(app), true, `the PT3H implement SLA fired (flows: ${takenFlows(app).join(", ")})`);
      assert.match(await latestQuestion(app), /ceiling PT3H ≈ 3h, the senior:feature job-type default \(type:senior:feature\)/);
    }, startFeatureRun);
  });

  test("#1159: a job queued LONGER than the SLA that then runs LESS than the SLA does not escalate", async () => {
    await withApp(async ({ app, processKey }) => {
      await observeImplementJob(app, processKey, null); // seen queued
      await stepTime(app, PINNED_FEATURE_AGENT_SLA_MS * 1.25); // queue time alone exceeds the SLA
      assert.equal(slaFired(app), false, "queue time never counts against the agent's work budget");
      await observeImplementJob(app, processKey, "e2e-worker"); // a worker leases it
      await stepTime(app, PINNED_FEATURE_AGENT_SLA_MS * 0.9); // runs under the SLA — crossing the starvation limit too
      assert.equal(slaFired(app), false, "an activated job within its work budget does not escalate, even once starved");
      assert.ok(!(await openEscalationTask(app, processKey)), "no human-escalation task");
    }, startFeatureRun);
  });

  test("#1159: a job that runs LONGER than the SLA after activation escalates with the started-but-exceeded reason", async () => {
    await withApp(async ({ app, processKey }) => {
      await observeImplementJob(app, processKey, null);
      await stepTime(app, PINNED_FEATURE_AGENT_SLA_MS * 0.5);
      await observeImplementJob(app, processKey, "e2e-worker");
      await stepTime(app, PINNED_FEATURE_AGENT_SLA_MS * 0.9);
      assert.equal(slaFired(app), false, "still within the work budget since activation");
      await stepTime(app, PINNED_FEATURE_AGENT_SLA_MS * 0.2);
      assert.equal(slaFired(app), true, `the work SLA since activation escalated (flows: ${takenFlows(app).join(", ")})`);
      assert.ok(takenFlows(app).includes("record-escalation-sla->escalate"), "handed off to the human-escalation cell");
      assert.ok((await openEscalationTask(app, processKey))?.userTaskKey, "a completable escalation task parked");
      const q = await latestQuestion(app);
      assert.match(q, /^Ceiling reached:/, q);
      assert.match(q, /e2e-worker/, q);
    }, startFeatureRun);
  });

  // Issue #891: queued work is never cancelled; the watchdog raises the capacity escalation
  // (app/agentWatchdog.test.ts), and the job keeps its full budget for the worker that claims it.
  test("#891: a job seen queued is not cancelled past the starvation limit, and keeps its full budget once claimed", async () => {
    await withApp(async ({ app, processKey }) => {
      await observeImplementJob(app, processKey, null); // seen queued, never leased
      await stepTime(app, PINNED_FEATURE_AGENT_SLA_MS * 2.25);
      assert.equal(slaFired(app), false, "queued past the starvation limit (2× the ceiling): not cancelled");
      await observeImplementJob(app, processKey, "e2e-worker"); // the same job is still there to claim
      await stepTime(app, PINNED_FEATURE_AGENT_SLA_MS * 0.9);
      assert.equal(slaFired(app), false, "the ceiling runs from the claim");
      await stepTime(app, PINNED_FEATURE_AGENT_SLA_MS * 0.2);
      assert.equal(slaFired(app), true, "past the ceiling since the claim");
    }, startFeatureRun);
  });

  test("#1159: an unavailable activation ledger fails closed — escalates at the starvation limit", async () => {
    await withApp(async ({ app }) => {
      // Leased on the engine, but no ledger row at all (the poller never observed it): when the work
      // started is unprovable. A job the engine reports as queued is never cancelled (issue #891).
      await leaseUnobserved(app, "senior:feature");
      await stepTime(app, PINNED_FEATURE_AGENT_SLA_MS * 1.75);
      assert.equal(slaFired(app), false, "an unprovable activation never expires on the work budget");
      await stepTime(app, PINNED_FEATURE_AGENT_SLA_MS * 0.5);
      assert.equal(slaFired(app), true, "…but the starvation limit still bounds it (fail closed)");
      assert.match(await latestQuestion(app), /no worker-activation was ever recorded/);
    }, startFeatureRun);
  });

  // Issue #1160: a per-run override (PT4H, explicit) must NOT escalate at the global 2h — the boundary
  // is armed off the RUN's seeded `agentSlaTimeout`, not the global default — and must still fire once
  // its own 4h elapses, with the escalation naming where the SLA came from.
  test("implement-cell (via a feature run): a PT4H per-run SLA does not escalate at 2h, only past 4h (#1160)", async () => {
    await withApp(
      async ({ app, processKey }) => {
        // #1159: the SLA is activation-anchored — a worker leases the job, so the work budget runs.
        await observeImplementJob(app, processKey, "e2e-worker");
        // 1.5× the global SLA (3h): the global PT2H would have fired here; the run's PT4H has not.
        await stepTime(app, PAST_AGENT_SLA_MS);
        let flows = takenFlows(app);
        assert.ok(
          !flows.includes("be_implement_sla->record-escalation-sla"),
          "past the GLOBAL 2h SLA the PT4H run's boundary has NOT fired",
        );
        assert.ok(!(await openEscalationTask(app, processKey)), "no escalation before the run's own SLA");
        // Another 1.5× (4.5h since activation) crosses the run's PT4H.
        await stepTime(app, PAST_AGENT_SLA_MS);
        flows = takenFlows(app);
        assert.ok(
          flows.includes("be_implement_sla->record-escalation-sla"),
          `past the run's PT4H the boundary fired (flows: ${flows.join(", ")})`,
        );
        const esc = await app.db
          .table<{ question: string | null }>("feature_escalations", "id")
          .find({});
        const question = esc.map((e) => e.question ?? "").join("\n");
        assert.match(question, /ceiling PT4H ≈ 4h, set explicitly for this run/, `the escalation names the SLA source (${question})`);
        const view = await app.db
          .table<{ feature_key: string; agent_sla: string | null }>("feature_read_model", "feature_key")
          .findOne({ feature_key: "owner/repo#8" });
        assert.equal(view?.agent_sla, "PT4H (explicit); implement: PT4H (explicit)", "the feature page shows the effective SLA + source");
      },
      async (app) => {
        parkAgent(app, "senior:feature");
        const featureKey = "owner/repo#8";
        const started = await app.api?.call("startFeature", {
          body: { issue: featureKey, baseBranch: "epic/e2e", agentSlaTimeout: "PT4H" },
        });
        assert.equal(started?.status, 202, "startFeature accepted the issue with a per-run SLA");
        await settleFully(app);
        const run = await app.db
          .table<{ feature_key: string; process_key: string | null }>("feature_runs", "feature_key")
          .findOne({ feature_key: featureKey });
        assert.ok(run?.process_key, "the feature_runs row carries the engine process-instance key");
        return run!.process_key!;
      },
    );
  });

  test("implement-cell (via a plan-fanout wave): the parent-mapped agentSlaTimeout arms the child boundary", async () => {
    await withApp(
      async ({ app, processKey }) => {
        // Leased, activation never recorded (no poller in the testkit) → the starvation limit (2× the mapped SLA) fires.
        await leaseUnobserved(app, "senior:feature");
        await stepTime(app, PINNED_FEATURE_AGENT_SLA_MS * 2.25);
        const flows = takenFlows(app);
        // The slice's implement-task is in the implement-cell child spawned by plan-fanout's MI body;
        // the boundary fires only because the parent now maps `agentSlaTimeout` into the call activity.
        assert.ok(
          flows.includes("be_implement_sla->record-escalation-sla"),
          `the wave slice's agent SLA boundary fired (flows: ${flows.join(", ")})`,
        );
        const task = await openEscalationTask(app, processKey);
        assert.ok(task?.userTaskKey, "the slice's human-escalation cell parked a completable escalation task");
      },
      async (app) => {
        // Plan + plan-review complete; the implement agent hangs.
        await app.engine.registerWorker("senior:plan", async () => ({ tasks: [{ id: "t1", title: "T1", prompt: "do t1" }] }));
        await app.engine.registerWorker("senior:plan-review", async () => ({ approved: true, findings: "" }));
        parkAgent(app, "senior:feature");
        const planKey = "owner/repo#1";
        const started = await app.api?.call("startPlanFanout", { body: { issue: planKey, baseBranch: "epic/e2e" } });
        assert.equal(started?.status, 202, "startPlanFanout accepted the issue");
        await settleFully(app);
        const plan = await app.db
          .table<{ plan_key: string; process_key: string | null }>("plans", "plan_key")
          .findOne({ plan_key: planKey });
        assert.ok(plan?.process_key, "the plan row carries the engine process-instance key");
        return plan!.process_key!;
      },
    );
  });
});

// Runtime proof for the OTHER two rerouted agent-SLA arms landed this same round (#849 review r2).
// The implement-cell boundary above is driven through its real parents; merge-cell and retro are
// standalone cells (merge-cell is not yet composed by any callActivity, retro's trigger needs a
// whole epic's DB state), so we create each instance directly and seed exactly the process
// variables their real parents seed (`agentSlaTimeout`, and for merge-cell `escalationSlaTimeout`
// for the downstream human-decision boundary). Each test parks the agent at the bounded task,
// advances the engine clock past `agentSlaTimeout`, and asserts the token traversed the NEW
// recorder → escalation path — so a broken edge (wrong `targetRef`, or `agentSlaTimeout` missing
// from the recorder's scope) is caught by a red test, not at runtime. Mirrors the premise of the
// implement-cell suite above: a structural guard proves the boundary EXISTS; only this proves it
// ROUTES.
describe("agent-task SLA boundary — rerouted recorder→escalation arms (#849 review r2)", () => {
  const savedEnv = new Map<string, string | undefined>();
  let restoreGithub: (() => void) | undefined;
  const githubState = admitGithubState("owner/repo", "main");

  before(() => {
    for (const [k, v] of Object.entries(GITHUB_ENV_OVERRIDES)) {
      savedEnv.set(k, process.env[k]);
      process.env[k] = v;
    }
    restoreGithub = installAdmitGithub(githubState);
  });

  after(() => {
    restoreGithub?.();
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  async function bootApp(): Promise<{ app: TestApp; dbDir: string }> {
    const dbDir = testTmpDir("nwf-849sla2-");
    const app = await bootPreMigrated(APP_ROOT, {
      env: { NANO_APP_DB_URL: `file:${join(dbDir, "app.db")}` },
    });
    return { app, dbDir };
  }

  // The retro SLA recorders persist through `pr.conformance-record` → `recordConformance`, which
  // inserts into `plan_conformance` whose `plan_key` has a FOREIGN KEY to `plans` (052). Seed the
  // minimal parent row so the recorder's write doesn't violate the constraint — the real retro is
  // only ever started (app/retro.ts) for an already-recorded plan, so this mirrors production scope.
  async function seedPlan(app: TestApp, planKey: string): Promise<void> {
    const ts = new Date().toISOString();
    await app.db
      .table<Record<string, unknown>>("plans", "plan_key")
      .insert({
        plan_key: planKey,
        repo: "owner/repo",
        issue_number: 1,
        issue_url: "https://github.com/owner/repo/issues/1",
        status: "done",
        created_at: ts,
        updated_at: ts,
      });
  }

  test("merge-cell: a hung trial-merge agent hits be_trial_agent_sla and routes through record-trial-merge to the human decision", async () => {
    const { app, dbDir } = await bootApp();
    try {
      parkAgent(app, "senior:trial-merge");
      const { processInstanceKey } = await app.engine.createInstance({
        processDefinitionId: "merge-cell",
        variables: {
          planKey: "owner/repo#1",
          repo: "owner/repo",
          trialMergeWave: 1,
          agentSlaTimeout: AGENT_SLA_TIMEOUT,
          // Arms the downstream trial-merge-decision SLA boundary (`=escalationSlaTimeout`); a long
          // PT24H timer that must NOT fire in our 3h jump — without it the boundary's timer-creation
          // FEEL would resolve null and incident.
          escalationSlaTimeout: DEFAULT_ESCALATION_SLA_TIMEOUT,
        },
      });
      const processKey = String(processInstanceKey);

      // Issue #1161: the SLA is activation-anchored. A worker holds the job but no activation is ever
      // recorded for this attempt, so the check fails closed only at the starvation limit (2× the SLA).
      // Before it the agent is still parked: boundary not fired, no decision task yet.
      await settleFully(app);
      await leaseUnobserved(app, "senior:trial-merge");
      await stepTime(app, PINNED_AGENT_SLA_MS * 1.75);
      let flows = takenFlows(app);
      assert.ok(
        !flows.includes("be_trial_agent_sla->record-trial-merge-sla"),
        "under the SLA the trial-merge agent boundary has NOT fired",
      );
      assert.ok(
        !(await openTaskById(app, processKey, "trial-merge-decision")),
        "no trial-merge decision task before the SLA elapses",
      );

      // Past the starvation limit the interrupting boundary cancels the hung agent and routes through
      // the dedicated SLA recorder (record-trial-merge-sla) — NOT the shared normal-path recorder.
      await stepTime(app, PINNED_AGENT_SLA_MS * 0.5);
      flows = takenFlows(app);
      assert.ok(
        flows.includes("be_trial_agent_sla->record-trial-merge-sla"),
        `the agent SLA boundary fired into the SLA recorder (flows: ${flows.join(", ")})`,
      );
      assert.ok(
        flows.includes("record-trial-merge-sla->gw-trial"),
        "the SLA recorder handed off to the trial-red gateway",
      );
      assert.ok(
        flows.includes("gw-trial->trial-merge-decision"),
        "a null/absent trial-merge result is treated as suite-failed and escalates to the human decision",
      );
      const task = await openTaskById(app, processKey, "trial-merge-decision");
      assert.ok(task?.userTaskKey, "the merge-cell parked a completable trial-merge decision task");

      // UNKNOWN activation fixture (issue #881 review): no activation-ledger row exists for this attempt
      // (the in-test poller records none), so the recorder must word the escalation honestly as
      // "activation unknown" — never the removed blanket "hung or looping".
      const slaAudit = (
        await app.db
          .table<{ id: number; plan_key: string; summary: string | null }>("plan_trial_merges", "id")
          .find({ plan_key: "owner/repo#1" })
      ).sort((a, b) => b.id - a.id)[0];
      assert.ok(
        (slaAudit?.summary ?? "").includes("no worker-activation was ever recorded"),
        `an unobserved job escalates with honest ambiguity (got: ${slaAudit?.summary})`,
      );
    } finally {
      await app.stop();
      rmSync(dbDir, { recursive: true, force: true });
    }
  });

  // Issue #1998: merge-cell tries an automatic fix before the human decision, and a hung fix agent
  // must still reach that decision.
  async function startAutoFix(app: TestApp): Promise<string> {
    const { processInstanceKey } = await app.engine.createInstance({
      processDefinitionId: "merge-cell",
      variables: {
        planKey: "owner/repo#1",
        repo: "owner/repo",
        baseBranch: "epic/fix",
        trialMergeWave: 1,
        waveOpenHeads: [{ repo: "owner/repo", prNumber: 1 }, { repo: "owner/repo", prNumber: 2 }],
        agentSlaTimeout: AGENT_SLA_TIMEOUT,
        escalationSlaTimeout: DEFAULT_ESCALATION_SLA_TIMEOUT,
      },
    });
    await settleFully(app);
    return String(processInstanceKey);
  }
  const diagnosed = {
    result: "suite-failed",
    failing: ["build"],
    regressed: ["build"],
    remediation: "lockfile-drift",
    remediationTarget: "epic-base",
    summary: "lockfile is stale",
  };

  test("merge-cell: a pushed automatic fix reruns the trial, which passes without a human (#1998)", async () => {
    const { app, dbDir } = await bootApp();
    githubState.branches.set("epic/fix", "1".repeat(40));
    try {
      let trials = 0;
      await app.engine.registerWorker("senior:trial-merge", async () => (++trials === 1 ? diagnosed : { result: "clean" }));
      await app.engine.registerWorker("senior:integration-fix", async () => {
        githubState.branches.set("epic/fix", "2".repeat(40));
        return { status: "fixed", summary: "regenerated the lockfile" };
      });
      await startAutoFix(app);
      const flows = takenFlows(app);
      assert.equal(trials, 2);
      assert.ok(flows.includes("gw-trial-fixed->trial-sla-arm"), flows.join(", "));
      assert.ok(flows.includes("gw-trial->merge-passed"), flows.join(", "));
      assert.ok(!flows.includes("gw-trial->trial-merge-decision"), flows.join(", "));
    } finally {
      githubState.branches.delete("epic/fix");
      await app.stop();
      rmSync(dbDir, { recursive: true, force: true });
    }
  });

  test("integration-fix: a hung fix agent hits be_fix_agent_sla and the merge-cell asks the human (#1998)", async () => {
    const { app, dbDir } = await bootApp();
    githubState.branches.set("epic/fix", "1".repeat(40));
    try {
      await app.engine.registerWorker("senior:trial-merge", async () => diagnosed);
      parkAgent(app, "senior:integration-fix");
      const processKey = await startAutoFix(app);
      await observeAgentJob(app, "senior:integration-fix", "agent-stuck");
      await stepTime(app, PINNED_AGENT_SLA_MS * 0.9);
      assert.ok(!takenFlows(app).includes("be_fix_agent_sla->record-integration-fix-sla"), "within the work budget");
      await stepTime(app, PINNED_AGENT_SLA_MS * 0.2);
      const flows = takenFlows(app);
      assert.ok(flows.includes("be_fix_agent_sla->record-integration-fix-sla"), flows.join(", "));
      assert.ok(flows.includes("gw-trial-fixed->trial-merge-decision"), flows.join(", "));
      assert.ok((await openTaskById(app, processKey, "trial-merge-decision"))?.userTaskKey, "a completable decision task parked");
      const [row] = await app.db.table<{ plan_key: string; summary: string | null }>("plan_trial_merges", "id").find({ plan_key: "owner/repo#1" });
      assert.match(row.summary ?? "", /did not land: Ceiling reached:/);
    } finally {
      githubState.branches.delete("epic/fix");
      await app.stop();
      rmSync(dbDir, { recursive: true, force: true });
    }
  });

  // prior COMPLETED attempt's process-scope `result`/`summary`/`conflicts`/`failing`. The
  // `=null` ioMapping on `trial-merge` is task-local, so without a dedicated SLA recorder the
  // interrupted second attempt would inherit attempt one's stale verdict. Drive ONE instance: a
  // suite-failed first attempt escalates, the human answers "rebase" to rerun, the second agent
  // parks, the SLA fires — then assert on the durable audit (`plan_trial_merges`): the SLA row must
  // carry the TIMEOUT verdict (and cleared conflicts/failing), while the first attempt's row keeps
  // the agent's real output (the normal path is not clobbered by the SLA literals).
  test("merge-cell: an SLA on a rerun does NOT replay the prior attempt's stale result/summary", async () => {
    const { app, dbDir } = await bootApp();
    try {
      // First dispatch completes SUITE-FAILED with a distinctive stale summary (seeding process
      // scope); the rerun's dispatch parks (the `firstDone` flag flips the mock to no-match → the
      // job stays locked → the SLA boundary fires).
      let firstDone = false;
      app.engine
        .mockWorker("senior:trial-merge")
        .when(() => !firstDone)
        .completeWith({
          result: "suite-failed",
          summary: "stale prior-attempt summary",
          conflicts: ["stale-conflict"],
          failing: ["stale-spec"],
        });

      const { processInstanceKey } = await app.engine.createInstance({
        processDefinitionId: "merge-cell",
        variables: {
          planKey: "owner/repo#1",
          repo: "owner/repo",
          trialMergeWave: 1,
          agentSlaTimeout: AGENT_SLA_TIMEOUT,
          escalationSlaTimeout: DEFAULT_ESCALATION_SLA_TIMEOUT,
        },
      });
      const processKey = String(processInstanceKey);
      await settleFully(app);

      // Attempt 1 escalates to the human decision; its audit row keeps the AGENT's real output
      // (proving the dedicated SLA recorder's literals do NOT clobber the normal path).
      let flows = takenFlows(app);
      assert.ok(
        flows.includes("trial-work->record-trial-merge") && flows.includes("gw-trial->trial-merge-decision"),
        `a suite-failed first attempt records normally and escalates (flows: ${flows.join(", ")})`,
      );
      const auditsAfterFirst = await app.db
        .table<{ id: number; plan_key: string; summary: string | null }>("plan_trial_merges", "id")
        .find({ plan_key: "owner/repo#1" });
      assert.equal(auditsAfterFirst.length, 1, "one audit row after the first attempt");
      assert.equal(
        auditsAfterFirst[0].summary,
        'stale prior-attempt summary Failing: ["stale-spec"]',
        "the normal path records the agent's real summary plus its failing checks (not the SLA literal)",
      );
      const first = await openTaskById(app, processKey, "trial-merge-decision");
      assert.ok(first?.userTaskKey, "the first attempt parked a trial-merge decision task");

      // The human answers "rebase" → the cell reruns trial-merge. Park the second agent.
      firstDone = true;
      await app.engine.completeUserTask(first!.userTaskKey, { action: "rebase" });
      await settleFully(app);
      flows = takenFlows(app);
      assert.ok(
        flows.includes("gw-trial-answer->trial-sla-arm"),
        `the rebase answer reran the trial-merge agent (flows: ${flows.join(", ")})`,
      );

      // The second agent hangs; the SLA fires. The DEDICATED SLA recorder must pin the TIMEOUT verdict.
      // Record THIS attempt's activation on the ledger (issue #881 review; #1161 the SLA is measured from
      // it) so the recorder produces the activation-aware "started but hung" reason — exercising the
      // builder's activated branch end-to-end through record-trial-merge-sla, not just the pure builder.
      await observeAgentJob(app, "senior:trial-merge", "agent-stuck");
      await stepTime(app, PINNED_AGENT_SLA_MS * 0.9);
      assert.ok(
        !takenFlows(app).includes("be_trial_agent_sla->record-trial-merge-sla"),
        "within the work budget since this attempt's activation the SLA does not fire",
      );
      await stepTime(app, PINNED_AGENT_SLA_MS * 0.2);
      flows = takenFlows(app);
      assert.ok(
        flows.includes("be_trial_agent_sla->record-trial-merge-sla"),
        `the rerun's agent SLA boundary fired into the dedicated SLA recorder (flows: ${flows.join(", ")})`,
      );
      assert.ok(
        flows.includes("record-trial-merge-sla->gw-trial") && flows.includes("gw-trial->trial-merge-decision"),
        "the SLA timeout verdict (suite-failed) routes through the gateway to the human decision again",
      );

      // The decisive assertion: the SLA audit row carries the TIMEOUT summary with CLEARED
      // conflicts/failing — NOT the stale first-attempt values a shared recorder would have replayed.
      const audits = await app.db
        .table<{ id: number; plan_key: string; result: string; summary: string | null; conflicts: string | null; failing: string | null }>(
          "plan_trial_merges",
          "id",
        )
        .find({ plan_key: "owner/repo#1" });
      const slaRow = audits.sort((a, b) => b.id - a.id)[0];
      assert.equal(slaRow.result, "suite-failed", "the SLA row records the timeout verdict");
      // Activation-aware summary: names the job type, the leasing worker, and the limit that fired — NOT
      // the stale first-attempt summary, and NOT the removed blanket wording.
      assert.ok(
        (slaRow.summary ?? "").includes("senior:trial-merge") &&
          (slaRow.summary ?? "").includes("Ceiling reached:") &&
          (slaRow.summary ?? "").includes("agent-stuck"),
        `the SLA row pins the activation-aware timeout summary (got: ${slaRow.summary})`,
      );
      assert.equal((slaRow.summary ?? "").includes("stale prior-attempt summary"), false, "not the stale summary");
      assert.equal(slaRow.conflicts, null, "the SLA row clears the stale prior-attempt conflicts");
      assert.equal(slaRow.failing, null, "the SLA row clears the stale prior-attempt failing list");
    } finally {
      await app.stop();
      rmSync(dbDir, { recursive: true, force: true });
    }
  });

  test("retro: a hung conformance agent hits be_conformance_sla and routes through record-conformance-sla to the human review", async () => {
    const { app, dbDir } = await bootApp();
    try {
      await seedPlan(app, "owner/repo#1");
      parkAgent(app, "senior:conformance");
      const { processInstanceKey } = await app.engine.createInstance({
        processDefinitionId: "retro",
        variables: {
          planKey: "owner/repo#1",
          repo: "owner/repo",
          issueUrl: "https://github.com/owner/repo/issues/1",
          agentSlaTimeout: AGENT_SLA_TIMEOUT,
        },
      });
      const processKey = String(processInstanceKey);
      // Let `gather` (pr.retro-gather) complete and the conformance agent park before arming the clock.
      await settleFully(app);

      // Issue #1161: activation-anchored. The agent is observed leased, so the SLA runs from activation.
      await observeAgentJob(app, "senior:conformance", "e2e-worker");
      await stepTime(app, PINNED_AGENT_SLA_MS * 0.9);
      let flows = takenFlows(app);
      assert.ok(
        !flows.includes("be_conformance_sla->record-conformance-sla"),
        "under the SLA the conformance agent boundary has NOT fired",
      );
      assert.ok(
        !(await openTaskById(app, processKey, "conformance-escalation")),
        "no conformance-escalation task before the SLA elapses",
      );

      await stepTime(app, PINNED_AGENT_SLA_MS * 0.2);
      flows = takenFlows(app);
      assert.ok(
        flows.includes("be_conformance_sla->record-conformance-sla"),
        `the conformance agent SLA boundary fired into its recorder (flows: ${flows.join(", ")})`,
      );
      assert.ok(
        flows.includes("record-conformance-sla->conformance-escalation"),
        "the SLA recorder handed off to the human conformance review",
      );
      const task = await openTaskById(app, processKey, "conformance-escalation");
      assert.ok(task?.userTaskKey, "the retro parked a completable conformance-escalation task");
    } finally {
      await app.stop();
      rmSync(dbDir, { recursive: true, force: true });
    }
  });

  test("retro: a hung synthesize agent hits be_synthesize_sla and routes through record-synthesize-sla to the human review", async () => {
    const { app, dbDir } = await bootApp();
    try {
      // Conformance completes cleanly (no deviations) so the token reaches `synthesize`; that agent hangs.
      await app.engine.registerWorker("senior:conformance", async () => ({ status: "skipped" }));
      parkAgent(app, "senior:retro");
      await seedPlan(app, "owner/repo#1");
      const { processInstanceKey } = await app.engine.createInstance({
        processDefinitionId: "retro",
        variables: {
          planKey: "owner/repo#1",
          repo: "owner/repo",
          issueUrl: "https://github.com/owner/repo/issues/1",
          agentSlaTimeout: AGENT_SLA_TIMEOUT,
        },
      });
      const processKey = String(processInstanceKey);
      // Let gather + conformance + record-conformance run and the synthesize agent park before arming.
      await settleFully(app);

      // Issue #1161: the job is leased but no activation is recorded, so the synthesize SLA fails closed at 2× the SLA.
      await leaseUnobserved(app, "senior:retro");
      await stepTime(app, PINNED_AGENT_SLA_MS * 1.75);
      let flows = takenFlows(app);
      assert.ok(
        flows.includes("gw-deviations->synthesize-sla-arm"),
        `a clean conformance run reaches synthesize (flows: ${flows.join(", ")})`,
      );
      assert.ok(
        !flows.includes("be_synthesize_sla->record-synthesize-sla"),
        "under the SLA the synthesize agent boundary has NOT fired",
      );

      await stepTime(app, PINNED_AGENT_SLA_MS * 0.5);
      flows = takenFlows(app);
      assert.ok(
        flows.includes("be_synthesize_sla->record-synthesize-sla"),
        `the synthesize agent SLA boundary fired into its recorder (flows: ${flows.join(", ")})`,
      );
      assert.ok(
        flows.includes("record-synthesize-sla->conformance-escalation"),
        "the synthesize SLA recorder handed off to the human conformance review",
      );
      const task = await openTaskById(app, processKey, "conformance-escalation");
      assert.ok(task?.userTaskKey, "the retro parked a completable conformance-escalation task on the synthesize-SLA arm");
    } finally {
      await app.stop();
      rmSync(dbDir, { recursive: true, force: true });
    }
  });

  test("retro: a synthesize SLA does NOT overwrite the conformance verdict filed earlier in the same run", async () => {
    const { app, dbDir } = await bootApp();
    try {
      // Conformance FILES a real verdict (with a report comment + per-item counts) and NO deviations,
      // so the token routes on to `synthesize`; that agent then hangs and its SLA fires. The preserve
      // path must leave the filed verdict intact.
      await app.engine.registerWorker("senior:conformance", async () => ({
        status: "filed",
        commentUrl: "https://github.com/owner/repo/issues/1#issuecomment-9",
        slicesMet: 3,
        slicesReduced: 0,
        slicesNotVerified: 0,
        deviationsRaised: 0,
        deviationsUnraised: 0,
        hasDeviations: false,
        summary: "3 items, 3 met",
      }));
      parkAgent(app, "senior:retro");
      await seedPlan(app, "owner/repo#1");
      const { processInstanceKey } = await app.engine.createInstance({
        processDefinitionId: "retro",
        variables: {
          planKey: "owner/repo#1",
          repo: "owner/repo",
          issueUrl: "https://github.com/owner/repo/issues/1",
          agentSlaTimeout: AGENT_SLA_TIMEOUT,
        },
      });
      const processKey = String(processInstanceKey);
      await settleFully(app);

      // The filed conformance verdict is recorded before synthesize parks.
      const filed = await app.db
        .table<{ status: string; summary: string | null; slices_met: number; report: string | null }>(
          "plan_conformance",
          "plan_key",
        )
        .get("owner/repo#1");
      assert.equal(filed?.status, "filed", "the conformance verdict was filed before synthesize");
      assert.equal(filed?.slices_met, 3);

      // Fire the synthesize ceiling: a worker claims the synthesize (senior:retro) job and never finishes,
      // and the recorder APPENDS the reason naming the limit that fired (issue #891).
      await observeAgentJob(app, "senior:retro", "agent-stuck");
      await stepTime(app, PINNED_AGENT_SLA_MS * 2.25);
      const flows = takenFlows(app);
      assert.ok(
        flows.includes("be_synthesize_sla->record-synthesize-sla"),
        `the synthesize SLA boundary fired (flows: ${flows.join(", ")})`,
      );
      const task = await openTaskById(app, processKey, "conformance-escalation");
      assert.ok(task?.userTaskKey, "the synthesize-SLA arm parked the conformance-escalation task");

      // The decisive assertion: the filed conformance verdict SURVIVES the synthesize-SLA timeout —
      // status/counts/report unchanged, review_status flipped to reviewing, and the synthesis-timeout
      // reason APPENDED to (not replacing) the audit summary.
      const row = await app.db
        .table<{
          status: string;
          comment_url: string | null;
          slices_met: number;
          slices_reduced: number;
          has_deviations: number;
          summary: string | null;
          report: string | null;
          review_status: string;
        }>("plan_conformance", "plan_key")
        .get("owner/repo#1");
      assert.equal(row?.status, "filed", "the filed verdict status is preserved, not reset to skipped");
      assert.equal(row?.comment_url, "https://github.com/owner/repo/issues/1#issuecomment-9");
      assert.equal(row?.slices_met, 3, "the verdict counts are preserved");
      assert.equal(row?.slices_reduced, 0);
      assert.equal(row?.review_status, "reviewing", "the escalation is tracked for the ack task");
      assert.ok(
        (row?.summary ?? "").startsWith("3 items, 3 met"),
        `the audit summary is preserved and the SLA reason appended (got: ${row?.summary})`,
      );
      assert.ok(
        (row?.summary ?? "").includes("Ceiling reached:") &&
          (row?.summary ?? "").includes("senior:retro"),
        `the activation-aware synthesis-timeout context is appended to the summary (got: ${row?.summary})`,
      );
    } finally {
      await app.stop();
      rmSync(dbDir, { recursive: true, force: true });
    }
  });
});
