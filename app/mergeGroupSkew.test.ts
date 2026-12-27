// Issue #1391: a deterministic merge-group failure (skew vs main) must route to a fix round instead
import assert from "node:assert/strict";
// of re-enqueueing forever; a transient one still re-enqueues; an innocent batch-mate re-enqueues
// but still spends the retry budget (issue #1465).
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import {
  disambiguateByTrialMerge,
  INNOCENT_CYCLE_CAP,
  isMergeGroupPending,
  attributeFailure,
  replayableSkewRoute,
  routedRow,
  skewRouteOverride,
  decideEviction,
  EVICTION_CYCLE_CAP,
  evictAndRecordUnderLock,
  isManualRemovalVetoed,
  recordManualRemoval,
  recordUnmetCondition,
  evictionRecord,
  MERGE_GROUP_FAILED_OUTCOME,
  MERGE_GROUP_ROUTED_OUTCOME,
  mergeGroupWaitReason,
  pendingSkewRoute,
  recordMergeGroupEviction,
  skewFixBrief,
  type EvictionDecision,
  type MergeGroupFailure,
} from "./mergeGroupSkew.ts";
import { holdsSerialQueue } from "./serialTx.ts";

const HEAD = "a".repeat(40);
const mig: MergeGroupFailure = { name: "check-migrations", excerpt: "duplicate prefix 175: db/migrations/175_foo.sql" };
const lint: MergeGroupFailure = { name: "lint", excerpt: "" };

function row(id: number, failures: MergeGroupFailure[], decision: EvictionDecision, head = HEAD) {
  return {
    id,
    outcome: MERGE_GROUP_FAILED_OUTCOME,
    detail: JSON.stringify(evictionRecord(head, failures, decision === "innocent" ? "innocent" : "unattributed", decision)),
  };
}

test("first deterministic eviction re-enqueues; the second with the same check on a green, unchanged head is skew", () => {
  const cur = { head: HEAD, headGreen: true, failures: [mig], attribution: "unattributed" as const };
  assertEquals(decideEviction([], cur), "transient");
  assertEquals(decideEviction([row(1, [mig], "transient")], cur), "skew");
});

test("transient: a different failure, a red head, or a changed head still re-enqueues", () => {
  assertEquals(decideEviction([row(1, [lint], "transient")], { head: HEAD, headGreen: true, failures: [mig], attribution: "unattributed" }), "transient");
  assertEquals(decideEviction([row(1, [mig], "transient")], { head: HEAD, headGreen: false, failures: [mig], attribution: "unattributed" }), "transient");
  assertEquals(decideEviction([row(1, [mig], "transient", "b".repeat(40))], { head: HEAD, headGreen: true, failures: [mig], attribution: "unattributed" }), "transient");
  // Not a check failure at all (conflict / manual dequeue).
  assertEquals(decideEviction([row(1, [mig], "transient")], { head: HEAD, headGreen: true, failures: [], attribution: "unattributed" }), "transient");
});

test("the evict→re-enqueue cycle is capped without a head change", () => {
  const rows = [row(1, [lint], "transient"), row(2, [{ name: "test", excerpt: "" }], "transient")];
  assertEquals(EVICTION_CYCLE_CAP, 3);
  assertEquals(decideEviction(rows, { head: HEAD, headGreen: true, failures: [mig], attribution: "unattributed" }), "cap");
});

test("innocent batch-mates re-enqueue but spend the retry budget; they are no skew evidence; a routing marker resets", () => {
  const cur = { head: HEAD, headGreen: true, failures: [mig], attribution: "innocent" as const };
  assertEquals(decideEviction([row(1, [mig], "transient")], cur), "innocent");
  // Issue #1465 review: repeated innocent evictions count toward the cap — never re-queue forever.
  assertEquals(decideEviction([row(1, [mig], "innocent"), row(2, [mig], "innocent")], cur), "cap");
  // Innocent rows are no evidence of a skew on this PR.
  const counted = { ...cur, attribution: "unattributed" as const };
  assertEquals(decideEviction([row(1, [mig], "innocent")], counted), "transient");
  assertEquals(decideEviction([row(1, [mig], "transient"), { id: 2, outcome: MERGE_GROUP_ROUTED_OUTCOME, detail: HEAD }], counted), "transient");
});

test("own-head failure wins over an innocent attribution (issue #1465 review)", () => {
  const cur = { head: HEAD, headGreen: false, failures: [mig], attribution: "innocent" as const, ownFailing: ["check-migrations"] };
  assertEquals(decideEviction([], cur), "own-failure");
});

test("a manual dequeue stays pending across a head change until routed (issue #1465 review)", () => {
  const manual = { id: 1, outcome: MERGE_GROUP_FAILED_OUTCOME, detail: JSON.stringify({ head: HEAD, checks: [], attribution: "unattributed", decision: "manual", excerpt: "removed by @x" }) };
  assertEquals(pendingSkewRoute([manual], "b".repeat(40))?.decision, "manual");
  assertEquals(pendingSkewRoute([manual, { id: 2, outcome: MERGE_GROUP_ROUTED_OUTCOME, detail: HEAD }], "b".repeat(40)), null);
  // A check-failure decision still expires on a head change.
  assertEquals(pendingSkewRoute([row(1, [mig], "skew")], "b".repeat(40)), null);
});

test("attribution: the log naming our file is culprit; naming a batch-mate's, or another PR's group, is innocent", () => {
  const failures = [mig];
  assertEquals(attributeFailure({ failures, prFiles: ["db/migrations/175_foo.sql"], otherPrFiles: [] }), "culprit");
  assertEquals(attributeFailure({ failures, prFiles: ["app/x.ts"], otherPrFiles: [["db/migrations/175_foo.sql"]] }), "innocent");
  // No positive evidence naming a batch-mate (e.g. inconclusive logs) is NEVER innocence (PR #1395 review).
  assertEquals(attributeFailure({ failures, prFiles: ["app/x.ts"], otherPrFiles: [] }), "unattributed");
  assertEquals(attributeFailure({ failures: [{ name: "ci", excerpt: "" }], prFiles: ["app/x.ts"], otherPrFiles: [["db/migrations/175_foo.sql"]] }), "unattributed");
});

