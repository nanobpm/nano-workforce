import { test } from "node:test";
import { assertEquals, assertRejects } from "#test-assert";
import {
  listingIncomplete,
  type PrWorkflowRun,
  recordTrialMergeAudit,
  resolveTrialMergeAttention,
  shouldRunTrialMerge,
  trialMergeDecision,
  runsForChecks,
  selectTrialRuns,
  trialMergeFromPrRuns,
  trialMergeWaveFromTaskId,
} from "./trialMerge.ts";

test("trialMergeDecision only escalates clean-merge suite failures", () => {
  assertEquals(trialMergeDecision("clean"), "proceed");
  assertEquals(trialMergeDecision("merge-conflict"), "proceed");
  assertEquals(trialMergeDecision("suite-failed"), "escalate");
});

test("trialMergeDecision proceeds only on an inherited-only baseline (issue #129)", () => {
  const d = (failing: unknown[] | undefined, regressed: unknown[] | null, inherited: unknown[], inheritedHeads?: unknown[]) =>
    trialMergeDecision("suite-failed", { failing, regressed, inherited, inheritedHeads });
  assertEquals(d(["build"], [], ["build"], ["o/r#1"]), "proceed");
  assertEquals(d(["build", "test"], ["test"], ["build"], ["o/r#1"]), "escalate");
  // Incomplete coverage: `test` has no baseline.
  assertEquals(d(["build", "test"], [], ["build"], ["o/r#1"]), "escalate");
  assertEquals(d(["build", "test"], [], ["build", "test"], ["o/r#1", "o/r#2"]), "proceed");
  // Check names containing colons (and the old `: ` separator) are matched whole and exactly.
  assertEquals(d(["test:conformance"], [], ["test:conformance"], ["o/r#1"]), "proceed");
  assertEquals(d(["test"], [], ["test:conformance"], ["o/r#1"]), "escalate");
  assertEquals(d(["test"], [], ["test: integration"], ["o/r#1"]), "escalate");
  assertEquals(d(["test", "test: integration"], [], ["test: integration"], ["o/r#1"]), "escalate");
  assertEquals(d(["test: integration"], [], ["test: integration"], ["o/r#1"]), "proceed");
  // The legacy `<check>: <heads>` string is not an exact check name, so it never covers.
  assertEquals(d(["test"], [], ["test: integration: red on o/r#1 alone"], ["o/r#1"]), "escalate");
  // Malformed or misaligned attribution: missing, blank, wrong length, not a string.
  assertEquals(d(["build"], [], ["build"]), "escalate");
  assertEquals(d(["build"], [], ["build"], [""]), "escalate");
  assertEquals(d(["build"], [], ["build"], []), "escalate");
  assertEquals(d(["build"], [], ["build"], [7]), "escalate");
  assertEquals(d(["build"], [], [""], ["o/r#1"]), "escalate");
  assertEquals(d(["build"], [], [42], ["o/r#1"]), "escalate");
  // Missing or empty failing list, or absent regressed.
  assertEquals(d([], [], ["build"], ["o/r#1"]), "escalate");
  assertEquals(d(undefined, [], ["build"], ["o/r#1"]), "escalate");
  assertEquals(d(["build"], null, ["build"], ["o/r#1"]), "escalate");
  assertEquals(d(["build"], [], [], []), "escalate");
  assertEquals(trialMergeDecision("suite-failed", null), "escalate");
  assertEquals(trialMergeDecision("clean", { regressed: ["x"] }), "proceed");
});

test("shouldRunTrialMerge skips lone heads and mergify queues", () => {
  assertEquals(shouldRunTrialMerge(0, { land: { method: "gh-merge" } }), false);
  assertEquals(shouldRunTrialMerge(1, { land: { method: "gh-merge" } }), false);
  assertEquals(shouldRunTrialMerge(2, { land: { method: "mergify-queue" } }), false);
  assertEquals(shouldRunTrialMerge(2, { land: { method: "gh-merge" } }), true);
});

