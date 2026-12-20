// Issue #1579: lowering the normalized issue-dependency intent through the existing compiler. Checks
// the COMPILED BPMN control flow (top-level sequence flows), not only the generated graph JSON.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { validateDeliveryGraph } from "./deliveryGraph.ts";
import { compileDeliveryGraphSemantic } from "./deliveryGraphCompiler.ts";
import { parseIssueIntent } from "./issueIntent.ts";
import { issueIntentNodeIds, lowerIssueIntent, previewIssueIntent } from "./issueIntentGraph.ts";

const REPO = "nanobpm/nano-workforce";
const intentOf = (issues: unknown[], name = "t") => ({ name, repository: REPO, baseBranch: "main", issues });
const DIAMOND = intentOf([1, { issue: 2, id: "api", after: [1] }, { issue: 3, after: [1] }, { issue: 4, after: ["api", 3] }], "Diamond");

async function preview(input: unknown) {
  const r = await previewIssueIntent(input);
  assert(r.ok, JSON.stringify(r));
  return r;
}

/** Top-level control flow: for each generated node, the set of generated nodes that DIRECTLY precede
 * it through gateways only (Start is reported as "Start"). Element `n<i>` is the i-th node id in
 * code-unit order (the compiler's deterministic element scheme). */
function controlPredecessors(bpmn: string, nodeIds: string[]): Map<string, Set<string>> {
  const sorted = [...nodeIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const byElement = new Map(sorted.map((id, i) => [`n${i}`, id]));
  const top = /^(Start|n\d+|gw[a-z]+[A-Za-z0-9_]*)$/;
  const incoming = new Map<string, string[]>();
  for (const m of bpmn.matchAll(/<bpmn:sequenceFlow id="[^"]+"(?: name="[^"]*")? sourceRef="([^"]+)" targetRef="([^"]+)"/g)) {
    const [, s, t] = m;
    if (!top.test(s) || !top.test(t)) continue;
    incoming.set(t, [...(incoming.get(t) ?? []), s]);
  }
  const resolve = (el: string, seen = new Set<string>()): string[] => {
    if (seen.has(el)) return [];
    seen.add(el);
    return (incoming.get(el) ?? []).flatMap((s) => {
      if (s === "Start") return ["Start"];
      const node = byElement.get(s);
      return node !== undefined ? [node] : resolve(s, seen);
    });
  };
  const out = new Map<string, Set<string>>();
  for (const [el, id] of byElement) out.set(id, new Set(resolve(el)));
  return out;
}

const open = (n: number) => issueIntentNodeIds(n).open;
const merged = (n: number) => issueIntentNodeIds(n).merged;

async function flowOf(input: unknown) {
  const r = await preview(input);
  return { r, preds: controlPredecessors(r.compiled.semanticBpmn, r.lowered.graph.nodes.map((n) => n.id)) };
}