test("pendingSkewRoute: routes a skew decision once per head, never after a head change", () => {
  const rows = [row(1, [mig], "transient"), row(2, [mig], "skew")];
  const rec = pendingSkewRoute(rows, HEAD);
  assertEquals(rec?.decision, "skew");
  assertEquals(pendingSkewRoute(rows, "c".repeat(40)), null);
  assertEquals(pendingSkewRoute([...rows, { id: 3, outcome: MERGE_GROUP_ROUTED_OUTCOME, detail: HEAD }], HEAD), null);
  assertEquals(pendingSkewRoute([row(1, [mig], "transient")], HEAD), null);
  const brief = skewFixBrief(rec ?? evictionRecord(HEAD, [], "unattributed", "skew"), "main");
  assertEquals(brief.startsWith("check-migrations — "), true);
  assertEquals(brief.includes("latest `main`"), true);
  assertEquals(brief.includes("175_foo.sql"), true);
});

test("waitReason names the merge-group state", () => {
  assertEquals(mergeGroupWaitReason([]), null);
  assertEquals(mergeGroupWaitReason([row(1, [mig], "transient")]), "merge_group_failed(check-migrations)");
  assertEquals(mergeGroupWaitReason([row(1, [mig], "skew")]), "merge_group_skew(check-migrations)");
  assertEquals(mergeGroupWaitReason([row(1, [mig], "cap")]), "merge_group_evicted_cap(check-migrations)");
  assertEquals(mergeGroupWaitReason([row(1, [mig], "innocent")]), "merge_group_batchmate_failed(check-migrations)");
  assertEquals(mergeGroupWaitReason([row(1, [mig], "skew"), { id: 2, outcome: MERGE_GROUP_ROUTED_OUTCOME }]), null);
});

test("recordMergeGroupEviction: two deterministic evictions of a green head record skew, which the merge pass then routes", async () => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  const ports = {
    lockKey: "t",
    readRows: async () => rows,
    fetchFailures: async () => ({ failures: [mig], group: `gh-readonly-queue/main/pr-1-g${rows.length}` }),
    prFiles: async () => ["app/x.ts"],
    otherPrFiles: async () => [],
    insert: async (r: { outcome: string; method: string; detail: string }) => {
      rows.push({ id: rows.length + 1, outcome: r.outcome, detail: r.detail });
    },
  };
  const st = { headRefOid: HEAD, failingCheckNames: [] };
  assertEquals((await recordMergeGroupEviction(ports, st, null))?.decision, "transient");
  assertEquals(pendingSkewRoute(rows, HEAD), null);
  assertEquals((await recordMergeGroupEviction(ports, st, null))?.decision, "skew");
  assertEquals(pendingSkewRoute(rows, HEAD)?.checks, ["check-migrations"]);
  // No readable merge-group failure → nothing recorded; the eviction re-arms as before.
  assertEquals(await recordMergeGroupEviction({ ...ports, fetchFailures: async () => null }, st, null), null);
  assertEquals(rows.length, 2);
});

test("recordMergeGroupEviction: a batch-mate's failure is recorded innocent, then caps the re-queues", async () => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  const ports = {
    lockKey: "t",
    readRows: async () => rows,
    fetchFailures: async () => ({ failures: [mig], group: `gh-readonly-queue/main/pr-1-g${rows.length}` }),
    prFiles: async () => ["app/other.ts"],
    otherPrFiles: async () => [["db/migrations/175_foo.sql"]],
    insert: async (r: { outcome: string; method: string; detail: string }) => {
      rows.push({ id: rows.length + 1, outcome: r.outcome, detail: r.detail });
    },
  };
  const st = { headRefOid: HEAD, failingCheckNames: [] };
  for (let i = 0; i < EVICTION_CYCLE_CAP - 1; i++) assertEquals((await recordMergeGroupEviction(ports, st, null))?.decision, "innocent");
  assertEquals(pendingSkewRoute(rows, HEAD), null);
  assertEquals((await recordMergeGroupEviction(ports, st, null))?.decision, "cap");
});

test("recordMergeGroupEviction: a retried classification of the SAME merge group never double-counts (PR #1395 review)", async () => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  const ports = {
    lockKey: "t",
    readRows: async () => rows,
    fetchFailures: async () => ({ failures: [mig], group: "gh-readonly-queue/main/pr-1-abc" }),
    prFiles: async () => ["app/x.ts"],
    otherPrFiles: async () => [],
    insert: async (r: { outcome: string; method: string; detail: string }) => {
      rows.push({ id: rows.length + 1, outcome: r.outcome, detail: r.detail });
    },
  };
  const st = { headRefOid: HEAD, failingCheckNames: [] };
  for (let i = 0; i < 4; i++) assertEquals((await recordMergeGroupEviction(ports, st, null))?.decision, "transient");
  assertEquals(rows.length, 1);
  assertEquals(pendingSkewRoute(rows, HEAD), null);
});

test("skewRouteOverride: the shared poller/timer gate surfaces a pending skew as blocked with the fix brief", () => {
  const rows = [row(1, [mig], "transient"), row(2, [mig], "skew")];
  const o = skewRouteOverride(rows, HEAD, "main");
  if (o === null) throw new Error("expected a pending route");
  assertEquals(o.failingChecks, 1);
  assertEquals(o.failingChecksList.includes("check-migrations"), true);
  assertEquals(skewRouteOverride([...rows, { id: 3, ...routedRow(HEAD, o.route) }], HEAD, "main"), null);
  assertEquals(skewRouteOverride(rows, "other-head", "main"), null);
});

test("attribution: one batch-mate-attributed job beside an unattributed one is NOT innocent (#1395 review)", () => {
  const unknown: MergeGroupFailure = { name: "test", excerpt: "AssertionError: expected 1 to equal 2" };
  const other = [["db/migrations/175_foo.sql"]];
  assertEquals(attributeFailure({ failures: [mig, unknown], prFiles: ["app/x.ts"], otherPrFiles: other }), "unattributed");
  assertEquals(attributeFailure({ failures: [mig, { ...mig, name: "lint" }], prFiles: ["app/x.ts"], otherPrFiles: other }), "innocent");
});

