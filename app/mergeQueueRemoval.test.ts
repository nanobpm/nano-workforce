// Issue #1465: a merge-queue removal is handled by its REASON — failed checks (fix round when the
// failure is the PR's own, else re-queue against `mergeRetryMax`), conflict / base change (re-arm →
// rebase → re-queue), or a person (escalate, never re-queue) — and `mergeStatus` reports
// `dequeued:<reason>` instead of a stale `queued`.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { parseQueueRemovalNodes } from "./github.ts";
import {
  decideEviction,
  MERGE_GROUP_FAILED_OUTCOME,
  MERGE_GROUP_ROUTED_OUTCOME,
  type EvictionDecision,
  evictionRecord,
  mergeGroupWaitReason,
  type MergeGroupFailure,
  pendingSkewRoute,
  recordManualRemoval,
  recordMergeGroupEviction,
  routedRow,
  skewRouteOverride,
} from "./mergeGroupSkew.ts";
import { classifyQueueRemoval, dequeuedMergeStatus, latestRemovalSince, normaliseRemovalReason } from "./mergeQueueRemoval.ts";
import { requeueComment } from "./mergeStage.ts";

const HEAD = "a".repeat(40);
const ev = (reason: string, actorLogin = "", actorType = "", createdAt = "2026-12-01T00:04:00Z") => ({ reason, actorLogin, actorType, createdAt });

test("classifyQueueRemoval: each removal reason maps to its handling kind", () => {
  assertEquals(classifyQueueRemoval(ev("failed_checks")), "failed_checks");
  assertEquals(classifyQueueRemoval(ev("FAILED_CHECKS", "octocat", "User")), "failed_checks");
  assertEquals(classifyQueueRemoval(ev("Merge conflict")), "conflict");
  assertEquals(classifyQueueRemoval(ev("base branch changed")), "base_changed");
  assertEquals(classifyQueueRemoval(ev("manually removed", "octocat", "User")), "manual");
  // A person with no recognised reason is a deliberate human dequeue …
  assertEquals(classifyQueueRemoval(ev("", "octocat", "User")), "manual");
  // … but the queue itself / a bot is not.
  assertEquals(classifyQueueRemoval(ev("", "", "")), "other");
  assertEquals(classifyQueueRemoval(ev("", "mergify[bot]", "Bot")), "other");
  assertEquals(normaliseRemovalReason("  Failed checks! "), "failed_checks");
});

test("latestRemovalSince ignores a removal from an earlier enqueue", () => {
  const old = ev("failed_checks", "", "", "2026-12-01T00:04:00Z");
  const cur = ev("", "octocat", "User", "2026-12-01T00:55:00Z");
  assertEquals(latestRemovalSince([cur, old], "2026-12-01T00:39:00Z"), cur);
  assertEquals(latestRemovalSince([old], "2026-12-01T00:39:00Z"), null);
  assertEquals(latestRemovalSince([old, cur], null), cur);
});

