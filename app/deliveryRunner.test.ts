// Unit coverage for the delivery-graph RUNNER's PURE prepare step (ADR 0005 slice S4). `prepareDeliveryGraph`
// compiles a graph, content-addresses its deploy id, rewrites the base process id, and builds the
// `nodeInputs` seed — all without touching the engine. These tests pin, directly:
//   • the content-addressed id (`delivery-graph-<sha12>`), and that it is DETERMINISTIC (same graph → same
//     id) but CONTENT-SENSITIVE (a different graph → a different id) — the property that makes redeploy
//     idempotent and stale definitions GC-identifiable (the ADR definition-lifecycle open question),
//   • the base process id is rewritten to the content-addressed id in the deployable BPMN,
//   • each node kind seeds the exact `nodeInputs` fields its compiled subProcess ioMapping reads,
//   • a malformed graph returns the S1 compile errors and prepares nothing.
// The engine-native EXECUTION of a prepared graph (deploy + run + gate + fan-in + late-bind + dedupe) is
// proven end-to-end in `e2e/delivery-graph.e2e.ts`.
import { test } from "node:test";
import { assert, assertEquals, assertRejects } from "#test-assert";
import { AGENT_TERMINAL_SUCCESS_STATUSES } from "./deliveryGraphCompiler.ts";
import { relaunchBranchScope } from "./deliveryGraphDispatch.ts";
import { freshBranchScope, prepareDeliveryGraph, renderCiWaitContract, renderEmitContract, renderIdempotencyPreamble, renderProducerContract, runDeliveryGraph } from "./deliveryRunner.ts";
import { renderFrictionNotes } from "./frictionNotes.ts";
import { renderPublicArtefactHygiene } from "./publicArtefactHygiene.ts";
import { renderPushContract } from "./pushContract.ts";
import { deriveEffectiveSettings } from "./effectiveSettings.ts";
import { RepoEnvelopeConflictError, RepoEnvelopeUnresolvedError, agentNodeRepoEnvelope, runScopedBranch } from "./repoEnvelope.ts";
import { LOCK_DRAIN_TIMEOUT } from "./repoLock.ts";
import type { DeliveryGraph } from "../nano-generated/api-io.d.ts";

const GRAPH: DeliveryGraph = {
  name: "release runbook",
  nodes: [
    { id: "open-b", kind: "agent", agent: { jobType: "senior:feature", prompt: "un-draft + merge #B" } },
    { id: "watch-b", kind: "wait", wait: { kind: "pr", target: "owner/repo#42", match: { prState: "merged" } }, emits: [{ name: "mergedSha", type: "string" }] },
    { id: "publish", kind: "human", human: { prompt: "run the manual OTP publish" }, emits: [{ name: "resolvedArtifact", type: "artifact" }] },
    { id: "consume", kind: "connector", connector: { target: "npm:install", dedupeKey: "consume-1" } },
  ],
  edges: [
    { from: "open-b", to: "watch-b" },
    { from: "watch-b.mergedSha", to: "publish" },
    { from: "publish.resolvedArtifact", to: "consume" },
  ],
};

async function prepareOk(graph: DeliveryGraph, options = {}) {
  // Default to a resolvable run-level repository/baseBranch fallback (#739) so the many timeout/id/DI
  // tests below — which don't care about repo provisioning — need not restate it; the per-node
  // repository tests pass their own `options` (declared node repos, `repoless`, unresolved, …).
  const opts = "repoless" in options || "repository" in options ? options : { repository: "owner/repo", baseBranch: "main", ...options };
  const r = await prepareDeliveryGraph(graph, opts);
  assert(r.ok, `expected ok:true, got ${JSON.stringify(r)}`);
  return r.prepared;
}

test("content-addressed id: deterministic for the same graph, content-sensitive across graphs", async () => {
  const a = await prepareOk(GRAPH);
  const b = await prepareOk(GRAPH);
  assert(/^delivery-graph-[0-9a-f]{12}$/.test(a.processDefinitionId), `id is content-addressed, got ${a.processDefinitionId}`);
  assertEquals(a.processDefinitionId, b.processDefinitionId);

  // A structurally different graph gets a DIFFERENT id (no collision / no accidental redeploy-as-same).
  const other = await prepareOk({ ...GRAPH, nodes: [...GRAPH.nodes, { id: "extra", kind: "agent", agent: { jobType: "senior:feature" } }], edges: [...GRAPH.edges, { from: "consume", to: "extra" }] });
  assert(other.processDefinitionId !== a.processDefinitionId, "a different graph yields a different id");
});

test("the deployable BPMN rewrites the base process id to the content-addressed deploy id", async () => {
  const p = await prepareOk(GRAPH);
  assert(p.bpmn.includes(`<bpmn:process id="${p.processDefinitionId}"`), "process id is the content-addressed id");
  assert(!p.bpmn.includes('<bpmn:process id="delivery-graph"'), "the base id no longer appears as the process id");
});

test("DI (#440): the deployable definition carries diagram interchange bound to the rewritten process id", async () => {
  // The DEPLOYED definition (not just the compile preview) must render in the process explorer, so it
  // carries the auto-laid-out `bpmndi:BPMNDiagram`. The top-level plane's `bpmnElement` reference is
  // rewritten in lock-step with the process id, otherwise the deployed diagram would dangle and render
  // positionless — the exact bug #440 fixes.
  const p = await prepareOk(GRAPH);
  assert(p.bpmn.includes("<bpmndi:BPMNDiagram"), "deployable bpmn carries a diagram");
  assert(p.bpmn.includes(`bpmnElement="${p.processDefinitionId}"`), "the plane binds to the content-addressed id");
  assert(!p.bpmn.includes('bpmnElement="delivery-graph"'), "no dangling reference to the base process id remains");
});

test("nodeInputs seeds the exact per-kind fields each node's subProcess ioMapping reads", async () => {
  const p = await prepareOk(GRAPH, { nodeTimeout: "PT10M", probeTimeout: "PT20M", escalationSlaTimeout: "PT2H", escalationAssignee: "alice", runKey: "run-7" });
  // Element ids are positional by sorted node id: consume, open-b, publish, watch-b → n0..n3.
  const inputs = p.nodeInputs;
  const byField = (pred: (v: Record<string, unknown>) => boolean) => Object.values(inputs).find((v) => pred(v as Record<string, unknown>)) as Record<string, unknown> | undefined;

  const agent = byField((v) => v.jobType === "senior:feature");
  // Every agent node's appendPrompt is prefixed with the idempotency preflight (#551), then the
  // authored prompt, then the (emit-less) producer completion contract (#760) — this node declares no
  // emits, so the emit contract adds nothing but the status block still applies.
  assertEquals(agent, { jobType: "senior:feature", appendPrompt: renderIdempotencyPreamble() + renderCiWaitContract() + "un-draft + merge #B" + renderEmitContract([]) + renderProducerContract([]) + renderPushContract() + renderFrictionNotes() + renderPublicArtefactHygiene(), timeout: "PT10M", slaCheckEvery: "PT5M", queueWait: "PT3750S", lock: { repo: "owner/repo", runKey: "run-7:n1:lock", holdToEnd: false, drainTimeout: LOCK_DRAIN_TIMEOUT } });

  const wait = byField((v) => "gateKey" in v);
  assertEquals(wait?.gateKey, "run-7:n3");
  assertEquals(wait?.probeTimeout, "PT20M");
  assertEquals(wait?.probePollEvery, "PT15S");
  assertEquals(wait?.probePollEveryDefaulted, true); // no dispatch/per-node cadence: seed records the default (#1080)
  assert(wait?.probe && typeof wait.probe === "object", "the wait node carries its ReadinessProbe descriptor");

  const human = byField((v) => "escalationSlaTimeout" in v);
  assertEquals(human, {
    escalationSlaTimeout: "PT2H",
    escalationAssignee: "alice",
    // #499: the human node seeds its authored prompt, node identity, and declared emits so the
    // generic user-task form renders "now do X", names the parked node, and labels its emit field.
    prompt: "run the manual OTP publish",
    nodeId: "publish",
    emits: [{ name: "resolvedArtifact", type: "artifact" }],
  });

  const connector = byField((v) => v.target === "npm:install");
  assertEquals(connector, { target: "npm:install", dedupeKey: "consume-1", payload: null, timeout: "PT10M" });
});

