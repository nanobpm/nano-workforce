// End-to-end proof of the cross-instance issue claim in the REAL feature.bpmn (issue #1349): boots the
// whole app against the WASM engine + virtual clock with the real `pr.issue-claim` /
// `pr.issue-claim-release` workers over a stubbed GitHub (e2e/support/github-admit.ts). Issue
// assignment is the distributed lock: an unassigned issue is assigned to the nwf login before any
// agent work; one assigned only to another login escalates with the lock warning (take over / wait /
// cancel) and implements nothing; a run that ends without closing the issue removes ONLY the
// assignment it added.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type TestApp } from "@nanobpm/urban-testkit";
import { bootPreMigrated } from "#test-boot";
import { resetViewerLoginCache } from "../app/issueClaim.ts";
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

function featureVars(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    featureKey: "owner/repo#7",
    repo: "owner/repo",
    issue: "owner/repo#7",
    issueNumber: 7,
    issueUrl: "https://github.com/owner/repo/issues/7",
    task: { id: "issue-7", title: "owner/repo#7", prompt: "Implement the GitHub issue owner/repo#7 end to end." },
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

const IMPLEMENTING = "record-feature-implementing->implement";

describe("feature.bpmn issue claim (issue #1349)", () => {
  let state: AdmitGithubState;
  let restore: (() => void) | undefined;
  let app: TestApp;
  let dbDir: string;

  beforeEach(async () => {
    state = admitGithubState("owner/repo", "main");
    state.viewerLogin = US;
    resetViewerLoginCache();
    restore = installAdmitGithub(state);
    dbDir = mkdtempSync(join(tmpdir(), "nwf-feature-claim-"));
    app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dbDir, "app.db")}` } });
  });
  afterEach(async () => {
    await app.stop();
    rmSync(dbDir, { recursive: true, force: true });
    restore?.();
    resetViewerLoginCache();
  });
  after(() => resetViewerLoginCache());

  async function start(overrides: Record<string, unknown> = {}): Promise<string> {
    const { processInstanceKey } = await app.engine.createInstance({ processDefinitionId: "feature", variables: featureVars(overrides) });
    await app.settle();
    return String(processInstanceKey);
  }

  async function openClaimTasks(processInstanceKey: string) {
    return (await app.engine.searchUserTasks({ processInstanceKey, state: "CREATED" })).filter((t) => t.elementId === "issue-claim-escalation");
  }

  test("an unassigned issue is assigned to the nwf login before any agent work", async () => {
    await start();
    assert.deepEqual(state.assignees.get(7), [US]);
    const flows = takenFlows(app);
    assert.ok(flows.includes("gw-claim->gw-lock-join"), `the claim passes (flows: ${flows.join(", ")})`);
    assert.ok(flows.includes(IMPLEMENTING), "the claimed run implements");
  });

  test("an issue already assigned to us continues (idempotent) without a second assignment", async () => {
    state.assignees.set(7, [US]);
    await start();
    assert.deepEqual(state.assignees.get(7), [US]);
    assert.ok(takenFlows(app).includes(IMPLEMENTING));
  });

  test("an issue assigned only to another login escalates with the lock warning and creates no agent work", async () => {
    state.assignees.set(7, [OTHER]);
    const pik = await start();
    assert.equal((await openClaimTasks(pik)).length, 1, `lock warning raised (flows: ${takenFlows(app).join(", ")})`);
    assert.ok(!takenFlows(app).includes(IMPLEMENTING), "a claimed-elsewhere run never implements");
    assert.ok(!takenFlows(app).includes("gw-claim->gw-lock-join"), "nor takes the repo lock");
    assert.deepEqual(state.assignees.get(7), [OTHER], "the other login's assignment is untouched");
  });

  test("take over: adds us beside the other login and continues", async () => {
    state.assignees.set(7, [OTHER]);
    const pik = await start();
    const [task] = await openClaimTasks(pik);
    await app.engine.completeUserTask(task.userTaskKey, { resolution: "takeover" });
    await app.settle();
    assert.deepEqual(state.assignees.get(7), [OTHER, US]);
    assert.ok(takenFlows(app).includes(IMPLEMENTING), `take over continues (flows: ${takenFlows(app).join(", ")})`);
  });

  test("wait: continues once the issue is unassigned", async () => {
    state.assignees.set(7, [OTHER]);
    const pik = await start();
    const [task] = await openClaimTasks(pik);
    await app.engine.completeUserTask(task.userTaskKey, { resolution: "wait" });
    await app.settle();
    await app.advanceTime(5 * 60_000 + 1_000);
    assert.ok(!takenFlows(app).includes(IMPLEMENTING), "still held → keeps waiting");
    state.assignees.set(7, []);
    await app.advanceTime(5 * 60_000 + 1_000);
    await app.settle();
    assert.ok(takenFlows(app).includes("claim-wait->gw-lock-join"), `the wait ends on release (flows: ${takenFlows(app).join(", ")})`);
    assert.deepEqual(state.assignees.get(7), [US], "the released issue is claimed by us");
    assert.ok(takenFlows(app).includes(IMPLEMENTING));
  });

  test("wait: re-escalates when the claim-wait timer runs out", async () => {
    state.assignees.set(7, [OTHER]);
    const pik = await start({ claimWaitTimeout: "PT12M" });
    const [task] = await openClaimTasks(pik);
    await app.engine.completeUserTask(task.userTaskKey, { resolution: "wait" });
    await app.settle();
    for (let i = 0; i < 3; i++) await app.advanceTime(5 * 60_000 + 1_000);
    await app.settle();
    assert.ok(takenFlows(app).includes("be_claim_wait->issue-claim-escalation"), `the timer re-escalates (flows: ${takenFlows(app).join(", ")})`);
    assert.equal((await openClaimTasks(pik)).length, 1);
    assert.ok(!takenFlows(app).includes(IMPLEMENTING));
  });

  test("cancel: ends the run recorded as cancelled, never touching the other login", async () => {
    state.assignees.set(7, [OTHER]);
    const pik = await start();
    const now = new Date().toISOString();
    const runs = app.db.table<{ feature_key: string; status: string; delivery_label: string | null }>("feature_runs", "feature_key");
    await runs.insert({ feature_key: "owner/repo#7", repo: "owner/repo", issue_number: 7, issue_url: "https://github.com/owner/repo/issues/7", base_branch: "main", status: "running", process_key: pik, created_at: now, updated_at: now } as never);
    const [task] = await openClaimTasks(pik);
    await app.engine.completeUserTask(task.userTaskKey, { resolution: "cancel" });
    await app.settle();
    assert.ok(takenFlows(app).includes("record-feature-claim-cancelled->EndClaimCancelled"));
    assert.ok(!takenFlows(app).includes(IMPLEMENTING));
    const row = await runs.findOne({ feature_key: "owner/repo#7" });
    assert.equal(row?.status, "abandoned");
    assert.equal(row?.delivery_label, "issue claimed elsewhere (cancelled)");
    assert.deepEqual(state.assignees.get(7), [OTHER]);
  });

  async function abandonAtLockDrain(pik: string): Promise<void> {
    for (let i = 0; i < 3; i++) await app.advanceTime(61_000);
    await app.settle();
    const open = (await app.engine.searchUserTasks({ processInstanceKey: pik })).filter((t) => t.elementId === "lock-drain-escalation");
    assert.equal(open.length, 1, "the lock drain escalates");
    await app.engine.completeUserTask(open[0].userTaskKey, { resolution: "abandon" });
    await app.settle();
    assert.ok(takenFlows(app).includes("gw-lock-drain->issue-claim-release-abandoned"));
  }

  async function holdExclusive(runKey: string): Promise<void> {
    await app.db.open().exec(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at) VALUES ('owner/repo', ?, 'exclusive', 'held', 't0', 't0')`, [runKey]);
  }

  test("release on abandon removes the assignment nwf added", async () => {
    await holdExclusive("owner/repo#99");
    const pik = await start({ lockDrainTimeout: "PT2M" });
    assert.deepEqual(state.assignees.get(7), [US]);
    await abandonAtLockDrain(pik);
    assert.deepEqual(state.assignees.get(7), [], "our own claim is dropped");
  });

  test("release on abandon never removes an assignment nwf did not add", async () => {
    state.assignees.set(7, [US]); // assigned by hand before the run started: not ours to remove
    await holdExclusive("owner/repo#99");
    const pik = await start({ lockDrainTimeout: "PT2M" });
    await abandonAtLockDrain(pik);
    assert.deepEqual(state.assignees.get(7), [US]);
  });

  test("release after a take-over removes only our login, keeping the other user's", async () => {
    state.assignees.set(7, [OTHER]);
    await holdExclusive("owner/repo#99");
    const pik = await start({ lockDrainTimeout: "PT2M" });
    const [task] = await openClaimTasks(pik);
    await app.engine.completeUserTask(task.userTaskKey, { resolution: "takeover" });
    await app.settle();
    assert.deepEqual(state.assignees.get(7), [OTHER, US]);
    await abandonAtLockDrain(pik);
    assert.deepEqual(state.assignees.get(7), [OTHER]);
  });

  test("an unresolvable viewer login fails open (the run continues, nothing assigned)", async () => {
    state.viewerLogin = undefined;
    await start();
    assert.equal(state.assignees.get(7), undefined);
    assert.ok(takenFlows(app).includes(IMPLEMENTING));
  });
});
