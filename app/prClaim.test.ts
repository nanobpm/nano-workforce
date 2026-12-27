// Issue #1667: the PR-target claim at the convergence entry — the PR's own assignees AND its closing
// issues are checked, claim-first, through the same `pr.issue-claim` step.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runClaim } from "../workers/issue-claim/worker.ts";
import { collectClosingIssues, parseClosingIssues, parseClosingIssuesPage } from "./github.ts";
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
  assert.deepEqual(out, { claimOutcome: "claimed", claimHolders: "", issueClaimedByUs: true, claimTakeover: false, claimBlocker: "" });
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

test("#1667 a hold caused by a closing issue names that issue as the blocker; a PR-level hold carries none", async () => {
  const viaIssue = await runClaim(prIo({ 7: [], 3: ["bob"] }, [{ repo: "o/r", number: 3 }]), { repo: "o/r", claimTarget: "pr", prNumber: 7, prKey: "o/r#7" });
  assert.equal(viaIssue.claimBlocker, "o/r#3");
  const { issueClaimEscalationQuestion } = await import("./userTasks.ts");
  const q = issueClaimEscalationQuestion("o/r#7", viaIssue.claimHolders, "1", viaIssue.claimBlocker);
  assert.match(q, /o\/r#7 closes o\/r#3, which is assigned to @bob/);
  const direct = await runClaim(prIo({ 7: ["alice"] }), { repo: "o/r", claimTarget: "pr", prNumber: 7, prKey: "o/r#7" });
  assert.equal(direct.claimBlocker, "");
  assert.match(issueClaimEscalationQuestion("o/r#7", direct.claimHolders, "1", direct.claimBlocker), /o\/r#7 is assigned to @alice/);
});

test("#1667 a stale convergence job (replaced instance) never assigns the PR: the ledger fences on pull_requests.process_key", async () => {
  const { dbClaimLedger } = await import("./issueClaimStore.ts");
  const rows: Record<string, { process_key: string | null } | undefined> = { "o/r#7": { process_key: "200" } };
  // biome-ignore lint/suspicious/noExplicitAny: minimal DataLayer double — routes the two run lookups
  const data: any = {
    open: () => ({
      query: async (sql: string, params: unknown[]) => {
        if (sql.includes("feature_runs")) return [];
        if (sql.includes("pull_requests")) {
          const r = rows[String(params[0])];
          return r ? [r] : [];
        }
        return [];
      },
      exec: async () => undefined,
      run: async () => undefined,
    }),
  };
  const ledger = dbClaimLedger(data);
  assert.deepEqual(await ledger.currentRun?.("o/r#7"), { launch: null, instance: "200" });
  assert.equal(await ledger.currentInstance?.("o/r#7"), "200");
  const io = prIo({ 7: [] });
  const fast = { attempts: 2, delayMs: 1 };
  await assert.rejects(runClaim(io, { repo: "o/r", claimTarget: "pr", prNumber: 7, prKey: "o/r#7" }, ledger, "100", fast), /bound to instance 200/);
  assert.deepEqual(io.writes, [], "a stale job never assigns the PR");
  // Launch/publication handshake (PR #1778 review): a replacement instance (300) that reaches its claim
  // before submitPr publishes its process_key waits for the binding, then claims instead of `unknown`.
  setTimeout(() => {
    rows["o/r#7"] = { process_key: "300" };
  }, 5);
  const replacement = await runClaim(io, { repo: "o/r", claimTarget: "pr", prNumber: 7, prKey: "o/r#7" }, ledger, "300", { attempts: 50, delayMs: 2 });
  assert.equal(replacement.claimOutcome, "claimed");
  assert.deepEqual(io.writes, ["add:7:nwf"]);
});

/** Boot the real convergence-loop on the WASM engine with a scripted claim step; park it on the
 *  lock warning (the first claim answers `held`), and return handles to drive the escalation. */
async function bootHeldLoop(claimAnswers: string[], extraVars: Record<string, unknown> = {}) {
  const { readFileSync } = await import("node:fs");
  const { createWasmEngineClient } = await import("@nanobpm/urban-testkit");
  const engine = await createWasmEngineClient();
  await engine.deployResources([{ name: "convergence-loop.bpmn", content: readFileSync("resources/processes/convergence-loop.bpmn", "utf8"), contentType: "text/xml" }]);
  const calls: Record<string, number> = { "pr.issue-claim": 0, "lock.acquire": 0, "pr.record-pr-abandoned": 0 };
  const claimVars: Record<string, unknown>[] = [];
  const abandonVars: Record<string, unknown>[] = [];
  await engine.registerWorker("pr.issue-claim", (job) => {
    claimVars.push((job as { variables: Record<string, unknown> }).variables);
    const outcome = claimAnswers[calls["pr.issue-claim"]++] ?? "held";
    return { claimOutcome: outcome, claimHolders: outcome === "held" ? "@alice" : "", issueClaimedByUs: outcome === "claimed", claimTakeover: false };
  });
  await engine.registerWorker("lock.acquire", () => (calls["lock.acquire"]++, { lockGranted: true }));
  await engine.registerWorker("pr.record-pr-abandoned", (job) => {
    calls["pr.record-pr-abandoned"]++;
    abandonVars.push((job as { variables: Record<string, unknown> }).variables);
    return {};
  });
  await engine.createInstance({
    processDefinitionId: "convergence-loop",
    awaitCompletion: false,
    variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1, prUrl: "u", round: 1, maxRounds: 20, reviewWaitTimeout: "PT30M", ...extraVars },
  });
  const active = (id: string) => ((engine.snapshot() as { elementStats?: { elementId: string; active: number }[] }).elementStats ?? []).find((s) => s.elementId === id)?.active ?? 0;
  const answer = async (resolution: string) => {
    const [task] = await engine.openUserTasks({ elementId: "issue-claim-escalation" });
    assert.ok(task, "the lock warning is open");
    await engine.completeUserTask(String(task.userTaskKey), { resolution });
  };
  return { engine, calls, claimVars, abandonVars, active, answer };
}

test("#1667 engine: take over re-runs the claim with the one-shot take-over flag and proceeds to the repo lock", async () => {
  const h = await bootHeldLoop(["held", "claimed"]);
  try {
    await h.answer("takeover");
    assert.equal(h.calls["pr.issue-claim"], 2);
    assert.equal(h.claimVars[1]?.claimTakeover, true, "the take-over answer reaches the claim step");
    assert.equal(h.calls["lock.acquire"], 1, "the run proceeds to the repo lock");
    assert.equal(h.active("issue-claim-escalation"), 0);
  } finally {
    await h.engine.close();
  }
});

test("#1667 engine: wait re-checks on the timer and resumes once the PR is released", async () => {
  const h = await bootHeldLoop(["held", "held", "claimed"]);
  try {
    await h.answer("wait");
    assert.equal(h.active("pr-claim-wait"), 1);
    await h.engine.advanceTime(5 * 60_000 + 1);
    assert.equal(h.calls["pr.issue-claim"], 2, "first re-check: still held");
    assert.equal(h.calls["lock.acquire"], 0);
    await h.engine.advanceTime(5 * 60_000 + 1);
    assert.equal(h.calls["pr.issue-claim"], 3);
    assert.equal(h.calls["lock.acquire"], 1, "released: the run proceeds to the repo lock");
    assert.equal(h.active("pr-claim-wait"), 0);
  } finally {
    await h.engine.close();
  }
});

test("#1667 engine: a wait that outlives its bound re-escalates and leaves no re-check running", async () => {
  const h = await bootHeldLoop([], { claimWaitTimeout: "PT12M" });
  try {
    await h.answer("wait");
    for (let i = 0; i < 3; i++) await h.engine.advanceTime(5 * 60_000 + 1);
    assert.equal(h.active("pr-claim-wait"), 0, "the bounded wait is withdrawn");
    assert.equal(h.active("pr-claim-recheck-timer"), 0);
    assert.equal(h.active("issue-claim-escalation"), 1, "the lock warning is raised again");
    const before = h.calls["pr.issue-claim"];
    await h.engine.advanceTime(30 * 60_000);
    assert.equal(h.calls["pr.issue-claim"], before, "no orphaned re-check keeps polling");
    assert.equal(h.calls["lock.acquire"], 0);
  } finally {
    await h.engine.close();
  }
});

test("#1667 engine: cancel records the claim abandonment and ends without the repo lock", async () => {
  const h = await bootHeldLoop(["held"]);
  try {
    await h.answer("cancel");
    assert.equal(h.calls["pr.record-pr-abandoned"], 1);
    assert.equal(h.abandonVars[0]?.abandonReason, "claim");
    assert.equal(h.abandonVars[0]?.prKey, "o/r#1");
    assert.equal(h.calls["lock.acquire"], 0);
    assert.equal(h.active("issue-claim-escalation"), 0);
  } finally {
    await h.engine.close();
  }
});

test("#1667 collectClosingIssues follows every page, so a later-page closing issue is checked", async () => {
  const pages: Record<string, unknown> = {
    first: { data: { repository: { pullRequest: { closingIssuesReferences: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [{ number: 1, repository: { nameWithOwner: "o/r" } }] } } } } },
    c1: { data: { repository: { pullRequest: { closingIssuesReferences: { pageInfo: { hasNextPage: false, endCursor: "c2" }, nodes: [{ number: 51, repository: { nameWithOwner: "o/r" } }] } } } } },
  };
  const got = await collectClosingIssues(async (after) => parseClosingIssuesPage(pages[after ?? "first"]));
  assert.deepEqual(got, [{ repo: "o/r", number: 1 }, { repo: "o/r", number: 51 }]);
});

