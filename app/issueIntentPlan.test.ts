// Issue #1580: the compact agent-readable plan projection and source diagnostics.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { diagnoseIssueIntentErrors, type IssueIntentPlan, type IssueIntentPlanResult, planIssueIntent } from "./issueIntentPlan.ts";

const REPO = "nanobpm/nano-workforce";
const intentOf = (issues: unknown[], name = "t") => ({ name, repository: REPO, baseBranch: "main", issues });
const DIAMOND = intentOf([1, { issue: 2, id: "api", after: [1] }, { issue: 3, after: [1] }, { issue: 4, after: ["api", 3] }], "Diamond");

function okPlan(r: IssueIntentPlanResult): IssueIntentPlan {
  assert(r.ok, JSON.stringify(r));
  return r;
}

test("diamond: name, counts, roots, leaves, predecessors, depth groups and chain", async () => {
  const p = okPlan(await planIssueIntent(DIAMOND));
  assertEquals(p.name, "Diamond");
  assertEquals(p.repository, REPO);
  assertEquals(p.counts.issues, 4);
  assertEquals(p.counts.dependencies, 4);
  assertEquals(p.counts.nodes, 12);
  assertEquals(p.roots.items, [1]);
  assertEquals(p.leaves.items, [4]);
  assertEquals(
    p.issues.items.map((i) => [i.issue, i.after.items, i.depth]),
    [
      [1, [], 0],
      [2, [1], 1],
      [3, [1], 1],
      [4, [2, 3], 2],
    ],
  );
  assertEquals(p.issues.items[1].alias, "api");
  assertEquals(p.issues.items[1].ref, `${REPO}#2`);
  assertEquals(
    p.depthGroups.items.map((g) => g.items),
    [[1], [2, 3], [4]],
  );
  // Tie between 2 and 3 → smallest issue number.
  assertEquals(p.longestChain.items, [1, 2, 4]);
  assert(/^[0-9a-f]+$/i.test(p.digest) || p.digest.length > 0);
});

test("approval-relevant side effects are visible and mapped to issues", async () => {
  const p = okPlan(await planIssueIntent(DIAMOND));
  assert(p.sideEffects.total > 0);
  assertEquals(p.sideEffects.total, p.counts.sideEffects);
  assertEquals(p.sideEffects.byKind.agent, 4);
  assert(p.sideEffects.byKind.connector >= 4, JSON.stringify(p.sideEffects.byKind));
  assert(p.sideEffects.summary.items.some((s) => s.kind === "agent" && s.count === 4 && s.description.includes("senior:feature")));
  const issues = new Set(p.sideEffects.effects.items.map((e) => e.issue));
  assertEquals([...issues].sort(), [1, 2, 3, 4]);
});

test("XML and expanded graph are omitted by default, included on request", async () => {
  const p = okPlan(await planIssueIntent(DIAMOND));
  assertEquals(p.bpmn, undefined);
  assertEquals(p.graph, undefined);
  assert(!JSON.stringify(p).includes("<bpmn:"));
  const full = okPlan(await planIssueIntent(DIAMOND, { includeBpmn: true, includeGraph: true }));
  assert(full.bpmn?.includes("<bpmn:") === true);
  assertEquals(full.graph?.nodes.length, 12);
});

test("fan-in: a consumer of many roots lists every predecessor and sits at depth 1", async () => {
  const p = okPlan(await planIssueIntent(intentOf([5, 3, 9, { issue: 7, after: [9, 3, 5] }])));
  assertEquals(p.roots.items, [3, 5, 9]);
  assertEquals(p.leaves.items, [7]);
  assertEquals(p.issues.items.find((i) => i.issue === 7)?.after.items, [3, 5, 9]);
  assertEquals(
    p.depthGroups.items.map((g) => g.items),
    [[3, 5, 9], [7]],
  );
  assertEquals(p.longestChain.items, [3, 7]);
});

test("isolated roots are both roots and leaves; chain tie picks the smallest", async () => {
  const p = okPlan(await planIssueIntent(intentOf([40, 10, 20])));
  assertEquals(p.roots.items, [10, 20, 40]);
  assertEquals(p.leaves.items, [10, 20, 40]);
  assertEquals(p.counts.dependencies, 0);
  assertEquals(p.depthGroups.items.length, 1);
  assertEquals(p.longestChain.items, [10]);
});

test("unequal paths: the longest chain follows the deeper branch; forward refs allowed", async () => {
  const p = okPlan(await planIssueIntent(intentOf([{ issue: 5, after: [3, 1] }, { issue: 3, after: [2] }, { issue: 2, after: [1] }, 1])));
  assertEquals(p.longestChain.items, [1, 2, 3, 5]);
  assertEquals(p.issues.items.find((i) => i.issue === 5)?.depth, 3);
});

test("projection is deterministic and independent of input order (except paths)", async () => {
  const a = okPlan(await planIssueIntent(DIAMOND));
  const b = okPlan(await planIssueIntent(intentOf([{ issue: 4, after: ["api", 3] }, { issue: 3, after: [1] }, { issue: 2, id: "api", after: [1] }, 1], "Diamond")));
  const strip = (p: IssueIntentPlan) => JSON.stringify({ ...p, digest: "", issues: p.issues.items.map((i) => ({ ...i, path: "" })), sideEffects: p.sideEffects.summary });
  assertEquals(strip(a), strip(b));
  assertEquals(JSON.stringify(a), JSON.stringify(okPlan(await planIssueIntent(DIAMOND))));
});