test("replayableSkewRoute: a retry of the job that consumed the decision replays it (#1395 review)", () => {
  const rows = [row(1, [mig], "transient"), row(2, [mig], "skew")];
  const first = replayableSkewRoute(rows, HEAD, "main", "42");
  assertEquals(first?.alreadyRouted, false);
  assertEquals(first?.route.decision, "skew");
  const consumed = [...rows, { id: 3, ...routedRow(HEAD, first!.route, "42") }];
  // The same job retried: replays `skew` without writing a second marker.
  const retry = replayableSkewRoute(consumed, HEAD, "main", "42");
  assertEquals(retry?.alreadyRouted, true);
  assertEquals(retry?.route.decision, "skew");
  // A different job sees the decision consumed.
  assertEquals(replayableSkewRoute(consumed, HEAD, "main", "43"), null);
});

test("recordMergeGroupEviction: concurrent classifiers of one merge group (poller + landed probe) record it once", async () => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const ports = {
    lockKey: "o/r#1",
    readRows: async () => [...rows],
    fetchFailures: async () => ({ failures: [mig], group: "gh-readonly-queue/main/pr-1-g0" }),
    prFiles: async () => {
      await tick();
      return ["db/migrations/175_foo.sql"];
    },
    otherPrFiles: async () => [],
    insert: async (r: { outcome: string; method: string; detail: string }) => {
      rows.push({ id: rows.length + 1, outcome: r.outcome, detail: r.detail });
    },
  };
  const st = { headRefOid: HEAD, failingCheckNames: [] };
  const [a, b] = await Promise.all([recordMergeGroupEviction(ports, st, null), recordMergeGroupEviction(ports, st, null)]);
  assertEquals(rows.length, 1);
  // The log names the PR's own file → its own failure (issue #1465), recorded once.
  assertEquals([a?.decision, b?.decision], ["own-failure", "own-failure"]);
});


test("cap: counted evictions accumulate per PR across retries with new heads (#1395 answer)", () => {
  const mig = { name: "check-migrations", excerpt: "" };
  const rows = [row(1, [mig], "transient", "b".repeat(40)), row(2, [mig], "transient", "c".repeat(40))];
  assertEquals(decideEviction(rows, { head: HEAD, headGreen: true, failures: [mig], attribution: "unattributed" }), "cap");
});

test("an unconsumed manual dequeue is not masked by a LATER check-failure record (issue #1465 review)", () => {
  const manual = { id: 1, outcome: MERGE_GROUP_FAILED_OUTCOME, detail: JSON.stringify({ head: HEAD, checks: [], attribution: "unattributed", decision: "manual", excerpt: "removed by @x" }) };
  assertEquals(pendingSkewRoute([manual, row(2, [mig], "transient")], HEAD)?.decision, "manual");
  assertEquals(pendingSkewRoute([manual, row(2, [mig], "transient", "b".repeat(40))], HEAD)?.decision, "manual");
  // A routing marker after the manual still consumes it.
  assertEquals(pendingSkewRoute([manual, { id: 2, outcome: MERGE_GROUP_ROUTED_OUTCOME, detail: HEAD }, row(3, [mig], "transient")], HEAD), null);
});

test("recordMergeGroupEviction: a confirmed check-failure removal with no readable job is still recorded and capped (issue #1465 review)", async () => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  const ports = {
    lockKey: "t-nojob",
    readRows: async () => rows,
    fetchFailures: async () => null,
    prFiles: async () => [],
    otherPrFiles: async () => [],
    insert: async (r: { outcome: string; method: string; detail: string }) => {
      rows.push({ id: rows.length + 1, outcome: r.outcome, detail: r.detail });
    },
  };
  const st = { headRefOid: HEAD, failingCheckNames: [] };
  assertEquals((await recordMergeGroupEviction(ports, st, null, 2, "removal:t1"))?.decision, "transient");
  // The same removal event re-classified never re-counts.
  assertEquals((await recordMergeGroupEviction(ports, st, null, 2, "removal:t1"))?.fresh, false);
  assertEquals((await recordMergeGroupEviction(ports, st, null, 2, "removal:t2"))?.decision, "cap");
  // Zero retry budget: the first unreadable check-failure removal already caps.
  rows.length = 0;
  assertEquals((await recordMergeGroupEviction(ports, st, null, 1, "removal:t3"))?.decision, "cap");
});

test("recordMergeGroupEviction: a confirmed removal whose diagnostic read REJECTS is still counted (issue #1465 review)", async () => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  const ports = {
    lockKey: "rej",
    readRows: async () => rows,
    fetchFailures: async (): Promise<null> => {
      throw new Error("Actions API timeout");
    },
    prFiles: async () => [],
    otherPrFiles: async () => [],
    insert: async (r: { outcome: string; method: string; detail: string }) => {
      rows.push({ id: rows.length + 1, outcome: r.outcome, detail: r.detail });
    },
  };
  const st = { headRefOid: HEAD, failingCheckNames: [] };
  assertEquals((await recordMergeGroupEviction(ports, st, null, 1, "removal:t1"))?.decision, "cap");
  assertEquals(rows.length, 1);
  // Without a confirmed removal the rejection still propagates (nothing to count).
  await assert.rejects(recordMergeGroupEviction({ ...ports, lockKey: "rej2" }, st, null));
});

