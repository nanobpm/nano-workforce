// Issue #1700: the pr.rebase-failure handler gathers evidence and decides retry vs escalate.
import assert from "node:assert/strict";
import { test } from "node:test";
import { collectAgentTaskEnvelope } from "../../app/repoEnvelope.ts";
import { hasRepoEnvelope, makeHandler, type RebaseFailureDeps, republishEnvelope, withDeadEndContext } from "./worker.ts";

type Handler = ReturnType<typeof makeHandler>;
type Job = Parameters<Handler>[0];
type App = Parameters<Handler>[1];

function deps(over: Partial<RebaseFailureDeps> = {}): RebaseFailureDeps {
  return {
    fetchHead: async () => ({ headRef: "feat/x", headSha: "h1", baseRef: "main", headRepo: "o/r", headDefaultBranch: "main", maintainerCanModify: true }),
    fetchBaseSha: async () => "b1",
    activation: async () => ({ activated: true, activatedAt: "2026-01-01T00:00:00.000Z" }),
    lastWorker: async () => "w1",
    now: () => Date.parse("2026-01-01T00:00:17.000Z"),
    ...over,
  };
}

const ENVELOPE = { "io.nanobpm.agentTask": { repository: { url: "https://github.com/o/r.git" } } };

async function run(variables: Record<string, unknown>, d: RebaseFailureDeps = deps()) {
  const job: Job = { variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1, rebaseRound: 1, rebaseOutcome: "escalate-attempt", ...variables }, processInstanceKey: "9" } as unknown as Job;
  return (await makeHandler(d)(job, {} as unknown as App)) as Record<string, unknown>;
}

test("hasRepoEnvelope sees the whole object or the dotted url key", () => {
  assert.equal(hasRepoEnvelope({}), false);
  assert.equal(hasRepoEnvelope(ENVELOPE), true);
  assert.equal(hasRepoEnvelope({ "io.nanobpm.agentTask.repository.url": "https://github.com/o/r.git" }), true);
});

test("hasRepoEnvelope accepts a JSON-string envelope, like the canonical collector", () => {
  assert.equal(hasRepoEnvelope({ "io.nanobpm.agentTask": JSON.stringify({ repository: { url: "https://github.com/o/r.git" } }) }), true);
  assert.equal(hasRepoEnvelope({ "io.nanobpm.agentTask": "not json" }), false);
});

test("a JSON-string envelope does not misclassify a content conflict as missing-workspace", async () => {
  const out = await run({
    "io.nanobpm.agentTask": JSON.stringify({ repository: { url: "https://github.com/o/r.git" } }),
    rebaseLastStatus: "blocked",
    rebaseLastSummary: "CONFLICT (content): Merge conflict in a.ts",
  });
  assert.equal(out.rebaseFailureCategory, "content-conflict");
});

