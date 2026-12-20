// Issue #1667: the PR-target claim at the convergence entry — the PR's own assignees AND its closing
// issues are checked, claim-first, through the same `pr.issue-claim` step.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runClaim } from "../workers/issue-claim/worker.ts";
import { parseClosingIssues } from "./github.ts";
import type { ClaimIo } from "./issueClaim.ts";

function prIo(lists: Record<number, string[]>, closing: { repo: string; number: number }[] | null = []): ClaimIo & { lists: Record<number, string[]>; writes: string[] } {
  const io = {
    lists,
    writes: [] as string[],
    async viewerLogin() {
      return "nwf";
    },
    async assignees(_r: string, n: number) {
      return [...(io.lists[n] ?? [])];
    },
    async addAssignee(_r: string, n: number, login: string) {
      io.writes.push(`add:${n}:${login}`);
      io.lists[n] = [...(io.lists[n] ?? []), login];
      return true;
    },
    async removeAssignee(_r: string, n: number, login: string) {
      io.writes.push(`remove:${n}:${login}`);
      io.lists[n] = (io.lists[n] ?? []).filter((a) => a !== login);
      return true;
    },
    async closingIssues() {
      return closing;
    },
  };
  return io;
}

test("#1667 an unassigned PR is assigned to the nwf login (the PR number, never the closing issue)", async () => {
  const io = prIo({ 7: [], 3: [] }, [{ repo: "o/r", number: 3 }]);
  const out = await runClaim(io, { repo: "o/r", claimTarget: "pr", prNumber: 7, prKey: "o/r#7" });
  assert.deepEqual(out, { claimOutcome: "claimed", claimHolders: "", issueClaimedByUs: true, claimTakeover: false });
  assert.deepEqual(io.writes, ["add:7:nwf"]);
});

test("#1667 a PR assigned only to another login is held even when its closing issue is unassigned", async () => {
  const io = prIo({ 7: ["alice"], 3: [] }, [{ repo: "o/r", number: 3 }]);
  const out = await runClaim(io, { repo: "o/r", claimTarget: "pr", prNumber: 7, prKey: "o/r#7" });
  assert.equal(out.claimOutcome, "held");
  assert.equal(out.claimHolders, "@alice");
  assert.deepEqual(io.writes, []);
});

test("#1667 a closing issue held by another login holds the PR before anything is written; take-over claims the PR only", async () => {
  const io = prIo({ 7: [], 3: ["bob"] }, [{ repo: "o/r", number: 3 }]);
  const held = await runClaim(io, { repo: "o/r", claimTarget: "pr", prNumber: 7, prKey: "o/r#7" });
  assert.equal(held.claimOutcome, "held");
  assert.equal(held.claimHolders, "@bob");
  assert.deepEqual(io.writes, []);
  const taken = await runClaim(io, { repo: "o/r", claimTarget: "pr", prNumber: 7, prKey: "o/r#7", claimTakeover: true });
  assert.equal(taken.claimOutcome, "claimed");
  assert.deepEqual(io.writes, ["add:7:nwf"]);
  assert.deepEqual(io.lists[3], ["bob"], "a closing issue is never written");
});

test("#1667 a closing issue we hold (the feature run's own claim) does not block; an unreadable list is not a hold", async () => {
  assert.equal((await runClaim(prIo({ 7: [], 3: ["nwf"] }, [{ repo: "o/r", number: 3 }]), { repo: "o/r", claimTarget: "pr", prNumber: 7, prKey: "o/r#7" })).claimOutcome, "claimed");
  assert.equal((await runClaim(prIo({ 7: ["nwf"] }, null), { repo: "o/r", claimTarget: "pr", prNumber: 7, prKey: "o/r#7" })).claimOutcome, "ours");
  assert.equal((await runClaim(prIo({}), { repo: "o/r", claimTarget: "pr", prNumber: 0 })).claimOutcome, "unknown");
});

test("#1667 parseClosingIssues reads closingIssuesReferences and rejects a malformed payload", () => {
  const res = { data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [{ number: 3, repository: { nameWithOwner: "o/r" } }, { bad: 1 }] } } } } };
  assert.deepEqual(parseClosingIssues(res), [{ repo: "o/r", number: 3 }]);
  assert.equal(parseClosingIssues({ data: null }), null);
});