test("parseQueueRemovalNodes reads RemovedFromMergeQueueEvent nodes only", () => {
  const parsed = parseQueueRemovalNodes([
    { __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-01T00:04:00Z", reason: "failed_checks", actor: { __typename: "User", login: "octocat" } },
    { __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-01T00:05:00Z", reason: null, actor: null },
    { __typename: "SomethingElse" },
    null,
  ]);
  assertEquals(parsed, [
    { createdAt: "2026-12-01T00:04:00Z", reason: "failed_checks", actorLogin: "octocat", actorType: "User" },
    { createdAt: "2026-12-01T00:05:00Z", reason: "", actorLogin: "", actorType: "" },
  ]);
});

test("mergeStatus reflects reality after a removal", () => {
  assertEquals(dequeuedMergeStatus("failed_checks"), "dequeued:failed_checks");
  assertEquals(dequeuedMergeStatus("manual"), "dequeued:manual");
});

const flaky: MergeGroupFailure = { name: "test (macos)", excerpt: "runner hung in setup", url: "https://github.com/o/r/actions/runs/1/job/2" };

test("failed_checks: a failure the PR's own head also has routes to a fix round at once", () => {
  const cur = { head: HEAD, headGreen: false, failures: [flaky], attribution: "unattributed" as const, ownFailing: ["test (macos)"] };
  assertEquals(decideEviction([], cur), "own-failure");
});

test("failed_checks: a failure in code the PR touches routes to a fix round at once", () => {
  assertEquals(decideEviction([], { head: HEAD, headGreen: true, failures: [flaky], attribution: "culprit" }), "own-failure");
});

test("failed_checks: an unrelated / runner failure re-queues, and the comment links the failing job", () => {
  assertEquals(decideEviction([], { head: HEAD, headGreen: true, failures: [flaky], attribution: "unattributed", ownFailing: [] }), "transient");
  const body = requeueComment([flaky], "transient");
  assertEquals(body.includes("[test (macos)](https://github.com/o/r/actions/runs/1/job/2)"), true);
  assertEquals(body.includes("<!-- nano-agent -->"), true);
});

test("own-failure is routed (never re-queued) through the shared skew override", () => {
  const rows = [{ id: 1, outcome: MERGE_GROUP_FAILED_OUTCOME, detail: JSON.stringify(evictionRecord(HEAD, [flaky], "culprit", "own-failure")) }];
  assertEquals(pendingSkewRoute(rows, HEAD)?.decision, "own-failure");
  assertEquals(skewRouteOverride(rows, HEAD, "main")?.failingChecksList.includes("this PR's own"), true);
  assertEquals(mergeGroupWaitReason(rows, HEAD), "merge_group_own_failure(test (macos))");
});

test("mergeRetryMax stops a PR that keeps failing: re-queues up to the budget, then caps", () => {
  const mergeRetryMax = 5;
  const cap = mergeRetryMax + 1;
  const rows: { id: number; outcome: string; detail: string }[] = [];
  const decisions: EvictionDecision[] = [];
  for (let i = 0; i < mergeRetryMax + 1; i++) {
    // A different failing job each time: never a deterministic skew, so only the budget stops it.
    const f: MergeGroupFailure = { name: `job-${i}`, excerpt: "" };
    const d = decideEviction(rows, { head: HEAD, headGreen: true, failures: [f], attribution: "unattributed", ownFailing: [] }, cap);
    decisions.push(d);
    rows.push({ id: i + 1, outcome: MERGE_GROUP_FAILED_OUTCOME, detail: JSON.stringify(evictionRecord(HEAD, [f], "unattributed", d)) });
  }
  assertEquals(decisions.slice(0, mergeRetryMax), Array(mergeRetryMax).fill("transient"));
  assertEquals(decisions[mergeRetryMax], "cap");
  assertEquals(pendingSkewRoute(rows, HEAD)?.decision, "cap");
});

test("recordMergeGroupEviction honours the passed retry budget and reports fresh vs. replayed", async () => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  const ports = {
    lockKey: "o/r#9",
    readRows: async () => rows,
    fetchFailures: async () => ({ failures: [{ ...flaky, name: `j${rows.length}` }], group: `gh-readonly-queue/main/pr-9-g${rows.length}` }),
    prFiles: async () => ["app/x.ts"],
    otherPrFiles: async () => [],
    insert: async (r: { outcome: string; method: string; detail: string }) => {
      rows.push({ id: rows.length + 1, outcome: r.outcome, detail: r.detail });
    },
  };
  const st = { headRefOid: HEAD, failingCheckNames: [] };
  const first = await recordMergeGroupEviction(ports, st, null, 2);
  assertEquals([first?.decision, first?.fresh, first?.failures[0]?.url], ["transient", true, flaky.url]);
  assertEquals((await recordMergeGroupEviction(ports, st, null, 2))?.decision, "cap");
});

test("manual: a person's removal records a `manual` decision once, escalates, and never re-queues", async () => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  const ports = {
    lockKey: "o/r#7",
    readRows: async () => rows,
    insert: async (r: { outcome: string; method: string; detail: string }) => {
      rows.push({ id: rows.length + 1, outcome: r.outcome, detail: r.detail });
    },
  };
  const removal = { createdAt: "2026-12-01T00:55:00Z", actorLogin: "octocat", reason: "" };
  const a = await recordManualRemoval(ports, HEAD, removal);
  const b = await recordManualRemoval(ports, HEAD, removal);
  assertEquals([a?.decision, a?.fresh, b?.fresh, rows.length], ["manual", true, false, 1]);
  const route = skewRouteOverride(rows, HEAD, "main");
  assertEquals(route?.route.decision, "manual");
  assertEquals(route?.failingChecksList.includes("@octocat"), true);
  assertEquals(mergeGroupWaitReason(rows, HEAD), "merge_queue_removed_manually");
  // A manual removal never counts against the retry budget …
  assertEquals(decideEviction(rows, { head: HEAD, headGreen: true, failures: [flaky], attribution: "unattributed" }, 2), "transient");
  // … and once routed (escalated), it is consumed.
  assertEquals(pendingSkewRoute([...rows, { id: 2, outcome: MERGE_GROUP_ROUTED_OUTCOME, detail: HEAD }], HEAD), null);
});