test("an exhausted budget with no new attempt does not classify the stale (successful) last outcome", async () => {
  const out = await run({ ...ENVELOPE, rebaseOutcome: null, rebaseRound: 2, rebaseMax: 2, rebaseLastStatus: "rebased", rebaseLastSummary: "Rebased onto main" });
  assert.equal(out.rebaseFailureAction, "escalate");
  assert.equal(out.rebaseFailureCategory, null);
  assert.match(String(out.rebaseFailureQuestion), /^Rebase budget exhausted: o\/r#1 .*\(2 of 2 used\)/);
  assert.doesNotMatch(String(out.rebaseFailureQuestion), /Rebase failed/);
});

test("a never-activated SLA escalates naming the missing worker, not a conflict", async () => {
  const out = await run({ ...ENVELOPE, agentSlaJobType: "senior:rebase" }, deps({ activation: async () => ({ activated: false, activatedAt: null }) }));
  assert.equal(out.rebaseFailureAction, "escalate");
  assert.equal(out.rebaseFailureCategory, "never-activated");
  assert.match(String(out.rebaseFailureQuestion), /never activated/);
  assert.match(String(out.rebaseFailureQuestion), /No worker leased the senior:rebase job/);
});

test("the escalation reports the worker and how long ago it activated", async () => {
  const out = await run({ ...ENVELOPE, rebaseLastStatus: "blocked", rebaseLastSummary: "CONFLICT (content): Merge conflict in a.ts" });
  assert.equal(out.rebaseFailureCategory, "content-conflict");
  assert.match(String(out.rebaseFailureQuestion), /on worker w1 \(activated 17s before this check\)/);
});

test("a missing envelope on a legacy instance is rebuilt from the PR head", async () => {
  const out = await run({ rebaseLastStatus: "blocked", rebaseLastSummary: "no provisioned workspace" });
  assert.equal(out.rebaseFailureAction, "retry");
  assert.equal(out.agentSlaJobType, null);
  const env = out["io.nanobpm.agentTask"] as { repository: { url: string; ref: string } };
  assert.equal(env.repository.url, "https://github.com/o/r.git");
  assert.equal(env.repository.ref, "feat/x");
});

test("a fork the loop cannot push to is not rebuilt: it escalates", async () => {
  const out = await run(
    { rebaseLastStatus: "blocked", rebaseLastSummary: "no provisioned workspace" },
    deps({ fetchHead: async () => ({ headRef: "feat/x", headSha: "h1", baseRef: "main", headRepo: "contrib/r", headDefaultBranch: "main", maintainerCanModify: false }) }),
  );
  assert.equal(out.rebaseFailureAction, "escalate");
  assert.equal(out.rebaseFailureCategory, "missing-workspace");
});

test("an unreadable head still classifies and escalates (unknown head/base in the question)", async () => {
  const out = await run({ ...ENVELOPE, rebaseLastStatus: "blocked", rebaseLastSummary: "gave up" }, deps({ fetchHead: async () => { throw new Error("down"); } }));
  assert.equal(out.rebaseFailureAction, "escalate");
  assert.match(String(out.rebaseFailureQuestion), /head unknown onto the base at unknown/);
});

test("a budget exhausted before any attempt keeps the generic escalation", async () => {
  const out = await run({ rebaseRound: 0, rebaseOutcome: null });
  assert.equal(out.rebaseFailureAction, "escalate");
  assert.equal(out.rebaseFailureQuestion, null);
});

test("a retry-worthy failure escalates with a report once the rebase-round budget is spent", async () => {
  const out = await run({ ...ENVELOPE, rebaseRound: 1, rebaseMax: 1, rebaseLastStatus: "blocked", rebaseLastSummary: "503 service unavailable" });
  assert.equal(out.rebaseFailureCategory, "transient");
  assert.equal(out.rebaseFailureAction, "escalate");
  assert.match(String(out.rebaseFailureQuestion), /rebase-round budget is spent/);
  const within = await run({ ...ENVELOPE, rebaseRound: 1, rebaseMax: 2, rebaseLastStatus: "blocked", rebaseLastSummary: "503 service unavailable" });
  assert.equal(within.rebaseFailureAction, "retry");
});

test("the agent's decision question reaches the escalation", async () => {
  const out = await run({ ...ENVELOPE, rebaseLastStatus: "blocked", rebaseLastSummary: "CONFLICT (content): Merge conflict in a.ts", rebaseLastQuestion: "Keep ours or theirs in a.ts?" });
  assert.match(String(out.rebaseFailureQuestion), /Agent question \(the decision needed\): Keep ours or theirs in a\.ts\?/);
});

test("a refused fork rebuild carries its reason into the escalation", async () => {
  const out = await run(
    { rebaseLastStatus: "blocked", rebaseLastSummary: "no provisioned workspace" },
    deps({ fetchHead: async () => ({ headRef: "feat/x", headSha: "h1", baseRef: "main", headRepo: "contrib/r", headDefaultBranch: "main", maintainerCanModify: false }) }),
  );
  assert.equal(out.rebaseFailureAction, "escalate");
  assert.match(String(out.rebaseFailureQuestion), /could NOT be rebuilt: .+/);
});

test("an SLA escalation clears the SLA marker so the classified question survives the sink", async () => {
  const out = await run({ ...ENVELOPE, agentSlaJobType: "senior:rebase" }, deps({ activation: async () => ({ activated: false, activatedAt: null }) }));
  assert.equal(out.rebaseFailureAction, "escalate");
  assert.ok("agentSlaJobType" in out);
  assert.equal(out.agentSlaJobType, null);
});

test("a rebuilt envelope overrides stale dotted settings the harness would merge over it", () => {
  const out = republishEnvelope(
    {
      "io.nanobpm.agentTask.repository.cloneTimeoutMs": "1",
      "io.nanobpm.agentTask.repository.url": "https://github.com/stale/x.git",
      "io.nanobpm.agentTask.repository.obsolete": "x",
    },
    { "io.nanobpm.agentTask": { repository: { url: "https://github.com/o/r.git", cloneTimeoutMs: 600000 } } },
  );
  const seen = collectAgentTaskEnvelope(out) as { repository: Record<string, unknown> };
  assert.equal(seen.repository.url, "https://github.com/o/r.git");
  assert.equal(seen.repository.cloneTimeoutMs, "600000");
  assert.equal(seen.repository.obsolete, "");
});

test("#899: a failed dead-end replay escalates with the dead-end context; other failures are unchanged", () => {
  const q = withDeadEndContext({ deadEndBase: "feat/x" }, "Rebase failed.");
  assert.match(q, /^Dead-end base: this PR's base 'feat\/x' had already merged/);
  assert.match(q, /Rebase failed\.$/);
  assert.equal(withDeadEndContext({ deadEndBase: null }, "Rebase failed."), "Rebase failed.");
});

test("#899: a dead-end replay on the budget-exhausted edge keeps the old-base recovery context, saying no replay ran", async () => {
  for (const [round, max] of [[0, 0], [2, 2]]) {
    const out = await run({ rebaseRound: round, rebaseMax: max, rebaseOutcome: null, deadEndBase: "feat/x" });
    assert.equal(out.rebaseFailureAction, "escalate");
    const q = String(out.rebaseFailureQuestion);
    assert.match(q, /Dead-end base: this PR's base 'feat\/x'/);
    assert.match(q, /no new replay ran/);
    assert.doesNotMatch(q, /replay failed/);
  }
});

test("the captured push stderr classifies a policy refusal the prose would retry as transient (#1845)", async () => {
  const out = await run({
    ...ENVELOPE,
    rebaseLastStatus: "blocked",
    rebaseLastSummary: "push failed after a 503 service unavailable",
    rebaseLastPushStderr: "remote: error: GH006: Protected branch update failed for refs/heads/feat.",
  });
  assert.equal(out.rebaseFailureCategory, "policy-refusal");
  assert.equal(out.rebaseFailureAction, "escalate");
});