// In-memory `plan_trial_merges` table backing the audit-resolution tests.
function memData() {
  const rows: any[] = [];
  let nextId = 1;
  const table = {
    async insert(row: any) {
      const r = { id: nextId++, ...row };
      rows.push(r);
      return r.id;
    },
    async find(where: any = {}) {
      return rows.filter((r) => Object.entries(where).every(([k, v]) => r[k] === v)).map((r) => ({ ...r }));
    },
    async update(id: any, patch: any) {
      const r = rows.find((x) => x.id === id);
      if (r) Object.assign(r, patch);
    },
  };
  const data = { table: () => table } as any;
  return { data, rows, table };
}

test("recordTrialMergeAudit supersedes prior rows for the same wave", async () => {
  const { data, rows } = memData();
  // Wave 1 fails, then re-runs clean; wave 2 is independent.
  const first = await recordTrialMergeAudit(data, { planKey: "o/r#1", wave: 1, result: "suite-failed" });
  await recordTrialMergeAudit(data, { planKey: "o/r#1", wave: 2, result: "suite-failed" });
  const rerun = await recordTrialMergeAudit(data, { planKey: "o/r#1", wave: 1, result: "clean" });

  const byId = (id: number) => rows.find((r) => r.id === id);
  assertEquals(byId(first).resolved, 1, "the superseded wave-1 red row is resolved");
  assertEquals(byId(rerun).resolved, 0, "the fresh wave-1 row stays unresolved");
  // The unrelated wave-2 row is untouched (still needs attention).
  assertEquals(rows.filter((r) => r.wave === 2)[0].resolved, 0);
});

test("recordTrialMergeAudit updates a re-reporting job in place without superseding", async () => {
  const { data, rows } = memData();
  const id = await recordTrialMergeAudit(data, { planKey: "o/r#1", wave: 1, result: "suite-failed", jobKey: "j1" });
  const again = await recordTrialMergeAudit(data, { planKey: "o/r#1", wave: 1, result: "clean", jobKey: "j1" });
  assertEquals(again, id, "the same job_key updates its row in place");
  assertEquals(rows.length, 1, "no duplicate/supersede row is created");
  assertEquals(rows[0].result, "clean");
  assertEquals(rows[0].resolved, 0);
});

test("recordTrialMergeAudit keeps the wave flagged if the superseding insert fails", async () => {
  const { data, rows, table } = memData();
  await recordTrialMergeAudit(data, { planKey: "o/r#1", wave: 1, result: "suite-failed" });
  // Simulate a crash/failure on the superseding insert. The new row must be
  // inserted BEFORE prior rows are resolved, so a failure here must not leave
  // the wave with zero unresolved rows (which would silently clear "Needs
  // attention").
  table.insert = async () => {
    throw new Error("insert failed");
  };
  await assertRejects(() => recordTrialMergeAudit(data, { planKey: "o/r#1", wave: 1, result: "clean" }));
  const unresolved = rows.filter((r) => r.wave === 1 && r.resolved !== 1);
  assertEquals(unresolved.length, 1, "the wave still has an unresolved row after the failed insert");
});

test("resolveTrialMergeAttention clears every unresolved row for the wave", async () => {
  const { data, rows } = memData();
  await recordTrialMergeAudit(data, { planKey: "o/r#1", wave: 1, result: "suite-failed" });
  await recordTrialMergeAudit(data, { planKey: "o/r#1", wave: 3, result: "suite-failed" });
  const cleared = await resolveTrialMergeAttention(data, "o/r#1", 1);
  assertEquals(cleared, 1);
  assertEquals(rows.filter((r) => r.wave === 1)[0].resolved, 1);
  assertEquals(rows.filter((r) => r.wave === 3)[0].resolved, 0, "another wave is untouched");
  // Idempotent: a second call resolves nothing new.
  assertEquals(await resolveTrialMergeAttention(data, "o/r#1", 1), 0);
});

