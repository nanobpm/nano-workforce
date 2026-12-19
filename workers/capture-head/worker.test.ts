import assert from "node:assert/strict";
import { test } from "node:test";
import { makeHandler } from "./worker.ts";

const assertEquals = (a: unknown, b: unknown, m?: string) => assert.deepStrictEqual(a, b, m);

// The worker reads only `job.variables`, so a bare stub job suffices.
const NO_RETRY = { captureTransient: false, captureEscalate: false, captureRetryRound: 0 };

const job = (variables: Record<string, unknown>) => ({ variables }) as never;

test("capture-head: reads the head via the carried repo/prNumber and publishes it as roundEntryHead", async () => {
  let seen: [string, number] | null = null;
  const handler = makeHandler({
    readHead: async (repo, n) => {
      seen = [repo, n];
      return "sha-abc";
    },
  });
  const out = await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), {} as never);
  assertEquals(out, { roundEntryHead: "sha-abc", ...NO_RETRY });
  assertEquals(seen, ["o/r", 1], "the carried repo/prNumber drive the head read");
});

test("capture-head: falls back to parsing the prKey when repo/prNumber are absent", async () => {
  let seen: [string, number] | null = null;
  const handler = makeHandler({
    readHead: async (repo, n) => {
      seen = [repo, n];
      return "sha-def";
    },
  });
  const out = await handler(job({ prKey: "owner/repo#42" }), {} as never);
  assertEquals(out, { roundEntryHead: "sha-def", ...NO_RETRY });
  assertEquals(seen, ["owner/repo", 42], "repo/prNumber resolved from the canonical prKey");
});

test("capture-head: an unreadable head fails OPEN to the empty-string sentinel (never a fabricated baseline)", async () => {
  // A transient GitHub hiccup must never publish a wrong baseline. The empty string is the "unknown"
  // sentinel progress-check treats as no round-entry baseline (→ it falls back to last_round_head).
  const handler = makeHandler({ readHead: async () => null });
  const out = await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), {} as never);
  assertEquals(out, { roundEntryHead: "", ...NO_RETRY });
});

test("capture-head: a THROWING head read is swallowed to the empty-string sentinel", async () => {
  const handler = makeHandler({
    readHead: async () => {
      throw new Error("network down");
    },
  });
  const out = await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), {} as never);
  assertEquals(out, { roundEntryHead: "", ...NO_RETRY });
});

test("capture-head: an unresolvable target (unparseable prKey, no repo/prNumber) publishes the empty sentinel without calling the reader", async () => {
  let called = false;
  const handler = makeHandler({
    readHead: async () => {
      called = true;
      return "sha-x";
    },
  });
  const out = await handler(job({ prKey: "not-a-pr-key" }), {} as never);
  assertEquals(out, { roundEntryHead: "", ...NO_RETRY });
  assertEquals(called, false, "no target ⇒ the head reader is never invoked");
});

test("capture-head: always publishes roundEntryHead so a husk retry / new round OVERWRITES a prior entry SHA", async () => {
  // The field is returned on every invocation (string or ""), so a re-entry never carries a stale
  // captured head forward — the value is re-derived from the live head each round entry.
  const heads = ["sha-1", "sha-2"];
  let i = 0;
  const handler = makeHandler({ readHead: async () => heads[i++] ?? null });
  const first = await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), {} as never);
  const second = await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), {} as never);
  assertEquals(first, { roundEntryHead: "sha-1", ...NO_RETRY });
  assertEquals(second, { roundEntryHead: "sha-2", ...NO_RETRY }, "the re-entry overwrites with a freshly-read head");
});

