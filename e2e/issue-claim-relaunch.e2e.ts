// Relaunch-window e2e for issue-claim ownership across a plan-fanout relaunch (issue #1817, deferred from
// the PR #1792 review). A relaunch reuses the plan's claim run key (`plan:<planKey>`) under a NEW process
// instance, so the claim ledger row is shared by the superseded and the replacement instance. The unit
// tests cover each fence in isolation (superseded-instance liveness, unbound-caller fence, gate-caller
// binding); this suite drives the REAL `startPlan` door, the REAL plan-fanout → issue-claim-gate flow and
// the REAL poller claim sweep (`reconcileIssueClaims` with the service's liveness composition) against the
// WASM engine and a stubbed GitHub, and proves:
//   • a claim the superseded instance acquired SETTLES (the assignment nwf added is released) when the
//     sweep runs while the replacement is still parked before its own claim (in the preflight);
//   • the replacement then RE-ACQUIRES the claim, and later sweeps keep it HELD;
//   • a sweep that snapshotted the old instance's row before the relaunch, but releases after the
//     replacement re-acquired it, never drops the replacement's assignment (the under-lock
//     `sameInstance` fence).
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type TestApp } from "@nanobpm/urban-testkit";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { githubClaimIo, resetViewerLoginCache } from "../app/issueClaim.ts";
import { dbClaimLedger, type IssueClaimRow, owningIssueClaims, reconcileIssueClaims, withGraphStepClaimLiveness } from "../app/issueClaimStore.ts";
import { parseIssue, startPlan } from "../app/plan.ts";
import type { CommandResult, ProbeExec } from "../app/readiness.ts";
import { repoLockDeps } from "../app/repoLockReconciler.ts";
import { __setProbeExecForTest } from "../workers/readiness-probe/worker.ts";
import { type AdmitGithubState, admitGithubState, installAdmitGithub } from "./support/github-admit.ts";
import { settleFully } from "./support/time.ts";

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const US = "nwf-bot";
const RUN_KEY = "plan:owner/repo#7";
const PROBE = "replacement-producer-ready";

interface LedgerRow {
  instance_key: string | null;
  state: string;
}

