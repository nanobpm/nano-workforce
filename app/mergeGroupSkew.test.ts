// Issue #1391: a deterministic merge-group failure (skew vs main) must route to a fix round instead
// of re-enqueueing forever; a transient one still re-enqueues; an innocent batch-mate is never counted.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import {
  attributeFailure,
  replayableSkewRoute,
  routedRow,
  skewRouteOverride,
  decideEviction,
  disambiguateByTrialMerge,
  INNOCENT_CYCLE_CAP,
  EVICTION_CYCLE_CAP,
  evictionRecord,
  MERGE_GROUP_FAILED_OUTCOME,
  MERGE_GROUP_ROUTED_OUTCOME,
  mergeGroupWaitReason,
  pendingSkewRoute,
  recordMergeGroupEviction,
  skewFixBrief,
  type EvictionDecision,
  type MergeGroupFailure,
  isMergeGroupPending,
} from "./mergeGroupSkew.ts";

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
  const cur = { head: HEAD, headGreen: true, failures: [mig], attribution: "culprit" as const };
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

test("innocent batch-mates are neither counted nor routed; a routing marker resets the count", () => {
  const cur = { head: HEAD, headGreen: true, failures: [mig], attribution: "innocent" as const };
  assertEquals(decideEviction([row(1, [mig], "transient")], cur), "innocent");
  // Innocent rows don't count towards a later skew.
  const counted = { ...cur, attribution: "unattributed" as const };
  assertEquals(decideEviction([row(1, [mig], "innocent"), row(2, [mig], "innocent")], counted), "transient");
  assertEquals(decideEviction([row(1, [mig], "transient"), { id: 2, outcome: MERGE_GROUP_ROUTED_OUTCOME, detail: HEAD }], counted), "transient");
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
    prFiles: async () => ["db/migrations/175_foo.sql"],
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

test("recordMergeGroupEviction: a batch-mate's failure is recorded innocent and never routes", async () => {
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
  for (let i = 0; i < INNOCENT_CYCLE_CAP - 1; i++) assertEquals((await recordMergeGroupEviction(ports, st, null))?.decision, "innocent");
  assertEquals(pendingSkewRoute(rows, HEAD), null);
});

test("recordMergeGroupEviction: a retried classification of the SAME merge group never double-counts (PR #1395 review)", async () => {
  const rows: { id: number; outcome: string; detail: string }[] = [];
  const ports = {
    lockKey: "t",
    readRows: async () => rows,
    fetchFailures: async () => ({ failures: [mig], group: "gh-readonly-queue/main/pr-1-abc" }),
    prFiles: async () => ["db/migrations/175_foo.sql"],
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
  assertEquals([a?.decision, b?.decision], ["transient", "transient"]);
});

test("attribution: an unattributed failure stays unattributed with or without batch-mates (#1472 supersedes #1395)", () => {
  const failures = [{ name: "check-migrations", excerpt: "duplicate prefix" }];
  assertEquals(attributeFailure({ failures, prFiles: ["app/x.ts"], otherPrFiles: [["app/y.ts"]] }), "unattributed");
  assertEquals(attributeFailure({ failures, prFiles: ["app/x.ts"], otherPrFiles: [] }), "unattributed");
});

test("cap: counted evictions accumulate per PR across retries with new heads (#1395 answer)", () => {
  const mig = { name: "check-migrations", excerpt: "" };
  const rows = [row(1, [mig], "transient", "b".repeat(40)), row(2, [mig], "transient", "c".repeat(40))];
  assertEquals(decideEviction(rows, { head: HEAD, headGreen: true, failures: [mig], attribution: "unattributed" }), "cap");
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

test("recordMergeGroupEviction: the 1270 case — trial merge fails alone → culprit, counted, routes to skew (#1472)", async () => {
  const calls: string[][] = [];
  const { rows, ports } = trialPorts("suite-failed", calls);
  const st = { headRefOid: HEAD, failingCheckNames: [] };
  const first = await recordMergeGroupEviction(ports, st, null);
  assertEquals([first?.record.attribution, first?.decision], ["culprit", "transient"]);
  assertEquals((await recordMergeGroupEviction(ports, st, null))?.decision, "skew");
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
  // A head change, or a routing marker, starts the innocent budget afresh.
  assertEquals(decideEviction(innocents, { ...cur, head: "d".repeat(40) }), "innocent");
  assertEquals(decideEviction([...innocents, { id: 50, outcome: MERGE_GROUP_ROUTED_OUTCOME, detail: HEAD }], cur), "innocent");
  // Returning to an earlier head after an intervening one also starts afresh: A…, B, then back to A.
  const other = "d".repeat(40);
  assertEquals(decideEviction([...innocents, row(60, [mig], "innocent", other)], cur), "innocent");
  // A counted (non-innocent) eviction of another head in between resets it too.
  assertEquals(decideEviction([...innocents, row(61, [mig], "transient", other)], cur), "innocent");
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