test("the human node seeds prompt/nodeId/emits; a click-done (no-emit, no-prompt) node seeds empty defaults", async () => {
  // #499: the compiled human user-task's form reads `prompt`/`nodeId`/`emits` from `nodeInputs.<el>`;
  // a discarded prompt is the contextless-form bug. Pin both an emit-declaring node and the degenerate
  // click-done node (no `human` config, no `emits`) so the seed never regresses to null/undefined.
  const graph: DeliveryGraph = {
    nodes: [
      { id: "publish", kind: "human", human: { prompt: "run the manual OTP publish" }, emits: [{ name: "resolvedArtifact", type: "artifact" }] },
      { id: "ack", kind: "human" },
    ],
    edges: [{ from: "publish.resolvedArtifact", to: "ack" }],
  };
  const p = await prepareOk(graph);
  const humans = Object.values(p.nodeInputs).filter((v) => "escalationSlaTimeout" in v) as Array<Record<string, unknown>>;
  const publish = humans.find((v) => v.nodeId === "publish");
  const ack = humans.find((v) => v.nodeId === "ack");

  assertEquals(publish?.prompt, "run the manual OTP publish");
  assertEquals(publish?.emits, [{ name: "resolvedArtifact", type: "artifact" }]);

  // The click-done node carries a defined-but-empty prompt and an empty emits list (never undefined),
  // so the form seeds a blank instruction and hides its emit field rather than seeding null.
  assertEquals(ack?.prompt, "");
  assertEquals(ack?.emits, []);
  assertEquals(ack?.nodeId, "ack");
});

test("the human node's seeded prompt REDACTS an embedded credential (issue #778 review): the read-only user-task form field never renders a `//user:pass@host` secret", async () => {
  // The compiler already redacts the human prompt for the operator-facing PREVIEW (buildHumanNodes),
  // but the runtime user-task seeds `nodeInputs.<el>.prompt` — rendered read-only in the delivery-human
  // form (`delivery-human-{ack,publish}.form`, key "prompt", `readonly:true`). That display path must be
  // redacted too, or a credential-bearing instruction leaks its secret to whoever opens the task. The
  // prompt is DISPLAY-ONLY (the functional outputs are the emit/resolvedArtifact fields), so redacting it
  // is safe. `redactFreeText` is a no-op for a credential-free prompt, so the plain-prompt tests above
  // stay green.
  const graph: DeliveryGraph = {
    nodes: [
      { id: "publish", kind: "human", human: { prompt: "clone https://user:s3cr3t@github.com/o/r then run the manual OTP publish" }, emits: [{ name: "resolvedArtifact", type: "artifact" }] },
    ],
    edges: [],
  };
  const p = await prepareOk(graph);
  const human = Object.values(p.nodeInputs).find((v) => "escalationSlaTimeout" in (v as Record<string, unknown>)) as Record<string, unknown>;
  const prompt = String(human.prompt);
  assert(!prompt.includes("s3cr3t"), `the human-task form prompt must not expose the URL credential, got: ${prompt}`);
  assert(prompt.includes("***@github.com"), `the credential userinfo is redacted in place, got: ${prompt}`);
});

test("agent node classifier-emit contract (#506): a declared `emits` threads the emit instruction into appendPrompt; a no-emit node leaves it untouched", async () => {
  // #506: a guarded split (S7) routes on a producer's emitted scalar, published from the engine
  // variable named exactly after the fact. A real `senior:*` agent completes with the Output-contract
  // envelope and would never return that fact unless TOLD — so an agent node that declares `emits`
  // must carry the emit contract in its `appendPrompt` (its only steering channel), while a plain
  // implementation node (no emits) must be byte-for-byte unchanged.
  const graph: DeliveryGraph = {
    name: "classifier",
    nodes: [
      { id: "adopt", kind: "agent", agent: { jobType: "senior:feature", prompt: "adopt the package" }, emits: [{ name: "result", type: "string", description: "breaking | compatible" }] },
      { id: "plain", kind: "agent", agent: { jobType: "senior:feature", prompt: "just implement it" } },
    ],
    edges: [{ from: "adopt.result", to: "plain", when: "adopt.result", equals: "breaking" }, { from: "adopt", to: "plain", default: true }],
  };
  const p = await prepareOk(graph);
  const agents = Object.values(p.nodeInputs).filter((v) => "jobType" in v) as Array<Record<string, unknown>>;
  const adopt = agents.find((v) => String(v.appendPrompt).includes("adopt the package"));
  const plain = agents.find((v) => String(v.appendPrompt).includes("just implement it"));

  // The emit-declaring node keeps its authored prompt AND gains the emit contract naming its fact,
  // both AFTER the unconditional idempotency preflight (#551).
  assert(adopt, "the emit-declaring agent node must be seeded");
  const adoptPrompt = String(adopt?.appendPrompt);
  assert(adoptPrompt.startsWith(renderIdempotencyPreamble()), "the idempotency preflight leads every agent prompt");
  assert(adoptPrompt.includes("adopt the package"), "the authored prompt is preserved after the preflight");
  assert(adoptPrompt.includes("Classifier emit contract"), `the emit contract must be threaded in, got: ${adoptPrompt}`);
  assert(adoptPrompt.includes("`result`") && adoptPrompt.includes("(string)"), "the declared fact name + type must be surfaced to the agent");
  assert(adoptPrompt.includes("breaking | compatible"), "the fact's optional description rides the contract");
  assert(adoptPrompt.includes("AGENT_RESULT_FILE"), "the contract names the completion channel the fact rides");

  // A node that declares NO facts still carries the preflight and the (emit-less) producer contract,
  // then exactly the authored prompt — the emit contract contributes nothing.
  assertEquals(plain?.appendPrompt, renderIdempotencyPreamble() + renderCiWaitContract() + "just implement it" + renderEmitContract([]) + renderProducerContract([]) + renderPushContract() + renderFrictionNotes() + renderPublicArtefactHygiene());
});

test("agent node producer completion contract (#760): every agent prompt carries the terminal-status vocabulary derived from AGENT_TERMINAL_SUCCESS_STATUSES + required-emit names; a non-agent node never does", async () => {
  // #760: the #731 producer gate's terminal-status vocabulary (AGENT_TERMINAL_SUCCESS_STATUSES) lived
  // ONLY in the compiler's gate — nothing told the agent which statuses count as success, so a
  // correctly-done agent that self-reported `status: "success"` was parked on a __contract escalation
  // (instance 15697). Auto-inject the vocabulary into every agent node's appendPrompt, derived from the
  // single source of truth so the list and the prompt can never drift.
  const graph: DeliveryGraph = {
    name: "producer contract",
    nodes: [
      { id: "emit", kind: "agent", agent: { jobType: "senior:feature", prompt: "do the thing" }, emits: [{ name: "pr", type: "pr" }] },
      { id: "plain", kind: "agent", agent: { jobType: "senior:feature", prompt: "no emits here" } },
      { id: "gate", kind: "wait", wait: { kind: "pr", target: "owner/repo#1", match: { prState: "merged" } } },
    ],
    edges: [{ from: "emit.pr", to: "plain" }, { from: "plain", to: "gate" }],
  };
  const p = await prepareOk(graph);
  const agents = Object.values(p.nodeInputs).filter((v) => "jobType" in v) as Array<Record<string, unknown>>;
  assertEquals(agents.length, 2, "both agent nodes are seeded");

  // Every agent node — emit-declaring OR not — carries the producer contract heading and the EXACT
  // allowlist strings, derived from the single source of truth.
  for (const a of agents) {
    const prompt = String(a.appendPrompt);
    assert(prompt.includes("Producer completion contract"), `every agent prompt carries the producer contract, got: ${prompt}`);
    for (const status of AGENT_TERMINAL_SUCCESS_STATUSES) {
      assert(prompt.includes(`\`${status}\``), `the allowlist status ${status} is surfaced verbatim, got: ${prompt}`);
    }
    assert(prompt.includes("escalation"), "it warns an out-of-vocabulary status parks a human escalation");
  }

  // The emit-declaring node names its required emit in the producer contract; the no-emit node carries
  // the status block unchanged in every other respect (per #760 acceptance) but names no emit.
  const emit = agents.find((v) => String(v.appendPrompt).includes("do the thing"));
  const plain = agents.find((v) => String(v.appendPrompt).includes("no emits here"));
  assert(String(emit?.appendPrompt).includes(renderProducerContract([{ name: "pr", type: "pr" }])), "the emit-declaring node's producer contract names its required emit");
  assert(String(plain?.appendPrompt).includes(renderProducerContract([])), "the no-emit node still carries the status block");

  // The vocabulary is AGENT-ONLY — a wait node's seed carries no prompt at all.
  const wait = Object.values(p.nodeInputs).find((v) => "gateKey" in v) as Record<string, unknown> | undefined;
  assert(wait, "the wait node is seeded");
  assert(!("appendPrompt" in wait!), "a non-agent node never carries the producer completion contract");
});