// Issue #1118: a PR-only convergence run seeded WITHOUT an agent-task envelope (submit-time meta read
// failed) handed every senior:pr-review round an empty workspace. capture-head now re-derives the
// envelope from the PR head on EVERY round entry, as flat dotted result vars the harness merges.
test("capture-head: re-derives the agent-task workspace envelope at the PR head every round (#1118)", async () => {
  const { recoverBranchCreate } = await import("../../app/repoEnvelope.ts");
  const handler = makeHandler({
    readHead: async () => "sha-1",
    readRefs: async () => ({ headRef: "feat/gate-snapshot", baseRef: "main", headRepo: "o/r" }),
  });
  const vars = { prKey: "o/r#17", repo: "o/r", prNumber: 17 };
  for (let round = 0; round < 2; round++) {
    const out: Record<string, unknown> = { ...(await handler(job(vars), {} as never)) };
    assertEquals(out["io.nanobpm.agentTask.repository.url"], "https://github.com/o/r.git");
    assertEquals(out["io.nanobpm.agentTask.repository.ref"], "feat/gate-snapshot");
    assertEquals(out["io.nanobpm.agentTask.repository.baseRef"], "main");
    assertEquals(out["io.nanobpm.agentTask.repository.sha"], "", "the sha pin is always cleared");
    // The harness-side mirror reads the head branch from the merged (seed-less) process vars.
    assertEquals(recoverBranchCreate({}, { ...vars, ...out }), "feat/gate-snapshot");
  }
});

test("capture-head: an unresolvable head branch FAILS the task (never an envelope-less review)", async () => {
  const handler = makeHandler({ readHead: async () => "sha-1", readRefs: async () => null });
  await assert.rejects(handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), {} as never), /head branch unresolved/);
});

test("capture-head: a throwing refs read FAILS the task", async () => {
  const handler = makeHandler({ readHead: async () => "sha-1", readRefs: async () => { throw new Error("HTTP 401 bad credentials"); } });
  await assert.rejects(handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), {} as never), /head branch unresolved.*refs read failed: HTTP 401 bad credentials/);
});

test("capture-head: a fork PR (head in another repo, or unresolvable) is rejected explicitly", async () => {
  for (const headRepo of ["fork/r", null]) {
    const handler = makeHandler({ readHead: async () => "sha-1", readRefs: async () => ({ headRef: "main", baseRef: "main", headRepo }) });
    await assert.rejects(handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), {} as never), /fork/);
  }
});

test("capture-head: a pushable fork PR clones and pushes to the FORK's head branch (#1441)", async () => {
  const handler = makeHandler({
    readHead: async () => "sha-1",
    readRefs: async () => ({ headRef: "patch-1", baseRef: "main", headRepo: "contrib/r", headDefaultBranch: "main", maintainerCanModify: true }),
  });
  const out: Record<string, unknown> = { ...(await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), {} as never)) };
  assertEquals(out["io.nanobpm.agentTask.repository.url"], "https://github.com/contrib/r.git", "the workspace clones the fork");
  assertEquals(out["io.nanobpm.agentTask.repository.ref"], "patch-1");
  assertEquals(out["io.nanobpm.agentTask.branch.create"], "patch-1", "commits push to the fork's head branch");
  assertEquals(out.captureEscalate, false);
});

test("capture-head: a pushable fork's mapped roundAgentTask (republished by liveness-check) clones the FORK (#1441 review)", async () => {
  const { agentTaskVarsFromJson, collectAgentTaskEnvelope } = await import("../../app/repoEnvelope.ts");
  const handler = makeHandler({
    readHead: async () => "sha-1",
    readRefs: async () => ({ headRef: "patch-1", baseRef: "main", headRepo: "contrib/r", headDefaultBranch: "main", maintainerCanModify: true }),
  });
  const out: Record<string, unknown> = { ...(await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), {} as never)) };
  const env = JSON.parse(String(out.roundAgentTask));
  assertEquals(env.repository.url, "https://github.com/contrib/r.git", "the mapped envelope carries the fork URL");
  assertEquals(env.branch.create, "patch-1");
  const whole = out["io.nanobpm.agentTask"] as { repository: Record<string, unknown> };
  assertEquals(whole.repository.url, "https://github.com/contrib/r.git", "the whole-object envelope carries the fork URL");
  const republished = collectAgentTaskEnvelope(agentTaskVarsFromJson(out.roundAgentTask)) as { repository: Record<string, unknown> };
  assertEquals(republished.repository.url, "https://github.com/contrib/r.git", "liveness-check republishes the fork URL");
});

