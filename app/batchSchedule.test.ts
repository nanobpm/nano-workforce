// Issue #1291: the pure batch scheduler — conflict graph, waves, cap and determinism.
import { test } from "node:test";
import { assert, assertEquals, assertThrows } from "#test-assert";
import { type BatchIssue, batchIntent, MAX_BATCH_PARALLEL, priorityLabelRank, scheduleBatch, sizeRank } from "./batchSchedule.ts";
import { MAX_INTENT_PREDECESSORS } from "./issueIntent.ts";
import { previewIssueIntent } from "./issueIntentGraph.ts";
import { DEFAULT_OVERLAP_POLICY } from "./overlapPolicy.ts";

const issue = (number: number, files: string[] | null, labels: string[] = [], areas: string[] = []): BatchIssue => ({
  number,
  labels,
  footprint: files === null ? null : { issue: number, files, areas, confidence: 0.8 },
});
const P = DEFAULT_OVERLAP_POLICY;
const META = { name: "batch", repository: "acme/widgets", baseBranch: "main" };

test("no conflicts give one wave", () => {
  const plan = scheduleBatch([issue(1, ["src/a.ts"]), issue(2, ["src/b.ts"]), issue(3, ["src/c.ts"])], P);
  assertEquals(plan.waves, [[1, 2, 3]]);
  assertEquals(plan.edges, []);
});

test("a shared file serialises, and the edge says why", () => {
  const plan = scheduleBatch([issue(1, ["src/a.ts"]), issue(2, ["src/a.ts"]), issue(3, ["src/c.ts"])], P);
  assertEquals(plan.waves, [[1, 3], [2]]);
  assertEquals(plan.edges, [{ before: 1, after: 2, reason: "shared-footprint", shared: ["src/a.ts"] }]);
});

test("different files in one declared area serialise; so does a predicted area name", () => {
  const policy = { ...P, areas: { plugins: ["src/plugins/**"] } };
  const files = scheduleBatch([issue(1, ["src/plugins/a.ts"]), issue(2, ["src/plugins/b.ts"])], policy);
  assertEquals(files.edges[0]?.shared, ["area:plugins"]);
  const named = scheduleBatch([issue(1, ["src/plugins/a.ts"]), issue(2, [], [], ["plugins"])], policy);
  assertEquals(named.edges[0]?.shared, ["area:plugins"]);
  const undeclared = scheduleBatch([issue(1, ["a.ts"], [], ["x"]), issue(2, ["b.ts"], [], ["x"])], policy);
  assertEquals(undeclared.edges, [], "an area the repo does not declare is no conflict");
});

test("edit-anywhere files do not serialise", () => {
  const plan = scheduleBatch([issue(1, ["src/list.ts"]), issue(2, ["src/list.ts"])], { ...P, editAnywhere: ["src/list.ts"] });
  assertEquals(plan.waves, [[1, 2]]);
});

test("an unknown footprint is serialised against everything", () => {
  const plan = scheduleBatch([issue(1, null), issue(2, ["a.ts"]), issue(3, ["b.ts"])], P);
  assertEquals(plan.waves, [[2, 3], [1]]);
  assert(plan.edges.every((e) => e.reason === "unknown-footprint"));
});

test("the cap bounds every wave AND the widest set of concurrent issues", () => {
  const plan = scheduleBatch(Array.from({ length: 7 }, (_, i) => issue(i + 1, [`src/${i}.ts`])), P, 3);
  assertEquals(plan.waves, [[1, 2, 3], [4, 5, 6], [7]]);
  assertEquals(plan.edges.map((e) => e.reason), Array(4).fill("parallel-cap"));
  assertEquals(plan.after, { 1: [], 2: [], 3: [], 4: [1], 5: [2], 6: [3], 7: [4] });
});

test("conflicts run by priority, then size, then age", () => {
  const f = ["src/a.ts"];
  const plan = scheduleBatch([issue(1, f), issue(2, f, ["size:small"]), issue(3, f, ["priority:high", "size:large"]), issue(4, f)], P);
  assertEquals(plan.waves, [[3], [2], [1], [4]]);
  assertEquals([priorityLabelRank(["P0"]), priorityLabelRank(["priority: low"]), priorityLabelRank(["bug"])], [0, 3, null]);
  assertEquals([sizeRank(["size/XS"]), sizeRank(["s"])], [0, 2], "a bare size word is not a size label");
});

test("the plan is cycle-free and independent of input order", async () => {
  const issues = Array.from({ length: 24 }, (_, i) => issue(i + 1, [`src/${i % 5}.ts`, `src/x${i % 3}.ts`], i % 4 === 0 ? ["priority:high"] : []));
  const plan = scheduleBatch(issues, P, 4);
  assertEquals(scheduleBatch([...issues].reverse(), P, 4), plan);
  const at = new Map(plan.waves.flatMap((w, i) => w.map((n) => [n, i] as const)));
  for (const e of plan.edges) assert((at.get(e.before) ?? 0) < (at.get(e.after) ?? 0), `${e.before} → ${e.after}`);
  assertEquals((await previewIssueIntent(batchIntent(plan, META))).ok, true);
});

test("the largest batch at the largest cap still fits the intent door", async () => {
  assert(MAX_BATCH_PARALLEL <= MAX_INTENT_PREDECESSORS);
  // 63 independent issues, then one that conflicts with all of them.
  const issues = Array.from({ length: 63 }, (_, i) => issue(i + 1, [`src/${i}.ts`]));
  const plan = scheduleBatch([...issues, issue(64, null)], P, MAX_BATCH_PARALLEL);
  const preview = await previewIssueIntent(batchIntent(plan, META));
  assert(preview.ok, JSON.stringify(preview));
});

test("a cap out of range is rejected", () => {
  assertThrows(() => scheduleBatch([], P, 0));
  assertThrows(() => scheduleBatch([], P, MAX_BATCH_PARALLEL + 1));
});
