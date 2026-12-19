// Issue #553: a PR-producing `agent` node must declare an explicit completion policy at AUTHORING
// time — `agent.converge` (review only), `agent.merge` (converge then merge), the explicit opt-out
// `agent.land: "none"`, or a downstream converge-target connector consuming its `pr`. With none, the
// node opens a PR nobody drives to merge (the #546 failure), so the authoring doors reject it loudly.
// The gate lives OUTSIDE `validateDeliveryGraph` / the shared compiler, so a graph that was already
// staged, compiled or is running keeps dispatching unchanged.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { type TestApp } from "@nanobpm/urban-testkit";
import { bootPreMigrated } from "#test-boot";
import { completionPolicyErrors, exclusiveSplitNodes, validateDeliveryGraph } from "./deliveryGraph.ts";
import { compileDeliveryGraph, compileDeliveryGraphSemantic } from "./deliveryGraphCompiler.ts";
import { compileAndStageDeliveryGraph } from "./deliveryGraphStage.ts";
import { parseAndCompileText } from "./deliveryGraphTextIngress.ts";
import { missingCompletionPolicyMessage } from "./nodePolicy.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");

function graphWith(agent: Record<string, unknown>): { name: string; nodes: unknown[]; edges: unknown[] } {
  return {
    name: "policy",
    nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature", repository: "acme/one", ...agent } }],
    edges: [],
  };
}

const NO_POLICY = graphWith({});

function enrollmentEffects(effects: readonly { description: string }[]): string[] {
  return effects.map((e) => e.description).filter((d) => d.includes("enrolls the opened PR"));
}