test("#1667 convergence-loop.bpmn: the PR claim precedes the repo lock and every escalation answer is routed", async () => {
  const { readFileSync } = await import("node:fs");
  const xml = readFileSync(new URL("../resources/processes/convergence-loop.bpmn", import.meta.url), "utf8");
  const flows = [...xml.matchAll(/<bpmn:sequenceFlow id="[^"]+"[^>]*sourceRef="([^"]+)" targetRef="([^"]+)"/g)].map((m) => `${m[1]}->${m[2]}`);
  for (const f of [
    "Start->pr-claim",
    "pr-claim->gw-pr-claim",
    "gw-pr-claim->gw-lock-join",
    "gw-pr-claim->issue-claim-escalation",
    "gw-pr-claim-resolution->pr-claim",
    "gw-pr-claim-resolution->pr-claim-wait",
    "gw-pr-claim-resolution->record-pr-claim-cancelled",
    "be_pr_claim_wait->issue-claim-escalation",
    "pr-claim-wait->gw-lock-join",
  ]) {
    assert.ok(flows.includes(f), `missing flow ${f}`);
  }
  assert.ok(!flows.includes("Start->gw-lock-join"), "the repo lock is never taken before the PR claim");
});

test("#1667 engine: a held PR parks on the lock warning before the repo lock or any round", async () => {
  const { readFileSync } = await import("node:fs");
  const { createWasmEngineClient } = await import("@nanobpm/urban-testkit");
  const engine = await createWasmEngineClient();
  try {
    await engine.deployResources([{ name: "convergence-loop.bpmn", content: readFileSync("resources/processes/convergence-loop.bpmn", "utf8"), contentType: "text/xml" }]);
    const calls: Record<string, number> = { "pr.issue-claim": 0, "lock.acquire": 0, "senior:pr-review": 0 };
    const seen: Record<string, unknown>[] = [];
    await engine.registerWorker("pr.issue-claim", (job) => {
      calls["pr.issue-claim"]++;
      seen.push((job as { variables: Record<string, unknown> }).variables);
      return { claimOutcome: "held", claimHolders: "@alice", issueClaimedByUs: false, claimTakeover: false };
    });
    await engine.registerWorker("lock.acquire", () => (calls["lock.acquire"]++, { lockGranted: true }));
    await engine.registerWorker("senior:pr-review", () => (calls["senior:pr-review"]++, { status: "converged", summary: "" }));
    await engine.createInstance({
      processDefinitionId: "convergence-loop",
      awaitCompletion: false,
      variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1, prUrl: "u", round: 1, maxRounds: 20, reviewWaitTimeout: "PT30M" },
    });
    assert.equal(calls["pr.issue-claim"], 1);
    assert.equal(seen[0]?.claimTarget, "pr", "the claim step targets the PR");
    assert.equal(calls["lock.acquire"], 0, "no repo lock while the PR is held elsewhere");
    assert.equal(calls["senior:pr-review"], 0);
    const stats = (engine.snapshot() as { elementStats?: { elementId: string; active: number }[] }).elementStats ?? [];
    assert.equal(stats.find((s) => s.elementId === "issue-claim-escalation")?.active, 1, "parked on the lock warning");
  } finally {
    await engine.close();
  }
});

test("#1667 claimTargetState: a merged PR keeps its assignment, an unmerged (open or closed) PR releases it", async () => {
  const { claimTargetState } = await import("./github.ts");
  assert.equal(claimTargetState({ state: "closed", pull_request: { merged_at: "2026-12-01T00:00:00Z" } }), "closed");
  assert.equal(claimTargetState({ state: "closed", pull_request: { merged_at: null } }), "open");
  assert.equal(claimTargetState({ state: "open", pull_request: {} }), "open");
  assert.equal(claimTargetState({ state: "closed" }), "closed", "a plain issue keeps the issue semantics");
  assert.equal(claimTargetState({}), null);
});

test("#1667 record-pr-abandoned: the claim-cancel edge records its own outcome", async () => {
  const { abandonOutcome, PR_CLAIM_CANCELLED_OUTCOME, PR_LOCK_ABANDONED_OUTCOME } = await import("../workers/record-pr-abandoned/worker.ts");
  assert.equal(abandonOutcome("claim"), PR_CLAIM_CANCELLED_OUTCOME);
  assert.equal(abandonOutcome(undefined), PR_LOCK_ABANDONED_OUTCOME);
});
