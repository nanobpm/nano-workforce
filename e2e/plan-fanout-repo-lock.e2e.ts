// End-to-end proof of the per-repo lock in the REAL plan-fanout.bpmn (issue #1317): boots the app
// against the WASM engine + virtual clock with the real `lock.acquire`/`lock.release` workers. A plan
// whose repo is held exclusively parks on `gw-wait-lock` (never planning) and resumes on `lock-granted`
// (correlated on `plan:<planKey>`) once the holder releases, or via the re-check timer if that publish
// is missed. A granted plan holds a `plan:<planKey>` row bound to its instance.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type TestApp } from "@nanobpm/urban-testkit";
import { bootPreMigrated } from "#test-boot";
import { admitGithubState, installAdmitGithub } from "./support/github-admit.ts";
import { releaseRepoLock } from "../app/repoLockStore.ts";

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

// The full variable set `startPlan` seeds onto a plan-fanout instance (app/plan.ts). We seed it
// directly so we can inject `readinessProbes` (which the `startPlanFanout` op never sets — only S3's
// set lowering does) without standing up a whole two-epic set + release provenance.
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

async function boot(): Promise<{ app: TestApp; dbDir: string }> {
  const dbDir = mkdtempSync(join(tmpdir(), "nwf-plan-lock-"));
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dbDir, "app.db")}` } });
  return { app, dbDir };
}

async function holdExclusive(app: TestApp, runKey: string): Promise<void> {
  await app.db.open().exec(
    `INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at) VALUES ('owner/repo', ?, 'exclusive', 'held', 't0', 't0')`,
    [runKey],
  );
}

describe("plan-fanout.bpmn repo lock (issue #1317)", () => {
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

  test("an unheld repo grants the plan a shared lock and it proceeds to the fan-out head", async () => {
    const { app, dbDir } = await boot();
    try {
      const { processInstanceKey } = await app.engine.createInstance({ processDefinitionId: "plan-fanout", variables: planVars({}) });
      await app.settle();
      const flows = takenFlows(app);
      assert.ok(flows.includes("gw-readiness->gw-lock-join") && flows.includes("lock-wait->ensure-base-branch"), `flows: ${flows.join(", ")}`);
      const rows = await app.db.open().query<{ run_key: string; state: string; mode: string; process_key: string }>(
        `SELECT run_key, state, mode, process_key FROM repo_locks`,
      );
      assert.deepEqual(
        rows.map((r) => ({ ...r })),
        [{ run_key: "plan:owner/repo#2", state: "held", mode: "shared", process_key: String(processInstanceKey) }],
      );
    } finally {
      await app.stop();
      rmSync(dbDir, { recursive: true, force: true });
    }
  });

  test("a plan behind an exclusive holder waits, and lock-granted resumes it on release", async () => {
    const { app, dbDir } = await boot();
    try {
      await holdExclusive(app, "owner/repo#99");
      await app.engine.createInstance({ processDefinitionId: "plan-fanout", variables: planVars({}) });
      await app.settle();
      let flows = takenFlows(app);
      assert.ok(flows.includes("gw-lock->gw-wait-lock"), `the plan parks on the lock (flows: ${flows.join(", ")})`);
      assert.ok(!flows.includes("lock-wait->ensure-base-branch"), "a waiting plan never plans");
      const released = await releaseRepoLock(app.db, app.engine, { repo: "owner/repo", runKey: "owner/repo#99" });
      assert.deepEqual(released.granted, ["plan:owner/repo#2"]);
      await app.settle();
      flows = takenFlows(app);
      assert.ok(flows.includes("wait-lock->lock-acquire"), `lock-granted resumes the plan (flows: ${flows.join(", ")})`);
      assert.ok(flows.includes("lock-wait->ensure-base-branch"));
    } finally {
      await app.stop();
      rmSync(dbDir, { recursive: true, force: true });
    }
  });

  test("a missed grant is recovered by the re-check timer", async () => {
    const { app, dbDir } = await boot();
    try {
      await holdExclusive(app, "owner/repo#99");
      await app.engine.createInstance({ processDefinitionId: "plan-fanout", variables: planVars({}) });
      await app.settle();
      assert.ok(!takenFlows(app).includes("lock-wait->ensure-base-branch"));
      await app.db.open().exec(`DELETE FROM repo_locks WHERE run_key = 'owner/repo#99'`);
      await app.advanceTime(61_000);
      const flows = takenFlows(app);
      assert.ok(flows.includes("lock-recheck->lock-acquire"), `the re-check re-acquires (flows: ${flows.join(", ")})`);
      assert.ok(flows.includes("lock-wait->ensure-base-branch"));
    } finally {
      await app.stop();
      rmSync(dbDir, { recursive: true, force: true });
    }
  });
});