test("producer contract required-emit subset (#761): a routing-only emit is NOT listed as a required field, but the classifier-emit contract still names it", async () => {
  // #761: `renderProducerContract` was passed a node's FULL declared `emits`, so it told the agent to
  // populate EVERY declared emit non-null — even a routing-only fact (named only in an edge `when`
  // guard) that the #731 gate deliberately leaves optional. That contradicted the classifier-emit
  // contract's "OMIT an undecidable routing fact (default branch)" guidance and pushed agents to guess.
  // The producer contract must list ONLY the required-data-dependency subset (`from: "<node>.<fact>"`),
  // while the emit contract still lists every declared fact.
  const graph: DeliveryGraph = {
    name: "routing-only producer",
    nodes: [
      { id: "classify", kind: "agent", agent: { jobType: "senior:feature", prompt: "classify it" }, emits: [{ name: "verdict", type: "string" }] },
      { id: "migrate", kind: "connector", connector: { target: "npm:install", dedupeKey: "m-1" } },
      { id: "release", kind: "connector", connector: { target: "npm:publish", dedupeKey: "r-1" } },
    ],
    edges: [
      { from: "classify", to: "migrate", when: "classify.verdict", equals: "breaking" },
      { from: "classify", to: "release", default: true },
    ],
  };
  const p = await prepareOk(graph);
  const classify = Object.values(p.nodeInputs).find((v) => "jobType" in v && String((v as Record<string, unknown>).appendPrompt).includes("classify it")) as Record<string, unknown> | undefined;
  assert(classify, "the classify agent node is seeded");
  const prompt = String(classify!.appendPrompt);
  // The producer contract still gates on status but names NO required emit (routing-only ⇒ optional).
  assert(prompt.includes("Producer completion contract"), "the producer contract is present");
  assert(prompt.includes(renderProducerContract([])), "the producer contract lists no required emit for a purely routing-only producer");
  assert(!prompt.includes("populate each of these top-level fields"), "no required-emit sentence is rendered when every emit is routing-only");
  // The classifier-emit contract STILL tells the agent to return the routing fact (and omit if undecidable).
  assert(prompt.includes("Classifier emit contract"), "the classifier-emit contract is present");
  assert(prompt.includes("`verdict`"), "the routing fact is still named by the classifier-emit contract");
});


test("producer contract semantics coverage (#761 follow-up): renderProducerContract emits a documented bullet for EVERY allowlisted status and fails fast on an undocumented one", () => {
  // Copilot review follow-up: `renderProducerContract` previously FILTERED the allowlist against
  // PRODUCER_STATUS_SEMANTICS, so adding a status to AGENT_TERMINAL_SUCCESS_STATUSES without documenting
  // its semantics would silently render a prompt that LISTS the status in the vocabulary line yet gives
  // no explanatory bullet — a quiet drift between the allowlist and the surfaced contract. It now emits
  // a bullet for every allowlisted status and throws if any lacks semantics. Pin: every currently
  // allowlisted status carries a documented `- \`<status>\` — …` bullet (so the throw path is
  // unreachable for the shipped allowlist, and any future undocumented addition breaks the build).
  const rendered = renderProducerContract([]);
  for (const status of AGENT_TERMINAL_SUCCESS_STATUSES) {
    assert(
      rendered.includes(`- \`${status}\` — `),
      `every allowlisted status carries a documented semantics bullet, missing: ${status}, got: ${rendered}`,
    );
  }
});


test("#932 producer contract prompt: the affirmative-completion synonyms agents actually report are listed AND documented, so the prompt and the gate accept the same vocabulary", () => {
  // Issue #932: agents kept reporting `status: "completed"` (and synonyms) after fully delivering and
  // were parked on a human escalation, because the #731 gate accepted only `done`/`opened`/`skipped`
  // and the #760 prompt told agents the same narrow list. The class fix puts the synonyms in the ONE
  // canonical vocabulary (AGENT_TERMINAL_SUCCESS_STATUSES); the prompt contract is DERIVED from it, so
  // the agent is now TOLD these are valid — pin that the observed aliases surface with semantics.
  const rendered = renderProducerContract([]);
  for (const synonym of ["completed", "success", "succeeded"]) {
    assert(
      rendered.includes(`- \`${synonym}\` — `),
      `the prompt documents the "${synonym}" alias with its semantics (issue #932), got: ${rendered}`,
    );
  }
  // The "do not invent a status" warning must name the widened list too (derived, never hand-typed).
  const list = AGENT_TERMINAL_SUCCESS_STATUSES.map((s) => `\`${s}\``).join(", ");
  assert(rendered.includes(`Any \`status\` OUTSIDE ${list}`), `the fail-closed warning names the derived allowlist, got: ${rendered}`);
});


test("agent node idempotency preflight (#551): every agent prompt leads with adopt-and-report guidance; non-agent nodes are untouched", async () => {
  // #551: a delivery agent node dispatches a raw retry-carrying `senior:feature` job with no
  // PR-existence guard, so a re-dispatch opened a DUPLICATE PR (instance 43077 n0 → #979/#980). The
  // fix threads an unconditional idempotency preflight into every agent node's `appendPrompt` telling
  // the agent to CHECK for an existing claim/open PR and ADOPT-AND-REPORT it rather than open a second.
  // Pin: (a) both agent nodes lead with the preflight regardless of emits, (b) it names the check +
  // the adopt-and-report contract, and (c) wait/human/connector nodes never carry it.
  const graph: DeliveryGraph = {
    name: "idempotency",
    nodes: [
      { id: "emitter", kind: "agent", agent: { jobType: "senior:feature", prompt: "do X" }, emits: [{ name: "result", type: "string" }] },
      { id: "plain", kind: "agent", agent: { jobType: "senior:feature", prompt: "do Y" } },
      { id: "gate", kind: "wait", wait: { kind: "pr", target: "owner/repo#1", match: { prState: "merged" } } },
    ],
    edges: [{ from: "emitter", to: "plain" }, { from: "plain", to: "gate" }],
  };
  const p = await prepareOk(graph);
  const preamble = renderIdempotencyPreamble();

  // Every agent node leads with the preflight, ahead of its authored prompt (and any emit contract).
  const agents = Object.values(p.nodeInputs).filter((v) => "jobType" in v) as Array<Record<string, unknown>>;
  assertEquals(agents.length, 2, "both agent nodes are seeded");
  for (const a of agents) {
    const prompt = String(a.appendPrompt);
    assert(prompt.startsWith(preamble), "the preflight is the leading prefix of every agent prompt");
    assert(prompt.includes("Idempotency preflight"), "the preflight heading is present");
    assert(prompt.includes("DO NOT open a second PR") || prompt.includes("do not open a second"), "it forbids a duplicate PR");
    assert(prompt.includes("adopt and report"), "it names the adopt-and-report contract");
  }

  // The preflight is unconditional but AGENT-ONLY — a wait node's seed carries no prompt at all.
  const wait = Object.values(p.nodeInputs).find((v) => "gateKey" in v) as Record<string, unknown> | undefined;
  assert(wait, "the wait node is seeded");
  assert(!("appendPrompt" in wait!), "a non-agent node never carries the agent idempotency preflight");
});