describe("issue claim ownership across a plan-fanout relaunch (issue #1817)", () => {
  let state: AdmitGithubState;
  let restoreGithub: (() => void) | undefined;
  let restoreProbe: ProbeExec | undefined;
  let app: TestApp;
  let dbDir: string;
  // The replacement's preflight probe: not ready until the test opens it, so the replacement parks
  // BEFORE its claim gate — the relaunch window the sweep must settle the superseded claim in.
  let producerReady = false;
  const escapes: string[] = [];

  beforeEach(async () => {
    producerReady = false;
    escapes.length = 0;
    state = admitGithubState("owner/repo", "main");
    state.viewerLogin = US;
    resetViewerLoginCache();
    restoreGithub = installAdmitGithub(state);
    restoreProbe = __setProbeExecForTest({
      run(command: string): Promise<CommandResult> {
        if (command.trim() !== PROBE) escapes.push("command");
        return Promise.resolve({ code: command.trim() === PROBE && producerReady ? 0 : 1, stdout: "", stderr: "" });
      },
      httpGet(): Promise<never> {
        escapes.push("http");
        return Promise.reject(new Error("issue-claim-relaunch e2e: unexpected HTTP probe"));
      },
    });
    dbDir = testTmpDir("nwf-claim-relaunch-");
    app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dbDir, "app.db")}` } });
  });
  afterEach(async () => {
    await app.stop();
    rmSync(dbDir, { recursive: true, force: true });
    __setProbeExecForTest(restoreProbe);
    restoreGithub?.();
    resetViewerLoginCache();
    assert.deepEqual(escapes, [], "no probe escaped the hermetic seam");
  });

  const parsed = () => {
    const p = parseIssue("owner/repo#7");
    assert.ok(p);
    return p;
  };

  async function ledger(): Promise<LedgerRow[]> {
    const rows = await app.db.open().query<LedgerRow>(`SELECT instance_key, state FROM issue_claims WHERE run_key = ? AND issue_number = 7`, [RUN_KEY]);
    return rows.map((r) => ({ instance_key: r.instance_key == null ? null : String(r.instance_key), state: r.state }));
  }

  async function boundInstance(): Promise<string> {
    const [plan] = await app.db.open().query<{ process_key: string | number | null }>(`SELECT process_key FROM plans WHERE plan_key = ?`, ["owner/repo#7"]);
    assert.ok(plan?.process_key, "the plan row is bound to an instance");
    return String(plan.process_key);
  }

  /** The poller's claim sweep, composed exactly as `app/service.ts` composes it. */
  function sweep(claims: () => Promise<IssueClaimRow[]> = () => owningIssueClaims(app.db)) {
    return reconcileIssueClaims({
      claims,
      ledger: dbClaimLedger(app.db),
      io: githubClaimIo(process.env.GITHUB_TOKEN ?? ""),
      liveness: withGraphStepClaimLiveness(app.db, repoLockDeps(app.db, app.engine).liveness),
      issueState: async () => "open",
    });
  }

  /** Launch the first plan: it claims the epic issue and parks on its (unserved) plan agent job. */
  async function launchFirst(): Promise<string> {
    const r = await startPlan(app.db, app.engine, parsed(), "epic/e2e");
    assert.ok(!("alreadyRunning" in r && r.alreadyRunning), JSON.stringify(r));
    await settleFully(app);
    const first = await boundInstance();
    assert.deepEqual(state.assignees.get(7), [US], "the first instance claimed the issue");
    assert.deepEqual(await ledger(), [{ instance_key: first, state: "held" }], "bound to the first instance");
    return first;
  }

  /** Terminate the first instance out-of-band and relaunch the plan under the same plan key. */
  async function relaunch(first: string, gated: boolean): Promise<string> {
    await app.engine.cancelInstance({ processInstanceKey: first });
    // Let the instance-tracking reconciler project the termination onto the plan's derived status.
    await app.advanceTime(6_000);
    await settleFully(app);
    const opts = gated ? { readinessProbes: [{ kind: "command" as const, target: PROBE }], probeTimeout: "PT1H", probePollEvery: "PT15S", gateKey: "preflight:owner/repo#7" } : {};
    const r = await startPlan(app.db, app.engine, parsed(), "epic/e2e", opts);
    assert.ok(!("alreadyRunning" in r && r.alreadyRunning), `a cancelled plan is re-admittable: ${JSON.stringify(r)}`);
    await settleFully(app);
    const second = await boundInstance();
    assert.notEqual(second, first, "the relaunch runs under a new process instance");
    return second;
  }

  test("the superseded instance's claim settles in the relaunch window; the replacement re-acquires and keeps it", async () => {
    const first = await launchFirst();
    const second = await relaunch(first, true);
    assert.deepEqual(await ledger(), [{ instance_key: first, state: "held" }], "the replacement is parked before its claim; the row is still the superseded one");

    const settled = await sweep();
    assert.deepEqual(
      settled.released.map((x) => x.runKey),
      [RUN_KEY],
      `the superseded claim settles while the replacement is live (${JSON.stringify(settled)})`,
    );
    assert.deepEqual(state.assignees.get(7), [], "the assignment the superseded instance added is released");
    assert.equal((await ledger())[0]?.state, "released");

    producerReady = true;
    await app.advanceTime(60_000);
    await settleFully(app);
    assert.deepEqual(state.assignees.get(7), [US], "the replacement re-acquires the claim once past its preflight");
    assert.deepEqual(await ledger(), [{ instance_key: second, state: "held" }], "the re-acquired claim is bound to the replacement");

    const kept = await sweep();
    assert.deepEqual(kept.released, [], `a later sweep keeps the replacement's claim (${JSON.stringify(kept)})`);
    assert.deepEqual(state.assignees.get(7), [US]);
    assert.deepEqual(await ledger(), [{ instance_key: second, state: "held" }]);
  });

  test("a sweep that snapshotted the superseded claim before the relaunch never drops the replacement's re-acquired claim", async () => {
    const first = await launchFirst();
    // The sweep reads its rows BEFORE the relaunch (the row still names the first instance) …
    const snapshot = await owningIssueClaims(app.db);
    assert.deepEqual(
      snapshot.map((r) => r.instance_key),
      [first],
    );
    // … and the replacement launches and re-acquires the same row before the sweep acts on it.
    const second = await relaunch(first, false);
    assert.deepEqual(await ledger(), [{ instance_key: second, state: "held" }], "the replacement re-owned the row");
    assert.deepEqual(state.assignees.get(7), [US]);

    const r = await sweep(async () => snapshot);
    assert.deepEqual(r.released, [], `the stale snapshot is fenced by the instance check (${JSON.stringify(r)})`);
    assert.deepEqual(state.assignees.get(7), [US], "the replacement's assignment stays");
    assert.deepEqual(await ledger(), [{ instance_key: second, state: "held" }], "the replacement's claim stays held");

    const fresh = await sweep();
    assert.deepEqual(fresh.released, [], "a fresh sweep keeps it held too");
    assert.deepEqual(state.assignees.get(7), [US]);
  });
});
