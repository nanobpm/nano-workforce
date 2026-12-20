// Adversarial end-to-end proof for the inter-epic capability gate on the REAL `plan-fanout.bpmn`
// (issue #292, slice S5). The sibling e2e (plan-fanout-preflight.e2e.ts) proves the GREEN and ROOT
// paths; this suite proves the RED, adversarial ones the whole feature hinges on — driven on the
// engine + virtual clock via `bootTestApp`, hermetic (a deterministic shell-builtin probe, no
// network, no GitHub):
//
//   • S5 P1 — HOLDS WAVE 0: a dependent whose producer never publishes parks at the preflight and
//     NEVER reaches `ensure-base-branch` (the head of the fan-out). The gate is a true barrier.
//   • S5 P3 — PARKS, then RELEASES (issue #1147): the never-green probe opens NO escalation across
//     repeated probe bounds (each bound runs one last empirical probe, then re-parks); once the
//     producer publishes, the next poll goes green and releases the gate onward to the fan-out head.
//   • S5 P7 — NEVER DISPATCHES UNREADY (pi:773674 regression): with NO human acting, well past every
//     bound (the old escalation SLA included), the dependent is STILL held — no timer can turn an
//     unmet gate into a fan-out.
//
// We assert on the cumulative taken sequence flows (the WASM engine folds completed variables away),
// exactly like the sibling plan-fanout e2es.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type TestApp } from "@nanobpm/urban-testkit";
import { bootPreMigrated } from "#test-boot";
import { admitGithubState, installAdmitGithub } from "./support/github-admit.ts";
import { deterministicProbeSeam } from "./support/probe-exec.ts";
import { __setProbeExecForTest } from "../workers/readiness-probe/worker.ts";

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