test("recordMergeGroupEviction: one removal keeps one identity whether or not its jobs are readable (issue #1465 review)", async () => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  let readable = false;
  const ports = {
    lockKey: "stable",
    readRows: async () => rows,
    fetchFailures: async () => (readable ? { failures: [mig], group: "gh-readonly-queue/main/pr-1-x" } : null),
    prFiles: async () => [],
    otherPrFiles: async () => [],
    insert: async (r: { outcome: string; method: string; detail: string }) => {
      rows.push({ id: rows.length + 1, outcome: r.outcome, detail: r.detail });
    },
  };
  const st = { headRefOid: HEAD, failingCheckNames: [] };
  assertEquals((await recordMergeGroupEviction(ports, st, null, 10, "removal:t1"))?.fresh, true);
  readable = true;
  assertEquals((await recordMergeGroupEviction(ports, st, null, 10, "removal:t1"))?.fresh, false);
  assertEquals(rows.filter((r) => r.outcome === MERGE_GROUP_FAILED_OUTCOME).length, 1);
  // Readable first, then a ref-only observation (no removal identity) of the same drop: deduped via `ref`.
  const rows2: typeof rows = [];
  const p2 = { ...ports, lockKey: "stable2", readRows: async () => rows2, insert: async (r: { outcome: string; method: string; detail: string }) => void rows2.push({ id: rows2.length + 1, outcome: r.outcome, detail: r.detail }) };
  assertEquals((await recordMergeGroupEviction(p2, st, null, 10, "removal:t2"))?.fresh, true);
  assertEquals((await recordMergeGroupEviction(p2, st, null, 10))?.fresh, false);
  assertEquals(rows2.length, 1);
});

test("decideEviction: the evidence-free placeholder is never same-check skew evidence (issue #1465 review)", async () => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  const ports = {
    lockKey: "placeholder",
    readRows: async () => rows,
    fetchFailures: async () => null,
    prFiles: async () => [],
    otherPrFiles: async () => [],
    insert: async (r: { outcome: string; method: string; detail: string }) => {
      rows.push({ id: rows.length + 1, outcome: r.outcome, detail: r.detail });
    },
  };
  const st = { headRefOid: HEAD, failingCheckNames: [] };
  assertEquals((await recordMergeGroupEviction(ports, st, null, 10, "removal:a"))?.decision, "transient");
  assertEquals((await recordMergeGroupEviction(ports, st, null, 10, "removal:b"))?.decision, "transient");
});

test("recordMergeGroupEviction: distinct confirmed removals sharing a merge-group ref each count (issue #1465 review)", async () => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  const ports = {
    lockKey: "shared-ref",
    readRows: async () => rows,
    fetchFailures: async () => ({ failures: [mig], group: "gh-readonly-queue/main/pr-1-x" }),
    prFiles: async () => [],
    otherPrFiles: async () => [],
    insert: async (r: { outcome: string; method: string; detail: string }) => {
      rows.push({ id: rows.length + 1, outcome: r.outcome, detail: r.detail });
    },
  };
  const st = { headRefOid: HEAD, failingCheckNames: ["other"] };
  assertEquals((await recordMergeGroupEviction(ports, st, null, 2, "removal:t1"))?.decision, "transient");
  const second = await recordMergeGroupEviction(ports, st, null, 2, "removal:t2");
  assertEquals(second?.fresh, true);
  assertEquals(second?.decision, "cap");
});

test("recordMergeGroupEviction: a ref-only record that already learned a confirmed removal never absorbs a DISTINCT removal (issue #1465 review)", async () => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  const ports = {
    lockKey: "ref-first",
    readRows: async () => rows,
    fetchFailures: async () => ({ failures: [mig], group: "G" }),
    prFiles: async () => [],
    otherPrFiles: async () => [],
    insert: async (r: { outcome: string; method: string; detail: string }) => {
      rows.push({ id: rows.length + 1, outcome: r.outcome, detail: r.detail });
    },
  };
  const st = { headRefOid: HEAD, failingCheckNames: ["other"] };
  // G recorded before its timeline event (ref-only), then the event t1 is learned (alias, not counted).
  assertEquals((await recordMergeGroupEviction(ports, st, null, 2))?.decision, "transient");
  assertEquals((await recordMergeGroupEviction(ports, st, null, 2, "removal:t1"))?.fresh, false);
  // A distinct removal t2 sharing ref G is a new eviction and reaches the cap.
  const third = await recordMergeGroupEviction(ports, st, null, 2, "removal:t2");
  assertEquals(third?.fresh, true);
  assertEquals(third?.decision, "cap");
  // Replaying t1 or t2 never re-counts.
  assertEquals((await recordMergeGroupEviction(ports, st, null, 2, "removal:t1"))?.fresh, false);
  assertEquals((await recordMergeGroupEviction(ports, st, null, 2, "removal:t2"))?.fresh, false);
});

test("recordMergeGroupEviction: an evidence-free decision is promoted to own-failure once evidence names our file, counted once (issue #1465 review)", async () => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  let readable = false;
  const ports = {
    lockKey: "promote",
    readRows: async () => rows,
    fetchFailures: async () => (readable ? { failures: [mig], group: "gh-readonly-queue/main/pr-1-y" } : null),
    prFiles: async () => ["db/migrations/175_foo.sql"],
    otherPrFiles: async () => [],
    insert: async (r: { outcome: string; method: string; detail: string }) => {
      rows.push({ id: rows.length + 1, outcome: r.outcome, detail: r.detail });
    },
  };
  const st = { headRefOid: HEAD, failingCheckNames: [] };
  assertEquals((await recordMergeGroupEviction(ports, st, null, 10, "removal:t1"))?.decision, "transient");
  readable = true;
  const promoted = await recordMergeGroupEviction(ports, st, null, 10, "removal:t1");
  assertEquals(promoted?.decision, "own-failure");
  assertEquals(promoted?.fresh, true);
  assertEquals(pendingSkewRoute(rows, HEAD)?.decision, "own-failure");
  // A further replay neither re-promotes nor re-counts.
  assertEquals((await recordMergeGroupEviction(ports, st, null, 10, "removal:t1"))?.fresh, false);
  assertEquals(rows.filter((r) => r.outcome === MERGE_GROUP_FAILED_OUTCOME).length, 2);
  // The promoted removal still counts ONCE against the budget: cap=3 allows one more re-queue.
  assertEquals((await recordMergeGroupEviction({ ...ports, prFiles: async () => [] }, { ...st, failingCheckNames: ["x"] }, null, 3, "removal:t2"))?.decision, "transient");
});

