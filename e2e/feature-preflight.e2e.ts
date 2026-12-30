// End-to-end proof for the intake-time readiness gate seeded into a single-issue feature run
// (issue #295). Boots the whole app against the WASM engine + virtual clock and drives the REAL
// `feature.bpmn` with `readinessProbes` seeded — the exact shape `startFeature` seeds for a gated
// submission — proving the leading readiness-preflight executes on the engine BEFORE the fan-out
// head (`ensure-base-branch`) and the implement agent:
//   • GATED — a feature seeded with a probe that is ready runs the reused `pr.readiness-probe`
//     worker inside the multi-instance preflight, releases through `pf_gw → pf_end`, and only THEN
//     reaches `ensure-base-branch` and `implement-task` — it never implements before the gate is
//     green, and never escalates.
//   • UNGATED — a feature seeded with `readinessProbes = null` skips the gate entirely
//     (`gw-readiness → lock-wait → ensure-base-branch`), implementing immediately as today's ungated features do.
//
// The probe is a deterministic shell builtin (`true`) with a bound artifact, so the gate itself is
// hermetic (no network, no GitHub). The fan-out head (`pr.ensure-base-branch`) that follows a green
// gate is handled by the shared hermetic admit-github stub (installAdmitGithub) like the sibling
// preflight e2e, so the whole flow runs offline. The implement agent (`senior:feature`) has no
// worker registered here, so the instance simply parks on `implement-task` after the gate — we
// assert on the cumulative taken sequence flows (the WASM engine folds completed variables away).
import { advancePastTimer } from "./support/time.ts";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type TestApp } from "@nanobpm/urban-testkit";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { admitGithubState, installAdmitGithub } from "./support/github-admit.ts";
import { deterministicProbeSeam } from "./support/probe-exec.ts";
import { __setProbeExecForTest } from "../workers/readiness-probe/worker.ts";
import { pollUserTasks } from "../app/escalationPasses.ts";

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const GITHUB_ENV_OVERRIDES: Record<string, string> = {
  NANO_PR_GITHUB_TRANSPORT: "token",
  GITHUB_TOKEN: "",
};
const savedEnv = new Map<string, string | undefined>();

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

// The full variable set `startFeature` seeds onto a feature instance (app/feature.ts). We seed it
// directly so we can inject `readinessProbes` (and the derived `probeTimeout`/`gateKey`) without
// standing up a whole upstream-dependency set. `baseBranch` is the admit-github default branch, so
// the fan-out head reads it without creating a ref.
function featureVars(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    featureKey: "owner/repo#7",
    repo: "owner/repo",
    issue: "owner/repo#7",
    issueNumber: 7,
    issueUrl: "https://github.com/owner/repo/issues/7",
    task: {
      id: "issue-7",
      title: "owner/repo#7",
      prompt: "Implement the GitHub issue owner/repo#7 end to end.",
    },
    converge: true,
    autoMerge: false,
    claimIssue: true,
    answer: null,
    status: null,
    question: null,
    summary: null,
    pr: null,
    escalationSlaTimeout: "PT24H",
    escalationAssignee: null,
    baseBranch: "main",
    baseBranchBrief: "",
    customInstructions: null,
    readinessProbes: null,
    probeTimeout: null,
    probePollEvery: null,
    gateKey: null,
    resolvedArtifacts: null,
    ...overrides,
  };
}

