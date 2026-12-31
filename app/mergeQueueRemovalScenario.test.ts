// Issue #1883: one end-to-end scenario over the merge-queue removal paths of issue #1466 that are
// otherwise only unit-tested in isolation (app/mergeQueueRemoval.test.ts, app/mergeLoopBehaviour.test.ts).
// ONE shared `merges` ledger is driven through the canonical classifiers and effects, and the decisions
// they hand off are fed to the real merge-loop model on the WASM engine:
//   1. an infra `failed_checks` eviction posts its re-queue comment and counts one retry;
//   2. a dependency withdrawal of an OLDER enqueue generation, recorded late (after the newer enqueue),
//      never suppresses the classifier's decision or the comment for an eviction in a NEW merge group;
//   3. a person's removal is not re-queued and the escalation names the actor;
//   4. throughout, conflict / base-change re-arms, replayed timeline events and redeliveries never
//      consume the `mergeRetryMax` budget.
import "./mergeQueueRemovalScenario.pin.ts";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { assertThatInstance, assertThatUserTask, byProcessId, createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { assert, assertEquals, assertStringIncludes } from "#test-assert";
import type { PrState } from "./github.ts";
import { outstandingQueueEntry, unpublishedDependencyWithdrawal } from "./mergeAudit.ts";
import { decideEviction, MANUAL_DEQUEUE_STATE, MERGE_GROUP_FAILED_OUTCOME, type MergeGroupFailure, pendingSkewRoute, recordMergeGroupEviction, skewRouteOverride } from "./mergeGroupSkew.ts";
import { classifyQueueRemoval, dequeuedMergeStatus, type QueueRemovalEvent } from "./mergeQueueRemoval.ts";
import { applyEvictionEffects, classifyMergeGroupEviction, isWithdrawalReplay } from "./mergeStage.ts";
import { MAX_MERGE_RETRIES } from "./serviceConfig.ts";

const HEAD = "c".repeat(40);
const PR = { repo: "acme/app", number: 7, pr_key: "acme/app#7" };
/** `mergeRetryMax` re-queues, then the next counted eviction caps. Derived from the production budget
 *  (pinned to 2 by `mergeQueueRemovalScenario.pin.ts`) so the recorder, `decideEviction` and the
 *  canonical `classifyMergeGroupEviction` all cap at the same `MAX_MERGE_RETRIES + 1` (issue #1941). */
const MERGE_RETRY_MAX = MAX_MERGE_RETRIES;
const CAP = MERGE_RETRY_MAX + 1;

type Row = { id: number; pr_key: string; outcome: string; method?: string; detail: string; at: string };

/** One in-memory `merges` ledger behind the DataLayer seam every classifier reads and writes. */
function ledger() {
  const rows: Row[] = [];
  let clock = Date.parse("2026-12-01T00:00:00Z");
  const at = () => new Date((clock += 60_000)).toISOString();
  const add = (outcome: string, detail: string): Row => {
    const r = { id: rows.length + 1, pr_key: PR.pr_key, outcome, method: "queue", detail, at: at() };
    rows.push(r);
    return r;
  };
  const table = {
    find: async () => rows.map((r) => ({ ...r })),
    insert: async (r: { outcome: string; method?: string; detail: string }) => {
      add(r.outcome, r.detail);
    },
  };
  const data = { table: () => table } as unknown as Parameters<typeof classifyMergeGroupEviction>[0];
  return { rows, add, at, data, table };
}

/** Retries consumed so far: every recorded re-queue decision (the budget `decideEviction` charges). */
function retriesUsed(rows: readonly Row[]): number {
  return rows.filter((r) => r.outcome === MERGE_GROUP_FAILED_OUTCOME && /"decision":"(transient|innocent)"/.test(r.detail)).length;
}

const st = (over: Partial<PrState> = {}): PrState =>
  ({ headRefOid: HEAD, mergeStateStatus: "BLOCKED", failingCheckNames: [], failingChecks: 0, ...over }) as unknown as PrState;

/** Record one `failed_checks` eviction through the canonical recorder (the GitHub reads are ports). */
function evictFailedChecks(l: ReturnType<typeof ledger>, group: string, failure: MergeGroupFailure, removal: QueueRemovalEvent) {
  assertEquals(classifyQueueRemoval(removal), "failed_checks");
  const since = outstandingQueueEntry(l.rows)?.since ?? null;
  return recordMergeGroupEviction(
    {
      lockKey: PR.pr_key,
      readRows: () => l.table.find(),
      fetchFailures: async () => ({ failures: [failure], group }),
      prFiles: async () => ["app/feature.ts"],
      headFailingChecks: async () => [],
      otherPrFiles: async () => [],
      insert: (r) => l.table.insert(r),
    },
    st(),
    since,
    CAP,
    `removal:${removal.createdAt}`,
  );
}

/** Serve ONE failed merge-group run (`group`, one failing job) to the token transport for `fn`. */
async function withGithubRuns<T>(group: string, job: { name: string; log: string; url: string }, fn: () => Promise<T>): Promise<T> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  const json = (obj: unknown) => new Response(JSON.stringify(obj), { status: 200, headers: { "content-type": "application/json" } });
  globalThis.fetch = (async (url: string | URL | Request) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/actions/runs")) {
      return json({ workflow_runs: [{ id: 11, workflow_id: 5, head_branch: group, created_at: "2030-01-01T00:00:00Z", status: "completed", conclusion: "failure" }] });
    }
    if (path.endsWith("/runs/11/jobs")) return json({ jobs: [{ id: 21, name: job.name, conclusion: "failure", html_url: job.url }] });
    if (path.endsWith("/check-runs/21/annotations")) return json([]);
    if (path.endsWith("/jobs/21/logs")) return new Response(job.log, { status: 200 });
    if (path.endsWith("/files")) return json([{ filename: "app/feature.ts" }]);
    if (path.includes("/commits/")) return json({ total_count: 0, check_runs: [] });
    return new Response(`unexpected ${path}`, { status: 500 });
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
}

