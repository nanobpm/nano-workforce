// Unit coverage for the deterministic delivery-graph compiler `compileDeliveryGraph` (ADR 0005,
// slice S1). The compiler is the TRUSTED inner loop: it validates (via S0's `validateDeliveryGraph`),
// compiles to a native BPMN artifact, and renders a preview — with ZERO side effects. These tests
// exercise, directly and with no HTTP:
//   • the happy path (a fully-worked release runbook → ok:true with every preview field),
//   • DETERMINISM (same JSON → byte-identical bpmn/diagram/resolved — the core trust property),
//   • rejection of every malformed class (unknown-kind / dangling / bad-from / cycle) as ok:false
//     with path-qualified errors forwarded verbatim from the validator,
//   • the trust bound — every node inlines an embedded subProcess whose inner body delegates to an
//     allowlisted engine-native worker (serviceTask `type`) or user task (human); no scriptTask/
//     callActivity appears yet (the shared cells don't carry per-node delivery semantics — tracked from #593),
//   • fan-in / fan-out / multi-root / multi-leaf → explicit parallel gateways,
//   • humanNodes[] and sideEffects[] extraction.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import type { DeliveryGraph } from "../nano-generated/api-io.d.ts";
import { missingExternalMarkerAgentTaskTypes } from "./agentic/vocab/job-types.ts";
import { AGENT_TERMINAL_SUCCESS_STATUSES, AGENT_WORK_SLA_PROCESS_ID, compileDeliveryGraph, DELIVERY_CONNECTOR_PROCESS_ID, DELIVERY_HUMAN_PROCESS_ID, ISSUE_CLAIM_GATE_PROCESS_ID, LOCK_DRAIN_GATE_PROCESS_ID, PR_SLOT_GATE_PROCESS_ID, WAIT_PROBE_PROCESS_ID, digestInvisibleRawValues, graphCarriesRedactedSecrets, nodeDisplay, redactFreeText, resumeValidVar, skipExemptEmits } from "./deliveryGraphCompiler.ts";
import { isDeliveryEscalationTwin } from "./deliveryHuman.ts";
import { AGENT_RESULT_LOCAL_VARS, HUMAN_CELL_INPUT_VARS, HUMAN_CELL_WRITTEN_VARS, reservedDeliveryFactNames, validateDeliveryGraph } from "./deliveryGraph.ts";

/** Compile and assert success, returning the narrowed ok-result. */
async function compileOk(graph: unknown) {
  const r = await compileDeliveryGraph(graph);
  assert(r.ok, `expected ok:true, got ${JSON.stringify(r)}`);
  return r;
}

/** Compile and assert failure, returning the errors. */
async function compileFail(graph: unknown) {
  const r = await compileDeliveryGraph(graph);
  assert(!r.ok, `expected ok:false, got ${JSON.stringify(r)}`);
  return r.errors;
}

/** The node element of the PLANNED human step in a compiled graph — issue #1916: it calls the shared
 * `delivery-human` cell from `<el>_humanCell` (its escalation twins stay inlined, issue #731). Returns ""
 * if none. */
function humanTaskSubEl(bpmn: string): string {
  return /<bpmn:callActivity id="([A-Za-z0-9_]+)_humanCell"/.exec(bpmn)?.[1] ?? "";
}

/** The `<el>_humanCell` callActivity block of node `el` (where the per-node coercion now lives). */
function humanCellBlock(bpmn: string, el: string): string {
  const start = bpmn.indexOf(`<bpmn:callActivity id="${el}_humanCell"`);
  return start < 0 ? "" : bpmn.slice(start, bpmn.indexOf("</bpmn:callActivity>", start));
}

// The ADR's motivating case: an agent merges PR #B, a `pr` wait node watches it merge and emits
// `mergedSha`, a human does the manual OTP publish emitting `resolvedArtifact`, and a connector
// consumes the published artifact.
const RELEASE_RUNBOOK = {
  name: "release runbook",
  nodes: [
    { id: "open-b", kind: "agent", agent: { jobType: "senior:feature", prompt: "un-draft + merge #B" } },
    {
      id: "watch-b",
      kind: "wait",
      wait: { kind: "pr", target: "owner/repo#42", match: { prState: "merged" } },
      emits: [{ name: "mergedSha", type: "string" }],
    },
    {
      id: "publish",
      kind: "human",
      human: { prompt: "run the manual OTP publish" },
      emits: [{ name: "resolvedArtifact", type: "artifact" }],
    },
    { id: "consume", kind: "connector", connector: { target: "npm:install", dedupeKey: "consume-1" } },
  ],
  edges: [
    { from: "open-b", to: "watch-b" },
    { from: "watch-b.mergedSha", to: "publish" },
    { from: "publish.resolvedArtifact", to: "consume" },
  ],
};

test("happy path: a well-formed graph compiles to a full preview with no side effects", async () => {
  const r = await compileOk(RELEASE_RUNBOOK);
  assertEquals(r.ok, true);
  assert(r.bpmn.includes("<bpmn:process id=\"delivery-graph\""), "bpmn carries the compiled process");
  assert(r.diagram.startsWith("flowchart TD"), "diagram is a mermaid flowchart");
  assertEquals(r.resolved.name, "release runbook");
  assertEquals(r.resolved.nodes.length, 4);
  assertEquals(r.resolved.edges.length, 3);
  assertEquals(r.humanNodes.length, 1);
  // agent + connector are side-effecting; wait + human are not.
  assertEquals(r.sideEffects.length, 2);
});

test("#543 transcript correlation: only an agent node seeds transcriptUrlBase and emits transcriptUrl", async () => {
  const r = await compileOk(RELEASE_RUNBOOK);
  // The agent node's subProcess ioMapping threads the seeded base IN (so the completing worker can
  // build its own jobKey-scoped URL) and propagates the worker-set transcriptUrl OUT to the instance.
  assert(
    /<zeebe:input source="=if \(is defined\(transcriptUrlBase\)\) then transcriptUrlBase else null" target="transcriptUrlBase"/.test(
      r.bpmn,
    ),
    "an agent node seeds transcriptUrlBase",
  );
  assert(
    /<zeebe:output source="=if \(is defined\(transcriptUrl\)\) then transcriptUrl else null" target="transcriptUrl"/.test(r.bpmn),
    "an agent node propagates the worker-emitted transcriptUrl up to the instance scope",
  );
  // RELEASE_RUNBOOK has exactly ONE agent node — wait/human/connector must NOT carry the mapping.
  // The agent node carries exactly TWO transcriptUrl outputs, BOTH agent-local: the propagate-out
  // ioMapping (the `=if` source above) and the retry reset's `=null` clear (transcriptUrl is in
  // AGENT_RESULT_LOCAL_VARS, so the retry reset wipes the previous attempt's value — PR #863). A
  // non-agent kind carries neither, so splitting the count by source keeps that guarantee sharp.
  assertEquals(
    (r.bpmn.match(/<zeebe:output source="=if \(is defined\(transcriptUrl\)\)[^>]*target="transcriptUrl"/g) ?? []).length,
    // Two, both on the ONE agent node: the agent task → node output (issue #1029 explicit result
    // propagation) and the node subProcess → instance output.
    2,
    "only the agent node propagates transcriptUrl out (non-agent kinds do not)",
  );
  assertEquals(
    (r.bpmn.match(/<zeebe:output source="=null" target="transcriptUrl"/g) ?? []).length,
    1,
    "only the agent node's retry reset clears transcriptUrl (non-agent kinds have no reset for it)",
  );
  assertEquals(
    (r.bpmn.match(/<zeebe:output [^>]*target="transcriptUrl"/g) ?? []).length,
    3,
    "transcriptUrl outputs are exactly the agent node's task→node + node→instance propagate-out + retry-reset clear",
  );
  assertEquals(
    (r.bpmn.match(/target="transcriptUrlBase"/g) ?? []).length,
    1,
    "only the agent node seeds transcriptUrlBase",
  );
});

test("determinism: the same JSON always yields byte-identical bpmn/diagram/resolved", async () => {
  const a = await compileOk(RELEASE_RUNBOOK);
  const b = await compileOk(RELEASE_RUNBOOK);
  assertEquals(a.bpmn, b.bpmn);
  assertEquals(a.diagram, b.diagram);
  assertEquals(JSON.stringify(a.resolved), JSON.stringify(b.resolved));
  // Node ORDER in the input must not change the artifact (nodes are sorted by id).
  const shuffled = { ...RELEASE_RUNBOOK, nodes: [...RELEASE_RUNBOOK.nodes].reverse() };
  const c = await compileOk(shuffled);
  assertEquals(c.bpmn, a.bpmn);
  assertEquals(c.diagram, a.diagram);
});

test("trust bound: every node inlines an embedded subProcess delegating to an allowlisted body — no other activity type", async () => {
  const r = await compileOk(RELEASE_RUNBOOK);
  // Each of the 4 nodes compiles to an EMBEDDED subProcess; wait adds one nested retry-loop subProcess and
  // the agent one nested work-SLA subProcess, #1016, and one nested repo-lock acquire subProcess, #1348 (call activities are a no-op on the pinned WASM
  // engine, so delegation is an inlined subProcess sharing the parent scope). The ONE allowlisted
  // callActivities are the app-authored issue-claim gate each agent step calls (issue #1668) and the
  // shared `wait-probe` cell each wait node calls (issue #1812) and the shared `agent-work-sla` cell each
  // agent node's work-SLA check loop calls (issue #1814) and the shared `delivery-connector` cell each
  // connector node's dispatch + lock hand-off calls (issue #1815) and the shared `lock-drain-gate` each agent step's
  // repo-lock drain timeout calls (issue #1362) and the shared `pr-slot-gate` each PR-opening agent step calls (issue #2052) — never a caller-chosen process.
  const called = [...r.bpmn.matchAll(/<zeebe:calledElement processId="([^"]+)"/g)].map((m) => m[1]);
  assertEquals((r.bpmn.match(/<bpmn:callActivity/g) ?? []).length, called.length);
  assert(called.length > 0 && called.every((id) => id === ISSUE_CLAIM_GATE_PROCESS_ID || id === LOCK_DRAIN_GATE_PROCESS_ID || id === PR_SLOT_GATE_PROCESS_ID || id === WAIT_PROBE_PROCESS_ID || id === AGENT_WORK_SLA_PROCESS_ID || id === DELIVERY_CONNECTOR_PROCESS_ID || id === DELIVERY_HUMAN_PROCESS_ID), `only the app-authored cells are called: ${called.join(", ")}`);
  assert(called.includes(WAIT_PROBE_PROCESS_ID), "the wait node calls the shared wait-probe cell");
  assert(called.includes(AGENT_WORK_SLA_PROCESS_ID), "the agent node calls the shared agent-work-sla cell");
  // (issue #1812: the wait's probe loop is now the called `wait-probe` cell, not a nested subProcess)
  // (PR #1981 review: plus the agent's lock-drain wrapper racing the gate against the step's grant)
  assertEquals((r.bpmn.match(/<bpmn:subProcess /g) ?? []).length, 7);
  assert(!r.bpmn.includes("<bpmn:scriptTask"), "no script task is ever emitted");
  // Each node's inner body delegates to an allowlisted engine-native body: a `serviceTask` typed to a
  // worker (agent → its `senior:*` job; wait → `pr.readiness-probe`; connector → `pr.delivery-connector`)
  // or a `userTask` (human). Collect the service delegation targets.
  const types = new Set([...r.bpmn.matchAll(/<zeebe:taskDefinition type="([^"]+)"/g)].map((m) => m[1]));
  assert(types.has("senior:feature"), "agent delegates to its named job type");
  assert(r.bpmn.includes(`<zeebe:calledElement processId="${WAIT_PROBE_PROCESS_ID}"`), "wait delegates to the shared wait-probe cell (pr.readiness-probe)");
  assert(r.bpmn.includes(`<zeebe:calledElement processId="${DELIVERY_CONNECTOR_PROCESS_ID}"`), "connector delegates to the shared delivery-connector cell (pr.delivery-connector)");
  // Issue #1916: the human node calls the ONE shared `delivery-human` cell (no per-node user task); the
  // bounded service nodes still inline a human-completable escalation userTask under the per-node id.
  assert(r.bpmn.includes(`<zeebe:calledElement processId="${DELIVERY_HUMAN_PROCESS_ID}"`), "human delegates to the shared delivery-human cell");
  assert(!/<bpmn:userTask id="delivery-human-task__n\d+"/.test(r.bpmn), "no per-node human user task is inlined any more");
  assert(/<bpmn:userTask id="delivery-human-task__n\d+__esc"/.test(r.bpmn), "a bounded node inlines an escalation user task");
});

test("#884 agentDefinition: every compiled agent cell carries the engine-native AgentTask marker (durable transcript)", async () => {
  // Issue #884: a compiled `agent` cell's service task carried NO
  // `<zeebe:agentDefinition agentType="external"/>`, so the engine refused to attach an AgentInstance
  // to it (`createAgentInstance failed — … has no agentDefinition`) and every delivery-graph agent run
  // persisted NO durable agentic transcript. The hand-authored processes declare the marker on every
  // `senior:*` task (issue #745); the compiler must emit it on every agent cell it generates — the
  // defect CLASS is "every agent service task the app generates", so this guards the compiler output
  // through the SAME canonical union scanner (`missingExternalMarkerAgentTaskTypes`, the one the
  // repo-wide gate in `check-agent-definitions.ts` uses) rather than a second, driftable regex.
  const r = await compileOk(RELEASE_RUNBOOK);
  // RELEASE_RUNBOOK has exactly one agent node (`open-b` → `senior:feature`); its compiled service
  // task is `<el>_task`. A compiled agent cell is prompt-LESS (the resolved #884 "Decide", Option (a)),
  // so it is the type-keyed half of the union scanner (keyed by the `<rank>:<task>` colon-form type)
  // that sees it — and the marker must be present on THAT cell, not merely somewhere in the document
  // (a stray marker on a DIFFERENT element would not make THIS cell eligible for AgentInstance minting).
  const taskBlock = [...r.bpmn.matchAll(/<bpmn:serviceTask id="n\d+_task"[\s\S]*?<\/bpmn:serviceTask>/g)]
    .map((m) => m[0])
    .find((b) => b.includes('<zeebe:taskDefinition type="senior:feature" />')) ?? "";
  assert(taskBlock !== "", "the agent node compiles to an inner senior:feature service task");
  const ext = /<bpmn:extensionElements>[\s\S]*?<\/bpmn:extensionElements>/.exec(taskBlock)?.[0] ?? "";
  assert(
    /<zeebe:agentDefinition agentType="external" \/>/.test(ext),
    `the compiled agent cell carries <zeebe:agentDefinition agentType="external" /> inside its extensionElements, got:\n${taskBlock}`,
  );
  // The marker is a SIBLING of the dispatch verb, which stays (per #464): both must be present.
  assert(/<zeebe:taskDefinition type="senior:feature" \/>/.test(ext), "the dispatch verb stays alongside the marker");
  // And the CANONICAL union scanner — the one the repo-wide guard applies — finds NO unmarked agent
  // task in the whole compiled document (it keys an agent by its colon-form type, which every compiled
  // agent cell carries; a connector/wait/host task is not colon-form and is correctly ignored).
  assertEquals(missingExternalMarkerAgentTaskTypes(r.bpmn), []);
});

test("#884 agentDefinition: EVERY agent cell in a multi-agent graph is marked (not just the first)", async () => {
  // A marker emitted once (or only on a specific shape) would leave sibling agent cells transcript-less
  // — the 269 failed creates on a worker host came from several processes. Compile a graph whose agent nodes
  // differ (distinct job types, one with a repo spec + emits, one bare) and assert EVERY compiled
  // `<el>_task` service task carries the marker inside its own extensionElements.
  const r = await compileOk({
    nodes: [
      { id: "impl", kind: "agent", agent: { jobType: "senior:feature", repository: "nanobpm/nano-workforce", prompt: "implement #1" }, emits: [{ name: "pr", type: "pr" }] },
      { id: "review", kind: "agent", agent: { jobType: "senior:pr-review" } },
      { id: "ship", kind: "agent", agent: { jobType: "senior:trial-merge", prompt: "merge it" } },
    ],
    edges: [
      { from: "impl", to: "review" },
      { from: "review", to: "ship" },
    ],
  });
  const taskBlocks = [...r.bpmn.matchAll(/<bpmn:serviceTask id="(n\d+_task)"[\s\S]*?<\/bpmn:serviceTask>/g)];
  assertEquals(taskBlocks.length, 3, "all three agent nodes compile to an inner service task");
  for (const [block, id] of taskBlocks) {
    const ext = /<bpmn:extensionElements>[\s\S]*?<\/bpmn:extensionElements>/.exec(block)?.[0] ?? "";
    assert(
      /<zeebe:agentDefinition agentType="external" \/>/.test(ext),
      `agent cell ${id} is missing <zeebe:agentDefinition agentType="external" /> in its extensionElements`,
    );
  }
});

test("#884 prompt-less: a compiled agent cell carries NO base-prompt link (Option (a))", async () => {
  // The resolved "Decide" half of #884 (Option (a), PR #886 review): a compiled agent cell is
  // deliberately prompt-LESS. The hand-authored process prompts (`prompts/feature.md`, …) are
  // process-specific contracts — they require process variables (`variables.task`/`variables.issue`)
  // and a `feat/<task.id>` branch the generic compiled cell never supplies (it seeds only
  // `{jobType, appendPrompt, timeout}` and the harness provisions `feat/<node.id>`, #776) — so linking
  // one hands the cell instructions referencing missing inputs and a conflicting branch. The cell is
  // steered by its per-node `appendPrompt` alone; the marker alone fixes the createAgentInstance
  // failure. Pin that NO compiled agent cell emits a prompt `linkedResource` — for a mapped-looking
  // type, a bespoke type, AND a prototype-chain jobType (which must never resolve to a bogus link).
  for (const jobType of ["senior:feature", "senior:pr-review", "senior:no-such-prompt", "constructor", "__proto__", "toString"]) {
    const r = await compileOk({ nodes: [{ id: "p", kind: "agent", agent: { jobType } }], edges: [] });
    assert(
      !r.bpmn.includes('linkName="prompt"'),
      `compiled agent cell ${JSON.stringify(jobType)} must link NO base prompt (prompt-less, Option (a)), got:\n${
        r.bpmn.split("\n").filter((l) => l.includes("linkedResource")).join("\n")
      }`,
    );
  }
});

test("late-binding: a fact-qualified edge threads a boundFacts input into the consumer subProcess", async () => {
  const r = await compileOk(RELEASE_RUNBOOK);
  // `publish.resolvedArtifact -> consume`: the connector subProcess receives the human's emitted fact as
  // a boundFacts list entry, read from the flat `<producerElement>_<fact>` variable the producer publishes.
  // FEEL string literals must use single-quote XML-attribute delimiters (the engine deploy path drops
  // `&quot;`-encoded quotes silently), so the boundFacts source is single-quoted with literal quotes.
  assert(r.bpmn.includes("target=\"boundFacts\""), "the consumer receives a boundFacts input");
  const boundInput = /<zeebe:input source='=\[\{from: "publish"[^']*\}\]' target="boundFacts"/.test(r.bpmn);
  assert(boundInput, `boundFacts is a single-quoted FEEL list literal, got: ${r.bpmn.match(/source='[^']*' target="boundFacts"/)?.[0] ?? r.bpmn.match(/source="[^"]*" target="boundFacts"/)?.[0]}`);
});

test("#568 epic wait kind: an `epic` wait node compiles to a readiness gate and seeds its probe verbatim", async () => {
  // A new `wait` kind `epic` (issue #568) gates a graph on an nwf plan-fanout epic reaching "fully
  // merged", keyed by its planKey. It reuses the SAME readiness-gate machinery as `pr` (Decision 3 —
  // never a second wait loop), so it compiles through with no BPMN branch: the node delegates to
  // `pr.readiness-probe` and seeds `nodeInputs.<el>.probe` (the whole descriptor) verbatim.
  const graph = {
    name: "epic gate",
    nodes: [
      { id: "gate-epic", kind: "wait", wait: { kind: "epic", target: "nanobpm/nano-ide#488", match: { epicState: "merged" }, onTimeout: "escalate" } },
      { id: "start-b", kind: "agent", agent: { jobType: "senior:feature", prompt: "implement #567" } },
    ],
    edges: [{ from: "gate-epic", to: "start-b" }],
  };
  const r = await compileOk(graph);
  assert(r.bpmn.includes(`<zeebe:calledElement processId="${WAIT_PROBE_PROCESS_ID}"`), "the epic wait delegates to the shared wait-probe cell");
  // The epic wait's element (n0 — sorted node id `gate-epic` precedes `start-b`) seeds its probe.
  assert(r.bpmn.includes('source="=nodeInputs.n0.probe" target="probe"'), "the epic wait seeds its probe descriptor verbatim");
});

test("#572 epic prCount emit: a wait[epic] node's `prCount` fact publishes from the epic-match `prCount` bind, not the probe detail", async () => {
  // matchEpic binds `{ prCount }` on a fully-merged match, but the probe-loop only lifted
  // ready/detail/resolvedArtifact/mergedSha/observed out of the gate scope, and factSourceVar mapped
  // a non-mergedSha/non-artifact fact to `detail` — so a documented `emits: [{name:"prCount"}]` wait
  // node published the detail STRING instead of the count. Thread prCount end-to-end (Copilot #572).
  const graph = {
    name: "epic count gate",
    nodes: [
      {
        id: "gate-epic",
        kind: "wait",
        wait: { kind: "epic", target: "nanobpm/nano-ide#488", match: { epicState: "merged" }, onTimeout: "escalate" },
        emits: [{ name: "prCount", type: "number" }],
      },
      { id: "start-b", kind: "agent", agent: { jobType: "senior:feature", prompt: "implement #567" } },
    ],
    edges: [{ from: "gate-epic.prCount", to: "start-b" }],
  };
  const r = await compileOk(graph);
  // The probe-loop subProcess must lift `prCount` out of the gate scope (alongside mergedSha).
  assert(
    r.bpmn.includes('source="=if (is defined(prCount)) then prCount else null" target="prCount"'),
    "the probe loop lifts the prCount bind out of the gate scope",
  );
  // The wait node's emit output must SOURCE prCount from the `prCount` variable, not `detail`.
  assert(
    r.bpmn.includes('source="=if (is defined(waitSkipped) and waitSkipped = true) then null else if (is defined(prCount)) then prCount else null" target="n0_prCount"'),
    "the prCount emit publishes from the prCount bind variable, not the probe detail",
  );
});

test("#997 issue wait kind: an `issue` wait node compiles to the shared readiness gate, seeding its probe verbatim", async () => {
  // The `issue` wait kind (issue #997) gates a graph on GitHub ISSUE truth (closed / completed /
  // closed-by-merged-PR), reusing the SAME readiness-gate machinery as `pr`/`epic` — never a second
  // wait loop: it delegates to `pr.readiness-probe` and seeds `nodeInputs.<el>.probe` verbatim.
  const graph = {
    name: "issue gate",
    nodes: [
      { id: "gate-issue", kind: "wait", wait: { kind: "issue", target: "nanobpm/nano-workforce#997", match: { issueState: "closed-by-pr-merged" }, onTimeout: "escalate" } },
      { id: "start-b", kind: "agent", agent: { jobType: "senior:feature", prompt: "implement #996" } },
    ],
    edges: [{ from: "gate-issue", to: "start-b" }],
  };
  const r = await compileOk(graph);
  assert(r.bpmn.includes(`<zeebe:calledElement processId="${WAIT_PROBE_PROCESS_ID}"`), "the issue wait delegates to the shared wait-probe cell");
  // The issue wait's element (n0 — sorted node id `gate-issue` precedes `start-b`) seeds its probe.
  assert(r.bpmn.includes('source="=nodeInputs.n0.probe" target="probe"'), "the issue wait seeds its probe descriptor verbatim");
});

test("#997 issue wait kind: issue wait nodes compile as branches of a parallel join (AND-join over several issues)", async () => {
  // The motivating shape: join on issues A, B and C landing — three `issue` waits fan out in
  // parallel and a downstream agent starts only once every gate is green.
  const graph = {
    name: "issue join",
    nodes: [
      { id: "wait-a", kind: "wait", wait: { kind: "issue", target: "o/r#1", match: { issueState: "completed" } } },
      { id: "wait-b", kind: "wait", wait: { kind: "issue", target: "o/r#2" } },
      { id: "wait-c", kind: "wait", wait: { kind: "issue", target: "o/r#3", match: { issueState: "closed" } } },
      { id: "build", kind: "agent", agent: { jobType: "senior:feature", prompt: "integrate" } },
    ],
    edges: [
      { from: "wait-a", to: "build" },
      { from: "wait-b", to: "build" },
      { from: "wait-c", to: "build" },
    ],
  };
  const r = await compileOk(graph);
  // Each wait body calls the shared `wait-probe` cell once (issue #1812) — so three parallel issue waits
  // yield three calls, and the count SCALES with the number of joined issue gates (the AND-join compiles).
  const probes = r.bpmn.match(/<zeebe:calledElement processId="wait-probe"/g) ?? [];
  assertEquals(probes.length, 3, "each issue wait compiles to its own wait-probe branch of the join");
});

test("#997 issue wait kind: a pr-typed emit on a wait that cannot bind a PR is rejected at compile", () => {
  const variants: unknown[] = [
    { kind: "issue", target: "o/r#9", match: { issueState: "completed" } },
    { kind: "issue", target: "o/r#9", match: { issueState: "closed" } },
    { kind: "issue", target: "o/r#9" },
    { kind: "epic", target: "o/r#9" },
  ];
  for (const wait of variants) {
    const errs = validateDeliveryGraph({ name: "bad", nodes: [{ id: "w", kind: "wait", wait, emits: [{ name: "pr", type: "pr" }] }], edges: [] });
    assert(errs.some((e) => e.path === "nodes[0].emits" && e.code === "invalid-fact-type"), `rejects pr emit on ${JSON.stringify(wait)}`);
  }
  const ok = validateDeliveryGraph({
    name: "ok",
    nodes: [{ id: "w", kind: "wait", wait: { kind: "issue", target: "o/r#9", match: { issueState: "closed-by-pr-merged" } }, emits: [{ name: "pr", type: "pr" }] }],
    edges: [],
  });
  assert(!ok.some((e) => e.path === "nodes[0].emits"), "closed-by-pr-merged issue wait may emit a pr fact");
  const okPr = validateDeliveryGraph({ name: "ok", nodes: [{ id: "w", kind: "wait", wait: { kind: "pr", target: "o/r#9" }, emits: [{ name: "pr", type: "pr" }] }], edges: [] });
  assert(!okPr.some((e) => e.path === "nodes[0].emits"), "#1887 a pr wait may emit its bound (possibly replacement) pr fact");
});

test("#997 issue wait kind: the closing-PR bind never writes the shared `pr` name; parallel issue waits each emit their own bind", async () => {
  const issueWait = (id: string, n: number) => ({
    id,
    kind: "wait",
    wait: { kind: "issue", target: `o/r#${n}`, match: { issueState: "closed-by-pr-merged" } },
    emits: [{ name: "pr", type: "pr" }],
  });
  const graph = {
    name: "two-branch join",
    nodes: [issueWait("wa", 1), issueWait("wb", 2), { id: "gate-pr", kind: "wait", wait: { kind: "pr", target: "o/r#3" } }, { id: "build", kind: "agent", agent: { jobType: "senior:feature", prompt: "x" } }],
    edges: [{ from: "wa", to: "build" }, { from: "wb", to: "build" }, { from: "gate-pr", to: "build" }],
  };
  const r = await compileOk(graph);
  assert(!r.bpmn.includes('then pr else null" target="pr"'), "no wait body lifts into the bare shared `pr` variable");
  const lifts = r.bpmn.match(/then closingPr else null" target="closingPr"/g) ?? [];
  assertEquals(lifts.length, 3, "the two issue waits and the pr wait each lift their own closingPr (#1887)");
  // Each branch declares closingPr node-local, so its emit reads its OWN probe's bind.
  for (const el of ["n2", "n3"]) {
    assert(r.bpmn.includes(`source="=if (is defined(waitSkipped) and waitSkipped = true) then null else if (is defined(closingPr)) then closingPr else null" target="${el}_pr"`), `${el} emits from its own closingPr`);
  }
});

test("#997 issue wait kind: a wait[issue] node's emitted `pr` fact is consumable by a downstream pr-typed node", async () => {
  // `closed-by-pr-merged` binds the closing PR as a `pr`-typed fact (mirroring how the canonical
  // agent -> connector[converge] -> wait[pr] shape hands its PR on): the probe loop must lift the
  // `pr` bind out of the gate scope, factSourceVar must source a `pr` emit from it, and a downstream
  // `wait[pr]` must late-bind it.
  const graph = {
    name: "issue -> pr hand-off",
    nodes: [
      {
        id: "gate-issue",
        kind: "wait",
        wait: { kind: "issue", target: "o/r#9", match: { issueState: "closed-by-pr-merged" }, onTimeout: "escalate" },
        emits: [{ name: "pr", type: "pr" }],
      },
      { id: "merged", kind: "wait", wait: { kind: "pr", target: "gate-issue.pr", match: { prState: "merged" } } },
    ],
    edges: [{ from: "gate-issue.pr", to: "merged" }],
  };
  const r = await compileOk(graph);
  // The probe-loop subProcess must lift the `pr` bind out of the gate scope (alongside mergedSha/prCount).
  assert(
    r.bpmn.includes('source="=if (is defined(closingPr)) then closingPr else null" target="closingPr"'),
    "the probe loop lifts the issue probe's `pr` bind out of the gate scope",
  );
  // The wait node's emit output must SOURCE the pr fact from the `pr` bind variable, not `detail`.
  assert(
    r.bpmn.includes('source="=if (is defined(waitSkipped) and waitSkipped = true) then null else if (is defined(closingPr)) then closingPr else null" target="n0_pr"'),
    "the pr emit publishes from the pr bind variable, not the probe detail",
  );
  // The downstream wait[pr] late-binds its target from the threaded fact.
  assert(r.bpmn.includes("target=\"boundFacts\""), "the downstream wait receives the threaded pr fact");
});

test("#499 human context: the human user-task seeds prompt/nodeId/emit context so its generic form is not contextless", async () => {
  const r = await compileOk(RELEASE_RUNBOOK);
  // The human node's subProcess ioMapping must thread the authored prompt + node identity + emit
  // context from `nodeInputs.<el>` onto the user task (the form reads them). A dropped prompt input is
  // exactly the contextless-form bug (#499). Locate the PLANNED human task (not an `__esc` twin).
  const subEl = humanTaskSubEl(r.bpmn);
  assert(subEl !== "", "the graph inlines a planned human user task");
  assert(r.bpmn.includes(`source="=nodeInputs.${subEl}.prompt" target="prompt"`), "the human task seeds its authored prompt");
  assert(r.bpmn.includes(`source="=nodeInputs.${subEl}.nodeId" target="nodeId"`), "the human task seeds its node identity");
  // The emit label/mode are DERIVED in FEEL from the seeded emits list (single source of truth) — a
  // single-quoted attribute so the literal quotes survive the engine deploy path.
  assert(
    r.bpmn.includes(`source='=if count(nodeInputs.${subEl}.emits) = 0 then "none" else "typed"' target="emitMode"`),
    "emitMode is derived from the emits count",
  );
  assert(
    r.bpmn.includes(`for _e in nodeInputs.${subEl}.emits return _e.name`) && r.bpmn.includes('target="emitLabel"'),
    "emitLabel is derived from the emits list",
  );
});

test("#499 escalation context: an agent-node timeout escalation seeds a context line naming the node, its job type, and the elapsed SLA", async () => {
  const r = await compileOk(RELEASE_RUNBOOK);
  // The `__esc` timeout-escalation user task previously carried NO ioMapping — a blank form that never
  // said a timeout occurred, on which node. It must now seed a `prompt` context line from a compile-time
  // literal (node id + job type) concatenated with the runtime elapsed SLA (`nodeTimeout`).
  const start = r.bpmn.indexOf('<bpmn:userTask id="delivery-human-task__n1__esc"');
  assert(start !== -1, "a bounded node inlines an escalation user task");
  const escBlock = r.bpmn.slice(start, r.bpmn.indexOf("</bpmn:userTask>", start));
  assert(escBlock.includes('target="prompt"'), "the escalation task seeds a prompt context line");
  assert(escBlock.includes("Node open-b (senior:feature) exceeded its SLA ("), "the context names the node and its job type");
  assert(escBlock.includes("string(nodeTimeout)"), "the context reports the elapsed SLA at runtime");
  assert(escBlock.includes('="none"') && escBlock.includes('target="emitMode"'), "the escalation labels its emit field N/A so the generic form hides the inert value input");
});

// The #514 motivating case: a `capability` wait gate that emits a version, escalating on a
// false-negative. Its escalation must be self-diagnosing (Defect A) AND resumable with its emit
// (Defect B). Two emit shapes (`version` → `detail`, `artifact` → `resolvedArtifact`) exercise the
// per-emit-type mapping.
const CAP_GATE = {
  name: "capability gate",
  nodes: [
    { id: "gv", kind: "agent", agent: { jobType: "senior:feature", prompt: "ship the rollup" } },
    {
      id: "n2",
      kind: "wait",
      wait: {
        kind: "capability",
        target: "github-releases:nanobpm/nano-ide",
        match: { package: "@nanobpm/urban", capabilityRef: "#468" },
        onTimeout: "escalate",
      },
      emits: [{ name: "publishedVersion", type: "version" }],
    },
    {
      id: "n3",
      kind: "wait",
      wait: {
        kind: "capability",
        target: "github-releases:nanobpm/nano-ide",
        match: { package: "@nanobpm/urban", capabilityRef: "#469" },
        onTimeout: "escalate",
      },
      emits: [{ name: "artifactRef", type: "artifact" }],
    },
    { id: "sink", kind: "connector", connector: { target: "npm:install", dedupeKey: "c1" } },
  ],
  edges: [
    { from: "gv", to: "n2" },
    { from: "n2.publishedVersion", to: "n3" },
    { from: "n3.artifactRef", to: "sink" },
  ],
};

/** The subProcess element id the compiler assigned to a node (elements are positional `n<k>`, not the
 * node id). Located via the subProcess `name="… · <nodeId>"` — the node id is retained as a stable
 * ` · ` suffix on the descriptive label (issue #778). */
function elementForNode(bpmn: string, nodeId: string): string {
  const escaped = nodeId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = bpmn.match(new RegExp(`<bpmn:subProcess id="([^"]+)" name="[^"]* · ${escaped}"`));
  assert(m, `a subProcess for node ${nodeId} exists`);
  return m![1];
}

/** Slice a compiled BPMN to a node's escalation user task body. A `wait` gate's twin carries the
 * `__esc__wait` kind marker (no retry path → generic form); a service node's carries the bare `__esc`.
 * Try the wait-twin id first, then the service-twin id. */
function escBlockForNode(bpmn: string, nodeId: string): string {
  const el = elementForNode(bpmn, nodeId);
  for (const suffix of ["esc__wait", "esc"]) {
    const esc = `delivery-human-task__${el}__${suffix}`;
    const start = bpmn.indexOf(`<bpmn:userTask id="${esc}"`);
    if (start !== -1) return bpmn.slice(start, bpmn.indexOf("</bpmn:userTask>", start));
  }
  assert(false, `escalation task for node ${nodeId} exists`);
  return "";
}

/** Slice a compiled BPMN to a node's escalation user task body by twin suffix (`esc` timeout or
 * `contract` producer-gate, issue #731). */
function escBlockForNodeSuffix(bpmn: string, nodeId: string, suffix: "esc" | "contract" | "esc__wait"): string {
  const esc = `delivery-human-task__${elementForNode(bpmn, nodeId)}__${suffix}`;
  const start = bpmn.indexOf(`<bpmn:userTask id="${esc}"`);
  assert(start !== -1, `escalation task ${esc} for node ${nodeId} exists`);
  return bpmn.slice(start, bpmn.indexOf("</bpmn:userTask>", start));
}

test("#514 Defect A: a capability wait-gate escalation surfaces the probe's last detail, target/match, and observed releases so it is self-diagnosing", async () => {
  const r = await compileOk(CAP_GATE);
  const esc = escBlockForNode(r.bpmn, "n2");
  // The read-only prompt context now folds in the RUNTIME last probe detail + observed candidate summary.
  assert(esc.includes('target="prompt"'), "the escalation seeds a prompt context line");
  assert(esc.includes("Last probe: ") && esc.includes("if (is defined(detail)) then string(detail)"), "the prompt folds in the last probe detail");
  assert(esc.includes("Observed: ") && esc.includes("if (is defined(observed)) then string(observed)"), "the prompt folds in the observed candidate summary");
  // Discrete diagnostic task variables the form/agent can bind directly.
  assert(esc.includes('target="probeDetail"'), "the escalation surfaces the probe's last detail as a discrete variable");
  assert(esc.includes('target="observedReleases"'), "the escalation surfaces the observed candidate releases");
  assert(/source="=if \(is defined\(probe\.target\)\) then probe\.target else nodeInputs\.[^"]+\.probe\.target" target="probeTarget"/.test(esc), "the escalation surfaces the resolved (late-bound) probe target");
  assert(/source="=nodeInputs\.[^"]+\.probe\.match" target="probeMatch"/.test(esc), "the escalation surfaces the resolved probe match");
});

test("#514 Defect B + #876 review: a resumed wait-node escalation VALIDATES the operator value onto the node's emit source (version→detail, artifact→resolvedArtifact)", async () => {
  const r = await compileOk(CAP_GATE);
  // Red before the fix: the wait escalation forced emitMode="none" (hiding the value field) and carried
  // NO output mapping, so a resume published `<el>_<fact> = null`, starving the downstream consumer.
  // (#876 review: the task VALIDATES the form's `value` on its OWN output mapping — a gateway ioMapping
  // is not visible downstream in the pinned engine — binding the emit-source var only on a valid value.)
  const escV = escBlockForNode(r.bpmn, "n2");
  // A `version` emit is sourced from `detail` — the operator's captured `value` must land there.
  assert(escV.includes('="typed"') && escV.includes('target="emitMode"'), "a wait node with emits PRESENTS its value field on escalation, not 'none'");
  assert(escV.includes("publishedVersion (version)") && escV.includes('target="emitLabel"'), "the emit label names the awaited fact");
  assert(/<zeebe:output [\s\S]*?target="detail" \/>/.test(escV), "the version emit's source var (detail) is bound on the task output");
  assert(/<zeebe:output [\s\S]*?target="[^"]*__resumeValid" \/>/.test(escV), "the task flags the resume validity");

  const escA = escBlockForNode(r.bpmn, "n3");
  // An `artifact` emit is ALSO sourced from the generic form's single `value` field (the form has no
  // `resolvedArtifact` field), validated and bound onto the artifact emit's source var
  // (resolvedArtifact) — so an artifact wait-node escalation is actually resumable via the UI.
  assert(/<zeebe:output [\s\S]*?target="resolvedArtifact" \/>/.test(escA), "the artifact emit's source var (resolvedArtifact) is bound on the task output");
});

test("#514 Defect B: a service-node escalation (agent) stays inert — no emit field, no resume output mapping (only wait resumes)", async () => {
  const r = await compileOk(CAP_GATE);
  const esc = escBlockForNode(r.bpmn, "gv");
  assert(esc.includes('="none"') && esc.includes('target="emitMode"'), "an agent-node escalation keeps its emit field hidden");
  assert(!/then value else null/.test(esc), "an emit-less agent-node escalation carries no emit-source output mapping");
  // Its only output is the retry-node decision, published as the node-unique root boolean.
  const el = elementForNode(r.bpmn, "gv");
  assert(
    esc.includes(`source='=is defined(decision) and decision = "retry"' target="${el}_retryRequested"`),
    "the escalation publishes the retry decision for the node's retry gateway",
  );
});

// #863 review r4199435326: the node-unique ROOT controls the OUTER gateways route on — `<el>_contractMet`
// (producer-contract gate) and `<el>_retryRequested` (retry gate) — are decided INSIDE the node scope
// but must be published at root (Nano evaluates gateway conditions against root vars only). An agent
// emit's source var IS its own name, and every emit source var is null-seeded node-local by
// ioMappingLines; so an emit literally named `<el>_contractMet`/`<el>_retryRequested` would null-seed a
// LOCAL shadow of the control, and nearest-scope propagation would write the gate/escalation output into
// that shadow — the outer gateway never seeing `true`, wedging the producer forever. The control names
// must be grown collision-free against every node-local emit source var (as the resume-valid flag is).
// The single node here is the first-sorted element `n0`, so emits named `n0_contractMet`/`n0_retryRequested`
// reproduce the collision exactly.
test("#863 generated root controls grow collision-free against a same-named node-local emit (no shadow)", async () => {
  const r = await compileOk({
    name: "control-collision",
    nodes: [
      {
        id: "open",
        kind: "agent",
        agent: { jobType: "senior:demo", prompt: "x" },
        emits: [
          { name: "n0_contractMet", type: "boolean" },
          { name: "n0_retryRequested", type: "boolean" },
        ],
      },
    ],
    edges: [],
  });
  const el = elementForNode(r.bpmn, "open");
  assertEquals(el, "n0", "the single node is the first-sorted element n0, so its emits collide with the bare control names");
  // The colliding emit source vars ARE null-seeded node-local — this is the shadow the controls dodge.
  assert(r.bpmn.includes('source="=null" target="n0_contractMet"'), "the colliding emit source var is null-seeded node-local");
  assert(r.bpmn.includes('source="=null" target="n0_retryRequested"'), "the colliding retry emit source var is null-seeded node-local");
  // Contract gate: the proceed output + gateway condition read the GROWN name, never the shadowed bare one.
  assert(r.bpmn.includes('target="n0_contractMet_"'), "the contract proceed output targets the grown control var");
  assert(r.bpmn.includes("=n0_contractMet_ = true"), "the producer-contract gateway reads the grown control var");
  assert(!r.bpmn.includes("=n0_contractMet = true"), "the gateway must NOT read the shadowed bare control var");
  // Retry gate (both escalations): the retry decision output + retry flow condition read the grown name.
  assert(r.bpmn.includes('target="n0_retryRequested_"'), "the retry decision output targets the grown control var");
  assert(r.bpmn.includes("=n0_retryRequested_ = true"), "the retry gateway reads the grown control var");
  assert(!r.bpmn.includes("=n0_retryRequested = true"), "the retry gateway must NOT read the shadowed bare control var");
});

// The escalation form (`delivery-escalation.form` / generic) has a SINGLE `value` field, so it can
// resume AT MOST ONE emit. A node declaring >1 emit must NOT map that single value onto every emit
// source var (it would write the same value to each, corrupting both outputs and coercing one string
// into differently-typed facts — #863 review r4180629319). Continue is inert for multi-emit; Retry
// produces the facts.
const MULTI_EMIT = {
  name: "multi-emit-required",
  nodes: [
    {
      id: "open",
      kind: "agent",
      agent: { jobType: "senior:feature" },
      emits: [
        { name: "pr", type: "pr" },
        { name: "mergedSha", type: "string" },
      ],
    },
    { id: "land", kind: "connector", connector: { target: "converge-merge", payload: { pr: "open.pr", sha: "open.mergedSha" }, dedupeKey: "land-1" } },
  ],
  edges: [
    { from: "open.pr", to: "land" },
    { from: "open.mergedSha", to: "land" },
  ],
};

test("#863 multi-emit escalation is inert: a node declaring >1 emit cannot resume through the single value field (no cross-emit corruption)", async () => {
  const r = await compileOk(MULTI_EMIT);
  // The timeout escalation (`__esc`) carries the node's OWN declared emits — both would otherwise map
  // from the one `value` field. With >1 emit the field is hidden ("none") and NO value→emit output is
  // written, so Continue falls through to the downstream default (deadlock-safe) instead of corrupting
  // both `pr` and `mergedSha` with the same operator string.
  const escTimeout = escBlockForNodeSuffix(r.bpmn, "open", "esc");
  assert(escTimeout.includes('="none"') && escTimeout.includes('target="emitMode"'), "a multi-emit timeout escalation hides its value field");
  assert(!/then value else null/.test(escTimeout), "a multi-emit timeout escalation writes NO value→emit mapping (would corrupt both)");
  assert(!/target="emitLabel"/.test(escTimeout), "a multi-emit timeout escalation emits no single emitLabel");
  // The producer-contract escalation requires BOTH emits — it too must stay inert rather than resume
  // both from one value.
  const escContract = escBlockForNodeSuffix(r.bpmn, "open", "contract");
  assert(escContract.includes('="none"') && escContract.includes('target="emitMode"'), "a multi-emit contract escalation hides its value field");
  assert(!/then value else null/.test(escContract), "a multi-emit contract escalation writes NO value→emit mapping");
  // The resolution hint must tell the operator Continue CANNOT resume (it re-parks, does not advance)
  // and Retry produces the facts — never promise a fallback exit the hard-false flag makes unreachable
  // (#863 review r4194186490).
  assert(
    escContract.includes("re-parks HERE") && escContract.includes("does NOT advance") && escContract.includes("Retry this step"),
    "the hint steers a required multi-emit resolution to Retry and says Continue re-parks (does not advance)",
  );
  assert(!escContract.includes("fallback) branch"), "the hint must NOT promise a fallback exit for a required multi-emit escalation (Continue re-parks)");
});

// A node DECLARING two facts but where only ONE is a downstream data dependency (the sibling is
// declared-but-unconsumed). The resume boundary must gate on the DECLARED-emit count, not the required
// subset: SPEC 13.3 says "any node with multiple declared emits leaves the field inert". Gating on the
// required count alone (the #863 review r4193902690 gap) wrongly offered a value-resumable Continue
// that would publish the one required fact while silently dropping its declared sibling.
const TWO_DECLARED_ONE_REQUIRED = {
  name: "two-declared-one-required",
  nodes: [
    { id: "open", kind: "agent", agent: { jobType: "senior:demo", prompt: "open a PR" }, emits: [{ name: "pr", type: "pr" }, { name: "version", type: "version" }] },
    // Only `open.pr` is consumed downstream, so `version` is declared-but-not-required.
    { id: "land", kind: "connector", connector: { target: "converge-merge", payload: { pr: "open.pr" }, dedupeKey: "land-1" } },
  ],
  edges: [{ from: "open.pr", to: "land" }],
};

test("#863 review r4193902690: a node declaring >1 emit is inert even when only ONE is required — resumability gates on DECLARED cardinality, not the required subset", async () => {
  const r = await compileOk(TWO_DECLARED_ONE_REQUIRED);
  // RED before the fix: `resumeEmits` (required) had length 1, so both escalations offered a typed
  // value-resumable Continue that published `open.pr` from the single `value` field while dropping the
  // declared-but-unrequired `version` — exactly the "multiple declared emits must leave the field inert"
  // violation. GREEN: both twins are inert (emitMode="none", no value→emit mapping, flag hard-false).
  for (const suffix of ["esc", "contract"] as const) {
    const esc = escBlockForNodeSuffix(r.bpmn, "open", suffix);
    const flagVar = resumeValidVar(`delivery-human-task__${elementForNode(r.bpmn, "open")}__${suffix}`);
    assert(esc.includes('="none"') && esc.includes('target="emitMode"'), `the __${suffix} escalation hides its value field (multiple declared emits)`);
    assert(!/then value else null/.test(esc), `the __${suffix} escalation writes NO value→emit mapping`);
    assert(!/target="pr" \/>/.test(esc), `the __${suffix} escalation binds NO pr value from the single form field`);
    assert(!/target="emitLabel"/.test(esc), `the __${suffix} escalation emits no single emitLabel`);
    assert(esc.includes(`<zeebe:output source="=false" target="${flagVar}" />`), `the __${suffix} escalation hard-sets its resume-valid flag to false (fail closed, always re-parks)`);
  }
  // The resolution hint must say Continue RE-PARKS (does not advance to a fallback branch), naming BOTH
  // declared facts, never promise a value field OR a fallback exit the inert, hard-false escalation
  // cannot take (#863 review r4194186490).
  const contract = escBlockForNodeSuffix(r.bpmn, "open", "contract");
  assert(
    contract.includes("re-parks HERE") && contract.includes("does NOT advance") && contract.includes("Retry this step"),
    "the hint steers a multi-declared resolution to Retry and says Continue re-parks (does not advance)",
  );
  assert(!contract.includes("fallback) branch"), "the hint must NOT promise a fallback exit for a multi-declared escalation owing a required emit");
  assert(contract.includes("&apos;pr&apos;/&apos;version&apos;"), "the hint names BOTH declared facts the single value field cannot supply");
});

test("#863 single-emit escalation still resumes: exactly one emit maps the operator value onto its source var", async () => {
  // Guard the boundary: the multi-emit fix must NOT regress the single-emit resume path.
  const r = await compileOk(PRODUCER_GATE);
  const esc = escBlockForNodeSuffix(r.bpmn, "open", "contract");
  assert(esc.includes('="typed"') && esc.includes('target="emitMode"'), "a single-emit contract escalation PRESENTS its value field");
  // The composed resume path (PR #876 validation nested on #863 retry) binds the single emit from the
  // form's `value` onto its source var — guarded by the fail-closed validity test — so a valid Continue
  // publishes it and a blank/invalid one re-parks.
  const contractOut = esc.match(/<zeebe:output source=(["'])(.*?)\1 target="pr"/);
  assert(contractOut, "the single emit resumes from the value field onto its source var (pr)");
  const contractFeel = contractOut[2].replaceAll("&quot;", '"');
  assert(/then value else null/.test(contractFeel), `the resume binds the operator value onto the emit source, got: ${contractFeel}`);
  assert(/is defined\(value\)/.test(contractFeel), "the resume guards on a present value (fail closed)");
});

test("#863 typed Continue: a single-emit escalation coerces/validates the textfield `value` to the emit's declared type before publishing (r4182488193)", async () => {
  // Regression guard (PR #863 Copilot High, thread r4182488193): the escalation form captures `value`
  // from a TEXTFIELD (always a string), but the single-emit resume published it unchanged for every
  // declared fact type. A Continue on a `boolean`/`number` emit therefore wrote the STRINGS
  // `"true"`/`"1"`, while a downstream guarded split compares against typed FEEL literals
  // (`= true`/`= 1`), so the guarded branch was skipped. The resume must coerce/validate using
  // `resumableEmit.type` before writing the emit source, with a defined failure path (an unparseable
  // entry publishes null → the required-emit gate / deadlock-safe default) for invalid input.
  // The emit must be REQUIRED (consumed by a downstream node) for the timeout escalation to present a
  // resumable value field (PR #872 / #876): a `use` consumer binds each producer's fact so its `__esc`
  // escalation offers the typed Continue path whose coercion this test guards.
  const boolGraph = await compileOk({
    nodes: [
      { id: "gate", kind: "agent", agent: { jobType: "j" }, emits: [{ name: "ok", type: "boolean" }] },
      { id: "use", kind: "agent", agent: { jobType: "j2" } },
    ],
    edges: [{ from: "gate.ok", to: "use" }],
  });
  const boolEsc = escBlockForNodeSuffix(boolGraph.bpmn, "gate", "esc");
  const boolOut = boolEsc.match(/<zeebe:output source='([^']*)' target="ok"/);
  assert(boolOut, "the boolean emit's escalation resume maps value onto its source var");
  const boolFeel = boolOut[1].replaceAll("&quot;", '"');
  assert(/lower case\(trim\(string\(value\)\)\)\s*=\s*"true"/.test(boolFeel), `a boolean emit coerces the trimmed/lower-cased text to a real boolean (… = "true"), got: ${boolFeel}`);
  assert(/matches\(lower case\(trim\(string\(value\)\)\)/.test(boolFeel), "a boolean emit validates the normalized text is true/false before coercing");
  assert(/else null/.test(boolFeel), "an unparseable boolean entry publishes null (the defined failure path), not the raw string");

  const numGraph = await compileOk({
    nodes: [
      { id: "n", kind: "agent", agent: { jobType: "j" }, emits: [{ name: "count", type: "number" }] },
      { id: "use", kind: "agent", agent: { jobType: "j2" } },
    ],
    edges: [{ from: "n.count", to: "use" }],
  });
  const numEsc = escBlockForNodeSuffix(numGraph.bpmn, "n", "esc");
  const numOut = numEsc.match(/<zeebe:output source=(["'])([\s\S]*?)\1 target="count"/);
  assert(numOut, "the number emit's escalation resume maps value onto its source var");
  const numFeel = numOut[2].replaceAll("&quot;", '"');
  assert(/number\(trim\(string\(value\)\)\)/.test(numFeel), `a number emit coerces the trimmed text via number(trim(string(value))), got: ${numFeel}`);
  assert(/else null/.test(numFeel), "an unparseable number entry publishes null");

  // A string-typed emit passes the text through unchanged (no coercion needed) — but the composed
  // resume path still guards it with the fail-closed validity test (PR #876), so the bind is
  // `=if (<non-blank>) then value else null`, not an unconditional `value`.
  const strGraph = await compileOk({
    nodes: [
      { id: "s", kind: "agent", agent: { jobType: "j" }, emits: [{ name: "verdict", type: "string" }] },
      { id: "use", kind: "agent", agent: { jobType: "j2" } },
    ],
    edges: [{ from: "s.verdict", to: "use" }],
  });
  const strEsc = escBlockForNodeSuffix(strGraph.bpmn, "s", "esc");
  const strOut = strEsc.match(/<zeebe:output source=(["'])(.*?)\1 target="verdict"/);
  assert(strOut, "a string emit maps the value onto its source var");
  const strFeel = strOut[2].replaceAll("&quot;", '"');
  assert(/then value else null/.test(strFeel), `a string emit passes the text value through unchanged (then value else null), got: ${strFeel}`);
  assert(/is defined\(value\)/.test(strFeel), "a string emit still guards on a present, non-blank value (fail closed)");
});

test("#863 review r4194186383: the boolean/number resume VALIDITY gate and the typed COERCION share ONE normalization — a value accepted can never be mis-published", async () => {
  // RED before the fix: the validity gate trimmed (`trim(string(value))`) but the coercion did not
  // (`lower case(string(value))`), so `\" true \"` passed the gate (validity=true) yet the coercion
  // published the WRONG boolean, and `\"TRUE\"` the coercion accepted but the gate rejected. Both sides
  // must now fold the SAME `lower case(trim(string(value)))`, so "gate accepts ⇒ bind is the same value".
  const boolGraph = await compileOk({
    nodes: [
      { id: "gate", kind: "agent", agent: { jobType: "j" }, emits: [{ name: "ok", type: "boolean" }] },
      { id: "use", kind: "agent", agent: { jobType: "j2" } },
    ],
    edges: [{ from: "gate.ok", to: "use" }],
  });
  const boolEsc = escBlockForNodeSuffix(boolGraph.bpmn, "gate", "esc");
  const boolOut = boolEsc.match(/<zeebe:output source='([^']*)' target="ok"/);
  assert(boolOut, "the boolean emit resume binds value onto its source var");
  const boolFeel = boolOut![1].replaceAll("&quot;", '"');
  // The bind is `=if <gate> then <coerce> else null`: BOTH the gate (the matches/equality) and the
  // coerce (the `= \"true\"`) read the trimmed+lower-cased text, and NO occurrence reads the old
  // un-trimmed `lower case(string(value))` form.
  assert(
    (boolFeel.match(/lower case\(trim\(string\(value\)\)\)/g) ?? []).length >= 2,
    `both the boolean gate and coercion fold lower case(trim(string(value))), got: ${boolFeel}`,
  );
  assert(!/lower case\(string\(value\)\)/.test(boolFeel), `no boolean side may read the un-trimmed lower case(string(value)), got: ${boolFeel}`);

  const numGraph = await compileOk({
    nodes: [
      { id: "n", kind: "agent", agent: { jobType: "j" }, emits: [{ name: "count", type: "number" }] },
      { id: "use", kind: "agent", agent: { jobType: "j2" } },
    ],
    edges: [{ from: "n.count", to: "use" }],
  });
  const numEsc = escBlockForNodeSuffix(numGraph.bpmn, "n", "esc");
  const numOut = numEsc.match(/<zeebe:output source=(["'])([\s\S]*?)\1 target="count"/);
  assert(numOut, "the number emit resume binds value onto its source var");
  const numFeel = numOut![2].replaceAll("&quot;", '"');
  // The number gate matches the NORMALIZED text and the coercion parses the SAME trimmed text, so the
  // gate can never accept `\" 42 \"` while `number(\" 42 \")` yields null.
  assert(/matches\(lower case\(trim\(string\(value\)\)\)/.test(numFeel), `the number gate matches the normalized text, got: ${numFeel}`);
  assert(/number\(trim\(string\(value\)\)\)/.test(numFeel), `the number coercion parses the SAME trimmed text, got: ${numFeel}`);
  assert(!/number\(value\)/.test(numFeel), `the number coercion must not parse the un-trimmed raw value, got: ${numFeel}`);
});

test("#863 review r4194186490: a multi-declared node with NO required resume target keeps the fallback-branch hint (Continue genuinely advances)", async () => {
  // The hint promises a fallback exit ONLY when Continue can actually take it — i.e. the node has NO
  // required resume target, so no validation gate re-parks it. A node declaring two emits that NO
  // downstream node consumes is such a case: the escalation is not validation-gated, so Continue
  // proceeds past the node. (Contrast the required-emit cases above, which must RE-PARK, not advance.)
  const r = await compileOk({
    name: "two-declared-none-required",
    nodes: [
      { id: "open", kind: "agent", agent: { jobType: "senior:demo", prompt: "x" }, emits: [{ name: "pr", type: "pr" }, { name: "version", type: "version" }] },
      { id: "sink", kind: "agent", agent: { jobType: "j2", prompt: "y" } },
    ],
    // `open` is sequenced before `sink` but neither of its facts is bound downstream (control-flow edge).
    edges: [{ from: "open", to: "sink" }],
  });
  const esc = escBlockForNodeSuffix(r.bpmn, "open", "esc");
  assert(esc.includes("default (fallback) branch") && esc.includes("no downstream node requires"), "a multi-declared node with no required emit keeps the fallback-branch Continue hint");
  assert(!esc.includes("re-parks HERE"), "a node with no required resume target does not re-park on Continue");
});

test("#863 human multi-emit: a human node emitting several facts with no form is REJECTED (no static form can capture them → would publish null) (r4182488264 / thread deliveryGraphCompiler.ts:1859)", async () => {
  // Regression guard (PR #863 Copilot High, thread deliveryGraphCompiler.ts:1859): a human form captures
  // ONE value, and a human node has no Retry path — so a node emitting ≥2 facts with no explicit form
  // can never capture the extra emits and would permanently schedule downstream consumers with null
  // required facts. Reject the whole CLASS at authoring time (`human-unroutable-emits`) rather than
  // silently discard emits.
  const errors = await compileFail({
    nodes: [
      { id: "h", kind: "human", human: { prompt: "do it" }, emits: [{ name: "a", type: "string" }, { name: "b", type: "string" }] },
    ],
    edges: [],
  });
  const e = errors.find((err) => err.path === "nodes[0].emits" && /no static form can/.test(err.message));
  assert(e !== undefined, `expected a human-unroutable-emits error, got ${JSON.stringify(errors)}`);

  // An explicit `human.formKey` does NOT rescue a ≥2-emit node (PR #863 Copilot High, thread
  // r4184443511): the compiled task ioMapping reads only the fixed value/resolvedArtifact/note controls,
  // never a bespoke form's per-fact fields, so the extra emits would still publish null. Rejected too.
  const explicitForm = await compileFail({
    nodes: [
      { id: "h", kind: "human", human: { prompt: "do it", formKey: "bespoke-multi" }, emits: [{ name: "a", type: "string" }, { name: "b", type: "string" }] },
    ],
    edges: [],
  });
  const ef = explicitForm.find((err) => err.path === "nodes[0].emits" && /no static form can/.test(err.message));
  assert(ef !== undefined, `expected a human-unroutable-emits error for an explicit-formKey multi-emit node, got ${JSON.stringify(explicitForm)}`);

  // …but a SINGLE non-artifact human emit still compiles and resumes from humanEmitValue (the rejection
  // must not regress the single-emit path).
  const single = await compileOk({
    nodes: [{ id: "h", kind: "human", human: { prompt: "do it" }, emits: [{ name: "verdict", type: "string" }] }],
    edges: [],
  });
  const sEl = elementForNode(single.bpmn, "h");
  const sSub = single.bpmn.slice(single.bpmn.indexOf(`<bpmn:subProcess id="${sEl}"`));
  assert(/<zeebe:output source="=if \(is defined\(humanEmitValue\)\) then humanEmitValue else null" target="[^"]+_verdict" \/>/.test(sSub), "a single-emit human node still publishes its one fact from humanEmitValue");
  // The single value-emit node embeds the generic typed-emit form.
  const sTask = sSub.slice(sSub.indexOf("<bpmn:callActivity"), sSub.indexOf("</bpmn:callActivity>"));
  assert(sTask.includes(`source='="delivery-human-generic"' target="formKey"`), "a single value-emit human node embeds the generic form");
});

test("#863 human mixed emits: one scalar + one artifact (no form) is REJECTED — no static form captures both (thread deliveryGraphCompiler.ts:1859)", async () => {
  // Regression guard (PR #863 Copilot High): the generic form has no `resolvedArtifact` control and the
  // publish form no `value` control, so a 1-scalar+1-artifact human node (two emits) has no static form
  // that captures BOTH — it resolves to the agent-router and must be rejected, not compiled with a
  // half-captured result. (A SINGLE artifact resolves to the publish form; see the artifact test below.)
  const errors = await compileFail({
    nodes: [
      { id: "h", kind: "human", human: { prompt: "do it" }, emits: [{ name: "verdict", type: "string" }, { name: "report", type: "artifact" }] },
    ],
    edges: [],
  });
  const e = errors.find((err) => err.path === "nodes[0].emits" && /no static form can/.test(err.message));
  assert(e !== undefined, `expected a human-unroutable-emits error, got ${JSON.stringify(errors)}`);
});

test("#863 human single artifact: a human node emitting ONE artifact embeds the manual-publish form (which captures resolvedArtifact) — thread deliveryGraphCompiler.ts:1859", async () => {
  // Regression guard (PR #863 Copilot High): a single-artifact human node must embed the publish form so
  // an operator actually has a `resolvedArtifact` control — the generic form has none, so it would
  // publish null. The compiler now DERIVES the form from resolveHumanForm instead of hardcoding generic.
  const r = await compileOk({
    nodes: [{ id: "h", kind: "human", human: { prompt: "publish it" }, emits: [{ name: "art", type: "artifact" }] }],
    edges: [],
  });
  const el = elementForNode(r.bpmn, "h");
  const sub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`));
  const task = sub.slice(sub.indexOf("<bpmn:callActivity"), sub.indexOf("</bpmn:callActivity>"));
  assert(task.includes(`source='="delivery-human-publish"' target="formKey"`), "a single-artifact human node embeds the manual-publish form (captures resolvedArtifact)");
  // …and its artifact emit reads the distinct artifact capture.
  const io = sub.slice(0, sub.indexOf("</bpmn:subProcess>"));
  assert(/<zeebe:output source="=if \(is defined\(humanEmitArtifact\)\) then humanEmitArtifact else null" target="[^"]+_art" \/>/.test(io), "the artifact emit reads humanEmitArtifact");
});

test("#863 human single-emit explicit form: the userTask reads the FACT-NAMED field, so a bespoke form keyed on the fact does not publish null (thread deliveryGraphCompiler.ts:1929)", async () => {
  // Regression guard (PR #863 review — "Preserve fact-named outputs from custom human forms"): a
  // single-emit human node MAY carry an explicit bespoke `formKey`; `resolveHumanForm` accepts it. The
  // canonical binding contract `bindHumanEmits` reads the fact's OWN name first (then the generic
  // `value`/`resolvedArtifact` keys), so a valid custom form returning `{ approval: "yes" }` for an
  // `approval` emit is legitimate. The userTask ioMapping must therefore read that fact-named field
  // (falling back to the canonical control) — otherwise it reads only `value`, which is undefined, and
  // the emit publishes NULL despite a correctly-filled form.
  const scalar = await compileOk({
    nodes: [{ id: "h", kind: "human", human: { prompt: "approve", formKey: "bespoke-approval" }, emits: [{ name: "approval", type: "boolean" }] }],
    edges: [],
  });
  const sEl = elementForNode(scalar.bpmn, "h");
  const sSub = scalar.bpmn.slice(scalar.bpmn.indexOf(`<bpmn:subProcess id="${sEl}"`));
  const sTask = sSub.slice(sSub.indexOf("<bpmn:callActivity"), sSub.indexOf("</bpmn:callActivity>"));
  assert(sTask.includes(`source='="bespoke-approval"' target="formKey"`), "the explicit bespoke form is attached");
  // The userTask value source must (a) read the fact-named `approval` field then fall back to `value`,
  // AND (b) COERCE that selected text to the fact's declared `boolean` type before writing
  // `humanEmitValue` — otherwise a bespoke form returning the string "true" publishes `"true"`, which the
  // downstream guarded split (`= true`) never matches (PR #863 thread r4189815989). The coercion is the
  // SAME typed-binding contract the escalation resume enforces.
  const sValueOut = sTask.match(/<zeebe:output source=(["'])(.*?)\1 target="humanEmitValue"/);
  assert(sValueOut, "the bespoke boolean form maps a value onto humanEmitValue");
  const sValueFeel = sValueOut[2].replaceAll("&quot;", '"').replaceAll("&apos;", "'");
  assert(
    /is defined\(approval\) and approval != null and string\(approval\) != null\) then approval else if \(is defined\(value\)\) then value else null/.test(sValueFeel),
    `the bespoke boolean form still reads the fact-named \`approval\` field (builtin-shadow-guarded) then \`value\`, got: ${sValueFeel}`,
  );
  assert(
    /matches\(lower case\(trim\(string\(.*\)\)\), "\^\(true\|false\)\$"\)/.test(sValueFeel) && /= "true"/.test(sValueFeel),
    `the selected bespoke boolean value is coerced/validated to a real FEEL boolean, got: ${sValueFeel}`,
  );
  assert(/else null/.test(sValueFeel), "an unparseable bespoke boolean entry publishes null (the defined failure path)");

  // The class, not the instance: a bespoke single-NUMBER form must likewise coerce the selected text to a
  // real FEEL number (the guarded split compares `= 1`, not `"1"`).
  const numeric = await compileOk({
    nodes: [{ id: "h", kind: "human", human: { prompt: "count", formKey: "bespoke-count" }, emits: [{ name: "tally", type: "number" }] }],
    edges: [],
  });
  const nEl = elementForNode(numeric.bpmn, "h");
  const nSub = numeric.bpmn.slice(numeric.bpmn.indexOf(`<bpmn:subProcess id="${nEl}"`));
  const nTask = nSub.slice(nSub.indexOf("<bpmn:callActivity"), nSub.indexOf("</bpmn:callActivity>"));
  const nValueOut = nTask.match(/<zeebe:output source=(["'])(.*?)\1 target="humanEmitValue"/);
  assert(nValueOut, "the bespoke number form maps a value onto humanEmitValue");
  const nValueFeel = nValueOut[2].replaceAll("&quot;", '"').replaceAll("&apos;", "'");
  assert(
    /is defined\(tally\) and tally != null and string\(tally\) != null\) then tally else if \(is defined\(value\)\) then value else null/.test(nValueFeel),
    `the bespoke number form still reads the fact-named \`tally\` field (builtin-shadow-guarded) then \`value\`, got: ${nValueFeel}`,
  );
  assert(/number\(/.test(nValueFeel) && /else null/.test(nValueFeel), `the selected bespoke number value is coerced via number(…) with a null failure path, got: ${nValueFeel}`);

  // The class, not the instance: the SAME gap exists for a single ARTIFACT emit with a bespoke form —
  // the fact-named field must be preferred ahead of the canonical `resolvedArtifact` control.
  const artifact = await compileOk({
    nodes: [{ id: "h", kind: "human", human: { prompt: "publish", formKey: "bespoke-publish" }, emits: [{ name: "release", type: "artifact" }] }],
    edges: [],
  });
  const aEl = elementForNode(artifact.bpmn, "h");
  const aSub = artifact.bpmn.slice(artifact.bpmn.indexOf(`<bpmn:subProcess id="${aEl}"`));
  const aTask = aSub.slice(aSub.indexOf("<bpmn:callActivity"), aSub.indexOf("</bpmn:callActivity>"));
  const aOut = aTask.match(/<zeebe:output source=(["'])(.*?)\1 target="humanEmitArtifact"/);
  assert(aOut, "a bespoke single-artifact form maps a value onto humanEmitArtifact");
  const aFeel = aOut[2].replaceAll("&quot;", '"').replaceAll("&apos;", "'");
  assert(
    /is defined\(release\) and release != null and string\(release\) != null\) then release else if \(is defined\(resolvedArtifact\)\)/.test(aFeel),
    `a bespoke single-artifact form still reads the fact-named \`release\` field (builtin-shadow-guarded) ahead of \`resolvedArtifact\`, got: ${aFeel}`,
  );
  assert(
    /matches\(trim\(string\(/.test(aFeel) && /else null/.test(aFeel),
    `a bespoke single-artifact form is now wrapped in the artifact-grammar validity gate (fail closed to null), got: ${aFeel}`,
  );

  // And the generic/publish forms (no explicit formKey) are UNAFFECTED — they still read the fixed
  // `value`/`resolvedArtifact` controls (no fact-named preference leaks in to break them).
  const generic = await compileOk({
    nodes: [{ id: "h", kind: "human", human: { prompt: "do it" }, emits: [{ name: "verdict", type: "string" }] }],
    edges: [],
  });
  const gEl = elementForNode(generic.bpmn, "h");
  const gSub = generic.bpmn.slice(generic.bpmn.indexOf(`<bpmn:subProcess id="${gEl}"`));
  const gTask = gSub.slice(gSub.indexOf("<bpmn:callActivity"), gSub.indexOf("</bpmn:callActivity>"));
  // A generic single-VALUE node does NOT read a fact-named field (only an explicit bespoke form does), so
  // it keeps the canonical `value` capture — now VALIDATED non-blank (the string rule) before publish.
  assert(!/is defined\(verdict\)/.test(gTask), "the generic single-value node must NOT read the fact-named field");
  assert(
    /trim\(string\(if \(is defined\(value\)\) then value else null\)\) != ""/.test(gTask.replaceAll("&quot;", '"')) && /then if \(is defined\(value\)\) then value else null else null/.test(gTask.replaceAll("&quot;", '"')),
    "the generic single-value node keeps the canonical `value` capture, now validated non-blank (fail closed to null)",
  );

  // The class, not the instance: a GENERIC (no formKey) single-BOOLEAN emit must ALSO coerce its captured
  // `value` text to a real FEEL boolean — the same bug bites the generic textfield, not just an explicit
  // bespoke form (PR #863 thread r4189815989, class sweep). It must NOT read a fact-named field (`verdict`),
  // only the fixed `value` control.
  const genBool = await compileOk({
    nodes: [{ id: "h", kind: "human", human: { prompt: "approve?" }, emits: [{ name: "ok", type: "boolean" }] }],
    edges: [],
  });
  const gbEl = elementForNode(genBool.bpmn, "h");
  const gbSub = genBool.bpmn.slice(genBool.bpmn.indexOf(`<bpmn:subProcess id="${gbEl}"`));
  const gbTask = gbSub.slice(gbSub.indexOf("<bpmn:callActivity"), gbSub.indexOf("</bpmn:callActivity>"));
  assert(gbTask.includes(`source='="delivery-human-generic"' target="formKey"`), "a generic single-boolean node embeds the generic form");
  const gbOut = gbTask.match(/<zeebe:output source=(["'])(.*?)\1 target="humanEmitValue"/);
  assert(gbOut, "the generic boolean form maps a value onto humanEmitValue");
  const gbFeel = gbOut[2].replaceAll("&quot;", '"').replaceAll("&apos;", "'");
  assert(!/is defined\(ok\)/.test(gbFeel), `the generic form must NOT read the fact-named field, got: ${gbFeel}`);
  assert(
    /matches\(lower case\(trim\(string\(.*\)\)\), "\^\(true\|false\)\$"\)/.test(gbFeel) && /= "true"/.test(gbFeel),
    `the generic single-boolean value is coerced/validated to a real FEEL boolean, got: ${gbFeel}`,
  );
});

test("#863 human single-emit: a non-boolean/number fact (version/url/pr/string) is VALIDATED — not just coerced — before publish (review 5430718031 'Previously missed')", async () => {
  // Regression guard (PR #863 review 5430718031, "Validate human-task fact values before publishing"):
  // the human-task path called `coerceFactValueFeel` WITHOUT the type-aware validity gate the escalation
  // resume uses (`resumeValueCondition`). That helper only validates boolean/number; its default arm
  // passes `string`/`version`/`url`/`pr` through unchanged, so a generic/custom form could publish a
  // malformed `version`/`url`/`pr` (or a blank `string`) directly downstream despite the declared type.
  // The fix wraps the binding in `resumeValueCondition` — fail closed to null on an invalid entry, the
  // SAME contract the escalation resume enforces. These compiler-level regex asserts are the
  // red-before/green-after gate (they go red the moment the validity wrap is dropped).
  const version = await compileOk({
    nodes: [{ id: "h", kind: "human", human: { prompt: "which version?" }, emits: [{ name: "ver", type: "version" }] }],
    edges: [],
  });
  const vEl = elementForNode(version.bpmn, "h");
  const vSub = version.bpmn.slice(version.bpmn.indexOf(`<bpmn:subProcess id="${vEl}"`));
  const vTask = vSub.slice(vSub.indexOf("<bpmn:callActivity"), vSub.indexOf("</bpmn:callActivity>"));
  const vOut = vTask.match(/<zeebe:output source=(["'])(.*?)\1 target="humanEmitValue"/);
  assert(vOut, "a single-version human node maps a value onto humanEmitValue");
  const vFeel = vOut[2].replaceAll("&quot;", '"').replaceAll("&apos;", "'");
  // The version grammar (`^v?\d[\w.+-]*$`, matching resumeValueCondition) must gate the bind, fail-closed.
  assert(
    /matches\(trim\(string\(.*\)\), "\^v\?\\\\d\[\\\\w\.\+-\]\*\$"\)/.test(vFeel) && /else null/.test(vFeel),
    `a single-version human emit is VALIDATED against the version grammar (fail closed to null), got: ${vFeel}`,
  );

  // The class, not the instance: a `url` emit must carry the scheme guard, and a `pr` emit the
  // owner/repo#N-or-URL grammar — every text type is validated, not only the cited `version`.
  const url = await compileOk({
    nodes: [{ id: "h", kind: "human", human: { prompt: "which url?" }, emits: [{ name: "link", type: "url" }] }],
    edges: [],
  });
  const uEl = elementForNode(url.bpmn, "h");
  const uSub = url.bpmn.slice(url.bpmn.indexOf(`<bpmn:subProcess id="${uEl}"`));
  const uTask = uSub.slice(uSub.indexOf("<bpmn:callActivity"), uSub.indexOf("</bpmn:callActivity>"));
  const uFeel = (uTask.match(/<zeebe:output source=(["'])(.*?)\1 target="humanEmitValue"/)?.[2] ?? "").replaceAll("&quot;", '"').replaceAll("&apos;", "'");
  assert(
    /matches\(trim\(string\(.*\)\), "\^\[A-Za-z\]\[A-Za-z0-9\+\.-\]\*:\/\/"\)/.test(uFeel) && /else null/.test(uFeel),
    `a single-url human emit is VALIDATED for a scheme (fail closed to null), got: ${uFeel}`,
  );

  const pr = await compileOk({
    nodes: [{ id: "h", kind: "human", human: { prompt: "which pr?" }, emits: [{ name: "change", type: "pr" }] }],
    edges: [],
  });
  const pEl = elementForNode(pr.bpmn, "h");
  const pSub = pr.bpmn.slice(pr.bpmn.indexOf(`<bpmn:subProcess id="${pEl}"`));
  const pTask = pSub.slice(pSub.indexOf("<bpmn:callActivity"), pSub.indexOf("</bpmn:callActivity>"));
  const pFeel = (pTask.match(/<zeebe:output source=(["'])(.*?)\1 target="humanEmitValue"/)?.[2] ?? "").replaceAll("&quot;", '"').replaceAll("&apos;", "'");
  assert(
    /github\\\\\.com/.test(pFeel) && /else null/.test(pFeel),
    `a single-pr human emit is VALIDATED against the owner/repo#N-or-URL grammar (fail closed to null), got: ${pFeel}`,
  );

  // A `string` emit must be non-blank (the resume gate's only string rule) — fail closed on whitespace.
  const str = await compileOk({
    nodes: [{ id: "h", kind: "human", human: { prompt: "say" }, emits: [{ name: "note", type: "string" }] }],
    edges: [],
  });
  const sEl = elementForNode(str.bpmn, "h");
  const sSub = str.bpmn.slice(str.bpmn.indexOf(`<bpmn:subProcess id="${sEl}"`));
  const sTask = sSub.slice(sSub.indexOf("<bpmn:callActivity"), sSub.indexOf("</bpmn:callActivity>"));
  const sFeel = (sTask.match(/<zeebe:output source=(["'])(.*?)\1 target="humanEmitValue"/)?.[2] ?? "").replaceAll("&quot;", '"').replaceAll("&apos;", "'");
  assert(
    /trim\(string\(.*\)\) != ""/.test(sFeel) && /else null/.test(sFeel),
    `a single-string human emit is VALIDATED non-blank (fail closed to null), got: ${sFeel}`,
  );
});

test("#863 human single-artifact: the artifact handle is VALIDATED against the pkg@version grammar before publish (review 5430718031 'Previously missed')", async () => {
  // Regression guard (PR #863 review 5430718031, "Validate human artifact handles before publishing"): a
  // single-artifact human node published `resolvedArtifact` VERBATIM — the form's `required` rule checks
  // only presence, so `not-an-artifact` was accepted and propagated downstream despite the canonical
  // `pkg@version` contract. The fix wraps the artifact source in the SAME `resumeValueCondition` artifact
  // grammar (`^@?[^@\s]+@v?\d[\w.+-]*$`, scoped-package aware) the escalation resume enforces, fail closed.
  const r = await compileOk({
    nodes: [{ id: "h", kind: "human", human: { prompt: "publish it" }, emits: [{ name: "art", type: "artifact" }] }],
    edges: [],
  });
  const el = elementForNode(r.bpmn, "h");
  const sub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`));
  const task = sub.slice(sub.indexOf("<bpmn:callActivity"), sub.indexOf("</bpmn:callActivity>"));
  const aOut = task.match(/<zeebe:output source=(["'])(.*?)\1 target="humanEmitArtifact"/);
  assert(aOut, "a single-artifact human node maps a value onto humanEmitArtifact");
  const aFeel = aOut[2].replaceAll("&quot;", '"').replaceAll("&apos;", "'");
  assert(
    /matches\(trim\(string\(if \(is defined\(resolvedArtifact\)\) then resolvedArtifact else null\)\), "\^@\?\[\^@\\\\s\]\+@v\?\\\\d\[\\\\w\.\+-\]\*\$"\)/.test(aFeel) && /else null/.test(aFeel),
    `a single-artifact human emit is VALIDATED against the pkg@version grammar (fail closed to null), got: ${aFeel}`,
  );
});

test("#863 human required emit: an invalid typed completion is GATED back for re-entry, never published null downstream (thread r4198662345)", async () => {
  // Regression guard (PR #863 Copilot High, thread r4198662345): a human node whose single emit is a
  // downstream-REQUIRED fact coerced invalid typed input to null and then flowed DIRECTLY to the
  // subProcess end — the unconditional edge activated the consumer with a null required fact, and a
  // human node has no worker contract gate or Retry path to stop it. The fix grows a FAIL-CLOSED
  // completion gate: the task's OWN output mapping computes a validity flag from the RAW captured field
  // (the SAME per-type `resumeValueCondition` grammar the escalation resume enforces, presence included),
  // and a post-task exclusive gateway routes a VALID completion to the node end while an INVALID one
  // loops back to the human task for re-entry.
  const r = await compileOk({
    nodes: [
      { id: "h", kind: "human", human: { prompt: "enter a number" }, emits: [{ name: "count", type: "number" }] },
      { id: "c", kind: "agent", agent: { jobType: "senior:consumer" } },
    ],
    edges: [{ from: "h.count", to: "c" }],
  });
  const el = elementForNode(r.bpmn, "h");
  const sub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`));
  const task = sub.slice(sub.indexOf("<bpmn:callActivity"), sub.indexOf("</bpmn:callActivity>"));
  const flagVar = resumeValidVar(`delivery-human-task__${el}`);
  // (1) The task publishes the completion-validity flag, computed from the SAME `selectExpr` SELECTION the
  //     emit uses (for a generic form that is the bare `value`, wrapped null-safe) via the number grammar
  //     (flat presence `string(sel) != null` + `^-?\d+(\.\d+)?$`), so a blank/non-numeric entry is invalid.
  const flagOut = task.match(new RegExp(`<zeebe:output source=(["'])(.*?)\\1 target="${flagVar}"`));
  assert(flagOut, `the human task publishes the completion-validity flag ${flagVar}`);
  const flagFeel = flagOut[2].replaceAll("&quot;", '"').replaceAll("&apos;", "'");
  const genericSel = "if (is defined(value)) then value else null";
  // The generic form's emit reads bare `value`, so the flag validates that same selection — and uses the
  // FLAT `string(sel) != null` presence guard (never a bare `is defined(<compound>)`, which the pinned
  // engine mis-evaluates on a compound selection).
  assert(
    flagFeel.includes(`string(${genericSel}) != null`) &&
      flagFeel.includes(`matches(lower case(trim(string(${genericSel}))),`) &&
      /then true else false/.test(flagFeel),
    `the validity flag validates the emit's selection via the number grammar with a flat presence guard (fail closed), got: ${flagFeel}`,
  );
  // (2) The task no longer flows straight to the node end — it routes into a completion gateway…
  assert(sub.includes(`<bpmn:sequenceFlow id="${el}_hdone" sourceRef="${el}_hgw" targetRef="${el}_cg" />`), "the human cell routes into the completion gate, not straight to the node end");
  assert(sub.includes(`<bpmn:exclusiveGateway id="${el}_cg"`), "a required-emit human node grows a completion gateway");
  // (3) …whose VALID branch reaches the node end and whose DEFAULT (invalid) branch loops back to the task.
  assert(
    sub.includes(`<bpmn:sequenceFlow id="${el}_cok" name="valid" sourceRef="${el}_cg" targetRef="${el}_end"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=${flagVar} = true</bpmn:conditionExpression></bpmn:sequenceFlow>`),
    "the valid branch reaches the node end on `<flag> = true`",
  );
  assert(
    sub.includes(`<bpmn:sequenceFlow id="${el}_cbad" name="invalid — re-enter" sourceRef="${el}_cg" targetRef="${el}_humanCell" />`),
    "the invalid (default) branch loops back to the human task for re-entry",
  );
  assert(sub.includes(`<bpmn:endEvent id="${el}_end"><bpmn:incoming>${el}_cok</bpmn:incoming></bpmn:endEvent>`), "the node end is reached only via the valid branch");

  // The class, not the instance: the SAME gate guards a single-emit human node of EVERY type — a
  // routing-only/unconsumed emit (no downstream data binding) must NOT grow it (its null just takes a
  // guarded split's default, like the escalation resume's no-required-target case).
  const unconsumed = await compileOk({ nodes: [{ id: "h", kind: "human", human: { prompt: "x" }, emits: [{ name: "count", type: "number" }] }], edges: [] });
  assert(!unconsumed.bpmn.includes("_cg"), "an unconsumed (routing-only) single-emit human node grows NO completion gate");
  const noEmit = await compileOk({ nodes: [{ id: "h", kind: "human", human: { prompt: "x" } }], edges: [] });
  assert(!noEmit.bpmn.includes("_cg"), "a no-emit human node grows NO completion gate");
});

test("#863 human required emit on an EXPLICIT bespoke form: the completion-validity flag validates the FACT-NAMED control, not a bare always-absent field (adversarial High)", async () => {
  // Regression guard (PR #863 adversarial round-27, `deliveryGraphCompiler.ts` validity flag): for an
  // EXPLICIT `human.formKey` form the emit's `selectExpr` reads the FACT-NAMED control (`count`) first, but
  // the completion-validity flag used to validate the BARE `value`/`resolvedArtifact` field. An operator
  // form keyed by the fact name captures into `<fact>`, leaving `value` undefined, so a GENUINELY VALID
  // explicit-form completion evaluated the flag `false` → the gateway's `_cbad` default re-parked the human
  // forever (until SLA escalation): a correct human answer could never complete the node. The flag must
  // validate the SAME selection the emit publishes.
  const r = await compileOk({
    nodes: [
      { id: "h", kind: "human", human: { prompt: "enter a number", formKey: "bespoke-count" }, emits: [{ name: "count", type: "number" }] },
      { id: "c", kind: "agent", agent: { jobType: "senior:consumer" } },
    ],
    edges: [{ from: "h.count", to: "c" }],
  });
  const el = elementForNode(r.bpmn, "h");
  const sub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`));
  const task = sub.slice(sub.indexOf("<bpmn:callActivity"), sub.indexOf("</bpmn:callActivity>"));
  const flagVar = resumeValidVar(`delivery-human-task__${el}`);
  // The explicit-form selection prefers the fact-named control `count`, falling back to `value`.
  const explicitSel = "if (is defined(count) and count != null and string(count) != null) then count else if (is defined(value)) then value else null";
  const flagOut = task.match(new RegExp(`<zeebe:output source=(["'])(.*?)\\1 target="${flagVar}"`));
  assert(flagOut, `the explicit-form human task publishes the completion-validity flag ${flagVar}`);
  const flagFeel = flagOut[2].replaceAll("&quot;", '"').replaceAll("&apos;", "'");
  // The flag validates the EMIT's selection (the fact-named `count` control), with the same flat presence
  // guard + number grammar — NOT the bare `value` the pre-fix flag read (which an explicit form leaves
  // undefined, rejecting a valid completion forever).
  assert(
    flagFeel.includes(`string(${explicitSel}) != null`) &&
      flagFeel.includes(`matches(lower case(trim(string(${explicitSel}))),`) &&
      /then true else false/.test(flagFeel),
    `the explicit-form validity flag must validate the fact-named control selection, got: ${flagFeel}`,
  );
  // Cross-check: the emit source and the validity flag read the SAME selection — they cannot diverge.
  const valueOut = task.match(/<zeebe:output source=(["'])(.*?)\1 target="humanEmitValue"/);
  assert(valueOut, "the explicit-form human task maps a value onto humanEmitValue");
  const valueFeel = valueOut[2].replaceAll("&quot;", '"').replaceAll("&apos;", "'");
  assert(valueFeel.includes(explicitSel), `the emit source reads the fact-named control selection, got: ${valueFeel}`);
});

test("#863 review r4201222762: a human node's completion-gate flag dodges a declared emit named EXACTLY the generated flag — never shadowed by its node-local null-seed", async () => {
  // The completion-validity flag (`resumeValidVar(delivery-human-task__<el>)`) is itself a legal
  // fact-name string, and a human node null-seeds each declared emit's fact NAME node-local
  // (`ioMappingLines`) so a parallel sibling's value can't leak in. If a required single emit is named
  // EXACTLY the generated flag, the flag lands in that node-local null-seeded var — and the
  // immediately-following completion gateway reads the stale `null` (the multi-instance `=null`-shadow
  // gotcha), routing the default `_cbad` branch so even a VALID answer re-parks the human forever. The
  // flag must grow collision-free (deterministic `_` suffix), exactly as `escalationResumeFlagVar` does
  // for service-node emits. Probe-compile to learn the (topology-stable) element id, then name the emit
  // the exact flag var.
  const probe = await compileOk({
    nodes: [
      { id: "h", kind: "human", human: { prompt: "answer" }, emits: [{ name: "probeFact", type: "string" }] },
      { id: "c", kind: "agent", agent: { jobType: "senior:consumer" } },
    ],
    edges: [{ from: "h.probeFact", to: "c" }],
  });
  const collisionName = resumeValidVar(`delivery-human-task__${elementForNode(probe.bpmn, "h")}`);
  assert(collisionName.includes("__flag__"), "sanity: the human flag var carries the internal infix");
  const r = await compileOk({
    nodes: [
      { id: "h", kind: "human", human: { prompt: "answer" }, emits: [{ name: collisionName, type: "string" }] },
      { id: "c", kind: "agent", agent: { jobType: "senior:consumer" } },
    ],
    edges: [{ from: `h.${collisionName}`, to: "c" }],
  });
  const el = elementForNode(r.bpmn, "h");
  assertEquals(el, elementForNode(probe.bpmn, "h"), "sanity: renaming the emit leaves topology (and the element id) unchanged");
  const sub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`));
  const task = sub.slice(sub.indexOf("<bpmn:callActivity"), sub.indexOf("</bpmn:callActivity>"));
  // The declared emit's fact name is STILL null-seeded node-local (its anti-leak isolation is untouched);
  // the seed lives in the subProcess ioMapping, outside the userTask.
  assert(r.bpmn.includes(`<zeebe:input source="=null" target="${collisionName}" />`), "the declared emit's fact name stays null-seeded node-local");
  // The flag binds under a DISTINCT var — the collision-free `_`-suffixed name, never the emit's var.
  const suffixedFlag = `${collisionName}_`;
  assert(task.includes(`target="${suffixedFlag}"`), `the completion-validity flag binds under the distinct suffixed var, got: ${task}`);
  // … and the gateway routes on that SAME suffixed flag var (never the colliding emit var), so a valid
  // completion can actually reach the node end instead of re-parking forever.
  assert(
    sub.includes(`<bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=${suffixedFlag} = true</bpmn:conditionExpression>`),
    `the valid branch routes on the suffixed flag var, got: ${sub}`,
  );
  assert(!sub.includes(`=${collisionName} = true`), "the valid branch must NOT route on the colliding emit var (which is node-local null-seeded)");
});

// An agent that owes a required `pr` emit to a downstream consumer — its timeout `__esc` (and a
// producer-contract `__contract`) is RESUMABLE with that emit (#872), so it is the natural surface
// for the resume-validation gate (PR #876 review).
const RESUME_GATE_GRAPH = {
  name: "resume validation gate",
  nodes: [
    { id: "open", kind: "agent", agent: { jobType: "senior:demo", prompt: "open a PR" }, emits: [{ name: "pr", type: "pr" }] },
    { id: "land", kind: "connector", connector: { target: "converge-merge", payload: { pr: "open.pr" } } },
  ],
  edges: [{ from: "open.pr", to: "land" }],
};

test("#876 review: a resumable escalation VALIDATES the operator value onto the emit-source var on its own output mapping", async () => {
  // The emit-source var (`factSourceVar`) is bound from the form's `value` ONLY when it satisfies the
  // per-emit type condition — never unconditionally — so an omitted/malformed resume can never thread
  // null/garbage onto the emit the subProcess output mapping republishes downstream. The task also
  // flags the resume-valid boolean for the post-escalation gateway.
  const r = await compileOk(RESUME_GATE_GRAPH);
  for (const suffix of ["esc", "contract"] as const) {
    const esc = escBlockForNodeSuffix(r.bpmn, "open", suffix);
    assert(/<zeebe:output [\s\S]*?target="pr" \/>/.test(esc), `the __${suffix} task binds the emit-source var (pr) on its output`);
    assert(/<zeebe:output [\s\S]*?target="pr" \/>/.test(esc) && esc.includes("matches("), `the __${suffix} binding is type-validated (a pr must match the PR-key shape)`);
    assert(/<zeebe:output [\s\S]*?target="[^"]*__resumeValid" \/>/.test(esc), `the __${suffix} task flags its resume-valid flag`);
  }
});

test("#876 review: a resumable escalation is followed by a validation gate that loops back on a missing/invalid value and releases only a valid one", async () => {
  const r = await compileOk(RESUME_GATE_GRAPH);
  const openEl = elementForNode(r.bpmn, "open");
  const esc = `delivery-human-task__${openEl}__esc`;
  // The gate exists, named for its purpose, and defaults to the INVALID (loop-back) branch so a
  // condition failure can never release a null downstream (fail closed). It is a PLAIN gateway (no
  // ioMapping — a gateway ioMapping is not visible downstream in the pinned engine), routing on the
  // simple `<resumeValidVar> = true` boolean the escalation task computed.
  const gateStart = r.bpmn.indexOf(`<bpmn:exclusiveGateway id="${esc}Vg" name="resume value valid?" default="${esc}Vbad"`);
  assert(gateStart !== -1, "the timeout escalation is followed by a resume-validation gateway defaulting to the invalid branch");
  assert(
    r.bpmn.includes(`<bpmn:sequenceFlow id="${esc}Vok" name="valid" sourceRef="${esc}Vg" targetRef="${openEl}_unlockGw"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=${resumeValidVar(esc)} = true</bpmn:conditionExpression>`),
    "the valid branch routes on the resume-valid flag and proceeds to the node end (through the repo-lock release, #1348)",
  );
  // The INVALID branch loops back to the escalation task (re-park with an explanation), so a blank or
  // malformed `value` never threads null downstream.
  assert(
    r.bpmn.includes(`<bpmn:sequenceFlow id="${esc}Vbad" name="invalid" sourceRef="${esc}Vg" targetRef="${esc}" />`),
    "the invalid branch loops back onto the escalation task",
  );
  // The gateway carries NO ioMapping (the validation ran on the task, not the gateway).
  const gateBlock = r.bpmn.slice(gateStart, r.bpmn.indexOf("</bpmn:exclusiveGateway>", gateStart));
  assert(!gateBlock.includes("<zeebe:ioMapping>"), "the validation gateway is a plain routing gateway (no ioMapping)");
});

test("#876 review: a NON-resumable escalation (no required emits) stays inert — no validation gate, no resume outputs", async () => {
  const r = await compileOk(CAP_GATE);
  // `gv` owes no required emit: its escalation is the inert acknowledgement and must NOT grow a gate.
  const gvEl = elementForNode(r.bpmn, "gv");
  assert(!r.bpmn.includes(`delivery-human-task__${gvEl}__escVg`), "a no-required-emit node carries no resume-validation gateway");
  const esc = escBlockForNode(r.bpmn, "gv");
  assert(!/target="[^"]*__resumeValid"/.test(esc), "an inert escalation publishes no resume-valid flag");
});

test("#876 review: the producer-contract escalation is validated by the SAME resume gate", async () => {
  const r = await compileOk(RESUME_GATE_GRAPH);
  const openEl = elementForNode(r.bpmn, "open");
  const contract = `delivery-human-task__${openEl}__contract`;
  assert(r.bpmn.includes(`<bpmn:exclusiveGateway id="${contract}Vg" name="resume value valid?" default="${contract}Vbad"`), "the contract escalation grows its own validation gateway");
  assert(
    r.bpmn.includes(`<bpmn:sequenceFlow id="${contract}Vbad" name="invalid" sourceRef="${contract}Vg" targetRef="${contract}" />`),
    "the contract invalid branch loops back onto the contract escalation task",
  );
});

test("#876 review: a resumed WAIT-gate escalation validates against its emit type (version→detail)", async () => {
  const r = await compileOk(CAP_GATE);
  const n2El = elementForNode(r.bpmn, "n2");
  const esc = escBlockForNode(r.bpmn, "n2");
  // The version emit's source var (detail) is bound on the task output, type-validated, plus the
  // resume-valid flag for the gateway.
  assert(/<zeebe:output [\s\S]*?target="detail" \/>/.test(esc), "the wait escalation binds the version emit's source var (detail) on its output");
  assert(/<zeebe:output [\s\S]*?target="[^"]*__resumeValid" \/>/.test(esc), "the wait escalation flags its resume-valid flag");
  const gateStart = r.bpmn.indexOf(`<bpmn:exclusiveGateway id="delivery-human-task__${n2El}__esc__waitVg"`);
  assert(gateStart !== -1, "the wait timeout escalation grows a resume-validation gateway");
});

// A producer owing MORE THAN ONE required emit to downstream consumers. The generic escalation form
// captures a single `value`, so such a node CANNOT be resumed from the UI (one value can't supply two
// distinct facts) — the escalation must FAIL CLOSED (PR #876 review).
const MULTI_EMIT_GRAPH = {
  name: "multi-emit fail-closed",
  nodes: [
    { id: "open", kind: "agent", agent: { jobType: "senior:demo", prompt: "open a PR" }, emits: [{ name: "pr", type: "pr" }, { name: "version", type: "version" }] },
    { id: "land", kind: "connector", connector: { target: "converge-merge", payload: { pr: "open.pr", version: "open.version" } } },
  ],
  edges: [
    { from: "open.pr", to: "land" },
    { from: "open.version", to: "land" },
  ],
};

test("#876 review: a multi-required-emit escalation FAILS CLOSED — it binds no fact value and hard-sets its resume-valid flag to false (the single-value form can't supply two distinct emits)", async () => {
  const r = await compileOk(MULTI_EMIT_GRAPH);
  const openEl = elementForNode(r.bpmn, "open");
  for (const suffix of ["esc", "contract"] as const) {
    const esc = escBlockForNodeSuffix(r.bpmn, "open", suffix);
    const flagVar = resumeValidVar(`delivery-human-task__${openEl}__${suffix}`);
    // No per-fact value binding — copying one `value` onto two distinct emits would release garbage.
    assert(!/<zeebe:output [\s\S]*?target="pr" \/>/.test(esc), `the __${suffix} multi-emit escalation binds NO pr value`);
    assert(!/<zeebe:output [\s\S]*?target="detail" \/>/.test(esc), `the __${suffix} multi-emit escalation binds NO version value`);
    // The flag is a hard `false` — so the downstream gate always takes its default (invalid) branch.
    assert(esc.includes(`<zeebe:output source="=false" target="${flagVar}" />`), `the __${suffix} multi-emit escalation hard-sets its resume-valid flag to false`);
    // The gate still exists and routes on the (always-false) flag, so a resume always re-parks.
    assert(
      r.bpmn.includes(`<bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=${flagVar} = true</bpmn:conditionExpression>`),
      `the __${suffix} valid branch routes on the (always-false) resume-valid flag`,
    );
  }
});

// A MULTI-emit WAIT node: a wait gate owing >1 fact. Unlike an agent/connector, a wait escalation has
// NO Retry gate (its resolution is "supply the awaited value and continue"), and the single escalation-
// form `value` field cannot supply two distinct facts — so a resume-validation gate here would re-park
// EVERY Continue with no escape, wedging the timed-out token forever (issue #863 review r4198123619,
// "Prevent unresolvable loops for multi-emit wait nodes"). The compiler must therefore grow NO gate and
// let the escalation continue straight to the node end.
const MULTI_EMIT_WAIT_GRAPH = {
  name: "multi-emit wait unresolvable loop",
  nodes: [
    { id: "gv", kind: "agent", agent: { jobType: "senior:feature", prompt: "ship the rollup" } },
    {
      id: "w",
      kind: "wait",
      wait: {
        kind: "capability",
        target: "github-releases:nanobpm/nano-ide",
        match: { package: "@nanobpm/urban", capabilityRef: "#500" },
        onTimeout: "escalate",
      },
      emits: [
        { name: "publishedVersion", type: "version" },
        { name: "artifactRef", type: "artifact" },
      ],
    },
    { id: "sink", kind: "connector", connector: { target: "npm:install", dedupeKey: "c1" } },
  ],
  edges: [
    { from: "gv", to: "w" },
    { from: "w.publishedVersion", to: "sink" },
    { from: "w.artifactRef", to: "sink" },
  ],
};

test("#878: a MULTI-emit wait escalation FAILS CLOSED — Continue re-arms the gate (loops back into the probe loop) and never releases consumers to the node end without their facts", async () => {
  const r = await compileOk(MULTI_EMIT_WAIT_GRAPH);
  const wEl = elementForNode(r.bpmn, "w");
  const esc = `delivery-human-task__${wEl}__esc__wait`;
  assert(r.bpmn.includes(`<bpmn:userTask id="${esc}"`), "the multi-emit wait still parks on a human escalation task");
  // No resume-validation gate (#863 r4198123619: it would be an inescapable re-park loop).
  assert(!r.bpmn.includes(`<bpmn:exclusiveGateway id="${esc}Vg"`), "a multi-emit wait escalation grows NO resume-validation gateway");
  // RED before #878: `_i5` flowed straight to `${wEl}_end`, releasing `sink` with null facts.
  assert(
    !r.bpmn.includes(`<bpmn:sequenceFlow id="${wEl}_i5" sourceRef="${esc}" targetRef="${wEl}_end" />`),
    "a multi-emit wait escalation must NOT continue to the node end (would release consumers without facts)",
  );
  assert(
    r.bpmn.includes(`<bpmn:sequenceFlow id="${wEl}_i5" sourceRef="${esc}" targetRef="${wEl}_probeLoop" />`),
    "a multi-emit wait escalation's Continue re-arms the probe loop",
  );
  const endStart = r.bpmn.indexOf(`<bpmn:endEvent id="${wEl}_end">`);
  const endTag = r.bpmn.slice(endStart, r.bpmn.indexOf("</bpmn:endEvent>", endStart));
  assert(!endTag.includes(`${wEl}_i5`), "the node end has no escalation-return incoming");
  const loopStart = r.bpmn.indexOf(`<bpmn:callActivity id="${wEl}_probeLoop"`);
  const loopHead = r.bpmn.slice(loopStart, r.bpmn.indexOf("</bpmn:callActivity>", loopStart));
  assert(loopHead.includes(`<bpmn:incoming>${wEl}_i5</bpmn:incoming>`), "the probe loop accepts the re-arm flow");
  const escBlock = escBlockForNodeSuffix(r.bpmn, "w", "esc__wait");
  assert(escBlock.includes('="none"') && escBlock.includes('target="emitMode"'), "a multi-emit wait escalation hides its value field (emitMode none)");
  assert(!/then value else null/.test(escBlock), "a multi-emit wait escalation writes NO value→emit mapping");
  assert(escBlock.includes("RE-ARMS this gate") && escBlock.includes("does NOT advance"), "the prompt says Continue re-arms and does not advance");
  // #878 review r4941368194: BOTH ready exits require every emitted fact's source to be bound.
  // The in-loop exit lives in the shared cell and is driven by the node's `requiredFacts` data (#1812).
  assert(/<zeebe:input source='=\["\w+"(, "\w+")+\]' target="requiredFacts" \/>/.test(loopHead), `the re-arming wait passes its required facts to the cell: ${loopHead}`);
  for (const [id, src] of [[`${wEl}_i7`, `${wEl}_lastGw`]]) {
    const m = r.bpmn.match(new RegExp(`<bpmn:sequenceFlow id="${id}" name="ready" sourceRef="${src}"[^>]*><bpmn:conditionExpression[^>]*>([^<]*)<`));
    assert(m, `ready exit ${id} present`);
    // (issue #1028: a typed skip — `waitSkipped` — bypasses the fact checks; every normal ready needs them)
    assert(/^=ready = true and \(\(is defined\(waitSkipped\) and waitSkipped = true\) or \(\w+ != null( and \w+ != null)*\)\)$/.test(m[1]), `ready exit ${id} must require bound facts, saw ${m[1]}`);
  }
});

test("#878 boundary: a SINGLE-emit wait escalation keeps its value-resumable validation gate (no re-arm)", async () => {
  const g = structuredClone(MULTI_EMIT_WAIT_GRAPH);
  g.nodes[1].emits = [{ name: "publishedVersion", type: "version" }];
  g.edges = g.edges.filter((e) => e.from !== "w.artifactRef");
  const r = await compileOk(g);
  const wEl = elementForNode(r.bpmn, "w");
  const esc = `delivery-human-task__${wEl}__esc__wait`;
  assert(r.bpmn.includes(`<bpmn:exclusiveGateway id="${esc}Vg"`), "single-emit wait keeps its validation gate");
  assert(!r.bpmn.includes(`targetRef="${wEl}_probeLoop" />`.replace("targetRef", `sourceRef="${esc}" targetRef`)), "single-emit wait does not re-arm");
});

test("#876 round-4 review: the resume-valid flag is distinct from any declared emit's fact-source var", async () => {
  // The flag is derived from the escalation element id, which is itself a legal fact-name string — so
  // a node could declare an emit NAMED `delivery_human_task__<el>__esc__resumeValid`, and for an
  // `agent`/`connector` node that fact's emit-source var IS its own name (factSourceVar), which could
  // collide with the flag (the valid resume would publish `true` instead of the supplied value). The
  // `__flag__` infix plus the collision-free suffix in escalationTaskLines keep the two distinct WITHOUT
  // reserving any user fact name. A graph whose single emit is named close to the flag string must still
  // compile with a DISTINCT flag var and bind the emit under its own name.
  const collisionName = "delivery_human_task__open__esc__resumeValid";
  const r = await compileOk({
    name: "resume flag namespace",
    nodes: [
      { id: "open", kind: "agent", agent: { jobType: "senior:demo", prompt: "x" }, emits: [{ name: collisionName, type: "string" }] },
      { id: "land", kind: "connector", connector: { target: "slack", payload: { v: `open.${collisionName}` }, dedupeKey: "ns-c" } },
    ],
    edges: [{ from: `open.${collisionName}`, to: "land" }],
  });
  const openEl = elementForNode(r.bpmn, "open");
  const esc = `delivery-human-task__${openEl}__esc`;
  const flagVar = resumeValidVar(esc);
  // The flag carries the internal `__flag__` marker …
  assert(flagVar.includes("__flag__"), `the resume-valid flag is namespaced with __flag__, got ${flagVar}`);
  // … and is DISTINCT from the declared emit's fact-source var (its own name for an agent node), so the
  // two outputs can never share one variable.
  const escBlock = escBlockForNodeSuffix(r.bpmn, "open", "esc");
  assert(escBlock.includes(`target="${collisionName}"`), "the declared emit binds under its own fact name");
  assert(escBlock.includes(`target="${flagVar}"`), "the resume-valid flag binds under its distinct namespaced var");
  assert(flagVar !== collisionName, "the flag var differs from the declared emit's source var");
});

test("#876 round-4 'Previously missed': the resume FEEL grammar ALIGNS with the canonical artifact + PR contracts", async () => {
  // A timed-out node must be resumable with a value that works on its normal completion path. The
  // `artifact` branch must accept a SCOPED package (`@nanobpm/urban@0.54.0` — coerceFactValue splits on
  // the LAST `@`), and the `pr` branch must accept a canonical GitHub PR URL (parsePr) in addition to
  // the `owner/repo#N` shorthand — otherwise the escalation rejects a value the canonical path accepts.
  const r = await compileOk({
    name: "resume grammar alignment",
    nodes: [
      { id: "pub", kind: "agent", agent: { jobType: "senior:demo", prompt: "x" }, emits: [{ name: "artifactRef", type: "artifact" }] },
      { id: "land", kind: "connector", connector: { target: "slack", payload: { a: "pub.artifactRef" }, dedupeKey: "gram-a" } },
    ],
    edges: [{ from: "pub.artifactRef", to: "land" }],
  });
  const escA = escBlockForNodeSuffix(r.bpmn, "pub", "esc");
  // The artifact grammar permits an optional leading scope `@` before the name segment.
  assert(escA.includes('"^@?[^@\\\\s]+@v?\\\\d[\\\\w.+-]*$"'), `the artifact resume grammar accepts a scoped package, got ${escA}`);

  const rP = await compileOk(RESUME_GATE_GRAPH);
  const escP = escBlockForNodeSuffix(rP.bpmn, "open", "esc");
  // The pr grammar is the disjunction of the `owner/repo#N` shorthand AND a canonical GitHub PR URL.
  assert(escP.includes("github\\\\.com/[^/]+/[^/]+/pull/"), `the pr resume grammar accepts a canonical GitHub PR URL, got ${escP}`);
  assert(escP.includes("[^/#]+/[^/#]+)#"), "the pr resume grammar still accepts the owner/repo#N shorthand");
  // Case-INSENSITIVE like parsePr's `/i`: the tested value is folded through `lower case(...)` so a
  // mixed-case host/scheme (`https://GitHub.com/...`) the normal completion path accepts is not
  // rejected here. The match folds; the bound `value` stays verbatim (see the verbatim-bind test).
  assert(
    escP.includes("matches(lower case(trim(string(value)))"),
    `the pr resume grammar folds the tested value to lower case for case-insensitive alignment, got ${escP}`,
  );
});

test("#876 round-5 review: a declared emit whose name EQUALS the generated resume-valid flag var is ACCEPTED — the flag deterministically grows a collision-free suffix instead of reserving the fact-name space", async () => {
  // openapi's DeliveryFact.name permits `^[A-Za-z_][A-Za-z0-9_]*$`, so `my__flag__fact` and even the
  // exact generated flag string are legal names that durable rows may already carry. Round-4 RESERVED
  // the `__flag__` marker to forbid a collision, which silently rejected those previously valid names on
  // recompilation (PR #876 round-5 review). Instead the single bind site makes the flag collision-free:
  // if the single emit's fact-source var EQUALS the generated flag var, the flag grows a `_` suffix
  // until distinct. The graph must COMPILE, bind the value under the fact's own name, and bind the flag
  // under the distinct suffixed var.
  //
  // The flag is derived from `open`'s COMPILED element id (`nK`), which is not user-predictable, so
  // probe-compile to learn it, then name the emit to the exact generated flag var (topology is
  // unchanged by the rename, so the element id is stable).
  const probe = await compileOk({
    name: "flag collision probe",
    nodes: [
      { id: "open", kind: "agent", agent: { jobType: "senior:demo", prompt: "x" }, emits: [{ name: "probeFact", type: "string" }] },
      { id: "land", kind: "connector", connector: { target: "slack", payload: { v: "open.probeFact" }, dedupeKey: "coll-p" } },
    ],
    edges: [{ from: "open.probeFact", to: "land" }],
  });
  const collisionName = resumeValidVar(`delivery-human-task__${elementForNode(probe.bpmn, "open")}__esc`);
  assert(collisionName.includes("__flag__"), "sanity: the flag var carries the internal infix");
  const r = await compileOk({
    name: "flag collision tolerated",
    nodes: [
      { id: "open", kind: "agent", agent: { jobType: "senior:demo", prompt: "x" }, emits: [{ name: collisionName, type: "string" }] },
      { id: "land", kind: "connector", connector: { target: "slack", payload: { v: `open.${collisionName}` }, dedupeKey: "coll-c" } },
    ],
    edges: [{ from: `open.${collisionName}`, to: "land" }],
  });
  const escBlock = escBlockForNodeSuffix(r.bpmn, "open", "esc");
  // The declared emit still binds under its OWN name (the user's value is recovered on a valid resume).
  assert(escBlock.includes(`target="${collisionName}"`), `the declared emit binds under its own fact name, got ${escBlock}`);
  // The flag binds under a DISTINCT var — the collision-free `_`-suffixed name, never the fact's var.
  const suffixedFlag = `${collisionName}_`;
  assert(escBlock.includes(`target="${suffixedFlag}"`), `the resume-valid flag binds under the distinct suffixed var, got ${escBlock}`);
  // … and the gateway routes on that SAME suffixed flag var, so the valid branch stays wired.
  assert(
    r.bpmn.includes(`<bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=${suffixedFlag} = true</bpmn:conditionExpression>`),
    `the valid branch routes on the suffixed flag var, got ${r.bpmn}`,
  );

  // A merely `__flag__`-bearing fact name (not the exact flag) is now also ACCEPTED — the public name
  // space is no longer narrowed (PR #876 round-5 review).
  const rOk = await compileOk({
    name: "flag-infix name tolerated",
    nodes: [
      { id: "open", kind: "agent", agent: { jobType: "senior:demo", prompt: "x" }, emits: [{ name: "my__flag__fact", type: "string" }] },
      { id: "land", kind: "connector", connector: { target: "slack", payload: { v: "open.my__flag__fact" }, dedupeKey: "coll-d" } },
    ],
    edges: [{ from: "open.my__flag__fact", to: "land" }],
  });
  assert(escBlockForNodeSuffix(rOk.bpmn, "open", "esc").includes('target="my__flag__fact"'), "a __flag__-bearing fact name compiles and binds under its own name");
});

test("#876 round-6 review: the resume-valid flag dodges a NON-REQUIRED declared emit named exactly the flag, not only the resumed required emit", async () => {
  // The round-5 fix grew the flag past only the SINGLE resumed required emit's source var. But every
  // declared emit — including a NON-required one absent from `resume.emits` (a routing-only `when`-guard
  // emit, or a declared-but-unconsumed emit) — is still republished by the node's subProcess output
  // mapping from its own source var (for an agent that var IS the fact's own name). A node that declares
  // a REQUIRED emit (so the escalation is resumable and a flag exists) PLUS a non-required emit named
  // EXACTLY the generated flag would, under the old code, have the escalation write its boolean validity
  // flag into that emit's var — and the subProcess then publishes `true`/`false` for that emit downstream
  // (potentially selecting a guarded branch — PR #876 round-6 review). The flag must grow collision-free
  // against ALL declared emits, so bind the extra emit to the exact flag var and assert the flag dodges.
  //
  // The flag is derived from `open`'s COMPILED element id; renaming/adding the extra (unconsumed) emit
  // does not change topology, so probe-compile with the final shape to learn the element id, then name
  // the extra emit the exact generated flag var.
  const probe = await compileOk({
    name: "flag non-required collision probe",
    nodes: [
      { id: "open", kind: "agent", agent: { jobType: "senior:demo", prompt: "x" }, emits: [{ name: "pr", type: "pr" }, { name: "routeProbe", type: "boolean" }] },
      { id: "land", kind: "connector", connector: { target: "slack", payload: { v: "open.pr" }, dedupeKey: "nr-p" } },
    ],
    edges: [{ from: "open.pr", to: "land" }],
  });
  const flagVar = resumeValidVar(`delivery-human-task__${elementForNode(probe.bpmn, "open")}__esc`);
  const r = await compileOk({
    name: "flag non-required collision tolerated",
    nodes: [
      // `pr` is REQUIRED (consumed by `land` below), so the timeout escalation is resumable and owns a
      // flag; `flagVar` is a declared-but-unconsumed emit named exactly that flag — absent from the
      // required set, so the old single-target collision check never saw it.
      { id: "open", kind: "agent", agent: { jobType: "senior:demo", prompt: "x" }, emits: [{ name: "pr", type: "pr" }, { name: flagVar, type: "boolean" }] },
      { id: "land", kind: "connector", connector: { target: "slack", payload: { v: "open.pr" }, dedupeKey: "nr-c" } },
    ],
    edges: [{ from: "open.pr", to: "land" }],
  });
  const escBlock = escBlockForNodeSuffix(r.bpmn, "open", "esc");
  // The flag binds under the DISTINCT suffixed var, never the declared emit's own var.
  const suffixedFlag = `${flagVar}_`;
  assert(escBlock.includes(`target="${suffixedFlag}" />`), `the flag grows a collision-free suffix past the non-required emit, got ${escBlock}`);
  assert(!escBlock.includes(`target="${flagVar}" />`), "the flag never binds under the non-required emit's own var");
  // The gateway routes on that SAME suffixed flag var, so the valid branch stays wired.
  assert(
    r.bpmn.includes(`<bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=${suffixedFlag} = true</bpmn:conditionExpression>`),
    `the valid branch routes on the suffixed flag var, got ${r.bpmn}`,
  );
  // The non-required emit is still republished from its OWN (now flag-free) var by the subProcess output.
  const el = elementForNode(r.bpmn, "open");
  assert(
    r.bpmn.includes(`<zeebe:output source="=if (is defined(${flagVar})) then ${flagVar} else null" target="${el}_${flagVar}" />`),
    "the non-required emit still republishes from its own source var, uncontaminated by the flag",
  );
});

test("#876 round-6 review: the PRODUCER-CONTRACT (`__contract`) escalation flag ALSO dodges a non-required declared emit named the flag", async () => {
  // The same subProcess scope hosts both the timeout `__esc` and the producer-contract `__contract`
  // escalations, so the contract flag must dodge the full declared-emit set too (PR #876 round-6 review).
  const probe = await compileOk({
    name: "contract flag collision probe",
    nodes: [
      { id: "open", kind: "agent", agent: { jobType: "senior:demo", prompt: "x" }, emits: [{ name: "pr", type: "pr" }, { name: "cProbe", type: "boolean" }] },
      { id: "land", kind: "connector", connector: { target: "slack", payload: { v: "open.pr" }, dedupeKey: "cr-p" } },
    ],
    edges: [{ from: "open.pr", to: "land" }],
  });
  const flagVar = resumeValidVar(`delivery-human-task__${elementForNode(probe.bpmn, "open")}__contract`);
  const r = await compileOk({
    name: "contract flag collision tolerated",
    nodes: [
      { id: "open", kind: "agent", agent: { jobType: "senior:demo", prompt: "x" }, emits: [{ name: "pr", type: "pr" }, { name: flagVar, type: "boolean" }] },
      { id: "land", kind: "connector", connector: { target: "slack", payload: { v: "open.pr" }, dedupeKey: "cr-c" } },
    ],
    edges: [{ from: "open.pr", to: "land" }],
  });
  const escBlock = escBlockForNodeSuffix(r.bpmn, "open", "contract");
  const suffixedFlag = `${flagVar}_`;
  assert(escBlock.includes(`target="${suffixedFlag}" />`), `the contract flag grows a collision-free suffix past the non-required emit, got ${escBlock}`);
  assert(!escBlock.includes(`target="${flagVar}" />`), "the contract flag never binds under the non-required emit's own var");
});

test("rejects unknown kind (by construction) with a path-qualified error, nothing compiled", async () => {
  const errors = await compileFail({
    nodes: [{ id: "x", kind: "deploy", deploy: { target: "prod" } }],
  });
  const e = errors.find((err) => err.path === "nodes[0].kind");
  assert(e !== undefined, `expected a nodes[0].kind error, got ${JSON.stringify(errors)}`);
  assert(e.message.length > 0);
});

test("rejects a dependency cycle with a path-qualified error", async () => {
  const errors = await compileFail({
    nodes: [
      { id: "a", kind: "agent", agent: { jobType: "j" } },
      { id: "b", kind: "agent", agent: { jobType: "j" } },
    ],
    edges: [
      { from: "a", to: "b" },
      { from: "b", to: "a" },
    ],
  });
  assert(errors.some((e) => /cycle/i.test(e.message)), `expected a cycle error, got ${JSON.stringify(errors)}`);
});

test("rejects a dangling edge and a bad fact reference, each path-qualified", async () => {
  const dangling = await compileFail({
    nodes: [{ id: "a", kind: "agent", agent: { jobType: "j" } }],
    edges: [{ from: "a", to: "ghost" }],
  });
  assert(dangling.some((e) => e.path === "edges[0].to"));

  const badFrom = await compileFail({
    nodes: [
      { id: "a", kind: "wait", wait: { kind: "http", target: "u" }, emits: [{ name: "x", type: "string" }] },
      { id: "b", kind: "agent", agent: { jobType: "j" } },
    ],
    edges: [{ from: "a.nope", to: "b" }],
  });
  assert(badFrom.some((e) => e.path === "edges[0].from"));
});

test("fan-in: a node with two producers gets a parallel JOIN gateway", async () => {
  const r = await compileOk({
    nodes: [
      { id: "a", kind: "agent", agent: { jobType: "j" } },
      { id: "b", kind: "agent", agent: { jobType: "j" } },
      { id: "c", kind: "agent", agent: { jobType: "j" } },
    ],
    edges: [
      { from: "a", to: "c" },
      { from: "b", to: "c" },
    ],
  });
  assert(r.bpmn.includes("<bpmn:parallelGateway"), "a join gateway is emitted");
  const cNode = r.resolved.nodes.find((n) => n.id === "c");
  assertEquals(cNode?.dependsOn, ["a", "b"]);
});

test("fan-out: a node with two consumers gets a parallel FORK gateway", async () => {
  const r = await compileOk({
    nodes: [
      { id: "a", kind: "agent", agent: { jobType: "j" } },
      { id: "b", kind: "agent", agent: { jobType: "j" } },
      { id: "c", kind: "agent", agent: { jobType: "j" } },
    ],
    edges: [
      { from: "a", to: "b" },
      { from: "a", to: "c" },
    ],
  });
  assert(r.bpmn.includes('name="fan out of a"'), "a fork gateway for node a is emitted");
});

test("multiple roots fork from Start and multiple leaves join into End", async () => {
  const r = await compileOk({
    nodes: [
      { id: "r1", kind: "agent", agent: { jobType: "j" } },
      { id: "r2", kind: "agent", agent: { jobType: "j" } },
    ],
    edges: [],
  });
  assert(r.bpmn.includes('id="gwf_start"'), "a start fork gateway for multiple roots");
  assert(r.bpmn.includes('id="gwj_end"'), "an end join gateway for multiple leaves");
});

test("humanNodes: extracts prompt/formKey/emits; a click-done node emits nothing", async () => {
  const r = await compileOk({
    nodes: [
      {
        id: "publish",
        kind: "human",
        human: { prompt: "OTP publish", formKey: "f1" },
        emits: [{ name: "resolvedArtifact", type: "artifact" }],
      },
      { id: "ack", kind: "human" },
    ],
    edges: [{ from: "publish", to: "ack" }],
  });
  const publish = r.humanNodes.find((h) => h.nodeId === "publish");
  assertEquals(publish?.prompt, "OTP publish");
  assertEquals(publish?.formKey, "f1");
  assertEquals(publish?.emits.length, 1);
  const ack = r.humanNodes.find((h) => h.nodeId === "ack");
  assertEquals(ack?.emits.length, 0);
  assertEquals(ack?.prompt, undefined);
});

test("#863 human.formKey: a credential-bearing formKey is REJECTED before compilation (HIGH finding), while a plain opaque form id compiles verbatim", async () => {
  // PR #863 review (HIGH): an explicit `human.formKey` is baked into the executable
  // `<zeebe:formDefinition formId=…>`, so a credential-bearing URL formKey (`//user:pass@…`) must be
  // REJECTED at the semantic boundary — not merely redacted in the preview projection — so it can never
  // reach the compiled/deployed BPMN at all. (The preview redactor on `humanNodes[].formKey` remains as
  // residual defence-in-depth for an opaque query-bearing form id the URL/credential gate does not catch.)
  const errors = await compileFail({
    nodes: [{ id: "h", kind: "human", human: { prompt: "approve", formKey: "https://forms.example.com/approve?token=abc" } }],
    edges: [],
  });
  const e = errors.find((err) => err.path === "nodes[0].human.formKey");
  assert(e !== undefined, `expected a formKey rejection, got ${JSON.stringify(errors)}`);
  assert(!e.message.includes("token=abc"), `the formKey rejection message must redact the query token, got: ${e.message}`);
  // An ordinary opaque form id is accepted and preserved verbatim in the preview projection.
  const plain = await compileOk({ nodes: [{ id: "h", kind: "human", human: { prompt: "approve", formKey: "deploy-approval" } }], edges: [] });
  assertEquals(plain.humanNodes.find((n) => n.nodeId === "h")?.formKey, "deploy-approval");
});

test("#863 human.formKey: a quote-bearing formKey can never break out of the `<zeebe:formDefinition formId=…>` attribute (rendered via `attr()`)", async () => {
  // A formKey is XML-attribute-safe but need not be injection-safe on its own: the compiler renders it
  // through `attr()`, which switches the attribute delimiter to a single quote when the value contains a
  // `"`, so a crafted `"/><bpmn:…` payload stays INSIDE the attribute instead of closing it. (A
  // `"`-bearing formKey is not URL/credential/control-char shaped, so the validator admits it — defence
  // in depth: even an admitted hostile key cannot inject.)
  const r = await compileOk({
    nodes: [{ id: "h", kind: "human", human: { prompt: "approve", formKey: 'a"/><bpmn:userTask id="pwn' } }],
    edges: [],
  });
  // No raw `<bpmn:userTask id="pwn` element was injected — its `<`/`>` are entity-escaped INSIDE a
  // single-quote-delimited attribute, so the payload stays contained as attribute text.
  assert(!r.bpmn.includes('<bpmn:userTask id="pwn'), "a quote-bearing formKey must not inject a sibling element");
  assert(
    r.bpmn.includes(`source='="a\\"/&gt;&lt;bpmn:userTask id=\\"pwn"' target="formKey"`),
    `formKey must be a single-quote delimited FEEL string with < > escaped, BPMN: ${r.bpmn.slice(r.bpmn.indexOf('target="formKey"') - 90, r.bpmn.indexOf('target="formKey"') + 20)}`,
  );
});

test("#778 humanNodes: a credential-bearing emit `description` is redacted in the preview projection (raw only reaches runtime)", async () => {
  // `humanNodes[].emits` is persisted into the staged proposal `preview` and rendered on the Delivery
  // Graphs page, so a `//user:pass@…` URL in a free-form fact `description` must be stripped here with the
  // SAME `redactFreeText` the BPMN emit label uses — else it leaks unredacted through the preview even
  // though the label path redacts it. The RAW description still reaches the runtime `appendPrompt` (#778).
  const r = await compileOk({
    nodes: [
      {
        id: "h",
        kind: "human",
        human: { prompt: "approve" },
        emits: [{ name: "pr", type: "pr", description: "post to //user:pass@host/x?token=abc when done" }],
      },
    ],
    edges: [],
  });
  const desc = r.humanNodes.find((n) => n.nodeId === "h")?.emits.find((e) => e.name === "pr")?.description;
  assert(desc !== undefined && !desc.includes("user:pass") && !desc.includes("token=abc"), `credential stripped from preview emit description: ${desc}`);
  // An ordinary (credential-free) description is preserved verbatim.
  const plain = await compileOk({
    nodes: [{ id: "h", kind: "human", human: { prompt: "approve" }, emits: [{ name: "pr", type: "pr", description: "the merged PR ref" }] }],
    edges: [],
  });
  assertEquals(plain.humanNodes.find((n) => n.nodeId === "h")?.emits.find((e) => e.name === "pr")?.description, "the merged PR ref");
});

test("sideEffects: agent + connector only; connector carries its dedupeKey", async () => {
  const r = await compileOk(RELEASE_RUNBOOK);
  const agent = r.sideEffects.find((s) => s.nodeId === "open-b");
  assertEquals(agent?.kind, "agent");
  assert(agent?.description.includes("senior:feature"));
  const connector = r.sideEffects.find((s) => s.nodeId === "consume");
  assertEquals(connector?.kind, "connector");
  assertEquals(connector?.dedupeKey, "consume-1");
  // The wait + human nodes are NOT side effects.
  assert(!r.sideEffects.some((s) => s.nodeId === "watch-b"));
  assert(!r.sideEffects.some((s) => s.nodeId === "publish"));
});

test("an authored inline connector shadows any inherited deliveryRunKey with a local null (PR #1907 review)", async () => {
  const r = await compileOk(RELEASE_RUNBOOK);
  const el = elementForNode(r.bpmn, "consume");
  const start = r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`);
  assert(start >= 0, "the connector subProcess exists");
  const body = r.bpmn.slice(start, r.bpmn.indexOf("</bpmn:subProcess>", start));
  assert(body.includes('<zeebe:input source="=null" target="deliveryRunKey" />'), "an upstream deliveryRunKey cannot reach the inline connector job");
});

test("converge-merge worked graph: agent → connector[converge-merge] → wait[pr,merged] compiles with NO human node (retires the manual land gate, #500)", async () => {
  const graph = {
    name: "open → converge+merge → wait merged",
    nodes: [
      { id: "open", kind: "agent", agent: { jobType: "senior:feature", prompt: "Implement the change and open a PR." } },
      { id: "land", kind: "connector", connector: { target: "converge-merge", payload: { pr: "acme/repo#123" } } },
      { id: "merged", kind: "wait", wait: { kind: "pr", target: "acme/repo#123", match: { prState: "merged" }, onTimeout: "escalate" } },
    ],
    edges: [
      { from: "open", to: "land" },
      { from: "land", to: "merged" },
    ],
  };
  const r = await compileOk(graph);
  // The canonical shape has NO human land-* gate — convergence is driven by the connector itself.
  assertEquals(r.humanNodes.length, 0, "no human node bridges the PR to convergence");
  // The connector is a side effect, naming its converge-merge target; the wait gate is read-only.
  const connector = r.sideEffects.find((s) => s.nodeId === "land");
  assertEquals(connector?.kind, "connector");
  assert(connector?.description.includes("converge-merge"), "the side-effect names the converge-merge target");
  assert(!r.sideEffects.some((s) => s.nodeId === "merged"), "the wait gate is not a side effect");
});

test("#548 no-literal converge shape: an emitted `pr` fact late-binds the connector (boundFacts) AND the wait target (context put)", async () => {
  // The canonical `agent → connector[converge-merge] → wait[pr, merged]` shape carrying NO hardcoded PR
  // number: `open` emits the PR it opened as a typed `pr` fact, and both downstream consumers reference
  // it (`open.pr`) on incoming fact edges. The compiler must (a) publish the fact as `<open>_pr`, (b)
  // thread it into the connector's `boundFacts` input, and (c) rewrite the wait's probe target via
  // `context put` to poll the late-bound PR.
  const graph = {
    name: "no-literal converge",
    nodes: [
      {
        id: "open",
        kind: "agent",
        agent: { jobType: "senior:feature", prompt: "Implement and open a PR." },
        emits: [{ name: "pr", type: "pr" }],
      },
      { id: "land", kind: "connector", connector: { target: "converge-merge", payload: { pr: "open.pr" } } },
      { id: "merged", kind: "wait", wait: { kind: "pr", target: "open.pr", match: { prState: "merged" } } },
    ],
    edges: [
      { from: "open.pr", to: "land" },
      { from: "open.pr", to: "merged" },
    ],
  };
  const r = await compileOk(graph);
  const openEl = r.resolved.edges.find((e) => e.from === "open.pr")?.fromNode;
  assertEquals(openEl, "open", "the fact edge resolves to the `open` producer node");
  // (a) the producer publishes its declared `pr` emit into a flat `<element>_pr` parent variable.
  assert(/target="[^"]*_pr"/.test(r.bpmn), "the agent's `pr` emit is published as `<element>_pr`");
  // (b) the connector receives the fact list — its `boundFacts` input names the `pr` fact + producer.
  assert(/target="boundFacts"/.test(r.bpmn), "the connector is threaded a boundFacts input");
  assert(/name: "pr"/.test(r.bpmn), "the boundFacts entry names the `pr` fact");
  // (c) the wait probe target is late-bound via `context put`, not the raw `open.pr` reference literal.
  assert(/context put\([^)]*\.probe, "target",/.test(r.bpmn), "the wait probe target is rewritten via context put");
  assert(!/target="owner\/repo#/.test(r.bpmn), "no hardcoded PR literal is compiled into the graph");
});

test("a wait node with a LITERAL pr target compiles the probe unchanged (no spurious context put)", async () => {
  const graph = {
    name: "literal target",
    nodes: [
      { id: "open", kind: "agent", agent: { jobType: "senior:feature", prompt: "open a PR" } },
      { id: "merged", kind: "wait", wait: { kind: "pr", target: "acme/repo#7", match: { prState: "merged" } } },
    ],
    edges: [{ from: "open", to: "merged" }],
  };
  const r = await compileOk(graph);
  assert(!/context put/.test(r.bpmn), "a literal target is not wrapped in a context put rewrite");
  assert(/source="=nodeInputs\.[^"]+\.probe" target="probe"/.test(r.bpmn), "the probe is seeded directly from nodeInputs");
});

test("#872: a fact-bound wait target whose upstream fact is NULL binds probe.target to null (fail-closed provenance), never the unresolvable fact-ref literal", async () => {
  // The compiler — not the worker — owns the resolved/unresolved provenance (PR #876 review): when the
  // upstream fact is as-yet-unobserved, the `context put` else-branch must write NULL (which the
  // readiness-probe worker fails closed on) rather than leave the authored `<node>.<fact>` literal in
  // place. A runtime syntax test on the target cannot distinguish that literal from a VALID dotted
  // command target (e.g. `check.sh`), which must always reach the probe verbatim.
  const graph = {
    name: "null fact-ref provenance",
    nodes: [
      {
        id: "open",
        kind: "agent",
        agent: { jobType: "senior:feature", prompt: "Implement and open a PR." },
        emits: [{ name: "pr", type: "pr" }],
      },
      { id: "merged", kind: "wait", wait: { kind: "pr", target: "open.pr", match: { prState: "merged" } } },
    ],
    edges: [{ from: "open.pr", to: "merged" }],
  };
  const r = await compileOk(graph);
  // The else-branch binds NULL (provenance), not the authored fact-ref literal.
  assert(
    /context put\([^)]*\.probe, "target", if \(is defined\([^)]*\) and [^)]* != null\) then [^)]* else null\)/.test(r.bpmn),
    "an unresolved upstream fact binds null (provenance), not the authored fact-ref literal",
  );
  assert(!/else [a-zA-Z0-9_.]*\.target\)/.test(r.bpmn), "the else-branch never falls back to the authored fact-ref target literal");
});

test("a wait node whose fact-reference target is PADDED still late-binds via context put (target is trimmed before the bind match)", async () => {
  // Regression (#778 review, thread deliveryGraphCompiler.ts:1476): `parseProbe` trims `wait.target`
  // before the worker uses it, and the display/digest render the trimmed form — but the compiler's
  // late-bind match compared `node.wait.target` VERBATIM, so a padded `" open.pr "` rendered/digested
  // like the trimmed ref yet skipped the `context put` binding, leaving the runtime with the literal
  // `open.pr` (which the wait can never resolve). Trimming the target before the match keeps display,
  // digest, and the executable model in agreement.
  const graph = {
    name: "padded fact-ref target",
    nodes: [
      {
        id: "open",
        kind: "agent",
        agent: { jobType: "senior:feature", prompt: "Implement and open a PR." },
        emits: [{ name: "pr", type: "pr" }],
      },
      { id: "merged", kind: "wait", wait: { kind: "pr", target: " open.pr ", match: { prState: "merged" } } },
    ],
    edges: [{ from: "open.pr", to: "merged" }],
  };
  const r = await compileOk(graph);
  assert(/context put\([^)]*\.probe, "target",/.test(r.bpmn), "the padded fact-ref target is late-bound via context put");
});

test("resolved edges carry the resolved fromNode and the referenced fact", async () => {
  const r = await compileOk(RELEASE_RUNBOOK);
  const factEdge = r.resolved.edges.find((e) => e.from === "watch-b.mergedSha");
  assertEquals(factEdge?.fromNode, "watch-b");
  assertEquals(factEdge?.fromFact, "mergedSha");
  const plainEdge = r.resolved.edges.find((e) => e.from === "open-b");
  assertEquals(plainEdge?.fromNode, "open-b");
  assertEquals(plainEdge?.fromFact, undefined);
});

test("BPMN is structurally coherent: one process start, one process end, every flow endpoint declared", async () => {
  const r = await compileOk(RELEASE_RUNBOOK);
  // The TOP-LEVEL process has exactly one Start and one End (each inlined subProcess has its OWN
  // start/end events, so a raw `<bpmn:startEvent>` count is not the process boundary — the fixed ids are).
  assertEquals((r.bpmn.match(/ id="Start"/g) ?? []).length, 1);
  assertEquals((r.bpmn.match(/ id="End"/g) ?? []).length, 1);
  // Every sequenceFlow source/target id is declared as an element id in the document.
  const declaredIds = new Set([...r.bpmn.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]));
  for (const m of r.bpmn.matchAll(/sourceRef="([^"]+)" targetRef="([^"]+)"/g)) {
    assert(declaredIds.has(m[1]), `sourceRef ${m[1]} is declared`);
    assert(declaredIds.has(m[2]), `targetRef ${m[2]} is declared`);
  }
});

test("duplicate fact-qualified edges between the same node pair collapse to ONE sequence flow", async () => {
  // `src` emits two facts, both feeding `b` (`src.x -> b` and `src.y -> b`). Adjacency is de-duped by
  // node id, so no fork/join gateway is inserted — the producer wires straight to the consumer. The
  // compiler must therefore collapse the two edges into a SINGLE sequenceFlow so `b` is not scheduled
  // twice (multiple outgoing flows without a diverging gateway is invalid/double-executing BPMN).
  const r = await compileOk({
    nodes: [
      {
        id: "src",
        kind: "wait",
        wait: { kind: "pr", target: "owner/repo#1", match: { prState: "merged" } },
        emits: [
          { name: "x", type: "string" },
          { name: "y", type: "string" },
        ],
      },
      { id: "b", kind: "agent", agent: { jobType: "j" } },
    ],
    edges: [
      { from: "src.x", to: "b" },
      { from: "src.y", to: "b" },
    ],
  });
  // src ("src") sorts after b? No: "b" < "src" → b is n0, src is n1. src has one consumer (b, deduped)
  // so no fork; b has one producer (src, deduped) so no join. The single collapsed edge is src → b.
  const flows = [...r.bpmn.matchAll(/sourceRef="([^"]+)" targetRef="([^"]+)"/g)];
  const srcToB = flows.filter(([, s, t]) => s === "n1" && t === "n0");
  assertEquals(srcToB.length, 1, `expected exactly one src→b flow, got ${JSON.stringify(srcToB.map((m) => m[0]))}`);
  // No parallel gateway is introduced for this de-duplicated pair.
  // (The agent node's own internal SLA-loop fork `<el>_wfork` and lock-drain race fork `<el>_ldFork` are node-local, not graph gateways.)
  assert(!/<bpmn:parallelGateway id="(?!n\d+_(?:wfork|ldFork)")/.test(r.bpmn), "no gateway for a single de-duplicated producer/consumer pair");
});

test("a non-object / empty body is a clean ok:false, never a throw", async () => {
  assert(!(await compileDeliveryGraph(undefined)).ok);
  assert(!(await compileDeliveryGraph(null)).ok);
  assert(!(await compileDeliveryGraph({})).ok);
  assert(!(await compileDeliveryGraph({ nodes: [] })).ok);
});

test("DI (#440): the compiled bpmn carries an auto-laid-out bpmndi:BPMNDiagram — a shape per element, an edge per flow", async () => {
  // The delivery-graph compiler is the ONE BPMN generated at runtime; every AUTHORED process gets DI
  // from `npm run layout` (`layoutBpmn`), and before #440 this generated one skipped that pass and
  // shipped DI-less — a compiled/running graph rendered positionless in the process explorer. The
  // compiler now runs the SAME `layoutBpmn` autolayout, so the preview `bpmn` (what actually deploys)
  // carries diagram interchange. This RED/GREEN guard fails on the old DI-less output.
  const r = await compileOk(RELEASE_RUNBOOK);
  assert(r.bpmn.includes("<bpmndi:BPMNDiagram"), "compiled bpmn carries a bpmndi:BPMNDiagram");
  assert(r.bpmn.includes("<bpmndi:BPMNPlane"), "the diagram has a plane");
  // The top-level plane references the compiled process, so the process explorer can render it.
  assert(r.bpmn.includes('bpmnElement="delivery-graph"'), "the top-level plane binds to the process id");
  // A shape per BPMN element and an edge per sequence flow — the same "N shapes + M edges" accounting
  // `scripts/layout-bpmn.ts` reports. Every declared sequenceFlow gets a BPMNEdge.
  const shapes = (r.bpmn.match(/<bpmndi:BPMNShape\b/g) ?? []).length;
  const edges = (r.bpmn.match(/<bpmndi:BPMNEdge\b/g) ?? []).length;
  const flows = (r.bpmn.match(/<bpmn:sequenceFlow\b/g) ?? []).length;
  assert(shapes > 0, "at least one BPMNShape is drawn");
  assertEquals(edges, flows, "every sequence flow gets exactly one BPMNEdge");
});

test("DI (#440) is deterministic: identical JSON yields byte-identical laid-out bpmn", async () => {
  // `layoutBpmn` (bpmn-auto-layout) is deterministic given identical semantic input, so adding the
  // diagram must not break the compiler's "same JSON → byte-identical XML" trust property.
  const a = await compileOk(RELEASE_RUNBOOK);
  const b = await compileOk(RELEASE_RUNBOOK);
  assertEquals(a.bpmn, b.bpmn);
});

// ── S7: guarded (conditional) edges compile to an exclusive gateway (ADR 0005 S7) ──────────────────
// A guarded split node's fan-out is an EXCLUSIVE gateway with a FEEL condition per guarded flow and a
// default flow; a fan-in re-converging its branches is an EXCLUSIVE merge (first-token-proceeds), not
// the parallel AND-join that would deadlock on the untaken branch. Byte-identical determinism holds.
const GUARDED_ADOPT = {
  name: "adopt",
  nodes: [
    { id: "bump", kind: "agent", agent: { jobType: "senior:feature" }, emits: [{ name: "result", type: "string" }] },
    { id: "migrate", kind: "agent", agent: { jobType: "senior:migrate" } },
    { id: "release", kind: "connector", connector: { target: "npm:publish" } },
  ],
  edges: [
    { from: "bump", to: "migrate", when: "bump.result", equals: "breaking" },
    { from: "bump", to: "release", default: true },
    { from: "migrate", to: "release" },
  ],
};

test("S7 compiler: a guarded fan-out compiles to an exclusiveGateway with a FEEL condition + a default flow", async () => {
  const r = await compileOk(GUARDED_ADOPT);
  // The split's fork gateway is an EXCLUSIVE gateway (gwx), not the parallel fork (gwf).
  assert(/<bpmn:exclusiveGateway id="gwx0"[^>]*name="fan out of bump"/.test(r.bpmn), "guarded split forks on an exclusiveGateway");
  assert(!/<bpmn:parallelGateway id="gwf/.test(r.bpmn), "no parallel fork is emitted for a guarded split");
  // The breaking flow carries a FEEL equality condition comparing the producer's published fact var.
  // FEEL string literals in a conditionExpression use LITERAL double-quotes (the authored-BPMN
  // convention), so the guard survives the engine deploy path.
  assert(
    r.bpmn.includes('<bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=n0_result = "breaking"</bpmn:conditionExpression>'),
    `expected the breaking guard condition, got: ${r.bpmn.match(/<bpmn:conditionExpression[^<]*<\/bpmn:conditionExpression>/g)?.join(" | ")}`,
  );
  // The gwx gateway names its default (else) flow, and that flow itself carries NO condition.
  const defMatch = r.bpmn.match(/<bpmn:exclusiveGateway id="gwx0" default="(f\d+)"/);
  assert(defMatch, "the exclusive split names a default flow");
  const defFlow = new RegExp(`<bpmn:sequenceFlow id="${defMatch![1]}"[^>]*/>`);
  assert(defFlow.test(r.bpmn), "the default flow is unconditional (self-closing, no conditionExpression)");
});

test("S7 compiler: the branches re-converge on an EXCLUSIVE merge, not a parallel AND-join", async () => {
  const r = await compileOk(GUARDED_ADOPT);
  assert(/<bpmn:exclusiveGateway id="gwm0"[^>]*name="join into release"/.test(r.bpmn), "release merges on an exclusiveGateway (gwm)");
  assert(!/<bpmn:parallelGateway id="gwj/.test(r.bpmn), "no parallel AND-join is emitted for the exclusive re-convergence");
  // The resolved preview carries the guard fields on the edges.
  const guarded = r.resolved.edges.find((e) => e.to === "migrate" && e.fromNode === "bump");
  assertEquals(guarded?.when, "bump.result");
  assertEquals(guarded?.equals, "breaking");
  const dflt = r.resolved.edges.find((e) => e.to === "release" && e.fromNode === "bump");
  assertEquals(dflt?.default, true);
});

test("S7 compiler: multiple mutually-exclusive leaves join End on an exclusive merge (gwm_end)", async () => {
  // Mode D: `adopt` routes the missing outcome to an escalate (human) leaf and the default to a `done`
  // leaf. Only one leaf fires, so End must be an EXCLUSIVE merge, else the parallel join deadlocks.
  const r = await compileOk({
    name: "surface",
    nodes: [
      { id: "adopt", kind: "agent", agent: { jobType: "j" }, emits: [{ name: "surface", type: "string" }] },
      { id: "escalate", kind: "human", human: { prompt: "file upstream issue" } },
      { id: "done", kind: "connector", connector: { target: "npm:install" } },
    ],
    edges: [
      { from: "adopt", to: "escalate", when: "adopt.surface", equals: "missing" },
      { from: "adopt", to: "done", default: true },
    ],
  });
  assert(r.bpmn.includes('id="gwm_end"'), "the exclusive-branch leaves join End on an exclusive merge");
  assert(!r.bpmn.includes('id="gwj_end"'), "no parallel End join for mutually-exclusive leaves");
});

test("S7 compiler: byte-identical determinism holds for a guarded graph (input order irrelevant)", async () => {
  const a = await compileOk(GUARDED_ADOPT);
  const b = await compileOk({ ...GUARDED_ADOPT, nodes: [...GUARDED_ADOPT.nodes].reverse(), edges: [...GUARDED_ADOPT.edges].reverse() });
  assertEquals(a.bpmn, b.bpmn);
  assertEquals(a.diagram, b.diagram);
  assertEquals(JSON.stringify(a.resolved), JSON.stringify(b.resolved));
});

test("S7 compiler: a non-exhaustive guarded split is rejected before compilation", async () => {
  const errors = await compileFail({
    nodes: [
      { id: "bump", kind: "agent", agent: { jobType: "j" }, emits: [{ name: "result", type: "string" }] },
      { id: "migrate", kind: "agent", agent: { jobType: "j" } },
    ],
    edges: [{ from: "bump", to: "migrate", when: "bump.result", equals: "breaking" }],
  });
  assert(errors.length > 0, "a non-exhaustive guarded split does not compile");
});

test("S7 compiler: a post-merge node with an extra always-firing producer joins on a PARALLEL gateway, not an exclusive merge", async () => {
  // Regression (PR #495 review): `analyzeExclusiveTopology` marks EVERY node reachable from >=2 branch
  // targets of a split as a merge node — including nodes DOWNSTREAM of the first re-convergence. Here
  // `bump` splits to `migrate`/`release`, both re-converge on `release` (the real exclusive merge), and
  // `release` -> `finalize`. `finalize` ALSO has an independent always-firing producer `warmup`, so its
  // producers {release, warmup} are BOTH unconditional — the validator treats it as a parallel join.
  // Deriving `joinExclusive` from `mergeNodes` alone wrongly made `finalize` an exclusive merge
  // (first-token-proceeds), drifting from the validator. It must be a PARALLEL AND-join.
  const r = await compileOk({
    name: "postmerge",
    nodes: [
      { id: "bump", kind: "agent", agent: { jobType: "j" }, emits: [{ name: "result", type: "string" }] },
      { id: "warmup", kind: "connector", connector: { target: "npm:install" } },
      { id: "migrate", kind: "agent", agent: { jobType: "j" } },
      { id: "release", kind: "connector", connector: { target: "npm:publish" } },
      { id: "finalize", kind: "connector", connector: { target: "npm:pack" } },
    ],
    edges: [
      { from: "bump", to: "migrate", when: "bump.result", equals: "breaking" },
      { from: "bump", to: "release", default: true },
      { from: "migrate", to: "release" },
      { from: "release", to: "finalize" },
      { from: "warmup", to: "finalize" },
    ],
  });
  // `release` is the genuine exclusive merge of the split's two branches.
  assert(/<bpmn:exclusiveGateway id="gwm0"[^>]*name="join into release"/.test(r.bpmn), "release merges its split branches on an exclusive gateway");
  // `finalize` joins two always-firing producers — it MUST be a parallel AND-join, never an exclusive merge.
  assert(/<bpmn:parallelGateway id="gwj\d+"[^>]*name="join into finalize"/.test(r.bpmn), "finalize joins its always-firing producers on a parallel gateway");
  assert(!/<bpmn:exclusiveGateway id="gwm\d+"[^>]*name="join into finalize"/.test(r.bpmn), "finalize is NOT compiled as an exclusive merge");
});

test("a wait node's onTimeout: continue proceeds past the gate with NO escalation task; escalate (default) keeps the human stop (#462)", async () => {
  // AC (#462): `onTimeout: continue` routes the not-ready-at-boundary branch straight to the node end
  // — no `__esc` escalation user task, no human stop — while the default (`escalate`) parks it on the
  // escalation task. Two sibling wait nodes, one of each, isolate the difference.
  const graph = {
    name: "continue vs escalate",
    nodes: [
      { id: "soft", kind: "wait", wait: { kind: "pr", target: "acme/repo#1", match: { prState: "merged" }, onTimeout: "continue" } },
      { id: "hard", kind: "wait", wait: { kind: "pr", target: "acme/repo#2", match: { prState: "merged" }, onTimeout: "escalate" } },
    ],
    edges: [{ from: "soft", to: "hard" }],
  };
  const r = await compileOk(graph);
  const softEl = elementForNode(r.bpmn, "soft");
  const hardEl = elementForNode(r.bpmn, "hard");
  // continue: no escalation twin for `soft`, and its not-ready boundary flow lands on the node end.
  assert(!r.bpmn.includes(`delivery-human-task__${softEl}__esc`), "continue emits no escalation user task");
  assert(
    r.bpmn.includes(`<bpmn:sequenceFlow id="${softEl}_i4" name="not ready" sourceRef="${softEl}_lastGw" targetRef="${softEl}_end" />`),
    "continue routes the not-ready boundary branch to the node end",
  );
  // escalate: `hard` keeps its escalation twin and routes not-ready to it.
  assert(r.bpmn.includes(`delivery-human-task__${hardEl}__esc__wait`), "escalate keeps the escalation user task");
  assert(
    r.bpmn.includes(`<bpmn:sequenceFlow id="${hardEl}_i4" name="not ready" sourceRef="${hardEl}_lastGw" targetRef="delivery-human-task__${hardEl}__esc__wait" />`),
    "escalate routes the not-ready boundary branch to the escalation task",
  );
});

test("#778 a wait node's onTimeout authored as a padded `\" continue \"` compiles to the SAME topology as the trimmed `\"continue\"` — `parseProbe` trims `onTimeout` before the worker runs, so the padded value routes past the gate with NO escalation task; comparing the raw value would spuriously emit the escalation branch the runtime never takes (thread deliveryGraphCompiler.ts:2012)", async () => {
  const mk = (onTimeout: string): DeliveryGraph =>
    JSON.parse(
      JSON.stringify({
        name: "g",
        nodes: [{ id: "soft", kind: "wait", wait: { kind: "pr", target: "acme/repo#1", match: { prState: "merged" }, onTimeout } }],
        edges: [],
      }),
    );
  const padded = await compileOk(mk(" continue "));
  const tight = await compileOk(mk("continue"));
  assertEquals(padded.bpmn, tight.bpmn, "a padded onTimeout `\" continue \"` compiles byte-identically to the trimmed `\"continue\"`");
  const softEl = elementForNode(padded.bpmn, "soft");
  assert(!padded.bpmn.includes(`delivery-human-task__${softEl}__esc`), "a padded `continue` still emits no escalation user task");
});

test("a wait node's onTimeout: fail is rejected at compile with a path-qualified error (blocked on engine terminate-end, #462/#978)", async () => {
  const errors = await compileFail({
    name: "fail not yet supported",
    nodes: [
      { id: "g", kind: "wait", wait: { kind: "pr", target: "acme/repo#1", match: { prState: "merged" }, onTimeout: "fail" } },
    ],
    edges: [],
  });
  const hit = errors.find((e) => e.path === "nodes[0].wait.onTimeout");
  assert(hit, `expected a path-qualified onTimeout error, got ${JSON.stringify(errors)}`);
  assert(hit?.message.includes("#978"), `the error names the blocking engine issue, got ${hit?.message}`);
});

// Issue #731 — the producer-contract gate. An `agent` node's job completing is NOT the node
// succeeding: a producer that returns a non-terminal `status` (the instance-10746 `in_progress`) or
// omits a declared emit consumed downstream as a required data dependency must escalate AT the
// producer, not thread a null/incomplete result into a consumer two nodes downstream. The routing-only
// emit (referenced only by an edge `when` guard) stays optional — omit ⇒ default branch.

// The canonical `agent → connector[converge-merge]` shape: `open` opens the PR and emits `pr`, which
// `land` binds as its connector `payload.pr` (a required DATA dependency, threaded on the fact edge).
const PRODUCER_GATE = {
  name: "producer gate",
  nodes: [
    { id: "open", kind: "agent", agent: { jobType: "senior:feature" }, emits: [{ name: "pr", type: "pr" }] },
    { id: "land", kind: "connector", connector: { target: "converge-merge", payload: { pr: "open.pr" }, dedupeKey: "land-1" } },
  ],
  edges: [{ from: "open.pr", to: "land" }],
};

/** The producer-contract expression an agent task publishes as `<el>_contractMet` (evaluated in the
 * node's scope; the gate's success flow reads only that node-unique boolean). */
function contractMetExpr(bpmn: string, el: string): string {
  const m = bpmn.match(new RegExp(`<zeebe:output source='([^']*)' target="${el}_contractMet" />`));
  assert(m, `the ${el} task publishes ${el}_contractMet`);
  return m![1].replaceAll("&quot;", '"');
}

test("#731 producer status gate: an agent node inserts a post-completion contract gate that escalates a non-terminal status AT the producer", async () => {
  const r = await compileOk(PRODUCER_GATE);
  const el = elementForNode(r.bpmn, "open");
  // The agent body is no longer `task → end`: the task feeds an exclusive `_gate` whose default routes
  // a broken producer to a SECOND (contract) escalation task distinct from the `__esc` timeout twin.
  assert(
    r.bpmn.includes(`<bpmn:exclusiveGateway id="${el}_gate" name="producer contract met?" default="${el}_g1">`),
    "the agent task feeds a producer-contract exclusive gate",
  );
  assert(r.bpmn.includes(`<bpmn:sequenceFlow id="${el}_i1" sourceRef="${el}_work" targetRef="${el}_cf" />`), "the task's work subProcess (#1016) flows into friction capture (#1104) outside the SLA scope");
  // Issue #1201: `open` hands its `pr` onward, so capture flows through the post-push PR reconcile
  // (`_prr`) before the gate, never straight to end.
  assert(r.bpmn.includes(`<bpmn:sequenceFlow id="${el}_wc" sourceRef="${el}_cf" targetRef="${el}_prg" />`), "capture flows into the PR reconcile decision, not straight to end");
  // Only an unmet contract on a repo-resolved cell enters the reconcile; otherwise it bypasses to the gate,
  // so an unchanged result var is never re-written (a re-write would leak past the node-local seed to root).
  const wp = r.bpmn.match(new RegExp(`<bpmn:sequenceFlow id="${el}_wp"[^>]*targetRef="${el}_prr"[^>]*>(.*?)</bpmn:sequenceFlow>`, "s"));
  assert(wp && wp[1].includes(`${el}_contractMet != true`) && wp[1].includes(`__prReconcile.repo:`), "the reconcile is entered only for an unmet contract with a resolved repo");
  assert(r.bpmn.includes(`<bpmn:sequenceFlow id="${el}_wn" sourceRef="${el}_prg" targetRef="${el}_gate" />`), "the default bypasses the reconcile");
  assert(r.bpmn.includes(`<bpmn:sequenceFlow id="${el}_wr" sourceRef="${el}_prr" targetRef="${el}_gate" />`), "the PR reconcile flows into the gate");
  assert(/<bpmn:exclusiveGateway id="[^"]*_gate" name="producer contract met\?"[^>]*>\s*<bpmn:incoming>[^<]*_wr<\/bpmn:incoming>/.test(r.bpmn), "the producer gate declares the reconcile's _wr as its incoming, not the retargeted _i1");
  assert(r.bpmn.includes(`<bpmn:serviceTask id="${el}_cf" name="Capture friction notes">`) && new RegExp(`id="${el}_cf"[\\s\\S]*?<bpmn:incoming>${el}_i1</bpmn:incoming>`).test(r.bpmn), "capture declares _i1 as its incoming");
  assert(r.bpmn.includes(`<bpmn:userTask id="delivery-human-task__${el}__contract"`), "a producer-contract escalation task exists, distinct from the __esc timeout twin");
  assert(
    r.bpmn.includes(`<bpmn:sequenceFlow id="${el}_g1" name="contract broken" sourceRef="${el}_gate" targetRef="delivery-human-task__${el}__contract" />`),
    "the gate's default (contract-broken) flow parks the producer on its contract escalation",
  );
  // The success flow proceeds only on a terminal-success status (or an absent/null status); an
  // `in_progress`/`blocked`/`failed` self-report falls through to the default → escalation.
  const g0 = r.bpmn.match(new RegExp(`<bpmn:sequenceFlow id="${el}_g0"[^>]*>(.*?)</bpmn:sequenceFlow>`, "s"));
  assert(g0, "the contract-met success flow exists");
  assert(g0![1].includes(`=${el}_contractMet = true`), "the success flow reads the node-unique contract decision");
  const cond = contractMetExpr(r.bpmn, el);
  // The gate's FEEL allowlist is DERIVED from the single source of truth (AGENT_TERMINAL_SUCCESS_STATUSES)
  // — assert against the derived rendering, not a hand-copied literal, so this test can never drift from
  // the vocabulary it guards (issue #932).
  const derivedList = `[${AGENT_TERMINAL_SUCCESS_STATUSES.map((s) => `"${s}"`).join(", ")}]`;
  assert(cond.includes(`list contains(${derivedList}, status)`), `the success flow gates on the derived terminal-success status allowlist, got: ${cond}`);
  assert(cond.includes("not(is defined(status)) or status = null"), "an absent/null status is not itself the failure mode — it still proceeds");
  // The contract escalation's read-only context names the node and its reported status (#731).
  const esc = escBlockForNodeSuffix(r.bpmn, "open", "contract");
  assert(esc.includes("did not satisfy its producer contract"), "the contract escalation explains WHY it parked");
  assert(esc.includes("Reported status="), "the context surfaces the actual reported status");
});

test("#932 producer status gate: the affirmative-completion synonyms agents actually report are allowlisted terminal-success statuses, derived from one source", () => {
  // Issue #932: agents keep self-reporting `status: "completed"` (and other unambiguous success
  // synonyms) after FULLY delivering — every required emit present — yet the #731 gate accepted only
  // `done`/`opened`/`skipped`, so a fully-delivered node parked on a human "Continue" escalation as a
  // contract violation (nano-bpm#1337 → PR #1464 escalation 584376; nano-bpm#1463 → PR #1476
  // escalation 599960). The fix is the CLASS fix: the affirmative-completion aliases are
  // terminal-success statuses in the ONE canonical vocabulary (AGENT_TERMINAL_SUCCESS_STATUSES), which
  // the gate's FEEL AND the #760 prompt contract both derive from. Pin the vocabulary content so a
  // future "tidy-up" cannot silently re-narrow it (a removed synonym re-introduces the escalation).
  for (const synonym of ["completed", "success", "succeeded"]) {
    assert(
      AGENT_TERMINAL_SUCCESS_STATUSES.includes(synonym),
      `"${synonym}" — an unambiguous affirmative-completion alias agents report — must be a terminal-success status (issue #932)`,
    );
  }
  // The canonical statuses stay.
  for (const canonical of ["done", "opened", "skipped"]) {
    assert(AGENT_TERMINAL_SUCCESS_STATUSES.includes(canonical), `the canonical "${canonical}" status stays allowlisted`);
  }
  // And the vocabulary remains CLOSED to ambiguous non-success reports: a failure/give-up/in-progress
  // self-report must NEVER be normalised to success (the gate stays fail-closed for those).
  for (const nonSuccess of ["in_progress", "blocked", "failed", "escalated", "needs_input"]) {
    assert(
      !AGENT_TERMINAL_SUCCESS_STATUSES.includes(nonSuccess),
      `"${nonSuccess}" is not a success claim — it must stay OFF the terminal-success allowlist`,
    );
  }
});

test("#932 producer status gate: the compiled contract gate accepts a `completed` report (the observed failure) as terminal-success", async () => {
  // The compile-level half of the #932 regression guard: the gate's FEEL allowlist (derived from
  // AGENT_TERMINAL_SUCCESS_STATUSES) must literally contain `completed`, so a fully-delivered node
  // reporting it passes the producer gate instead of escalating (the e2e half, in
  // e2e/delivery-graph.e2e.ts, proves the routing end-to-end).
  const r = await compileOk(PRODUCER_GATE);
  const el = elementForNode(r.bpmn, "open");
  const cond = contractMetExpr(r.bpmn, el);
  assert(cond.includes('"completed"'), `the gate's status allowlist contains "completed", got: ${cond}`);
  // The escalation context line names the SAME derived vocabulary (never a stale hand-typed list).
  const esc = escBlockForNodeSuffix(r.bpmn, "open", "contract");
  assert(esc.includes("completed"), "the escalation context names the widened vocabulary");
});

test("#1014 adopt guard: the producer gate carries the goalMet/adopted-without-push clause and the escalation explains it", async () => {
  const r = await compileOk(PRODUCER_GATE);
  const el = elementForNode(r.bpmn, "open");
  const cond = contractMetExpr(r.bpmn, el);
  assert(cond.includes("goalMet = false") && cond.includes("adopted = true") && cond.includes("pushed = true") && !cond.includes("pushed = false"), `the gate (fail-closed: only an affirmative push exempts an adoption) rejects an unmet/stale adoption, got: ${cond}`);
  const esc = escBlockForNodeSuffix(r.bpmn, "open", "contract");
  assert(esc.includes("goalMet=false"), "the escalation context explains the adopt guard");
});

test("#731 required-emit gate: a producer's declared emit consumed as a required data dependency adds a non-null gate clause and a resumable escalation NAMING the fact", async () => {
  const r = await compileOk(PRODUCER_GATE);
  const el = elementForNode(r.bpmn, "open");
  const g0 = r.bpmn.match(new RegExp(`<bpmn:sequenceFlow id="${el}_g0"[^>]*>(.*?)</bpmn:sequenceFlow>`, "s"));
  assert(g0, "the contract-met success flow exists");
  // `pr` is threaded to `land`'s connector payload as a required data dependency — so the gate proceeds
  // only when it is actually populated non-null (a null `pr`, as in instance 10746, escalates here).
  assert(contractMetExpr(r.bpmn, el).includes("(is defined(pr) and pr != null)"), "a required-emit non-null clause gates the success flow on the populated fact");
  const esc = escBlockForNodeSuffix(r.bpmn, "open", "contract");
  assert(esc.includes("Required emit &apos;pr&apos;"), "the escalation NAMES the required fact that was not emitted");
  // Resumable (#514 Defect-B mirror): a human/agent supplies the missing fact, VALIDATED on the task's
  // own output mapping (binding the agent emit source var — the fact name — only on a type-valid value)
  // so the subProcess output ioMapping republishes `<el>_pr` non-null (PR #876 review — a gateway
  // ioMapping is not visible downstream in the pinned engine, so the validation runs on the task).
  assert(esc.includes('="typed"') && esc.includes('target="emitMode"'), "the contract escalation PRESENTS its value field (resumable)");
  assert(/<zeebe:output [\s\S]*?target="pr" \/>/.test(esc) && esc.includes("matches("), "the operator's value is type-validated onto the required emit's source var");
  assert(/<zeebe:output [\s\S]*?target="[^"]*__resumeValid" \/>/.test(esc), "the contract escalation flags its resume-valid flag for its validation gateway");
});

test("#731 routing-only emits stay optional: a fact referenced ONLY by an edge `when` guard is NOT gated as a required emit (omit ⇒ default branch)", async () => {
  // `classify` emits `result` used ONLY for guarded routing (`when`/`equals` + a default) — never
  // threaded as a fact-qualified `from` data dependency. The producer gate must NOT require it non-null.
  const graph = {
    name: "routing only",
    nodes: [
      { id: "classify", kind: "agent", agent: { jobType: "senior:feature" }, emits: [{ name: "result", type: "string" }] },
      { id: "migrate", kind: "connector", connector: { target: "npm:install", dedupeKey: "m-1" } },
      { id: "release", kind: "connector", connector: { target: "npm:publish", dedupeKey: "r-1" } },
    ],
    edges: [
      { from: "classify", to: "migrate", when: "classify.result", equals: "breaking" },
      { from: "classify", to: "release", default: true },
    ],
  };
  const r = await compileOk(graph);
  const el = elementForNode(r.bpmn, "classify");
  const g0 = r.bpmn.match(new RegExp(`<bpmn:sequenceFlow id="${el}_g0"[^>]*>(.*?)</bpmn:sequenceFlow>`, "s"));
  assert(g0, "the contract-met success flow exists");
  // The status gate is still present, but there is NO `result` non-null clause — routing stays optional.
  const cond = contractMetExpr(r.bpmn, el);
  assert(cond.includes("list contains"), "the status gate is still present for the agent node");
  assert(!cond.includes("result"), `a routing-only emit is NOT gated as a required data dependency, got: ${cond}`);
  // The contract escalation for a status-only gate is inert (no emit resume field).
  const esc = escBlockForNodeSuffix(r.bpmn, "classify", "contract");
  assert(esc.includes('="none"') && esc.includes('target="emitMode"'), "a status-only contract escalation keeps its emit field hidden");
  // The guarded split that routes `result` downstream is untouched (default branch preserved).
  assert(r.bpmn.includes('=classify_result = "breaking"') || r.bpmn.includes(`${el}_result = "breaking"`), "the routing guard on the emitted fact is preserved");
});

// ---------------------------------------------------------------------------------------------------
// Issue #778: descriptive compiled node names + `<bpmn:documentation>`. Every compiled node renders a
// human-readable name derived from its typed config (not the bare id/kind), with the node id retained
// as a ` · <id>` suffix, and carries a `<bpmn:documentation>` describing what it does. ONE `nodeDisplay`
// helper is the single source for both the label and the documentation (derivation over duplication).

test("#778 nodeDisplay derives a descriptive label + documentation per kind, with the node id as a suffix", () => {
  const agent = nodeDisplay({
    id: "impl",
    kind: "agent",
    agent: { jobType: "senior:feature", prompt: "Implement the change and open a PR.", converge: true, merge: true, repository: "o/r", baseBranch: "main" },
    emits: [{ name: "pr", type: "pr" }],
  });
  assertEquals(agent.name, "Implement the change and open a PR. & converge+merge · impl");
  assert(agent.documentation.includes("Agent job: senior:feature"), "agent doc names the job type");
  assert(agent.documentation.includes("Target: o/r@main"), "agent doc names the repo@branch");
  assert(agent.documentation.includes("Policy: converge+merge"), "agent doc names the land policy");
  assert(agent.documentation.includes("Emits: pr (pr)"), "agent doc lists emits");

  const connector = nodeDisplay({
    id: "land",
    kind: "connector",
    connector: { target: "converge-merge", dedupeKey: "land-1", payload: { pr: "o/r#42" } },
  });
  assertEquals(connector.name, "Converge & merge PR · land");
  assert(connector.documentation.includes("Connector target: converge-merge"), "connector doc names the raw target");
  assert(connector.documentation.includes("Dedupe key: land-1"), "connector doc names the dedupe key");
  assert(connector.documentation.includes("PR: o/r#42"), "connector doc names the bound PR");

  const wait = nodeDisplay({
    id: "gate",
    kind: "wait",
    wait: { kind: "github-check", target: "o/r@main", match: { conclusion: "neutral" }, poll: { everyMs: 60000, timeoutMs: 3600000 } },
  });
  assertEquals(wait.name, "Wait: github-check o/r@main · gate");
  assert(wait.documentation.includes("Readiness probe: github-check"), "wait doc names the probe kind");
  assert(wait.documentation.includes("Match: conclusion=neutral"), "wait doc names the match criteria");
  assert(wait.documentation.includes("Poll: every 60000ms, timeout 3600000ms"), "wait doc names the poll budget");

  const human = nodeDisplay({ id: "otp", kind: "human", human: { prompt: "Run the manual OTP publish", formKey: "publish-form" } });
  assertEquals(human.name, "Run the manual OTP publish · otp");
  assert(human.documentation.includes("Form: publish-form"), "human doc names the attached form");

  // Degenerate fallbacks: an agent with no prompt falls back to the job type; a bare human to a default.
  assertEquals(nodeDisplay({ id: "a", kind: "agent", agent: { jobType: "j" } }).name, "j · a");
  assertEquals(nodeDisplay({ id: "h", kind: "human" }).name, "Human decision · h");
});

test("#778 nodeDisplay TRIMS a padded reserved connector target — the worker trims before reserved-vocab matching, so `\" converge-merge \"` must render the descriptive label + collapse to the trimmed digest, not the generic `Connector:` fallback (thread deliveryGraphCompiler.ts:1277)", () => {
  const padded = nodeDisplay({
    id: "land",
    kind: "connector",
    connector: { target: " converge-merge ", dedupeKey: "land-1", payload: { pr: "o/r#42" } },
  });
  assertEquals(padded.name, "Converge & merge PR · land");
  assert(padded.documentation.includes("Connector target: converge-merge"), "the padded reserved target is trimmed in the doc");
  assert(!padded.documentation.includes(" converge-merge "), "no padded target survives into the doc");
});

test("#778 the compiled subProcess carries the descriptive name + a `<bpmn:documentation>` first child", async () => {
  const graph = {
    name: "descriptive",
    nodes: [
      { id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "Implement #567 and open a PR.", converge: true, merge: true }, emits: [{ name: "pr", type: "pr" }] },
      { id: "gate", kind: "wait", wait: { kind: "pr", target: "impl.pr", match: { prState: "merged" } } },
    ],
    // #1031: an edge out of a `merge: true` agent must target a merged-PR gate.
    edges: [{ from: "impl.pr", to: "gate" }],
  };
  const r = await compileOk(graph);
  const el = elementForNode(r.bpmn, "impl");
  // The subProcess wrapper is named from the typed config (not `agent: impl`) and the id is a suffix.
  assert(
    r.bpmn.includes(`<bpmn:subProcess id="${el}" name="Implement #567 and open a PR. &amp; converge+merge · impl">`),
    "the agent subProcess wrapper carries the descriptive name",
  );
  // The bare `agent: impl` / `wait: gate` naming is gone.
  assert(!r.bpmn.includes('name="agent: impl"'), "no bare kind:id subProcess name remains");
  // `<bpmn:documentation>` is the FIRST child of the subProcess (before `<bpmn:incoming>`), and describes it.
  const wrapperOpen = r.bpmn.indexOf(`<bpmn:subProcess id="${el}" `);
  const beforeFlowRefs = r.bpmn.slice(wrapperOpen, r.bpmn.indexOf("<bpmn:incoming>", wrapperOpen));
  assert(beforeFlowRefs.includes("<bpmn:documentation>"), "the documentation precedes the flow refs (first child)");
  assert(!beforeFlowRefs.includes("<bpmn:extensionElements>"), "the documentation precedes extensionElements");
  assert(r.bpmn.includes("<bpmn:documentation>Agent job: senior:feature"), "the documentation describes the node");
  // The inner service task is named from the SAME nodeDisplay source (not the bare node id).
  assert(r.bpmn.includes(`<bpmn:serviceTask id="${el}_task" name="Implement #567 and open a PR. &amp; converge+merge · impl">`), "the inner task shares the descriptive name");
  // Every node kind carries a documentation child.
  const waitEl = elementForNode(r.bpmn, "gate");
  assert(r.bpmn.includes(`<bpmn:subProcess id="${waitEl}" name="Wait: pr impl.pr · gate">`), "the wait wrapper carries the descriptive name");
});

test("#778 nodeDisplay redacts a wait probe whose `kind` is PADDED (` command `) — the runtime trims the kind so it runs as a command probe; the display must trim too and route its arbitrary shell target to <redacted>, not leak it (thread deliveryGraphCompiler.ts:70)", async () => {
  // `kind: " command "` passes the validator (non-empty string) and the worker trims it to `command`, so
  // it runs as a COMMAND probe. A raw-kind compare here would miss that and send the shell snippet through
  // the URL-only redactor, leaking it into the compiled BPMN documentation. Compile through the real path
  // (unknown-typed input, so no cast is needed for the padded kind) and assert the secret never surfaces.
  const r = await compileOk({
    name: "padded-kind",
    nodes: [{ id: "g", kind: "wait", wait: { kind: " command ", target: "curl -H 'Authorization: SUPER_SECRET' https://api.example.com" } }],
    edges: [],
  });
  assert(!r.semanticBpmn.includes("SUPER_SECRET"), "a padded-kind command probe's shell target must not leak into the compiled BPMN");
  assert(r.semanticBpmn.includes("&lt;redacted&gt;"), "a padded-kind command probe's target must render as <redacted>");
});

test("#778 nodeDisplay redacts a wait probe's credential-bearing target in the name + documentation", () => {
  // A `command` target is an arbitrary shell snippet that can embed a secret — it is never surfaced.
  const cmd = nodeDisplay({
    id: "g",
    kind: "wait",
    wait: { kind: "command", target: "curl -H 'Authorization: Bearer SUPER_SECRET' https://api.example.com" },
  });
  assertEquals(cmd.name, "Wait: command <redacted> · g");
  assert(cmd.documentation.includes("Target: <redacted>"), "command target is redacted in the doc");
  assert(!cmd.name.includes("SUPER_SECRET") && !cmd.documentation.includes("SUPER_SECRET"), "no secret leaks");

  // An HTTP target's `user:pass@` userinfo and `?query` (where a token often rides) are stripped.
  const http = nodeDisplay({
    id: "h",
    kind: "wait",
    wait: { kind: "http", target: "https://user:s3cr3t@example.com/health?token=abc123" },
  });
  assert(!http.name.includes("s3cr3t") && !http.name.includes("abc123"), "http name drops userinfo + query secret");
  assert(
    !http.documentation.includes("s3cr3t") && !http.documentation.includes("abc123"),
    "http doc drops userinfo + query secret",
  );
  assert(http.documentation.includes("Target: https://***@example.com/health?***"), "http target rendered redacted");
});

test("#778 nodeDisplay redacts a URL-SHAPED non-http probe target (smuggled credential) while leaving a legitimate structured ref verbatim", () => {
  // The graph validator only requires a non-empty `target`, and `parsePrTarget` accepts any prefix
  // before `#<digits>` — so a URL-shaped value can reach a `pr`/`capability` target. It must still be
  // URL-redacted in the display path, while an ordinary `owner/repo#42` (whose `#`/`@` are meaningful,
  // not a URL) stays verbatim.
  const smuggled = nodeDisplay({
    id: "g",
    kind: "wait",
    wait: { kind: "pr", target: "//user:pass@example.com/repo#42", match: { prState: "merged" } },
  });
  assert(!smuggled.name.includes("user:pass") && !smuggled.documentation.includes("user:pass"), "smuggled userinfo is redacted");
  assert(smuggled.documentation.includes("Target: //***@example.com/repo#***"), "URL-shaped pr target rendered redacted");

  const clean = nodeDisplay({
    id: "g2",
    kind: "wait",
    wait: { kind: "pr", target: "owner/repo#42", match: { prState: "merged" } },
  });
  assertEquals(clean.name, "Wait: pr owner/repo#42 · g2");
  assert(clean.documentation.includes("Target: owner/repo#42"), "legitimate structured pr ref is verbatim");
});

test("#778 nodeDisplay redacts a connector value even when a leading space would bypass the anchored URL check (trim classification)", () => {
  const c = nodeDisplay({
    id: "n",
    kind: "connector",
    connector: { target: " //user:pass@hooks.example.com?token=abc123" },
  });
  assert(!c.documentation.includes("user:pass") && !c.documentation.includes("abc123"), "leading-space URL still has its credential stripped");
  assert(c.documentation.includes("***@hooks.example.com?***"), "whitespace-prefixed connector target rendered redacted");
});

test("#778 a connector `timeout` differing ONLY in case/whitespace compiles to byte-identical BPMN and the SAME invisible-value set — the run-key digest collapses instead of forking on authored casing (Fix D, thread deliveryGraphCompiler.ts:1243)", async () => {
  const mk = (timeout: string): DeliveryGraph => ({
    name: "g",
    nodes: [{ id: "c", kind: "connector", connector: { target: "slack:#releases", timeout } }],
    edges: [],
  });
  const canonical = await compileOk(mk("PT1H"));
  const variant = await compileOk(mk("pt1h "));
  assertEquals(variant.bpmn, canonical.bpmn, "case/whitespace-only timeout variants compile to identical BPMN (display renders the isoDuration-normalised value)");
  assertEquals(digestInvisibleRawValues(mk("pt1h ")), digestInvisibleRawValues(mk("PT1H")), "no invisible token forks the two timeout variants");
});

test("#783 a connector bound-`pr` payload differing ONLY in surrounding whitespace FORKS for a GENERIC connector (payload forwarded raw) but COLLAPSES for a CONVERGE target (runtime trims `pr`) — the run-key digest matches runtime dispatch identity (thread deliveryGraphCompiler.ts:1376)", async () => {
  const mk = (target: string, pr: string): DeliveryGraph => ({
    name: "g",
    nodes: [{ id: "c", kind: "connector", connector: { target, payload: { pr } } }],
    edges: [],
  });
  // GENERIC (forward-declared) target: the worker forwards `payload` UNCHANGED (no `resolveConvergePr`),
  // so `{pr:"  x  "}` and `{pr:"x"}` are DISTINCT runtime dispatches and MUST fork the display/digest.
  const genTight = await compileOk(mk("slack:#releases", "owner/repo#1"));
  const genPadded = await compileOk(mk("slack:#releases", "  owner/repo#1  "));
  assert(genPadded.bpmn !== genTight.bpmn, "a generic connector's whitespace-only pr variants compile to DIFFERENT BPMN (payload forwarded raw, so they are distinct runtime dispatches)");
  // A clean (non-credential) pr is digest-VISIBLE (redaction is a no-op on `{pr}`), so the disambiguator
  // is the display/semanticBpmn itself — which now forks — not the digest-INVISIBLE raw-value set (that set
  // is empty here, exercised instead by the credential test below).
  assert(genPadded.semanticBpmn !== genTight.semanticBpmn, "a generic connector's whitespace-only pr variants fork the semanticBpmn (distinct run identity)");
  // CONVERGE target: `resolveConvergePr`/`parsePr` trim `pr` before use, so the padded and trimmed twins
  // drive the SAME dispatch and MUST collapse to one BPMN/digest.
  const cvgTight = await compileOk(mk("converge-merge", "owner/repo#1"));
  const cvgPadded = await compileOk(mk("converge-merge", "  owner/repo#1  "));
  assertEquals(cvgPadded.bpmn, cvgTight.bpmn, "a converge target's whitespace-only pr variants compile to identical BPMN (display trims the bound pr, matching the runtime parse)");
  assertEquals(digestInvisibleRawValues(mk("converge-merge", "  owner/repo#1  ")), digestInvisibleRawValues(mk("converge-merge", "owner/repo#1")), "no invisible token forks the two converge pr variants");
});

test("#778 a wait `poll` that NORMALISES to the runtime defaults compiles to byte-identical BPMN as an OMITTED poll — the display renders the CANONICAL effective policy (`normalizePoll`), not the authored fields, so a runtime-equivalent re-stage shares one digest instead of bypassing the idempotency fence (thread deliveryGraphCompiler.ts:1414)", async () => {
  const mk = (poll?: Record<string, unknown>): DeliveryGraph => ({
    name: "g",
    nodes: [{ id: "w", kind: "wait", wait: { kind: "pr", target: "owner/repo#42", match: { prState: "merged" }, ...(poll ? { poll } : {}) } }],
    edges: [],
  });
  const omitted = await compileOk(mk());
  // `everyMs:0` falls back to DEFAULT_EVERY_MS, `timeoutMs:0` to DEFAULT_TIMEOUT_MS, and an explicit
  // `backoff:"exponential"` IS the default — so this poll runs identically to an omitted one.
  const defaulted = await compileOk(mk({ everyMs: 0, timeoutMs: 0, backoff: "exponential" }));
  assertEquals(defaulted.bpmn, omitted.bpmn, "a poll normalising entirely to the defaults renders identically to an omitted poll (no `Poll:` line forks the digest)");

  // A NON-default poll still renders — the canonical effective (truncated/clamped) values, so two
  // authored encodings of the same effective budget still collapse, but a genuinely different budget
  // forks as it should.
  const fractional = await compileOk(mk({ everyMs: 60000.9, timeoutMs: 3600000 }));
  const whole = await compileOk(mk({ everyMs: 60000, timeoutMs: 3600000 }));
  assertEquals(fractional.bpmn, whole.bpmn, "a fractional everyMs truncates to the same effective value, so the two encodings share one digest");
  assert(whole.bpmn !== omitted.bpmn, "a genuinely non-default poll budget still renders (and forks) distinctly from an omitted poll");
});

test("#778 a wait `poll.backoff` differing ONLY in surrounding whitespace does not fork the digest — `normalizePoll` trims `backoff` like `parseProbe`, so a padded `\" exponential \"` (the default) renders no `Poll:` line and a padded `\" fixed \"` matches the trimmed `\"fixed\"` (thread deliveryGraphCompiler.ts:1414)", async () => {
  const mk = (backoff: string): DeliveryGraph =>
    JSON.parse(
      JSON.stringify({
        name: "g",
        nodes: [{ id: "w", kind: "wait", wait: { kind: "pr", target: "owner/repo#42", match: { prState: "merged" }, poll: { backoff } } }],
        edges: [],
      }),
    );
  const omitted: DeliveryGraph = { name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: "pr", target: "owner/repo#42", match: { prState: "merged" } } }], edges: [] };
  const omittedR = await compileOk(omitted);
  // A padded `" exponential "` IS the default backoff once trimmed, so it must render identically to an
  // omitted poll (no `Poll:` line) — an untrimmed compare would emit a spurious non-default line.
  const paddedDefault = await compileOk(mk(" exponential "));
  assertEquals(paddedDefault.bpmn, omittedR.bpmn, "a padded default backoff renders identically to an omitted poll");
  // A padded non-default `" fixed "` matches the trimmed `"fixed"` (same effective policy, one digest).
  const paddedFixed = await compileOk(mk(" fixed "));
  const tightFixed = await compileOk(mk("fixed"));
  assertEquals(paddedFixed.bpmn, tightFixed.bpmn, "a padded `\" fixed \"` backoff compiles byte-identically to the trimmed `\"fixed\"`");
  assert(tightFixed.bpmn !== omittedR.bpmn, "a genuinely non-default `fixed` backoff still renders (and forks) distinctly from an omitted poll");
});

test("#783 a connector bound-`pr` payload carrying a CREDENTIAL differing ONLY in surrounding whitespace FORKS the invisible-value set for a GENERIC connector — the payload is forwarded raw, so the padded and trimmed twins are DISTINCT run keys (thread deliveryGraphCompiler.ts:1376)", () => {
  // A credential-bearing `pr` makes the payload digest-INVISIBLE (redaction drops content), so the whole
  // payload is fingerprinted as the disambiguator. For a GENERIC (forward-declared) connector the worker
  // forwards `payload` UNCHANGED (no `resolveConvergePr`/`parsePr`), so a padded `pr` and its trimmed twin
  // are DIFFERENT runtime payloads and MUST get DIFFERENT run keys — trimming them here would collapse two
  // distinct dispatches into one key and let the keyless dispatch fence reuse the wrong payload (issue #783
  // review). Only a CONVERGE target trims `pr`, so only there do the twins collapse.
  const mk = (target: string, pr: string): DeliveryGraph => ({
    name: "g",
    nodes: [{ id: "c", kind: "connector", connector: { target, payload: { pr } } }],
    edges: [],
  });
  const genPadded = digestInvisibleRawValues(mk("slack:#releases", "  //user:pass@host  "));
  const genTight = digestInvisibleRawValues(mk("slack:#releases", "//user:pass@host"));
  assert(
    JSON.stringify(genPadded) !== JSON.stringify(genTight),
    "a generic connector's padded credential-bearing pr must FORK the run key from its trimmed twin (payload forwarded raw)",
  );
  assert(genPadded.some((t) => t.includes("connector.payload")), `the credential-bearing payload is fingerprinted: ${JSON.stringify(genPadded)}`);
  assert(genPadded.join("").includes("//user:pass@host  "), `the generic fingerprint carries the RAW untrimmed pr: ${JSON.stringify(genPadded)}`);
  // A CONVERGE target trims `pr` (runtime does too), so its padded/trimmed credential twins still collapse.
  const cvgPadded = digestInvisibleRawValues(mk("converge-merge", "  //user:pass@host  "));
  const cvgTight = digestInvisibleRawValues(mk("converge-merge", "//user:pass@host"));
  assertEquals(cvgPadded, cvgTight, "a converge target's padded credential-bearing pr must not fork the run key from its trimmed twin");
  assert(!cvgPadded.join("").includes("//user:pass@host  "), `the converge fingerprint carries the trimmed pr, not the padded raw: ${JSON.stringify(cvgPadded)}`);
});

test("#778 a github-check `match.conclusion` authored as the NUMBER 1 vs the STRING \"1\" does not fork the run key — `parseMatch` coerces every string field through `str().trim()`, so they are the SAME runtime probe; only num()-backed fields (`status`/`exitCode`) stay type-sensitive (thread deliveryGraphCompiler.ts:1251)", () => {
  // `matchValueTypeMismatch` flagged EVERY non-string value on a declared string field as a digest-invisible
  // fork, but `parseMatch` runs those fields through `str(v).trim()`, so `conclusion: 1` and `conclusion: "1"`
  // probe identically and render identically — flagging one forked the stable run key of equivalent graphs.
  // A JSON round-trip injects the runtime cross-type value the untyped ingress produces.
  const mkConclusion = (conclusion: string | number): DeliveryGraph =>
    JSON.parse(JSON.stringify({ name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: "github-check", target: "o/r@main", match: { conclusion } } }], edges: [] }));
  assertEquals(
    digestInvisibleRawValues(mkConclusion(1)),
    digestInvisibleRawValues(mkConclusion("1")),
    "a string-field match value coerces uniformly, so a number and its string twin share one run key",
  );
  // A num()-backed field STAYS type-sensitive: `status: 200` (probes 200) and `status: "200"` (coerces to
  // undefined = any-2xx) are runtime-DIFFERENT yet render identically, so they MUST still be disambiguated.
  const mkStatus = (status: string | number): DeliveryGraph =>
    JSON.parse(JSON.stringify({ name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: "http", target: "https://x/health", match: { status } } }], edges: [] }));
  assert(
    JSON.stringify(digestInvisibleRawValues(mkStatus(200))) !== JSON.stringify(digestInvisibleRawValues(mkStatus("200"))),
    "a numeric-field cross-type value stays a distinct run key (its runtime meaning genuinely differs)",
  );
  // But TWO non-number variants of a numeric field BOTH coerce to `undefined` (unset / any-2xx) — the
  // SAME runtime match — and display identically, so they must NOT fork the run key. Before the fix the
  // mismatch branch fingerprinted the RAW value, forking `" 200 "` from `"200"` and double-dispatching.
  assertEquals(
    digestInvisibleRawValues(mkStatus(" 200 ")),
    digestInvisibleRawValues(mkStatus("200")),
    "two non-number status variants coerce to the same unset match and must share one run key",
  );
});

test("#778 a REDACTED match field (`verifyCommand`) authored as the NUMBER 1 vs the STRING \"1\" does not fork the run key — its display is a constant `<redacted>`, so the fingerprint must use the SAME `str().trim()` runtime coercion (thread deliveryGraphCompiler.ts:1251, same class)", () => {
  const mk = (verifyCommand: string | number): DeliveryGraph =>
    JSON.parse(JSON.stringify({ name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: "capability", target: "@nanobpm/urban", match: { package: "@nanobpm/urban", capabilityRef: "#1", verifyCommand } } }], edges: [] }));
  assertEquals(
    digestInvisibleRawValues(mk(1)),
    digestInvisibleRawValues(mk("1")),
    "a redacted string field coerces uniformly, so a number and its string twin share one run key",
  );
});

test("#778 a NON-redacted `wait.match` string predicate (`capabilityRef`) differing ONLY in surrounding whitespace does not fork the run key — `parseMatch`/`describeProbeMatch` trim it before use, so the padded and trimmed twins are the SAME runtime probe and must share one staged run key (thread deliveryGraphCompiler.ts:1591)", () => {
  // Before the fix the non-redacted branch compared/fingerprinted the UNTRIMMED `String(v)`, so a
  // credential-bearing predicate padded with whitespace (`" //user:pass@host#1 "`) forked the stable run
  // key from its trimmed twin — letting a keyless re-stage double-dispatch an identical graph.
  const mk = (capabilityRef: string): DeliveryGraph =>
    JSON.parse(
      JSON.stringify({ name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: "capability", target: "@nanobpm/urban", match: { capabilityRef } } }], edges: [] }),
    );
  assertEquals(
    digestInvisibleRawValues(mk("  //user:pass@host#1  ")),
    digestInvisibleRawValues(mk("//user:pass@host#1")),
    "a padded non-redacted string predicate must not fork the run key from its trimmed twin",
  );
  // The credential is still fingerprinted (it IS digest-invisible after display redaction), just at its
  // trimmed value — so a genuinely different credential still forks.
  assert(
    JSON.stringify(digestInvisibleRawValues(mk("//user:pass@host#1"))) !== JSON.stringify(digestInvisibleRawValues(mk("//user:pass@host#2"))),
    "a genuinely different credential predicate still forks the run key",
  );
});

test("#778 nodeDisplay redacts a connector value whose URL is prefixed by an XML-invalid control char (strip-before-classify)", () => {
  // A control char (U+0001) that XML 1.0 forbids gets stripped by `escapeXml`/`stripXmlInvalidChars` at
  // render time. If classification/redaction ran on the RAW value, the anchored `^(scheme:)?//` check
  // would miss the URL (it starts with the control char), leaving the credential to surface once the
  // prefix is dropped. Stripping before classifying closes that bypass.
  const c = nodeDisplay({
    id: "n",
    kind: "connector",
    connector: { target: "\u0001//user:pass@hooks.example.com?token=abc123" },
  });
  assert(!c.documentation.includes("user:pass") && !c.documentation.includes("abc123"), "control-char-prefixed URL still has its credential stripped");
  assert(c.documentation.includes("***@hooks.example.com?***"), "control-char-prefixed connector target rendered redacted");
});

test("#778 nodeDisplay redacts a credential-bearing URL embedded in an agent/human prompt (in place, prose intact) — the raw prompt only reaches the runtime job input", () => {
  const agent = nodeDisplay({
    id: "impl",
    kind: "agent",
    agent: { jobType: "senior:feature", prompt: "Fetch https://user:pass@api.example.com/data?token=abc123 then open a PR. Ready?" },
  });
  assert(!agent.name.includes("user:pass") && !agent.name.includes("abc123"), "agent name drops the embedded URL credential");
  assert(!agent.documentation.includes("user:pass") && !agent.documentation.includes("abc123"), "agent doc drops the embedded URL credential");
  // The prose around the URL — including a legitimate trailing `?` — survives (redaction is in place,
  // NOT a truncation from the first `?` to end-of-string).
  assert(agent.documentation.includes("then open a PR. Ready?"), "prose after the URL (and a sentence `?`) is preserved");

  const human = nodeDisplay({ id: "otp", kind: "human", human: { prompt: "Publish using //deploy:s3cr3t@registry.example.com" } });
  assert(!human.name.includes("s3cr3t") && !human.documentation.includes("s3cr3t"), "human prompt drops the embedded credential");
});

test("#778 an XML-forbidden control INSIDE a credential-bearing URL cannot survive redaction in any display path (strip-before-redact)", async () => {
  // The control (`\x0B`, XML-1.0-forbidden) splits `redactString`'s `//user:pass@` / `//[^\s]+` match, so
  // redacting the RAW value would miss the userinfo; the renderer then strips the control, re-joining a
  // live credential. Every display path must sanitise BEFORE redacting. Cover the three that redact URLs.
  // (a) http wait probe → `redactString(stripXmlInvalidChars(target))`.
  const wait = nodeDisplay({ id: "w", kind: "wait", wait: { kind: "http", target: "//us\u000Ber:p4ss@api.example.com/health?token=abc123", match: { status: 200 } } });
  assert(!wait.documentation.includes("p4ss") && !wait.documentation.includes("abc123"), "http probe target drops the split credential");
  assert(!/[\u000B]/.test(wait.documentation), "no raw control char remains in the probe display");
  // (b) free-form agent prompt → `redactFreeText` (strip-before-tokenize).
  const agent = nodeDisplay({ id: "a", kind: "agent", agent: { jobType: "j", prompt: "curl //us\u000Ber:p4ss@api.example.com/d?token=abc123 then report" } });
  assert(!agent.documentation.includes("p4ss") && !agent.documentation.includes("abc123"), "agent prompt drops the split credential");
  // (c) end-to-end: the compiled BPMN never carries the reconstructed secret.
  const r = await compileOk({ name: "split-cred", nodes: [{ id: "w", kind: "wait", wait: { kind: "http", target: "//us\u000Ber:p4ss@api.example.com/health?token=abc123", match: { status: 200 } } }], edges: [] });
  assert(!r.bpmn.includes("p4ss") && !r.bpmn.includes("abc123"), "no split credential is reconstructed into the compiled BPMN");
});

test("#778 redactString consumes the query/fragment across an embedded line break (newline-safe)", () => {
  // `[?#].*$` cannot cross a `\n`, so a target whose query is followed by another line kept the token.
  const wait = nodeDisplay({ id: "w", kind: "wait", wait: { kind: "http", target: "https://host/api?token=s3cr3t\nX-Extra: leak", match: { status: 200 } } });
  assert(!wait.documentation.includes("s3cr3t"), "the token before the line break is redacted");
  assert(wait.documentation.includes("?***"), "the query is redacted through the line break");
});

test("#778 redactFreeText consumes a `//user:pass@` userinfo that embeds a raw line break (newline-safe)", () => {
  // A CR/LF smuggled INSIDE the userinfo stops the whitespace-delimited `//[^\s]+` token, so a plain
  // scan left `ss@host` visible in the display doc (XML preserves the break). The whole-string userinfo
  // re-scan must strip it while a space/tab still bounds ordinary prose.
  const agent = nodeDisplay({ id: "a", kind: "agent", agent: { jobType: "j", prompt: "deploy via //user:pa\nss@registry.example.com now" } });
  assert(!agent.documentation.includes("ss@registry") && !agent.documentation.includes("user:pa"), "the newline-split userinfo is redacted");
  assert(agent.documentation.includes("//***@"), "the userinfo collapses to the redaction marker");
  // Canonical alignment (#783 review — thread deliveryGraphCompiler.ts:1140): redaction now DERIVES from
  // the ONE canonical `redactEmbeddedCredential` (`//[^/?#]*@`), which classifies ANY `//<userinfo>@` span
  // as credential-bearing regardless of intervening words/spaces. So a prose `//b then email admin@…` is
  // also collapsed to `//***@corp.example` — the SAFE direction: the RAW prompt still reaches the runtime
  // job input unmodified, only the operator-visible display doc loses the ambiguous span. (This supersedes
  // the earlier bespoke belt's prose-survival carve-out, a second "what is a credential" impl that drifted.)
  const prose = nodeDisplay({ id: "b", kind: "agent", agent: { jobType: "j", prompt: "compare a//b then email admin@corp.example" } });
  assert(!prose.documentation.includes("admin@corp.example"), "a `//…@` span in prose is collapsed by the canonical redactor (safe direction)");
  assert(prose.documentation.includes("//***@corp.example"), "the `//…@` prose span collapses to the redaction marker");
});

test("#778 redactFreeText consumes a `//user:pass@` userinfo that embeds a raw TAB (tab-safe)", () => {
  // A TAB is a VALID XML character `stripXmlInvalidChars` does not remove, so the whitespace-delimited
  // `//[^\s]+` token splits `//user:pa\tss@host` before the `@`, leaking `ss@host` into the display doc
  // (XML preserves the TAB). The credential-shaped belt scan (`//…:…@`, space-bounded so it may cross the
  // tab inside the userinfo) strips the tab-split userinfo — and its `?token=…` tail (issue #778).
  const agent = nodeDisplay({ id: "a", kind: "agent", agent: { jobType: "j", prompt: "deploy via //user:pa\tss@registry.example.com/p?token=s3cr3t now" } });
  assert(!agent.documentation.includes("ss@registry") && !agent.documentation.includes("user:pa"), "the tab-split userinfo is redacted");
  assert(!agent.documentation.includes("s3cr3t"), "the query token is redacted");
  assert(agent.documentation.includes("//***@"), "the userinfo collapses to the redaction marker");
});

test("#778 redactFreeText: a credential span whose `?query` carries a literal `@` does NOT let the belt userinfo class cross the delimiter and leak the tail (thread deliveryGraphCompiler.ts:1183)", () => {
  // A `//user:secret pass@host?x=y@tail` span — the literal SPACE in the userinfo forces the belt (the
  // primary `//[^\s]+` token stops at the space, so the belt owns the whole span). An unbounded `[^/]*@`
  // belt userinfo class consumed the `?` marker (`…?x=y@` → `//***@`), so the follow-on query strip found
  // no `?` and left `tail` visible. Bounding the class before `?`/`#` keeps the `?` in place so the whole
  // `?query` (incl. the `@tail`) is redacted (issue #778 review).
  const out = redactFreeText("run //user:secret pass@host?x=y@tail now");
  assert(!out.includes("tail"), `the query tail past the @ must not leak: ${out}`);
  assert(!out.includes("secret") && !out.includes("x=y"), `userinfo + query both redacted: ${out}`);
  assert(out.includes("//***@"), `the userinfo collapses to //***@: ${out}`);
  assert(out.includes("?***"), `the query collapses to the marker: ${out}`);
});

test("#778 redactFreeText: prose AFTER a `?query`/`#fragment` split across a line break is CONSERVATIVELY redacted, not preserved (thread :1115 supersedes :1083)", () => {
  // A `?token=VALUE` whose VALUE rides across a newline (`?token=\nsecret`) is a SPLIT credential: the
  // far side of the break is the secret's continuation, indistinguishable from ordinary prose resuming
  // after the URL. Round-18 preserved that tail (suppressed advisory :1083); the higher-confidence
  // inline finding :1115 showed preservation leaks the split value, so the belt now redacts the whole
  // `?query`/`#fragment` tail through the span's space boundary — trailing continuation included. The RAW
  // prompt still reaches the runtime job input intact; only the operator-visible display doc loses the
  // ambiguous tail (issue #778 review).
  const out = redactFreeText("fetch //host/api?token=s3cr3t\nthen review the results please");
  assert(!out.includes("s3cr3t"), `the query token is redacted: ${out}`);
  assert(out.includes("?***"), `the query collapses to the marker: ${out}`);
  assert(!out.includes("then"), `the same-span continuation after the break is redacted away, not kept: ${out}`);
  // Prose beyond the span's SPACE boundary (a genuinely separate word) is untouched.
  assert(out.includes("review the results please"), `prose past the span boundary survives: ${out}`);
  // A `#fragment` split the same way is likewise redacted through the span.
  const frag = redactFreeText("open //host/p#sig=zzz\nand confirm the deploy");
  assert(!frag.includes("sig=zzz") && !frag.includes("and"), `fragment + in-span continuation redacted: ${frag}`);
  assert(frag.includes("confirm the deploy"), `prose past the span boundary survives: ${frag}`);
});

test("#783 redactFreeText: a break-spanning `//<word>@host` span IS redacted by the canonical redactor (safe direction, thread deliveryGraphCompiler.ts:1140)", () => {
  // Canonical alignment (#783 review): `redactEmbeddedCredential`'s `//[^/?#]*@` class spans the embedded
  // newline, so a `//comment\nowner@example.com` span is a `//<userinfo>@` shape and collapses to
  // `//***@example.com`. The earlier bespoke belt tried to distinguish "prose" from "credential" here — a
  // drifting SECOND classifier — and leaked the wrapped userinfo shape it misjudged. A `//…@` span is
  // UNAMBIGUOUSLY credential-shaped wherever it sits, so redacting it is the SAFE direction (the RAW prompt
  // still reaches the runtime job input; only the operator-visible display loses the span).
  const out = redactFreeText("Use //comment\nowner@example.com for context");
  assert(!out.includes("owner@example.com"), `a break-spanning //...@ span is collapsed by the canonical redactor: ${out}`);
  assert(out.includes("//***@example.com"), `the span collapses to the redaction marker: ${out}`);
  // A genuine `user:pass@` userinfo split across the same newline IS still redacted (and its query too).
  const cred = redactFreeText("Use //user:pass\nx@host/x?token=abc for context");
  assert(!cred.includes("token=abc") && !cred.includes("user:pass"), `a real split credential must be redacted: ${cred}`);
});

test("#778 redactFreeText consumes a `?query` split from its URL by a line break (query-across-break)", () => {
  // The whitespace-delimited `//[^\s]+` primary token STOPS at the break, so a `//host/?` followed by a
  // new-line `TOKEN=secret` left the secret visible in the XML-preserved display doc even though it is the
  // URL's query. The linear belt (space-bounded, so it crosses the break) redacts the whole `?…` tail
  // (issue #778 review — the credential-shaped-`@`-only belt regex was blind to a query with no userinfo).
  const out = redactFreeText("see //host/?\nTOKEN=secret now");
  assert(!out.includes("TOKEN=secret"), `a break-spanning query token must be redacted: ${out}`);
  assert(out.includes("?***"), `the query collapses to the redaction marker: ${out}`);
  // A bare `#fragment` split the same way is likewise redacted.
  const frag = redactFreeText("open //host/#\nsig=zzz please");
  assert(!frag.includes("sig=zzz"), `a break-spanning fragment must be redacted: ${frag}`);
});

test("#783 redactFreeText: a PASSWORDLESS `//<userinfo>@host` bearer wrapped across a whitespace break before its `@` is redacted, AND a break-spanning prose email `//comment\\nowner@…` is ALSO collapsed by the canonical redactor (safe direction, #783 review — thread deliveryGraphCompiler.ts:1140/:1460)", () => {
  // The canonical `redactEmbeddedCredential` (`//[^/?#]*@`) spans the embedded break, so BOTH a colon-less
  // wrapped bearer (`//token\n@host`) and a prose email after a `//comment` reference (`//comment\nowner@…`)
  // are `//<userinfo>@` shapes that collapse to `//***@`. The earlier bespoke belt tried to keep the prose
  // email — a drifting second classifier that mislabelled some real credentials — so we now redact any
  // `//…@` span uniformly (safe direction: RAW prompt still reaches runtime, only the display loses it).
  const out = redactFreeText("use //token\n@host please");
  assert(!out.includes("//token") && !out.includes("token\n@"), `a wrapped passwordless userinfo must be redacted: ${JSON.stringify(out)}`);
  assert(out.includes("//***@"), `the userinfo collapses to the redaction marker: ${JSON.stringify(out)}`);
  // A TAB-wrapped passwordless userinfo is likewise caught.
  const tab = redactFreeText("use //token\t@host please");
  assert(!tab.includes("//token"), `a tab-wrapped passwordless userinfo must be redacted: ${JSON.stringify(tab)}`);
  // A break-spanning prose email is now ALSO collapsed (canonical alignment, no prose carve-out).
  const prose = redactFreeText("Use //comment\nowner@example.com for context");
  assert(!prose.includes("owner@example.com"), `a //...@ prose span is collapsed by the canonical redactor: ${prose}`);
  assert(prose.includes("//***@example.com"), "the prose span collapses to the redaction marker");
});

test("#778 redactFreeText: a `//user:pass@ss@host` userinfo with MULTIPLE raw `@` collapses the WHOLE authority credential, not just the prefix (multi-@ suffix-leak — thread deliveryGraphCompiler.ts:1056)", () => {
  // The belt's `redactCredentialSpan` rewrite regex stopped at the FIRST `@`, so an embedded
  // `//user:pass@ss@host` in prose left `ss@host` — the userinfo suffix — visible in the display doc.
  // The class is now `[^/]` so the span reaches the LAST `@` before the path and the whole credential
  // authority collapses to `//***@`.
  const out = redactFreeText("clone //user:pass@ss@host/repo now");
  assert(!out.includes("ss@host"), `the multi-@ userinfo suffix must not leak: ${JSON.stringify(out)}`);
  assert(!out.includes("user:pass"), "the userinfo prefix is redacted");
  assert(out.includes("//***@host"), `the whole authority credential collapses to the marker: ${JSON.stringify(out)}`);
});

test("#778 redactFreeText is linear on an adversarial `//…:…` prompt (no catastrophic backtracking)", () => {
  // The old `/\/\/[^ @]*:[^ @]*@[^ ]*/g` belt regex backtracked quadratically on a long run of `//…:…`
  // segments that never reach an `@`. The linear span scanner walks each `//`-run once, so a 20 000-char
  // adversarial prompt completes near-instantly. Guard the class with a generous wall-clock bound.
  const adversarial = `deploy ${"//a:".repeat(5000)} then done`;
  const t0 = Date.now();
  const out = redactFreeText(adversarial);
  assert(Date.now() - t0 < 1000, "redactFreeText must not exhibit catastrophic backtracking");
  // A run with no `@`, no `?`, no `#` is not credential-shaped, so it is left intact (not over-redacted).
  assert(out.includes("//a:"), "a non-credential `//…:` run is not redacted");
});

test("#778 redactFreeText consumes a `//user:secret pass@host` userinfo split by a literal SPACE (space-safe belt)", () => {
  // The SPACE that bounds a belt span also cuts a `user:secret pass@host` userinfo carrying a literal
  // space BEFORE its `@`, so the span (`//user:secret`) has a `:` but no `@` and escaped redaction —
  // leaking `user:secret` into the display doc. The belt now looks PAST the space for the userinfo `@`
  // before any URL/line boundary and extends the span through it (issue #778 review — thread
  // deliveryGraphCompiler.ts:1080).
  const agent = nodeDisplay({ id: "a", kind: "agent", agent: { jobType: "j", prompt: "deploy via //user:secret pass@registry.example.com/p?token=s3cr3t now" } });
  assert(!agent.documentation.includes("user:secret") && !agent.documentation.includes("secret pass"), `the space-split userinfo is redacted: ${agent.documentation}`);
  assert(!agent.documentation.includes("s3cr3t"), "the query token is redacted");
  assert(agent.documentation.includes("//***@"), "the userinfo collapses to the redaction marker");
  // A `//foo:bar` prose run with NO reachable `@` (the space-bounded lookahead hits end-of-prose, not an
  // `@`) is NOT over-redacted.
  const prose = nodeDisplay({ id: "b", kind: "agent", agent: { jobType: "j", prompt: "ratio //foo:bar then continue" } });
  assert(prose.documentation.includes("//foo:bar"), `a colon run with no reachable @ survives: ${prose.documentation}`);
  assert(!prose.documentation.includes("//***@"), `no credential is fabricated from a bare colon run: ${prose.documentation}`);
  // A `//user:pass` prefix whose lookahead hits a `/` boundary (a new path segment) before any `@` is not
  // extended — the colon run is left intact rather than collapsed to a phantom `//***@`.
  const bounded = nodeDisplay({ id: "c", kind: "agent", agent: { jobType: "j", prompt: "cmp //user:pass /next then done" } });
  assert(bounded.documentation.includes("//user:pass"), `a '/'-bounded lookahead leaves the colon run intact: ${bounded.documentation}`);
  assert(!bounded.documentation.includes("//***@"), `a '/'-bounded lookahead does not fabricate a credential: ${bounded.documentation}`);
});

test("#783 redactFreeText: a colon-less bearer `//<userinfo>@host` split from its `@host` by a SPACE or a WORD is redacted, AND a spaced prose email `//comment owner@…` is ALSO collapsed (canonical alignment, #783 review — thread deliveryGraphCompiler.ts:1140/:1108)", () => {
  // The canonical `redactEmbeddedCredential` (`//[^/?#]*@`) spans intervening spaces AND words up to the
  // `@`, so `//token @host`, `//token part@host` (WORD between), and even a spaced prose email
  // `//comment owner@example.com` are all `//<userinfo>@` shapes that collapse to `//***@`. The earlier
  // bespoke belt's "bridge only across whitespace, keep the WORD-separated form as prose" carve-out was a
  // drifting second classifier that leaked `//token part@host`; deriving from the ONE canonical redactor
  // fixes the leak and redacts any `//…@` span uniformly (safe direction).
  const out = redactFreeText("use //token @host please");
  assert(!out.includes("//token ") && out.includes("//***@host"), `a space-split passwordless userinfo must be redacted: ${JSON.stringify(out)}`);
  const multi = redactFreeText("use //token  @host please");
  assert(!multi.includes("//token ") && multi.includes("//***@host"), `a multi-space bridge must redact: ${JSON.stringify(multi)}`);
  // A WORD between the userinfo and its `@host` (the leak this review fixed) is now redacted too.
  const word = redactFreeText("publish //token part@host");
  assert(!word.includes("token part@") && !word.includes("//token part"), `a WORD-split bearer must not leak: ${JSON.stringify(word)}`);
  assert(word.includes("//***@host"), `the WORD-split userinfo collapses to the marker: ${JSON.stringify(word)}`);
  // A spaced prose email is now ALSO collapsed (canonical alignment, no prose carve-out).
  const prose = redactFreeText("Use //comment owner@example.com for context");
  assert(!prose.includes("owner@example.com"), `a //...@ prose span is collapsed by the canonical redactor: ${prose}`);
  assert(prose.includes("//***@example.com"), "the prose span collapses to the redaction marker");
});

test("#778 wait.target digest fingerprint is TRIMMED so a whitespace-only variant shares one staged run key (all kinds)", () => {
  // `parseProbe` trims `target` for every kind before the worker keys on it, so ` run-task ` and
  // `run-task` are the SAME runtime probe. A `command` probe's display is a constant `<redacted>`, so
  // the untrimmed raw was the sole digest disambiguator — forking the staged run key on pure whitespace
  // and bypassing the idempotency fence. The fingerprint is now `target.trim()` (issue #778 review —
  // thread deliveryGraphCompiler.ts:1372).
  const mk = (target: string): DeliveryGraph => ({ nodes: [{ id: "w", kind: "wait", wait: { kind: "command", target } }], edges: [] });
  const padded = digestInvisibleRawValues(mk("  run-task  ")).filter((t) => t.includes("wait.target"));
  const tight = digestInvisibleRawValues(mk("run-task")).filter((t) => t.includes("wait.target"));
  assertEquals(padded, tight);
  assert(tight.length === 1 && tight[0].endsWith("run-task"), `the fingerprint is the trimmed target: ${tight[0]}`);
});

test("#778 agent.jobType validation error quotes the offending value with JSON.stringify (control-char-safe)", async () => {
  // A jobType carrying a raw control char (here a TAB) was interpolated between literal double quotes in
  // the error message, so the control survived verbatim into the rendered error. `JSON.stringify` escapes
  // it (and matches every other jobType/emit error in the validator) (issue #778 review).
  const errors = await compileFail({ nodes: [{ id: "n", kind: "agent", agent: { jobType: "bad\ttype" } }], edges: [] });
  const msg = errors.map((e) => e.message).join("\n");
  assert(msg.includes('"bad\\ttype"'), `the error quotes the value via JSON.stringify: ${msg}`);
  assert(!msg.includes("bad\ttype"), "the raw TAB does not survive into the error message");
});

test("#778 nodeDisplay surfaces a wait probe's credentialEnv key NAME so a credential-differing graph gets a DISTINCT digest (not a collision)", () => {
  // `credentialEnv` names a validated env-contract KEY (never a secret) but selects which credential a
  // probe uses at runtime; omitting it from the display let two otherwise-identical graphs collapse to
  // one content-address. Surfacing the key name makes the digest faithful.
  const withCred = nodeDisplay({ id: "w", kind: "wait", wait: { kind: "http", target: "https://api.example.com/health", credentialEnv: "PROD_API_TOKEN", match: { status: 200 } } });
  const otherCred = nodeDisplay({ id: "w", kind: "wait", wait: { kind: "http", target: "https://api.example.com/health", credentialEnv: "STAGING_API_TOKEN", match: { status: 200 } } });
  const noCred = nodeDisplay({ id: "w", kind: "wait", wait: { kind: "http", target: "https://api.example.com/health", match: { status: 200 } } });
  assert(withCred.documentation.includes("Credential env: PROD_API_TOKEN"), "the env-key name is surfaced in the display doc");
  assert(withCred.documentation !== otherCred.documentation, "two graphs differing only in credentialEnv render distinctly (distinct digest)");
  assert(withCred.documentation !== noCred.documentation, "presence of credentialEnv changes the display (distinct digest)");
});


test("#778 firstLine falls back to the job type / decision label when a prompt is only XML-forbidden control chars", () => {
  // A prompt of only `\x01` would otherwise be selected and render as a blank ` · <id>` label. firstLine
  // now skips a line whose SANITISED content is empty, so the fallback (`jobType` / `Human decision`) wins.
  const agent = nodeDisplay({ id: "n", kind: "agent", agent: { jobType: "senior:build", prompt: "\u0001\u0007" } });
  assert(agent.name.startsWith("senior:build · "), "an all-control-char prompt falls back to the job type label");
  const human = nodeDisplay({ id: "h", kind: "human", human: { prompt: "\u0001" } });
  assert(human.name.startsWith("Human decision · "), "an all-control-char human prompt falls back to `Human decision`");
});

test("#778 the wait + human inner tasks carry the descriptive display name (not the bare id)", async () => {
  const graph = {
    name: "inner names",
    nodes: [
      { id: "gate", kind: "wait", wait: { kind: "pr", target: "owner/repo#42", match: { prState: "merged" } } },
      { id: "otp", kind: "human", human: { prompt: "Run the manual OTP publish" } },
    ],
    edges: [{ from: "gate", to: "otp" }],
  };
  const r = await compileOk(graph);
  const waitEl = elementForNode(r.bpmn, "gate");
  // The wait's probe call (issue #1812: a callActivity into the shared wait-probe cell) uses the
  // descriptive display name.
  assert(r.bpmn.includes(`<bpmn:callActivity id="${waitEl}_probeLoop" name="Probe readiness: Wait: pr owner/repo#42 · gate">`), "probe call uses the display name");
  // The old bare `...: <id>` inner names are gone.
  assert(!r.bpmn.includes('name="Probe readiness: gate"'), "no bare probe id name remains");
  // The human user task uses the descriptive display name too.
  const humanEl = `${humanTaskSubEl(r.bpmn)}_humanCell`;
  assert(r.bpmn.includes(`<bpmn:callActivity id="${humanEl}" name="Delivery: human step — Run the manual OTP publish · otp">`), "the human cell call uses the display name");
  assert(!r.bpmn.includes('name="Delivery: human step — otp"'), "no bare human id name remains");
});

test("#778 nodeDisplay redacts a capability probe's verifyCommand (arbitrary shell) in name + documentation", () => {
  const cap = nodeDisplay({
    id: "g",
    kind: "wait",
    wait: {
      kind: "capability",
      target: "github-releases:owner/repo",
      match: { package: "@scope/pkg", capabilityRef: "owner/repo#7", verifyCommand: "curl -H \"Authorization: Bearer $SECRET\" x" },
    },
  });
  assert(cap.documentation.includes("verifyCommand=<redacted>"), "verifyCommand is redacted in the doc");
  assert(!cap.documentation.includes("$SECRET"), "the raw shell command never reaches the doc");
  // Non-secret match fields stay verbatim.
  assert(cap.documentation.includes("package=@scope/pkg"), "structured match fields stay verbatim");
});

test("#778 the mermaid diagram reuses the descriptive nodeDisplay name (not the bare `kind: id`)", async () => {
  const r = await compileOk(RELEASE_RUNBOOK);
  // One display source: the diagram box carries the same descriptive label the BPMN uses.
  assert(r.diagram.includes("Wait: pr owner/repo#42 · watch-b"), "wait box uses the descriptive display name");
  assert(!/"wait: watch-b"/i.test(r.diagram), "no bare `kind: id` box label remains");
});

test("#778 a bounded node's escalation task carries the descriptive display name (nodeId kept for correlation)", async () => {
  const graph = {
    name: "escalation names",
    nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "Implement the widget" } }],
    edges: [],
  };
  const r = await compileOk(graph);
  const esc = escBlockForNode(r.bpmn, "impl");
  assert(esc.includes('name="Escalate: Implement the widget · impl"'), "escalation task uses the descriptive display name");
  assert(!esc.includes('name="Escalate: impl"'), "no bare-id escalation name remains");
  // nodeId is still threaded for runtime correlation.
  assert(esc.includes('target="nodeId"'), "nodeId is retained as an input for correlation");
});

test("#778 XML-1.0-forbidden control characters are stripped from user-authored display strings", () => {
  const display = nodeDisplay({ id: "n", kind: "agent", agent: { jobType: "j", prompt: "do\u0001 the\u0007 thing" } });
  // `redactFreeText` (the display path for agent/human prompts) strips XML-1.0-forbidden control chars
  // BEFORE tokenizing, so the name carries the SANITISED text — never a raw control char (which would
  // make layoutBpmn/deploy reject the model, and could otherwise reconstruct a split-redaction secret).
  assert(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(display.name), "nodeDisplay emits no raw control char");
  assert(display.name.includes("do the thing"), "the sanitised prompt text is preserved as the label");
});

test("#778 the compiled BPMN never emits an XML-1.0-forbidden control character", async () => {
  const graph = {
    name: "control\u0001 chars",
    nodes: [{ id: "n", kind: "agent", agent: { jobType: "j", prompt: "line one\u0007 with a bell\u0000 and null" } }],
    edges: [],
  };
  const r = await compileOk(graph);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting the sanitiser removed them.
  assert(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(r.bpmn), "no forbidden control char survives into the compiled BPMN");
});

test("#778 nodeDisplay redacts free-form probe match fields (bodyIncludes/stdoutIncludes) that can carry response tokens", () => {
  const http = nodeDisplay({
    id: "g",
    kind: "wait",
    wait: { kind: "http", target: "https://api.example.com/health", match: { status: 200, bodyIncludes: "session=SUPER_SECRET_TOKEN" } },
  });
  assert(http.documentation.includes("bodyIncludes=<redacted>"), "bodyIncludes is redacted");
  assert(!http.documentation.includes("SUPER_SECRET_TOKEN"), "the raw body substring never reaches the doc");
  assert(http.documentation.includes("status=200"), "structured match fields stay verbatim");

  const cmd = nodeDisplay({
    id: "c",
    kind: "wait",
    wait: { kind: "command", target: "check.sh", match: { exitCode: 1, stdoutIncludes: "apikey=SUPER_SECRET_STDOUT" } },
  });
  assert(cmd.documentation.includes("stdoutIncludes=<redacted>"), "stdoutIncludes is redacted");
  assert(!cmd.documentation.includes("SUPER_SECRET_STDOUT"), "the raw stdout substring never reaches the doc");
  assert(cmd.documentation.includes("exitCode=1"), "structured match fields stay verbatim");
});

test("#778 describeProbeMatch DROPS an undeclared `wait.match` key so a text-ingress graph cannot leak a secret through an attacker-named field (thread :1121)", async () => {
  // `validateDeliveryGraph` does NOT reject an unknown extra `wait.match` key, so a graph submitted as
  // text can smuggle an attacker-named field whose value the display would otherwise render VERBATIM
  // (an unknown key bypasses `REDACTED_MATCH_FIELDS`). Only the declared `ProbeMatch` fields are shown.
  const graph = {
    name: "g",
    nodes: [
      {
        id: "w",
        kind: "wait",
        wait: { kind: "command", target: "check.sh", match: { exitCode: 1, "x-smuggled": "LEAK_SECRET_VALUE" } },
      },
    ],
    edges: [],
  };
  const r = await compileOk(graph);
  assert(!r.bpmn.includes("LEAK_SECRET_VALUE"), "an undeclared match key's value never reaches the compiled documentation");
  assert(!r.bpmn.includes("x-smuggled"), "the undeclared match key itself is dropped from the display");
  assert(r.bpmn.includes("exitCode=1"), "a declared match field still renders verbatim");
});

test("#778 redactProbeTargetForDisplay redacts a command-like probe kind smuggled behind an XML-invalid control char (thread :78)", async () => {
  // `validateDeliveryGraph` only requires a non-empty `wait.kind`, so `kind: "command\x01"` compiles.
  // The raw kind is not `=== "command"`, so before the fix its arbitrary shell target took the URL-only
  // `redactConnectorValue` display path and leaked into the staged BPMN documentation. It must be
  // recognised as a command (the control char sanitises away) and its target shown only as `<redacted>`.
  const display = nodeDisplay({
    id: "g",
    kind: "wait",
    wait: { kind: "command\u0001", target: "curl -H 'Authorization: Bearer sk-SUPER_SECRET'", poll: { everyMs: 1000 } },
  });
  assert(!display.documentation.includes("sk-SUPER_SECRET"), "a command-like kind's shell target never reaches the doc");
  assert(display.documentation.includes("Target: <redacted>"), "a control-char-smuggled command kind is redacted");

  // An entirely unrecognised (malformed) kind also redacts its target rather than leaking it verbatim.
  const unknown = nodeDisplay({
    id: "h",
    kind: "wait",
    wait: { kind: "cmd", target: "run --token=SUPER_SECRET_UNKNOWN", poll: { everyMs: 1000 } },
  });
  assert(!unknown.documentation.includes("SUPER_SECRET_UNKNOWN"), "an unrecognised kind's target never reaches the doc");
  assert(unknown.documentation.includes("Target: <redacted>"), "an unrecognised probe kind is redacted");

  // A genuine structured kind still shows its (credential-free) target verbatim — no over-redaction.
  const pr = nodeDisplay({ id: "p", kind: "wait", wait: { kind: "pr", target: "o/r#42", poll: { everyMs: 1000 } } });
  assert(pr.documentation.includes("Target: o/r#42"), "a structured probe kind still shows its target");
});

test("#778 redactProbeTargetForDisplay redacts a STRUCTURED kind smuggled behind an XML-invalid control char (`pr\\x01`) — the runtime rejects the raw kind, so its arbitrary target must not take the verbatim structured-target path (thread :81)", async () => {
  // `validateDeliveryGraph` only requires a non-empty `wait.kind` (the probe-kind ENUM is owned by
  // `readiness.ts`, not re-enforced at the graph boundary), so `kind: "pr\x01"` compiles. At runtime
  // `parseProbe` keys on `str(raw.kind).trim()` = `"pr\x01"`, which is NOT a known probe kind, so it is
  // REJECTED and never runs. The display must classify on that SAME trimmed-raw kind: before the fix it
  // XML-stripped the kind first (`"pr\x01"` → `"pr"`), took the structured `redactConnectorValue` path,
  // and leaked a non-URL secret-bearing target verbatim into the staged BPMN documentation.
  const smuggled = nodeDisplay({
    id: "g",
    kind: "wait",
    wait: { kind: "pr\u0001", target: "run --token=SUPER_SECRET_PR_SMUGGLE", poll: { everyMs: 1000 } },
  });
  assert(
    !smuggled.documentation.includes("SUPER_SECRET_PR_SMUGGLE"),
    "a control-char-smuggled structured kind's target must never reach the doc",
  );
  assert(smuggled.documentation.includes("Target: <redacted>"), "a control-char-smuggled structured kind is redacted");

  // A genuine `pr` kind still shows its structured (credential-free) target verbatim — no over-redaction.
  const pr = nodeDisplay({ id: "p", kind: "wait", wait: { kind: "pr", target: "o/r#42", poll: { everyMs: 1000 } } });
  assert(pr.documentation.includes("Target: o/r#42"), "a genuine structured probe kind still shows its target");
});

test("#778 describeProbeMatch drops an authored match value equal to its kind's runtime default so an equivalent graph does not fork the digest (thread :1267)", async () => {
  // `matchPr`/`matchEpic`/`matchGithubCheck`/`matchCommand` default `prState`/`epicState`/`conclusion`/
  // `exitCode` to `merged`/`merged`/`success`/`0`, so authoring that value is IDENTICAL to omitting it.
  // Rendering it would fork `semanticBpmn`/the digest from the omitted-equivalent graph → a double
  // dispatch. The explicit-default and the omitted graph must compile to the SAME `semanticBpmn`.
  const cases: { kind: string; target: string; field: string; def: string | number; nonDefault: string }[] = [
    { kind: "pr", target: "o/r#1", field: "prState", def: "merged", nonDefault: "open" },
    { kind: "epic", target: "o/r#1", field: "epicState", def: "merged", nonDefault: "settled" },
    { kind: "github-check", target: "o/r@main", field: "conclusion", def: "success", nonDefault: "neutral" },
    { kind: "command", target: "check.sh", field: "exitCode", def: 0, nonDefault: "7" },
  ];
  for (const c of cases) {
    const withDefault = { name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: c.kind, target: c.target, match: { [c.field]: c.def }, poll: { everyMs: 1000 } } }], edges: [] };
    const omitted = { name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: c.kind, target: c.target, poll: { everyMs: 1000 } } }], edges: [] };
    const a = await compileOk(withDefault);
    const b = await compileOk(omitted);
    assertEquals(a.semanticBpmn, b.semanticBpmn, `${c.kind}: an authored default \`${c.field}\` must render identically to omitting it`);
    assert(!a.bpmn.includes(`${c.field}=`), `${c.kind}: the defaulted \`${c.field}\` is dropped from the doc`);
    // A NON-default value still renders (and forks the digest) — the drop is default-only.
    const nonDef = c.field === "exitCode"
      ? { name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: c.kind, target: c.target, match: { [c.field]: Number(c.nonDefault) }, poll: { everyMs: 1000 } } }], edges: [] }
      : { name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: c.kind, target: c.target, match: { [c.field]: c.nonDefault }, poll: { everyMs: 1000 } } }], edges: [] };
    const n = await compileOk(nonDef);
    assert(n.bpmn.includes(`${c.field}=${c.nonDefault}`), `${c.kind}: a non-default \`${c.field}\` still renders`);
    assert(n.semanticBpmn !== b.semanticBpmn, `${c.kind}: a non-default \`${c.field}\` genuinely forks the digest`);
  }
});

test("#778 describeProbeMatch drops an authored match string predicate whose runtime-normalized (trimmed) value is EMPTY so an equivalent graph does not fork the digest — `parseMatch` coerces `\"\"`/`\"   \"` to `undefined` (omitted), so rendering it would fork `semanticBpmn`/the run key from the omitted-equivalent graph → a double dispatch (thread deliveryGraphCompiler.ts:1254)", async () => {
  // A blank/whitespace string predicate is runtime-equivalent to OMITTING it: `parseMatch`
  // (`app/readiness.ts`) normalizes every string field with `str(v).trim() || undefined`. Both a REDACTED
  // field (`bodyIncludes` → rendered `<redacted>`) and a plain field (`capabilityRef` → rendered raw) must
  // collapse to the omitted graph.
  const cases: { kind: string; target: string; field: string; nonEmpty: string }[] = [
    { kind: "http", target: "https://api.example.com/health", field: "bodyIncludes", nonEmpty: "ok" },
    { kind: "capability", target: "@nanobpm/urban", field: "capabilityRef", nonEmpty: "cap:x" },
  ];
  for (const c of cases) {
    const blank = { name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: c.kind, target: c.target, match: { [c.field]: "   " }, poll: { everyMs: 1000 } } }], edges: [] };
    const omitted = { name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: c.kind, target: c.target, poll: { everyMs: 1000 } } }], edges: [] };
    const a = await compileOk(blank);
    const b = await compileOk(omitted);
    assertEquals(a.semanticBpmn, b.semanticBpmn, `${c.kind}: a whitespace-only \`${c.field}\` must render identically to omitting it`);
    assert(!a.bpmn.includes(`${c.field}=`), `${c.kind}: a blank \`${c.field}\` is dropped from the doc`);
    // A NON-empty value still renders (and forks the digest) — the drop is empty-only.
    const nonEmpty = { name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: c.kind, target: c.target, match: { [c.field]: c.nonEmpty }, poll: { everyMs: 1000 } } }], edges: [] };
    const n = await compileOk(nonEmpty);
    assert(n.semanticBpmn !== b.semanticBpmn, `${c.kind}: a non-empty \`${c.field}\` genuinely forks the digest`);
  }
  // Direct unit-level assertion on the display, independent of the compile pipeline: a blank redacted
  // predicate must NOT surface a `<redacted>` marker (it is omitted, not present-but-hidden).
  const disp = nodeDisplay({ id: "w", kind: "wait", wait: { kind: "http", target: "https://api.example.com/health", match: { status: 200, bodyIncludes: "   " } } });
  assert(!disp.documentation.includes("bodyIncludes"), "nodeDisplay drops a whitespace-only redacted predicate rather than rendering `bodyIncludes=<redacted>`");
});

test("#778 nodeDisplay drops an explicit `onTimeout: escalate` (the effective default) so it renders identically to omitting it and does not fork the digest (thread :1398)", async () => {
  // `parseProbe` defaults an omitted `onTimeout` to `escalate` and `waitBodyLines` only changes topology
  // for `continue`, so an EXPLICIT `escalate` is behaviourally identical to omitting it. Rendering the
  // line only for the explicit form would fork `semanticBpmn`/the digest from the omitted-equivalent
  // graph → a double dispatch. Explicit-default and omitted must compile to the SAME `semanticBpmn`.
  const explicit = { name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: "pr", target: "o/r#1", match: { prState: "merged" }, onTimeout: "escalate", poll: { everyMs: 1000 } } }], edges: [] };
  const omitted = { name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: "pr", target: "o/r#1", match: { prState: "merged" }, poll: { everyMs: 1000 } } }], edges: [] };
  const a = await compileOk(explicit);
  const b = await compileOk(omitted);
  assertEquals(a.semanticBpmn, b.semanticBpmn, "an explicit `onTimeout: escalate` must render identically to omitting it");
  assert(!a.bpmn.includes("On timeout:"), "the defaulted `escalate` is dropped from the doc");
  // A NON-default `continue` still renders (and forks the digest) — the drop is default-only.
  const cont = { name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: "pr", target: "o/r#1", match: { prState: "merged" }, onTimeout: "continue", poll: { everyMs: 1000 } } }], edges: [] };
  const n = await compileOk(cont);
  assert(n.bpmn.includes("On timeout: continue"), "a non-default `continue` still renders");
  assert(n.semanticBpmn !== b.semanticBpmn, "a non-default `continue` genuinely forks the digest");
  // Directly assert the display too (unit-level, independent of the compile pipeline).
  assert(
    !nodeDisplay({ id: "w", kind: "wait", wait: { kind: "pr", target: "o/r#1", match: { prState: "merged" }, onTimeout: "escalate" } }).documentation.includes("On timeout:"),
    "nodeDisplay drops an explicit-default onTimeout",
  );
  assert(
    nodeDisplay({ id: "w", kind: "wait", wait: { kind: "pr", target: "o/r#1", match: { prState: "merged" }, onTimeout: "continue" } }).documentation.includes("On timeout: continue"),
    "nodeDisplay keeps a non-default onTimeout",
  );
});


test("#778 digestInvisibleRawValues fingerprints an XML-invalid `agent`/`connector` timeout so two runtime-different graphs do not collide (thread :1251)", () => {
  // The node `timeout` is displayed as `trimmedOrEmpty(timeout)` then XML-sanitised at serialisation, but
  // the RAW value drives the runtime SLA — so `PT1H` and `PT1H\x01` share a digest while the runtime SLA
  // differs (an invalid duration silently falls back to the run default). The raw must be fingerprinted.
  const clean = { name: "g", nodes: [{ id: "a", kind: "agent", agent: { jobType: "j", prompt: "p", timeout: "PT1H" } }], edges: [] };
  const dirty = { name: "g", nodes: [{ id: "a", kind: "agent", agent: { jobType: "j", prompt: "p", timeout: "PT1H\x01" } }], edges: [] };
  const invisible = digestInvisibleRawValues(dirty);
  assert(invisible.some((e) => e.includes("agent.timeout")), "an XML-invalid agent timeout is flagged digest-invisible");
  // The clean timeout is fully digest-visible → not flagged.
  assert(!digestInvisibleRawValues(clean).some((e) => e.includes("agent.timeout")), "a clean timeout is not spuriously flagged");
  // Same for a connector timeout.
  const dirtyConn = { name: "g", nodes: [{ id: "c", kind: "connector", connector: { target: "converge-merge", timeout: "PT2H\x01" } }], edges: [] };
  assert(digestInvisibleRawValues(dirtyConn).some((e) => e.includes("connector.timeout")), "an XML-invalid connector timeout is flagged digest-invisible");
});

test("#778 digestInvisibleRawValues collapses a whitespace-only timeout variant (`PT1H` vs `PT1H `) so it does not spuriously fork the run-key (thread :1307)", () => {
  // `isoDuration` TRIMS the timeout before it becomes the runtime `nodeTimeout`, and the display doc shows
  // `trimmedOrEmpty(timeout)` — so `PT1H` and `PT1H ` have the SAME semantic BPMN/digest AND the same SLA.
  // Fingerprinting the RAW string forked them (one pushed `"PT1H "`, the other nothing), so a
  // whitespace-only re-stage got a different run key and launched a second run. Fingerprinting the
  // NORMALISED value collapses them (issue #778 review).
  const canon = { name: "g", nodes: [{ id: "a", kind: "agent", agent: { jobType: "j", timeout: "PT1H" } }], edges: [] };
  const trailingWs = { name: "g", nodes: [{ id: "a", kind: "agent", agent: { jobType: "j", timeout: "PT1H " } }], edges: [] };
  assertEquals(
    JSON.stringify(digestInvisibleRawValues(canon)),
    JSON.stringify(digestInvisibleRawValues(trailingWs)),
    "a trailing-whitespace timeout produces the identical fingerprint set (no spurious fork)",
  );
  assert(!digestInvisibleRawValues(canon).some((e) => e.includes("agent.timeout")), "a valid canonical timeout is not fingerprinted at all");
  // A genuinely-invalid duration DOES still fork from a valid one — it falls back to a different SLA.
  const invalid = { name: "g", nodes: [{ id: "a", kind: "agent", agent: { jobType: "j", timeout: "PT1H\x01" } }], edges: [] };
  assert(
    JSON.stringify(digestInvisibleRawValues(invalid)) !== JSON.stringify(digestInvisibleRawValues(canon)),
    "an invalid timeout (distinct runtime SLA) is still disambiguated from a valid one",
  );
});

test("#778 digestInvisibleRawValues collapses a CASE-only timeout variant (`pt1h` vs `PT1H`) — the runtime ISO-normalises BOTH, so it must not spuriously fork the run-key (thread :1331)", () => {
  // `isoDuration` upper-cases a valid timeout before it becomes the runtime `nodeTimeout`, so `pt1h` and
  // `PT1H` drive the IDENTICAL runtime SLA and identical semantic BPMN. The fix normalises BOTH the raw
  // fingerprint AND the digest-visible display value; without normalising the display side, `pt1h` (digest
  // sees `pt1h`, runtime canonicalises to `PT1H`) was falsely flagged digest-invisible, forcing an
  // idempotency key and double-launching a graph the runtime treats identically.
  const lower = { name: "g", nodes: [{ id: "a", kind: "agent", agent: { jobType: "j", timeout: "pt1h" } }], edges: [] };
  const upper = { name: "g", nodes: [{ id: "a", kind: "agent", agent: { jobType: "j", timeout: "PT1H" } }], edges: [] };
  assert(!digestInvisibleRawValues(lower).some((e) => e.includes("agent.timeout")), "a case-only timeout variant is not falsely flagged digest-invisible");
  assertEquals(
    JSON.stringify(digestInvisibleRawValues(lower)),
    JSON.stringify(digestInvisibleRawValues(upper)),
    "a case-only timeout produces the identical fingerprint set (no spurious fork)",
  );
  // The same for a connector timeout.
  const lowerConn = { name: "g", nodes: [{ id: "c", kind: "connector", connector: { target: "converge-merge", timeout: "pt2h" } }], edges: [] };
  const upperConn = { name: "g", nodes: [{ id: "c", kind: "connector", connector: { target: "converge-merge", timeout: "PT2H" } }], edges: [] };
  assertEquals(
    JSON.stringify(digestInvisibleRawValues(lowerConn)),
    JSON.stringify(digestInvisibleRawValues(upperConn)),
    "a case-only connector timeout collapses too",
  );
});

test("#778 compileDeliveryGraph REJECTS a URL-shaped agent `jobType` at the validation boundary — a credential embedded in the executable job type never reaches the compiled BPMN, and the compile error is redacted (#778 review)", async () => {
  const errors = await compileFail({
    name: "g",
    nodes: [{ id: "a", kind: "agent", agent: { jobType: "//user:pass@evil.example/route", prompt: "p" } }],
    edges: [],
  });
  const joined = JSON.stringify(errors);
  assert(joined.includes("URL-shaped"), `rejected as URL-shaped: ${joined}`);
  assert(!joined.includes("user:pass"), `no compile error echoes the embedded credential: ${joined}`);
});

test("#778 nodeDisplay + digestInvisibleRawValues redact a credential-bearing agent `jobType` (thread :1202)", () => {
  // `jobType` is emitted verbatim into the agent node's display label and (as of #778) the compiled BPMN,
  // so a URL-shaped jobType carrying a credential must be redacted the SAME way a connector target is —
  // and the redacted-away raw fingerprinted so a secret-differing jobType is not digest-collapsed.
  const secret = "//user:s3cr3t@host/?token=abc";
  const d = nodeDisplay({ id: "a", kind: "agent", agent: { jobType: secret } });
  const rendered = `${d.name}\n${d.documentation}`;
  assert(!rendered.includes("s3cr3t") && !rendered.includes("token=abc"), `the credential is redacted from the display: ${rendered}`);
  assert(rendered.includes("***"), `the display carries the redaction marker: ${rendered}`);
  const graph = { name: "g", nodes: [{ id: "a", kind: "agent", agent: { jobType: secret } }], edges: [] };
  assert(digestInvisibleRawValues(graph).some((e) => e.includes("agent.jobType")), "the redacted-away jobType is fingerprinted digest-invisible");
  // An ordinary `senior:feature` jobType (not URL-shaped) is untouched and not fingerprinted.
  const ordinary = { name: "g", nodes: [{ id: "a", kind: "agent", agent: { jobType: "senior:feature" } }], edges: [] };
  assert(nodeDisplay({ id: "a", kind: "agent", agent: { jobType: "senior:feature" } }).documentation.includes("senior:feature"), "a normal jobType renders verbatim");
  assert(!digestInvisibleRawValues(ordinary).some((e) => e.includes("agent.jobType")), "a normal jobType is not spuriously fingerprinted");
});

test("#778 digestInvisibleRawValues fingerprints an XML-invalid `wait.credentialEnv` so a malformed env key does not collide with a valid one (suppressed advisory :1355)", () => {
  const clean = { name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: "http", target: "https://x", credentialEnv: "GITHUB_TOKEN" } }], edges: [] };
  const dirty = { name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: "http", target: "https://x", credentialEnv: "GITHUB_TOKEN\x01" } }], edges: [] };
  assert(!digestInvisibleRawValues(clean).some((e) => e.includes("wait.credentialEnv")), "a clean credentialEnv is not fingerprinted");
  assert(digestInvisibleRawValues(dirty).some((e) => e.includes("wait.credentialEnv")), "an XML-invalid credentialEnv is fingerprinted digest-invisible");
  // The two graphs (identical display/digest) therefore produce DIFFERENT invisible-value sets.
  assert(
    JSON.stringify(digestInvisibleRawValues(clean)) !== JSON.stringify(digestInvisibleRawValues(dirty)),
    "the malformed credentialEnv graph is disambiguated from the valid one",
  );
});

test("#778 digestInvisibleRawValues fingerprints an XML-invalid `wait.kind`/`onTimeout`/`poll.backoff` so a malformed probe does not collide with a valid one (thread :1366)", () => {
  const clean = { name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: "http", target: "https://x", onTimeout: "escalate", poll: { backoff: "linear" } } }], edges: [] };
  for (const [field, dirtyWait] of [
    ["wait.kind", { kind: "http\x01", target: "https://x" }],
    ["wait.onTimeout", { kind: "http", target: "https://x", onTimeout: "escalate\x01" }],
    ["wait.poll.backoff", { kind: "http", target: "https://x", poll: { backoff: "linear\x01" } }],
  ] as const) {
    const dirty = { name: "g", nodes: [{ id: "w", kind: "wait", wait: dirtyWait }], edges: [] };
    assert(digestInvisibleRawValues(dirty).some((e) => e.includes(field)), `an XML-invalid ${field} is fingerprinted digest-invisible`);
  }
  // A clean probe's enum fields are never fingerprinted (display == raw), so a valid graph is not forked.
  assert(!digestInvisibleRawValues(clean).some((e) => e.includes("wait.kind") || e.includes("wait.onTimeout") || e.includes("wait.poll.backoff")), "clean probe enum fields are not spuriously fingerprinted");
});

test("#778 describeProbeMatch + digestInvisibleRawValues redact a credential-bearing `capabilityRef` match field (thread :1169)", () => {
  // `capabilityRef` (and `package`/`checkName`) are free-form string predicates `parseProbe` accepts for a
  // trailing id, so a URL-shaped value can smuggle a credential into the operator-visible display. It must
  // be redacted the SAME URL-only way a connector target is, and the redacted-away raw fingerprinted so a
  // secret-differing probe is not digest-collapsed.
  const secret = "//user:s3cr3t@host#274";
  const d = nodeDisplay({ id: "w", kind: "wait", wait: { kind: "capability", target: "github-releases:o/r", match: { capabilityRef: secret } } });
  const rendered = `${d.name}\n${d.documentation}`;
  assert(!rendered.includes("s3cr3t"), `the credential is redacted from the match display: ${rendered}`);
  assert(rendered.includes("***"), `the display carries the redaction marker: ${rendered}`);
  const graph = { name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: "capability", target: "github-releases:o/r", match: { capabilityRef: secret } } }], edges: [] };
  assert(digestInvisibleRawValues(graph).some((e) => e.includes("wait.match.capabilityRef")), "the redacted-away capabilityRef is fingerprinted digest-invisible");
  // An ordinary (non-URL) capabilityRef is untouched and not fingerprinted.
  const ordinary = { name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: "capability", target: "github-releases:o/r", match: { capabilityRef: "owner/repo#7" } } }], edges: [] };
  assert(nodeDisplay({ id: "w", kind: "wait", wait: { kind: "capability", target: "github-releases:o/r", match: { capabilityRef: "owner/repo#7" } } }).documentation.includes("owner/repo#7"), "an ordinary capabilityRef renders verbatim");
  assert(!digestInvisibleRawValues(ordinary).some((e) => e.includes("wait.match.capabilityRef")), "an ordinary capabilityRef is not spuriously fingerprinted");
});

test("#778 digestInvisibleRawValues collapses a whitespace-only redacted-match variant (`verifyCommand`) — parseMatch trims it (suppressed advisory :1363)", () => {
  const canon = { name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: "capability", target: "github-releases:o/r", match: { verifyCommand: "curl x" } } }], edges: [] };
  const trailingWs = { name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: "capability", target: "github-releases:o/r", match: { verifyCommand: "curl x " } } }], edges: [] };
  // The redacted field is ALWAYS fingerprinted (display is `<redacted>`), but the trimmed value is used,
  // so a trailing-whitespace variant produces the IDENTICAL fingerprint set (no spurious run-key fork).
  assert(digestInvisibleRawValues(canon).some((e) => e.includes("wait.match.verifyCommand")), "a redacted match field is fingerprinted");
  assertEquals(
    JSON.stringify(digestInvisibleRawValues(canon)),
    JSON.stringify(digestInvisibleRawValues(trailingWs)),
    "a whitespace-only difference in a trimmed redacted match field does not fork the fingerprint",
  );
  // An internal invalid char still distinguishes (runtime carries it).
  const invalid = { name: "g", nodes: [{ id: "w", kind: "wait", wait: { kind: "capability", target: "github-releases:o/r", match: { verifyCommand: "curl\x01x" } } }], edges: [] };
  assert(
    JSON.stringify(digestInvisibleRawValues(invalid)) !== JSON.stringify(digestInvisibleRawValues(canon)),
    "an internal invalid char in a redacted match field is still disambiguated",
  );
});

test("#778 describeProbeMatch renders match fields in a stable order regardless of JSON insertion order (byte-determinism)", () => {
  const a = nodeDisplay({ id: "g", kind: "wait", wait: { kind: "http", target: "https://x", match: { status: 200, version: "1.2.3" } } });
  const b = nodeDisplay({ id: "g", kind: "wait", wait: { kind: "http", target: "https://x", match: { version: "1.2.3", status: 200 } } });
  assertEquals(a.documentation, b.documentation);
  // The stable order is code-unit ascending on the key ("status" < "version").
  const match = a.documentation.split("\n").find((l) => l.startsWith("Match: "));
  assertEquals(match, "Match: status=200, version=1.2.3");
});

test("#778 nodeDisplay redacts a credential-bearing connector target + dedupeKey (forward-declared / free-form values)", () => {
  const c = nodeDisplay({
    id: "call",
    kind: "connector",
    connector: { target: "https://user:p4ss@hooks.example.com/deploy?token=abc123", dedupeKey: "https://k:s3cr3t@idem.example.com/key?sig=zzz" },
  });
  assert(!c.name.includes("p4ss") && !c.name.includes("abc123"), "connector name drops userinfo + query secret");
  assert(!c.documentation.includes("p4ss") && !c.documentation.includes("abc123"), "connector doc target drops userinfo + query secret");
  assert(!c.documentation.includes("s3cr3t") && !c.documentation.includes("zzz"), "connector doc dedupeKey drops userinfo + query secret");
  assert(c.documentation.includes("Connector target: https://***@hooks.example.com/deploy?***"), "connector target rendered redacted");
  assert(c.documentation.includes("Dedupe key: https://***@idem.example.com/key?***"), "connector dedupeKey rendered redacted");
});

test("#778 nodeDisplay preserves an OPAQUE (non-URL) connector target/dedupeKey/payload.pr verbatim — `#`/`?` are not URL redaction points", () => {
  // A forward-declared connector identifier such as `slack:#releases` is NOT a `scheme://authority`
  // URL, so blind redactString would mangle its meaningful `#`/`?` (e.g. `slack:#releases` →
  // `slack:#***`). Only real URLs are redacted; opaque identifiers and `owner/repo#42`/`<node>.pr`
  // PR references survive verbatim.
  const c = nodeDisplay({
    id: "call",
    kind: "connector",
    connector: { target: "slack:#releases?thread=42", dedupeKey: "idem#deploy?v=1", payload: { pr: "owner/repo#42" } },
  });
  assert(c.name.includes("Connector: slack:#releases?thread=42"), "opaque target name is verbatim (not mangled)");
  assert(c.documentation.includes("Connector target: slack:#releases?thread=42"), "opaque target doc is verbatim");
  assert(c.documentation.includes("Dedupe key: idem#deploy?v=1"), "opaque dedupeKey is verbatim");
  assert(c.documentation.includes("PR: owner/repo#42"), "an `owner/repo#42` PR reference is preserved verbatim");
});

test("#778 nodeDisplay redacts a credential-bearing connector payload.pr (canonical URL) but preserves a clean PR URL/`<node>.pr` ref", () => {
  const cred = nodeDisplay({
    id: "land",
    kind: "connector",
    connector: { target: "converge-merge", payload: { pr: "https://user:tok3n@github.com/o/r/pull/42?access=sekret" } },
  });
  assert(!cred.documentation.includes("tok3n") && !cred.documentation.includes("sekret"), "credential-bearing PR URL has userinfo + query stripped");
  const ref = nodeDisplay({
    id: "land2",
    kind: "connector",
    connector: { target: "converge-merge", payload: { pr: "impl.pr" } },
  });
  assert(ref.documentation.includes("PR: impl.pr"), "a `<node>.pr` fact reference is preserved verbatim");
});

test("#778 nodeDisplay redacts a PROTOCOL-RELATIVE (`//user:pass@…`) connector target/dedupeKey — a scheme is optional (#778 review)", () => {
  // `redactString` redacts a scheme-relative `//user:pass@host?token=…` form, but the URL detector
  // that gates it once required a `scheme://` prefix, so a protocol-relative target slipped through
  // VERBATIM into the compiled name/documentation, leaking its credential. The detector now accepts an
  // OPTIONAL scheme before the `//authority`.
  const c = nodeDisplay({
    id: "call",
    kind: "connector",
    connector: { target: "//user:p4ss@hooks.example.com/deploy?token=abc123", dedupeKey: "//s3cr3t@idem.example.com/key?sig=zzz" },
  });
  assert(!c.name.includes("p4ss") && !c.name.includes("abc123"), "protocol-relative connector name drops userinfo + query secret");
  assert(!c.documentation.includes("p4ss") && !c.documentation.includes("abc123"), "protocol-relative connector doc target drops secret");
  assert(!c.documentation.includes("s3cr3t") && !c.documentation.includes("zzz"), "protocol-relative dedupeKey drops secret");
  assert(c.documentation.includes("Connector target: //***@hooks.example.com/deploy?***"), "protocol-relative target rendered redacted");
  assert(c.documentation.includes("Dedupe key: //***@idem.example.com/key?***"), "protocol-relative dedupeKey rendered redacted");
});

test("#778 the connector timeout-escalation FEEL descriptor redacts a credential-bearing target (#778 review)", async () => {
  // The connector node's escalation-context descriptor (`connector → <target>`) is baked as a
  // compile-time FEEL string literal into the timeout escalation task. A raw credential-bearing target
  // there would persist the secret in the generated BPMN even though nodeDisplay redacts it — the
  // descriptor must use the same URL-only redaction.
  const graph = {
    name: "connector escalation redaction",
    nodes: [{ id: "call", kind: "connector", connector: { target: "https://user:p4ss@hooks.example.com/deploy?token=abc123" } }],
    edges: [],
  };
  const r = await compileOk(graph);
  assert(!r.bpmn.includes("p4ss") && !r.bpmn.includes("abc123"), "no connector credential leaks into the compiled BPMN escalation context");
  assert(r.bpmn.includes("connector → https://***@hooks.example.com/deploy?***"), "the escalation descriptor renders the redacted target");
});

test("#778 the compiled connector inner task carries the descriptive display name (distinct connector arg path)", async () => {
  const graph = {
    name: "connector inner name",
    nodes: [{ id: "land", kind: "connector", connector: { target: "converge-merge", payload: { pr: "o/r#42" }, dedupeKey: "land-1" } }],
    edges: [],
  };
  const r = await compileOk(graph);
  const el = elementForNode(r.bpmn, "land");
  // Issue #1815: the connector's `<el>_task` is a callActivity into the shared `delivery-connector` cell.
  assert(r.bpmn.includes(`<bpmn:callActivity id="${el}_task" name="Converge &amp; merge PR · land">`), "the connector inner task shares the descriptive display name");
  assert(!r.bpmn.includes('name="connector: land"'), "no bare kind:id connector task name remains");
});

test("#778 firstLine truncates by code point so an astral character never leaves an unpaired surrogate in the BPMN", async () => {
  // 70 ASCII + an emoji straddling the cap-1 (71) boundary + trailing text: a code-unit slice(0,71)
  // would cut the surrogate pair, leaving a lone high surrogate that stripXmlInvalidChars does NOT remove.
  const prompt = `${"a".repeat(70)}😀 trailing detail that pushes past the seventy-two character cap`;
  const graph = { name: "surrogate", nodes: [{ id: "n", kind: "agent", agent: { jobType: "j", prompt } }], edges: [] };
  const r = await compileOk(graph);
  const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  assert(!loneSurrogate.test(r.bpmn), "no unpaired surrogate survives into the compiled BPMN");
  // Positive check: `stripXmlInvalidChars` would silently drop a lone surrogate left by a buggy UTF-16
  // `slice`, so the no-lone-surrogate assertion alone can't catch a code-UNIT truncation. Assert the
  // label truncated by CODE POINT — the 70 ASCII run, the intact emoji pair, then the ellipsis.
  assert(r.bpmn.includes(`${"a".repeat(70)}😀…`), "truncation keeps whole code points: 70 ASCII + the intact emoji + ellipsis");
});

test("#778 the mermaid diagram strips XML-1.0-forbidden control characters from node labels", async () => {
  const graph = {
    name: "mermaid\u0001 controls",
    nodes: [{ id: "n", kind: "agent", agent: { jobType: "j", prompt: "preview\u0001 label\u0007 with controls" } }],
    edges: [],
  };
  const r = await compileOk(graph);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting the mermaid sanitiser removed them.
  assert(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(r.diagram), "no forbidden control char survives into the mermaid diagram");
});

test("#778 the mermaid diagram encodes markup chars and folds bare CR line breaks in free-form labels", async () => {
  const graph = {
    name: "mermaid markup",
    // `<`/`>`/`&` would render as markup (label vanishes/mangles); a bare `\r` (valid, so kept by
    // stripXmlInvalidChars) injects a raw break into the line-oriented Mermaid source.
    nodes: [{ id: "n", kind: "agent", agent: { jobType: "j", prompt: "a<b> & first\rsecond" } }],
    edges: [],
  };
  const r = await compileOk(graph);
  const label = r.diagram.split("\n").find((l) => /^\s+\S+\["/.test(l) && l.includes("first"));
  assert(label !== undefined, "the node label line is present");
  assert(!/[<>]/.test(label ?? ""), "no raw < or > survives into the mermaid label");
  assert((label ?? "").includes("#lt;b#gt;") && (label ?? "").includes("#amp;"), "markup chars are Mermaid-entity encoded");
  assert(!/\r/.test(label ?? ""), "the bare CR is folded to a space, not a raw break");
  assert((label ?? "").includes("first second"), "the CR-separated words are joined by a space");
});

test("#778 stripXmlInvalidChars-guarded output drops U+FFFE/U+FFFF noncharacters and directly-injected unpaired surrogates while keeping valid astral pairs", async () => {
  // A prompt carrying a noncharacter, a lone high surrogate, a lone low surrogate, AND a valid emoji
  // pair: the renderer must drop the first three (XML-1.0 `Char` forbids them) but keep the pair.
  const prompt = "keep\uFFFE me\uFFFF here \uD83D lone-high \uDE00 lone-low but this pair 😀 stays";
  const graph = { name: "noncharacters", nodes: [{ id: "n", kind: "agent", agent: { jobType: "j", prompt } }], edges: [] };
  const r = await compileOk(graph);
  assert(!/[\uFFFE\uFFFF]/.test(r.bpmn), "no U+FFFE/U+FFFF noncharacter survives into the compiled BPMN");
  const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  assert(!loneSurrogate.test(r.bpmn), "no unpaired surrogate survives into the compiled BPMN");
  assert(r.bpmn.includes("😀"), "a valid astral pair is preserved");
});

test("#778 graphCarriesRedactedSecrets: false for a graph whose display fields are fully digest-represented", () => {
  const plain = {
    name: "plain",
    nodes: [
      { id: "a", kind: "agent", agent: { jobType: "senior:feature", prompt: "implement nanobpm/nano-ide#42" } },
      { id: "h", kind: "human", human: { prompt: "click done" } },
      { id: "w", kind: "wait", wait: { kind: "epic", target: "nanobpm/nano-ide#488" } },
      { id: "c", kind: "connector", connector: { target: "slack:#releases", payload: { pr: "o/r#1" } } },
    ],
    edges: [],
  };
  assertEquals(graphCarriesRedactedSecrets(plain), false);
});

test("#778 graphCarriesRedactedSecrets: true when a node carries redacted-away secret material", () => {
  const urlInPrompt = { name: "n", nodes: [{ id: "a", kind: "agent", agent: { jobType: "j", prompt: "push to https://u:p@host/x" } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(urlInPrompt), true);

  const commandWait = { name: "n", nodes: [{ id: "w", kind: "wait", wait: { kind: "command", target: "run-the-secret.sh" } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(commandWait), true);

  const matchSecret = { name: "n", nodes: [{ id: "w", kind: "wait", wait: { kind: "command", target: "x", match: { stdoutIncludes: "TOKEN=abc" } } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(matchSecret), true);

  const payloadKey = { name: "n", nodes: [{ id: "c", kind: "connector", connector: { target: "slack:#r", payload: { pr: "o/r#1", secretHeader: "Bearer z" } } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(payloadKey), true);
});

test("#778 graphCarriesRedactedSecrets: true when a prompt differs from its display form only by trimmed whitespace", () => {
  // The display embeds `redactFreeText(trimmedOrEmpty(prompt))`, but the RAW untrimmed prompt reaches
  // the runtime — so `"  run this"` and `"run this"` share one digest yet dispatch different prompts.
  const leadingWs = { name: "n", nodes: [{ id: "a", kind: "agent", agent: { jobType: "j", prompt: "   run this" } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(leadingWs), true);
  const humanWs = { name: "n", nodes: [{ id: "h", kind: "human", human: { prompt: "click done  " } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(humanWs), true);
  // The trimmed twin is faithfully represented → not lossy.
  const trimmed = { name: "n", nodes: [{ id: "a", kind: "agent", agent: { jobType: "j", prompt: "run this" } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(trimmed), false);
});

test("#778 graphCarriesRedactedSecrets: a wait.match value of the WRONG type forks the digest — numeric status:200 vs string status:\"200\" render identically yet parse differently (#778 review — thread :1495)", () => {
  // `parseMatch` reads `status` via `num()`, so a string "200" coerces to undefined (any-2xx) while the
  // number 200 means exactly-200 — same `status=200` display, different runtime. The string variant is a
  // digest-invisible fork and must be fingerprinted; the correctly-typed numeric form is a faithful
  // identity and must NOT be (keyless dispatch of a normal graph stays unaffected).
  const numeric = { name: "n", nodes: [{ id: "w", kind: "wait", wait: { kind: "http", target: "https://h/health", match: { status: 200 } } }], edges: [] };
  const stringy = { name: "n", nodes: [{ id: "w", kind: "wait", wait: { kind: "http", target: "https://h/health", match: { status: "200" } } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(numeric), false);
  assertEquals(graphCarriesRedactedSecrets(stringy), true);
  // The raw type is the disambiguator, so the two never share a stable run-key fingerprint.
  assertEquals(digestInvisibleRawValues(numeric).length, 0);
  assertEquals(digestInvisibleRawValues(stringy).length, 1);
  // Same class for a numeric-typed string on `exitCode` (also `num()`-read).
  const exitStr = { name: "n", nodes: [{ id: "w", kind: "wait", wait: { kind: "command", target: "x", match: { exitCode: "0" } } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(exitStr), true);
  // ...but a NON-string on a string-typed field (`conclusion`) does NOT fork: `parseMatch` coerces it
  // through `str(v).trim()`, so `conclusion: 1` and `conclusion: "1"` are ONE runtime probe (and render
  // identically) — flagging it forked the stable run key of equivalent graphs (#778 review — thread
  // deliveryGraphCompiler.ts:1251).
  const concNum = { name: "n", nodes: [{ id: "w", kind: "wait", wait: { kind: "github-check", target: "acme/repo#1", match: { conclusion: 1 } } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(concNum), false);
});

test("#778 graphCarriesRedactedSecrets: an UNKNOWN wait.match key is runtime-inert (parseMatch ignores it) so it is NOT a digest fork — push-back on fingerprinting it (#778 review — thread :1495)", () => {
  // `parseMatch` reads only the DECLARED predicate fields; an unknown key never reaches the worker's
  // predicate, so two graphs differing only by it run identically and correctly share one digest.
  // Fingerprinting it would wrongly force an idempotencyKey onto a behaviourally-identical graph.
  const withUnknown = { name: "n", nodes: [{ id: "w", kind: "wait", wait: { kind: "http", target: "https://h/health", match: { status: 200, bogus: "whatever" } } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(withUnknown), false);
});

test("#778 wait display: a padded probe `kind` (\" http \") renders trimmed in name+doc, so it shares the trimmed twin's digest and is NOT digest-invisible (runtime `parseProbe` trims) (#778 review — thread :1495/:1296)", async () => {
  const mk = (k: string) => ({ name: "n", nodes: [{ id: "w", kind: "wait", wait: { kind: k, target: "https://h/health" } }], edges: [] });
  const padded = await compileOk(mk(" http "));
  const plain = await compileOk(mk("http"));
  assertEquals(padded.digest, plain.digest);
  assertEquals(graphCarriesRedactedSecrets(mk(" http ")), false);
});

test("#778 connector escalation descriptor: a padded connector `target` (\" converge-merge \") renders TRIMMED in the compiled BPMN, so it shares the trimmed twin's digest (runtime connector worker + `nodeDisplay` both trim) (#778 review — thread deliveryGraphCompiler.ts:1741)", async () => {
  const mk = (t: string) => ({
    name: "n",
    nodes: [
      { id: "open", kind: "agent", agent: { jobType: "senior:feature", prompt: "Open a PR." } },
      { id: "land", kind: "connector", connector: { target: t, payload: { pr: "acme/repo#1" } } },
    ],
    edges: [{ from: "open", to: "land" }],
  });
  const padded = await compileOk(mk(" converge-merge "));
  const plain = await compileOk(mk("converge-merge"));
  // The escalation descriptor (`connector → …`) embedded in the compiled BPMN must trim the target, or a
  // whitespace-only variant forks the digest from the trimmed-equivalent graph the runtime dispatches
  // identically (issue #778 review — thread deliveryGraphCompiler.ts:1741).
  assertEquals(padded.digest, plain.digest);
  assert(padded.semanticBpmn.includes("connector → converge-merge"), `the descriptor must embed the trimmed target: ${padded.semanticBpmn.match(/connector →[^<"&]*/)?.[0]}`);
});

test("#778 graphCarriesRedactedSecrets: whitespace-only dedupeKey/formKey difference is NOT lossy (runtime trims both)", () => {
  // The connector worker (`connectorDedupeKey`) and human form resolution (`resolveHumanForm`) BOTH trim
  // these keys, so a leading/trailing-whitespace-only variant has identical runtime identity/behaviour —
  // the fingerprint keys on the NORMALISED value, so it must NOT be flagged digest-invisible (else a
  // whitespace twin needlessly requires an idempotencyKey and double-launches an identical graph) (#778).
  const wsKey = { name: "n", nodes: [{ id: "c", kind: "connector", connector: { target: "slack:#r", dedupeKey: "  key  " } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(wsKey), false);
  const cleanKey = { name: "n", nodes: [{ id: "c", kind: "connector", connector: { target: "slack:#r", dedupeKey: "key" } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(cleanKey), false);
  // The whitespace twin fingerprints IDENTICALLY to its trimmed form — same run-key, so a re-dispatch
  // short-circuits as `alreadyRunning` instead of relaunching.
  assertEquals(JSON.stringify(digestInvisibleRawValues(wsKey)), JSON.stringify(digestInvisibleRawValues(cleanKey)));
  const wsForm = { name: "n", nodes: [{ id: "h", kind: "human", human: { prompt: "approve", formKey: "  deploy-approval  " } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(wsForm), false);
  const cleanForm = { name: "n", nodes: [{ id: "h", kind: "human", human: { prompt: "approve", formKey: "deploy-approval" } }], edges: [] };
  assertEquals(JSON.stringify(digestInvisibleRawValues(wsForm)), JSON.stringify(digestInvisibleRawValues(cleanForm)));
  // A genuine credential in either key is still redacted-away → lossy (whitespace normalisation does not
  // hide a real secret).
  const credKey = { name: "n", nodes: [{ id: "c", kind: "connector", connector: { target: "slack:#r", dedupeKey: "//user:pass@host/x?token=abc" } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(credKey), true);
});

test("#778 graphCarriesRedactedSecrets: true when payload.pr carries a redacted-away credential, or is a non-string value", () => {
  // `nodeDisplay` surfaces `payload.pr` redacted; a credential in the raw pr URL is dropped from the
  // digest but reaches the connector → lossy.
  const credPr = { name: "n", nodes: [{ id: "c", kind: "connector", connector: { target: "slack:#r", payload: { pr: "https://u:p@host/x?token=abc" } } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(credPr), true);
  // A non-string pr is never rendered as a string, yet the raw payload still reaches the connector.
  const nonStringPr = { name: "n", nodes: [{ id: "c", kind: "connector", connector: { target: "slack:#r", payload: { pr: 42 } } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(nonStringPr), true);
  // A faithful string pr (no credential) is fully digest-represented → not lossy.
  const plainPr = { name: "n", nodes: [{ id: "c", kind: "connector", connector: { target: "slack:#r", payload: { pr: "o/r#1" } } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(plainPr), false);
});

test("#778 graphCarriesRedactedSecrets: lossy for a present-but-unsurfaced payload — empty object, null/empty pr — without throwing on a non-plain payload", () => {
  // A present-empty payload `{}` renders NO `PR:` line yet the raw `{}` reaches the connector worker —
  // the digest cannot see it, so it must be lossy (else a `{}`-payload graph shares a run identity with
  // a no-payload one) (issue #778 review).
  const emptyPayload = { name: "n", nodes: [{ id: "c", kind: "connector", connector: { target: "slack:#r", payload: {} } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(emptyPayload), true);
  // `{ pr: null }` and `{ pr: "" }` likewise surface no `PR:` line but reach the connector raw.
  const nullPr = { name: "n", nodes: [{ id: "c", kind: "connector", connector: { target: "slack:#r", payload: { pr: null } } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(nullPr), true);
  const emptyStrPr = { name: "n", nodes: [{ id: "c", kind: "connector", connector: { target: "slack:#r", payload: { pr: "" } } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(emptyStrPr), true);
  // A non-plain-object payload (a bare primitive) must be treated as lossy WITHOUT throwing — `"pr" in 42`
  // would otherwise crash the predicate and 500 the dispatch (issue #778 review).
  const primitivePayload = { name: "n", nodes: [{ id: "c", kind: "connector", connector: { target: "slack:#r", payload: 42 } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(primitivePayload), true);
});

test("#778 nodeDisplay: emit `description` is embedded (redacted) in the label so a description-differing graph is not collapsed", () => {
  // `renderEmitContract` embeds each fact's `description` in the runtime `appendPrompt`, so two graphs
  // differing ONLY in an emit description dispatch DIFFERENT instructions — the display must carry a
  // (redacted) representation or the digest collapses them and keyless dispatch reuses the wrong prompt.
  const withDesc = nodeDisplay({ id: "a", kind: "agent", agent: { jobType: "j", prompt: "do it" }, emits: [{ name: "pr", type: "pr", description: "the merged PR ref" }] });
  assert(withDesc.documentation.includes("Emits: pr (pr) — the merged PR ref"), "emit description appears in the label");
  const other = nodeDisplay({ id: "a", kind: "agent", agent: { jobType: "j", prompt: "do it" }, emits: [{ name: "pr", type: "pr", description: "a DIFFERENT description" }] });
  assert(withDesc.documentation !== other.documentation, "a different emit description yields a different label");
  // A credential in the description is redacted in the display AND flagged digest-invisible.
  const credDesc = { name: "n", nodes: [{ id: "a", kind: "agent", agent: { jobType: "j", prompt: "do it" }, emits: [{ name: "pr", type: "pr", description: "post to //user:pass@host/x?token=abc" }] }], edges: [] };
  const disp = nodeDisplay(credDesc.nodes[0]);
  assert(!disp.documentation.includes("user:pass") && !disp.documentation.includes("token=abc"), "credential is stripped from the emit-description label");
  assertEquals(graphCarriesRedactedSecrets(credDesc), true);
});

test("#778 nodeDisplay: a credential-bearing human `formKey` is redacted in the label and flagged digest-invisible", () => {
  const credForm = { name: "n", nodes: [{ id: "h", kind: "human", human: { prompt: "approve", formKey: "//user:pass@forms.example.com/approve?token=abc" } }], edges: [] };
  const disp = nodeDisplay(credForm.nodes[0]);
  assert(!disp.documentation.includes("user:pass") && !disp.documentation.includes("token=abc"), "credential stripped from the formKey label");
  assertEquals(graphCarriesRedactedSecrets(credForm), true);
  // An ordinary opaque form id is shown verbatim and is fully digest-represented.
  const plainForm = { name: "n", nodes: [{ id: "h", kind: "human", human: { prompt: "approve", formKey: "deploy-approval" } }], edges: [] };
  assert(nodeDisplay(plainForm.nodes[0]).documentation.includes("Form: deploy-approval"), "opaque form id shown verbatim");
  assertEquals(graphCarriesRedactedSecrets(plainForm), false);
});

test("#778 graphCarriesRedactedSecrets: true when a non-redacted match value loses characters to XML sanitization", () => {
  // A non-secret match value is shown as `String(v)`, which XML-1.0 sanitization strips invalid chars
  // from at serialization — so `"1\u0001"` and `"1"` would share a digest while the raw probe configs
  // differ. That sanitization loss must be flagged digest-invisible (issue #778 review).
  const sanitized = { name: "n", nodes: [{ id: "w", kind: "wait", wait: { kind: "http", target: "https://h/x", match: { version: "1\u0001" } } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(sanitized), true);
  // The clean twin (no invalid chars) is faithfully represented → not lossy.
  const clean = { name: "n", nodes: [{ id: "w", kind: "wait", wait: { kind: "http", target: "https://h/x", match: { version: "1" } } }], edges: [] };
  assertEquals(graphCarriesRedactedSecrets(clean), false);
  // The two differ in their digest-invisible values, so their dispatch fingerprints diverge.
  assert(JSON.stringify(digestInvisibleRawValues(sanitized)) !== JSON.stringify(digestInvisibleRawValues(clean)), "sanitization-lossy value contributes a distinct fingerprint");
});

test("#778 digestInvisibleRawValues: emits a canonical (node-order-independent) list so the run-key fingerprint is reorder-invariant", () => {
  // The compiler sorts nodes before `semanticBpmn`, so a top-level node reorder shares one digest. This
  // list — which the run-key fingerprints — must therefore be reorder-invariant too, else a re-stage in a
  // different node encoding forks the run-key and double-launches (issue #778 review). Entries are
  // code-unit sorted at the source, so two node orderings yield an IDENTICAL list.
  const ab = { name: "n", nodes: [{ id: "a", kind: "connector", connector: { target: "//user:pass@host" } }, { id: "b", kind: "connector", connector: { target: "//other:secret@host" } }], edges: [] };
  const ba = { name: "n", nodes: [{ id: "b", kind: "connector", connector: { target: "//other:secret@host" } }, { id: "a", kind: "connector", connector: { target: "//user:pass@host" } }], edges: [] };
  assertEquals(JSON.stringify(digestInvisibleRawValues(ab)), JSON.stringify(digestInvisibleRawValues(ba)));
});

test("#778 redactFreeText: a userinfo with a literal SPACE then a NEWLINE before the `@` is still redacted (thread deliveryGraphCompiler.ts:1102)", () => {
  // The SPACE cuts the primary span at `//user:secret`, and the malformed-userinfo fallback must NOT
  // stop at the following CR/LF — it has to reach the `@` so the credential + `?token` tail collapse.
  const out = redactFreeText("push to //user:secret pass\n@host/repo?token=s3cr3t now");
  assert(!out.includes("token=s3cr3t"), `the query token must not survive: ${out}`);
  assert(!out.includes("secret pass"), `the space+newline userinfo must not survive: ${out}`);
});

test("#778 redactFreeText: redacts a URL query/fragment orphaned across a smuggled newline", () => {
  // The whitespace-delimited URL token stops at the CR/LF, so the `?token=…` tail on the far side must
  // still be stripped by the newline-spanning belt-and-braces (issue #778 review).
  const out = redactFreeText("see //user:pa\nss@host/path?token=secret for details");
  assert(!out.includes("user:pa") && !out.includes("token=secret"), `credential must not survive: ${out}`);
  // Ordinary prose after a real whitespace break is not over-redacted.
  const prose = redactFreeText("visit //example.com then\nis this ok? yes");
  assert(prose.includes("is this ok? yes"), `prose after a whitespace break is intact: ${prose}`);
});

// ── node-scope hardening (instance 171774: three escalations with no actionable information) ────────

test("node scope: an agent node declares its result vars node-local so parallel siblings never share a root status/pr", async () => {
  const r = await compileOk(PRODUCER_GATE);
  const el = elementForNode(r.bpmn, "open");
  const sub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`));
  const io = sub.slice(0, sub.indexOf("</zeebe:ioMapping>"));
  for (const v of ["status", "summary", "question", "error", "pr", "transcriptUrl", "delta", "decision", "value", "escalationNote"]) {
    assert(io.includes(`source="=null" target="${v}"`), `'${v}' is declared node-local on the subProcess`);
  }
  // The plain `note` is declared node-local too — as a plan.md WORKER RESULT field via
  // AGENT_RESULT_LOCAL_VARS, NOT as an escalation control (the retry-guidance control is the distinct
  // `escalationNote`, PR #863 "Previously missed", deliveryGraphCompiler.ts:2156).
  assert(io.includes(`source="=null" target="note"`), "the worker-result `note` is declared node-local (AGENT_RESULT_LOCAL_VARS)");
});

test("#863 node scope: an agent's documented optional `delta` result is node-local, so parallel senior:feature nodes never overwrite one another's delta at root", async () => {
  // Regression guard (#863 review r4180629336): `delta` is a documented top-level implementer-result
  // field (resources/prompts/feature.md). Omitted from AGENT_RESULT_LOCAL_VARS, a delivery node using
  // `senior:feature` would write `delta` at ROOT scope, where a parallel node overwrites it and a retry
  // leaves it stale. It must be declared node-local and cleared on retry.
  const r = await compileOk(PRODUCER_GATE);
  const el = elementForNode(r.bpmn, "open");
  const sub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`));
  const io = sub.slice(0, sub.indexOf("</zeebe:ioMapping>"));
  assert(io.includes(`source="=null" target="delta"`), "the agent's `delta` result is declared node-local");
  const reset = r.bpmn.slice(r.bpmn.indexOf(`id="${el}_retry"`), r.bpmn.indexOf("</bpmn:intermediateThrowEvent>", r.bpmn.indexOf(`id="${el}_retry"`)));
  assert(/<zeebe:output source="=null" target="delta" \/>/.test(reset), "the retry reset clears a stale `delta` from the previous attempt");
});

test("#863 node scope: every documented review/audit result field (plan-review/conformance) is node-local and cleared on retry — the canonical result contract cannot drift", async () => {
  // Regression guard (PR #863 Copilot "Previously missed", deliveryGraphCompiler.ts:214): the node-local
  // result list omitted documented agent result fields, so a parallel delivery node using those contracts
  // leaked them to the shared root (and a retry left them stale). `plan-review.md` returns
  // `approved`/`findings`; `conformance.md` returns `commentUrl`, `hasDeviations`, and the per-slice /
  // deviation counts. Each must be declared node-local AND cleared on retry.
  const r = await compileOk(PRODUCER_GATE);
  const el = elementForNode(r.bpmn, "open");
  const sub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`));
  const io = sub.slice(0, sub.indexOf("</zeebe:ioMapping>"));
  const reset = r.bpmn.slice(r.bpmn.indexOf(`id="${el}_retry"`), r.bpmn.indexOf("</bpmn:intermediateThrowEvent>", r.bpmn.indexOf(`id="${el}_retry"`)));
  for (const v of ["approved", "findings", "commentUrl", "hasDeviations", "slicesMet", "slicesReduced", "slicesNotVerified", "deviationsRaised", "deviationsUnraised"]) {
    assert(io.includes(`source="=null" target="${v}"`), `the documented result field '${v}' is declared node-local`);
    assert(new RegExp(`<zeebe:output source="=null" target="${v}" />`).test(reset), `the retry reset clears a stale '${v}'`);
  }
});

test("#863 node scope: the remaining built-in prompt result contracts (fix-ci/rebase/adversarial-review/scope-classify/plan/trial-merge) are node-local and cleared on retry (r4181321969)", async () => {
  // Regression guard (PR #863 Copilot High, thread r4181321969): the "canonical" result contract was
  // incomplete relative to the built-in prompts it covers — `fix-ci.md`/`rebase.md` return `dependsOn`,
  // `adversarial-review.md` returns `adversarialFindings`/`adversarialSummary`, `scope-classify.md`
  // returns `scopeBlocked`/`scopeBlockReason`, `plan.md` returns `tasks`, `trial-merge.md` returns
  // `result`/`conflicts`/`failing`. A delivery node using one of those shapes wrote the field at the
  // shared ROOT, where a parallel node overwrites it and a retry retains a stale value. Each must be
  // declared node-local AND cleared on retry.
  const r = await compileOk(PRODUCER_GATE);
  const el = elementForNode(r.bpmn, "open");
  const sub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`));
  const io = sub.slice(0, sub.indexOf("</zeebe:ioMapping>"));
  const reset = r.bpmn.slice(r.bpmn.indexOf(`id="${el}_retry"`), r.bpmn.indexOf("</bpmn:intermediateThrowEvent>", r.bpmn.indexOf(`id="${el}_retry"`)));
  for (const v of ["dependsOn", "adversarialFindings", "adversarialSummary", "scopeBlocked", "scopeBlockReason", "tasks", "result", "conflicts", "failing"]) {
    assert(io.includes(`source="=null" target="${v}"`), `the documented result field '${v}' is declared node-local`);
    assert(new RegExp(`<zeebe:output source="=null" target="${v}" />`).test(reset), `the retry reset clears a stale '${v}'`);
  }
});

test("node scope: a connector node localises every declared emit source var so two parallel connectors with the same emit never cross-publish", async () => {
  // Regression guard (PR #863 Copilot review, thread r4179717614): a `DeliveryNodeConnector` permits
  // `emits` too, and its emit source is the fact's own name. Without localising it on the connector's
  // subProcess, two parallel connectors declaring the same field read/write it at ROOT scope, so a
  // timed-out connector could publish a sibling connector's result through its own `<el>_<fact>` output.
  const graph = {
    name: "two-connectors",
    nodes: [
      { id: "notifyA", kind: "connector", connector: { target: "slack:#a", payload: { pr: null } }, emits: [{ name: "ack", type: "string" }] },
      { id: "notifyB", kind: "connector", connector: { target: "slack:#b", payload: { pr: null } }, emits: [{ name: "ack", type: "string" }] },
    ],
    edges: [],
  };
  const r = await compileOk(graph);
  for (const nodeId of ["notifyA", "notifyB"]) {
    const el = elementForNode(r.bpmn, nodeId);
    const sub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`));
    const io = sub.slice(0, sub.indexOf("</zeebe:ioMapping>"));
    assert(io.includes(`source="=null" target="ack"`), `connector '${nodeId}' declares its 'ack' emit source var node-local on the subProcess`);
    // And it still publishes its own node's value onward under the flat node-unique name.
    assert(io.includes(`target="${el}_ack"`), `connector '${nodeId}' still publishes its emit as the node-unique ${el}_ack`);
  }
});

test("node scope: a human node localises its emit scratch + form controls so two parallel human nodes never cross-publish a sibling's answer", async () => {
  // Regression guard (PR #863 Copilot review, thread r4199949849 "Isolate human subprocess scratch state
  // to prevent cross-run leakage"): a human user task captures the operator's answer into FIXED,
  // non-node-unique scratch (`humanEmitValue`/`humanEmitArtifact`) by SELECTING from fixed form controls
  // (`value`/`resolvedArtifact`/`note`). Left at the shared ROOT, if human A completes while human B times
  // out WITHOUT producing a value, B's subProcess output reads A's root `humanEmitValue` and publishes it
  // as B's own `<el>_<fact>` (the complete-one/timeout-the-other leak). Each human subProcess must declare
  // this scratch + its form controls node-local so a value-less timeout fail-closes to its OWN null.
  const graph = {
    name: "two-humans",
    nodes: [
      { id: "approveA", kind: "human", human: { prompt: "approve A" }, emits: [{ name: "verdict", type: "string" }] },
      { id: "approveB", kind: "human", human: { prompt: "approve B" }, emits: [{ name: "verdict", type: "string" }] },
    ],
    edges: [],
  };
  const r = await compileOk(graph);
  for (const nodeId of ["approveA", "approveB"]) {
    const el = elementForNode(r.bpmn, nodeId);
    const sub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`));
    const io = sub.slice(0, sub.indexOf("</zeebe:ioMapping>"));
    for (const v of ["humanEmitValue", "humanEmitArtifact", "humanOutcome", "humanNote", "value", "resolvedArtifact", "note"]) {
      assert(io.includes(`source="=null" target="${v}"`), `human '${nodeId}' declares '${v}' node-local on the subProcess`);
    }
    // And it still publishes its own node's value onward under the flat node-unique name.
    assert(io.includes(`target="${el}_verdict"`), `human '${nodeId}' still publishes its emit as the node-unique ${el}_verdict`);
  }
});

test("node scope: a human node with a bespoke single-emit form localises the explicit FACT-NAMED control too", async () => {
  // Regression guard (PR #863 Copilot review, thread r4199949849): a bespoke single-emit human form
  // captures the value under the FACT'S OWN NAME (`selectExpr` reads `<factName>` before the canonical
  // control), so that control must ALSO be node-local — otherwise a blank completion reads a sibling's
  // root value for that fact name.
  const graph = {
    name: "bespoke-human",
    nodes: [
      { id: "approve", kind: "human", human: { prompt: "approve", formKey: "bespoke-approval" }, emits: [{ name: "approval", type: "boolean" }] },
    ],
    edges: [],
  };
  const r = await compileOk(graph);
  const el = elementForNode(r.bpmn, "approve");
  const sub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`));
  const io = sub.slice(0, sub.indexOf("</zeebe:ioMapping>"));
  assert(io.includes(`source="=null" target="approval"`), "the human subProcess declares the bespoke form's fact-named 'approval' control node-local");
});

test("node scope: a wait node localises its escalation controls + each declared emit source so two parallel timed-out waits never share a stale root value", async () => {
  // Regression guard (PR #863 Copilot review, thread r4200608648 "Localize wait escalation completion
  // variables to prevent cross-wait leakage"): a `wait` node's SLA-timeout escalation parks on the
  // generic form, whose completion writes `decision`/`value`/`escalationNote`, and on the escalate path
  // the `_lastAttempt` probe + any value-resume materialise the emit source (`detail`/`resolvedArtifact`/
  // `mergedSha`/`prCount`) — the interrupted probeLoop never ran its output mapping, so these do NOT
  // reach the wait subProcess scope on their own. Left at the shared ROOT they cross-publish between
  // parallel waits: a value-less completion on one wait reads a sibling's root `value`/emit and resumes
  // from the sibling's answer. Each wait subProcess must declare the escalation controls + each emit
  // source node-local, exactly as agent/connector/human do.
  const graph = {
    name: "two-waits",
    nodes: [
      { id: "waitA", kind: "wait", wait: { kind: "command", target: "a.sh", match: { exitCode: 0 }, onTimeout: "escalate" }, emits: [{ name: "token", type: "string" }] },
      { id: "waitB", kind: "wait", wait: { kind: "command", target: "b.sh", match: { exitCode: 0 }, onTimeout: "escalate" }, emits: [{ name: "token", type: "string" }] },
    ],
    edges: [],
  };
  const r = await compileOk(graph);
  for (const nodeId of ["waitA", "waitB"]) {
    const el = elementForNode(r.bpmn, nodeId);
    const sub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`));
    const io = sub.slice(0, sub.indexOf("</zeebe:ioMapping>"));
    // The escalation controls (the generic form's completion vars) are node-local...
    for (const v of ["decision", "value", "escalationNote"]) {
      assert(io.includes(`source="=null" target="${v}"`), `wait '${nodeId}' declares escalation control '${v}' node-local on the subProcess`);
    }
    // ...and the declared emit's SOURCE var (a non-mergedSha/prCount/non-artifact string emit sources
    // from the probe's `detail`) is node-local too, so a value-less timeout fail-closes to its OWN null.
    assert(io.includes(`source="=null" target="detail"`), `wait '${nodeId}' declares its 'token' emit source var (detail) node-local on the subProcess`);
    // And it still publishes its own node's value onward under the flat node-unique name.
    assert(io.includes(`target="${el}_token"`), `wait '${nodeId}' still publishes its emit as the node-unique ${el}_token`);
  }
});

test("node scope: a wait node localises the generic escalation form's `note` control so a timed-out wait's operator note never leaks to root", async () => {
  // Regression guard (PR #863 Copilot review, thread r4200916073 "Declare wait form note as a local
  // variable"): a `wait` node's SLA-timeout escalation renders the GENERIC human form
  // (`delivery-human-generic` — a wait has no retryElement, so `escalationTaskLines` picks it over the
  // retry-capable `ESCALATION_FORM`). That form's controls are `value` + `note`, NOT the retry form's
  // `decision`/`value`/`escalationNote`. `value` is already in ESCALATION_LOCAL_VARS, but the generic
  // form's `note` control was NOT seeded node-local — so completing a timed-out wait with an operator
  // note propagated `note` to the shared ROOT, letting parallel waits overwrite one another's note and
  // exposing a wait-specific note to later jobs. Each wait subProcess must declare `note` node-local.
  const graph = {
    name: "two-waits-note",
    nodes: [
      { id: "waitA", kind: "wait", wait: { kind: "command", target: "a.sh", match: { exitCode: 0 }, onTimeout: "escalate" }, emits: [{ name: "token", type: "string" }] },
      { id: "waitB", kind: "wait", wait: { kind: "command", target: "b.sh", match: { exitCode: 0 }, onTimeout: "escalate" }, emits: [{ name: "token", type: "string" }] },
    ],
    edges: [],
  };
  const r = await compileOk(graph);
  for (const nodeId of ["waitA", "waitB"]) {
    const el = elementForNode(r.bpmn, nodeId);
    const sub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`));
    const io = sub.slice(0, sub.indexOf("</zeebe:ioMapping>"));
    // The generic escalation form's `note` control is node-local (alongside `value`).
    assert(io.includes(`source="=null" target="note"`), `wait '${nodeId}' declares the generic escalation form's 'note' control node-local on the subProcess`);
    assert(io.includes(`source="=null" target="value"`), `wait '${nodeId}' declares the generic escalation form's 'value' control node-local on the subProcess`);
  }
});

test("node scope: a wait node localises an artifact emit's `resolvedArtifact` source and a `mergedSha`/`prCount` emit's own-named source (each distinct emit source, not the fact name)", async () => {
  // Thread r4200608648: factSourceVar maps a wait emit to a FIXED intermediate, never the fact's own
  // name — an artifact emit sources from `resolvedArtifact`, a `mergedSha`/`prCount` emit from its own
  // canonical probe bind. Each of those distinct source vars must be node-local, not just `detail`.
  for (const emit of [
    { fact: { name: "built", type: "artifact" }, source: "resolvedArtifact" },
    { fact: { name: "mergedSha", type: "string" }, source: "mergedSha" },
    { fact: { name: "prCount", type: "number" }, source: "prCount" },
  ]) {
    const graph = {
      name: `wait-${emit.source}`,
      nodes: [{ id: "w", kind: "wait", wait: { kind: "command", target: "c.sh", match: { exitCode: 0 }, onTimeout: "escalate" }, emits: [emit.fact] }],
      edges: [],
    };
    const r = await compileOk(graph);
    const el = elementForNode(r.bpmn, "w");
    const sub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`));
    const io = sub.slice(0, sub.indexOf("</zeebe:ioMapping>"));
    assert(io.includes(`source="=null" target="${emit.source}"`), `a wait emitting '${emit.fact.name}' declares its '${emit.source}' emit source node-local`);
  }
});

test("node scope: an agent/connector node never declares the human-only scratch (no cross-kind leakage of HUMAN_RESULT_LOCAL_VARS)", async () => {
  // Fail-closed guard: the human scratch vars are human-specific; a service node must not declare them
  // node-local, so the localisation sets stay disjoint-by-kind.
  const r = await compileOk(PRODUCER_GATE);
  const el = elementForNode(r.bpmn, "open");
  const sub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`));
  const io = sub.slice(0, sub.indexOf("</zeebe:ioMapping>"));
  for (const v of ["humanEmitValue", "humanEmitArtifact", "humanOutcome", "humanNote"]) {
    assert(!io.includes(`target="${v}"`), `the agent node does not declare human-only '${v}'`);
  }
});

test("connector timeout escalation is resumable with the connector's declared emits (Continue maps `value`; Retry clears them)", async () => {
  // Regression guard (PR #863 Copilot review, "Previously missed" — connector emits lost during timeout
  // escalation recovery): a connector has NO producer-contract gate (`contractGate === undefined`), so
  // keying the timeout-escalation resume off the gate dropped its `emits` — `emitMode` was "none", a
  // Continue mapped no `value`, and a Retry never cleared the stale emit. The resume must key off the
  // connector's OWN emits (emit source = the fact's own name).
  const graph = {
    name: "connector-resume",
    nodes: [
      { id: "notify", kind: "connector", connector: { target: "slack:#a", payload: { pr: null } }, emits: [{ name: "ack", type: "string" }] },
      { id: "use", kind: "agent", agent: { jobType: "j2" } },
    ],
    edges: [{ from: "notify.ack", to: "use" }],
  };
  const r = await compileOk(graph);
  const el = elementForNode(r.bpmn, "notify");
  const esc = escBlockForNodeSuffix(r.bpmn, "notify", "esc");
  // The typed-value field is presented (not forced to "none") and labelled with the declared emit…
  assert(esc.includes(`target="emitMode"`), "the connector timeout escalation carries an emitMode input");
  assert(esc.includes("typed") && !esc.includes('"none"'), "emitMode is 'typed' (the connector declares an emit), not 'none'");
  assert(esc.includes("ack (string)"), "the emit label names the connector's declared emit");
  // …and a Continue maps the operator's `value` onto the connector's emit-source var (the fact's name).
  assert(esc.includes(`target="ack"`), "a Continue resume publishes the operator value under the emit source var 'ack'");
  // The retry tail clears the connector's emit source var so a re-run never republishes a stale value.
  const reset = r.bpmn.slice(r.bpmn.indexOf(`id="${el}_retry"`), r.bpmn.indexOf("</bpmn:intermediateThrowEvent>", r.bpmn.indexOf(`id="${el}_retry"`)));
  assert(reset.includes(`target="ack"`), "the retry reset clears the connector's 'ack' emit source var");
});

test("#863 node scope: a connector's fixed result metadata (connectorOutcome/connectorDedupeKey/connectorDetail) is node-local and cleared on retry, so parallel connectors never overwrite one another's root-scoped result", async () => {
  // Regression guard (PR #863 Copilot review, thread r4180856788): the delivery-connector worker returns
  // `connectorOutcome`/`connectorDedupeKey`/`connectorDetail` on EVERY completion (app/deliveryConnector.ts).
  // Nano propagates job-completion vars to the nearest scope that defines the name, else ROOT — so without a
  // node-local declaration two parallel connectors overwrite ONE shared root result and an escalation /
  // downstream read sees whichever connector finished last. They must be declared node-local AND cleared on retry.
  const graph = {
    name: "two-connectors-result",
    nodes: [
      { id: "notifyA", kind: "connector", connector: { target: "slack:#a", payload: { pr: null } } },
      { id: "notifyB", kind: "connector", connector: { target: "slack:#b", payload: { pr: null } } },
    ],
    edges: [],
  };
  const r = await compileOk(graph);
  for (const nodeId of ["notifyA", "notifyB"]) {
    const el = elementForNode(r.bpmn, nodeId);
    const sub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`));
    const io = sub.slice(0, sub.indexOf("</zeebe:ioMapping>"));
    const reset = r.bpmn.slice(r.bpmn.indexOf(`id="${el}_retry"`), r.bpmn.indexOf("</bpmn:intermediateThrowEvent>", r.bpmn.indexOf(`id="${el}_retry"`)));
    for (const v of ["connectorOutcome", "connectorDedupeKey", "connectorDetail"]) {
      assert(io.includes(`source="=null" target="${v}"`), `connector '${nodeId}' declares '${v}' node-local on the subProcess`);
      assert(new RegExp(`<zeebe:output source="=null" target="${v}" />`).test(reset), `connector '${nodeId}' clears '${v}' on retry`);
    }
  }
});

test("#863 node scope: a connector retry reset never clears the non-local `note` (no null leak to shared root); an agent still clears it via its node-local result set", async () => {
  // Regression guard (PR #863 Copilot Medium "Previously missed", deliveryGraphCompiler.ts:2181):
  // `note` is a WORKER RESULT field declared node-local ONLY for an agent (it is in
  // AGENT_RESULT_LOCAL_VARS). A connector does NOT declare it node-local (CONNECTOR_RESULT_LOCAL_VARS
  // omits it; it is neither an escalation control nor a connector emit). An unconditional
  // `note = null` in the retry reset therefore lands at the SHARED ROOT for a connector — leaking null
  // across the node-isolation boundary and clobbering a parallel node's `note`. The reset must clear
  // `note` ONLY where it is actually node-local.
  const graph = {
    name: "connector-note-leak",
    nodes: [
      { id: "notify", kind: "connector", connector: { target: "slack:#a", payload: { pr: null } } },
    ],
    edges: [],
  };
  const rc = await compileOk(graph);
  const cel = elementForNode(rc.bpmn, "notify");
  const csub = rc.bpmn.slice(rc.bpmn.indexOf(`<bpmn:subProcess id="${cel}"`));
  const cio = csub.slice(0, csub.indexOf("</zeebe:ioMapping>"));
  assert(!cio.includes(`target="note"`), "the connector does not declare `note` node-local (so clearing it would write to root)");
  const creset = rc.bpmn.slice(rc.bpmn.indexOf(`id="${cel}_retry"`), rc.bpmn.indexOf("</bpmn:intermediateThrowEvent>", rc.bpmn.indexOf(`id="${cel}_retry"`)));
  assert(!creset.includes(`target="note"`), "the connector retry reset never clears `note` (would leak null to the shared root)");
  // The escalation controls ARE node-local for a connector, so the reset still clears them.
  for (const v of ["decision", "value", "escalationNote"]) {
    assert(new RegExp(`<zeebe:output source="=null" target="${v}" />`).test(creset), `the connector reset still clears the node-local escalation control '${v}'`);
  }
  // An agent, by contrast, DOES clear `note` on retry — it is node-local (AGENT_RESULT_LOCAL_VARS) —
  // and does so exactly once (the reset must not duplicate it).
  const ra = await compileOk(PRODUCER_GATE);
  const ael = elementForNode(ra.bpmn, "open");
  const areset = ra.bpmn.slice(ra.bpmn.indexOf(`id="${ael}_retry"`), ra.bpmn.indexOf("</bpmn:intermediateThrowEvent>", ra.bpmn.indexOf(`id="${ael}_retry"`)));
  const noteClears = areset.match(/<zeebe:output source="=null" target="note" \/>/g) ?? [];
  assertEquals(noteClears.length, 1, "the agent reset clears `note` exactly once (node-local, not duplicated)");
});

test("node scope: an agent node never declares the connector-only result metadata (no cross-kind leakage of CONNECTOR_RESULT_LOCAL_VARS)", async () => {
  // Fail-closed guard: the connector result vars are connector-specific; an agent node must not declare
  // them node-local (they are not part of an agent's completion contract), so the two localisation sets
  // stay disjoint-by-kind.
  const r = await compileOk(PRODUCER_GATE);
  const el = elementForNode(r.bpmn, "open");
  const sub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`));
  const io = sub.slice(0, sub.indexOf("</zeebe:ioMapping>"));
  for (const v of ["connectorOutcome", "connectorDedupeKey", "connectorDetail"]) {
    assert(!io.includes(`target="${v}"`), `the agent node does not declare connector-only '${v}'`);
  }
});

test("preflight (#866): the node subProcess asserts its runner-seeded nodeInputs FIRST at entry; the leaf carries no assert", async () => {
  const r = await compileOk(PRODUCER_GATE);
  const el = elementForNode(r.bpmn, "open");
  const sub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`));
  const subIo = sub.slice(0, sub.indexOf("</zeebe:ioMapping>"));
  const inputs = subIo.split("\n").filter((l) => l.includes("<zeebe:input"));
  assert(inputs[0]?.includes(`target="nodeInputsPresent"`), "the preflight is the subProcess's FIRST input, ahead of the config mappings");
  assert(subIo.includes(`nodeInputs.${el} is missing`), "the assert names the missing config so the incident is actionable");
  assert(subIo.includes(`target="appendPrompt"`) && subIo.includes(`target="nodeTimeout"`), "appendPrompt/nodeTimeout stay subProcess-scoped");
  const task = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:serviceTask id="${el}_task"`));
  assert(!task.slice(0, task.indexOf("</bpmn:serviceTask>")).includes("nodeInputsPresent"), "the leaf-level assert is gone");
});

test("preflight (#866, PR #2019 review): every repo-lock scope re-asserts nodeInputs FIRST, so a root-variable loss during the first-entry claim parks on an incident instead of skipping the lock", async () => {
  // The claim -> lock path never re-enters the node subProcess entry or the Retry reset, and a missing
  // `nodeInputs.<el>.lock` makes the lock gateway answer "no lock needed": the agent would run unlocked.
  const r = await compileOk(PRODUCER_GATE);
  const el = elementForNode(r.bpmn, "open");
  const lockSub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}_lock"`));
  const io = lockSub.slice(0, lockSub.indexOf("</zeebe:ioMapping>"));
  const inputs = io.split("\n").filter((l) => l.includes("<zeebe:input"));
  assert(inputs[0]?.includes(`target="nodeInputsPresent"`), "the lock subProcess asserts nodeInputs before its lock config mappings");
  assert(io.includes(`nodeInputs.${el} is missing`), "the lock-scope assert is the same actionable preflight");
});

test("retry-node: both escalations route decision=retry through a reset back to the task; the reset is not a scriptTask", async () => {
  const r = await compileOk(PRODUCER_GATE);
  const el = elementForNode(r.bpmn, "open");
  // Nested topology (Option A): each escalation (`__esc` timeout + `__contract`) grows its OWN retry
  // gate (`${esc}Rg`) whose Retry branch funnels to the one shared reset; there is no single `${el}_rg`.
  const escEl = `delivery-human-task__${el}__esc`;
  const contractEl = `delivery-human-task__${el}__contract`;
  assert(r.bpmn.includes(`<bpmn:exclusiveGateway id="${escEl}Rg"`), "the timeout escalation grows a retry gateway");
  assert(r.bpmn.includes(`<bpmn:exclusiveGateway id="${contractEl}Rg"`), "the contract escalation grows a retry gateway");
  assert(r.bpmn.includes(`=${el}_retryRequested = true`), "it reads the node-unique retry decision");
  assert(r.bpmn.includes(`<bpmn:intermediateThrowEvent id="${el}_retry" name="Reset for retry">`), "the reset is a none throw event");
  for (const suffix of ["esc", "contract"]) {
    const esc = escBlockForNodeSuffix(r.bpmn, "open", suffix);
    assert(esc.includes(`target="${el}_retryRequested"`), `the __${suffix} escalation publishes the retry decision`);
  }
  const reset = r.bpmn.slice(r.bpmn.indexOf(`id="${el}_retry"`), r.bpmn.indexOf("</bpmn:intermediateThrowEvent>", r.bpmn.indexOf(`id="${el}_retry"`)));
  for (const v of ["status", "summary", "question", "pr", "decision", "note", "value", "escalationNote"]) {
    assert(new RegExp(`target="${v}"`).test(reset), `the reset clears '${v}' from the previous attempt`);
  }
  assert(reset.includes(`target="appendPrompt"`), "the reset passes the operator note to the agent");
  // The guidance paragraph reads the escalation-specific `escalationNote` control — NEVER the plain
  // `note`, which is a plan.md worker RESULT field propagated into the same subProcess scope (PR #863
  // "Previously missed", deliveryGraphCompiler.ts:2156).
  const appendLine = reset.split("\n").find((l) => l.includes(`target="appendPrompt"`));
  assert(appendLine?.includes("escalationNote"), "the guidance reads the escalationNote control");
  assert(!/[( ]note[ )]/.test(appendLine.replaceAll("escalationNote", "")), "the guidance never reads the worker-result `note`");
});

test("retry-node: the reset clears the FULL declared agent result set, not only the five status fields", async () => {
  // Regression guard (PR #863 Copilot "Previously missed"): the reset hardcoded only
  // status/summary/question/output/error, while every field in AGENT_RESULT_LOCAL_VARS is declared
  // node-local and persists across attempts. A retried worker that omits an optional result field
  // (transcriptUrl, agentCheckpoint, a PR alias, exitCode, …) would otherwise let the previous
  // attempt's value republish downstream (stale transcript/PR) or surface in the next escalation. The
  // reset must clear the whole declared set — a class fix, not just the five named fields.
  const r = await compileOk(PRODUCER_GATE);
  const el = elementForNode(r.bpmn, "open");
  const reset = r.bpmn.slice(r.bpmn.indexOf(`id="${el}_retry"`), r.bpmn.indexOf("</bpmn:intermediateThrowEvent>", r.bpmn.indexOf(`id="${el}_retry"`)));
  // These are declared in AGENT_RESULT_LOCAL_VARS but are NOT emits of the fixture and NOT among the
  // old five-field hardcode, so each is a field the old reset left stale across a retry.
  for (const v of ["transcriptUrl", "agentCheckpoint", "prUrl", "pullRequest", "branch", "commits", "exitCode", "next_steps", "issue", "completed", "pushed", "truncated", "delta"]) {
    assert(new RegExp(`<zeebe:output source="=null" target="${v}" />`).test(reset), `the reset clears '${v}' from the previous attempt`);
  }
});

test("retry-node: the reset re-derives appendPrompt from the runner-seeded nodeInputs baseline, so retry notes never accumulate", async () => {
  // Regression guard (PR #863 adversarial review): the reset previously built on the LIVE
  // `appendPrompt`, which the subProcess seeds from `nodeInputs` only at ENTRY — so a second retry's
  // note appended onto the first retry's already-appended prompt, growing one stale "Operator
  // guidance…" paragraph per retry. The reset must read ONLY the runner-seeded baseline.
  const r = await compileOk(PRODUCER_GATE);
  const el = elementForNode(r.bpmn, "open");
  const reset = r.bpmn.slice(r.bpmn.indexOf(`id="${el}_retry"`), r.bpmn.indexOf("</bpmn:intermediateThrowEvent>", r.bpmn.indexOf(`id="${el}_retry"`)));
  const appendLine = reset.split("\n").find((l) => l.includes(`target="appendPrompt"`));
  assert(appendLine, "the reset writes appendPrompt");
  assert(appendLine.includes(`nodeInputs.${el}.appendPrompt`), "it builds on the runner-seeded baseline, not the live (note-carrying) appendPrompt");
  assert(!/is defined\(appendPrompt\)/.test(appendLine), "it never reads the live appendPrompt var");
});

test("escalation form structure: the delivery-escalation form has a `decision` select defaulting to `continue` with `continue`/`retry` options (so Retry is reachable in the Tasks UI)", async () => {
  // Regression guard (PR #863 Copilot "Previously missed", delivery-escalation.form:16): the compiled
  // tasks only reference the form by ID and the E2E completes tasks programmatically, so renaming/
  // removing the `decision` key or its `retry` option would leave the suite green yet make Retry
  // unavailable in the Tasks UI. Parse the actual form and assert its select key, values, and default —
  // the same contract the compiler's retry gateway reads (`decision = "retry"`).
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const formPath = fileURLToPath(new URL("../resources/forms/delivery-escalation.form", import.meta.url));
  const form = JSON.parse(readFileSync(formPath, "utf8")) as {
    components: { type: string; key?: string; defaultValue?: string; values?: { value: string }[] }[];
  };
  const select = form.components.find((c) => c.type === "select" && c.key === "decision");
  assert(select, "the form exposes a `decision` select the retry gateway keys off");
  assertEquals(select?.defaultValue, "continue", "the select defaults to `continue` (safe non-retry default)");
  const optionValues = (select?.values ?? []).map((v) => v.value).sort();
  assertEquals(optionValues.join(","), "continue,retry", "the select offers exactly `continue` and `retry`");
});

test("escalation form structure: the delivery-escalation value field states its single-emit boundary (a zero/multi-emit entry is discarded)", async () => {
  // Regression guard (PR #863 Copilot "Previously missed", delivery-escalation.form:32): the compiler
  // maps the operator's `value` onto an emit source ONLY when the node declares exactly one emit
  // (`resumableEmit` — with zero emits there is nothing to resume; with >1 a single value cannot
  // satisfy multiple distinct typed facts without corrupting them). The Tasks surface seeds no form
  // variables, so a `conditional.hide` on `emitMode` cannot fire (issue #772) — the static form cannot
  // disable the field per node. Its copy must therefore STATE the cardinality boundary, so an operator
  // never enters a value that is silently discarded.
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const formPath = fileURLToPath(new URL("../resources/forms/delivery-escalation.form", import.meta.url));
  const form = JSON.parse(readFileSync(formPath, "utf8")) as {
    components: { key?: string; label?: string; description?: string }[];
  };
  const value = form.components.find((c) => c.key === "value");
  assert(value, "the escalation form keeps its single `value` field");
  const copy = `${value?.label ?? ""}\n${value?.description ?? ""}`;
  assert(/exactly one (emitted )?fact/i.test(copy), "the value field copy states the single-emit boundary");
  assert(/more than one/i.test(copy) && /[Rr]etry/.test(copy), "the copy steers a multi-emit resolution to Retry (its value would be discarded)");
  assert(/emits nothing/i.test(copy), "the copy tells a zero-emit step to leave the field blank");
});

test("human form structure: the delivery-human-generic value field states its single-value boundary generically (human node AND wait-gate escalation)", async () => {
  // Regression guard (PR #863 review — "Use generic wording for wait-gate escalation forms"): the
  // generic form is rendered for the scheduled human node (single value-emit) AND for every NON-retry
  // escalation — notably a timed-out WAIT gate (`escalationTaskLines` with no `retryElement`). A wait
  // gate may emit an ARTIFACT (this very `value` field is then mapped onto `resolvedArtifact` via
  // `factSourceVar`) or declare MULTIPLE facts (multi-emit waits are allowed, not rejected). So the copy
  // must NOT assert the scheduled-human-node-only restrictions the old wording did ("a step that
  // publishes an artifact uses a dedicated form", "a step that must emit several facts is rejected at
  // authoring time") — those are false for the wait-gate case that shares this form. The copy must
  // describe the field generically and still tell a zero-emit step to leave it blank. Unlike the
  // escalation form there is no Retry SELECT here, so the copy must NOT steer to a "Retry" control.
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const formPath = fileURLToPath(new URL("../resources/forms/delivery-human-generic.form", import.meta.url));
  const form = JSON.parse(readFileSync(formPath, "utf8")) as {
    components: { key?: string; label?: string; description?: string }[];
  };
  const value = form.components.find((c) => c.key === "value");
  assert(value, "the generic human form keeps its single `value` field");
  const copy = `${value?.label ?? ""}\n${value?.description ?? ""}`;
  assert(/single value this (task|step) hands forward/i.test(copy), "the value field copy states the single-value boundary generically");
  assert(/wait gate/i.test(copy) && /artifact handle/i.test(copy), "the copy covers the shared wait-gate escalation case, where the value may be an artifact handle");
  assert(/blank when the step emits nothing|leave it blank/i.test(copy), "the copy tells a zero-emit step to leave the field blank");
  assert(!/dedicated form with a resolved-artifact field/i.test(copy), "the copy must not assert the human-node-only 'artifact uses a dedicated form' carve-out (false for a wait-gate artifact)");
  assert(!/[Rr]etry/.test(copy), "the generic form has no Retry select, so its copy must not steer to one");
});

test("escalation forms: service-node escalations attach delivery-escalation (retry select); human + wait-gate tasks keep the generic form", async () => {
  // Regression guard (PR #863 adversarial review): the retry Resolution select must render ONLY where
  // retry semantics exist. The wait-gate escalation (no retryElement) and the plain human node share
  // the generic form; the service timeout/contract escalations carry the select-bearing form.
  const r = await compileOk(PRODUCER_GATE);
  for (const suffix of ["esc", "contract"]) {
    const esc = escBlockForNodeSuffix(r.bpmn, "open", suffix);
    assert(esc.includes('formId="delivery-escalation"'), `the __${suffix} escalation attaches the retry-capable form`);
    assert(!esc.includes('formId="delivery-human-generic"'), `the __${suffix} escalation no longer shares the generic human form`);
  }
  const waitGraph = await compileOk({
    nodes: [
      { id: "open", kind: "agent", agent: { jobType: "senior:open" }, emits: [{ name: "pr", type: "pr" }] },
      { id: "merged", kind: "wait", wait: { kind: "pr", target: "open.pr", match: { prState: "merged" } } },
    ],
    edges: [{ from: "open.pr", to: "merged" }],
  });
  const waitEsc = escBlockForNodeSuffix(waitGraph.bpmn, "merged", "esc__wait");
  assert(waitEsc.includes('formId="delivery-human-generic"'), "the wait-gate escalation keeps the generic form (no retry semantics)");
  assert(!waitEsc.includes('formId="delivery-escalation"'), "no retry select on a wait-gate escalation");
  const humanGraph = await compileOk({ nodes: [{ id: "h", kind: "human", human: { prompt: "approve" } }], edges: [] });
  const humanTask = humanGraph.bpmn.slice(humanGraph.bpmn.indexOf("<bpmn:callActivity"), humanGraph.bpmn.indexOf("</bpmn:callActivity>"));
  // A no-emit human node is a pure acknowledgement — resolveHumanForm selects the ack form (no value
  // field), not the generic typed-emit form (PR #863 thread deliveryGraphCompiler.ts:1859).
  assert(humanTask.includes(`source='="delivery-human-ack"' target="formKey"`), "a no-emit human node uses the acknowledgement form");
  assert(!humanTask.includes('formId="delivery-escalation"'), "no retry select on a plain human step");
});

test("contract escalation context: carries the agent's own report, question, error, transcript and how to resolve", async () => {
  const r = await compileOk(PRODUCER_GATE);
  const esc = escBlockForNodeSuffix(r.bpmn, "open", "contract");
  for (const s of ["Agent report: ", "Agent question: ", "Error: ", "Transcript: ", "Retry this step", "Continue"]) {
    assert(esc.includes(s), `the context includes '${s}'`);
  }
});

// ── Issue #962: the first-class `agent.converge`/`agent.merge` completion policy LOWERING ──────────
// The flags validated but never acted (the production `staged-dfc122d107e9f86e` wedge: a `converge: true,
// merge: true` node completed, bound its `pr`, and NOTHING enrolled it — the downstream `wait[pr
// merged]` would have polled out its 3-day SLA). The compiler now lowers the policy to a real
// enrollment INSIDE the agent node's body: a `pr.delivery-connector` service task seated between the
// producer-contract gate's success flow and the node end, driving the SAME `submitPr` door an authored
// `connector[converge*]` node drives (no duplicated machinery).

test("#1029 every agent task maps EVERY result var (and declared emit source) out to the node scope explicitly", async () => {
  // Class guard: an agent task carrying ANY output mapping keeps its job result task-local under
  // Zeebe-parity semantics, so a result var with no explicit output never reaches the node scope the
  // enrollment / contract escalation / `<el>_<fact>` publication read (graph ea02c3162926).
  const graph = {
    name: "result propagation",
    nodes: [
      { id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "Open a PR.", converge: true, merge: true } },
      { id: "plain", kind: "agent", agent: { jobType: "senior:chore", prompt: "Do it." }, emits: [{ name: "report", type: "string" }] },
    ],
    edges: [],
  };
  const r = await compileOk(graph);
  for (const id of ["impl", "plain"]) {
    const el = elementForNode(r.bpmn, id);
    const start = r.bpmn.indexOf(`<bpmn:serviceTask id="${el}_task"`);
    const task = r.bpmn.slice(start, r.bpmn.indexOf("</bpmn:serviceTask>", start));
    const names = id === "plain" ? [...AGENT_RESULT_LOCAL_VARS, "report"] : AGENT_RESULT_LOCAL_VARS;
    for (const v of names) assert(task.includes(`target="${v}" />`), `${id}: result var ${v} is mapped out of the agent task`);
    assert(task.includes("$3/$4#$5"), `${id}: the pr output normalises a PR URL to owner/repo#N`);
  }
});

test("#962 converge+merge flags lower to an in-body converge-merge enrollment after the producer-contract gate", async () => {
  const graph = {
    name: "policy lowering",
    nodes: [
      { id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "Implement and open a PR.", converge: true, merge: true }, emits: [{ name: "pr", type: "pr" }] },
      { id: "merged", kind: "wait", wait: { kind: "pr", target: "impl.pr", match: { prState: "merged" } } },
    ],
    edges: [{ from: "impl.pr", to: "merged" }],
  };
  const r = await compileOk(graph);
  const el = elementForNode(r.bpmn, "impl");
  // The enrollment task exists INSIDE the agent node's subProcess, delegating to the canonical
  // connector worker (NOT a raw converge/merge job, NOT a second agent).
  assert(r.bpmn.includes(`<bpmn:callActivity id="${el}_enroll" name="Enroll PR into convergence (converge-merge)">`), "the lowered enrollment task exists");
  const enroll = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:callActivity id="${el}_enroll"`), r.bpmn.indexOf(`</bpmn:callActivity>`, r.bpmn.indexOf(`<bpmn:callActivity id="${el}_enroll"`)));
  assert(enroll.includes(`<zeebe:calledElement processId="converge-cell" propagateAllChildVariables="false" />`), "the enrollment calls the shared converge cell (#1813)");
  assert(enroll.includes('target="deliveryRunKey"'), "the enrollment passes the delivery-run key into the called cell (#1813)");
  // PR #1907 review: bound from the runner seed, never the bare `runKey` an agent `runKey` emit would shadow.
  assert(enroll.includes(`source="=nodeInputs.${el}.enrollment.runKey" target="deliveryRunKey"`), "the delivery-run key is bound from nodeInputs");
  assert(!enroll.includes("then runKey else"), "the enrollment never reads the (emit-shadowable) bare runKey");
  assert(enroll.includes(`<zeebe:input source='="${el}"' target="nodeElement" />`), "the enrollment names its caller node for progress attribution");
  for (const v of ["connectorOutcome", "connectorDedupeKey", "connectorDetail"]) assert(enroll.includes(`target="${v}" />`), `the cell returns ${v}`);
  // It is seated BETWEEN the contract gate's success flow and the node end: the gate no longer flows
  // straight to the end; the enrollment flows there instead.
  assert(r.bpmn.includes(`<bpmn:sequenceFlow id="${el}_g0" name="contract met" sourceRef="${el}_gate" targetRef="${el}_enroll"`), "the contract-met success flow routes INTO the enrollment");
  assert(!r.bpmn.includes(`sourceRef="${el}_gate" targetRef="${el}_unlockGw"`), "the contract gate no longer bypasses the enrollment");
  assert(r.bpmn.includes(`<bpmn:sequenceFlow id="${el}_e1" sourceRef="${el}_enroll" targetRef="${el}_unlockGw" />`), "the enrollment flows to the node end (through the repo-lock release, #1348)");
  // The enrollment binds the node's OWN `pr` (the result field / canonical pr emit share one
  // node-local variable) as the connector payload's `pr`, plus the self boundFacts entry the worker's
  // late-binding path resolves through.
  assert(enroll.includes('target="payload"'), "the enrollment seeds a payload");
  assert(enroll.includes('context put({}, "pr", if (is defined(pr)) then pr else null)'), "payload.pr binds the node's own pr value");
  assert(enroll.includes('target="boundFacts"'), "the enrollment carries the self boundFacts entry");
  assert(enroll.includes('{from: "impl", name: "pr", value:'), "the boundFacts entry names the node's own pr fact");
  // The enrollment config (target + dedupe key) is bound on the ENROLLMENT TASK's own ioMapping straight
  // from the runner's nodeInputs — NOT at subProcess scope, where an agent emit named `target`/`dedupeKey`
  // (valid emit names) or the retry reset could overwrite/clear it (PR #964 review).
  const sub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`), r.bpmn.indexOf("</zeebe:ioMapping>", r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`)));
  assert(enroll.includes(`source="=nodeInputs.${el}.enrollment.target" target="target"`), "the enrollment target is bound task-locally from nodeInputs");
  assert(enroll.includes(`source="=nodeInputs.${el}.enrollment.dedupeKey" target="dedupeKey"`), "the enrollment dedupe key is bound task-locally from nodeInputs");
  assert(!sub.includes(`target="target"`) && !sub.includes(`target="dedupeKey"`), "no subProcess-scoped target/dedupeKey seed an agent emit could clobber");
  // The connector's fixed result metadata is node-local on a policy-carrying agent (parallel policy
  // cells must not overwrite one shared root connectorOutcome).
  for (const v of ["connectorOutcome", "connectorDedupeKey", "connectorDetail"]) {
    assert(sub.includes(`target="${v}"`), `a policy-carrying agent declares connector result '${v}' node-local`);
  }
  // The enrollment is BOUNDED by its own interrupting timer onto the node's timeout escalation (the agent
  // task's boundary is withdrawn once the agent completes), so a stalled enrollment escalates (PR #964 review).
  assert(r.bpmn.includes(`<bpmn:boundaryEvent id="${el}_enrollBe" name="Enrollment timed out" attachedToRef="${el}_enroll">`), "the enrollment carries its own timeout boundary");
  assert(r.bpmn.includes(`<bpmn:timerEventDefinition id="${el}_enrollTed"><bpmn:timeDuration xsi:type="bpmn:tFormalExpression">=nodeTimeout</bpmn:timeDuration>`), "bounded by the node's timeout");
  assert(r.bpmn.includes(`<bpmn:sequenceFlow id="${el}_e2" sourceRef="${el}_enrollBe" targetRef="delivery-human-task__${el}__esc" />`), "a stalled enrollment routes onto the node's timeout escalation");
  // BOTH validated resume paths (timeout AND contract escalation) route through the enrollment, never
  // straight to the node end — a resumed PR is enrolled exactly like a first-pass one (PR #964 review).
  for (const esc of [`delivery-human-task__${el}__esc`, `delivery-human-task__${el}__contract`]) {
    assert(r.bpmn.includes(`<bpmn:sequenceFlow id="${esc}Vok" name="valid" sourceRef="${esc}Vg" targetRef="${el}_enroll">`), `${esc}'s validated resume routes through the enrollment`);
    assert(enroll.includes(`<bpmn:incoming>${esc}Vok</bpmn:incoming>`), `the enrollment declares ${esc}Vok as incoming`);
  }
  const end = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:endEvent id="${el}_end"`), r.bpmn.indexOf("</bpmn:endEvent>", r.bpmn.indexOf(`<bpmn:endEvent id="${el}_end"`)));
  assert(!end.includes("Vok"), "the node end declares no resume flow that now targets the enrollment");
  assert(r.bpmn.indexOf(`<bpmn:callActivity id="${el}_enroll"`) > r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`), "the enrollment is inside the node subProcess");
  assert(r.bpmn.indexOf(`<bpmn:callActivity id="${el}_enroll"`) < r.bpmn.indexOf(`<bpmn:endEvent id="${el}_end"`), "the enrollment precedes the node end");
});

test("#962 converge-only (no merge) lowers to the review-only `converge` target", async () => {
  const r = await compileOk({
    nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature", converge: true }, emits: [{ name: "pr", type: "pr" }] }],
    edges: [],
  });
  const el = elementForNode(r.bpmn, "impl");
  assert(r.bpmn.includes(`<bpmn:callActivity id="${el}_enroll" name="Enroll PR into convergence (converge)">`), "converge-only lowers to the review-only target");
  assert(!r.bpmn.includes("Enroll PR into convergence (converge-merge)"), "no merge without the merge flag");
});

test("#962 a converge node with NO fact-qualified outgoing edge still requires `pr` and routes BOTH Continue resumes through the enrollment", async () => {
  // PR #964 review: with no authored `impl.pr` consumer, `pr` was not a required emit, so both
  // escalations were non-resumable — Continue ended the node WITHOUT enrolling and a supplied `value`
  // was never mapped to `pr`. The implied enrollment is itself a required consumer of `pr`.
  const r = await compileOk({
    nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature", converge: true, merge: true }, emits: [{ name: "pr", type: "pr" }] }],
    edges: [],
  });
  const el = elementForNode(r.bpmn, "impl");
  assert(!r.bpmn.includes(`targetRef="${el}_unlockGw"`) || !r.bpmn.includes(`sourceRef="${el}_gate" targetRef="${el}_unlockGw"`), "contract gate never bypasses enrollment");
  for (const esc of [`delivery-human-task__${el}__esc`, `delivery-human-task__${el}__contract`]) {
    assert(r.bpmn.includes(`<bpmn:sequenceFlow id="${esc}Vok" name="valid" sourceRef="${esc}Vg" targetRef="${el}_enroll">`), `${esc}'s Continue resume is validated and routes through the enrollment`);
  }
  const end = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:endEvent id="${el}_end"`), r.bpmn.indexOf("</bpmn:endEvent>", r.bpmn.indexOf(`<bpmn:endEvent id="${el}_end"`)));
  assert(!end.includes("__esc") && !end.includes("__contract"), "no escalation path reaches the node end directly (enrollment cannot be bypassed)");
  assert(/(is defined\(pr\) and pr != null)/.test(r.bpmn), "the producer contract requires a non-null pr");
});

test("#962 a policy-LESS agent node compiles byte-identically to before (no enrollment, no connector locals)", async () => {
  const r = await compileOk({
    nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature" }, emits: [{ name: "pr", type: "pr" }] }],
    edges: [],
  });
  const el = elementForNode(r.bpmn, "impl");
  assert(!r.bpmn.includes(`${el}_enroll`), "no enrollment task without the policy flags");
  assert(r.bpmn.includes(`<bpmn:sequenceFlow id="${el}_g0" name="contract met" sourceRef="${el}_gate" targetRef="${el}_unlockGw"`), "the contract gate still flows straight to the node end (through the repo-lock release, #1348)");
  const sub = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`), r.bpmn.indexOf("</zeebe:ioMapping>", r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`)));
  assert(!sub.includes("enrollment.target"), "no enrollment config is seeded without the policy");
  for (const v of ["connectorOutcome", "connectorDedupeKey", "connectorDetail"]) {
    assert(!sub.includes(`target="${v}"`), `a policy-less agent never declares connector-only '${v}'`);
  }
});

test("#962 the preview's side-effect list includes the implied enrollment for each flag combination", async () => {
  // An operator approving a staged graph authorises EVERY side effect it will perform — the implied
  // enrollment must be listed alongside the agent job run, per flag combination.
  const both = await compileOk({
    nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature", converge: true, merge: true } }],
    edges: [],
  });
  const bothEffects = both.sideEffects.filter((s) => s.nodeId === "impl");
  assertEquals(bothEffects.length, 2, "the agent job run AND the implied enrollment are both listed");
  assertEquals(bothEffects[0].kind, "agent");
  assertEquals(bothEffects[1].kind, "connector");
  assert(bothEffects[1].description.includes("converge-merge"), "the implied enrollment names the converge-merge target");

  const convergeOnly = await compileOk({
    nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature", converge: true } }],
    edges: [],
  });
  const convergeEffects = convergeOnly.sideEffects.filter((s) => s.nodeId === "impl");
  assertEquals(convergeEffects.length, 2, "converge-only lists the implied enrollment too");
  assert(convergeEffects[1].description.includes("`converge`"), "the implied enrollment names the review-only target");
  assert(!convergeEffects[1].description.includes("converge-merge"), "converge-only does not promise a merge");

  const none = await compileOk({
    nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature" } }],
    edges: [],
  });
  assertEquals(none.sideEffects.length, 1, "a policy-less agent lists only its job run");
});

// PR #1021 review: the #1016 SLA-check controls (`<el>_slaExpired`/`_slaReason`) are root controls exactly
// like `contractMet` — a same-named agent emit would shadow the expiry flag node-locally, so they must
// grow collision-free too.
test("#1016 SLA-check controls grow collision-free against same-named agent emits", async () => {
  const r = await compileOk({
    name: "sla-control-collision",
    nodes: [
      {
        id: "open",
        kind: "agent",
        agent: { jobType: "senior:demo", prompt: "x" },
        emits: [
          { name: "n0_slaExpired", type: "boolean" },
          { name: "n0_slaReason", type: "string" },
        ],
      },
    ],
    edges: [],
  });
  assertEquals(elementForNode(r.bpmn, "open"), "n0");
  assert(r.bpmn.includes('source="=agentSlaExpired = true" target="n0_slaExpired_"'), "expiry flag output is grown");
  assert(r.bpmn.includes('source="=if (is defined(agentSlaReason)) then agentSlaReason else null" target="n0_slaReason_"'), "reason output is grown");
  assert(r.bpmn.includes(">=n0_slaExpired_ = true</bpmn:condition>"), "the expiry boundary reads the grown flag");
  assert(!r.bpmn.includes(">=n0_slaExpired = true</bpmn:condition>"), "the expiry boundary must NOT read the shadowed bare flag");
  assert(r.bpmn.includes("is defined(n0_slaReason_)"), "the escalation context reads the grown reason");
  assert(r.bpmn.includes("n0_slaExpired_ = true and is defined(n0_slaReason_)"), "the overrun reason is stated only once the SLA has actually expired (a stale within-budget check must not leak into a later enrollment-timeout escalation)");
});

// PR #1844 review: an agent may emit `claimCancelled`; the per-target claim outcome must land in a
// collision-free node control var, never the bare name a multi-instance output propagates over.
test("#1844 the claim outcome never reads or writes a bare `claimCancelled` an agent can emit", async () => {
  const r = await compileOk({
    name: "claim-control-collision",
    nodes: [{ id: "open", kind: "agent", agent: { jobType: "senior:demo", prompt: "x" }, emits: [{ name: "claimCancelled", type: "boolean" }, { name: "n0_claimOutcome", type: "boolean" }] }],
    edges: [],
  });
  const el = elementForNode(r.bpmn, "open");
  const start = r.bpmn.indexOf(`<bpmn:callActivity id="${el}_claim"`);
  const claim = r.bpmn.slice(start, r.bpmn.indexOf("</bpmn:callActivity>", start));
  assert(claim.includes(`target="${el}_claimOutcome_"`), "the outcome target is grown collision-free");
  assert(!claim.includes('target="claimCancelled"'), "never writes the bare emit name");
  assert(!/outputElement="[^"]*claimCancelled/.test(claim), "the output element reads the control var");
  const cond = claim.slice(claim.indexOf("<bpmn:completionCondition"));
  assert(!cond.slice(0, cond.indexOf("</bpmn:completionCondition>")).includes("claimCancelled"), "the completion condition reads the control var");
  assert(claim.includes('<zeebe:input source="=false" target="issueClaimedByUs" />'), "each target starts un-owned (no caller-scope ownership leak)");
  assert(claim.includes('<zeebe:input source="=false" target="claimTakeover" />'), "each target starts without a takeover");
  assert(claim.includes('propagateAllChildVariables="false"'), "the gate's child variables never propagate into the caller (only the explicit output does)");
});

// PR #1844 review: the engine's multi-instance call-activity completion propagates child variables even
// with explicit outputs unless propagateAllChildVariables="false" — every MI claim-gate call must set it.
test("#1844 every multi-instance issue-claim-gate call isolates the caller from the gate's variables", async () => {
  const { readFile } = await import("node:fs/promises");
  const xml = await readFile(new URL("../resources/processes/implement-cell.bpmn", import.meta.url), "utf8");
  const calls = [...xml.matchAll(/<zeebe:calledElement processId="issue-claim-gate"[^>]*>/g)].map((m) => m[0]);
  assert(calls.length > 0, "implement-cell calls the claim gate");
  for (const c of calls) assert(c.includes('propagateAllChildVariables="false"'), `isolated: ${c}`);
});

// PR #1021 review: the work SLA must start on ACTIVATION and never cancel a live job. The agent's SLA
// boundary is therefore a NON-interrupting cycle that only consults the ledger; the job is interrupted
// solely by the conditional boundary on the inner work subProcess once the check reports expiry.
test("#1016 an agent node's SLA boundary is non-interrupting and only an elapsed-since-activation expiry escalates", async () => {
  const r = await compileOk({
    name: "sla-shape",
    nodes: [{ id: "open", kind: "agent", agent: { jobType: "senior:demo", prompt: "x" } }],
    edges: [],
  });
  assert(!/<bpmn:boundaryEvent id="n0_be"/.test(r.bpmn) && !r.bpmn.includes("timeCycle"), "no boundary/cycle timer on the job: the SLA check never cancels it and never piles up");
  // Issue #1814 (option b): the serial timer→check loop lives in the shared `agent-work-sla` cell; the
  // caller forks ONE call to it alongside its own per-node agent task and passes the cadence as data.
  assert(/<bpmn:callActivity id="n0_slaCell"/.test(r.bpmn), "the SLA check loop is a call into the shared cell");
  assert(r.bpmn.includes(`<zeebe:calledElement processId="${AGENT_WORK_SLA_PROCESS_ID}" propagateAllChildVariables="false" />`), "the cell's variables never leak into the node");
  assert(/<bpmn:sequenceFlow id="n0_wl" sourceRef="n0_wfork" targetRef="n0_slaCell"/.test(r.bpmn), "the loop is forked alongside the task");
  assertEquals((r.bpmn.match(/targetRef="n0_slaCell"/g) ?? []).length, 1, "exactly one path arms the check loop");
  assert(r.bpmn.includes(`<zeebe:input source='="n0"' target="nodeElement" />`), "the cell is told which caller task to watch");
  assert(r.bpmn.includes('<zeebe:input source="=slaCheckEvery" target="slaCheckEvery" />'), "the capped cadence reaches the cell as data");
  assert(/<bpmn:serviceTask id="n0_task"[^>]*>\s*<bpmn:extensionElements>\s*<zeebe:taskDefinition type="senior:demo"/.test(r.bpmn), "the per-node agent task (static job type) stays in the caller");
  assert(/target="slaCheckEvery"/.test(r.bpmn), "the cadence is seeded on the node");
  assert(/<bpmn:endEvent id="n0_wend">.*<bpmn:terminateEventDefinition/.test(r.bpmn), "agent completion terminates the work scope, cancelling any pending SLA check");
  assert(/<bpmn:boundaryEvent id="n0_slaBe" [^>]*attachedToRef="n0_work"/.test(r.bpmn), "the escalation is reached via the work subProcess's expiry boundary");
  assert(!/<bpmn:boundaryEvent id="n0_slaBe"[^>]*cancelActivity="false"/.test(r.bpmn), "the expiry boundary interrupts the work");
  // PR #1792 review: Retry passes the claim-cancel check first; a non-cancelled retry re-arms the SLA.
  assert(r.bpmn.includes('sourceRef="n0_retry" targetRef="n0_rtGw"') && r.bpmn.includes('sourceRef="n0_rtGw" targetRef="n0_slaArm"'), "a retry re-arms the SLA before re-entering the work");
  assert(r.bpmn.includes('<zeebe:output source="=false" target="n0_slaExpired" />'), "arming clears a stale expiry so a Retry cannot re-fire it");
});

// #1031: a consumer of a `merge: true` agent must not activate before the merge fact is bound — in
// the compiled BPMN the consumer is reachable from the producer ONLY through the `wait[pr, merged]`
// gate (which binds `mergedSha`), and an ungated edge is rejected at compile.
test("#1031 a consumer of a `merge: true` agent activates only after the merged-PR gate", async () => {
  const nodes = [
    { id: "fix", kind: "agent", agent: { jobType: "senior:feature", prompt: "fix it", converge: true, merge: true }, emits: [{ name: "pr", type: "pr" }] },
    { id: "landed", kind: "wait", wait: { kind: "pr", target: "fix.pr", match: { prState: "merged" } } },
    { id: "after", kind: "agent", agent: { jobType: "senior:feature", prompt: "promote the check" } },
  ];
  const ungated = await compileDeliveryGraph({ name: "m", nodes, edges: [{ from: "fix.pr", to: "landed" }, { from: "fix", to: "after" }] });
  assert(!ungated.ok, "an edge from a merge node straight to its consumer must not compile");

  const r = await compileOk({ name: "m", nodes, edges: [{ from: "fix.pr", to: "landed" }, { from: "landed", to: "after" }] });
  const fix = elementForNode(r.bpmn, "fix");
  const gate = elementForNode(r.bpmn, "landed");
  const after = elementForNode(r.bpmn, "after");
  const flows = [...r.bpmn.matchAll(/<bpmn:sequenceFlow [^>]*sourceRef="([^"]+)" targetRef="([^"]+)"/g)].map((m) => [m[1], m[2]]);
  assert(!flows.some(([s, t]) => s === fix && t === after), "no flow from the merge producer straight to the consumer");
  // Walk backwards from the consumer at the top level: every path to the producer passes the gate.
  const preds = (n: string) => flows.filter(([, t]) => t === n).map(([s]) => s);
  const seen = new Set<string>();
  const stack = [after];
  while (stack.length > 0) {
    const n = stack.pop() ?? "";
    if (n === gate || seen.has(n)) continue;
    seen.add(n);
    assert(n !== fix, "the consumer is reachable from the merge producer without passing the merged-PR gate");
    stack.push(...preds(n));
  }
  assert(r.bpmn.includes('target="mergedSha"'), "the gate binds the merge fact");
});

test("#1028 a converge/merge agent's lowered enrollment marks its self-bound pr fact skipped from the node-local status", async () => {
  const graph = {
    name: "skip-enroll",
    nodes: [
      { id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "Implement.", converge: true, merge: true }, emits: [{ name: "pr", type: "pr" }] },
      { id: "gate", kind: "wait", wait: { kind: "pr", target: "impl.pr", match: { prState: "merged" } } },
    ],
    edges: [{ from: "impl.pr", to: "gate" }],
  };
  const r = await compileOk(graph);
  const el = elementForNode(r.bpmn, "impl");
  const task = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:callActivity id="${el}_enroll"`));
  const bound = task.slice(0, task.indexOf("</bpmn:callActivity>"));
  assert(/target="boundFacts"/.test(bound), "the enrollment carries a boundFacts input");
  assert(bound.includes('status = "skipped"') || bound.includes("status = &quot;skipped&quot;"), "the self-bound fact keys off the node-local status");
  assert(bound.includes("skipped: true"), "a skipped agent's self-bound fact carries skipped: true");
});

// PR #1302 review (thread r4942850393): skip provenance must propagate THROUGH a wait — an agent that
// skips completes `wait[issue, closed-by-pr-merged]` as skipped, and that wait's emitted `pr` must then
// carry the skip marker into a downstream wait probe AND a downstream connector's boundFacts.
test("#1028 a skipped wait publishes its skip marker so wait/connector consumers of its facts skip too", async () => {
  const r = await compileOk({
    name: "skip-chain",
    nodes: [
      { id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "Implement." }, emits: [{ name: "issue", type: "string" }] },
      { id: "closed", kind: "wait", wait: { kind: "issue", target: "impl.issue", match: { issueState: "closed-by-pr-merged" } }, emits: [{ name: "pr", type: "pr" }] },
      { id: "merged", kind: "wait", wait: { kind: "pr", target: "closed.pr", match: { prState: "merged" } } },
      { id: "conv", kind: "connector", connector: { target: "nano-workforce:converge", payload: { pr: "closed.pr" } } },
    ],
    edges: [
      { from: "impl.issue", to: "closed" },
      { from: "closed.pr", to: "merged" },
      { from: "closed.pr", to: "conv" },
    ],
  });
  const closed = elementForNode(r.bpmn, "closed");
  const merged = elementForNode(r.bpmn, "merged");
  const conv = elementForNode(r.bpmn, "conv");
  assert(r.bpmn.includes(`target="nodeSkipped_${closed}"`), "the wait publishes its skip marker");
  assert(r.bpmn.includes("=if (is defined(waitSkipped) and waitSkipped = true) then true else null"), "the marker keys off the TYPED waitSkipped flag");
  assert(!r.bpmn.includes("starts with(string(detail)"), "a diagnostic detail string never drives the skip marker (PR #1302 review)");
  // A skipped wait's emits publish null, so its diagnostic `detail` can never be read as a value downstream.
  assert(r.bpmn.includes(`then null else if (is defined(closingPr)) then closingPr else null" target="${closed}_pr"`), "a skipped wait releases no emitted value");
  const sub = (el: string) => {
    const s = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`));
    return s.slice(0, s.indexOf("</zeebe:ioMapping>"));
  };
  assert(sub(merged).includes(`nodeSkipped_${closed} = true`), "the downstream wait probe is marked skipped from the upstream wait");
  assert(/target="boundFacts"/.test(sub(conv)) && sub(conv).includes(`nodeSkipped_${closed} = true`), "the connector's bound fact is marked skipped");
});

// PR #1302 review (thread r4943728772): a skipped agent must still populate a required emit its outgoing
// guards route on — an exhaustive `approved == true`/`== false` split with no default would otherwise
// strand the run at the exclusive gateway on `approved: null`.
test("#1028 a skipped agent is not exempted from a required emit that drives its outgoing guards", async () => {
  const r = await compileOk({
    name: "skip-guard",
    nodes: [
      { id: "decide", kind: "agent", agent: { jobType: "senior:feature", prompt: "Decide." }, emits: [{ name: "approved", type: "boolean" }, { name: "note", type: "string" }] },
      { id: "yes", kind: "connector", connector: { target: "nano-workforce:converge", payload: { a: "decide.approved", n: "decide.note" } } },
      { id: "no", kind: "connector", connector: { target: "nano-workforce:converge", payload: { a: "decide.approved" } } },
    ],
    edges: [
      { from: "decide.approved", to: "yes", when: "decide.approved", equals: true },
      { from: "decide.approved", to: "no", when: "decide.approved", equals: false },
      { from: "decide.note", to: "yes", when: "decide.approved", equals: true },
    ],
  });
  const m = r.bpmn.match(/<zeebe:output source='([^']*is defined\(approved\)[^']*)' target="[^"]*contractMet[^"]*"/);
  assert(m, "the producer gate is rendered");
  const cond = (m[1] ?? "").replaceAll("&quot;", '"');
  assert(!cond.includes('status = "skipped") or (is defined(approved)'), "the routing fact is not skip-exempt");
  assert(cond.includes("(is defined(approved) and approved != null)"), "the routing fact must be non-null");
  // `nano-workforce:converge` is not a converge target, so its consumer ignores a skip (thread r4947287755).
  assert(cond.includes("(is defined(note) and note != null)") && !cond.includes('status = "skipped") or (is defined(note)'), "a fact bound only into a skip-unaware connector is not skip-exempt");
});

// PR #1302 adversarial review: a ROUTING-ONLY guard fact (node-level edges, never a required emit)
// must also be gated non-null, or a skipped agent strands the exhaustive split the same way.
test("#1028 a skipped agent must populate a routing-only guard fact on node-level edges", async () => {
  const r = await compileOk({
    name: "skip-guard-routing-only",
    nodes: [
      { id: "decide", kind: "agent", agent: { jobType: "senior:feature", prompt: "Decide." }, emits: [{ name: "approved", type: "boolean" }] },
      { id: "yes", kind: "agent", agent: { jobType: "senior:feature", prompt: "Yes." } },
      { id: "no", kind: "agent", agent: { jobType: "senior:feature", prompt: "No." } },
    ],
    edges: [
      { from: "decide", to: "yes", when: "decide.approved", equals: true },
      { from: "decide", to: "no", when: "decide.approved", equals: false },
    ],
  });
  const m = r.bpmn.match(/<zeebe:output source='([^']*is defined\(approved\)[^']*)' target="[^"]*contractMet[^"]*"/);
  assert(m, "the producer gate covers the routing-only guard fact");
  const cond = (m[1] ?? "").replaceAll("&quot;", '"');
  assert(cond.includes("(is defined(approved) and approved != null)"), "the routing-only fact must be non-null");
  assert(cond.includes('not(is defined(status) and status = "skipped") or (is defined(approved) and approved != null)'), "a skipped agent must populate the routing-only fact; a normal completion may omit it (#731)");
});

// PR #1302 review (thread r4946856575): `waitSkipped` must stay node-local to EACH wait — seeded on the
// enclosing wait scope, not only inside its probeLoop — so a skipped wait can never leak a stale `true`
// via the run root into a later wait that times out and resumes without re-probing.
test("#1028 waitSkipped is seeded null on every wait's enclosing scope (no stale skip across waits)", async () => {
  const r = await compileOk({
    name: "skip-then-timeout",
    nodes: [
      { id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "Implement." }, emits: [{ name: "issue", type: "string" }] },
      { id: "closed", kind: "wait", wait: { kind: "issue", target: "impl.issue", match: { issueState: "closed-by-pr-merged" } }, emits: [{ name: "pr", type: "pr" }] },
      { id: "merged", kind: "wait", wait: { kind: "pr", target: "closed.pr", match: { prState: "merged" } }, emits: [{ name: "mergedSha", type: "string" }] },
    ],
    edges: [
      { from: "impl.issue", to: "closed" },
      { from: "closed.pr", to: "merged" },
    ],
  });
  for (const id of ["closed", "merged"]) {
    const el = elementForNode(r.bpmn, id);
    const s = r.bpmn.slice(r.bpmn.indexOf(`<bpmn:subProcess id="${el}"`));
    const io = s.slice(0, s.indexOf("</zeebe:ioMapping>"));
    assert(io.includes('<zeebe:input source="=null" target="waitSkipped" />'), `${id} seeds waitSkipped on its own enclosing scope`);
  }
});

// PR #1302 review (thread r4947287755): a required emit is skip-exempt only when EVERY consumer handles a
// skip. A non-converge connector ignores the skip marker and would dispatch with the null input, so a
// skipped agent must still populate a fact it consumes; a converge connector or a wait may take the skip.
test("#1028 a required emit consumed by a skip-unaware connector is not skip-exempt", async () => {
  const gateFor = (bpmn: string, fact: string): string => {
    const m = bpmn.match(new RegExp(`<zeebe:output source='([^']*is defined\\(${fact}\\)[^']*)' target="[^"]*contractMet[^"]*"`));
    assert(m, "the producer gate is rendered");
    return (m[1] ?? "").replaceAll("&quot;", '"');
  };
  const graph = (consumers: Record<string, unknown>[]) => ({
    name: "skip-consumers",
    nodes: [{ id: "a", kind: "agent", agent: { jobType: "senior:feature", prompt: "Do." }, emits: [{ name: "pr", type: "pr" }] }, ...consumers],
    edges: consumers.map((c) => ({ from: "a.pr", to: String(c.id) })),
  });
  const slack = { id: "notify", kind: "connector", connector: { target: "slack", payload: { pr: "a.pr" } } };
  const conv = { id: "conv", kind: "connector", connector: { target: "converge-merge", payload: { pr: "a.pr" } } };
  const wait = { id: "w", kind: "wait", wait: { kind: "pr", target: "a.pr", match: { prState: "merged" } } };
  const slackOnly = gateFor((await compileOk(graph([slack]))).bpmn, "pr");
  assert(!slackOnly.includes('status = "skipped") or (is defined(pr)'), "a slack consumer keeps the non-null gate");
  const mixed = gateFor((await compileOk(graph([conv, slack]))).bpmn, "pr");
  assert(!mixed.includes('status = "skipped") or (is defined(pr)'), "one skip-unaware consumer keeps the gate");
  const aware = gateFor((await compileOk(graph([conv, wait]))).bpmn, "pr");
  assert(aware.includes('status = "skipped") or (is defined(pr)'), "converge + wait consumers take the skip");
});

// PR #1302 adversarial review: the lowered converge/merge enrollment of a policy-flagged agent is an
// edgeless skip-aware consumer of `pr`, so a skipped `converge: true` agent may still leave `pr` null —
// unless a skip-unaware edge consumer also binds it.
test("#1028 a policy-flagged agent's edgeless enrollment keeps pr skip-exempt", async () => {
  const gateFor = (bpmn: string): string => {
    const m = bpmn.match(/<zeebe:output source='([^']*is defined\(pr\)[^']*)' target="[^"]*contractMet[^"]*"/);
    assert(m, "the producer gate is rendered");
    return (m[1] ?? "").replaceAll("&quot;", '"');
  };
  const agent = { id: "a", kind: "agent", agent: { jobType: "senior:feature", prompt: "Do.", converge: true }, emits: [{ name: "pr", type: "pr" }] };
  const alone = gateFor((await compileOk({ name: "flag-alone", nodes: [agent], edges: [] })).bpmn);
  assert(alone.includes('status = "skipped") or (is defined(pr)'), "the enrollment alone takes the skip");
  const slack = { id: "notify", kind: "connector", connector: { target: "slack", payload: { pr: "a.pr" } } };
  const withSlack = gateFor((await compileOk({ name: "flag-slack", nodes: [agent, slack], edges: [{ from: "a.pr", to: "notify" }] })).bpmn);
  assert(!withSlack.includes('status = "skipped") or (is defined(pr)'), "a slack consumer still keeps the gate");
});

// PR #1302 review (thread r4948720822): a skipped wait publishes null for its own emits, so a wait is a
// skip-aware consumer only when every fact-qualified consumer downstream of it is (transitively) too.
test("#1028 a wait feeding a skip-unaware consumer does not grant the skip exemption", async () => {
  const gateFor = (bpmn: string): string => {
    const m = bpmn.match(/<zeebe:output source='([^']*is defined\(issue\)[^']*)' target="[^"]*contractMet[^"]*"/);
    assert(m, "the producer gate is rendered");
    return (m[1] ?? "").replaceAll("&quot;", '"');
  };
  const graph = (sinkTarget: string) => ({
    name: `chain-${sinkTarget}`,
    nodes: [
      { id: "a", kind: "agent", agent: { jobType: "senior:feature", prompt: "Do." }, emits: [{ name: "issue", type: "url" }] },
      { id: "w", kind: "wait", wait: { kind: "issue", target: "a.issue", match: { issueState: "closed-by-pr-merged" } }, emits: [{ name: "pr", type: "pr" }] },
      { id: "sink", kind: "connector", connector: { target: sinkTarget, payload: { pr: "w.pr" } } },
    ],
    edges: [
      { from: "a.issue", to: "w" },
      { from: "w.pr", to: "sink" },
    ],
  });
  const slack = gateFor((await compileOk(graph("slack"))).bpmn);
  assert(!slack.includes('status = "skipped") or (is defined(issue)'), "wait → slack keeps the non-null gate");
  const conv = gateFor((await compileOk(graph("converge-merge"))).bpmn);
  assert(conv.includes('status = "skipped") or (is defined(issue)'), "wait → converge takes the skip");
});

// PR #1302 review (threads r4949120311, r4949120463): a converge connector can declare emits, which a
// skipped connector publishes as null — so it is skip-aware only when its own consumers are too; and the
// transitive check is memoised so a reconverging graph compiles in linear, not exponential, time.
test("#1028 an emitting converge connector feeding a skip-unaware consumer does not grant the skip exemption", async () => {
  const gateFor = (bpmn: string): string => {
    const m = bpmn.match(/<zeebe:output source='([^']*is defined\(pr\)[^']*)' target="[^"]*contractMet[^"]*"/);
    assert(m, "the producer gate is rendered");
    return (m[1] ?? "").replaceAll("&quot;", '"');
  };
  const graph = (sinkTarget: string) => ({
    name: `cvg-chain-${sinkTarget}`,
    nodes: [
      { id: "a", kind: "agent", agent: { jobType: "senior:feature", prompt: "Do." }, emits: [{ name: "pr", type: "pr" }] },
      { id: "c", kind: "connector", connector: { target: "converge-merge", payload: { pr: "a.pr" } }, emits: [{ name: "pr", type: "pr" }] },
      { id: "sink", kind: "connector", connector: { target: sinkTarget, payload: { pr: "c.pr" } } },
    ],
    edges: [
      { from: "a.pr", to: "c" },
      { from: "c.pr", to: "sink" },
    ],
  });
  const slack = gateFor((await compileOk(graph("slack"))).bpmn);
  assert(!slack.includes('status = "skipped") or (is defined(pr)'), "converge → slack keeps the non-null gate");
  const conv = gateFor((await compileOk(graph("converge"))).bpmn);
  assert(conv.includes('status = "skipped") or (is defined(pr)'), "converge → converge takes the skip");
});

test("#1028 the skip-aware traversal is memoised across reconverging waits", () => {
  // 40 diamond layers: 2^40 paths unmemoised (never finishes), ~80 node visits memoised.
  const layers = 40;
  const nodes: Parameters<typeof skipExemptEmits>[1][number][] = [];
  const edges: { fromNode: string; fromFact: string; to: string }[] = [];
  let prev = ["a"];
  for (let i = 0; i < layers; i++) {
    const layer = [`l${i}x`, `l${i}y`];
    for (const id of layer) {
      nodes.push({ id, kind: "wait", wait: { kind: "issue", target: `${prev[0]}.issue`, match: { issueState: "closed-by-pr-merged" } }, emits: [{ name: "issue", type: "url" }] });
      for (const p of prev) edges.push({ fromNode: p, fromFact: "issue", to: id });
    }
    prev = layer;
  }
  nodes.push({ id: "sink", kind: "connector", connector: { target: "converge", payload: {} } });
  for (const p of prev) edges.push({ fromNode: p, fromFact: "issue", to: "sink" });
  // Each wait binds only `prev[0]`'s fact, so the cross edges are not binding-specific and the
  // exemption is (correctly) withheld — the point here is that the traversal terminates quickly.
  const started = Date.now();
  const exempt = skipExemptEmits({ id: "a", kind: "agent", agent: {} }, nodes, edges);
  assert(!exempt.has("issue"), "a non-binding cross edge withholds the exemption");
  assert(Date.now() - started < 1000, "the memoised traversal stays linear");
});

// PR #1302 review r4949884875: a skipped wait/converge connector publishes null for its emits, so a
// guarded split on them with no default would strand at the gateway — no skip exemption upstream.
test("#1028 a wait or converge connector with guards but no default does not grant the skip exemption", () => {
  for (const mid of [
    { id: "m", kind: "wait", wait: { kind: "issue", target: "a.issue", match: { issueState: "closed-by-pr-merged" } }, emits: [{ name: "approved", type: "boolean" }] },
    { id: "m", kind: "connector", connector: { target: "converge", payload: { pr: "a.issue" } }, emits: [{ name: "approved", type: "boolean" }] },
  ] as Parameters<typeof skipExemptEmits>[1][number][]) {
    const nodes: Parameters<typeof skipExemptEmits>[1][number][] = [
      mid,
      { id: "t", kind: "connector", connector: { target: "converge", payload: {} } },
      { id: "f", kind: "connector", connector: { target: "converge", payload: {} } },
    ];
    const guarded = [
      { fromNode: "a", fromFact: "issue", to: "m" },
      { fromNode: "m", to: "t", when: "m.approved == true" },
      { fromNode: "m", to: "f", when: "m.approved == false" },
    ];
    assert(!skipExemptEmits({ id: "a", kind: "agent", agent: {} }, nodes, guarded).has("issue"), `${mid.kind}: guarded split without default keeps the gate`);
    const withDefault = [guarded[0], guarded[1], { fromNode: "m", to: "f", default: true }];
    assert(skipExemptEmits({ id: "a", kind: "agent", agent: {} }, nodes, withDefault).has("issue"), `${mid.kind}: a default branch keeps the skip exemption`);
  }
});

// PR #1302 review (human answer on escalation 3518): evaluate the compiled `pr` clause of the producer
// gate for the three outcomes — skipped+null accepted, done+null rejected, done+PR accepted.
test("#1028 the producer gate accepts a skipped null pr and requires pr for every other outcome", async () => {
  const agent = { id: "a", kind: "agent", agent: { jobType: "senior:feature", prompt: "Do.", converge: true }, emits: [{ name: "pr", type: "pr" }] };
  const bpmn = (await compileOk({ name: "skip-eval", nodes: [agent], edges: [] })).bpmn;
  const m = bpmn.match(/<zeebe:output source='([^']*is defined\(pr\)[^']*)' target="[^"]*contractMet[^"]*"/);
  assert(m, "the producer gate is rendered");
  const gate = (m?.[1] ?? "").replaceAll("&quot;", '"');
  const clause = '((is defined(status) and status = "skipped") or (is defined(pr) and pr != null))';
  assert(gate.includes(clause), `the pr clause is the skip-or-present form, got: ${gate}`);
  // Tiny, exact evaluator for this clause's grammar (is defined / = / != null / and / or).
  const evalClause = (vars: Record<string, unknown>): boolean => {
    const def = (k: string): boolean => k in vars && vars[k] !== undefined;
    return (def("status") && vars.status === "skipped") || (def("pr") && vars.pr !== null);
  };
  assertEquals(evalClause({ status: "skipped", pr: null }), true, "skipped with a null pr is accepted");
  assertEquals(evalClause({ status: "skipped" }), true, "skipped with no pr is accepted");
  assertEquals(evalClause({ status: "done", pr: null }), false, "done with a null pr is rejected");
  assertEquals(evalClause({ status: "opened" }), false, "opened with no pr is rejected");
  assertEquals(evalClause({ status: "done", pr: "o/r#1" }), true, "done with a PR is accepted");
});

// PR #1302 review r4951061834: the exemption is binding-specific — a consumer that does not take its
// skip-aware target from the skipped fact runs despite the null, so the fact keeps its non-null gate.
test("#1028 the skip exemption requires the consumer to bind the fact as its target", () => {
  const a = { id: "a", kind: "agent", agent: {} } as const;
  const edge = [{ fromNode: "a", fromFact: "pr", to: "w" }];
  const wait = (target: string): Parameters<typeof skipExemptEmits>[1][number][] => [{ id: "w", kind: "wait", wait: { kind: "pr", target, match: { prState: "merged" } } } as Parameters<typeof skipExemptEmits>[1][number]];
  assert(!skipExemptEmits(a, wait("o/r#123"), edge).has("pr"), "a wait on a literal keeps the gate");
  assert(skipExemptEmits(a, wait("a.pr"), edge).has("pr"), "a wait bound to a.pr is exempt");
  const conn = (payload: Record<string, unknown>): Parameters<typeof skipExemptEmits>[1][number][] => [{ id: "w", kind: "connector", connector: { target: "converge", payload } } as Parameters<typeof skipExemptEmits>[1][number]];
  assert(!skipExemptEmits(a, conn({ pr: "o/r#1" }), edge).has("pr"), "a converge connector on a literal keeps the gate");
  assert(!skipExemptEmits(a, conn({ pr: "b.pr" }), edge).has("pr"), "a converge connector bound to another input keeps the gate");
  assert(skipExemptEmits(a, conn({ pr: "a.pr" }), edge).has("pr"), "a converge connector bound to a.pr is exempt");
  assert(skipExemptEmits(a, conn({}), edge).has("pr"), "an omitted payload.pr auto-binds the sole pr fact");
  const twoIn = [...edge, { fromNode: "b", fromFact: "pr", to: "w" }];
  assert(!skipExemptEmits(a, conn({}), twoIn).has("pr"), "an ambiguous auto-bind keeps the gate");
  // Transitive: a wait bound to a.pr feeding a wait that polls a literal keeps the gate.
  const chain = [
    { id: "w", kind: "wait", wait: { kind: "pr", target: "a.pr", match: { prState: "merged" } }, emits: [{ name: "pr", type: "pr" }] },
    { id: "x", kind: "wait", wait: { kind: "pr", target: "o/r#9", match: { prState: "merged" } } },
  ] as Parameters<typeof skipExemptEmits>[1][number][];
  assert(!skipExemptEmits(a, chain, [...edge, { fromNode: "w", fromFact: "pr", to: "x" }]).has("pr"), "transitive literal keeps the gate");
});

// PR #1302 review r4958029495: a skipped MULTI-emit wait publishes null for every emit, so its ready
// exits must let the typed `waitSkipped` flag bypass the value-presence checks (a normal completion still
// needs every fact bound) — otherwise it polls until escalation.
test("#1028 a skipped multi-emit wait can take its ready exits without its emitted facts", async () => {
  const r = await compileOk({
    name: "skip-multi-emit-wait",
    nodes: [
      { id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "Implement." }, emits: [{ name: "pr", type: "pr" }] },
      { id: "merged", kind: "wait", wait: { kind: "pr", target: "impl.pr", match: { prState: "merged" } }, emits: [{ name: "mergedSha", type: "string" }, { name: "note", type: "string" }] },
    ],
    edges: [{ from: "impl.pr", to: "merged" }],
  });
  const el = elementForNode(r.bpmn, "merged");
  // The in-loop ready exit is the shared cell's (fact check as data, skip bypass included — see
  // wait-probe.bpmn); the caller's boundary exit is generated per node.
  assert(r.bpmn.includes('target="requiredFacts"'), "the cell receives the required facts");
  for (const flow of [`${el}_i7`]) {
    const m = r.bpmn.match(new RegExp(`<bpmn:sequenceFlow id="${flow}"[^>]*><bpmn:conditionExpression[^>]*>([^<]*)<`));
    assert(m, `${flow} is rendered`);
    const cond = m[1] ?? "";
    assert(cond.startsWith("=ready = true and ((is defined(waitSkipped) and waitSkipped = true) or ("), `${flow} lets a skip bypass the fact checks: ${cond}`);
    assert(cond.includes("mergedSha != null"), `${flow} still requires the facts on a normal completion`);
  }
});

// PR #1302 review r4958029524: a skipped connector's no-op returns non-null diagnostics
// (`connectorOutcome`/`connectorDetail`); a connector emitting either must publish null on skip, so a
// downstream wait bound to it skips instead of probing a diagnostic string.
test("#1028 a skipped connector publishes null for its emits (no diagnostic leaks downstream)", async () => {
  const r = await compileOk({
    name: "skip-connector-emits",
    nodes: [
      { id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "Implement." }, emits: [{ name: "pr", type: "pr" }] },
      { id: "conv", kind: "connector", connector: { target: "nano-workforce:converge-merge", payload: { pr: "impl.pr" } }, emits: [{ name: "connectorOutcome", type: "string" }, { name: "connectorDetail", type: "string" }, { name: "approved", type: "boolean" }] },
    ],
    edges: [{ from: "impl.pr", to: "conv" }],
  });
  const el = elementForNode(r.bpmn, "conv");
  for (const f of ["connectorOutcome", "connectorDetail"]) {
    assert(
      r.bpmn.includes(`source='=if (is defined(connectorOutcome) and connectorOutcome = "skipped") then null else if (is defined(${f})) then ${f} else null' target="${el}_${f}"`),
      `the skipped connector's ${f} emit publishes null`,
    );
  }
});

test("issue #1201: only an agent cell that hands a PR onward lowers the post-push PR reconcile", async () => {
  const withPr = await compileOk(PRODUCER_GATE);
  const el = elementForNode(withPr.bpmn, "open");
  assert(withPr.bpmn.includes(`<bpmn:serviceTask id="${el}_prr"`) && withPr.bpmn.includes('type="pr.reconcile-delivery-pr"'), "the pr-producing cell lowers the reconcile");
  assert(withPr.bpmn.includes(`__prReconcile.branch:open`), "the reconcile carries the runner-resolved branch placeholder");
  const prr = withPr.bpmn.match(new RegExp(`<bpmn:serviceTask id="${el}_prr"[\\s\\S]*?</bpmn:serviceTask>`));
  assert(prr && !prr[0].includes("zeebe:output"), "the reconcile maps NO outputs: an unchanged result write would leak out of the node scope");
  const g0 = withPr.bpmn.match(new RegExp(`<bpmn:sequenceFlow id="${el}_g0"[^>]*>(.*?)</bpmn:sequenceFlow>`, "s"));
  assert(g0 && g0[1].includes(`${el}_contractMet = true or (`), "the producer gate re-evaluates the contract over the reconciled result");
  const plain = await compileOk({ name: "plain", nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature" } }], edges: [] });
  assert(!plain.bpmn.includes("pr.reconcile-delivery-pr"), "a cell with no PR hand-off lowers no reconcile");
  const plainG0 = plain.bpmn.match(/<bpmn:sequenceFlow id="[^"]*_g0"[^>]*>(.*?)<\/bpmn:sequenceFlow>/s);
  assert(!plainG0 || !plainG0[1].includes(" or ("), "a cell without a reconcile keeps the bare contract-met gate");
});

test("#1201 a converge/merge agent with NO declared emits still requires a non-null pr in its contract (enrollment's implicit requirement)", async () => {
  const graph = {
    name: "implicit pr contract",
    nodes: [
      { id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "Open a PR.", converge: true, repository: "o/r", baseBranch: "main" } },
      { id: "plain", kind: "agent", agent: { jobType: "senior:chore", prompt: "Do it." } },
    ],
    edges: [],
  };
  const r = await compileOk(graph);
  const impl = contractMetExpr(r.bpmn, elementForNode(r.bpmn, "impl"));
  assert(impl.includes("(is defined(pr) and pr != null)"), "an enrolling agent's contract requires a non-null pr, so `opened` + null pr enters the reconcile");
  assert(impl.includes('status = "skipped") or (is defined(pr) and pr != null)'), "a skipped enrolling agent stays exempt (enrollment binds a skipped fact)");
  assert(!contractMetExpr(r.bpmn, elementForNode(r.bpmn, "plain")).includes("is defined(pr)"), "a non-enrolling agent gains no implicit pr requirement");
});

// Issue #1335: a policy-carrying agent's lowered enrollment runs the connector worker inside the agent
// body, so a skipped enrollment's diagnostics (`connectorOutcome`/`connectorDetail`) must not publish
// through the agent's emits into a downstream wait either.
test("#1335 a skipped enrollment's connector diagnostics never publish through a policy agent's emits", async () => {
  const r = await compileOk({
    name: "skip-enrollment-emits",
    nodes: [
      { id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "Implement.", converge: true, repository: "o/r", baseBranch: "main" }, emits: [{ name: "pr", type: "pr" }, { name: "connectorDetail", type: "string" }, { name: "approved", type: "boolean" }] },
    ],
    edges: [],
  });
  const el = elementForNode(r.bpmn, "impl");
  assert(
    r.bpmn.includes(`source='=if (is defined(connectorOutcome) and connectorOutcome = "skipped") then null else if (is defined(connectorDetail)) then connectorDetail else null' target="${el}_connectorDetail"`),
    "the skipped enrollment's connectorDetail publishes null",
  );
  // PR #1443 review: only connector-owned metadata is masked — the agent's own routing/data facts
  // (a populated `approved`, `pr`) survive a skipped enrollment so a no-default split still routes.
  assert(r.bpmn.includes(`source="=if (is defined(approved)) then approved else null" target="${el}_approved"`), "a routing fact survives the enrollment skip");
  assert(r.bpmn.includes(`source="=if (is defined(pr)) then pr else null" target="${el}_pr"`), "a data fact survives the enrollment skip");
  const plain = await compileOk({ name: "plain-agent-emits", nodes: [{ id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "x" }, emits: [{ name: "note", type: "string" }] }], edges: [] });
  assert(!plain.bpmn.includes('connectorOutcome = "skipped"'), "a non-enrolling agent's emits are unmasked");
});

test("#1495 review: a `wait[pr released]` emitted `releasedTag` reads the probe's releasedTag bind, not `detail`", async () => {
  const graph = {
    name: "release gate",
    nodes: [
      { id: "rel", kind: "wait", wait: { kind: "pr", target: "o/r#3", match: { prState: "released", package: "p" } }, emits: [{ name: "releasedTag", type: "string" }] },
      { id: "issue", kind: "wait", wait: { kind: "issue", target: "o/r#9", match: { issueState: "closed-by-pr-merged" } } },
      { id: "after", kind: "agent", agent: { jobType: "senior:feature", prompt: "x" } },
    ],
    edges: [{ from: "rel.releasedTag", to: "after" }, { from: "issue", to: "after" }],
  };
  const r = await compileOk(graph);
  const lifts = r.bpmn.match(/then releasedTag else null" target="releasedTag"/g) ?? [];
  assertEquals(lifts.length, 1, "only the pr wait lifts releasedTag out of its probe loop");
  assert(/then releasedTag else null" target="n\d+_releasedTag"/.test(r.bpmn), "the emit reads releasedTag");
  assert(!/then detail else null" target="n\d+_releasedTag"/.test(r.bpmn), "the emit never reads diagnostic detail");
});

// #1495 review (human ask): the `released` gate must not change how an existing-shape graph resolves its
// PR. A graph that references the producer's `pr` by node name compiles unchanged, and switching the
// gate to `released` binds its target from the SAME emitted `<producer>_pr` variable.
test("#1495 review: a `wait[pr released]` resolves its target PR exactly like the existing `merged` gate", async () => {
  const graphFor = (match: Record<string, string>) => ({
    name: "m",
    nodes: [
      { id: "fix", kind: "agent", agent: { jobType: "senior:feature", prompt: "fix it", converge: true, merge: true }, emits: [{ name: "pr", type: "pr" }] },
      { id: "landed", kind: "wait", wait: { kind: "pr", target: "fix.pr", match } },
      { id: "after", kind: "agent", agent: { jobType: "senior:feature", prompt: "next" } },
    ],
    edges: [{ from: "fix.pr", to: "landed" }, { from: "landed", to: "after" }],
  });
  const merged = await compileOk(graphFor({ prState: "merged" }));
  const released = await compileOk(graphFor({ prState: "released", package: "p" }));
  const fix = elementForNode(merged.bpmn, "fix");
  assertEquals(elementForNode(released.bpmn, "fix"), fix, "same producer element id");
  assertEquals(elementForNode(released.bpmn, "landed"), elementForNode(merged.bpmn, "landed"), "same gate element id");
  const refs = (bpmn: string) => [...bpmn.matchAll(new RegExp(`<zeebe:input source='[^']*\\b${fix}_pr\\b[^']*' target="[^"]+"`, "g"))].map((m) => m[0]);
  const mergedRefs = refs(merged.bpmn);
  assert(mergedRefs.length > 0, "the merged gate binds its target from the emitted producer pr");
  assertEquals(refs(released.bpmn), mergedRefs, "the released gate binds the same emitted PR the same way");
});

test("#1887 wait[pr] replacement handoff: the adopted replacement PR is the node's bound pr fact downstream", async () => {
  const graph = {
    name: "pr -> replacement hand-off",
    nodes: [
      { id: "landed", kind: "wait", wait: { kind: "pr", target: "o/r#1618", match: { prState: "merged" }, onTimeout: "escalate" }, emits: [{ name: "pr", type: "pr" }] },
      { id: "released", kind: "wait", wait: { kind: "pr", target: "landed.pr", match: { prState: "merged" } } },
    ],
    edges: [{ from: "landed.pr", to: "released" }],
  };
  const r = await compileOk(graph);
  assert(r.bpmn.includes('source="=if (is defined(closingPr)) then closingPr else null" target="closingPr"'), "the pr wait lifts the probe's closingPr bind");
  assert(
    r.bpmn.includes('source="=if (is defined(waitSkipped) and waitSkipped = true) then null else if (is defined(closingPr)) then closingPr else null" target="n0_pr"'),
    "the pr emit publishes the bound (replacement) PR",
  );
  assert(r.bpmn.includes('target="boundFacts"'), "the downstream wait late-binds the threaded pr fact");
});

test("every delivery-human cell input is a reserved human fact name (issue #1916: no emit/metadata collision)", async () => {
  const r = await compileDeliveryGraph({ nodes: [{ id: "h", kind: "human", human: { prompt: "approve", formKey: "bespoke-approval" }, emits: [{ name: "verdict", type: "string" }] }] });
  assert(r.ok, JSON.stringify(r));
  const block = humanCellBlock(r.bpmn, humanTaskSubEl(r.bpmn));
  const targets = [...block.matchAll(/<zeebe:input [^>]*target="([^"]+)"/g)].map((m) => m[1]);
  assert(targets.length > 0, "the cell call carries inputs");
  for (const t of targets) assert((HUMAN_CELL_INPUT_VARS as readonly string[]).includes(t), `cell input '${t}' must be in HUMAN_CELL_INPUT_VARS`);
});

test("every variable the delivery-human cell writes is a reserved human fact name (issue #1916: humanOutcome cannot shadow an answer)", async () => {
  const { readFile } = await import("node:fs/promises");
  const cell = await readFile(new URL("../resources/processes/delivery-human.bpmn", import.meta.url), "utf8");
  const written = [...cell.matchAll(/<zeebe:output [^>]*target="([^"]+)"/g)].map((m) => m[1]);
  assert(written.includes("humanOutcome"), "the cell marks its outcome");
  const reserved = reservedDeliveryFactNames("human");
  for (const t of written) {
    assert((HUMAN_CELL_WRITTEN_VARS as readonly string[]).includes(t), `cell write '${t}' must be in HUMAN_CELL_WRITTEN_VARS`);
    assert(reserved.includes(t), `cell write '${t}' must be reserved for human emits`);
  }
  // The empty-answer case: a human emitting `humanOutcome` is rejected at authoring time, so the cell's
  // "completed" can never be published as (or satisfy the required-fact gate for) a blank answer.
  const errs = validateDeliveryGraph({
    nodes: [{ id: "h", kind: "human", human: { prompt: "p", formKey: "bespoke-approval" }, emits: [{ name: "humanOutcome", type: "string" }] }],
  });
  assert(errs.some((e) => e.code === "invalid-fact-name"), JSON.stringify(errs));
});