test("trialMergeWaveFromTaskId parses only trial-merge task ids", () => {
  assertEquals(trialMergeWaveFromTaskId("trial-merge-wave-2"), 2);
  assertEquals(trialMergeWaveFromTaskId("trial-merge-wave-0"), 0);
  assertEquals(trialMergeWaveFromTaskId("some-feature-task"), null);
  assertEquals(trialMergeWaveFromTaskId("trial-merge-wave-x"), null);
  // Empty suffix must not silently map to wave 0 (Number("") === 0).
  assertEquals(trialMergeWaveFromTaskId("trial-merge-wave-"), null);
  // Non-integer / signed / whitespace suffixes are rejected.
  assertEquals(trialMergeWaveFromTaskId("trial-merge-wave-1.5"), null);
  assertEquals(trialMergeWaveFromTaskId("trial-merge-wave-+2"), null);
  assertEquals(trialMergeWaveFromTaskId("trial-merge-wave-12"), 12);
});

test("trialMergeFromPrRuns: PR-alone evidence decides only from runs fresher than the base tip (#1474)", () => {
  const tip = "2026-12-18T10:00:00Z";
  const job = (name: string, conclusion: string | null, at: string, status = "completed", workflowId = "ci") => ({ name, workflowId, status, conclusion, runCreatedAt: at });
  const base = { checks: [{ name: "test", workflowId: "ci" }], mergeable: true, baseTipAt: tip };
  assertEquals(trialMergeFromPrRuns({ ...base, mergeable: false, jobs: [] }), "merge-conflict");
  assertEquals(trialMergeFromPrRuns({ ...base, jobs: [job("test", "success", "2026-12-18T10:05:00Z")] }), "clean");
  assertEquals(trialMergeFromPrRuns({ ...base, jobs: [job("test", "failure", "2026-12-18T10:05:00Z")] }), "suite-failed");
  assertEquals(trialMergeFromPrRuns({ ...base, jobs: [job("test", "timed_out", "2026-12-18T10:05:00Z")] }), "suite-failed");
  // Stale evidence (run predates the base tip) never decides.
  assertEquals(trialMergeFromPrRuns({ ...base, jobs: [job("test", "success", "2026-12-18T09:00:00Z")] }), null);
  // Latest fresh run wins; a still-running one gives no verdict.
  assertEquals(
    trialMergeFromPrRuns({ ...base, jobs: [job("test", "failure", "2026-12-18T10:05:00Z"), job("test", "success", "2026-12-18T10:09:00Z")] }),
    "clean",
  );
  assertEquals(trialMergeFromPrRuns({ ...base, jobs: [job("test", null, "2026-12-18T10:09:00Z", "in_progress")] }), null);
  // Evidence must come from the FAILING workflow: an unrelated workflow's same-named green job is no evidence (PR #1541 review).
  const wfA = { ...base, checks: [{ name: "test", workflowId: "wf-a" }] };
  assertEquals(trialMergeFromPrRuns({ ...wfA, jobs: [job("test", "success", "2026-12-18T10:06:00Z", "completed", "wf-b")] }), null);
  assertEquals(
    trialMergeFromPrRuns({ ...wfA, jobs: [job("test", "failure", "2026-12-18T10:05:00Z", "completed", "wf-a"), job("test", "success", "2026-12-18T10:06:00Z", "completed", "wf-b")] }),
    "suite-failed",
  );
  assertEquals(
    trialMergeFromPrRuns({ ...wfA, jobs: [job("test", "success", "2026-12-18T10:05:00Z", "completed", "wf-a"), job("test", "failure", "2026-12-18T10:06:00Z", "completed", "wf-b")] }),
    "clean",
  );
  // A failure whose workflow is unknown can never be cleared.
  assertEquals(trialMergeFromPrRuns({ ...base, checks: [{ name: "test", workflowId: null }], jobs: [job("test", "success", "2026-12-18T10:05:00Z")] }), null);
  // Two same-named jobs in ONE run share its timestamp: both are gates, a red second job fails.
  assertEquals(
    trialMergeFromPrRuns({ ...base, jobs: [job("test", "success", "2026-12-18T10:05:00Z"), job("test", "failure", "2026-12-18T10:05:00Z")] }),
    "suite-failed",
  );
  // A selected run still queued (no jobs listed yet) withholds the verdict even if another workflow is green.
  assertEquals(trialMergeFromPrRuns({ ...base, incompleteRuns: 1, jobs: [job("test", "success", "2026-12-18T10:05:00Z")] }), null);
  // Every named check needs fresh evidence.
  assertEquals(trialMergeFromPrRuns({ ...base, checks: [{ name: "test", workflowId: "ci" }, { name: "lint", workflowId: "ci" }], jobs: [job("test", "success", "2026-12-18T10:05:00Z")] }), null);
  assertEquals(trialMergeFromPrRuns({ ...base, baseTipAt: null, jobs: [job("test", "success", "2026-12-18T10:05:00Z")] }), null);
});