test("applyEvictionEffects: one shared effect set — a fresh re-queue comments once, a replay does not (#1465 review)", async () => {
  const { applyEvictionEffects } = await import("./mergeStage.ts");
  const posted: string[] = [];
  const post = async (_r: string, _n: number | string, _t: string, body: string) => {
    posted.push(body);
  };
  const record = { head: "a", checks: ["ci"], attribution: "unattributed" as const, decision: "transient" as const, excerpt: "" };
  const skew = { decision: "transient" as const, record, fresh: true, failures: [{ name: "ci", excerpt: "", url: "https://example.com/j/1" }], removal: "failed_checks" as const };
  const a = await applyEvictionEffects("o/r", 1, "", {}, skew, post);
  assertEquals(a.dequeuedAs, "failed_checks");
  assertEquals(posted.length, 1);
  await applyEvictionEffects("o/r", 1, "", {}, { ...skew, fresh: false }, post);
  assertEquals(posted.length, 1);
  assertEquals((await applyEvictionEffects("o/r", 1, "", { mergeStateStatus: "DIRTY" }, null, post)).dequeuedAs, "conflict");
});

test("applyEvictionEffects: a stalled re-queue comment POST is bounded and never blocks the eviction handoff (#1465 review)", async () => {
  const { applyEvictionEffects } = await import("./mergeStage.ts");
  const record = { head: "a", checks: ["ci"], attribution: "unattributed" as const, decision: "transient" as const, excerpt: "" };
  const skew = { decision: "transient" as const, record, fresh: true, failures: [{ name: "ci", excerpt: "" }], removal: "failed_checks" as const };
  const hang = () => new Promise<unknown>(() => {});
  const out = await applyEvictionEffects("o/r", 1, "", {}, skew, hang, 20);
  assertEquals(out.dequeuedAs, "failed_checks");
  const thrown = () => {
    throw new Error("sync boom");
  };
  assertEquals((await applyEvictionEffects("o/r", 1, "", {}, skew, thrown, 20)).dequeuedAs, "failed_checks");
});

test("applyEvictionEffects: a known removal reason with no recorded eviction keeps its reason (issue #1465 review)", async () => {
  const { applyEvictionEffects } = await import("./mergeStage.ts");
  const post = async () => undefined;
  assertEquals((await applyEvictionEffects("o/r", 1, "", {}, { decision: null, removal: "base_changed" }, post)).dequeuedAs, "base_changed");
});

const auditPorts = (over: Record<string, unknown> = {}) => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  const ports = {
    lockKey: `o/r#${Math.random()}`,
    readRows: async () => rows,
    fetchFailures: async (): Promise<{ failures: MergeGroupFailure[]; group: string } | null> => ({ failures: [flaky], group: "" }),
    prFiles: async (): Promise<string[] | null> => ["app/x.ts"],
    otherPrFiles: async (): Promise<string[][]> => [],
    insert: async (r: { outcome: string; method: string; detail: string }) => {
      rows.push({ id: rows.length + 1, outcome: r.outcome, detail: r.detail });
    },
    ...over,
  };
  return { rows, ports };
};

