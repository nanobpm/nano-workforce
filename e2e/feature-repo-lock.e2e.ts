// End-to-end proof of the per-repo lock in the REAL feature.bpmn (issue #1315, on #1290): boots the
// whole app against the WASM engine + virtual clock with the real `lock.acquire`/`lock.release`
// workers. A run whose repo is held exclusively by another run parks on the `gw-wait-lock` race
// (never implementing), and resumes once the holder releases — via the `lock-granted` message, or,
// should that publish be missed, via the re-check timer. Every normal end goes through `lock-release`.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  const dbDir = mkdtempSync(join(tmpdir(), "nwf-feature-lock-"));
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dbDir, "app.db")}` } });
  return { app, dbDir };
}

async function holdExclusive(app: TestApp, runKey: string): Promise<void> {
  await app.db.open().exec(
    `INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at) VALUES ('owner/repo', ?, 'exclusive', 'held', 't0', 't0')`,
    [runKey],
  );
}

test("feature.bpmn: every normal end releases the repo lock first", () => {
  const xml = readFileSync(join(APP_ROOT, "resources", "processes", "feature.bpmn"), "utf8");
  const intoEnd = [...xml.matchAll(/<bpmn:sequenceFlow id="([^"]+)"[^>]*sourceRef="([^"]+)" targetRef="End"/g)].map((m) => m[2]);
  assert.deepEqual(intoEnd, ["lock-release"]);
  assert.match(xml, /<zeebe:taskDefinition type="lock.release" \/>/);
});

test("feature.bpmn: the lock is released BEFORE the blocked human wait, not after it", () => {
  const xml = readFileSync(join(APP_ROOT, "resources", "processes", "feature.bpmn"), "utf8");
  const into = [...xml.matchAll(/<bpmn:sequenceFlow id="[^"]+"[^>]*sourceRef="([^"]+)" targetRef="feature-blocked"/g)].map((m) => m[1]);
  assert.deepEqual(into, ["lock-release-blocked"]);
  assert.match(xml, /<bpmn:serviceTask id="lock-release-blocked"[^>]*>\s*<bpmn:extensionElements>\s*<zeebe:taskDefinition type="lock.release" \/>/);
});

describe("feature.bpmn repo lock (issue #1315)", () => {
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

  test("a run behind an exclusive holder waits, and lock-granted resumes it on release", async () => {
    const { app, dbDir } = await boot();
    try {
      await holdExclusive(app, "owner/repo#99");
      await app.engine.createInstance({ processDefinitionId: "feature", variables: featureVars({}) });
      await app.settle();
      let flows = takenFlows(app);
      assert.ok(flows.includes("gw-lock->gw-wait-lock"), `the run parks on the lock (flows: ${flows.join(", ")})`);
      assert.ok(!flows.includes("lock-wait->ensure-base-branch"), "a waiting run never implements");
      const rows = await app.db.open().query<{ run_key: string; state: string; mode: string }>(
        `SELECT run_key, state, mode FROM repo_locks WHERE run_key = 'owner/repo#7'`,
      );
      assert.deepEqual(rows.map((r) => ({ ...r })), [{ run_key: "owner/repo#7", state: "queued", mode: "shared" }]);

      const released = await releaseRepoLock(app.db, app.engine, { repo: "owner/repo", runKey: "owner/repo#99" });
      assert.deepEqual(released.granted, ["owner/repo#7"]);
      await app.settle();
      flows = takenFlows(app);
      assert.ok(flows.includes("wait-lock->lock-acquire"), `lock-granted resumes the run (flows: ${flows.join(", ")})`);
      assert.ok(flows.includes("lock-wait->ensure-base-branch") && flows.includes("record-feature-implementing->implement"));
    } finally {
      await app.stop();
      rmSync(dbDir, { recursive: true, force: true });
    }
  });

  test("a missed grant is recovered by the re-check timer", async () => {
    const { app, dbDir } = await boot();
    try {
      await holdExclusive(app, "owner/repo#99");
      await app.engine.createInstance({ processDefinitionId: "feature", variables: featureVars({ lockMode: "exclusive" }) });
      await app.settle();
      assert.ok(!takenFlows(app).includes("lock-wait->ensure-base-branch"));
      // The holder vanishes WITHOUT a publish (e.g. a crash between release and publish).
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

  test("DRAIN TIMEOUT (issue #1318): a lock wait past lockDrainTimeout escalates; keep-waiting re-arms it", async () => {
    const { app, dbDir } = await boot();
    try {
      await holdExclusive(app, "owner/repo#99");
      const { processInstanceKey } = await app.engine.createInstance({ processDefinitionId: "feature", variables: featureVars({ lockDrainTimeout: "PT5M" }) });
      await app.settle();
      for (let i = 0; i < 6; i++) await app.advanceTime(61_000);
      await app.settle();
      let open = (await app.engine.searchUserTasks({ processInstanceKey })).filter((t) => t.elementId === "lock-drain-escalation");
      assert.equal(open.length, 1, `the drain timer escalates (flows: ${takenFlows(app).join(", ")})`);
      assert.ok(!takenFlows(app).includes("lock-wait->ensure-base-branch"), "a timed-out run never implements");
      const queued = await app.db.open().query<{ state: string }>(`SELECT state FROM repo_locks WHERE run_key = 'owner/repo#7'`);
      assert.deepEqual(queued.map((r) => r.state), ["queued"], "the run keeps its queue position while a human decides");

      await app.engine.completeUserTask(open[0].userTaskKey, { resolution: "wait" });
      await app.settle();
      assert.ok(takenFlows(app).includes("gw-lock-drain->gw-lock-join"), "keep waiting re-enters the lock wait");
      assert.ok(!takenFlows(app).includes("gw-lock-drain->lock-release-abandoned"), "keep waiting never abandons");

      await releaseRepoLock(app.db, app.engine, { repo: "owner/repo", runKey: "owner/repo#99" });
      await app.settle();
      assert.ok(takenFlows(app).includes("lock-wait->ensure-base-branch"), "the re-armed wait still resumes on grant");
    } finally {
      await app.stop();
      rmSync(dbDir, { recursive: true, force: true });
    }
  });

  test("DRAIN TIMEOUT (issue #1318): abandoning leaves the queue and records the run abandoned", async () => {
    const { app, dbDir } = await boot();
    try {
      await holdExclusive(app, "owner/repo#99");
      const { processInstanceKey } = await app.engine.createInstance({ processDefinitionId: "feature", variables: featureVars({ lockDrainTimeout: "PT2M" }) });
      const now = new Date().toISOString();
      const runs = app.db.table<{ feature_key: string; status: string; delivery_label: string | null }>("feature_runs", "feature_key");
      await runs.insert({ feature_key: "owner/repo#7", repo: "owner/repo", issue_number: 7, issue_url: "https://github.com/owner/repo/issues/7", base_branch: "main", status: "running", process_key: String(processInstanceKey), created_at: now, updated_at: now } as never);
      await app.settle();
      for (let i = 0; i < 3; i++) await app.advanceTime(61_000);
      await app.settle();
      const open = (await app.engine.searchUserTasks({ processInstanceKey })).filter((t) => t.elementId === "lock-drain-escalation");
      assert.equal(open.length, 1, "the drain timer escalates");
      await app.engine.completeUserTask(open[0].userTaskKey, { resolution: "abandon" });
      await app.settle();
      const flows = takenFlows(app);
      assert.ok(flows.includes("record-feature-lock-abandoned->EndLockAbandoned"), `abandon ends the run (flows: ${flows.join(", ")})`);
      assert.ok(!flows.includes("lock-wait->ensure-base-branch"), "abandon never implements");
      const rows = await app.db.open().query<{ state: string }>(`SELECT state FROM repo_locks WHERE run_key = 'owner/repo#7'`);
      assert.deepEqual(rows.map((r) => r.state), ["released"], "the abandoned run leaves the lock queue");
      const row = await runs.findOne({ feature_key: "owner/repo#7" });
      assert.equal(row?.status, "abandoned");
      assert.equal(row?.delivery_label, "repo lock never drained (abandoned)");
    } finally {
      await app.stop();
      rmSync(dbDir, { recursive: true, force: true });
    }
  });
});