test("#1667 collectClosingIssues fails closed (null) on a failed page, stuck cursor, or malformed pageInfo", async () => {
  const stuck = { data: { repository: { pullRequest: { closingIssuesReferences: { pageInfo: { hasNextPage: true, endCursor: null }, nodes: [] } } } } };
  assert.equal(await collectClosingIssues(async () => parseClosingIssuesPage(stuck)), null);
  const loop = { data: { repository: { pullRequest: { closingIssuesReferences: { pageInfo: { hasNextPage: true, endCursor: "x" }, nodes: [] } } } } };
  assert.equal(await collectClosingIssues(async () => parseClosingIssuesPage(loop)), null);
  let n = 0;
  assert.equal(await collectClosingIssues(async () => (n++ === 0 ? { refs: [], hasNextPage: true, endCursor: "a" } : null)), null);
  assert.equal(await collectClosingIssues(async () => { throw new Error("boom"); }), null);
  const bad = { data: { repository: { pullRequest: { closingIssuesReferences: { pageInfo: { hasNextPage: "yes" }, nodes: [] } } } } };
  assert.equal(parseClosingIssuesPage(bad), null);
});

test("#1787 closing-issue assignees are parsed from the closingIssuesReferences query; a paged/malformed list is omitted", () => {
  const node = (assignees: unknown) => ({ number: 3, repository: { nameWithOwner: "o/r" }, assignees });
  const res = (a: unknown) => ({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [node(a)] } } } } });
  assert.deepEqual(parseClosingIssues(res({ pageInfo: { hasNextPage: false }, nodes: [{ login: "bob" }] })), [{ repo: "o/r", number: 3, assignees: ["bob"] }]);
  assert.deepEqual(parseClosingIssues(res({ pageInfo: { hasNextPage: true }, nodes: [{ login: "bob" }] })), [{ repo: "o/r", number: 3 }]);
  assert.deepEqual(parseClosingIssues(res({ nodes: [{ nope: 1 }] })), [{ repo: "o/r", number: 3 }]);
  // Missing / null / non-object / non-boolean pageInfo: completeness unknown, so fall back (no assignees).
  for (const pageInfo of [undefined, null, "x", {}, { hasNextPage: "false" }]) {
    assert.deepEqual(parseClosingIssues(res({ pageInfo, nodes: [] })), [{ repo: "o/r", number: 3 }]);
  }
});