// --- the real merge-loop model, driven by the decisions above -------------------------------------

const MODEL = readFileSync("resources/processes/merge-loop.bpmn", "utf8");
const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

async function bootMergeLoop(): Promise<{ engine: WasmEngineClient; merges: () => number; escalation: () => Record<string, unknown> }> {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  (engine as unknown as { engine: WasmEngineClient }).engine = engine;
  await engine.deployResources([{ name: "merge-loop.bpmn", content: MODEL, contentType: "text/xml" }]);
  let attempts = 0;
  let esc: Record<string, unknown> = {};
  const responses: Record<string, (v: Record<string, unknown>) => Record<string, unknown>> = {
    "pr.merge": () => {
      attempts += 1;
      return { mergeStatus: "queued" };
    },
    "pr.persist-escalation": (v) => {
      esc = v;
      return { escalated: true };
    },
    "pr.deps-check": () => ({ depsPending: true, depsBlockedOn: "acme/app#99" }),
    "pr.deps-timeout": () => ({ depsTimeoutVerdict: "escalate" }),
    "pr.landed-probe": () => ({ landedVerdict: "waiting" }),
    "pr.request-review": () => ({ reviewRequest: "requested" }),
    "pr.rebase-failure": () => ({ rebaseFailureAction: "escalate", rebaseFailureQuestion: null }),
    "pr.agent-sla-check": () => ({ agentSlaExpired: false, agentSlaReason: "" }),
  };
  for (const t of ["pr.arm-merge", "pr.mark-merged", "pr.record-dependency", "pr.answer-escalation", "pr.reconverge", "pr.merge-stall-probe", "pr.liveness-check", "senior:fix-ci", "senior:rebase", ...Object.keys(responses)]) {
    await engine.registerWorker(t, (job) => responses[t]?.((job as { variables?: Record<string, unknown> }).variables ?? {}) ?? {});
  }
  await engine.createInstance({
    processDefinitionId: "merge-loop",
    awaitCompletion: false,
    variables: {
      prKey: PR.pr_key, repo: PR.repo, prNumber: PR.number, prUrl: "https://example.com/pr/7",
      ciFixMax: 3, rebaseMax: 3, mergeRetryMax: MERGE_RETRY_MAX, ciFixRound: 0, rebaseRound: 0, mergeRetryRound: 0,
      agentSlaTimeout: "PT30M", landedWaitTimeout: "PT30M", mergeableWaitTimeout: "PT30M", mergeableRepollInterval: "PT2M",
      mergeStallRounds: 0, mergeStallMax: 3, checksPendingTimeout: "PT90M", stallHead: null, checksPendingSince: null,
      stallRoundsNext: null, pendingHold: null, pendingTimedOut: null, pendingChecksList: null, pendingMinutes: null,
      reviewRequestRound: 0, reviewRequestMax: 3, reviewRequestWait: "PT10M", reviewRequest: null, reviewHead: null,
      abandonBrief: "", failingChecksList: null, status: null, mergeState: null, mergeStatus: null, ciBlockedReconciled: null,
      failingChecks: 0, reviewThreads: null, pendingChecks: null, round: 2, abandonUrl: "http://localhost/abandon?token=t",
    },
  });
  return { engine, merges: () => attempts, escalation: () => esc };
}