test("wait gateKeys default to a fresh per-run token so concurrent runs of one graph never cross-correlate", async () => {
  const gateKeyOf = (p: Awaited<ReturnType<typeof prepareOk>>) =>
    (Object.values(p.nodeInputs).find((v) => "gateKey" in v) as { gateKey?: string } | undefined)?.gateKey;

  const a = await prepareOk(GRAPH);
  const b = await prepareOk(GRAPH);
  assert(gateKeyOf(a) && gateKeyOf(b), "each run seeds a wait gateKey");
  assert(gateKeyOf(a) !== gateKeyOf(b), "two runs of the same graph get DISTINCT default gate scopes");
  // The gate key must NOT be derived from the (shared) content digest — that is the bug this guards.
  assert(!gateKeyOf(a)?.startsWith(a.processDefinitionId.slice(-12)), "default gateKey is not the graph digest");
  // The deployable definition (id + bpmn) stays deterministic regardless of the per-run gate scope.
  assertEquals(a.processDefinitionId, b.processDefinitionId);
  // The BPMN differs only by the run-scoped agent branch suffix (issue #1175).
  const unscoped = (x: string) => x.replace(/(branch\.create" value="feat\/[^"]*?)-[0-9a-f]{12}"/g, '$1"');
  assertEquals(unscoped(a.bpmn), unscoped(b.bpmn));

  // An explicit runKey is honoured verbatim (reproducible seed).
  const seeded = await prepareOk(GRAPH, { runKey: "run-7" });
  assertEquals(gateKeyOf(seeded), "run-7:n3");
});

test("the node timeout defaults to PT1H (raised from PT30M) when no option is supplied (#505)", async () => {
  // #505: the hard PT30M default tripped the boundary timer on legitimately-long implementation nodes.
  // With no timeout option, every agent/connector node inherits the NEW PT1H run default.
  const p = await prepareOk(GRAPH);
  const timeouts = Object.values(p.nodeInputs)
    .filter((v) => "timeout" in v)
    .map((v) => (v as { timeout: string }).timeout);
  assert(timeouts.length === 2, `expected the agent + connector nodes to seed a timeout, got ${timeouts.length}`);
  for (const t of timeouts) assertEquals(t, "PT1H");
});

test("a submission nodeTimeout override seeds every agent/connector node with that duration (#505)", async () => {
  // AC: an operator dispatch that sets nodeTimeout: "PT2H" seeds PT2H for ALL agent/connector nodes.
  const p = await prepareOk(GRAPH, { nodeTimeout: "PT2H" });
  const timeouts = Object.values(p.nodeInputs)
    .filter((v) => "timeout" in v)
    .map((v) => (v as { timeout: string }).timeout);
  assert(timeouts.length === 2, `expected two seeded node timeouts, got ${timeouts.length}`);
  for (const t of timeouts) assertEquals(t, "PT2H");
});

test("a per-node timeout override wins for its node while siblings keep the run/default value (#505)", async () => {
  // AC: a node declaring timeout: "PT4H" seeds nodeInputs.<el>.timeout == "PT4H" while its siblings keep
  // the run-level (here PT2H) value. Asserted positionally on the compiled nodeInputs map.
  const graph: DeliveryGraph = {
    name: "per-node override",
    nodes: [
      { id: "heavy", kind: "agent", agent: { jobType: "senior:feature", prompt: "long build", timeout: "PT4H" } },
      { id: "quick", kind: "agent", agent: { jobType: "senior:demo" } },
      { id: "notify", kind: "connector", connector: { target: "slack:post", dedupeKey: "n-1", timeout: "PT10M" } },
    ],
    edges: [
      { from: "heavy", to: "quick" },
      { from: "quick", to: "notify" },
    ],
  };
  const p = await prepareOk(graph, { nodeTimeout: "PT2H" });
  const byJobType = (jt: string) =>
    Object.values(p.nodeInputs).find((v) => (v as { jobType?: string }).jobType === jt) as { timeout: string } | undefined;
  const connector = Object.values(p.nodeInputs).find((v) => (v as { target?: string }).target === "slack:post") as
    | { timeout: string }
    | undefined;

  assertEquals(byJobType("senior:feature")?.timeout, "PT4H"); // per-node override wins
  assertEquals(byJobType("senior:demo")?.timeout, "PT2H"); // sibling keeps the run-level value
  assertEquals(connector?.timeout, "PT10M"); // connector per-node override wins too
});

test("a per-node timeout is normalized (lower-case → canonical) and a malformed one falls back to the run value (#505)", async () => {
  // A graph built programmatically (bypassing the OpenAPI pattern) can carry a lower-case or malformed
  // per-node duration. The runner normalizes it through `isoDuration` so a bad value never bakes an
  // uninterpretable boundary timer: `pt4h` → `PT4H`, and `nonsense` falls back to the run-level default.
  const graph: DeliveryGraph = {
    name: "per-node normalization",
    nodes: [
      { id: "lower", kind: "agent", agent: { jobType: "senior:feature", timeout: "pt4h" } },
      { id: "bad", kind: "connector", connector: { target: "slack:post", dedupeKey: "n-1", timeout: "nonsense" } },
    ],
    edges: [{ from: "lower", to: "bad" }],
  } as unknown as DeliveryGraph;
  const p = await prepareOk(graph, { nodeTimeout: "PT2H" });
  const agent = Object.values(p.nodeInputs).find((v) => (v as { jobType?: string }).jobType === "senior:feature") as
    | { timeout: string }
    | undefined;
  const connector = Object.values(p.nodeInputs).find((v) => (v as { target?: string }).target === "slack:post") as
    | { timeout: string }
    | undefined;

  assertEquals(agent?.timeout, "PT4H"); // lower-case normalized to canonical form
  assertEquals(connector?.timeout, "PT2H"); // malformed value rejected → run-level default
});

test("a RUN-LEVEL timeout is normalized (lower-case → canonical) and a malformed one falls back to the default (#505)", async () => {
  // A programmatic caller of prepareDeliveryGraph/runDeliveryGraph bypasses the OpenAPI/door validators,
  // so a lower-case or malformed run-level `nodeTimeout` must not become the fallback baked into a node's
  // boundary timer FEEL. isoDuration canonicalizes it (`pt3h` → `PT3H`) at the run level too, and a
  // malformed value falls back to the DEFAULTS run value rather than an uninterpretable duration.
  const lower = await prepareOk(GRAPH, { nodeTimeout: "pt3h" });
  for (const v of Object.values(lower.nodeInputs).filter((v) => "timeout" in v)) {
    assertEquals((v as { timeout: string }).timeout, "PT3H"); // lower-case run value normalized
  }
  const bad = await prepareOk(GRAPH, { nodeTimeout: "nonsense" });
  for (const v of Object.values(bad.nodeInputs).filter((v) => "timeout" in v)) {
    assertEquals((v as { timeout: string }).timeout, "PT1H"); // malformed run value → PT1H default, never baked raw
  }
});

test("a wait node's per-node poll.timeoutMs drives its escalation boundary while a sibling keeps the run/default (#462)", async () => {
  // AC (#462): a `wait` node declaring `poll.timeoutMs` seeds nodeInputs.<el>.probeTimeout derived
  // from that budget (the compiled `=probeTimeout` boundary), while a sibling wait WITHOUT a declared
  // timeout keeps the run-level value. Mirrors the per-node `everyMs → probePollEvery` override that
  // already exists — the escalation boundary is the one budget that was silently ignored, so a 7-day
  // gate escalated at the 30-minute run default.
  const graph: DeliveryGraph = {
    name: "per-node wait timeout",
    nodes: [
      { id: "long-gate", kind: "wait", wait: { kind: "pr", target: "owner/repo#1", match: { prState: "merged" }, poll: { timeoutMs: 604_800_000 } } },
      { id: "default-gate", kind: "wait", wait: { kind: "pr", target: "owner/repo#2", match: { prState: "merged" } } },
    ],
    edges: [{ from: "long-gate", to: "default-gate" }],
  };
  const p = await prepareOk(graph, { probeTimeout: "PT20M", runKey: "run-462" });
  const waits = Object.values(p.nodeInputs).filter((v) => "gateKey" in v) as Array<{ gateKey: string; probeTimeout: string }>;
  const byGate = (suffix: string) => waits.find((w) => w.gateKey.endsWith(suffix));
  // Element ids are positional by sorted node id: default-gate → n0, long-gate → n1.
  assertEquals(byGate(":n1")?.probeTimeout, "PT604800S"); // 7 days in seconds — the per-node budget wins
  assertEquals(byGate(":n0")?.probeTimeout, "PT20M"); // sibling keeps the run-level value
});

test("an invalid per-node poll.timeoutMs/everyMs falls back to the run-level ctx.* override, not the built-in default (#462)", async () => {
  // Guard against the JS-truthiness gap: a negative `poll.timeoutMs` (`-1`) is truthy, so a bare
  // `probe.poll?.timeoutMs ? readinessTimeout(probe, {}) : ctx.probeTimeout` would route to
  // `readinessTimeout(probe, {})`, which rejects `< 1` and — with `env: {}` — returns the built-in
  // PT30M default, silently discarding the run/dispatch override. An invalid value must fall through
  // to `ctx.*` (the run-level value) instead. Same for `everyMs`.
  const graph: DeliveryGraph = {
    name: "invalid per-node budget",
    nodes: [
      {
        id: "bad-gate",
        kind: "wait",
        wait: { kind: "pr", target: "owner/repo#1", match: { prState: "merged" }, poll: { timeoutMs: -1, everyMs: -5 } },
      },
    ],
    edges: [],
  };
  const p = await prepareOk(graph, { probeTimeout: "PT20M", probePollEvery: "PT42S", runKey: "run-462b" });
  const wait = Object.values(p.nodeInputs).find((v) => "gateKey" in v) as { probeTimeout: string; probePollEvery: string } | undefined;
  assertEquals(wait?.probeTimeout, "PT20M"); // run-level override, NOT the built-in PT30M default
  assertEquals(wait?.probePollEvery, "PT42S"); // run-level cadence, NOT DEFAULT_EVERY_MS
  assertEquals((wait as { probePollEveryDefaulted?: boolean } | undefined)?.probePollEveryDefaulted, false);
});

test("a malformed graph returns the S1 compile errors and prepares nothing", async () => {
  const r = await prepareDeliveryGraph({ nodes: [{ id: "a", kind: "agent", agent: { jobType: "j" } }], edges: [{ from: "a", to: "ghost" }] } as unknown as DeliveryGraph);
  assert(!r.ok, "a dangling edge fails to prepare");
  assert(r.errors.some((e) => e.path === "edges[0].to"), `expected a dangling-edge error, got ${JSON.stringify(r.errors)}`);
});

test("runDeliveryGraph coerces a numeric engine processInstanceKey to a string handle", async () => {
  // The engine can yield a NUMERIC key; the handle is typed `string` and downstream expects a string.
  const engine = {
    deployResources: async () => [],
    createInstance: async () => ({ processInstanceKey: 987654321 as unknown as string }),
  };
  const r = await runDeliveryGraph(engine, GRAPH, { repoless: true });
  assert(r.ok, `expected ok:true, got ${JSON.stringify(r)}`);
  assertEquals(r.handle.processInstanceKey, "987654321");
  assertEquals(typeof r.handle.processInstanceKey, "string");
});

test("runDeliveryGraph seeds the prepared runKey as the createInstance correlation variable (stale-claim recovery handle)", async () => {
  // Regression guard (Copilot review 5408224485, "previously missed"): the stale-claim recovery in
  // `reconcileOriginalInstanceBeforeRelaunch` finds a still-running ORIGINAL instance by correlating on
  // the engine `runKey` variable. The reconciliation tests stub `searchVariables` independently, so
  // deleting this seed would leave every recovery test green while production silently misses the
  // original instance and relaunches a duplicate. Capture the `variables` argument and assert the
  // seeded `runKey` IS the prepared/returned run key.
  let captured: Record<string, unknown> | undefined;
  const engine = {
    deployResources: async () => [],
    createInstance: async (args: { variables: Record<string, unknown> }) => {
      captured = args.variables;
      return { processInstanceKey: "555" };
    },
  };
  const r = await runDeliveryGraph(engine, GRAPH, { repoless: true });
  assert(r.ok, `expected ok:true, got ${JSON.stringify(r)}`);
  assert(captured, "createInstance was called with a variables argument");
  assert(r.handle.runKey, "the prepared run key is non-empty");
  assertEquals(captured.runKey, r.handle.runKey, "the engine correlation variable carries the prepared run key");
});

// Per-node repository isolation (issue #739): the delivery-graph runner seeds the canonical
// `io.nanobpm.agentTask.repository` isolation envelope PER agent cell as flattened `<zeebe:taskHeaders>`
// (`io.nanobpm.agentTask.repository.url`, …) injected into the deployable BPMN — NOT as a single
// run-root process variable. Each agent node's effective repository is its own declared `agent.repository`
// (`agent.baseBranch`), else the run-level `repository`/`baseBranch` fallback. This lets one graph fan out
// across DIFFERENT repos (each cell its own isolated clone) without forcing `repoless`. These pin the
// per-node headers the harness reads and the loud-failure invariants (#729 preserved/strengthened).
function agentHeaders(bpmn: string): string[] {
  return (bpmn.match(/io\.nanobpm\.agentTask\.[^\n]*/g) ?? []).map((s) => s.trim());
}

test("prepareDeliveryGraph injects the repository envelope PER agent cell from the run-level fallback (#684/#686/#739)", async () => {
  const p = await prepareOk(GRAPH, { repository: "owner/repo", baseBranch: "main" });
  const headers = agentHeaders(p.bpmn);
  // The run's single agent cell (`open-b`) carries the flattened envelope headers.
  assert(headers.some((h) => h.includes('repository.url" value="https://github.com/owner/repo.git"')), `expected a repository.url header, got ${JSON.stringify(headers)}`);
  assert(headers.some((h) => h.includes('repository.ref" value="main"')), "ref = base branch");
  assert(headers.some((h) => h.includes('repository.baseRef" value="main"')), "baseRef = base branch");
  assert(headers.some((h) => h.includes('repository.provider" value="github"')), "provider header");
  assert(headers.some((h) => h.includes('repository.singleBranch" value="true"')), "branch-scoped blobless clone (#287)");
  assert(headers.some((h) => h.includes('repository.filter" value="blob:none"')), "blobless filter");
  // Repo-provisioning auth gate (issue #770): the per-cell envelope carries `task.allowPr:true` so the
  // c8ctl harness resolves the git credential for the clone instead of failing on password prompt.
  assert(headers.some((h) => h.includes('task.allowPr" value="true"')), `expected a task.allowPr header, got ${JSON.stringify(headers)}`);
  // The deterministic per-node isolation branch (issue #776): the harness cuts `feat/<node.id>` itself,
  // so the agent can never be left committing on the base branch (a non-ff push that strands the run).
  assert(headers.some((h) => h.includes('io.nanobpm.agentTask.branch.create" value="feat/open-b-')), `expected a per-node branch.create header, got ${JSON.stringify(headers)}`);
  // No `__repoSpec` marker survives injection — it is the compiler's digest-stable anchor only.
  assert(!p.bpmn.includes("__repoSpec"), "the __repoSpec marker is fully replaced");
  // No run-root `io.nanobpm.agentTask` variable — the envelope rides headers now, not a run variable.
});

test("a node's DECLARED repository/baseBranch WINS over the run-level fallback; a bare node falls back (#739)", async () => {
  const graph: DeliveryGraph = {
    name: "cross-repo fan-out",
    nodes: [
      { id: "own", kind: "agent", agent: { jobType: "senior:feature", prompt: "own repo", repository: "acme/widget", baseBranch: "develop" } },
      { id: "fallback", kind: "agent", agent: { jobType: "senior:feature", prompt: "run repo" } },
    ],
    edges: [{ from: "own", to: "fallback" }],
  };
  const p = await prepareOk(graph, { repository: "owner/repo", baseBranch: "main" });
  const headers = agentHeaders(p.bpmn);
  // The declared node points at its OWN repo + base…
  assert(headers.some((h) => h.includes('repository.url" value="https://github.com/acme/widget.git"')), "declared repo wins");
  assert(headers.some((h) => h.includes('repository.ref" value="develop"')), "declared base wins");
  // …while the bare node inherits the run-level fallback.
  assert(headers.some((h) => h.includes('repository.url" value="https://github.com/owner/repo.git"')), "bare node falls back to run repo");
  assert(headers.some((h) => h.includes('repository.ref" value="main"')), "bare node falls back to run base");
});

test("a fully NODE-PROVISIONED cross-repo graph dispatches with NO run-level repository and NO repoless (#739)", async () => {
  const graph: DeliveryGraph = {
    name: "self-provisioned",
    nodes: [
      { id: "a", kind: "agent", agent: { jobType: "senior:feature", prompt: "a", repository: "acme/one" } },
      { id: "b", kind: "agent", agent: { jobType: "senior:feature", prompt: "b", repository: "acme/two" } },
    ],
    edges: [{ from: "a", to: "b" }],
  };
  // Neither a run-level repository/baseBranch NOR repoless — every node self-provisions.
  const p = await prepareOk(graph, {});
  const headers = agentHeaders(p.bpmn);
  assert(headers.some((h) => h.includes("acme/one.git")), "node a → acme/one");
  assert(headers.some((h) => h.includes("acme/two.git")), "node b → acme/two");
});

test("a declared repository WITHOUT a base branch omits ref/baseRef — the harness clones the default branch (#739)", async () => {
  const graph: DeliveryGraph = {
    name: "no base",
    nodes: [{ id: "a", kind: "agent", agent: { jobType: "senior:feature", prompt: "a", repository: "acme/one" } }],
    edges: [],
  };
  // Call the runner DIRECTLY with no run-level fallback (the shared `prepareOk` helper would inject one),
  // so the node's declared repo is the sole source and its base is genuinely unknown.
  const r = await prepareDeliveryGraph(graph, {});
  assert(r.ok, `expected ok:true, got ${JSON.stringify(r)}`);
  const headers = agentHeaders(r.prepared.bpmn);
  assert(headers.some((h) => h.includes('repository.url" value="https://github.com/acme/one.git"')), "url present");
  assert(!headers.some((h) => h.includes("repository.ref")), "no ref → clone the repo default branch");
  assert(!headers.some((h) => h.includes("repository.baseRef")), "no baseRef either");
  // Even without a known base, the deterministic isolation branch is still emitted (issue #776): the
  // harness cuts `feat/<node.id>` off the cloned default tip, so the agent never commits on the default.
  assert(headers.some((h) => h.includes('io.nanobpm.agentTask.branch.create" value="feat/a-')), `expected branch.create even without a base, got ${JSON.stringify(headers)}`);
});

test("each agent cell gets its OWN deterministic feat/<node.id> branch.create — never a shared branch (#776)", async () => {
  const graph: DeliveryGraph = {
    name: "deterministic isolation branches",
    nodes: [
      { id: "impl-a", kind: "agent", agent: { jobType: "senior:feature", prompt: "a", repository: "acme/one" } },
      { id: "impl-b", kind: "agent", agent: { jobType: "senior:feature", prompt: "b", repository: "acme/two" } },
    ],
    edges: [{ from: "impl-a", to: "impl-b" }],
  };
  const p = await prepareOk(graph, {});
  const branches = agentHeaders(p.bpmn).filter((h) => h.includes("io.nanobpm.agentTask.branch.create"));
  // Two distinct cells → two distinct per-node branches, so no two agents can collide on one branch.
  assert(branches.some((h) => h.includes('value="feat/impl-a-')), `expected feat/impl-a, got ${JSON.stringify(branches)}`);
  assert(branches.some((h) => h.includes('value="feat/impl-b-')), `expected feat/impl-b, got ${JSON.stringify(branches)}`);
  assertEquals(branches.length, 2, "exactly one branch.create per agent cell");
});

test("an explicit repoless run emits NO branch.create — no envelope at all (#776/#729)", async () => {
  const p = await prepareOk(GRAPH, { repoless: true });
  assert(!p.bpmn.includes("io.nanobpm.agentTask.branch.create"), "a repoless run carries no isolation branch either");
});

test("a node id that derives an invalid git ref degrades to NO branch.create — never emits an unusable feat/... (#776)", async () => {
  // Node ids are only constrained by `^[A-Za-z_][A-Za-z0-9_.-]*$`, laxer than git's ref rules: `a..b` and
  // `a.lock` pass id validation but produce ill-formed `feat/...` refs the harness cannot create. The
  // runner must degrade to the pre-#776 agent-cuts-its-own-branch behaviour (no branch.create) for those,
  // not emit a branch the harness will choke on — while a sibling with a valid id still gets its branch.
  const graph: DeliveryGraph = {
    name: "invalid-ref node ids degrade",
    nodes: [
      { id: "a..b", kind: "agent", agent: { jobType: "senior:feature", prompt: "a", repository: "acme/one" } },
      { id: "a.lock", kind: "agent", agent: { jobType: "senior:feature", prompt: "b", repository: "acme/two" } },
      { id: "ok", kind: "agent", agent: { jobType: "senior:feature", prompt: "c", repository: "acme/three" } },
    ],
    edges: [{ from: "a..b", to: "a.lock" }, { from: "a.lock", to: "ok" }],
  };
  const p = await prepareOk(graph, {});
  const branches = agentHeaders(p.bpmn).filter((h) => h.includes("io.nanobpm.agentTask.branch.create"));
  // Only the valid-id cell keeps a branch.create; the two invalid-ref ids emit none (their agents still
  // provision an isolated clone, they just cut their own branch inside it — the pre-#776 fallback).
  assertEquals(branches.length, 1, `only the valid id keeps a branch.create, got ${JSON.stringify(branches)}`);
  assert(branches[0].includes('value="feat/ok-'), `expected feat/ok, got ${JSON.stringify(branches)}`);
});

test("agentNodeRepoEnvelope emits branch.create off the base when known, off the default when not, and omits it when blank (#776)", () => {
  // `branch` is a TOP-LEVEL sibling of `repository` (issue #882) — the harness reads it from the
  // envelope root, NOT from `repository.branch`.
  const withBase = (agentNodeRepoEnvelope("acme/one", "main", "feat/n1") as any)["io.nanobpm.agentTask"];
  assertEquals(withBase.repository.ref, "main", "known base → checked-out ref");
  assertEquals(withBase.branch.create, "feat/n1", "the harness cuts feat/<node.id> off the base");
  assertEquals("branch" in withBase.repository, false, "branch must NOT be nested under repository");
  const noBase = (agentNodeRepoEnvelope("acme/one", null, "feat/n2") as any)["io.nanobpm.agentTask"];
  assertEquals("ref" in noBase.repository, false, "no base → clone the default branch");
  assertEquals(noBase.branch.create, "feat/n2", "branch.create is still emitted off the default tip");
  // A whitespace-tainted branch is trimmed; a blank/absent one omits the `branch` key (pre-#776 behaviour).
  assertEquals((agentNodeRepoEnvelope("acme/one", "main", "  feat/n3  ") as any)["io.nanobpm.agentTask"].branch.create, "feat/n3");
  for (const blank of [null, undefined, "", "   "]) {
    const r = (agentNodeRepoEnvelope("acme/one", "main", blank as any) as any)["io.nanobpm.agentTask"];
    assertEquals("branch" in r, false, `expected no branch key for ${JSON.stringify(blank)}`);
  }
});

test("prepareDeliveryGraph seeds NO envelope ONLY on an EXPLICIT repoless run — the conscious opt-out (#729)", async () => {
  const p = await prepareOk(GRAPH, { repoless: true });
  assert(!p.bpmn.includes("io.nanobpm.agentTask.repository"), "an explicit repoless run must emit no repository envelope");
  assert(!p.bpmn.includes("__repoSpec"), "the marker is stripped on a repoless run too");
});

test("prepareDeliveryGraph THROWS on an unresolved repo/base when NOT repoless — never a silent shared launch dir (#729/#739)", async () => {
  // Issue #729: the fan-out seed is REQUIRED. An agent cell that declares no repository AND has no
  // run-level repository fallback (and no explicit `repoless` opt-out) must fail LOUDLY at prepare time
  // rather than silently degrade to the worker's shared launch dir (issue #684's field failure). GRAPH's
  // `open-b` node declares no repository. A run-level repository WITHOUT a base is NOT unresolved (#739:
  // the cell clones the repo's default branch) — only a missing/blank repository is unresolved.
  for (const options of [{}, { baseBranch: "main" }, { repository: "  ", baseBranch: "main" }]) {
    await assertRejects(
      () => prepareDeliveryGraph(GRAPH, options),
      RepoEnvelopeUnresolvedError,
    );
  }
});

test("a run-level repository WITHOUT a base branch RESOLVES every bare cell — the default-branch clone (#739)", async () => {
  // The #739 relaxation: an issue ref carries only `owner/repo`, no branch. A run-level repository with
  // no base is a legitimate fallback — each bare cell clones that repo's DEFAULT branch, no ref header.
  const r = await prepareDeliveryGraph(GRAPH, { repository: "owner/repo" });
  assert(r.ok, `expected ok:true, got ${JSON.stringify(r)}`);
  const headers = agentHeaders(r.prepared.bpmn);
  assert(headers.some((h) => h.includes('repository.url" value="https://github.com/owner/repo.git"')), "bare cell inherits run repo");
  assert(!headers.some((h) => h.includes("repository.ref")), "no run base → clone the default branch");
});

test("prepareDeliveryGraph THROWS on a malformed run-level repository rather than emitting a bogus clone URL (#729)", async () => {
  // A value that is not exactly `owner/repo` (a trailing `.git`) is an UNRESOLVED fallback — it must
  // throw, never degrade to a double-suffixed `…/owner/repo.git.git` clone URL.
  await assertRejects(
    () => prepareDeliveryGraph(GRAPH, { repository: "owner/repo.git", baseBranch: "main" }),
    RepoEnvelopeUnresolvedError,
  );
});

test("a malformed NODE-declared repository is REJECTED at validation (#739)", async () => {
  const graph: DeliveryGraph = {
    name: "bad node repo",
    nodes: [{ id: "a", kind: "agent", agent: { jobType: "senior:feature", prompt: "a", repository: "acme/one.git" } }],
    edges: [],
  };
  // A node whose declared repository is malformed (a trailing `.git`) is caught by the semantic validator
  // as `invalid-node-repository` — the graph never compiles, so it can never inject a bogus clone URL
  // nor silently fall back to the run level (which would mask the operator's typo).
  const r = await prepareDeliveryGraph(graph, { repository: "owner/repo", baseBranch: "main" });
  assert(!r.ok, "a malformed node repository fails to prepare");
  assert(r.errors.some((e) => e.path === "nodes[0].agent.repository"), `expected an invalid-node-repository error, got ${JSON.stringify(r.errors)}`);
});

test("prepareDeliveryGraph THROWS when repoless is combined with repository/baseBranch — never silently disables isolation (#729)", async () => {
  // `repoless: true` is mutually exclusive with `repository`/`baseBranch`. The dispatch door rejects the
  // conflicting shape with a 400, but a PROGRAMMATIC caller that bypasses the door could pass both — and
  // the runner would silently drop the repo/base and emit no envelope, re-disabling the exact isolation
  // the repo/base named. The runner must fail LOUDLY too (defense-in-depth).
  for (const options of [
    { repoless: true, repository: "owner/repo", baseBranch: "main" },
    { repoless: true, repository: "owner/repo" },
    { repoless: true, baseBranch: "main" },
  ]) {
    await assertRejects(
      () => prepareDeliveryGraph(GRAPH, options),
      RepoEnvelopeConflictError,
    );
  }
});

test("the canonical `agent → converge-merge → wait[pr merged]` graph DISPATCHES with a fact-bound wait target (#570)", async () => {
  // Regression for #570: a `wait[pr]` node whose `target` is a fact reference (`open.pr`, the #548
  // late-binding shape the guide documents as canonical) COMPILED+staged but threw at dispatch —
  // `buildNodeInput`'s wait case eagerly `parseProbe`'d the fact-ref target as a literal `owner/repo#N`
  // and aborted the whole launch. It must now LAUNCH (the target is resolved at runtime by the
  // readiness-probe worker), while a genuinely malformed literal still fails loudly (see the
  // deliveryRunner sibling assertion + readiness.test.ts).
  const graph: DeliveryGraph = {
    name: "canonical land shape",
    nodes: [
      { id: "open", kind: "agent", agent: { jobType: "senior:feature", prompt: "open a PR" }, emits: [{ name: "pr", type: "pr" }] },
      { id: "converge-merge", kind: "connector", connector: { target: "converge-merge", payload: { pr: "open.pr" } } },
      { id: "merged", kind: "wait", wait: { kind: "pr", target: "open.pr", match: { prState: "merged" }, onTimeout: "escalate" } },
    ],
    edges: [
      { from: "open.pr", to: "converge-merge" },
      { from: "open.pr", to: "merged" },
    ],
  };
  // Dispatch through the full launch path (prepare → deploy → createInstance). Before the fix this
  // threw synchronously inside buildNodeInput; now it launches.
  const engine = {
    deployResources: async () => [],
    createInstance: async () => ({ processInstanceKey: "555" }),
  };
  const r = await runDeliveryGraph(engine, graph, { repoless: true });
  assert(r.ok, `expected the canonical fact-bound wait[pr] graph to launch, got ${JSON.stringify(r)}`);
  assertEquals(r.handle.processInstanceKey, "555");
});
test("PR #934 producer contract prompt: no accepted status is ever cited as a forbidden example", () => {
  // Class: the rejection sentence named `success` as invalid after it became an accepted alias, so every
  // agent got contradictory instructions. Every accepted status must be absent from that sentence.
  const rendered = renderProducerContract([]);
  const rejectLine = rendered.split("\n").find((l) => l.includes("including a free-form"));
  assert(rejectLine !== undefined, `the fail-closed warning carries rejection examples, got: ${rendered}`);
  const examples = rejectLine.split("including a free-form")[1] ?? "";
  for (const s of AGENT_TERMINAL_SUCCESS_STATUSES) {
    assert(!examples.includes(`\`${s}\``), `accepted status "${s}" must not be cited as a rejected example: ${rejectLine}`);
  }
  assert(examples.includes("`in_progress`"), `a genuine out-of-vocabulary example remains: ${rejectLine}`);
});

test("#962 nodeInputs seeds the lowered enrollment config (target + run-unique dedupe key) for a policy-carrying agent only", async () => {
  // The compiler lowers `agent.converge`/`agent.merge` to an in-body `pr.delivery-connector` enrollment
  // task that reads `target`/`dedupeKey` from the runner-seeded `nodeInputs.<el>.enrollment` block —
  // the SAME connector config names an authored connector node seeds. The target is DERIVED from the
  // one canonical flag→target mapping (agentEnrollmentTarget) and the dedupe key is run-unique
  // (`<runKey>:<element>:enrollment`), so a re-run of the same content-addressed graph enrolls afresh
  // while an at-least-once job redelivery collapses onto the one ledger row.
  const graph: DeliveryGraph = {
    nodes: [
      { id: "impl", kind: "agent", agent: { jobType: "senior:feature", converge: true, merge: true }, emits: [{ name: "pr", type: "pr" }] },
      { id: "review", kind: "agent", agent: { jobType: "senior:review", converge: true } },
      { id: "plain", kind: "agent", agent: { jobType: "senior:chore" } },
    ],
    edges: [],
  };
  const p = await prepareOk(graph, { runKey: "run-962" });
  // Element ids are positional by sorted node id: impl → n0, plain → n1, review → n2.
  assertEquals(p.nodeInputs.n0 && (p.nodeInputs.n0 as Record<string, unknown>).enrollment, { target: "converge-merge", dedupeKey: "run-962:n0:enrollment", runKey: "run-962" }, "converge+merge lowers to the unit-level land target");
  assertEquals(p.nodeInputs.n2 && (p.nodeInputs.n2 as Record<string, unknown>).enrollment, { target: "converge", dedupeKey: "run-962:n2:enrollment", runKey: "run-962" }, "converge-only lowers to the review-only target");
  assertEquals((p.nodeInputs.n1 as Record<string, unknown>).enrollment, undefined, "a policy-less agent seeds no enrollment block");
  // A distinct runKey re-keys the enrollment (a fresh run re-enrolls; the SAME run's redelivery dedupes).
  const rerun = await prepareOk(graph, { runKey: "run-963" });
  assertEquals(rerun.nodeInputs.n0 && (rerun.nodeInputs.n0 as Record<string, unknown>).enrollment, { target: "converge-merge", dedupeKey: "run-963:n0:enrollment", runKey: "run-963" }, "the dedupe key tracks the run key");
  // A terminal relaunch (fresh branchScope, same runKey) re-keys enrollment too, so the earlier
  // execution's delivered ledger row never skips the new PR's submit (issue #1175 review).
  const relaunch = await prepareOk(graph, { runKey: "run-962", branchScope: "run-962:proc-7" });
  assertEquals(relaunch.nodeInputs.n0 && (relaunch.nodeInputs.n0 as Record<string, unknown>).enrollment, { target: "converge-merge", dedupeKey: "run-962:proc-7:n0:enrollment", runKey: "run-962" }, "a terminal relaunch's enrollment follows its execution scope");
});

test("#1175 a terminal relaunch (fresh branchScope) keeps a real wait node's gateKey run-keyed", async () => {
  const graph: DeliveryGraph = {
    nodes: [
      { id: "open", kind: "agent", agent: { jobType: "senior:feature", converge: true }, emits: [{ name: "pr", type: "pr" }] },
      { id: "merged", kind: "wait", wait: { kind: "pr", target: "open.pr", match: { prState: "merged" }, onTimeout: "escalate" } },
    ],
    edges: [{ from: "open.pr", to: "merged" }],
  };
  const gateKeyOf = (p: Awaited<ReturnType<typeof prepareOk>>) =>
    (Object.values(p.nodeInputs).find((v) => "gateKey" in v) as { gateKey?: string } | undefined)?.gateKey;
  const first = await prepareOk(graph, { runKey: "run-1175" });
  const relaunch = await prepareOk(graph, { runKey: "run-1175", branchScope: "run-1175:proc-7" });
  const firstKey = gateKeyOf(first);
  assert(typeof firstKey === "string" && firstKey.startsWith("run-1175:"), `a wait node seeds a run-keyed gateKey, got ${String(firstKey)}`);
  assertEquals(gateKeyOf(relaunch), firstKey, "a terminal relaunch's wait gateKey stays run-keyed (not branch-scoped)");
});

test("#962 a policy node with no fact-qualified outgoing edge still renders pr as REQUIRED in its prompt (compiler/runner share one derivation)", async () => {
  // The compiled contract gate treats the lowered enrollment as a required consumer of `pr`; the
  // runner's producer-contract prompt must agree, or following the prompt (omitting `pr`) trips the gate.
  const graph: DeliveryGraph = {
    nodes: [
      { id: "impl", kind: "agent", agent: { jobType: "senior:feature", converge: true }, emits: [{ name: "pr", type: "pr" }] },
      { id: "plain", kind: "agent", agent: { jobType: "senior:chore" }, emits: [{ name: "pr", type: "pr" }] },
    ],
    edges: [],
  };
  const p = await prepareOk(graph, { runKey: "run-962b" });
  const policyPrompt = String((p.nodeInputs.n0 as Record<string, unknown>).appendPrompt);
  const plainPrompt = String((p.nodeInputs.n1 as Record<string, unknown>).appendPrompt);
  assert(policyPrompt !== plainPrompt, "the policy node's prompt must differ from a policy-less node's (pr is required there)");
  assert(policyPrompt.length > plainPrompt.length && policyPrompt.includes("`pr`"), `the policy prompt names pr in its required contract: ${policyPrompt}`);
});

test("#1059 runDeliveryGraph echoes `effective` derived from the EXACT seeded variables (default + opted-in escalation)", async () => {
  for (const autoResolveEscalations of [undefined, true]) {
    let captured: Record<string, unknown> | undefined;
    const engine = {
      deployResources: async () => [],
      createInstance: async (args: { variables: Record<string, unknown> }) => {
        captured = args.variables;
        return { processInstanceKey: "556" };
      },
    };
    const r = await runDeliveryGraph(engine, GRAPH, { repoless: true, autoResolveEscalations });
    assert(r.ok, `expected ok:true, got ${JSON.stringify(r)}`);
    assert(captured, "createInstance was called with a variables argument");
    assertEquals(r.handle.effective, deriveEffectiveSettings(captured), "the echo is the seed, not a re-derivation from the request");
    assertEquals(r.handle.effective.autoResolveEscalations, autoResolveEscalations === true);
    assertEquals(captured.autoResolveEscalations, autoResolveEscalations === true);
  }
});

test("issue #1189 review: the staged escalation candidate group is seeded at the run root (absent → not seeded)", async () => {
  for (const escalationCandidateGroup of [undefined, "acme:api"]) {
    let captured: Record<string, unknown> | undefined;
    const engine = {
      deployResources: async () => [],
      createInstance: async (args: { variables: Record<string, unknown> }) => {
        captured = args.variables;
        return { processInstanceKey: "557" };
      },
    };
    const r = await runDeliveryGraph(engine, GRAPH, { repoless: true, escalationCandidateGroup });
    assert(r.ok && captured, "launched");
    assertEquals(captured.escalationCandidateGroup, escalationCandidateGroup);
  }
});

test("issue #1189 review: the submitter assignee is seeded at the run root (absent/blank → not seeded)", async () => {
  for (const [escalationAssignee, expected] of [[undefined, undefined], ["  ", undefined], [" alice ", "alice"]] as const) {
    let captured: Record<string, unknown> | undefined;
    const engine = {
      deployResources: async () => [],
      createInstance: async (args: { variables: Record<string, unknown> }) => {
        captured = args.variables;
        return { processInstanceKey: "558" };
      },
    };
    const r = await runDeliveryGraph(engine, GRAPH, { repoless: true, escalationAssignee });
    assert(r.ok && captured, "launched");
    assertEquals(captured.escalationAssignee, expected);
  }
});

test("issue #1189 review: EVERY compiled escalation user task binds the canonical submitter assignee", async () => {
  const { bpmn } = await prepareOk(GRAPH);
  const defs = bpmn.match(/<zeebe:assignmentDefinition[^>]*>/g) ?? [];
  assert(defs.length > 0, "the graph compiles at least one escalation user task");
  for (const d of defs) assert(/\sassignee=['"]/.test(d), `unassigned escalation task: ${d}`);
});

test("two runs of the same graph get DISTINCT agent branches; a relaunch of one run re-derives the SAME branch (#1175)", async () => {
  const branchOf = (bpmn: string) => agentHeaders(bpmn).find((h) => h.includes("io.nanobpm.agentTask.branch.create"));
  const a = await prepareOk(GRAPH);
  const b = await prepareOk(GRAPH);
  assert(branchOf(a.bpmn) && branchOf(b.bpmn), "each run emits a branch.create");
  assert(branchOf(a.bpmn) !== branchOf(b.bpmn), "an earlier run's leftover branch can never collide with a later run's");
  const r1 = await prepareOk(GRAPH, { runKey: "0a1b2c3d-4e5f" });
  const r2 = await prepareOk(GRAPH, { runKey: "0a1b2c3d-4e5f" });
  assertEquals(branchOf(r1.bpmn), branchOf(r2.bpmn));
  const scoped = await prepareOk(GRAPH, { runKey: "0a1b2c3d-4e5f", branchScope: "0a1b2c3d-4e5f:42" });
  assert(branchOf(scoped.bpmn)!.includes(`value="${runScopedBranch("feat/open-b", "0a1b2c3d-4e5f:42")}"`), "an explicit branchScope overrides the run key");
  assert(branchOf(r1.bpmn)!.includes(`value="${runScopedBranch("feat/open-b", "0a1b2c3d-4e5f")}"`), `got ${branchOf(r1.bpmn)}`);
});

test("a direct run with a '['-prefixed runKey gets the SAME fresh scope as dispatch, never a relaunch's (#1175)", async () => {
  const branchOf = (bpmn: string) => agentHeaders(bpmn).find((h) => h.includes("io.nanobpm.agentTask.branch.create"));
  const forged = '["rk","1"]';
  const direct = await prepareOk(GRAPH, { runKey: forged });
  const viaDispatch = await prepareOk(GRAPH, { runKey: forged, branchScope: freshBranchScope(forged) });
  const relaunch = await prepareOk(GRAPH, { runKey: "rk", branchScope: relaunchBranchScope("rk", "1") });
  assertEquals(branchOf(direct.bpmn), branchOf(viaDispatch.bpmn));
  assert(branchOf(direct.bpmn) !== branchOf(relaunch.bpmn), "a direct fresh run must never share a relaunch's branch");
});

test("runDeliveryGraph serialises deploy+createInstance per definition so a concurrent run cannot start on another run's deploy (#1175)", async () => {
  const log: string[] = [];
  let latest = "";
  const engine = {
    async deployResources(rs: { content: string }[]) {
      await new Promise((r) => setTimeout(r, 5));
      latest = rs[0].content;
      log.push("deploy");
      return { deployed: 1 };
    },
    async createInstance() {
      await new Promise((r) => setTimeout(r, 5));
      log.push(`create:${["aaaaaaaa", "bbbbbbbb"].find((k) => latest.includes(runScopedBranch("feat/open-b", k)))}`);
      return { processInstanceKey: "1" };
    },
  };
  const opts = { repository: "owner/repo", baseBranch: "main" };
  await Promise.all([runDeliveryGraph(engine, GRAPH, { ...opts, runKey: "aaaaaaaa" }), runDeliveryGraph(engine, GRAPH, { ...opts, runKey: "bbbbbbbb" })]);
  // Either run may take the lock first, but each create must immediately follow its OWN deploy.
  assertEquals([log[0], log[2]], ["deploy", "deploy"]);
  assertEquals([log[1], log[3]].sort(), ["create:aaaaaaaa", "create:bbbbbbbb"]);
});

// PR #1302 review (human answer on escalation 3518): a skipped agent opens no PR, so the agent-facing
// producer contract must allow `pr: null` for a `skipped` outcome EXACTLY where the compiled gate does,
// and still demand a non-null `pr` for every other outcome.
test("#1028 the producer contract mirrors the gate's skip exemption for pr", async () => {
  const graph = (consumer: Record<string, unknown>): DeliveryGraph => ({
    name: "skip-contract",
    nodes: [{ id: "a", kind: "agent", agent: { jobType: "senior:feature", prompt: "do it" }, emits: [{ name: "pr", type: "pr" }] }, consumer],
    edges: [{ from: "a.pr", to: String(consumer.id) }],
  } as unknown as DeliveryGraph);
  const promptOf = async (consumer: Record<string, unknown>): Promise<string> => {
    const p = await prepareOk(graph(consumer));
    const a = Object.values(p.nodeInputs).find((v) => String((v as Record<string, unknown>).appendPrompt ?? "").includes("do it")) as Record<string, unknown> | undefined;
    return String(a?.appendPrompt);
  };
  const pr = [{ name: "pr", type: "pr" as const }];
  const aware = await promptOf({ id: "conv", kind: "connector", connector: { target: "converge-merge", payload: { pr: "a.pr" } } });
  assert(aware.includes(renderProducerContract(pr, pr)), "a skip-aware consumer: the prompt lets a skipped outcome leave pr null");
  assert(aware.includes("ONLY when your `status` is `skipped`"), "the exception is scoped to the skipped status");
  const blind = await promptOf({ id: "notify", kind: "connector", connector: { target: "slack", payload: { pr: "a.pr" } } });
  assert(blind.includes(renderProducerContract(pr)) && !blind.includes("ONLY when your `status` is `skipped`"), "a skip-blind consumer: pr is required non-null even when skipped");
});

test("producer contract skip routing (#1402): a skipped producer is told to populate exactly the routing facts the gate requires on a skip", async () => {
  // The compiled gate requires a no-default split's guard facts non-null even on `status: "skipped"`
  // (a null guard strands the run). The prompt must name exactly those — derived from the same
  // `producerGuardFacts` source — or a skipping agent is parked on a producer-contract escalation.
  const graph: DeliveryGraph = {
    name: "guarded skip producer",
    nodes: [
      { id: "classify", kind: "agent", agent: { jobType: "senior:feature", prompt: "classify it" }, emits: [{ name: "verdict", type: "boolean" }, { name: "note", type: "string" }] },
      { id: "migrate", kind: "connector", connector: { target: "npm:install", dedupeKey: "m-1" } },
      { id: "release", kind: "connector", connector: { target: "npm:publish", dedupeKey: "r-1" } },
    ],
    edges: [
      { from: "classify", to: "migrate", when: "classify.verdict", equals: true },
      { from: "classify", to: "release", when: "classify.verdict", equals: false },
    ],
  };
  const p = await prepareOk(graph);
  const classify = Object.values(p.nodeInputs).find((v) => "jobType" in v && String((v as Record<string, unknown>).appendPrompt).includes("classify it")) as Record<string, unknown> | undefined;
  assert(classify, "the classify agent node is seeded");
  const prompt = String(classify!.appendPrompt);
  // Literal assertions, independent of the renderer under test (PR #1438 review).
  const marker = "When your `status` is `skipped`, you MUST still populate these routing facts non-null";
  const at = prompt.indexOf(marker);
  assert(at >= 0, "the skip-routing instruction is rendered");
  const block = prompt.slice(at).split("\n\n").slice(0, 2).join("\n\n");
  assert(block.includes("\n- `verdict`"), "the skip-required routing fact is listed in the skip-routing block");
  assert(!block.includes("`note`"), "a non-routing emit is not listed in the skip-routing block");
  assert(!prompt.includes("- `note`\n"), "a non-routing optional emit is not demanded on skip");

  // With a default edge the gate leaves the routing fact optional on a skip, so no such block renders.
  const withDefault: DeliveryGraph = { ...graph, edges: [graph.edges[0]!, { from: "classify", to: "release", default: true }] };
  const q = await prepareOk(withDefault);
  const prompt2 = String(Object.values(q.nodeInputs).find((v) => "jobType" in v && String((v as Record<string, unknown>).appendPrompt).includes("classify it")) !== undefined ? (Object.values(q.nodeInputs).find((v) => "jobType" in v && String((v as Record<string, unknown>).appendPrompt).includes("classify it")) as Record<string, unknown>).appendPrompt : "");
  assert(!prompt2.includes("you MUST still populate these routing facts") && !prompt2.includes("routing facts non-null"), "no skip-routing block when the split has a default");
});