test("#1787 batched closing-issue assignees need no per-issue read; refs without them are read concurrently", async () => {
  const io = prIo({ 7: [] }, [
    { repo: "o/r", number: 3, assignees: [] },
    { repo: "o/r", number: 4, assignees: ["bob"] },
  ]);
  const reads: number[] = [];
  const base = io.assignees.bind(io);
  io.assignees = async (r: string, n: number) => {
    reads.push(n);
    return await base(r, n);
  };
  const held = await runClaim(io, { repo: "o/r", claimTarget: "pr", prNumber: 7, prKey: "o/r#7" });
  assert.equal(held.claimOutcome, "held");
  assert.equal(held.claimHolders, "@bob");
  assert.deepEqual(reads, [], "no per-issue read when the query carried the assignees");

  let inFlight = 0;
  let peak = 0;
  const io2 = prIo({ 7: [], 3: [], 4: ["carol"] }, [{ repo: "o/r", number: 3 }, { repo: "o/r", number: 4 }]);
  const base2 = io2.assignees.bind(io2);
  io2.assignees = async (r: string, n: number) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((res) => setTimeout(res, 5));
    inFlight--;
    return await base2(r, n);
  };
  const out = await runClaim(io2, { repo: "o/r", claimTarget: "pr", prNumber: 7, prKey: "o/r#7" });
  assert.equal(out.claimHolders, "@carol");
  assert.equal(peak, 2, "closing-issue reads run concurrently");
});