test("capture-head: a fork PR without maintainer edits ESCALATES (can't push to the fork) on a retry-capable loop (#1441)", async () => {
  const handler = makeHandler({
    readHead: async () => "sha-1",
    readRefs: async () => ({ headRef: "patch-1", baseRef: "main", headRepo: "contrib/r", maintainerCanModify: false }),
  });
  const out: Record<string, unknown> = { ...(await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1, captureRetryCapable: true }), {} as never)) };
  assertEquals(out.captureEscalate, true);
  assert.match(String(out.captureEscalateReason), /can't push to the contributor's fork/);
  assert.match(String(out.captureEscalateReason), /enabled maintainer edits/, "read-only fork: enabling edits is the fix");
  assertEquals(out["io.nanobpm.agentTask.repository.url"], undefined, "no base-repo envelope for an unpushable fork");
});

test("capture-head: a fork PR whose head is named like its base ESCALATES instead of provisioning (#1441 review)", async () => {
  const handler = makeHandler({
    readHead: async () => "sha-1",
    readRefs: async () => ({ headRef: "main", baseRef: "main", headRepo: "contrib/r", maintainerCanModify: true }),
  });
  const out: Record<string, unknown> = { ...(await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1, captureRetryCapable: true }), {} as never)) };
  assertEquals(out.captureEscalate, true);
  assert.match(String(out.captureEscalateReason), /same name as its base branch/);
  // Enabling edits can't change a branch name — resuming would re-raise the same escalation.
  assert.doesNotMatch(String(out.captureEscalateReason), /maintainer edits/);
  assert.match(String(out.captureEscalateReason), /topic branch/);
  assert.match(String(out.captureEscalateReason), /new run/);
  assertEquals(out["io.nanobpm.agentTask.repository.url"], undefined);
});

test("capture-head: CLEARS the pinned sha (even with a valid entry head) so a later in-round pass sees pushed fixes", async () => {
  const head = "a".repeat(40);
  const handler = makeHandler({ readHead: async () => head, readRefs: async () => ({ headRef: "feat/x", baseRef: "main", headRepo: "o/r" }) });
  const vars = { prKey: "o/r#2", repo: "o/r", prNumber: 2, "io.nanobpm.agentTask": { repository: { ref: "feat/x", sha: "b".repeat(40) } } };
  const out: Record<string, unknown> = { ...(await handler(job(vars), {} as never)) };
  // The adversarial / findings-retry passes re-dispatch WITHOUT re-entering capture-head, so a pin to
  // the entry head would check out the pre-push commit. The pin is cleared; the branch tip is cloned.
  assertEquals(out["io.nanobpm.agentTask.repository.sha"], "");
  assertEquals(out.roundEntryHead, head, "roundEntryHead stays the progress baseline");
  assertEquals(out["io.nanobpm.agentTask.repository.ref"], "feat/x");
});

// Issue #1252: a GitHub quota window lasts up to an hour, but the immediate-retry budget burns in
// seconds — a THROWN rate-limit parked every convergence loop on a JOB_NO_RETRIES incident.
const RATE_LIMITED = "GraphQL: API rate limit already exceeded for user ID 1325943.";

test("capture-head: a RATE-LIMITED refs read does NOT throw — it routes to the modelled retry timer (#1252)", async () => {
  const handler = makeHandler({ readHead: async () => "sha-1", readRefs: async () => { throw new Error(RATE_LIMITED); } });
  const out = await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1, captureRetryCapable: true }), {} as never);
  assert.equal(out.captureTransient, true);
  assert.equal(out.captureEscalate, false);
  assert.equal(out.captureRetryRound, 1);
  assert.match(String(out.captureRetryDelay), /^PT\d+S$/);
});

test("capture-head: the transient retry budget is bounded — exhausted, it escalates with the classified cause (#1252)", async () => {
  const handler = makeHandler({ readHead: async () => "sha-1", readRefs: async () => { throw new Error(RATE_LIMITED); } });
  const out = await handler(
    job({ prKey: "o/r#1", repo: "o/r", prNumber: 1, captureRetryCapable: true, captureRetryRound: 3, captureRetryMax: 3 }),
    {} as never,
  );
  assert.equal(out.captureTransient, false);
  assert.equal(out.captureEscalate, true);
  assert.match(String(out.captureEscalateReason), /rate limit/i);
  assert.match(String(out.captureEscalateReason), /Retried 3 time/);
});

test("capture-head: a successful capture resets the transient retry counter (#1252)", async () => {
  const handler = makeHandler({ readHead: async () => "sha-1", readRefs: async () => ({ headRef: "feat/x", baseRef: "main", headRepo: "o/r" }) });
  const out = await handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1, captureRetryCapable: true, captureRetryRound: 2 }), {} as never);
  assert.equal(out.captureTransient, false);
  assert.equal(out.captureEscalate, false);
  assert.equal(out.captureRetryRound, 0);
});