test("replayableSkewRoute: a decision the job's marker did NOT consume is new, not a replay (issue #1465 review)", () => {
  const skew = { id: 1, outcome: MERGE_GROUP_FAILED_OUTCOME, detail: JSON.stringify({ ...evictionRecord(HEAD, [mig], "unattributed", "skew"), group: "G" }) };
  const manual = { id: 2, outcome: MERGE_GROUP_FAILED_OUTCOME, detail: JSON.stringify({ group: "removal:M", head: HEAD, checks: [], attribution: "unattributed", decision: "manual", excerpt: "removed by @x" }) };
  const skewRec = JSON.parse(skew.detail);
  const rows = [skew, manual, { id: 3, ...routedRow(HEAD, skewRec, "42") }];
  const retry = replayableSkewRoute(rows, HEAD, "main", "42");
  assertEquals(retry?.route.decision, "manual");
  assertEquals(retry?.alreadyRouted, false);
});

test("pendingSkewRoute: a marker consumes the NEWEST (promoted) record of its group, not the original (issue #1465 review)", () => {
  const rec = (id: number, decision: EvictionDecision) => ({ id, outcome: MERGE_GROUP_FAILED_OUTCOME, detail: JSON.stringify({ ...evictionRecord(HEAD, [mig], "culprit", decision), group: "R" }) });
  const promoted = JSON.parse(rec(2, "own-failure").detail);
  const rows = [rec(1, "transient"), rec(2, "own-failure"), { id: 3, ...routedRow(HEAD, promoted, "42") }];
  assertEquals(pendingSkewRoute(rows, HEAD), null);
});

test("replayableSkewRoute: a retry replays the job's NEWEST marker, not its first (issue #1465 review)", () => {
  const skew = { id: 1, outcome: MERGE_GROUP_FAILED_OUTCOME, detail: JSON.stringify({ ...evictionRecord(HEAD, [mig], "unattributed", "skew"), group: "G" }) };
  const manual = { id: 3, outcome: MERGE_GROUP_FAILED_OUTCOME, detail: JSON.stringify({ group: "removal:M", head: HEAD, checks: [], attribution: "unattributed", decision: "manual", excerpt: "removed by @x" }) };
  const rows = [skew, { id: 2, ...routedRow(HEAD, JSON.parse(skew.detail), "42") }, manual, { id: 4, ...routedRow(HEAD, JSON.parse(manual.detail), "42") }];
  const retry = replayableSkewRoute(rows, HEAD, "main", "42");
  assertEquals(retry?.route.decision, "manual");
  assertEquals(retry?.alreadyRouted, true);
});

test("pendingSkewRoute: a marker bound to the ORIGINAL record never consumes a removal recorded before a later promotion (issue #1465 review)", () => {
  const rec = (id: number, decision: EvictionDecision) => ({ id, outcome: MERGE_GROUP_FAILED_OUTCOME, detail: JSON.stringify({ ...evictionRecord(HEAD, [mig], "culprit", decision), group: "R" }) });
  const cap = rec(1, "cap");
  const manual = { id: 2, outcome: MERGE_GROUP_FAILED_OUTCOME, detail: JSON.stringify({ group: "removal:M", head: HEAD, checks: [], attribution: "unattributed", decision: "manual", excerpt: "removed by @x" }) };
  const handed = pendingSkewRoute([cap], HEAD);
  assertEquals(handed?.decision, "cap");
  if (handed === null) return;
  const rows = [cap, manual, rec(3, "own-failure"), { id: 4, ...routedRow(HEAD, handed, "42") }];
  assertEquals(pendingSkewRoute(rows, HEAD)?.decision, "manual");
});

test("replayableSkewRoute: a retry keeps the job's routed MANUAL decision over a later own-failure record (issue #1465 review)", () => {
  const manual = { id: 1, outcome: MERGE_GROUP_FAILED_OUTCOME, detail: JSON.stringify({ group: "removal:M", head: HEAD, checks: [], attribution: "unattributed", decision: "manual", excerpt: "removed by @x" }) };
  const handed = pendingSkewRoute([manual], HEAD);
  if (handed === null) throw new Error("expected manual");
  const own = (id: number) => ({ id, outcome: MERGE_GROUP_FAILED_OUTCOME, detail: JSON.stringify({ ...evictionRecord(HEAD, [mig], "culprit", "own-failure"), group: "G2" }) });
  // Appended AFTER the marker.
  const after = replayableSkewRoute([manual, { id: 2, ...routedRow(HEAD, handed, "42") }, own(3)], HEAD, "main", "42");
  assertEquals(after?.route.decision, "manual");
  assertEquals(after?.alreadyRouted, true);
  // Appended BEFORE the marker (between the read and the marker write).
  const before = replayableSkewRoute([manual, own(2), { id: 3, ...routedRow(HEAD, handed, "42") }], HEAD, "main", "42");
  assertEquals(before?.route.decision, "manual");
  assertEquals(before?.alreadyRouted, true);
});

test("attribution: an unattributed failure stays unattributed with or without batch-mates (#1472 supersedes #1395)", () => {
  const failures = [{ name: "check-migrations", excerpt: "duplicate prefix" }];
  assertEquals(attributeFailure({ failures, prFiles: ["app/x.ts"], otherPrFiles: [["app/y.ts"]] }), "unattributed");
  assertEquals(attributeFailure({ failures, prFiles: ["app/x.ts"], otherPrFiles: [] }), "unattributed");
});

// Issue #1472: a whole-repo guard test (e.g. serialTx.test.ts flagging this PR's new `db.tx(`) names
// none of the PR's files, yet the failure is the PR's own merge skew. Batch-mates being present is
// absence of evidence, never innocence.
const guard: MergeGroupFailure = { name: "typecheck + test (Node)", workflowId: "ci", excerpt: "not ok 1 - app/serialTx.test.ts\n  direct db.tx( call outside serialTx" };

test("attribution: batch-mates present + a guard-test log naming none of our files is unattributed, not innocent (#1472)", () => {
  assertEquals(attributeFailure({ failures: [guard], prFiles: ["app/unmanagedPrs.ts"], otherPrFiles: [["app/y.ts"], ["docs/z.md"]] }), "unattributed");
});