test("a routing marker for an older decision never consumes a newer manual removal (#1465 review)", async () => {
  const skew = { ...evictionRecord(HEAD, [flaky], "unattributed", "skew"), group: "gh-readonly-queue/main/pr-1-g1" };
  const manual = { ...evictionRecord(HEAD, [], "unattributed", "manual"), group: "removal:2026-12-01T00:10:00Z" };
  const rows = [
    { id: 1, outcome: MERGE_GROUP_FAILED_OUTCOME, detail: JSON.stringify(skew) },
    { id: 2, outcome: MERGE_GROUP_FAILED_OUTCOME, detail: JSON.stringify(manual) },
    { id: 3, ...routedRow(HEAD, skew) },
  ];
  assertEquals(pendingSkewRoute(rows, HEAD)?.decision, "manual");
  assertEquals(mergeGroupWaitReason(rows, HEAD), "merge_queue_removed_manually");
  // Routing the manual decision itself consumes it.
  assertEquals(pendingSkewRoute([...rows, { id: 4, ...routedRow(HEAD, manual) }], HEAD), null);
});

test("a recovered alias of an already-recorded removal is persisted, so it never counts twice (#1465 review)", async () => {
  let read: { failures: MergeGroupFailure[]; group: string } | null = null;
  const { rows, ports } = auditPorts({ fetchFailures: async () => read });
  const st = { headRefOid: HEAD, failingCheckNames: [] };
  await recordMergeGroupEviction(ports, st, null, 9, "removal:t1"); // unreadable jobs
  read = { failures: [flaky], group: "gh-readonly-queue/main/pr-1-G" };
  assertEquals((await recordMergeGroupEviction(ports, st, null, 9, "removal:t1"))?.fresh, false);
  // Timeline now unreadable: only the alias G is available.
  const again = await recordMergeGroupEviction(ports, st, null, 9, null);
  assertEquals([again?.fresh, rows.filter((r) => r.outcome === MERGE_GROUP_FAILED_OUTCOME).length], [false, 1]);
});

test("a failed file-attribution lookup still records the confirmed removal (#1465 review)", async () => {
  const boom = async () => {
    throw new Error("github pr files truncated");
  };
  const { rows, ports } = auditPorts({ prFiles: boom });
  const out = await recordMergeGroupEviction(ports, { headRefOid: HEAD, failingCheckNames: [] }, null, 1, "removal:t2");
  assertEquals([out?.decision, rows.length], ["cap", 1]);
  const other = auditPorts({ otherPrFiles: boom });
  assertEquals((await recordMergeGroupEviction(other.ports, { headRefOid: HEAD, failingCheckNames: [] }, null, 9, "removal:t3"))?.fresh, true);
});

test("token transport: unknown head checks are read directly, and unknown is never green (#1465 review)", async () => {
  const st = { headRefOid: HEAD, failingCheckNames: [], failingChecks: -1 };
  const own = auditPorts({ headFailingChecks: async () => [flaky.name] });
  assertEquals((await recordMergeGroupEviction(own.ports, st, null, 9))?.decision, "own-failure");
  // Unreadable head: a repeat same-check failure is NOT skew (head not known green).
  const prior = { ...evictionRecord(HEAD, [flaky], "unattributed", "transient"), group: "g0" };
  const unk = auditPorts({ headFailingChecks: async () => null, fetchFailures: async () => ({ failures: [flaky], group: "g1" }) });
  unk.rows.push({ id: 1, outcome: MERGE_GROUP_FAILED_OUTCOME, detail: JSON.stringify(prior) });
  assertEquals((await recordMergeGroupEviction(unk.ports, st, null, 9))?.decision, "transient");
  const green = auditPorts({ headFailingChecks: async () => [], fetchFailures: async () => ({ failures: [flaky], group: "g1" }) });
  green.rows.push({ id: 1, outcome: MERGE_GROUP_FAILED_OUTCOME, detail: JSON.stringify(prior) });
  assertEquals((await recordMergeGroupEviction(green.ports, st, null, 9))?.decision, "skew");
});