// The full variable set `startPlan` seeds onto a plan-fanout instance (mirrors
// plan-fanout-preflight.e2e.ts). We inject `readinessProbes` directly — the shape S3's set lowering
// seeds for a DEPENDENT — so we can drive the gate without standing up a whole two-epic set.
function planVars(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    planKey: "owner/repo#2",
    repo: "owner/repo",
    issue: "owner/repo#2",
    issueNumber: 2,
    issueUrl: "https://github.com/owner/repo/issues/2",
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

// A never-green probe: `false` is never ready. The worker's local poll budget is the seeded
// `probeTimeout` (in real time), so a SHORT `probeTimeout` (PT2S below) makes the worker exhaust its
// budget quickly and settle NOT-ready — the gateway's default `pf_repark` arm then re-enters the probe
// loop, keeping the gate parked (issue #1147) until the probe goes green. An omitted `onTimeout`
// defaults to "escalate" (parseProbe / PR #1739), so these park-without-escalating scenarios pin a
// non-escalating policy explicitly.
function redProbe(): Record<string, unknown> {
  return { kind: "command", target: "false", onTimeout: "fail", poll: { everyMs: 5, backoff: "fixed" } };
}

async function boot(): Promise<{ app: TestApp; dbDir: string }> {
  const dbDir = mkdtempSync(join(tmpdir(), "nwf-s5-interepic-"));
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dbDir, "app.db")}` } });
  return { app, dbDir };
}

describe("inter-epic capability gate — adversarial (plan-fanout.bpmn, issue #292 S5)", () => {
  let restoreGithub: (() => void) | undefined;
  // The adversarial gates poll `command: false` (never-green) probes through the readiness-probe
  // worker; inject the deterministic exec so each poll resolves inside the virtual clock's drain
  // fixpoint (the escalation/timeout path is driven by engine-clock advancement, not a real
  // subprocess) — issue #450.
  const probeSeam = deterministicProbeSeam("inter-epic adversarial e2e");

  before(() => {
    probeSeam.install();
    for (const [k, v] of Object.entries(GITHUB_ENV_OVERRIDES)) {
      savedEnv.set(k, process.env[k]);
      process.env[k] = v;
    }
    // The fan-out head (`pr.ensure-base-branch`) reads/creates the base ref via the token transport;
    // pin the shared hermetic admit-github stub so a released gate reaches it offline.
    restoreGithub = installAdmitGithub(admitGithubState("owner/repo", "main"));
  });
  after(() => {
    restoreGithub?.();
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    probeSeam.restoreAndAssertHermetic();
  });

  // ── S5 P1 — the gate HOLDS wave 0 ───────────────────────────────────────────────────────────────
  test("S5 P1: a dependent whose producer never publishes parks at the preflight and never reaches the fan-out head", async () => {
    const { app, dbDir } = await boot();
    try {
      const { processInstanceKey } = await app.engine.createInstance({
        processDefinitionId: "plan-fanout",
        variables: planVars({
          readinessProbes: [redProbe()],
          probeTimeout: "PT2S",
          probePollEvery: "PT1S",
          gateKey: "preflight:owner/repo#2",
        }),
      });
      await app.settle();

      const flows = takenFlows(app);
      // It entered the gate (it is a dependent, not a root skip)…
      assert.ok(
        flows.includes("gw-readiness->readiness-preflight"),
        `the dependent enters the preflight (flows: ${flows.join(", ")})`,
      );
      // …the probe went NOT-ready, so the gate never released as ready…
      assert.ok(!flows.includes("pf_gw->pf_end"), "a never-green probe never releases the gate as ready");
      // …and CRUCIALLY it never fanned out: the head of the fan-out was never reached.
      assert.ok(
        !flows.includes("readiness-preflight->gw-lock-join"),
        "the gate HOLDS wave 0 — a parked dependent never reaches the fan-out head",
      );
      await app.advanceTime(2_100);
      await app.settle();
      // Past the probe bound the token re-parks in the probe loop — no escalation task (issue #1147).
      const tasks = await app.engine.searchUserTasks({ processInstanceKey });
      assert.equal(tasks.length, 0, "the held gate parks without escalating");
      assert.ok(takenFlows(app).includes("pf_gw->preflight-probe-loop"), "a not-ready bound re-parks into the probe loop");
      assert.ok(
        !takenFlows(app).includes("readiness-preflight->gw-lock-join"),
        "still held after the probe bound",
      );
    } finally {
      await app.stop();
      rmSync(dbDir, { recursive: true, force: true });
    }
  });

  // ── S5 P3 — it PARKS without escalating, and releases once the producer publishes ─────────────────
  test("S5 P3: the never-green gate parks without escalating across bounds, and releases the fan-out once the producer publishes", async () => {
    let published = false;
    const previousExec = __setProbeExecForTest({
      run: () => Promise.resolve({ code: published ? 0 : 1, stdout: "", stderr: "" }),
      httpGet: () => Promise.reject(new Error("inter-epic S5 P3: unexpected HTTP probe")),
    });
    const { app, dbDir } = await boot();
    try {
      const { processInstanceKey } = await app.engine.createInstance({
        processDefinitionId: "plan-fanout",
        variables: planVars({
          readinessProbes: [{ kind: "command", target: "producer-published", onTimeout: "fail", poll: { everyMs: 5, backoff: "fixed" } }],
          probeTimeout: "PT2S",
          probePollEvery: "PT1S",
          gateKey: "preflight:owner/repo#2",
        }),
      });
      await app.settle();
      for (let i = 0; i < 6; i++) await app.advanceTime(1_100);
      await app.settle();
      assert.equal((await app.engine.searchUserTasks({ processInstanceKey })).length, 0, "no escalation across repeated bounds");
      assert.ok(!takenFlows(app).includes("readiness-preflight->gw-lock-join"), "held while the producer is unpublished");

      published = true;
      await app.advanceTime(1_100);
      await app.advanceTime(1_100);
      await app.settle();
      const flows = takenFlows(app);
      assert.ok(flows.includes("pf_gw->pf_end"), `the gate releases green once the producer publishes (flows: ${flows.join(", ")})`);
      assert.ok(flows.includes("readiness-preflight->gw-lock-join"), "the released gate proceeds to the fan-out head");
    } finally {
      await app.stop();
      __setProbeExecForTest(previousExec);
      rmSync(dbDir, { recursive: true, force: true });
    }
  });

  // ── S5 P7 — no timer turns an unmet gate into a fan-out (pi:773674 regression) ────────────────────
  test("S5 P7: with no operator acting, well past every bound (incl. the old escalation SLA), the unmet gate still holds", async () => {
    const { app, dbDir } = await boot();
    try {
      const { processInstanceKey } = await app.engine.createInstance({
        processDefinitionId: "plan-fanout",
        variables: planVars({
          readinessProbes: [redProbe()],
          probeTimeout: "PT2S",
          probePollEvery: "PT1M",
          escalationSlaTimeout: "PT1H",
          gateKey: "preflight:owner/repo#2",
        }),
      });
      await app.settle();
      for (let i = 0; i < 70; i++) await app.advanceTime(61_000);
      await app.settle();

      const after = takenFlows(app);
      assert.ok(
        !after.includes("readiness-preflight->gw-lock-join") && !after.includes("pf_gw->pf_end"),
        `an unmet gate never releases, however long it waits (flows: ${after.join(", ")})`,
      );
      assert.equal((await app.engine.searchUserTasks({ processInstanceKey })).length, 0, "and it never escalates");
    } finally {
      await app.stop();
      rmSync(dbDir, { recursive: true, force: true });
    }
  });
});