test("disambiguateByTrialMerge: the PR alone merged with the base decides an unattributed failure (#1472)", () => {
  assertEquals(disambiguateByTrialMerge("unattributed", "suite-failed"), "culprit");
  assertEquals(disambiguateByTrialMerge("unattributed", "clean"), "innocent");
  assertEquals(disambiguateByTrialMerge("unattributed", "merge-conflict"), "unattributed");
  assertEquals(disambiguateByTrialMerge("unattributed", null), "unattributed");
  // Positive log evidence is never overridden.
  assertEquals(disambiguateByTrialMerge("culprit", "clean"), "culprit");
  assertEquals(disambiguateByTrialMerge("innocent", "suite-failed"), "innocent");
});

function trialPorts(trial: "clean" | "suite-failed" | null, calls: string[][]) {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  return {
    rows,
    ports: {
      lockKey: `trial-${trial}`,
      readRows: async () => rows,
      fetchFailures: async () => ({ failures: [guard], group: `gh-readonly-queue/main/pr-1270-g${rows.length}` }),
      prFiles: async () => ["app/unmanagedPrs.ts"],
      otherPrFiles: async () => [["app/y.ts"]],
      trialMergeAlone: async (checks: readonly { name: string; workflowId: string | null }[], head: string) => {
        calls.push([...checks.map((c) => `${c.name}@${c.workflowId}`), head]);
        return trial;
      },
      insert: async (r: { outcome: string; method: string; detail: string }) => {
        rows.push({ id: rows.length + 1, outcome: r.outcome, detail: r.detail });
      },
    },
  };
}

test("recordMergeGroupEviction: the 1270 case — trial merge fails alone → culprit, an own failure routed at once (#1472, #1465)", async () => {
  const calls: string[][] = [];
  const { rows, ports } = trialPorts("suite-failed", calls);
  const st = { headRefOid: HEAD, failingCheckNames: [] };
  const first = await recordMergeGroupEviction(ports, st, null);
  // Issue #1465: a culprit attribution is the PR's own failure — no re-queue round trip first.
  assertEquals([first?.record.attribution, first?.decision], ["culprit", "own-failure"]);
  assertEquals(pendingSkewRoute(rows, HEAD)?.checks, ["typecheck + test (Node)"]);
  assertEquals(calls[0], ["typecheck + test (Node)@ci", HEAD]);
});

test("recordMergeGroupEviction: trial merge passes alone → innocent (#1472)", async () => {
  const calls: string[][] = [];
  const { ports } = trialPorts("clean", calls);
  const got = await recordMergeGroupEviction(ports, { headRefOid: HEAD, failingCheckNames: [] }, null);
  assertEquals([got?.record.attribution, got?.decision], ["innocent", "innocent"]);
});

test("recordMergeGroupEviction: without a trial result the shared-group failure is counted, not innocent (#1472)", async () => {
  const { ports } = trialPorts(null, []);
  const got = await recordMergeGroupEviction(ports, { headRefOid: HEAD, failingCheckNames: [] }, null);
  assertEquals([got?.record.attribution, got?.decision], ["unattributed", "transient"]);
});

test("liveness: INNOCENT_CYCLE_CAP innocent evictions of one unchanged head become cap and route to fix-ci (#1472)", () => {
  const cur = { head: HEAD, headGreen: true, failures: [mig], attribution: "innocent" as const };
  const innocents = Array.from({ length: INNOCENT_CYCLE_CAP - 1 }, (_, i) => row(i + 1, [mig], "innocent"));
  assertEquals(decideEviction(innocents.slice(0, -1), cur), "innocent");
  assertEquals(decideEviction(innocents, cur), "cap");
  const capRow = { id: 99, outcome: MERGE_GROUP_FAILED_OUTCOME, detail: JSON.stringify(evictionRecord(HEAD, [mig], "innocent", "cap")) };
  assertEquals(pendingSkewRoute([...innocents, capRow], HEAD)?.decision, "cap");
  // Issue #1465: only a routing marker starts the budget afresh — a head change does not, so
  // re-pushing can never reset the cap.
  assertEquals(decideEviction(innocents, { ...cur, head: "d".repeat(40) }), "cap");
  assertEquals(decideEviction([...innocents, { id: 50, outcome: MERGE_GROUP_ROUTED_OUTCOME, detail: HEAD }], cur), "innocent");
});

// Issue #1433: on 2026-12-17 PR 1268 (the culprit) and its batch-mate 1270 were BOTH recorded
// innocent with an empty excerpt, so nobody was counted and the queue stayed poisoned.
test("#1433: a batch of 2 with an empty log excerpt — neither PR is innocent", () => {
  const failures: MergeGroupFailure[] = [{ name: "test", excerpt: "" }];
  const a = ["app/openapiParamExamples.test.ts"];
  const b = ["app/other.ts"];
  assertEquals(attributeFailure({ failures, prFiles: a, otherPrFiles: [b] }), "unattributed");
  assertEquals(attributeFailure({ failures, prFiles: b, otherPrFiles: [a] }), "unattributed");
});

test("#1433: the culprit's own new test file named by the failure evidence → culprit; its batch-mate innocent", () => {
  const failures: MergeGroupFailure[] = [{ name: "test", excerpt: "app/openapiParamExamples.test.ts:12: GET /capacity jobType has no example" }];
  assertEquals(attributeFailure({ failures, prFiles: ["app/openapiParamExamples.test.ts"], otherPrFiles: [["app/other.ts"]] }), "culprit");
  assertEquals(attributeFailure({ failures, prFiles: ["app/other.ts"], otherPrFiles: [["app/openapiParamExamples.test.ts"]] }), "innocent");
});