async function boot(): Promise<{ app: TestApp; dbDir: string }> {
  const dbDir = testTmpDir("nwf-feature-preflight-");
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dbDir, "app.db")}` } });
  return { app, dbDir };
}

describe("single-issue feature intake readiness gate (feature.bpmn, issue #295)", () => {
  let restoreGithub: (() => void) | undefined;
  const probeSeam = deterministicProbeSeam("feature-preflight e2e");

  before(() => {
    for (const [k, v] of Object.entries(GITHUB_ENV_OVERRIDES)) {
      savedEnv.set(k, process.env[k]);
      process.env[k] = v;
    }
    // Inject the deterministic probe exec so the `command: true` probe resolves WITHIN the virtual
    // clock's drain fixpoint instead of spawning a real subprocess whose wall-clock completion
    // `settle()` cannot await — the flake behind this suite (issue #450).
    probeSeam.install();
    // `pr.ensure-base-branch` reads the base ref via the token transport, which would throw
    // `no GitHub transport available` under an empty token. Pin the shared hermetic admit-github
    // stub (dummy token + fetch intercept) like the sibling preflight e2e so base-branch admission
    // is deterministic and offline.
    restoreGithub = installAdmitGithub(admitGithubState("owner/repo", "main"));
  });
  after(() => {
    restoreGithub?.();
    probeSeam.restoreAndAssertHermetic();
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test("GATED: a feature with a green probe parks on the preflight, releases green, and only THEN implements", async () => {
    const { app, dbDir } = await boot();
    try {
      const { processInstanceKey } = await app.engine.createInstance({
        processDefinitionId: "feature",
        variables: featureVars({
          // The shape `startFeature` seeds for a gated submission — here a hermetic green probe that
          // binds a version, standing in for the `capability` probe (whose green/bind path is
          // unit-tested in featureReadiness.test).
          readinessProbes: [
            {
              kind: "command",
              target: "true",
              resolvedArtifact: "@scope/pkg@1.4.0",
              poll: { everyMs: 5, timeoutMs: 5000, backoff: "fixed" },
            },
          ],
          probeTimeout: "PT30M",
          probePollEvery: "PT15S",
          gateKey: "feature-readiness:owner/repo#7",
        }),
      });
      await app.settle();

      const flows = takenFlows(app);
      // The feature was gated: it entered the preflight (not the ungated skip) and released green.
      assert.ok(
        flows.includes("gw-readiness->readiness-preflight"),
        `a gated feature enters the preflight (flows: ${flows.join(", ")})`,
      );
      assert.ok(flows.includes("pf_gw->pf_end"), "the probe went green and settled the preflight");
      // Only AFTER the gate does it reach ensure-base-branch and then implement-task — the gate is a
      // true PREFLIGHT, not a parallel afterthought.
      assert.ok(
        flows.includes("readiness-preflight->issue-claim"),
        "the green gate leads into the fan-out head",
      );
      assert.ok(
        flows.includes("ensure-base-branch->delivery-precheck") &&
          flows.includes("gw-delivered->record-feature-implementing") &&
          flows.includes("record-feature-implementing->implement") &&
          flows.includes("ic_entry_gw->implement-sla-arm"),
        `the run reaches the implement agent (via the implement cell) only after the gate (flows: ${flows.join(", ")})`,
      );
      // A green probe never escalates.
      const tasks = await app.engine.searchUserTasks({ processInstanceKey });
      assert.equal(
        tasks.filter((t) => t.elementId === "readiness-escalation-pf").length,
        0,
        "a green preflight never opens an escalation task",
      );
    } finally {
      await app.stop();
      rmSync(dbDir, { recursive: true, force: true });
    }
  });

  test("PARKED (issue #1147, pi:773674 regression): an unmet probe never dispatches and never escalates, then dispatches once the dependency lands", async () => {
    // pi:773674: a feature whose own readiness probe ("#2005 closed") reported NOT ready was dispatched
    // anyway. Root cause: the preflight's timeout routed a not-ready probe into an escalation whose
    // acknowledge / SLA-elapsed / abandon arms ALL fell through to `pf_end → ensure-base-branch`, so an
    // unmet gate became a dispatch once the escalation settled. The gate now parks (re-probes on its
    // timer) with no escalation and no agent job until the probe goes green.
    let upstreamLanded = false;
    const previousExec = __setProbeExecForTest({
      run: () => Promise.resolve({ code: upstreamLanded ? 0 : 1, stdout: "", stderr: "" }),
      httpGet: () => Promise.reject(new Error("feature-preflight PARKED e2e: unexpected HTTP probe")),
    });
    const { app, dbDir } = await boot();
    try {
      const { processInstanceKey } = await app.engine.createInstance({
        processDefinitionId: "feature",
        variables: featureVars({
          featureKey: "owner/repo#9",
          issue: "owner/repo#9",
          readinessProbes: [{ kind: "command", target: "upstream-landed" }],
          probeTimeout: "PT1M",
          probePollEvery: "PT15S",
          escalationSlaTimeout: "PT2M",
          gateKey: "feature-readiness:owner/repo#9",
        }),
      });
      await app.settle();
      // Well past the probe timeout AND the (old) escalation SLA: the gate must still be parked.
      for (let i = 0; i < 20; i++) await app.advanceTime(16_000);
      await app.settle();
      let flows = takenFlows(app);
      assert.ok(flows.includes("gw-readiness->readiness-preflight"), "the gated feature enters the preflight");
      assert.ok(
        !flows.includes("readiness-preflight->issue-claim") && !flows.some((f) => f.endsWith("->implement-task")),
        `an unmet probe must never dispatch the implement agent (flows: ${flows.join(", ")})`,
      );
      const tasks = await app.engine.searchUserTasks({ processInstanceKey });
      assert.equal(tasks.length, 0, `an unmet probe parks without escalating (tasks: ${tasks.map((t) => t.elementId).join(", ")})`);

      // The dependency lands → the next poll goes green and the run dispatches. A parked loop has
      // backed off (issue #1808), so the next poll is at most one capped interval away.
      upstreamLanded = true;
      for (let i = 0; i < 20; i++) await app.advanceTime(16_000);
      await app.settle();
      flows = takenFlows(app);
      assert.ok(flows.includes("pf_gw->pf_end"), "the probe goes green once the dependency lands");
      assert.ok(
        flows.includes("readiness-preflight->issue-claim") && flows.includes("ic_entry_gw->implement-sla-arm"),
        `the run dispatches after the dependency lands (flows: ${flows.join(", ")})`,
      );
    } finally {
      await app.stop();
      __setProbeExecForTest(previousExec);
      rmSync(dbDir, { recursive: true, force: true });
    }
  });

  test("ESCALATE (issue #1244): onTimeout = escalate opens ONE human escalation on a stalled probe, never dispatches, and acknowledging keeps it parked", async () => {
    // #1244: the preflight's last attempt re-parked unconditionally, so a probe's
    // `onTimeout: "escalate"` was only logged every probeTimeout — forever. A stalled probe now
    // raises `readiness-escalation-pf`; acknowledging it re-parks (it never dispatches an unmet
    // gate — the #1147 invariant), and the run dispatches only once the probe goes green.
    let upstreamLanded = false;
    const previousExec = __setProbeExecForTest({
      run: () => Promise.resolve({ code: upstreamLanded ? 0 : 1, stdout: "", stderr: "" }),
      httpGet: () => Promise.reject(new Error("feature-preflight ESCALATE e2e: unexpected HTTP probe")),
    });
    const { app, dbDir } = await boot();
    try {
      const { processInstanceKey } = await app.engine.createInstance({
        processDefinitionId: "feature",
        variables: featureVars({
          featureKey: "owner/repo#10",
          issue: "owner/repo#10",
          readinessProbes: [{ kind: "command", target: "upstream-landed", onTimeout: "escalate" }],
          probeTimeout: "PT1M",
          probePollEvery: "PT15S",
          gateKey: "feature-readiness:owner/repo#10",
        }),
      });
      await app.settle();
      for (let i = 0; i < 20; i++) await app.advanceTime(16_000);
      await app.settle();
      let flows = takenFlows(app);
      assert.ok(flows.includes("pf_gw->readiness-escalation-wait") && flows.includes("pf_esc_fork->readiness-escalation-pf"), `a stalled probe escalates (flows: ${flows.join(", ")})`);
      assert.ok(
        !flows.includes("readiness-preflight->issue-claim"),
        `an escalated, unmet probe must never dispatch (flows: ${flows.join(", ")})`,
      );
      const tasks = await app.engine.searchUserTasks({ processInstanceKey });
      const open = tasks.filter((t) => t.elementId === "readiness-escalation-pf");
      assert.equal(open.length, 1, `exactly one escalation is open while it awaits a human (tasks: ${tasks.map((t) => t.elementId).join(", ")})`);

      // Acknowledge → re-park; still unmet, so still no dispatch.
      await app.engine.completeUserTask(open[0].userTaskKey, { resolution: "acknowledge" });
      await app.settle();
      await app.advanceTime(16_000);
      await app.settle();
      flows = takenFlows(app);
      assert.ok(flows.includes("pf_gw_res->preflight-await"), "acknowledging re-parks the probe loop");
      assert.ok(!flows.includes("readiness-preflight->issue-claim"), "acknowledging never dispatches an unmet gate");

      // The dependency lands → green → dispatch (within one backed-off interval, issue #1808).
      upstreamLanded = true;
      for (let i = 0; i < 20; i++) await app.advanceTime(16_000);
      await app.settle();
      flows = takenFlows(app);
      assert.ok(flows.includes("readiness-preflight->issue-claim"), `dispatches once green (flows: ${flows.join(", ")})`);
    } finally {
      await app.stop();
      __setProbeExecForTest(previousExec);
      rmSync(dbDir, { recursive: true, force: true });
    }
  });

  test("ACK QUIET (issue #1350): an acknowledged gate does not re-escalate within the next probeTimeout window while the upstream stays open", async () => {
    const previousExec = __setProbeExecForTest({
      run: () => Promise.resolve({ code: 1, stdout: "", stderr: "" }),
      httpGet: () => Promise.reject(new Error("feature-preflight ACK QUIET e2e: unexpected HTTP probe")),
    });
    const { app, dbDir } = await boot();
    try {
      const { processInstanceKey } = await app.engine.createInstance({
        processDefinitionId: "feature",
        variables: featureVars({
          featureKey: "owner/repo#13",
          issue: "owner/repo#13",
          readinessProbes: [{ kind: "command", target: "upstream-landed", onTimeout: "escalate" }],
          probeTimeout: "PT1M",
          probePollEvery: "PT15S",
          gateKey: "feature-readiness:owner/repo#13",
        }),
      });
      await app.settle();
      for (let i = 0; i < 20; i++) await app.advanceTime(16_000);
      await app.settle();
      const escalations = async () =>
        (await app.engine.searchUserTasks({ processInstanceKey })).filter(
          (t) => t.elementId === "readiness-escalation-pf" && !acked.has(t.userTaskKey),
        );
      const acked = new Set<string>();
      const open = await escalations();
      assert.equal(open.length, 1, "the stalled probe escalates once");
      await app.engine.completeUserTask(open[0].userTaskKey, { resolution: "acknowledge" });
      acked.add(open[0].userTaskKey);
      await app.settle();
      // Several full probeTimeout (PT1M) windows pass with the upstream still open: before #1350 this
      // re-escalated every window; an acknowledged gate now re-checks quietly for P1D.
      for (let i = 0; i < 40; i++) await app.advanceTime(16_000);
      await app.settle();
      assert.equal((await escalations()).length, 0, "an acknowledged gate must not re-escalate within the next window");
      // ...but acknowledging must not disable re-escalation: with the probe still failing, the gate
      // stays quiet just before the P1D cap and escalates exactly once after it.
      const DAY = 24 * 60 * 60 * 1000;
      await advancePastTimer(app, DAY - 40 * 16_000 - 60_000);
      assert.equal((await escalations()).length, 0, "no re-escalation just before the one-day cap");
      await advancePastTimer(app, 120_000);
      assert.equal((await escalations()).length, 1, "exactly one re-escalation once the one-day cap elapses");
    } finally {
      await app.stop();
      __setProbeExecForTest(previousExec);
      rmSync(dbDir, { recursive: true, force: true });
    }
  });

  test("ACK THEN LAND (issue #1603): an acknowledged gate dispatches once the blocker lands inside the P1D window, without re-escalating", async () => {
    let upstreamLanded = false;
    const previousExec = __setProbeExecForTest({
      run: () => Promise.resolve({ code: upstreamLanded ? 0 : 1, stdout: "", stderr: "" }),
      httpGet: () => Promise.reject(new Error("feature-preflight ACK THEN LAND e2e: unexpected HTTP probe")),
    });
    const { app, dbDir } = await boot();
    try {
      const { processInstanceKey } = await app.engine.createInstance({
        processDefinitionId: "feature",
        variables: featureVars({
          featureKey: "owner/repo#16",
          issue: "owner/repo#16",
          readinessProbes: [{ kind: "command", target: "upstream-landed", onTimeout: "escalate" }],
          probeTimeout: "PT1M",
          probePollEvery: "PT15S",
          gateKey: "feature-readiness:owner/repo#16",
        }),
      });
      await app.settle();
      for (let i = 0; i < 20; i++) await app.advanceTime(16_000);
      await app.settle();
      const escalations = async () =>
        (await app.engine.searchUserTasks({ processInstanceKey })).filter((t) => t.elementId === "readiness-escalation-pf");
      const open = await escalations();
      assert.equal(open.length, 1, "the stalled probe escalates once");
      await app.engine.completeUserTask(open[0].userTaskKey, { resolution: "acknowledge" });
      await app.settle();
      for (let i = 0; i < 10; i++) await app.advanceTime(16_000);
      await app.settle();
      assert.ok(!takenFlows(app).some((f) => f.endsWith("->implement-task")), "still parked before the blocker lands");

      // The blocker lands well inside the P1D quiet window → the next poll goes green and dispatches.
      upstreamLanded = true;
      await app.advanceTime(16_000);
      await app.advanceTime(16_000);
      await app.settle();
      const flows = takenFlows(app);
      assert.ok(flows.includes("pf_gw->pf_end"), `the probe goes green once the blocker lands (flows: ${flows.join(", ")})`);
      assert.ok(
        flows.includes("gw-claim->gw-pr-slot-needed") && flows.includes("ic_entry_gw->implement-sla-arm"),
        `the run dispatches after the blocker lands (flows: ${flows.join(", ")})`,
      );
      const after = (await escalations()).filter((t) => t.userTaskKey !== open[0].userTaskKey);
      assert.equal(after.length, 0, "landing inside the window never re-escalates");
    } finally {
      await app.stop();
      __setProbeExecForTest(previousExec);
      rmSync(dbDir, { recursive: true, force: true });
    }
  });

  test("ACK ISOLATION (issue #1350): acknowledging one probe does not stretch a sibling probe's re-escalation window", async () => {
    const previousExec = __setProbeExecForTest({
      run: () => Promise.resolve({ code: 1, stdout: "", stderr: "" }),
      httpGet: () => Promise.reject(new Error("feature-preflight ACK ISOLATION e2e: unexpected HTTP probe")),
    });
    const { app, dbDir } = await boot();
    try {
      const { processInstanceKey } = await app.engine.createInstance({
        processDefinitionId: "feature",
        variables: featureVars({
          featureKey: "owner/repo#14",
          issue: "owner/repo#14",
          readinessProbes: [
            { kind: "command", target: "upstream-a", onTimeout: "escalate" },
            { kind: "command", target: "upstream-b", onTimeout: "escalate" },
          ],
          probeTimeout: "PT1M",
          probePollEvery: "PT15S",
          gateKey: "feature-readiness:owner/repo#14",
        }),
      });
      await app.settle();
      for (let i = 0; i < 20; i++) await app.advanceTime(16_000);
      await app.settle();
      const open = async () => (await app.engine.searchUserTasks({ processInstanceKey })).filter((t) => t.elementId === "readiness-escalation-pf");
      const first = await open();
      assert.equal(first.length, 2, "both stalled probes escalate");
      // Acknowledge only ONE probe. Its resolution must stay local to that probe's iteration: written to
      // the process root it would drive the SIBLING's `be_pf_probe_timeout` (evaluated at timer creation)
      // to the acknowledged P1D cap although nobody acknowledged it.
      await app.engine.completeUserTask(first[0].userTaskKey, { resolution: "acknowledge" });
      await app.settle();
      const rootRes = (await app.engine.searchVariables({ processInstanceKey, scopeKey: processInstanceKey, name: "readinessResolution" })).filter(
        (r) => r.name === "readinessResolution" && r.value !== "null",
      );
      assert.deepEqual(rootRes, [], "an acknowledgement must not leak to the process root where a sibling probe's timer reads it");
      const stillOpen = (await open()).filter((t) => t.userTaskKey !== first[0].userTaskKey);
      assert.equal(stillOpen.length, 1, "the sibling's escalation stays open");
    } finally {
      await app.stop();
      __setProbeExecForTest(previousExec);
      rmSync(dbDir, { recursive: true, force: true });
    }
  });

  test("SIBLING LABELS (issue #1510): each open readiness escalation's inbox question names only its own probe", async () => {
    // Two probes time out on ONE feature run, so two `readiness-escalation-pf` tasks are open on the
    // same process instance. The poller projects each onto `user_tasks`; each question must name its
    // own blocker and never the sibling's (per-task escalatedProbe scope, issue #1365) — against the
    // real engine, not the unit-test doubles in app/pollUserTasks.test.ts.
    const previousExec = __setProbeExecForTest({
      run: () => Promise.resolve({ code: 1, stdout: "", stderr: "" }),
      httpGet: () => Promise.reject(new Error("feature-preflight SIBLING LABELS e2e: unexpected HTTP probe")),
    });
    const { app, dbDir } = await boot();
    try {
      const { processInstanceKey } = await app.engine.createInstance({
        processDefinitionId: "feature",
        variables: featureVars({
          featureKey: "owner/repo#15",
          issue: "owner/repo#15",
          readinessProbes: [
            { kind: "command", target: "upstream-alpha", onTimeout: "escalate" },
            { kind: "command", target: "upstream-bravo", onTimeout: "escalate" },
          ],
          probeTimeout: "PT1M",
          probePollEvery: "PT15S",
          gateKey: "feature-readiness:owner/repo#15",
        }),
      });
      // The registered run's row, as `startFeature` writes it — the feature scan `pollUserTasks` walks.
      const now = new Date().toISOString();
      await app.db
        .table<{ feature_key: string }>("feature_runs", "feature_key")
        .insert({ feature_key: "owner/repo#15", repo: "owner/repo", issue_number: 15, issue_url: "https://github.com/owner/repo/issues/15", base_branch: "main", status: "running", process_key: String(processInstanceKey), created_at: now, updated_at: now } as never);
      await app.settle();
      for (let i = 0; i < 20; i++) await app.advanceTime(16_000);
      await app.settle();
      const open = (await app.engine.searchUserTasks({ processInstanceKey })).filter((t) => t.elementId === "readiness-escalation-pf");
      assert.equal(open.length, 2, "both stalled probes escalate");

      await pollUserTasks(app.db, app.engine);
      const rows = await app.db
        .table<{ user_task_key: string; element_id: string; question: string | null }>("user_tasks", "user_task_key")
        .find({});
      const projected = rows.filter((r) => r.element_id === "readiness-escalation-pf");
      assert.deepEqual(
        projected.map((r) => r.user_task_key).sort(),
        open.map((t) => String(t.userTaskKey)).sort(),
        "the poller projects both open escalations onto the inbox",
      );
      // Resolve each task's OWN scoped `escalatedProbe` from the engine independently, and assert the row
      // keyed by THAT user_task_key names the matching configured position — a swapped association fails.
      const positionByTarget: Record<string, string> = { "upstream-alpha": "probe #1", "upstream-bravo": "probe #2" };
      const parks = await app.engine.searchElementInstanceWaitStates({ processInstanceKey, waitStateType: "USER_TASK" });
      const expected: string[] = [];
      for (const t of open) {
        const park = parks.find((p) => p.waitStateType === "USER_TASK" && String(p.userTaskKey ?? "") === String(t.userTaskKey));
        assert.ok(park?.elementInstanceKey != null, `task ${t.userTaskKey} has a parked element instance`);
        const vars = await app.engine.searchVariables({ processInstanceKey, scopeKey: String(park.elementInstanceKey), name: "escalatedProbe" });
        const raw = vars.find((v) => v.name === "escalatedProbe")?.value ?? "";
        const target = Object.keys(positionByTarget).find((k) => raw.includes(k));
        assert.ok(target, `task ${t.userTaskKey} carries its own scoped escalatedProbe (value: ${raw})`);
        const want = positionByTarget[target];
        const other = want === "probe #1" ? "probe #2" : "probe #1";
        expected.push(want);
        const row = projected.find((r) => r.user_task_key === String(t.userTaskKey));
        const q = row?.question ?? "";
        // Command targets are redacted from the operator question, so each probe is named by its
        // 1-based position in `readinessProbes`.
        assert.ok(q.includes(`(${want})`), `task ${t.userTaskKey} (${target}) names its own ${want} (question: ${q})`);
        assert.ok(!q.includes(`(${other})`), `task ${t.userTaskKey} never names its sibling's ${other} (question: ${q})`);
        assert.ok(!q.includes("configured prerequisites"), `the per-task probe resolves, no neutral fallback (question: ${q})`);
      }
      assert.deepEqual(expected.sort(), ["probe #1", "probe #2"], "the two escalations belong to distinct probes");
    } finally {
      await app.stop();
      __setProbeExecForTest(previousExec);
      rmSync(dbDir, { recursive: true, force: true });
    }
  });

  test("ABANDON (issue #1244): abandoning a stalled-probe escalation ends the run WITHOUT dispatching", async () => {
    const previousExec = __setProbeExecForTest({
      run: () => Promise.resolve({ code: 1, stdout: "", stderr: "" }),
      httpGet: () => Promise.reject(new Error("feature-preflight ABANDON e2e: unexpected HTTP probe")),
    });
    const { app, dbDir } = await boot();
    try {
      const { processInstanceKey } = await app.engine.createInstance({
        processDefinitionId: "feature",
        variables: featureVars({
          featureKey: "owner/repo#11",
          issue: "owner/repo#11",
          readinessProbes: [{ kind: "command", target: "never-lands", onTimeout: "escalate" }],
          probeTimeout: "PT1M",
          probePollEvery: "PT15S",
          gateKey: "feature-readiness:owner/repo#11",
        }),
      });
      // The registered run's row, as `startFeature` writes it (a `running` incarnation, no PR).
      const now = new Date().toISOString();
      const runs = app.db.table<{ feature_key: string; status: string; delivery_label: string | null }>("feature_runs", "feature_key");
      await runs.insert({ feature_key: "owner/repo#11", repo: "owner/repo", issue_number: 11, issue_url: "https://github.com/owner/repo/issues/11", base_branch: "main", status: "running", process_key: String(processInstanceKey), created_at: now, updated_at: now } as never);
      await app.settle();
      for (let i = 0; i < 6; i++) await app.advanceTime(16_000);
      await app.settle();
      const open = (await app.engine.searchUserTasks({ processInstanceKey })).filter((t) => t.elementId === "readiness-escalation-pf");
      assert.equal(open.length, 1, "the stalled probe escalates");
      await app.engine.completeUserTask(open[0].userTaskKey, { resolution: "abandon" });
      await app.settle();
      const flows = takenFlows(app);
      assert.ok(flows.includes("record-feature-abandoned->EndReadinessAbandoned"), `abandon ends the run (flows: ${flows.join(", ")})`);
      assert.ok(!flows.includes("readiness-preflight->issue-claim"), "abandon never dispatches");
      assert.ok(flows.includes("be_readiness_abandoned->record-feature-abandoned"), "abandon is recorded before the run ends");
      const row = await runs.findOne({ feature_key: "owner/repo#11" });
      assert.equal(row?.status, "abandoned", "the human's abandon is persisted, never folded to skipped");
    } finally {
      await app.stop();
      __setProbeExecForTest(previousExec);
      rmSync(dbDir, { recursive: true, force: true });
    }
  });

  test("UNGATED: readinessProbes = null skips the gate and implements immediately", async () => {
    const { app, dbDir } = await boot();
    try {
      await app.engine.createInstance({
        processDefinitionId: "feature",
        variables: featureVars({ featureKey: "owner/repo#8", issue: "owner/repo#8", readinessProbes: null }),
      });
      await app.settle();

      const flows = takenFlows(app);
      assert.ok(
        flows.includes("gw-readiness->issue-claim"),
        `an ungated feature skips straight to the fan-out head (flows: ${flows.join(", ")})`,
      );
      assert.ok(!flows.includes("gw-readiness->readiness-preflight"), "an ungated feature never enters the preflight");
      assert.ok(
        flows.includes("record-feature-implementing->implement") &&
          flows.includes("ic_entry_gw->implement-sla-arm"),
        "an ungated feature reaches the implement agent (via the implement cell)",
      );
    } finally {
      await app.stop();
      rmSync(dbDir, { recursive: true, force: true });
    }
  });
});