test("diamond: compiled control flow gates each consumer on predecessor MERGES (AND fan-in)", async () => {
  const { r, preds } = await flowOf(DIAMOND);
  assertEquals(validateDeliveryGraph(r.lowered.graph), []);
  assertEquals([...(preds.get(open(1)) ?? [])], ["Start"]);
  assertEquals([...(preds.get(open(2)) ?? [])], [merged(1)]);
  assertEquals([...(preds.get(open(3)) ?? [])], [merged(1)]);
  assertEquals([...(preds.get(open(4)) ?? [])].sort(), [merged(2), merged(3)]);
  // The fan-in is a parallel AND-join, never an exclusive merge.
  assert(/<bpmn:parallelGateway id="gwj\d+"/.test(r.compiled.semanticBpmn));
  assert(!/<bpmn:exclusiveGateway id="gwm/.test(r.compiled.semanticBpmn));
  // Never gated on a PR opening: no consumer is directly preceded by another issue's agent.
  for (const [id, ps] of preds) {
    for (const p of ps) if (p.endsWith("-open")) assert(id.startsWith(p.replace("-open", "-")), `${id} gated on ${p}`);
  }
});

test("unequal paths: a short and a long branch join only on both merges, no extra barrier", async () => {
  const { preds } = await flowOf(intentOf([1, { issue: 2, after: [1] }, { issue: 3, after: [2] }, { issue: 5, after: [3, 1] }]));
  assertEquals([...(preds.get(open(5)) ?? [])].sort(), [merged(1), merged(3)]);
  assertEquals([...(preds.get(open(3)) ?? [])], [merged(2)]);
});

test("multiple roots, leaves and disconnected components stay independent", async () => {
  const { r, preds } = await flowOf(intentOf([10, 20, { issue: 30, after: [10] }, { issue: 40, after: [10] }, 50]));
  for (const root of [10, 20, 50]) assertEquals([...(preds.get(open(root)) ?? [])], ["Start"], `root ${root}`);
  assertEquals([...(preds.get(open(30)) ?? [])], [merged(10)]);
  assertEquals([...(preds.get(open(40)) ?? [])], [merged(10)]);
  // Fan-out from #10's merge; a start fork for the independent roots; a leaf join at the end only.
  const bpmn = r.compiled.semanticBpmn;
  assert(bpmn.includes('id="gwf_start"'));
  assert(bpmn.includes('id="gwj_end"'));
  // Source mapping retained for every generated node.
  assertEquals(r.lowered.sources[open(50)], { issue: 50, path: "issues[4]", role: "open" });
  assertEquals(r.lowered.sources[merged(30)], { issue: 30, path: "issues[2]", role: "merged" });
  assertEquals(r.lowered.handles[10], { entry: open(10), mergedExit: merged(10) });
});

test("lowering stamps the shared lifecycle: repository, base branch, full-scope prompt", () => {
  const parsed = parseIssueIntent(DIAMOND);
  assert(parsed.ok);
  const { graph } = lowerIssueIntent(parsed.intent);
  assertEquals(graph.name, "Diamond");
  assertEquals(graph.nodes.length, 12);
  const agent = graph.nodes.find((n) => n.id === open(4));
  assert(agent?.kind === "agent");
  assertEquals(agent.agent.repository, REPO);
  assertEquals(agent.agent.baseBranch, "main");
  assert(agent.agent.prompt.includes(`${REPO}#4`));
  assertEquals(new Set(graph.nodes.map((n) => n.id)).size, graph.nodes.length);
});

test("determinism: same intent → identical graph and digest; reordered input → same digest", async () => {
  const a = await preview(DIAMOND);
  const b = await preview(DIAMOND);
  assertEquals(JSON.stringify(a.lowered.graph), JSON.stringify(b.lowered.graph));
  assertEquals(a.digest, b.digest);
  const reordered = intentOf([{ issue: 4, after: ["api", 3] }, { issue: 3, after: [1] }, 1, { issue: 2, id: "api", after: [1] }], "Diamond");
  const c = await preview(reordered);
  assertEquals(c.digest, a.digest);
  // And the preview uses the same compiler as a raw graph.
  const raw = await compileDeliveryGraphSemantic(a.lowered.graph);
  assert(raw.ok);
  assertEquals(raw.semanticBpmn, a.compiled.semanticBpmn);
});

test("invalid intent surfaces parser errors with stable codes and paths", async () => {
  const r = await previewIssueIntent(intentOf([1, { issue: 2, after: [2] }]));
  assert(!r.ok);
  assertEquals(r.errors.map((e) => [e.code, e.path, e.issue]), [["self_dependency", "issues[1].after[0]", 2]]);
});

test("unsupported shape (beyond the compiler's edge ceiling) is an error mapped to the intent, never serialized", async () => {
  const issues: unknown[] = [];
  for (let n = 1; n <= 64; n++) {
    const after: number[] = [];
    for (let p = Math.max(1, n - 32); p < n; p++) after.push(p);
    issues.push(after.length > 0 ? { issue: n, after } : n);
  }
  const r = await previewIssueIntent(intentOf(issues));
  assert(!r.ok, "expected a rejection");
  assert(r.errors.length > 0);
  for (const e of r.errors) {
    assertEquals(e.code, "graph_invalid");
    assert(typeof e.graphPath === "string");
    assertEquals(e.graphCode, "too-many-edges");
    assert(e.path === "issues" || e.path.startsWith("issues["));
  }
});
