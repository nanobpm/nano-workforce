// Issue #1577: the shared issue-to-merge lifecycle extracted from `sequenceIssues`. Pins legacy graph
// output AND compiled digest parity (goldens captured from the pre-extraction builder) and proves the
// helper's entry / merged-exit handles wire a dependency on the MERGE, never on the PR opening.
import { createHash } from "node:crypto";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { validateDeliveryGraph } from "./deliveryGraph.ts";
import { compileDeliveryGraphSemantic } from "./deliveryGraphCompiler.ts";
import { deliveryGraphDigest } from "./deliveryRunner.ts";
import { PARITY_CASES } from "./sequenceIssues.parity.fixture.ts";
import { buildIssueLifecycle, buildSequenceGraph, MERGE_POLL, sequenceAgentPrompt } from "./sequenceIssues.ts";

/** sha256 of the generated graph JSON + 12-hex compiled semantic digest, captured BEFORE the extraction (digests re-captured when
 * the compiled connector gained its `handoffLocks` input, issue #1372, and again when its Continue exit became the
 * enrollment-aware hand-off, PR #1788 review, once more for the issue-claim input, issue #1668, again for the multi-target claim, issue #1795, for its first-cancel completion, PR #1844 review, and for its collision-free outcome var + un-owned per-target seed, PR #1844 round-4 review, and for the wait-probe callActivity, issue #1812, and for the claim-gate propagateAllChildVariables=false isolation, PR #1844, and for the agent-work-sla callActivity, issue #1814, and for the wait[pr] closingPr lift, issue #1887, and for the inline connector's null deliveryRunKey shadow, PR #1907, and for the delivery-connector callActivity, issue #1815, and for the repo-team escalation candidateGroups + submitter assignee, issue #1189, and for the WIP checkpoint a resumed agent node receives, issue #891, and for the lock-drain escalation and its PR #1981 review follow-ups, issue #1362, and for the node-entry + lock-scope nodeInputs preflight, issue #866, and for the agent task's push-evidence attempt tag, issue #1323, and for the checkpoint re-check before a resumed agent, issue #2039, and for that tag naming the task's own element id, issue #890, and for the skipped step's claim release, issue #2017, and for the PR-slot gate, issue #2052, and for the process-wide job priority and the gates' priority input, issue #2053, and for the removed transcript-URL mappings, issue #755 — the graph hashes are unchanged). */
const GOLDEN: Record<string, { graph: string; digest: string }> = {
  "serial single": { graph: "ecbaa3ceeddd0f9a6b4af0b57bd2eb281f15f8dd92e8851a253b6904169a8d9c", digest: "1416b18811ca" },
  "serial four behind epic": { graph: "2dac13ecc17d86211d26b87c7d8580adeb70ffe00c032954c07a57007e7fd9ec", digest: "3a90702b3a32" },
  "parallel after gates": { graph: "e222632a4a594c84922c723504959525dfe480b711317a94160789e97c9fe4fc", digest: "f40ffc88ea69" },
  "parallel behind": { graph: "b4c8a04a4394fb767f7c03c4f703f2fdcf8191ec897a54c3b4e1960cb2932556", digest: "539e68c9c882" },
  "serial after": { graph: "0d6bc5ea0f39d999be715f12c3a41bbd44ace0d42cbf7d6c984abab3cfc361b8", digest: "f1f994a154f5" },
  "interleaved gates": { graph: "3f7770d55910f3e4b2ebb251067712f92dafadeecb89c747e6a68eb7b3f50167", digest: "141361e049eb" },
  "parallel interleaved after": { graph: "aef451da0b18f931fc9ac951cc02f07437deaf88573a20e4ff80a491835acd57", digest: "f3a2fb968a35" },
  "mixed repositories": { graph: "b52da2b3abfd2201f2ce65042730af31d559dd8211382056a7b5e8aaf8eafd5b", digest: "d3a23d71b6cf" },
};

