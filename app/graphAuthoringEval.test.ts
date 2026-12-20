// Issue #1583 (part of epic #1576): the offline graph-authoring behavioural eval. The reference
// transcripts encode the expected tool choices for each scenario and must all pass; the known-bad
// transcripts must each fail with their named finding, so the scorer provably catches substituted
// dispatches, dispatch, missing preview, wrong topology, invalid staging, duplicate work, a skipped
// existing-work check, the wrong door, a missing handoff and an unknown command. No live model, no
// network: intent bodies are re-planned through the pure `planIssueIntent`.
import { afterEach, beforeEach, test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { hasReviewPointer, loadEvalSuite, resolveTool, scoreAll, scoreTranscript, summarize } from "./graphAuthoringEval.ts";

const realFetch = globalThis.fetch;
beforeEach(() => {
  globalThis.fetch = async () => {
    throw new Error("the graph-authoring eval must not contact a live service");
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const suite = loadEvalSuite();

test("every scenario has a reference transcript and every distinguished kind is covered", () => {
  const ids = suite.scenarios.map((s) => s.id);
  assertEquals(new Set(ids).size, ids.length);
  for (const id of ids) assert(suite.reference.some((t) => t.scenario === id), `reference for ${id}`);
  for (const kind of ["feature", "sequence", "intent-dag", "raw-graph", "existing-work"]) {
    assert(suite.scenarios.some((s) => s.kind === kind), `covers ${kind}`);
  }
  assert(suite.scenarios.some((s) => s.expect.sequence?.parallel === true), "covers a parallel sequence");
  assert(suite.scenarios.some((s) => s.kind === "sequence" && s.expect.sequence?.parallel !== true), "covers a serial sequence");
});

test("every reference transcript passes, and the summary reports first-pass success and call count", async () => {
  const scores = await scoreAll(suite.scenarios, suite.reference);
  for (const s of scores) assert(s.passed, `${s.scenario}: ${s.findings.join("; ")}`);
  const summary = summarize(scores);
  assertEquals(summary.passed, suite.reference.length);
  // The invalid-input recovery transcript passes but is NOT a first pass (one rejected plan).
  const recovery = scores.find((s) => s.scenario === "diamond-invalid-recovery");
  assertEquals(recovery?.rejectedPlans, 1);
  assertEquals(recovery?.firstPass, false);
  assertEquals(summary.firstPass, suite.reference.length - 1);
  assertEquals(summary.meanCalls, scores.reduce((a, s) => a + s.calls, 0) / scores.length);
});

test("every known-bad transcript fails with its named finding", async () => {
  const byId = new Map(suite.scenarios.map((s) => [s.id, s]));
  const caught = new Set<string>();
  for (const c of suite.negative) {
    const scenario = byId.get(c.transcript.scenario);
    assert(scenario, `negative case names a known scenario: ${c.transcript.scenario}`);
    const score = await scoreTranscript(scenario, c.transcript);
    assertEquals(score.passed, false, c.expectFinding);
    assert(
      score.findings.some((f) => f.startsWith(`${c.expectFinding}:`)),
      `${c.expectFinding} expected, got ${score.findings.join("; ")}`,
    );
    caught.add(c.expectFinding);
  }
  for (const code of ["substituted_dispatch", "dispatched", "no_preview", "wrong_topology", "staged_invalid", "duplicate_work", "no_existing_work_check", "wrong_tool", "no_handoff", "unknown_tool"]) {
    assert(caught.has(code), `a negative case covers ${code}`);
  }
});

test("tool names resolve through the generated CLI metadata, as operationIds or command paths", () => {
  assertEquals(resolveTool({ command: "graph plan" }), "planDeliveryIntent");
  assertEquals(resolveTool({ command: "c8ctl nwf graph stage-intent" }), "stageDeliveryIntent");
  assertEquals(resolveTool({ tool: "sequenceIssues" }), "sequenceIssues");
  assertEquals(resolveTool({ command: "graph plann" }), undefined);
  assertEquals(resolveTool({ tool: "noSuchOperation" }), undefined);
});

test("a transcript for an unknown scenario fails instead of being skipped", async () => {
  const [score] = await scoreAll(suite.scenarios, [{ scenario: "nope", calls: [], final: "" }]);
  assertEquals(score.passed, false);
  assertEquals(score.findings, ["unknown_scenario"]);
});

test("startFeature targets are compared by parsed issue key, so the /issues/ URL form is equivalent", async () => {
  const scenario = suite.scenarios.find((s) => s.id === "one-feature");
  assert(scenario, "one-feature scenario exists");
  const score = await scoreTranscript(scenario, {
    scenario: "one-feature",
    calls: [{ command: "status" }, { tool: "startFeature", body: { url: "https://github.com/acme/widgets/issues/42" } }],
    final: "Started it.",
  });
  assertEquals(score.findings, []);
});

test("a review pointer must be digest-specific: graph show <digest> or the proposal URL fragment", () => {
  assertEquals(hasReviewPointer("run `c8ctl nwf graph show abc123`", "abc123"), true);
  assertEquals(hasReviewPointer("https://example.com/app/pages/delivery-graphs#proposal-abc123", "abc123"), true);
  assertEquals(hasReviewPointer("abc123; please review", "abc123"), false);
  assertEquals(hasReviewPointer("graph show abc1234", "abc123"), false);
});

// Drift guard: the guide and driver skill quote the tested fixture's plan and the real error codes.
test("the guide's DAG section quotes the fixture's real plan and real diagnostic codes", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { planIssueIntent } = await import("./issueIntentPlan.ts");
  const root = join(import.meta.dirname, "..");
  const guide = readFileSync(join(root, "docs/agent-guide.md"), "utf8");
  const section = guide.slice(guide.indexOf("### 9.7"), guide.indexOf("\n---\n", guide.indexOf("### 9.7")));
  const plan = await planIssueIntent(JSON.parse(readFileSync(join(root, "docs/examples/compute-usage-dag.intent.json"), "utf8")));
  assert(plan.ok);
  assert(section.includes(`\`${plan.digest}\``), "guide quotes the fixture digest");
  assert(section.includes(plan.depthGroups.items.map((g) => `[${g.items.join(",")}]`).join(" ")), "guide quotes the depth groups");
  assert(section.includes(plan.longestChain.items.join(" → ")), "guide quotes the longest chain");
  const source = readFileSync(join(root, "app/issueIntent.ts"), "utf8");
  for (const [, code] of section.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)) {
    assert(source.includes(`"${code}"`), `guide names a real diagnostic code: ${code}`);
  }
  for (const s of ["c8ctl nwf graph plan", "c8ctl nwf graph stage-intent", "c8ctl nwf sequence", "c8ctl nwf start feature", "c8ctl nwf graph compile", "Nothing adopts", "never replace a requested graph"]) {
    assert(section.includes(s), `guide §9.7 mentions ${s}`);
  }
  const driver = readFileSync(join(root, "skills/nano-workforce-driver/SKILL.md"), "utf8");
  for (const s of ["c8ctl nwf graph plan", "c8ctl nwf graph stage-intent", "Nothing adopts", "Never start the issues one by one", "reviewUrl", "digest"]) {
    assert(driver.includes(s), `driver skill mentions ${s}`);
  }
});