test("capture-head: a legacy definition (no retry arm) still FAILS the task on a transient read (#1252)", async () => {
  const handler = makeHandler({ readHead: async () => "sha-1", readRefs: async () => { throw new Error(RATE_LIMITED); } });
  await assert.rejects(handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1 }), {} as never), /head branch unresolved/);
});

test("capture-head: a PERMANENT refs failure still fails the task even on a retry-capable definition (#1252)", async () => {
  const handler = makeHandler({ readHead: async () => "sha-1", readRefs: async () => { throw new Error("HTTP 401 bad credentials"); } });
  await assert.rejects(handler(job({ prKey: "o/r#1", repo: "o/r", prNumber: 1, captureRetryCapable: true }), {} as never), /refs read failed: HTTP 401/);
});

test("projectPrRefs keeps headDefaultBranch so a pushable fork classifies as a fork (review)", async () => {
  const { projectPrRefs } = await import("./worker.ts");
  const { classifyPrHead } = await import("../../app/forkPr.ts");
  const refs = projectPrRefs({ headRef: "feat/x", headSha: "abc", baseRef: "main", headRepo: "someone/fork", headDefaultBranch: "main", maintainerCanModify: true });
  assert.equal(refs?.headDefaultBranch, "main");
  assert.notEqual(classifyPrHead("o/r", refs).kind, "fork-unresolvable");
});

// Issue #1548: a loop started BEFORE an upgrade carries a STALE whole-object `io.nanobpm.agentTask` seed
// (no `cloneTimeoutMs`, no `baseRef`). Every round must REBUILD the whole envelope from repoEnvelope.ts,
// so a long-lived loop picks up the current repository settings on its next round — whether the harness
// reads the whole object, the dotted keys, or both.
test("capture-head: rebuilds the WHOLE agent-task envelope each round, replacing a stale pre-upgrade seed (#1548)", async () => {
  const { collectAgentTaskEnvelope } = await import("../../app/repoEnvelope.ts");
  const handler = makeHandler({ readHead: async () => "sha-1", readRefs: async () => ({ headRef: "feat/s1", baseRef: "main", headRepo: "o/r" }) });
  const stale = { repository: { provider: "github", url: "https://github.com/o/r.git", ref: "feat/s1", singleBranch: true, filter: "blob:none" } };
  const vars = { prKey: "o/r#9", repo: "o/r", prNumber: 9, "io.nanobpm.agentTask": stale };
  const out: Record<string, unknown> = { ...(await handler(job(vars), {} as never)) };
  const whole = out["io.nanobpm.agentTask"];
  assert.ok(whole !== null && typeof whole === "object", "the whole-object envelope is re-emitted");
  const repo = (whole as { repository: Record<string, unknown> }).repository;
  assertEquals(repo.cloneTimeoutMs, 600000);
  assertEquals(repo.baseRef, "main");
  assertEquals(repo.url, "https://github.com/o/r.git");
  // The harness view (whole ∪ dotted, as merged over the stale process vars) carries the fresh settings.
  const merged = collectAgentTaskEnvelope({ ...vars, ...out }) as { repository: Record<string, unknown> };
  assertEquals(String(merged.repository.cloneTimeoutMs), "600000");
  assertEquals(merged.repository.baseRef, "main");
  assertEquals(merged.repository.sha, "");
});

test("capture-head: carries the merged per-round envelope as the mapped scalar roundAgentTask (#1548)", async () => {
  const handler = makeHandler({ readHead: async () => "sha-1", readRefs: async () => ({ headRef: "feat/s1", baseRef: "main", headRepo: "o/r" }) });
  const out: Record<string, unknown> = { ...(await handler(job({ prKey: "o/r#9", repo: "o/r", prNumber: 9 }), {} as never)) };
  const env = JSON.parse(String(out.roundAgentTask));
  assertEquals(env.repository.cloneTimeoutMs, 600000);
  assertEquals(env.repository.baseRef, "main");
  assertEquals(env.repository.sha, "", "the cleared sha pin wins over the whole object");
});