test("lifecycle parity: every legacy sequence shape keeps its exact graph output and compiled digest", async () => {
  assertEquals(Object.keys(PARITY_CASES).sort(), Object.keys(GOLDEN).sort());
  for (const [name, intent] of Object.entries(PARITY_CASES)) {
    const built = buildSequenceGraph(intent);
    assert(built.ok, `${name}: expected ok, got ${JSON.stringify(built)}`);
    const compiled = await compileDeliveryGraphSemantic(built.graph);
    assert(compiled.ok, `${name}: expected compile ok, got ${JSON.stringify(compiled)}`);
    const graphHash = createHash("sha256").update(JSON.stringify(built.graph)).digest("hex");
    assertEquals({ graph: graphHash, digest: deliveryGraphDigest(compiled.semanticBpmn) }, GOLDEN[name], name);
  }
});

test("lifecycle: emits agent → connector[converge-merge] → wait[pr, merged] with qualified pr facts", () => {
  const lc = buildIssueLifecycle({
    ids: { open: "a", land: "b", merged: "c" },
    issue: { planKey: "acme/repo#7", repo: "acme/repo" },
    predecessors: [],
  });
  assertEquals(lc.entry, "a");
  assertEquals(lc.mergedExit, "c");
  assertEquals(lc.prRef, "a.pr");
  assertEquals(lc.nodes, [
    {
      id: "a",
      kind: "agent",
      agent: { jobType: "senior:feature", prompt: sequenceAgentPrompt("acme/repo#7"), repository: "acme/repo" },
      emits: [{ name: "pr", type: "pr" }],
    },
    { id: "b", kind: "connector", connector: { target: "converge-merge", payload: { pr: "a.pr" } } },
    {
      id: "c",
      kind: "wait",
      wait: { kind: "pr", target: "a.pr", match: { prState: "merged" }, poll: { ...MERGE_POLL }, onTimeout: "escalate" },
    },
  ]);
  assertEquals(lc.edges, [
    { from: "a.pr", to: "b" },
    { from: "a.pr", to: "c" },
  ]);
  // Full-scope closing safeguard: the brief closes the issue AND acknowledges its whole scope (#858).
  assert(/whole issue acme\/repo#7/.test(sequenceAgentPrompt("acme/repo#7")));
  assert(/every acceptance criterion/.test(sequenceAgentPrompt("acme/repo#7")));
});

test("lifecycle: branch context is stamped on the agent only when given", () => {
  const lc = buildIssueLifecycle({
    ids: { open: "o", land: "l", merged: "m" },
    issue: { planKey: "acme/repo#1", repo: "acme/repo" },
    predecessors: [],
    baseBranch: "epic/x",
  });
  const agent = lc.nodes[0];
  assert(agent.kind === "agent");
  assertEquals(agent.agent.baseBranch, "epic/x");
});

test("lifecycle: predecessors AND-join on the entry; a diamond wired via merged exits compiles", async () => {
  const mk = (n: number, preds: string[]) =>
    buildIssueLifecycle({
      ids: { open: `open-${n}`, land: `land-${n}`, merged: `merged-${n}` },
      issue: { planKey: `acme/repo#${n}`, repo: "acme/repo" },
      predecessors: preds,
    });
  const one = mk(1, []);
  const two = mk(2, [one.mergedExit]);
  const three = mk(3, [one.mergedExit]);
  const four = mk(4, [two.mergedExit, three.mergedExit]);
  const parts = [one, two, three, four];
  const graph = { name: "diamond", nodes: parts.flatMap((p) => p.nodes), edges: parts.flatMap((p) => p.edges) };
  const intoFour = four.edges.filter((e) => e.to === four.entry).map((e) => e.from);
  assertEquals(intoFour, ["merged-2", "merged-3"]);
  // Never gated on a PR opening: no predecessor edge originates at another lifecycle's entry.
  for (const p of parts) assert(!graph.edges.some((e) => e.from === p.entry));
  assertEquals(validateDeliveryGraph(graph), []);
  const compiled = await compileDeliveryGraphSemantic(graph);
  assert(compiled.ok, JSON.stringify(compiled));
});