test("selectTrialRuns: only this PR's runs at the current head+base, latest per workflow (#1474)", () => {
  const pr = (number: number, headSha: string | null = "h", baseSha: string | null = "b") => [{ number, headSha, baseSha }];
  const run = (id: string, workflowId: string, createdAt: string, pullRequests: PrWorkflowRun["pullRequests"]): PrWorkflowRun => ({ id, workflowId, createdAt, pullRequests });
  // Another PR sharing the head SHA is no evidence; unassociated runs are no evidence.
  assertEquals(selectTrialRuns([run("1", "w", "2026-01-01T00:00:00Z", pr(2)), run("2", "w", "2026-01-01T00:00:00Z", [])], 1, "h", "b"), []);
  // A run against an older base (or another head) is stale; an unknown base yields nothing.
  assertEquals(selectTrialRuns([run("1", "w", "2026-01-01T00:00:00Z", pr(1, "h", "old"))], 1, "h", "b"), []);
  assertEquals(selectTrialRuns([run("1", "w", "2026-01-01T00:00:00Z", pr(1, "x", "b"))], 1, "h", "b"), []);
  assertEquals(selectTrialRuns([run("1", "w", "2026-01-01T00:00:00Z", pr(1))], 1, "h", null), []);
  // A newer (possibly still-queued) run supersedes an older green run of the same workflow.
  const picked = selectTrialRuns(
    [run("old", "w", "2026-01-01T00:00:00Z", pr(1)), run("new", "w", "2026-01-02T00:00:00Z", pr(1)), run("other", "v", "2026-01-01T00:00:00Z", pr(1))],
    1,
    "h",
    "b",
  );
  assertEquals(picked.map((r) => r.id).sort(), ["new", "other"]);
});

test("listingIncomplete: a truncated or count-less page is not complete evidence (#1474)", () => {
  assertEquals(listingIncomplete({ total_count: 101, jobs: new Array(100).fill({}) }, "jobs"), true);
  assertEquals(listingIncomplete({ total_count: 150, workflow_runs: new Array(100).fill({}) }, "workflow_runs"), true);
  assertEquals(listingIncomplete({ jobs: [] }, "jobs"), true);
  assertEquals(listingIncomplete({ total_count: 1 }, "jobs"), true);
  assertEquals(listingIncomplete({ total_count: 2, jobs: [{}, {}] }, "jobs"), false);
  assertEquals(listingIncomplete({ total_count: 0, workflow_runs: [] }, "workflow_runs"), false);
});