describe("completion policy — authoring-time gate (#553)", () => {
  test("a PR-producing agent node with no policy is rejected; the error names the node and the three options", () => {
    const errors = completionPolicyErrors(NO_POLICY);
    assert.equal(errors.length, 1);
    assert.equal(errors[0]?.code, "missing-completion-policy");
    assert.equal(errors[0]?.path, "nodes[0].agent");
    assert.equal(errors[0]?.message, missingCompletionPolicyMessage("impl"));
    for (const needle of ["`impl`", "agent.merge: true", "agent.converge: true", 'agent.land: "none"']) {
      assert(errors[0]?.message.includes(needle), `message names ${needle}`);
    }
  });

  test("converge / merge / land:none each satisfy the gate", () => {
    assert.deepEqual(completionPolicyErrors(graphWith({ converge: true })), []);
    assert.deepEqual(completionPolicyErrors(graphWith({ converge: true, merge: true })), []);
    assert.deepEqual(completionPolicyErrors(graphWith({ land: "none" })), []);
  });

  test("a downstream converge-target connector consuming the agent's pr satisfies the gate", () => {
    const g = {
      name: "canonical",
      nodes: [
        { id: "impl", kind: "agent", agent: { jobType: "senior:feature" }, emits: [{ name: "pr", type: "pr" }] },
        { id: "land", kind: "connector", connector: { target: "converge-merge" } },
      ],
      edges: [{ from: "impl.pr", to: "land" }],
    };
    assert.deepEqual(validateDeliveryGraph(g), []);
    assert.deepEqual(completionPolicyErrors(g), []);
    // …but a NON-converge connector downstream does not count.
    const other = { ...g, nodes: [g.nodes[0], { id: "land", kind: "connector", connector: { target: "publish-package" } }] };
    assert.equal(completionPolicyErrors(other).length, 1);
  });

  test("guarded + default edges converging on ONE target: gate and compiler share one topology reading", async () => {
    // Both arms of the guard land on the same converge connector, so enrollment always happens. The
    // shared `exclusiveSplitNodes` says "no split": the compiler wires no exclusive gateway and the
    // completion-policy gate treats the edges as unconditional (the producer is exempt).
    const g = {
      name: "conv",
      nodes: [
        { id: "a", kind: "agent", agent: { jobType: "senior:feature" }, emits: [{ name: "pr", type: "pr" }, { name: "drive", type: "boolean" }] },
        { id: "land", kind: "connector", connector: { target: "converge-merge" } },
      ],
      edges: [
        { from: "a.pr", to: "land", when: "a.drive", equals: true },
        { from: "a", to: "land", default: true },
      ],
    };
    assert.deepEqual(validateDeliveryGraph(g), []);
    assert.equal(exclusiveSplitNodes([{ fromNode: "a", to: "land", when: "a.drive" }, { fromNode: "a", to: "land", default: true }]).size, 0);
    assert.deepEqual(completionPolicyErrors(g), []);
    const out = await compileDeliveryGraphSemantic(g);
    assert.ok(out.ok, JSON.stringify(out));
    assert.doesNotMatch(out.ok ? out.semanticBpmn : "", /gwx\d/);
    // Diverging arms ARE a split, through both paths: a gateway is wired and the producer is flagged.
    const split = {
      ...g,
      nodes: [...g.nodes, { id: "other", kind: "agent", agent: { jobType: "senior:feature", land: "none" } }],
      edges: [{ from: "a.pr", to: "land", when: "a.drive", equals: true }, { from: "a", to: "other", default: true }],
    };
    assert.deepEqual(validateDeliveryGraph(split), []);
    assert.deepEqual(exclusiveSplitNodes([{ fromNode: "a", to: "land", when: "a.drive" }, { fromNode: "a", to: "other", default: true }]), new Set(["a"]));
    assert.deepEqual(completionPolicyErrors(split).map((e) => e.path), ["nodes[0].agent"]);
    const splitOut = await compileDeliveryGraphSemantic(split);
    assert.ok(splitOut.ok, JSON.stringify(splitOut));
    assert.match(splitOut.ok ? splitOut.semanticBpmn : "", /gwx\d/);
  });

  test("only the producer selected by the connector's effective PR binding is exempt", () => {
    const agent = (id: string) => ({ id, kind: "agent", agent: { jobType: "senior:feature" }, emits: [{ name: "pr", type: "pr" }] });
    const conn = (payload?: Record<string, unknown>) => ({ id: "land", kind: "connector", connector: { target: "converge-merge", ...(payload ? { payload } : {}) } });
    const ids = (g: unknown) => completionPolicyErrors(g).map((e) => e.path);
    // A literal payload.pr enrolls that PR only — the feeding agent is NOT exempt.
    assert.deepEqual(ids({ name: "lit", nodes: [agent("a"), conn({ pr: "acme/repo#99" })], edges: [{ from: "a.pr", to: "land" }] }), ["nodes[0].agent"]);
    // Two producers, no explicit binding: ambiguous, nobody is enrolled.
    assert.deepEqual(ids({ name: "two", nodes: [agent("a"), agent("b"), conn()], edges: [{ from: "a.pr", to: "land" }, { from: "b.pr", to: "land" }] }), ["nodes[0].agent", "nodes[1].agent"]);
    // Two producers, explicit reference selects b: only a is flagged.
    // A conditional (guarded or default) edge does not guarantee enrollment: the producer is NOT exempt.
    const guarded = { ...agent("a"), emits: [{ name: "pr", type: "pr" }, { name: "drive", type: "boolean" }] };
    const other = { id: "other", kind: "agent", agent: { jobType: "senior:feature", land: "none" } };
    assert.deepEqual(ids({ name: "when", nodes: [guarded, conn(), other], edges: [{ from: "a.pr", to: "land", when: "a.drive", equals: true }, { from: "a", to: "other", default: true }] }), ["nodes[0].agent"]);
    // A default edge with a guarded sibling is a real branch: the guarded arm bypasses enrollment.
    assert.deepEqual(ids({ name: "dflt", nodes: [guarded, conn(), other], edges: [{ from: "a.pr", to: "land", default: true }, { from: "a", to: "other", when: "a.drive", equals: true }] }), ["nodes[0].agent"]);
    // …but a LONE default edge always fires: enrollment stays guaranteed, so the producer is exempt.
    const lone = { name: "lone", nodes: [guarded, conn()], edges: [{ from: "a.pr", to: "land", default: true }] };
    assert.deepEqual(validateDeliveryGraph(lone), []);
    assert.deepEqual(ids(lone), []);
    // Mixed unconditional + conditional producers: the conditional fact still counts toward the
    // runtime auto-bind ambiguity, so neither producer is exempt (guarded or default sibling).
    const gb = { ...agent("b"), emits: [{ name: "pr", type: "pr" }, { name: "drive", type: "boolean" }] };
    assert.deepEqual(ids({ name: "mixw", nodes: [agent("a"), gb, conn()], edges: [{ from: "a.pr", to: "land" }, { from: "b.pr", to: "land", when: "b.drive", equals: true }] }), ["nodes[0].agent", "nodes[1].agent"]);
    assert.deepEqual(ids({ name: "mixd", nodes: [agent("a"), gb, conn()], edges: [{ from: "a.pr", to: "land" }, { from: "b.pr", to: "land", default: true }] }), ["nodes[0].agent", "nodes[1].agent"]);
    // An explicit ref selecting the unconditional producer exempts it; the conditional one stays flagged.
    assert.deepEqual(ids({ name: "mixr", nodes: [agent("a"), gb, conn({ pr: "a.pr" })], edges: [{ from: "a.pr", to: "land" }, { from: "b.pr", to: "land", when: "b.drive", equals: true }] }), ["nodes[1].agent"]);
    assert.deepEqual(ids({ name: "ref", nodes: [agent("a"), agent("b"), conn({ pr: "b.pr" })], edges: [{ from: "a.pr", to: "land" }, { from: "b.pr", to: "land" }] }), ["nodes[0].agent"]);
    // An alternate PR-valued fact (not the canonical `pr`) enrolls some OTHER PR: not exempt,
    // whether auto-bound as the sole fact or explicitly referenced.
    const alt = { ...agent("a"), emits: [{ name: "pr", type: "pr" }, { name: "otherPr", type: "pr" }] };
    assert.deepEqual(ids({ name: "alt", nodes: [alt, conn()], edges: [{ from: "a.otherPr", to: "land" }] }), ["nodes[0].agent"]);
    assert.deepEqual(ids({ name: "altr", nodes: [alt, conn({ pr: "a.otherPr" })], edges: [{ from: "a.otherPr", to: "land" }] }), ["nodes[0].agent"]);
  });

  test("land combined with merge / converge is rejected; an unknown land value is rejected", () => {
    const withConverge = validateDeliveryGraph(graphWith({ land: "none", converge: true }));
    assert(withConverge.some((e) => e.code === "land-policy-conflict" && e.path === "nodes[0].agent.land"));
    const withMerge = validateDeliveryGraph(graphWith({ land: "none", converge: true, merge: true }));
    assert(withMerge.some((e) => e.code === "land-policy-conflict"));
    const bogus = validateDeliveryGraph(graphWith({ land: "later" }));
    assert(bogus.some((e) => e.code === "land-policy-type"));
  });

  test("land:none compiles with NO enrollment; converge / merge enroll as before", async () => {
    const none = await compileDeliveryGraph(graphWith({ land: "none" }));
    assert(none.ok, "land:none compiles");
    assert.deepEqual(enrollmentEffects(none.sideEffects), []);
    assert(!none.semanticBpmn.includes("converge-merge"), "no converge-merge enrollment in the BPMN");

    const merge = await compileDeliveryGraph(graphWith({ converge: true, merge: true }));
    assert(merge.ok);
    assert.deepEqual(enrollmentEffects(merge.sideEffects), ["enrolls the opened PR into the convergence loop (`converge-merge`)"]);
    const converge = await compileDeliveryGraph(graphWith({ converge: true }));
    assert(converge.ok);
    assert.deepEqual(enrollmentEffects(converge.sideEffects), ["enrolls the opened PR into the convergence loop (`converge`)"]);
  });

  test("the text doors (preview/stage/save/import) reject a policy-less graph", async () => {
    const res = await parseAndCompileText({ graphJson: JSON.stringify(NO_POLICY) });
    assert(!res.ok);
    assert.equal(res.status, 400);
    assert.deepEqual(res.body.errors, [{ path: "nodes[0].agent", message: missingCompletionPolicyMessage("impl") }]);
    const ok = await parseAndCompileText({ graphJson: JSON.stringify(graphWith({ land: "none" })) });
    assert(ok.ok, "land:none passes the text doors");
  });

  test("already-staged / running graphs are unaffected: the shared validator + runtime compilers still accept a policy-less graph", async () => {
    assert.deepEqual(validateDeliveryGraph(NO_POLICY), []);
    const semantic = await compileDeliveryGraphSemantic(NO_POLICY);
    assert(semantic.ok, "the dispatch/progress semantic compile accepts it");
    const full = await compileDeliveryGraph(NO_POLICY);
    assert(full.ok, "the runner's full compile accepts it");
  });
});

describe("completion policy — the compile+stage door (#553)", () => {
  let app: TestApp;
  let dir: string;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "nwf-completion-policy-"));
    app = await bootPreMigrated(APP_ROOT, {
      env: { NANO_PR_GITHUB_TRANSPORT: "token", GITHUB_TOKEN: "", NANO_APP_DB_URL: `file:${join(dir, "app.db")}` },
    });
  });
  after(async () => {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  });

  test("staging a policy-less graph is rejected and nothing is staged; land:none stages", async () => {
    const rejected = await compileAndStageDeliveryGraph(app.db, NO_POLICY, JSON.stringify(NO_POLICY), "http://x");
    assert(!rejected.ok);
    assert.equal(rejected.status, 400);
    assert.deepEqual(rejected.body.errors, [{ path: "nodes[0].agent", message: missingCompletionPolicyMessage("impl") }]);
    const g = graphWith({ land: "none" });
    const staged = await compileAndStageDeliveryGraph(app.db, g, JSON.stringify(g), "http://x");
    assert(staged.ok, "land:none stages");
  });
});