function liveVars(engine: WasmEngineClient): Record<string, unknown> {
  const snap = engine.snapshot() as { instances?: { variables?: Record<string, unknown> }[] };
  return snap.instances?.[0]?.variables ?? {};
}

test("#1883: failed_checks → new-group eviction past a stale withdrawal → manual removal, with the retry budget charged only by real re-queues", async () => {
  const l = ledger();
  const posted: string[] = [];
  const post = async (_r: string, _n: number | string, _t: string, body: string) => void posted.push(body);
  const { engine, merges, escalation } = await bootMergeLoop();
  const ready = () => engine.publishMessage({ name: "merge-ready", correlationKey: PR.pr_key, variables: { mergeState: "ready" } });
  const evicted = (kind: string) => engine.publishMessage({ name: "merge-evicted", correlationKey: PR.pr_key, variables: { mergeStatus: dequeuedMergeStatus(kind) } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: PR.pr_key });

  // ── 1. enqueue (generation 1) → an infra failed_checks eviction: comment posted, one retry counted.
  await ready();
  assertEquals(merges(), 1, "generation 1 attempts the merge");
  const gen1 = l.add("queued", "enqueued");
  const runner: MergeGroupFailure = { name: "test (macos)", excerpt: "runner lost", url: "https://example.com/runs/1/job/1" };
  const rm1: QueueRemovalEvent = { reason: "failed_checks", actorLogin: "github-merge-queue", actorType: "Bot", createdAt: l.at() };
  const first = await evictFailedChecks(l, "gh-readonly-queue/main/pr-7-g1", runner, rm1);
  assert(first !== null && "decision" in first, "the first eviction is classified");
  assertEquals([first.decision, first.fresh], ["transient", true]);
  const fx1 = await applyEvictionEffects(PR.repo, PR.number, "", {}, { ...first, removal: "failed_checks" }, post);
  assertEquals(fx1.dequeuedAs, "failed_checks");
  assertEquals(posted.length, 1);
  assertStringIncludes(posted[0] ?? "", "[test (macos)](https://example.com/runs/1/job/1)");
  assertEquals(retriesUsed(l.rows), 1);
  await evicted(fx1.dequeuedAs);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");

  // Replays: the same removal event read again (a later poll / the landed probe) and a redelivered
  // classification are deduplicated — no second comment, no second retry.
  for (let i = 0; i < 2; i++) {
    const replay = await evictFailedChecks(l, "gh-readonly-queue/main/pr-7-g1", runner, rm1);
    assert(replay !== null && "decision" in replay);
    assertEquals(replay.fresh, false);
    await applyEvictionEffects(PR.repo, PR.number, "", {}, { ...replay, removal: "failed_checks" }, post);
  }
  assertEquals([posted.length, retriesUsed(l.rows)], [1, 1]);

  // Re-arms for a conflict and a base change are not check failures: nothing recorded, budget intact.
  for (const reason of ["MERGE_CONFLICT", "BASE_BRANCH_CHANGED"]) {
    const c = await classifyMergeGroupEviction(l.data, PR, st(), "", async () => [{ reason, actorLogin: "github-merge-queue", actorType: "Bot", createdAt: l.at() }]);
    assert(c !== null && !isWithdrawalReplay(c) && "removal" in c && c.decision === null, `${reason} re-arms without a recorded eviction`);
    await applyEvictionEffects(PR.repo, PR.number, "", {}, c, post);
  }
  assertEquals([posted.length, retriesUsed(l.rows)], [1, 1]);

  // ── 2. re-enqueued (generation 2). The app's dependency withdrawal of generation 1 lands LATE —
  // after the generation-2 `queued` row — so it is the NEWEST lifecycle row. Only the generation-aware
  // guard (issue #1886) keeps it from replaying: the same withdrawal with no newer enqueue IS a replay.
  await ready();
  assertEquals(merges(), 2, "the counted re-queue attempts the merge again");
  const gen2 = l.add("queued", "enqueued");
  l.add("dequeued", `withdrawn: dependency acme/app#99 open (removed) [gen ${gen1.id}]`);
  assertEquals(unpublishedDependencyWithdrawal(l.rows.filter((r) => r.id !== gen2.id)), true, "without a newer enqueue the withdrawal is our own replay");
  assertEquals(unpublishedDependencyWithdrawal(l.rows), false, "a stale generation-1 withdrawal never covers generation 2");

  // … so generation 2's eviction in a NEW merge group is classified through the canonical classifier
  // (which could suppress it as a withdrawal replay) and is a fresh, counted re-queue with its comment.
  const rm2: QueueRemovalEvent = { reason: "failed_checks", actorLogin: "", actorType: "", createdAt: l.at() };
  const second = await withGithubRuns("gh-readonly-queue/main/pr-7-g2", { name: "lint", log: "registry timeout", url: "https://example.com/runs/2/job/1" }, () =>
    classifyMergeGroupEviction(l.data, PR, st(), "t", async () => [rm2]),
  );
  assert(second !== null && !isWithdrawalReplay(second) && "record" in second, "the late withdrawal does not suppress the new group's eviction");
  assertEquals([second.decision, second.removal, second.fresh], ["transient", "failed_checks", true]);
  const fx2 = await applyEvictionEffects(PR.repo, PR.number, "", {}, second, post);
  assertEquals(posted.length, 2, "the new group's comment is not suppressed as a duplicate");
  assertStringIncludes(posted[1] ?? "", "[lint](https://example.com/runs/2/job/1)");
  assertEquals(retriesUsed(l.rows), 2);
  await evicted(fx2.dequeuedAs);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  // The engine's own transient-retry counter is untouched by evictions (the ledger owns that budget).
  assertEquals(liveVars(engine).mergeRetryRound, 0);

  // ── 3. re-enqueued (generation 3), then a PERSON removes it from the queue.
  await ready();
  assertEquals(merges(), 3, "the second counted re-queue attempts the merge again");
  l.add("queued", "enqueued");
  const manual = await classifyMergeGroupEviction(l.data, PR, st(), "", async () => [{ reason: "", actorLogin: "octocat", actorType: "User", createdAt: l.at() }]);
  assert(manual !== null && !isWithdrawalReplay(manual) && "record" in manual);
  assertEquals([manual.decision, manual.removal, manual.fresh], ["manual", "manual", true]);
  const fx3 = await applyEvictionEffects(PR.repo, PR.number, "", {}, manual, post);
  assertEquals([fx3.dequeuedAs, posted.length], ["manual", 2]); // a person's removal posts no re-queue comment
  await evicted(fx3.dequeuedAs);
  // The waiting_merge pass routes the pending manual decision as `dequeued-manual`, never `ready`.
  assertEquals(pendingSkewRoute(l.rows, HEAD)?.decision, "manual");
  const brief = skewRouteOverride(l.rows, HEAD, "main");
  assert(brief !== null);
  await engine.publishMessage({
    name: "merge-ready",
    correlationKey: PR.pr_key,
    variables: { mergeState: MANUAL_DEQUEUE_STATE, failingChecks: brief.failingChecks, failingChecksList: brief.failingChecksList },
  });
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertEquals(merges(), 3, "a manually dequeued PR is not re-queued");
  assertStringIncludes(String(escalation().question ?? ""), "@octocat", "the escalation names who removed it");

  // ── 4. the manual removal, replays and re-arms charged nothing: exactly the two infra re-queues
  // are counted. Both boundaries are asserted at the SAME configured `CAP` the recorder used: with
  // `MERGE_RETRY_MAX` re-queues spent the next counted eviction caps, and with one fewer it re-queues.
  assertEquals(retriesUsed(l.rows), MERGE_RETRY_MAX);
  const probe = { head: HEAD, headGreen: true, failures: [{ name: "job-x", excerpt: "" }], attribution: "unattributed" as const, ownFailing: [] };
  assertEquals(decideEviction(l.rows, probe, CAP), "cap");
  const lastRequeue = l.rows.findLastIndex((r) => r.outcome === MERGE_GROUP_FAILED_OUTCOME && /"decision":"(transient|innocent)"/.test(r.detail));
  const oneFewer = l.rows.filter((_, i) => i !== lastRequeue);
  assertEquals(retriesUsed(oneFewer), MERGE_RETRY_MAX - 1);
  assertEquals(decideEviction(oneFewer, probe, CAP), "transient");

  // ── 5. issue #1941: the cap boundary through the CANONICAL classifier too. A third infra eviction
  // in a new merge group (generation 4), with the budget spent, is classified `cap` by
  // `classifyMergeGroupEviction` — the same cap the recorder and `decideEviction` used above.
  l.add("queued", "enqueued");
  const rm4: QueueRemovalEvent = { reason: "failed_checks", actorLogin: "github-merge-queue", actorType: "Bot", createdAt: l.at() };
  const third = await withGithubRuns("gh-readonly-queue/main/pr-7-g4", { name: "lint", log: "registry timeout", url: "https://example.com/runs/4/job/1" }, () =>
    classifyMergeGroupEviction(l.data, PR, st(), "t", async () => [rm4]),
  );
  assert(third !== null && !isWithdrawalReplay(third) && "record" in third, "the third eviction is classified");
  assertEquals([third.decision, third.removal, third.fresh], ["cap", "failed_checks", true]);
  assertEquals(retriesUsed(l.rows), MERGE_RETRY_MAX, "a capped eviction consumes no further retry");
});