test("#1433 e2e: a deterministic culprit with no log evidence reaches the fix-ci arm within EVICTION_CYCLE_CAP evictions while its batch-mate lands", async () => {
  const culpritFiles = ["app/openapiParamExamples.test.ts"];
  const mateFiles = ["app/other.ts"];
  const ledger = new Map<string, { id: number; outcome: string; detail: string }[]>([["culprit", []], ["mate", []]]);
  let id = 0;
  let group = 0;
  const portsFor = (pr: "culprit" | "mate", batch: string[][]) => ({
    lockKey: `e2e-${pr}`,
    readRows: async () => ledger.get(pr) ?? [],
    // The failing job's log names nobody (empty excerpt): evidence unavailable.
    fetchFailures: async () => ({ failures: [{ name: "test", excerpt: "" }], group: `gh-readonly-queue/main/pr-${pr}-g${group}` }),
    prFiles: async () => (pr === "culprit" ? culpritFiles : mateFiles),
    otherPrFiles: async () => batch,
    insert: async (r: { outcome: string; method: string; detail: string }) => {
      ledger.get(pr)?.push({ id: ++id, outcome: r.outcome, detail: r.detail });
    },
  });
  const st = { headRefOid: HEAD, failingCheckNames: [] };
  // Cycle 1: both batched, the group fails; neither is innocent — both counted (transient).
  group++;
  assertEquals((await recordMergeGroupEviction(portsFor("culprit", [mateFiles]), st, null))?.decision, "transient");
  assertEquals((await recordMergeGroupEviction(portsFor("mate", [culpritFiles]), st, null))?.decision, "transient");
  // The batch-mate lands in its next group (no culprit); the culprit fails again in ITS own groups.
  let routed: string | null = null;
  for (let i = 1; i < EVICTION_CYCLE_CAP && routed === null; i++) {
    group++;
    const got = await recordMergeGroupEviction(portsFor("culprit", []), st, null);
    if (got?.decision === "skew" || got?.decision === "cap") routed = got.decision;
  }
  assertEquals(routed !== null, true, "the culprit reaches the fix-ci arm");
  assertEquals(pendingSkewRoute(ledger.get("culprit") ?? [], HEAD) !== null, true);
  assertEquals(pendingSkewRoute(ledger.get("mate") ?? [], HEAD), null, "the batch-mate is not routed");
});

test("recordMergeGroupEviction: an incomplete group's innocence is provisional — a later sibling culprit failure still counts (issue #1433 review)", async () => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  let snapshot: { failures: (typeof mig)[]; complete: boolean } = { failures: [mig], complete: false };
  const ports = {
    lockKey: "t-incomplete",
    readRows: async () => rows,
    fetchFailures: async () => ({ failures: snapshot.failures, group: "gh-readonly-queue/main/pr-1-same", complete: snapshot.complete }),
    prFiles: async () => ["app/mine.ts"],
    otherPrFiles: async () => [["db/migrations/175_foo.sql"]],
    insert: async (r: { outcome: string; method: string; detail: string }) => {
      rows.push({ id: rows.length + 1, outcome: r.outcome, detail: r.detail });
    },
  };
  const st = { headRefOid: HEAD, failingCheckNames: [] };
  // Sibling still running, first failure names only a batchmate: nothing is finalized.
  assertEquals(isMergeGroupPending(await recordMergeGroupEviction(ports, st, null)), true, "pending, distinct from null");
  assertEquals(rows.length, 0);
  // The sibling later fails in THIS PR's file: the finished group is attributed to it.
  snapshot = { failures: [mig, { name: "test", excerpt: "app/mine.ts:3: boom" }], complete: true };
  const got = await recordMergeGroupEviction(ports, st, null);
  assertEquals(rows.length, 1);
  assertEquals(got !== null && !isMergeGroupPending(got) && got.record.attribution === "innocent", false);
});

test("recordMergeGroupEviction: a check red on both the PR head and an incomplete group is a final own-failure (issue #1465 review)", async () => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  const ports = {
    lockKey: "t-incomplete-own",
    readRows: async () => rows,
    fetchFailures: async () => ({ failures: [mig], group: "gh-readonly-queue/main/pr-1-own", complete: false }),
    prFiles: async () => ["app/mine.ts"],
    otherPrFiles: async () => [["db/migrations/175_foo.sql"]],
    insert: async (r: { outcome: string; method: string; detail: string }) => {
      rows.push({ id: rows.length + 1, outcome: r.outcome, detail: r.detail });
    },
  };
  const got = await recordMergeGroupEviction(ports, { headRefOid: HEAD, failingCheckNames: [mig.name] }, null);
  assertEquals(got !== null && !isMergeGroupPending(got) ? got.decision : "pending", "own-failure");
  assertEquals(rows.length, 1);
});

test("recordMergeGroupEviction: an evidence-free decision on head A is never promoted against a later head B (issue #1886)", async () => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  let readable = false;
  const ports = {
    lockKey: "promote-head",
    readRows: async () => rows,
    fetchFailures: async () => (readable ? { failures: [mig], group: "gh-readonly-queue/main/pr-1-y" } : null),
    prFiles: async () => ["db/migrations/175_foo.sql"],
    otherPrFiles: async () => [],
    insert: async (r: { outcome: string; method: string; detail: string }) => {
      rows.push({ id: rows.length + 1, outcome: r.outcome, detail: r.detail });
    },
  };
  assertEquals((await recordMergeGroupEviction(ports, { headRefOid: HEAD, failingCheckNames: [] }, null, 10, "removal:t1"))?.decision, "transient");
  readable = true;
  const other = await recordMergeGroupEviction(ports, { headRefOid: "b".repeat(40), failingCheckNames: [] }, null, 10, "removal:t1");
  assertEquals(other?.decision, "transient");
  assertEquals(other?.fresh, false);
  assertEquals(rows.filter((r) => r.outcome === MERGE_GROUP_FAILED_OUTCOME).length, 1);
});

test("recordMergeGroupEviction: a decision recorded with an empty-excerpt (unread) log is promoted once a retry reads it (issue #1886)", async () => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  let readable = false;
  const ports = {
    lockKey: "promote-empty",
    readRows: async () => rows,
    fetchFailures: async () => ({ failures: [readable ? mig : { name: mig.name, excerpt: "" }], group: "gh-readonly-queue/main/pr-1-z" }),
    prFiles: async () => ["db/migrations/175_foo.sql"],
    otherPrFiles: async () => [],
    insert: async (r: { outcome: string; method: string; detail: string }) => {
      rows.push({ id: rows.length + 1, outcome: r.outcome, detail: r.detail });
    },
  };
  const st = { headRefOid: HEAD, failingCheckNames: [] };
  assertEquals((await recordMergeGroupEviction(ports, st, null, 10, "removal:t1"))?.decision, "transient");
  readable = true;
  const promoted = await recordMergeGroupEviction(ports, st, null, 10, "removal:t1");
  assertEquals(promoted?.decision, "own-failure");
  assertEquals(promoted?.fresh, true);
});