test("runsForChecks: an unrelated unfinished workflow never withholds the verdict (#1474 review)", () => {
  const r = (id: string, workflowId: string, status: string) => ({ id, workflowId, createdAt: "2026-01-01T00:00:00Z", status, pullRequests: [] });
  const kept = runsForChecks([r("1", "ci", "completed"), r("2", "other", "queued")], [{ name: "test", workflowId: "ci" }]);
  assertEquals(kept.map((x) => x.id), ["1"]);
  assertEquals(runsForChecks([r("1", "ci", "queued")], [{ name: "test", workflowId: null }]), []);
});

test("trial-merge prompt: the per-head baseline is pinned to the trial's exact base SHA, never stale CI", async () => {
  const { readFileSync } = await import("node:fs");
  const prompt = readFileSync(new URL("../resources/prompts/trial-merge.md", import.meta.url), "utf8");
  assertEquals(prompt.includes("**exact base SHA of this trial**"), true);
  assertEquals(prompt.includes("PR CI from an older base is **stale** and is never a baseline"), true);
  assertEquals(prompt.includes("on the trial's exact base SHA (stale or missing\n   evidence and no isolated run), put it in `regressed`"), true);
});

// Issue #1997: heads with a red required check stay out of the D3 trial merge.
import type { PrState as RedPrState } from "./github.ts";
import { DEFAULT_MERGE_PROTOCOL as RED_DEFAULT_PROTOCOL } from "./mergeProtocol.ts";
import { headHasRedRequiredChecks } from "./github.ts";
import { partitionTrialHeads } from "./trialMerge.ts";

function redHeadState(over: Partial<RedPrState> = {}): RedPrState {
  return {
    merged: false,
    state: "open",
    mergeStateStatus: "CLEAN",
    failingChecks: 0,
    failingCheckNames: [],
    totalChecks: 1,
    presentCheckNames: ["build"],
    pendingCheckNames: [],
    checkGateConclusions: { build: ["SUCCESS"] },
    isDraft: false,
    headRefOid: "h1",
    ...over,
  };
}

const buildRequired = { ...RED_DEFAULT_PROTOCOL, requiredChecks: [{ name: "build", acceptedConclusions: ["SUCCESS"] }] };

test("headHasRedRequiredChecks: a red declared-required check is red, even on a draft", () => {
  const red = redHeadState({ isDraft: true, mergeStateStatus: "UNSTABLE", failingChecks: 1, failingCheckNames: ["build"], checkGateConclusions: { build: ["FAILURE"] } });
  assertEquals(headHasRedRequiredChecks(red, buildRequired), true);
});

test("headHasRedRequiredChecks: a GitHub BLOCKED caused by a failing check is red", () => {
  assertEquals(headHasRedRequiredChecks(redHeadState({ mergeStateStatus: "BLOCKED", failingChecks: 1, failingCheckNames: ["lint"] })), true);
});

test("headHasRedRequiredChecks: green, pending and non-required red heads are not red", () => {
  assertEquals(headHasRedRequiredChecks(redHeadState(), buildRequired), false);
  assertEquals(headHasRedRequiredChecks(redHeadState({ pendingCheckNames: ["build"], checkGateConclusions: { build: [""] } }), buildRequired), false);
  assertEquals(headHasRedRequiredChecks(redHeadState({ mergeStateStatus: "UNSTABLE", failingChecks: 1, failingCheckNames: ["optional"] }), buildRequired), false);
});

test("partitionTrialHeads: red heads are excluded; unreadable heads stay in the trial", async () => {
  const heads = [1, 2, 3, 4].map((n) => ({ repo: "o/r", prNumber: n }));
  const verdict: Record<number, boolean | null | "throw"> = { 1: false, 2: true, 3: null, 4: "throw" };
  const { trial, red } = await partitionTrialHeads(heads, (h) => {
    const v = verdict[Number(h.prNumber)];
    return v === "throw" ? Promise.reject(new Error("boom")) : Promise.resolve(v ?? null);
  });
  assertEquals(trial.map((h) => h.prNumber), [1, 3, 4]);
  assertEquals(red.map((h) => h.prNumber), [2]);
});