test("bounded output: lists truncate at the limit while counts stay full", async () => {
  const issues = Array.from({ length: 12 }, (_, i) => i + 1);
  const p = okPlan(await planIssueIntent(intentOf(issues), { limit: 5 }));
  assertEquals(p.counts.issues, 12);
  assertEquals(p.roots.items, [1, 2, 3, 4, 5]);
  assertEquals(p.roots.total, 12);
  assert(p.roots.truncated);
  assertEquals(p.issues.items.length, 5);
  assert(p.issues.truncated);
  assertEquals(p.depthGroups.items[0].items.length, 5);
  assert(p.depthGroups.items[0].truncated);
  assertEquals(p.sideEffects.effects.items.length, 5);
  assert(p.sideEffects.effects.truncated);
  assert(!okPlan(await planIssueIntent(intentOf(issues))).roots.truncated);
});

test("invalid inputs: errors keep code, path and issue and carry an actionable hint", async () => {
  const r = await planIssueIntent(intentOf([1, { issue: 2, after: [9] }, { issue: 3, after: [3] }]));
  assert(!r.ok);
  const byCode = new Map(r.errors.items.map((e) => [e.code, e]));
  const unknown = byCode.get("unknown_ref");
  assert(unknown !== undefined, JSON.stringify(r.errors));
  assert(unknown.path.startsWith("issues[1]"), unknown.path);
  assertEquals(unknown.issue, 2);
  assert(unknown.hint.length > 0);
  const self = byCode.get("self_dependency");
  assert(self !== undefined);
  assertEquals(self.issue, 3);
  assert(self.hint.includes("own after"));
});

test("cycle and non-object inputs produce hinted diagnostics", async () => {
  const cyc = await planIssueIntent(intentOf([{ issue: 1, after: [2] }, { issue: 2, after: [1] }]));
  assert(!cyc.ok);
  assert(cyc.errors.items.some((e) => e.code === "cycle" && e.hint.includes("Break the cycle")));
  const bad = await planIssueIntent("nope");
  assert(!bad.ok);
  assertEquals(bad.errors.items[0].code, "not_object");
});

test("generated-node errors map to the input entry, keep graph code/path, and hint; diagnostics are bounded", () => {
  const graphErr = { code: "graph_invalid", path: "issues[2]", issue: 7, message: "too many", graphPath: "nodes[6]", graphCode: "too-many-nodes" };
  const f = diagnoseIssueIntentErrors([graphErr]);
  const e = f.errors.items[0];
  assertEquals([e.code, e.graphCode, e.graphPath, e.path, e.issue], ["graph_invalid", "too-many-nodes", "nodes[6]", "issues[2]", 7]);
  assert(e.hint.includes("split"));
  const generic = diagnoseIssueIntentErrors([{ ...graphErr, graphCode: "something-new" }]).errors.items[0];
  assert(generic.hint.includes("issues[2]") && generic.hint.includes("nodes[6]"));
  const many = diagnoseIssueIntentErrors(
    Array.from({ length: 30 }, () => graphErr),
    3,
  );
  assertEquals(many.errors.items.length, 3);
  assertEquals(many.errors.total, 30);
  assert(many.errors.truncated);
});

test("a real generated-graph rejection (edge ceiling) is hinted with its graph code retained", async () => {
  const issues: unknown[] = [];
  for (let n = 1; n <= 64; n++) {
    const after: number[] = [];
    for (let p = Math.max(1, n - 32); p < n; p++) after.push(p);
    issues.push(after.length > 0 ? { issue: n, after } : n);
  }
  const r = await planIssueIntent(intentOf(issues));
  assert(!r.ok);
  const e = r.errors.items[0];
  assertEquals([e.code, e.graphCode], ["graph_invalid", "too-many-edges"]);
  assert(e.hint.includes("edge limit"));
  assert(r.errors.items.length <= 20);
});

test("per-issue after lists and the effect summary honour the list limit (review #1694)", async () => {
  const p = okPlan(await planIssueIntent(intentOf([{ issue: 1, after: [2, 3, 4, 5, 6, 7] }, 2, 3, 4, 5, 6, 7]), { limit: 5 }));
  const one = p.issues.items.find((i) => i.issue === 1);
  assertEquals(one?.after.items, [2, 3, 4, 5, 6]);
  assertEquals(one?.after.total, 6);
  assert(one?.after.truncated);
  assertEquals(p.counts.dependencies, 6);
  const q = okPlan(await planIssueIntent(intentOf([1, 2]), { limit: 1 }));
  assertEquals(q.sideEffects.summary.items.length, 1);
  assert(q.sideEffects.summary.total >= 2);
  assert(q.sideEffects.summary.truncated);
});

test("capped side effects are ordered by numeric issue, not lexicographic node id (review #1694)", async () => {
  const p = okPlan(await planIssueIntent(intentOf([2, 10]), { limit: 2 }));
  assertEquals(
    p.sideEffects.effects.items.map((e) => e.issue),
    [2, 2],
  );
  const all = okPlan(await planIssueIntent(intentOf([2, 10]), { limit: 50 })).sideEffects.effects.items.map((e) => e.issue);
  assertEquals(all, [...all].sort((a, b) => (a ?? Infinity) - (b ?? Infinity)));
});

test("non-finite limit/errorLimit fall back to the defaults instead of emptying lists (review #1694)", async () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const p = okPlan(await planIssueIntent(intentOf([1, 2, 3]), { limit: bad }));
    assertEquals(p.roots.items, [1, 2, 3]);
    assert(!p.roots.truncated);
    const f = diagnoseIssueIntentErrors(
      [{ code: "x", path: "$", message: "m" } as Parameters<typeof diagnoseIssueIntentErrors>[0][number]],
      bad,
    );
    assertEquals(f.errors.items.length, 1);
    assert(!f.errors.truncated);
  }
});