test("recordMergeGroupEviction: mixed readable/unreadable logs still promote once the unread job's log is recovered (PR #1925 review)", async () => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  let readable = false;
  const setup = { name: "setup", excerpt: "network timeout fetching toolchain" };
  const ports = {
    lockKey: "promote-mixed",
    readRows: async () => rows,
    fetchFailures: async () => ({ failures: [setup, readable ? mig : { name: mig.name, excerpt: "" }], group: "gh-readonly-queue/main/pr-1-m" }),
    prFiles: async () => ["db/migrations/175_foo.sql"],
    otherPrFiles: async () => [],
    insert: async (r: { outcome: string; method: string; detail: string }) => {
      rows.push({ id: rows.length + 1, outcome: r.outcome, detail: r.detail });
    },
  };
  const st = { headRefOid: HEAD, failingCheckNames: [] };
  assertEquals((await recordMergeGroupEviction(ports, st, null, 10, "removal:t1"))?.decision, "transient");
  readable = true;
  const promoted = await recordMergeGroupEviction(ports, st, null, 10, "removal:t1");
  assertEquals(promoted?.decision, "own-failure");
  assertEquals(promoted?.fresh, true);
});

test("recordMergeGroupEviction: a name-only failure matching the head's own failing check promotes without a readable log (PR #1925 review)", async () => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  const unread = { name: mig.name, excerpt: "" };
  const ports = {
    lockKey: "promote-name-only",
    readRows: async () => rows,
    fetchFailures: async () => ({ failures: [unread], group: "gh-readonly-queue/main/pr-1-n" }),
    prFiles: async () => ["src/unrelated.ts"],
    otherPrFiles: async () => [],
    insert: async (r: { outcome: string; method: string; detail: string }) => {
      rows.push({ id: rows.length + 1, outcome: r.outcome, detail: r.detail });
    },
  };
  assertEquals((await recordMergeGroupEviction(ports, { headRefOid: HEAD, failingCheckNames: [] }, null, 10, "removal:t1"))?.decision, "transient");
  const promoted = await recordMergeGroupEviction(ports, { headRefOid: HEAD, failingCheckNames: [mig.name] }, null, 10, "removal:t1");
  assertEquals(promoted?.decision, "own-failure");
  assertEquals(promoted?.fresh, true);
});

// PR #1925 review: the dequeue and its withdrawal audit are ONE section under the per-PR eviction
// lock, so a landed-probe classifier racing a delayed dequeue response re-reads the ledger only after
// the withdrawal row exists and vetoes, instead of recording the app's own dequeue as `manual`.
test("evictAndRecordUnderLock: a manual-removal classifier racing a delayed dequeue sees the withdrawal and vetoes", async () => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  const inserted: unknown[] = [];
  let releaseDequeue: () => void = () => {};
  const dequeueResponded = new Promise<void>((r) => {
    releaseDequeue = r;
  });
  const evicting = evictAndRecordUnderLock(
    "o/r#77",
    async () => {
      await dequeueResponded; // GitHub applied the dequeue; its response is still in flight
      return { kind: "removed", detail: "removed" };
    },
    async () => {
      rows.push({ id: 2, outcome: "dequeued", detail: "withdrawn: dependency o/r#9 open (removed) [gen 1]" });
    },
  );
  const classifying = recordManualRemoval(
    {
      lockKey: "o/r#77",
      readRows: async () => [...rows],
      insert: async (r) => void inserted.push(r),
      vetoed: (rs) => rs.some((r) => String(r.detail).startsWith("withdrawn: dependency")),
    },
    "abc123",
    { createdAt: "2026-01-01T00:01:00Z", actorLogin: "operator", reason: "MANUAL" },
  );
  releaseDequeue();
  assertEquals((await evicting).kind, "removed");
  assertEquals(isManualRemovalVetoed(await classifying), true);
  assertEquals(inserted.length, 0);
});

test("evictAndRecordUnderLock: an unconfirmed dequeue records nothing and returns the outcome", async () => {
  let recorded = false;
  const out = await evictAndRecordUnderLock("o/r#78", async () => ({ kind: "refused", detail: "x" }), async () => {
    recorded = true;
  });
  assertEquals(out.kind, "refused");
  assertEquals(recorded, false);
});

// PR #2059 review: the once-per-head condition wait counts the FULL same-head history, so an intervening
// routed decision (a fix round with no push) cannot grant the head another automatic re-queue.
test("recordUnmetCondition: a routed decision between two drops of one head grants no second wait", async () => {
  const rows = [
    row(1, [], "condition-wait"),
    row(2, [mig], "own-failure"),
    { id: 3, outcome: MERGE_GROUP_ROUTED_OUTCOME, detail: `${HEAD} [record 2]` },
  ];
  const out = await recordUnmetCondition(
    { lockKey: "o/r#79", readRows: async () => [...rows], insert: async () => {} },
    HEAD,
    { createdAt: "2026-01-01T00:02:00Z" },
    ["check-success=build"],
  );
  assert.ok(out !== null && !isManualRemovalVetoed(out));
  assertEquals(out.decision, "unmet-condition");
});

// PR #2059 review: the ledger write runs while holding the process-wide serial queue, so it can never
// join (and be rolled back with) another handler's suspended transaction.
test("recordManualRemoval and recordUnmetCondition write while holding the serial queue", async () => {
  const held: boolean[] = [];
  const ports = { lockKey: "o/r#80", readRows: async () => [], insert: async () => void held.push(holdsSerialQueue()) };
  await recordManualRemoval(ports, HEAD, { createdAt: "2026-01-01T00:03:00Z", actorLogin: "a", reason: "MANUAL" });
  await recordUnmetCondition(ports, HEAD, { createdAt: "2026-01-01T00:04:00Z" }, ["label=x"]);
  assertEquals(held, [true, true]);
});
