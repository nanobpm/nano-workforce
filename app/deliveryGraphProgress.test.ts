// Unit coverage for the per-node progress projection of a running delivery graph (issue #1055):
// engine element instances / variables / user tasks / incidents → per-node state, bound facts, last
// probe, child PR run keys and open escalation.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  waitProbeNodeElement,
  deriveNodeProgress,
  pollEveryFromSeed,
  ENGINE_MAX_CALLS,
  ENGINE_MAX_IN_FLIGHT,
  createReadLimiter,
  ENGINE_SEARCH_PAGE,
  type ElementInstanceFact,
  owningNodeElement,
  prKeyOf,
  type ResolvedNodeRef,
  readEngineFacts,
  renderProgressMermaid,
  type VariableFact,
} from "./deliveryGraphProgress.ts";
import { DELIVERY_CONNECTOR_PROCESS_ID, LOCK_DRAIN_GATE_PROCESS_ID } from "./deliveryGraphCompiler.ts";
import { DEFAULT_PROBE_POLL_EVERY } from "./readiness.ts";
import { DELIVERY_HUMAN_PROCESS_ID } from "./deliveryHuman.ts";

const PIK = "100";
const NODES: ResolvedNodeRef[] = [
  { id: "gate", kind: "wait", element: "n0", emits: [], dependsOn: [] },
  { id: "build", kind: "agent", element: "n1", emits: [{ name: "pr", type: "pr" }], dependsOn: ["gate"] },
  { id: "landed", kind: "wait", element: "n2", emits: [{ name: "mergedSha", type: "string" }], dependsOn: ["build"] },
  { id: "ok", kind: "human", element: "n3", emits: [], dependsOn: ["landed"] },
];

test("owningNodeElement maps inner and human-task element ids to their node element", () => {
  const els = new Set(["n1", "n12"]);
  assert.equal(owningNodeElement("n1", els), "n1");
  assert.equal(owningNodeElement("n1_task", els), "n1");
  assert.equal(owningNodeElement("n12_probeLoop", els), "n12");
  assert.equal(owningNodeElement("delivery-human-task__n12__esc", els), "n12");
  assert.equal(owningNodeElement("delivery-human-task__n1", els), "n1");
  assert.equal(owningNodeElement("Start", els), null);
  assert.equal(owningNodeElement("gwj_end", els), null);
});

test("prKeyOf normalises keys, URLs and objects", () => {
  assert.equal(prKeyOf("nanobpm/nano-coder#340"), "nanobpm/nano-coder#340");
  assert.equal(prKeyOf("https://github.com/nanobpm/nano-coder/pull/340"), "nanobpm/nano-coder#340");
  assert.equal(prKeyOf({ url: "https://github.com/a/b/pull/2" }), "a/b#2");
  assert.equal(prKeyOf("not a pr"), null);
  assert.equal(prKeyOf(7), null);
});

test("derives satisfied / active / pending, bound facts, child runs and the last probe", () => {
  const nodes = deriveNodeProgress({
    nodes: NODES,
    processInstanceKey: PIK,
    elements: [
      { elementId: "n0", elementInstanceKey: "1", state: "COMPLETED" },
      { elementId: "n1", elementInstanceKey: "2", state: "COMPLETED" },
      { elementId: "n2", elementInstanceKey: "3", state: "ACTIVE" },
      { elementId: "n2_probeLoop", elementInstanceKey: "4", state: "COMPLETED" },
      { elementId: "n2_probeLoop", elementInstanceKey: "5", state: "ACTIVE" },
      { elementId: "n2_waitPoll", elementInstanceKey: "6", state: "ACTIVE" },
    ],
    variables: [
      { name: "n1_pr", value: '"nanobpm/nano-coder#340"', scopeKey: PIK },
      { name: "ready", value: "false", scopeKey: "4" },
      { name: "detail", value: '"open"', scopeKey: "4" },
      { name: "ready", value: "false", scopeKey: "5" },
      { name: "detail", value: '"still open"', scopeKey: "5" },
      { name: "observed", value: '{"prState":"open"}', scopeKey: "5" },
    ],
    userTasks: [],
    incidents: [],
    pollEveryByNode: { landed: "PT5M" },
  });
  const by = new Map(nodes.map((n) => [n.id, n]));
  assert.equal(by.get("gate")?.state, "satisfied");
  assert.equal(by.get("build")?.state, "satisfied");
  assert.deepEqual(by.get("build")?.boundFacts, { pr: "nanobpm/nano-coder#340" });
  assert.deepEqual(by.get("build")?.childRunKeys, ["nanobpm/nano-coder#340"]);
  const landed = by.get("landed");
  assert.equal(landed?.state, "active");
  assert.deepEqual(landed?.activeElements, ["n2_probeLoop", "n2_waitPoll"]);
  assert.deepEqual(landed?.lastProbe, { ready: false, detail: "still open", observed: { prState: "open" } });
  assert.equal(landed?.pollEvery, "PT5M");
  assert.equal(by.get("ok")?.state, "pending");
  assert.equal(by.get("ok")?.pollEvery, null);
});

test("an escalation twin parks the node as escalated; a human node's own task stays active", () => {
  const nodes = deriveNodeProgress({
    nodes: NODES,
    processInstanceKey: PIK,
    elements: [
      { elementId: "n1", elementInstanceKey: "2", state: "ACTIVE" },
      { elementId: "delivery-human-task__n1__esc", elementInstanceKey: "7", state: "ACTIVE" },
      { elementId: "n3", elementInstanceKey: "8", state: "ACTIVE" },
      { elementId: "delivery-human-task__n3", elementInstanceKey: "9", state: "ACTIVE" },
    ],
    variables: [],
    userTasks: [
      { userTaskKey: "u1", elementId: "delivery-human-task__n1__esc" },
      { userTaskKey: "u2", elementId: "delivery-human-task__n3" },
    ],
    incidents: [],
  });
  const by = new Map(nodes.map((n) => [n.id, n]));
  assert.equal(by.get("build")?.state, "escalated");
  assert.deepEqual(by.get("build")?.escalation, { userTaskKey: "u1", elementId: "delivery-human-task__n1__esc", reason: "timeout" });
  assert.equal(by.get("ok")?.state, "active");
  assert.equal(by.get("ok")?.escalation?.reason, "human");
});

test("an incident fails the node; an ended instance skips unreached nodes; a terminated body is skipped", () => {
  const nodes = deriveNodeProgress({
    nodes: NODES,
    processInstanceKey: PIK,
    elements: [
      { elementId: "n0", elementInstanceKey: "1", state: "TERMINATED" },
      { elementId: "n1", elementInstanceKey: "2", state: "ACTIVE" },
      { elementId: "n1_task", elementInstanceKey: "3", state: "ACTIVE" },
    ],
    variables: [],
    userTasks: [],
    incidents: [{ incidentKey: "i1", elementId: "n1_task", errorType: "JOB_NO_RETRIES", errorMessage: "boom" }],
    instanceEnded: true,
  });
  const by = new Map(nodes.map((n) => [n.id, n]));
  assert.equal(by.get("gate")?.state, "skipped");
  assert.equal(by.get("build")?.state, "failed");
  assert.deepEqual(by.get("build")?.incident, { incidentKey: "i1", elementId: "n1_task", errorType: "JOB_NO_RETRIES", errorMessage: "boom" });
  assert.deepEqual(by.get("build")?.activeElements, ["n1_task"]);
  assert.equal(by.get("ok")?.state, "skipped");
});

test("renderProgressMermaid appends one state class per node", () => {
  const nodes = deriveNodeProgress({ nodes: NODES, processInstanceKey: PIK, elements: [], variables: [], userTasks: [], incidents: [] });
  const out = renderProgressMermaid('flowchart TD\n  n0["gate"]\n', nodes);
  assert.match(out, /classDef active /);
  assert.match(out, /\n {2}class n0 pending\n/);
  assert.match(out, /\n {2}class n3 pending\n$/);
});

test("lastProbe never attributes a run-root probe result (no provenance) to a wait", () => {
  const base = {
    nodes: NODES,
    processInstanceKey: PIK,
    variables: [
      { name: "ready", value: "true", scopeKey: PIK },
      { name: "detail", value: '"merged"', scopeKey: PIK },
    ],
    userTasks: [],
    incidents: [],
  };
  // Wait A (n0) completed with a root-propagated result; wait B (n2) just started and has not probed.
  const out = deriveNodeProgress({
    ...base,
    elements: [
      { elementId: "n0", elementInstanceKey: "1", state: "COMPLETED" },
      { elementId: "n2", elementInstanceKey: "3", state: "ACTIVE" },
      { elementId: "n2_probeLoop", elementInstanceKey: "5", state: "ACTIVE" },
    ],
  });
  assert.equal(out.find((n) => n.id === "landed")?.lastProbe, null);
  assert.equal(out.find((n) => n.id === "gate")?.lastProbe, null);
});

test("an expired wait's `__esc__wait` twin is classified as a timeout escalation", () => {
  const out = deriveNodeProgress({
    nodes: NODES,
    processInstanceKey: PIK,
    elements: [{ elementId: "n2", elementInstanceKey: "3", state: "ACTIVE" }],
    variables: [],
    userTasks: [{ userTaskKey: "u9", elementId: "delivery-human-task__n2__esc__wait" }],
    incidents: [],
  });
  const landed = out.find((n) => n.id === "landed");
  assert.equal(landed?.escalation?.reason, "timeout");
  assert.equal(landed?.state, "escalated");
});

test("issue #1362 review: a lock-drain gate task re-keyed onto `<el>_lockDrain` is a timeout escalation", () => {
  const nodes = [{ id: "step", kind: "agent" as const, element: "n0", emits: [], dependsOn: [] }];
  const out = deriveNodeProgress({
    nodes,
    processInstanceKey: PIK,
    elements: [{ elementId: "n0", elementInstanceKey: "3", state: "ACTIVE" }],
    variables: [],
    userTasks: [{ userTaskKey: "u9", elementId: "n0_lockDrain" }],
    incidents: [],
  });
  const step = out.find((n) => n.id === "step");
  assert.equal(step?.escalation?.reason, "timeout");
  assert.equal(step?.escalation?.elementId, "n0_lockDrain");
  assert.equal(step?.state, "escalated");
});

test("a queue-wait `__esc__queue` twin is classified as a capacity escalation", () => {
  const out = deriveNodeProgress({
    nodes: NODES,
    processInstanceKey: PIK,
    elements: [{ elementId: "n2", elementInstanceKey: "3", state: "ACTIVE" }],
    variables: [],
    userTasks: [{ userTaskKey: "u9", elementId: "delivery-human-task__n2__esc__queue" }],
    incidents: [],
  });
  const landed = out.find((n) => n.id === "landed");
  assert.equal(landed?.escalation?.reason, "capacity");
  assert.equal(landed?.state, "escalated");
});

test("a no-emits converge connector reports the PR it resolved from its task-local inputs", () => {
  const nodes = [{ id: "merge", kind: "connector" as const, element: "n5", emits: [], dependsOn: [] }];
  const mk = (payload: string, boundFacts: string) =>
    deriveNodeProgress({
      nodes,
      processInstanceKey: PIK,
      elements: [
        { elementId: "n5", elementInstanceKey: "50", state: "COMPLETED" },
        { elementId: "n5_connector", elementInstanceKey: "51", state: "COMPLETED" },
      ],
      variables: [
        { name: "target", value: '"converge-merge"', scopeKey: "51" },
        { name: "payload", value: payload, scopeKey: "51" },
        { name: "boundFacts", value: boundFacts, scopeKey: "51" },
      ],
      userTasks: [],
      incidents: [],
    })[0]?.childRunKeys;
  assert.deepEqual(mk('{"pr":"o/r#7"}', "[]"), ["o/r#7"]);
  assert.deepEqual(mk("{}", '[{"from":"impl","name":"pr","value":"https://github.com/o/r/pull/8"}]'), ["o/r#8"]);
  assert.deepEqual(mk('{"pr":"impl.pr"}', '[{"from":"impl","name":"pr","value":"o/r#9"}]'), ["o/r#9"]);
});

test("lastProbe reads the node element scope when the result propagated there", () => {
  const out = deriveNodeProgress({
    nodes: NODES,
    processInstanceKey: PIK,
    elements: [
      { elementId: "n0", elementInstanceKey: "1", state: "ACTIVE" },
      { elementId: "n2", elementInstanceKey: "3", state: "ACTIVE" },
    ],
    variables: [{ name: "ready", value: "true", scopeKey: "3" }],
    userTasks: [],
    incidents: [],
  });
  assert.deepEqual(out.find((n) => n.id === "landed")?.lastProbe, { ready: true, detail: null, observed: null });
});

test("an agent's node-local PR result is visible (no-emits agent, and an emitting agent before publish)", () => {
  for (const emits of [[], [{ name: "pr", type: "pr" }]]) {
    for (const name of ["pr", "prUrl", "pullRequest"]) {
      const out = deriveNodeProgress({
        nodes: [{ id: "impl", kind: "agent", element: "n7", emits, dependsOn: [] }],
        processInstanceKey: PIK,
        elements: [
          { elementId: "n7", elementInstanceKey: "70", state: "ACTIVE" },
          { elementId: "n7_task", elementInstanceKey: "71", state: "COMPLETED" },
        ],
        variables: [{ name, value: '"https://github.com/o/r/pull/11"', scopeKey: "70" }],
        userTasks: [],
        incidents: [],
      });
      assert.deepEqual(out[0]?.childRunKeys, ["o/r#11"], `${name} with ${emits.length} emits`);
    }
  }
});

test("truncated variable previews are treated as absent, never parsed as complete values", () => {
  const out = deriveNodeProgress({
    nodes: NODES,
    processInstanceKey: PIK,
    elements: [
      { elementId: "n1", elementInstanceKey: "2", state: "COMPLETED" },
      { elementId: "n2", elementInstanceKey: "3", state: "ACTIVE" },
    ],
    variables: [
      { name: "n2_mergedSha", value: '"abc', scopeKey: PIK, isTruncated: true },
      { name: "n1_pr", value: '"o/r#1', scopeKey: PIK, isTruncated: true },
      { name: "ready", value: "tr", scopeKey: "3", isTruncated: true },
    ],
    userTasks: [],
    incidents: [],
  });
  const landed = out.find((n) => n.id === "landed");
  assert.deepEqual(landed?.boundFacts, {});
  assert.equal(landed?.lastProbe, null);
  assert.deepEqual(out.find((n) => n.id === "build")?.childRunKeys, []);
});

test("a __proto__ fact name or wait-node id is kept as an own property, not swallowed by the prototype setter", () => {
  const nodes = deriveNodeProgress({
    nodes: [
      { id: "__proto__", kind: "wait", element: "n0", emits: [], dependsOn: [] },
      { id: "b", kind: "agent", element: "n1", emits: [{ name: "__proto__", type: "string" }], dependsOn: [] },
    ],
    processInstanceKey: PIK,
    elements: [{ elementId: "n1", elementInstanceKey: "2", state: "COMPLETED" }],
    variables: [{ name: "n1___proto__", value: '"x"', scopeKey: PIK }],
    userTasks: [],
    incidents: [],
    pollEveryByNode: JSON.parse('{"__proto__":"PT1M"}'),
  });
  assert.equal(Object.hasOwn(nodes[1]?.boundFacts ?? {}, "__proto__"), true);
  assert.equal(JSON.stringify(nodes[1]?.boundFacts), '{"__proto__":"x"}');
  assert.equal(nodes[0]?.pollEvery, "PT1M");
});

test("an unconfigured wait node never reads an inherited cadence (falls back to the default)", () => {
  const nodes = deriveNodeProgress({
    nodes: [{ id: "constructor", kind: "wait", element: "n0", emits: [], dependsOn: [] }],
    processInstanceKey: PIK, elements: [], variables: [], userTasks: [], incidents: [], pollEveryByNode: {},
  });
  assert.equal(nodes[0]?.pollEvery, DEFAULT_PROBE_POLL_EVERY);
});

/** A fake engine that, like the real one behind the urban client, answers every search with ONE page. */
function pagedEngine(all: { elements: ElementInstanceFact[]; variables: VariableFact[] }) {
  const one = <T>(rows: T[]): T[] => rows.slice(0, ENGINE_SEARCH_PAGE);
  return {
    searchProcessInstances: async (f: { parentProcessInstanceKey?: string } = {}) => (f.parentProcessInstanceKey === undefined ? [{ state: "ACTIVE" }] : []),
    searchElementInstances: async (f: { elementId?: string; state?: string } = {}) =>
      one(all.elements.filter((e) => (f.elementId === undefined || e.elementId === f.elementId) && (f.state === undefined || e.state === f.state)).map((e) => ({ ...e, processInstanceKey: PIK }))),
    getElementInstance: async (k: string) => {
      const e = all.elements.find((x) => x.elementInstanceKey === k);
      return e ? { ...e, processInstanceKey: PIK } : null;
    },
    searchVariables: async (f: { scopeKey?: string; name?: string } = {}) =>
      one(
        all.variables
          .filter((v) => (f.scopeKey === undefined || v.scopeKey === f.scopeKey) && (f.name === undefined || v.name === f.name))
          .map((v, i) => ({ ...v, variableKey: v.variableKey ?? String(i), processInstanceKey: PIK, isTruncated: v.isTruncated === true })),
      ),
    searchUserTasks: async () => [],
    searchIncidents: async () => [],
  };
}

test("a run with more variables and element instances than one page still yields complete facts and states", async () => {
  const elements: ElementInstanceFact[] = [
    { elementId: "n0", elementInstanceKey: "1", state: "COMPLETED" },
    { elementId: "n1", elementInstanceKey: "2", state: "COMPLETED" },
    { elementId: "n1_task", elementInstanceKey: "3", state: "COMPLETED" },
    { elementId: "n2", elementInstanceKey: "4", state: "ACTIVE" },
  ];
  const variables: VariableFact[] = [];
  // 300 unrelated element instances and variables listed FIRST: a single broad page would hold only these.
  for (let i = 0; i < 300; i++) {
    elements.unshift({ elementId: `other_${i}`, elementInstanceKey: String(1000 + i), state: "COMPLETED" });
    variables.push({ name: `noise${i}`, value: "1", scopeKey: PIK });
  }
  // The wait's ONE probeLoop scope, with repeated poll task/timer instances inside it (the real shape).
  elements.push(
    { elementId: "n2_probeLoop", elementInstanceKey: "5", state: "ACTIVE" },
    { elementId: "n2_task", elementInstanceKey: "6", state: "COMPLETED" },
    { elementId: "n2_waitPoll", elementInstanceKey: "7", state: "COMPLETED" },
    { elementId: "n2_task", elementInstanceKey: "8", state: "COMPLETED" },
    { elementId: "n2_waitPoll", elementInstanceKey: "9", state: "ACTIVE" },
  );
  variables.push(
    { name: "ready", value: "false", scopeKey: "5" },
    { name: "detail", value: '"newest"', scopeKey: "5" },
    { name: "n1_pr", value: '"a/b#7"', scopeKey: PIK },
    { name: "pr", value: '"a/b#8"', scopeKey: "3" },
    { name: "nodeInputs", value: JSON.stringify({ n2: { probePollEvery: "PT5M" } }), scopeKey: PIK },
  );
  const read = await readEngineFacts(pagedEngine({ elements, variables }), PIK, NODES);
  assert.equal(read.truncated, false);
  const nodes = deriveNodeProgress({ nodes: NODES, processInstanceKey: PIK, ...read, pollEveryByNode: { landed: "PT5M" } });
  const by = new Map(nodes.map((n) => [n.id, n]));
  assert.equal(by.get("gate")?.state, "satisfied");
  assert.equal(by.get("build")?.state, "satisfied");
  assert.deepEqual(by.get("build")?.boundFacts, { pr: "a/b#7" });
  assert.deepEqual(by.get("build")?.childRunKeys, ["a/b#7", "a/b#8"]);
  assert.equal(by.get("landed")?.state, "active");
  assert.deepEqual(by.get("landed")?.lastProbe, { ready: false, detail: "newest", observed: null });
});

test("a narrowed read that still fills a whole page is reported as truncated", async () => {
  const elements: ElementInstanceFact[] = [{ elementId: "n2", elementInstanceKey: "4", state: "ACTIVE" }];
  const variables: VariableFact[] = [];
  for (let i = 0; i < ENGINE_SEARCH_PAGE + 5; i++) {
    elements.push({ elementId: "n2_probeLoop", elementInstanceKey: String(10 + i), state: "COMPLETED" });
    variables.push({ name: "ready", value: "false", scopeKey: String(10 + i) });
  }
  const read = await readEngineFacts(pagedEngine({ elements, variables }), PIK, NODES);
  assert.equal(read.truncated, true);
});

test("a re-entered wait picks its newest probeLoop instance by numeric (BigInt) key order, never lexical order", () => {
  for (const [older, newer] of [["9", "10"], ["2251799813685249", "2251799813685250"]] as const) {
    const out = deriveNodeProgress({
      nodes: NODES,
      processInstanceKey: PIK,
      elements: [
        { elementId: "n2", elementInstanceKey: "3", state: "ACTIVE" },
        { elementId: "n2_probeLoop", elementInstanceKey: newer, state: "ACTIVE" },
        { elementId: "n2_probeLoop", elementInstanceKey: older, state: "COMPLETED" },
      ],
      variables: [
        { name: "ready", value: "true", scopeKey: older },
        { name: "detail", value: '"stale"', scopeKey: older },
        { name: "ready", value: "false", scopeKey: newer },
        { name: "detail", value: '"newest"', scopeKey: newer },
      ],
      userTasks: [],
      incidents: [],
    });
    assert.deepEqual(out.find((n) => n.id === "landed")?.lastProbe, { ready: false, detail: "newest", observed: null }, `${older} vs ${newer}`);
  }
});

test("a live wait reads each poll's overwrite of its ONE probeLoop scope (repeated _task/_waitPoll inside it)", async () => {
  // Real compiled shape: one ACTIVE `n2_probeLoop`; polls loop `_task` → `_gw` → `_waitPoll` → `_task`
  // INSIDE it, each overwriting the null-seeded `ready`/`detail`/`observed` in that one scope. Run-root
  // probe vars (another wait's result) must never be attributed to this node.
  const elements: ElementInstanceFact[] = [
    { elementId: "n2", elementInstanceKey: "4", state: "ACTIVE" },
    { elementId: "n2_probeLoop", elementInstanceKey: "5", state: "ACTIVE" },
    { elementId: "n2_task", elementInstanceKey: "6", state: "COMPLETED" },
    { elementId: "n2_waitPoll", elementInstanceKey: "7", state: "ACTIVE" },
  ];
  const variables: VariableFact[] = [
    { name: "ready", value: "false", scopeKey: "5" },
    { name: "detail", value: '"poll 1"', scopeKey: "5" },
    { name: "observed", value: '{"prState":"open"}', scopeKey: "5" },
    { name: "ready", value: "true", scopeKey: PIK },
    { name: "detail", value: '"root leak"', scopeKey: PIK },
  ];
  const engine = pagedEngine({ elements, variables });
  const first = deriveNodeProgress({ nodes: NODES, processInstanceKey: PIK, ...(await readEngineFacts(engine, PIK, NODES)) });
  assert.deepEqual(first.find((n) => n.id === "landed")?.lastProbe, { ready: false, detail: "poll 1", observed: { prState: "open" } });

  // The next poll: the timer fires, `_task` runs again in the SAME scope and overwrites its variables.
  elements[3] = { ...elements[3], state: "COMPLETED" };
  elements.push({ elementId: "n2_task", elementInstanceKey: "8", state: "COMPLETED" }, { elementId: "n2_waitPoll", elementInstanceKey: "9", state: "ACTIVE" });
  variables[1] = { ...variables[1], value: '"poll 2"' };
  variables[2] = { ...variables[2], value: '{"prState":"merged"}' };
  const read = await readEngineFacts(engine, PIK, NODES);
  assert.equal(read.truncated, false);
  const second = deriveNodeProgress({ nodes: NODES, processInstanceKey: PIK, ...read });
  assert.deepEqual(second.find((n) => n.id === "landed")?.lastProbe, { ready: false, detail: "poll 2", observed: { prState: "merged" } });
});

test("a wait whose probeLoop has not been written yet reports no probe, never a run-root value", async () => {
  const elements: ElementInstanceFact[] = [
    { elementId: "n2", elementInstanceKey: "4", state: "ACTIVE" },
    { elementId: "n2_probeLoop", elementInstanceKey: "5", state: "ACTIVE" },
    { elementId: "n2_task", elementInstanceKey: "6", state: "ACTIVE" },
  ];
  const variables: VariableFact[] = [{ name: "ready", value: "true", scopeKey: PIK }];
  const read = await readEngineFacts(pagedEngine({ elements, variables }), PIK, NODES);
  const landed = deriveNodeProgress({ nodes: NODES, processInstanceKey: PIK, ...read }).find((n) => n.id === "landed");
  assert.equal(landed?.lastProbe, null);
});

test("an emitted issue reference (non-PR fact) is not reported as a child PR run", () => {
  const nodes: ResolvedNodeRef[] = [
    { id: "triage", kind: "agent", element: "n1", emits: [{ name: "issue", type: "string" }], dependsOn: [] },
  ];
  const out = deriveNodeProgress({
    nodes,
    processInstanceKey: PIK,
    elements: [{ elementId: "n1", elementInstanceKey: "2", state: "COMPLETED" }],
    variables: [{ name: "n1_issue", value: '"o/r#5"', scopeKey: PIK }],
    userTasks: [],
    incidents: [],
    pollEveryByNode: {},
  });
  assert.deepEqual(out[0]?.boundFacts, { issue: "o/r#5" });
  assert.deepEqual(out[0]?.childRunKeys, []);
});

/** Wraps a fake engine so every search counts toward total calls and the in-flight high-water mark. */
function countingEngine(inner: ReturnType<typeof pagedEngine>, delay: (call: number) => Promise<unknown> = () => new Promise((r) => setTimeout(r, 1))) {
  const stats = { calls: 0, inFlight: 0, maxInFlight: 0 };
  const wrap =
    <A extends unknown[], R>(fn: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      stats.calls++;
      stats.inFlight++;
      stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
      try {
        await delay(stats.calls);
        return await fn(...a);
      } finally {
        stats.inFlight--;
      }
    };
  return {
    stats,
    engine: {
      ...inner,
      searchProcessInstances: wrap(inner.searchProcessInstances),
      searchElementInstances: wrap(inner.searchElementInstances),
      searchVariables: wrap(inner.searchVariables),
      searchUserTasks: wrap(inner.searchUserTasks),
      searchIncidents: wrap(inner.searchIncidents),
    },
  };
}

test("a large graph with many iterations stays under the in-flight and total engine-call limits", async () => {
  const nodes: ResolvedNodeRef[] = [];
  const elements: ElementInstanceFact[] = [];
  for (let i = 0; i < 80; i++) {
    const kind = i % 2 === 0 ? "wait" : "agent";
    nodes.push({ id: `n${i}`, kind, element: `e${i}`, emits: [], dependsOn: [] });
    for (let j = 0; j < 5; j++) elements.push({ elementId: `e${i}`, elementInstanceKey: String(i * 100 + j + 1), state: "COMPLETED" });
    if (kind === "wait") for (let j = 0; j < 5; j++) elements.push({ elementId: `e${i}_probeLoop`, elementInstanceKey: String(i * 100 + 50 + j), state: "COMPLETED" });
  }
  const { engine, stats } = countingEngine(pagedEngine({ elements, variables: [] }));
  const read = await readEngineFacts(engine, PIK, nodes);
  assert.ok(stats.calls <= ENGINE_MAX_CALLS, `calls ${stats.calls}`);
  assert.ok(stats.maxInFlight <= ENGINE_MAX_IN_FLIGHT, `in flight ${stats.maxInFlight}`);
  assert.equal(stats.calls, ENGINE_MAX_CALLS);
  assert.equal(read.truncated, true);
});

test("a small graph stays under the call cap and is not truncated", async () => {
  const { engine, stats } = countingEngine(pagedEngine({ elements: [], variables: [] }));
  const read = await readEngineFacts(engine, PIK, NODES);
  assert.equal(read.truncated, false);
  assert.ok(stats.maxInFlight <= ENGINE_MAX_IN_FLIGHT);
});

test("a read finishing while new reads are still being scheduled never pushes in-flight past the cap", async () => {
  const nodes: ResolvedNodeRef[] = [];
  const elements: ElementInstanceFact[] = [];
  for (let i = 0; i < 40; i++) {
    nodes.push({ id: `n${i}`, kind: "wait", element: `e${i}`, emits: [], dependsOn: [] });
    for (let j = 0; j < 3; j++) elements.push({ elementId: `e${i}`, elementInstanceKey: String(i * 10 + j + 1), state: "COMPLETED" });
  }
  // Mixed latency: some reads settle within a microtask (racing the scheduler), others take a macrotask.
  const { engine, stats } = countingEngine(pagedEngine({ elements, variables: [] }), (call) =>
    call % 3 === 0 ? Promise.resolve() : new Promise((r) => setTimeout(r, call % 2)),
  );
  await readEngineFacts(engine, PIK, nodes);
  assert.ok(stats.maxInFlight <= ENGINE_MAX_IN_FLIGHT, `in flight ${stats.maxInFlight}`);
});

test("the read limiter hands a freed slot to the waiter, so a caller arriving mid-hand-off can't exceed the cap", async () => {
  const limited = createReadLimiter(2, 100, () => {});
  let inFlight = 0;
  let peak = 0;
  const releases: (() => void)[] = [];
  const read = () => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    return new Promise<number[]>((r) =>
      releases.push(() => {
        inFlight--;
        r([]);
      }),
    );
  };
  const a = limited(read);
  limited(read);
  const waiter = limited(read); // queued: both slots taken
  await Promise.resolve();
  releases[0]?.(); // A finishes -> wakes the waiter
  // New callers arrive on every microtask tick of the hand-off, so one lands between the
  // wake-up and the woken waiter's resume.
  for (let i = 0; i < 10; i++) {
    limited(read);
    await Promise.resolve();
  }
  await a;
  assert.ok(peak <= 2, `peak ${peak}`);
  for (const r of releases) r();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  for (const r of releases) r();
  await waiter;
});

test("a clipped bound fact is resolved by the full-value fetch and the view stays complete", async () => {
  const variables: VariableFact[] = [{ name: "n1_pr", value: '"a/b#', scopeKey: PIK, isTruncated: true, variableKey: "vk1" }];
  const fetched: string[] = [];
  const read = await readEngineFacts(pagedEngine({ elements: [], variables }), PIK, NODES, async (k) => {
    fetched.push(k);
    return '"a/b#7"';
  });
  assert.deepEqual(fetched, ["vk1"]);
  assert.equal(read.truncated, false);
  const v = read.variables.find((x) => x.name === "n1_pr");
  assert.equal(v?.value, '"a/b#7"');
  assert.equal(v?.isTruncated, false);
});

test("a clipped fact whose full-value fetch fails, or is absent, flags the view truncated and stays unknown", async () => {
  const variables: VariableFact[] = [{ name: "n1_pr", value: '"a/b#', scopeKey: PIK, isTruncated: true, variableKey: "vk1" }];
  for (const fetchFull of [async () => undefined, undefined]) {
    const read = await readEngineFacts(pagedEngine({ elements: [], variables }), PIK, NODES, fetchFull);
    assert.equal(read.truncated, true);
    assert.equal(read.variables.find((x) => x.name === "n1_pr")?.isTruncated, true);
  }
});

test("a clipped fact beyond the per-request call cap is not fetched and flags the view truncated", async () => {
  const nodes: ResolvedNodeRef[] = [];
  const elements: ElementInstanceFact[] = [];
  for (let i = 0; i < 80; i++) {
    nodes.push({ id: `n${i}`, kind: "agent", element: `e${i}`, emits: [], dependsOn: [] });
    for (let j = 0; j < 5; j++) elements.push({ elementId: `e${i}`, elementInstanceKey: String(i * 100 + j + 1), state: "COMPLETED" });
  }
  const variables: VariableFact[] = [{ name: "e0_pr", value: '"a/b#', scopeKey: PIK, isTruncated: true, variableKey: "vk1" }];
  const { engine, stats } = countingEngine(pagedEngine({ elements, variables }));
  let fetches = 0;
  const read = await readEngineFacts(engine, PIK, nodes, async () => {
    fetches++;
    return '"a/b#7"';
  });
  assert.equal(stats.calls + fetches, ENGINE_MAX_CALLS);
  assert.equal(fetches, 0);
  assert.equal(read.truncated, true);
  assert.equal(read.variables.find((x) => x.name === "e0_pr")?.isTruncated, true);
});

test("fetchFullVariableValue sends the engine auth provider's credential (and none when NONE)", async () => {
  const { fetchFullVariableValue } = await import("./deliveryGraphProgress.ts");
  const { staticEngineAuth } = await import("./engineAuth.ts");
  const seen: (string | null)[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    seen.push(new Headers(init?.headers).get("authorization"));
    return new Response(JSON.stringify({ value: "full", isTruncated: false }), { status: 200 });
  };
  assert.equal(await fetchFullVariableValue("7", { auth: staticEngineAuth({ Authorization: "Bearer s3cret" }), fetchImpl }), "full");
  assert.equal(await fetchFullVariableValue("7", { auth: staticEngineAuth({}), fetchImpl }), "full");
  assert.deepEqual(seen, ["Bearer s3cret", null]);
});

test("fullVariableReader re-reads a clipped variable from the poll's explicit engine address and auth", async () => {
  const { fullVariableReader } = await import("./escalationPasses.ts");
  const { staticEngineAuth } = await import("./engineAuth.ts");
  const seen: { url: string; auth: string | null }[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    seen.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
    return new Response(JSON.stringify({ value: "full", isTruncated: false }), { status: 200 });
  };
  const read = fullVariableReader({ restAddress: "http://engine.example.com/v2/", auth: staticEngineAuth({ Authorization: "Bearer poll" }) }, fetchImpl);
  assert.equal(await read("9"), "full");
  assert.deepEqual(seen, [{ url: "http://engine.example.com/v2/variables/9", auth: "Bearer poll" }]);
});

test("a timed-out wait re-armed by Continue reads the NEW generation's polls, not the old final attempt", () => {
  const elements: ElementInstanceFact[] = [
    { elementId: "n2", elementInstanceKey: "3", state: "ACTIVE" },
    { elementId: "n2_probeLoop", elementInstanceKey: "5", state: "TERMINATED" },
    { elementId: "n2_lastAttempt", elementInstanceKey: "7", state: "COMPLETED" },
    { elementId: "n2_probeLoop", elementInstanceKey: "9", state: "ACTIVE" },
  ];
  const variables: VariableFact[] = [
    { name: "ready", value: "false", scopeKey: "7" },
    { name: "detail", value: '"timed out"', scopeKey: "7" },
    { name: "ready", value: "true", scopeKey: "9" },
    { name: "detail", value: '"merged"', scopeKey: "9" },
  ];
  const n = deriveNodeProgress({ nodes: NODES, processInstanceKey: PIK, elements, variables, userTasks: [], incidents: [] }).find((x) => x.id === "landed");
  assert.deepEqual(n?.lastProbe, { ready: true, detail: "merged", observed: null });
});

test("a completed `_lastAttempt` probe result wins over the cancelled probe loop's older result", () => {
  const base = {
    nodes: NODES,
    processInstanceKey: PIK,
    variables: [
      { name: "ready", value: "false", scopeKey: "5" },
      { name: "ready", value: "true", scopeKey: "3" },
      { name: "detail", value: '"merged"', scopeKey: "3" },
    ],
    userTasks: [],
    incidents: [],
  };
  const elements: ElementInstanceFact[] = [
    { elementId: "n2", elementInstanceKey: "3", state: "ACTIVE" },
    { elementId: "n2_probeLoop", elementInstanceKey: "5", state: "TERMINATED" },
  ];
  const before = deriveNodeProgress({ ...base, elements }).find((n) => n.id === "landed");
  assert.equal(before?.lastProbe?.ready, false);
  const after = deriveNodeProgress({ ...base, elements: [...elements, { elementId: "n2_lastAttempt", elementInstanceKey: "7", state: "COMPLETED" }] }).find(
    (n) => n.id === "landed",
  );
  assert.equal(after?.lastProbe?.ready, true);
  assert.equal(after?.lastProbe?.detail, "merged");
});

test("numeric engine keys (scopeKey / elementInstanceKey) are normalised so root facts and node scopes still match", async () => {
  const elements: ElementInstanceFact[] = [
    { elementId: "n1", elementInstanceKey: "2", state: "COMPLETED" },
    { elementId: "n1_task", elementInstanceKey: "3", state: "COMPLETED" },
  ];
  const variables: VariableFact[] = [
    { name: "n1_pr", value: '"a/b#7"', scopeKey: PIK },
    { name: "pr", value: '"a/b#8"', scopeKey: "3" },
  ];
  const base = pagedEngine({ elements, variables });
  // Simulate an engine that serialises keys as JSON numbers despite the typed string shape.
  const numeric = <T extends object>(rows: T[], field: string): T[] =>
    rows.map((r) => (field in r ? { ...r, [field]: Number(Reflect.get(r, field)) } : r));
  const engine: typeof base = {
    ...base,
    searchElementInstances: async (f) => numeric(await base.searchElementInstances(f), "elementInstanceKey"),
    searchVariables: async (f) => numeric(await base.searchVariables(f), "scopeKey"),
  };
  const read = await readEngineFacts(engine, PIK, NODES);
  for (const v of read.variables) assert.equal(typeof v.scopeKey, "string");
  for (const e of read.elements) assert.equal(typeof e.elementInstanceKey, "string");
  const nodes = deriveNodeProgress({ nodes: NODES, processInstanceKey: PIK, ...read, pollEveryByNode: {} });
  const build = nodes.find((n) => n.id === "build");
  assert.deepEqual(build?.boundFacts, { pr: "a/b#7" });
  assert.deepEqual(build?.childRunKeys, ["a/b#7", "a/b#8"]);
});

test("issue #1080: a wait without a configured cadence reports the compiler's default polling cadence", () => {
  const nodes = deriveNodeProgress({
    nodes: [{ id: "w", kind: "wait", element: "n0", emits: [], dependsOn: [] }],
    processInstanceKey: PIK, elements: [], variables: [], userTasks: [], incidents: [], pollEveryByNode: {},
  });
  assert.equal(nodes[0]?.pollEvery, DEFAULT_PROBE_POLL_EVERY);
  assert.equal(nodes[0]?.pollEveryDefaulted, true);
  const configured = deriveNodeProgress({
    nodes: [{ id: "w", kind: "wait", element: "n0", emits: [], dependsOn: [] }],
    processInstanceKey: PIK, elements: [], variables: [], userTasks: [], incidents: [], pollEveryByNode: { w: "PT5M" },
  });
  assert.equal(configured[0]?.pollEvery, "PT5M");
  assert.equal(configured[0]?.pollEveryDefaulted, undefined);
});

test("issue #1080: after the wait times out, the last pre-timeout loop probe is marked preTimeout", () => {
  const base = {
    nodes: NODES,
    processInstanceKey: PIK,
    userTasks: [],
    incidents: [],
  };
  const loopVars: VariableFact[] = [
    { name: "ready", value: "false", scopeKey: "4" },
    { name: "detail", value: '"still open"', scopeKey: "4" },
  ];
  const timedOut = deriveNodeProgress({
    ...base,
    elements: [
      { elementId: "n2", elementInstanceKey: "3", state: "ACTIVE" },
      { elementId: "n2_probeLoop", elementInstanceKey: "4", state: "TERMINATED" },
      { elementId: "n2_lastAttempt", elementInstanceKey: "7", state: "ACTIVE" },
    ],
    variables: loopVars,
  });
  assert.deepEqual(timedOut.find((n) => n.id === "landed")?.lastProbe, { ready: false, detail: "still open", observed: null, preTimeout: true });
  const finalDone = deriveNodeProgress({
    ...base,
    elements: [
      { elementId: "n2", elementInstanceKey: "3", state: "ACTIVE" },
      { elementId: "n2_probeLoop", elementInstanceKey: "4", state: "TERMINATED" },
      { elementId: "n2_lastAttempt", elementInstanceKey: "7", state: "COMPLETED" },
    ],
    variables: [...loopVars, { name: "ready", value: "false", scopeKey: "3" }, { name: "detail", value: '"final"', scopeKey: "3" }],
  });
  assert.deepEqual(finalDone.find((n) => n.id === "landed")?.lastProbe, { ready: false, detail: "final", observed: null });
  const escalated = deriveNodeProgress({
    ...base,
    userTasks: [{ userTaskKey: "9", elementId: "delivery-human-task__n2__esc__wait" }],
    elements: [
      { elementId: "n2", elementInstanceKey: "3", state: "ACTIVE" },
      { elementId: "n2_probeLoop", elementInstanceKey: "4", state: "TERMINATED" },
    ],
    variables: loopVars,
  });
  assert.equal(escalated.find((n) => n.id === "landed")?.lastProbe?.preTimeout, true);
});

test("issue #1080: default provenance rides the runner seed, not the duration (an explicit PT15S is not defaulted)", () => {
  const w = [{ id: "w", kind: "wait" as const, element: "n0", emits: [], dependsOn: [] }, { id: "x", kind: "wait" as const, element: "n1", emits: [], dependsOn: [] }];
  const seed = pollEveryFromSeed(JSON.stringify({ n0: { probePollEvery: DEFAULT_PROBE_POLL_EVERY, probePollEveryDefaulted: true }, n1: { probePollEvery: DEFAULT_PROBE_POLL_EVERY, probePollEveryDefaulted: false } }), w);
  const nodes = deriveNodeProgress({ nodes: w, processInstanceKey: PIK, elements: [], variables: [], userTasks: [], incidents: [], pollEveryByNode: seed?.byNode, pollEveryDefaultedNodes: seed?.defaulted });
  assert.deepEqual([nodes[0]?.pollEvery, nodes[0]?.pollEveryDefaulted], [DEFAULT_PROBE_POLL_EVERY, true]);
  assert.deepEqual([nodes[1]?.pollEvery, nodes[1]?.pollEveryDefaulted], [DEFAULT_PROBE_POLL_EVERY, undefined]);
});

test("issue #1080: an unavailable or unparseable seed leaves the cadence unknown (null, no default flag)", () => {
  const w = [{ id: "w", kind: "wait" as const, element: "n0", emits: [], dependsOn: [] }];
  assert.equal(pollEveryFromSeed(undefined, w), undefined);
  assert.equal(pollEveryFromSeed('{"n0":{"probePo', w), undefined);
  const nodes = deriveNodeProgress({ nodes: w, processInstanceKey: PIK, elements: [], variables: [], userTasks: [], incidents: [], pollEveryByNode: undefined });
  assert.equal(nodes[0]?.pollEvery, null);
  assert.equal(nodes[0]?.pollEveryDefaulted, undefined);
});

test("#1028 a skipped agent and the no-op connector / wait downstream of it show as skipped, not satisfied", () => {
  const nodes = deriveNodeProgress({
    nodes: [
      { id: "open-1", kind: "agent", element: "n0", emits: [{ name: "pr", type: "pr" }], dependsOn: [] },
      { id: "land", kind: "connector", element: "n1", emits: [], dependsOn: ["open-1"] },
      { id: "merged", kind: "wait", element: "n2", emits: [], dependsOn: ["land"] },
      { id: "after", kind: "agent", element: "n3", emits: [], dependsOn: ["merged"] },
    ],
    processInstanceKey: PIK,
    elements: [
      { elementId: "n0", elementInstanceKey: "1", state: "COMPLETED" },
      { elementId: "n1", elementInstanceKey: "2", state: "COMPLETED" },
      { elementId: "n2", elementInstanceKey: "3", state: "COMPLETED" },
      { elementId: "n2_probeLoop", elementInstanceKey: "4", state: "COMPLETED" },
      { elementId: "n3", elementInstanceKey: "5", state: "COMPLETED" },
    ],
    variables: [
      { name: "n0_status", value: '"skipped"', scopeKey: PIK },
      { name: "n3_status", value: '"opened"', scopeKey: PIK },
      { name: "connectorOutcome", value: '"skipped"', scopeKey: "2" },
      { name: "ready", value: "true", scopeKey: "4" },
      { name: "detail", value: '"diagnostic only"', scopeKey: "4" },
      { name: "waitSkipped", value: "true", scopeKey: "4" },
    ],
    userTasks: [],
    incidents: [],
  });
  const by = new Map(nodes.map((n) => [n.id, n.state]));
  assert.deepEqual(Object.fromEntries(by), { "open-1": "skipped", land: "skipped", merged: "skipped", after: "satisfied" });
});

test("#1028 readEngineFacts reads each agent's status so a completed skipped agent projects as skipped", async () => {
  const elements: ElementInstanceFact[] = [{ elementId: "n1", elementInstanceKey: "2", state: "COMPLETED" }];
  const variables: VariableFact[] = [{ name: "n1_status", value: '"skipped"', scopeKey: PIK }];
  const read = await readEngineFacts(pagedEngine({ elements, variables }), PIK, NODES);
  assert(read.variables.some((v) => v.name === "n1_status"), "the agent status var is read on the /status path");
  const by = new Map(deriveNodeProgress({ nodes: NODES, processInstanceKey: PIK, ...read }).map((n) => [n.id, n]));
  assert.equal(by.get("build")?.state, "skipped");
});

test("PR #1302 review: a wait whose detail LOOKS like a skip diagnostic but carries no typed waitSkipped is satisfied, not skipped", () => {
  const nodes = deriveNodeProgress({
    nodes: [{ id: "merged", kind: "wait", element: "n2", emits: [], dependsOn: [] }],
    processInstanceKey: PIK,
    elements: [
      { elementId: "n2", elementInstanceKey: "3", state: "COMPLETED" },
      { elementId: "n2_probeLoop", elementInstanceKey: "4", state: "COMPLETED" },
    ],
    variables: [
      { name: "ready", value: "true", scopeKey: "4" },
      { name: "detail", value: '"wait gate: skipped — upstream producer skipped (no target to wait on)"', scopeKey: "4" },
    ],
    userTasks: [],
    incidents: [],
  });
  assert.equal(nodes[0]?.state, "satisfied");
});

// PR #1792 review: an agent step's issue claim runs in a claim-gate CHILD instance, so its lock-warning
// escalation must be attributed to the calling node in graph progress.
test("a claim-gate child's open escalation and incident surface on the calling agent node", async () => {
  const CHILD = "900";
  const elements: ElementInstanceFact[] = [
    { elementId: "n1", elementInstanceKey: "2", state: "ACTIVE" },
    { elementId: "n1_claim", elementInstanceKey: "3", state: "ACTIVE" },
  ];
  const base = pagedEngine({ elements, variables: [] });
  const engine = {
    ...base,
    searchProcessInstances: async (f: { parentProcessInstanceKey?: string } = {}) =>
      f.parentProcessInstanceKey === PIK ? [{ processInstanceKey: CHILD, state: "ACTIVE" }] : [{ state: "ACTIVE" }],
    searchVariables: async (f: { processInstanceKey?: string; name?: string } = {}) =>
      f.processInstanceKey === CHILD && f.name === "featureKey"
        ? [{ name: "featureKey", value: JSON.stringify("graph-1:n1:lock"), scopeKey: CHILD, variableKey: "v1", isTruncated: false }]
        : base.searchVariables(f),
    searchUserTasks: async (f: { processInstanceKey?: string } = {}) =>
      f.processInstanceKey === CHILD ? [{ userTaskKey: "ut-1", elementId: "issue-claim-escalation" }] : [],
    searchIncidents: async (f: { processInstanceKey?: string } = {}) =>
      f.processInstanceKey === CHILD ? [{ incidentKey: "inc-1", elementId: "claim-task" }] : [],
  };
  const read = await readEngineFacts(engine, PIK, NODES);
  const build = deriveNodeProgress({ nodes: NODES, processInstanceKey: PIK, ...read }).find((n) => n.id === "build");
  assert.equal(build?.escalation?.userTaskKey, "ut-1");
  assert.equal(build?.escalation?.reason, "human");
  assert.equal(build?.incident?.incidentKey, "inc-1");
});

// PR #1849 review: an agent node's work-SLA check runs in a called `agent-work-sla` CHILD instance, so an
// incident on its `sla-check` must still fail the calling agent node (attributed via `nodeElement`).
test("an agent-work-sla child's incident surfaces on the calling agent node", async () => {
  const CHILD = "970";
  const elements: ElementInstanceFact[] = [
    { elementId: "n1", elementInstanceKey: "2", state: "ACTIVE" },
    { elementId: "n1_slaCell", elementInstanceKey: "3", state: "ACTIVE" },
  ];
  const base = pagedEngine({ elements, variables: [] });
  const engine = {
    ...base,
    searchProcessInstances: async (f: { parentProcessInstanceKey?: string; processDefinitionId?: string } = {}) =>
      f.parentProcessInstanceKey === PIK ? (f.processDefinitionId === "agent-work-sla" ? [{ processInstanceKey: CHILD, state: "ACTIVE" }] : []) : [{ state: "ACTIVE" }],
    searchVariables: async (f: { processInstanceKey?: string; name?: string } = {}) =>
      f.processInstanceKey === CHILD && f.name === "nodeElement"
        ? [{ name: "nodeElement", value: JSON.stringify("n1"), scopeKey: CHILD, variableKey: "v1", isTruncated: false }]
        : base.searchVariables(f),
    searchIncidents: async (f: { processInstanceKey?: string } = {}) =>
      f.processInstanceKey === CHILD ? [{ incidentKey: "inc-sla", elementId: "sla-check" }] : [],
  };
  const read = await readEngineFacts(engine, PIK, NODES);
  const build = deriveNodeProgress({ nodes: NODES, processInstanceKey: PIK, ...read }).find((n) => n.id === "build");
  assert.equal(build?.incident?.incidentKey, "inc-sla");
  assert.equal(build?.incident?.elementId, "n1_slaCell");
  assert.equal(build?.state, "failed");
});

// PR #1849 review: the ACTIVE-elements read is one page, so a parallel graph can page a live `_slaCell` out.
// The child incident must still attribute against the complete agent set and fail the node.
test("an agent-work-sla child's incident fails its node even when `_slaCell` is paged out", async () => {
  const CHILD = "971";
  const elements: ElementInstanceFact[] = [{ elementId: "n1", elementInstanceKey: "2", state: "ACTIVE" }];
  const base = pagedEngine({ elements, variables: [] });
  const engine = {
    ...base,
    searchProcessInstances: async (f: { parentProcessInstanceKey?: string; processDefinitionId?: string } = {}) =>
      f.parentProcessInstanceKey === PIK ? (f.processDefinitionId === "agent-work-sla" ? [{ processInstanceKey: CHILD, state: "ACTIVE" }] : []) : [{ state: "ACTIVE" }],
    searchVariables: async (f: { processInstanceKey?: string; name?: string } = {}) =>
      f.processInstanceKey === CHILD && f.name === "nodeElement"
        ? [{ name: "nodeElement", value: JSON.stringify("n1"), scopeKey: CHILD, variableKey: "v1", isTruncated: false }]
        : base.searchVariables(f),
    searchIncidents: async (f: { processInstanceKey?: string } = {}) =>
      f.processInstanceKey === CHILD ? [{ incidentKey: "inc-sla", elementId: "sla-check" }] : [],
  };
  const read = await readEngineFacts(engine, PIK, NODES);
  const build = deriveNodeProgress({ nodes: NODES, processInstanceKey: PIK, ...read }).find((n) => n.id === "build");
  assert.equal(build?.incident?.incidentKey, "inc-sla");
  assert.equal(build?.state, "failed");
});

// Issue #1815 (PR #1917 review): a connector node's dispatch runs in a called `delivery-connector` CHILD
// instance, so its incident must still fail the calling connector node (attributed via `nodeElement`).
const CONNECTOR_NODES: ResolvedNodeRef[] = [
  { id: "build", kind: "agent", element: "n1", emits: [], dependsOn: [] },
  { id: "ship", kind: "connector", element: "n4", emits: [], dependsOn: ["build"] },
];
function connectorChildEngine(child: string, nodeElement: string, elements: ElementInstanceFact[]) {
  const base = pagedEngine({ elements, variables: [] });
  return {
    ...base,
    searchProcessInstances: async (f: { parentProcessInstanceKey?: string; processDefinitionId?: string } = {}) =>
      f.parentProcessInstanceKey === PIK ? (f.processDefinitionId === DELIVERY_CONNECTOR_PROCESS_ID ? [{ processInstanceKey: child, state: "ACTIVE" }] : []) : [{ state: "ACTIVE" }],
    searchVariables: async (f: { processInstanceKey?: string; name?: string } = {}) =>
      f.processInstanceKey === child && f.name === "nodeElement"
        ? [{ name: "nodeElement", value: JSON.stringify(nodeElement), scopeKey: child, variableKey: "v1", isTruncated: false }]
        : base.searchVariables(f),
    searchIncidents: async (f: { processInstanceKey?: string; state?: string } = {}) =>
      f.processInstanceKey === child && f.state === "ACTIVE" ? [{ incidentKey: "inc-conn", elementId: "dispatch" }] : [],
  };
}

test("a delivery-connector child's incident fails the calling connector node", async () => {
  const elements: ElementInstanceFact[] = [
    { elementId: "n4", elementInstanceKey: "5", state: "ACTIVE" },
    { elementId: "n4_task", elementInstanceKey: "6", state: "ACTIVE" },
  ];
  const read = await readEngineFacts(connectorChildEngine("980", "n4", elements), PIK, CONNECTOR_NODES);
  const ship = deriveNodeProgress({ nodes: CONNECTOR_NODES, processInstanceKey: PIK, ...read }).find((n) => n.id === "ship");
  assert.equal(ship?.incident?.incidentKey, "inc-conn");
  assert.equal(ship?.incident?.elementId, "n4_task");
  assert.equal(ship?.state, "failed");
});

test("a delivery-connector child's incident fails its node even when `_task` is paged out", async () => {
  const elements: ElementInstanceFact[] = [{ elementId: "n4", elementInstanceKey: "5", state: "ACTIVE" }];
  const read = await readEngineFacts(connectorChildEngine("981", "n4", elements), PIK, CONNECTOR_NODES);
  const ship = deriveNodeProgress({ nodes: CONNECTOR_NODES, processInstanceKey: PIK, ...read }).find((n) => n.id === "ship");
  assert.equal(ship?.incident?.incidentKey, "inc-conn");
  assert.equal(ship?.state, "failed");
});

test("a delivery-connector child naming a non-connector element is not attributed", async () => {
  const elements: ElementInstanceFact[] = [
    { elementId: "n1", elementInstanceKey: "2", state: "ACTIVE" },
    { elementId: "n4", elementInstanceKey: "5", state: "ACTIVE" },
  ];
  const read = await readEngineFacts(connectorChildEngine("982", "n1", elements), PIK, CONNECTOR_NODES);
  const progress = deriveNodeProgress({ nodes: CONNECTOR_NODES, processInstanceKey: PIK, ...read });
  for (const n of progress) {
    assert.equal(n.incident ?? null, null, `${n.id} must not carry the connector child's incident`);
    assert.notEqual(n.state, "failed");
  }
});

// Issue #1812: a wait node's probe loop + last attempt run in a called `wait-probe` CHILD instance; its
// polls, final attempt and incidents must still project onto the calling wait node.
test("a wait-probe child's loop, last attempt and incident project onto the calling wait node", async () => {
  const CHILD = "950";
  const parent: ElementInstanceFact[] = [
    { elementId: "n2", elementInstanceKey: "4", state: "ACTIVE" },
    { elementId: "n2_probeLoop", elementInstanceKey: "5", state: "ACTIVE" },
  ];
  const child: ElementInstanceFact[] = [
    { elementId: "Start", elementInstanceKey: "951", state: "COMPLETED" },
    { elementId: "probe-loop", elementInstanceKey: "952", state: "ACTIVE" },
    { elementId: "probe", elementInstanceKey: "953", state: "COMPLETED" },
    { elementId: "wait-poll", elementInstanceKey: "954", state: "ACTIVE" },
  ];
  const childVars: VariableFact[] = [
    { name: "nodeElement", value: JSON.stringify("n2"), scopeKey: CHILD },
    { name: "ready", value: "false", scopeKey: "952" },
    { name: "detail", value: '"still open"', scopeKey: "952" },
  ];
  let incidents: { incidentKey: string; elementId: string }[] = [];
  const base = pagedEngine({ elements: parent, variables: [{ name: "ready", value: "true", scopeKey: PIK }] });
  const engine = {
    ...base,
    searchProcessInstances: async (f: { parentProcessInstanceKey?: string; processDefinitionId?: string } = {}) =>
      f.parentProcessInstanceKey === PIK ? (f.processDefinitionId === "wait-probe" ? [{ processInstanceKey: CHILD, state: "ACTIVE" }] : []) : [{ state: "ACTIVE" }],
    // PR #1839 review: the child's UNFILTERED history is one 100-row page of older polls that omits the loop
    // and last attempt; only an element-id / ACTIVE-filtered read sees them.
    searchElementInstances: async (f: { processInstanceKey?: string; elementId?: string; state?: string } = {}) =>
      f.processInstanceKey === CHILD
        ? f.elementId === undefined && f.state === undefined
          ? Array.from({ length: 100 }, (_, i): ElementInstanceFact => ({ elementId: "probe", elementInstanceKey: String(800 + i), state: "COMPLETED" }))
          : child.filter((e) => (f.elementId === undefined || e.elementId === f.elementId) && (f.state === undefined || e.state === f.state))
        : base.searchElementInstances(f),
    searchVariables: async (f: { processInstanceKey?: string; scopeKey?: string; name?: string } = {}) =>
      f.processInstanceKey === CHILD ? childVars.filter((v) => (f.scopeKey === undefined || v.scopeKey === f.scopeKey) && (f.name === undefined || v.name === f.name)) : base.searchVariables(f),
    searchIncidents: async (f: { processInstanceKey?: string } = {}) => (f.processInstanceKey === CHILD ? incidents : []),
  };
  const live = deriveNodeProgress({ nodes: NODES, processInstanceKey: PIK, ...(await readEngineFacts(engine, PIK, NODES)) }).find((n) => n.id === "landed");
  assert.deepEqual(live?.lastProbe, { ready: false, detail: "still open", observed: null });
  assert.deepEqual(live?.activeElements, ["n2_probeLoop", "n2_waitPoll"]);

  // The bound fires: the loop is cancelled, the last attempt completes and writes the child root.
  child[1] = { ...child[1], state: "TERMINATED" };
  child[3] = { ...child[3], state: "TERMINATED" };
  child.push({ elementId: "probe-last-attempt", elementInstanceKey: "955", state: "COMPLETED" });
  childVars.push({ name: "ready", value: "false", scopeKey: CHILD }, { name: "detail", value: '"final"', scopeKey: CHILD });
  incidents = [{ incidentKey: "inc-9", elementId: "probe-last-attempt" }];
  const done = deriveNodeProgress({ nodes: NODES, processInstanceKey: PIK, ...(await readEngineFacts(engine, PIK, NODES)) }).find((n) => n.id === "landed");
  assert.deepEqual(done?.lastProbe, { ready: false, detail: "final", observed: null });
  assert.equal(done?.incident?.incidentKey, "inc-9");
  assert.equal(done?.incident?.elementId, "n2_lastAttempt");
});

test("waitProbeNodeElement only attributes a child to one of the graph's own wait elements", () => {
  const els = new Set(["n2"]);
  assert.equal(waitProbeNodeElement(JSON.stringify("n2"), els), "n2");
  assert.equal(waitProbeNodeElement(JSON.stringify("n3"), els), null);
  assert.equal(waitProbeNodeElement(undefined, els), null);
});

// PR #1839 review: repeated Continue re-arms leave one wait-probe child per generation. Only the NEWEST
// child (numeric key) is read, so 30 historical children returned first cannot exhaust the call budget
// before the active child's probe result and incident are reached.
test("a history-heavy wait reads only the newest wait-probe child", async () => {
  const OLD = Array.from({ length: 30 }, (_, i) => String(100 + i));
  const NEW = "9000";
  const parent: ElementInstanceFact[] = [
    { elementId: "n2", elementInstanceKey: "4", state: "ACTIVE" },
    { elementId: "n2_probeLoop", elementInstanceKey: "5", state: "ACTIVE" },
  ];
  const childCalls = new Set<string>();
  const loopOf = (ck: string) => `${ck}1`;
  const base = pagedEngine({ elements: parent, variables: [] });
  const engine = {
    ...base,
    searchProcessInstances: async (f: { parentProcessInstanceKey?: string; processDefinitionId?: string } = {}) =>
      f.parentProcessInstanceKey === PIK
        ? f.processDefinitionId === "wait-probe"
          ? [...OLD, NEW].map((k) => ({ processInstanceKey: k, state: k === NEW ? "ACTIVE" : "COMPLETED" }))
          : []
        : [{ state: "ACTIVE" }],
    searchElementInstances: async (f: { processInstanceKey?: string; elementId?: string; state?: string } = {}) => {
      const ck = f.processInstanceKey ?? "";
      if (ck !== PIK) {
        childCalls.add(ck);
        const live = ck === NEW;
        const loop: ElementInstanceFact = { elementId: "probe-loop", elementInstanceKey: loopOf(ck), state: live ? "ACTIVE" : "TERMINATED" };
        return (f.elementId === undefined || f.elementId === "probe-loop") && (f.state === undefined || loop.state === f.state) ? [loop] : [];
      }
      return base.searchElementInstances(f);
    },
    searchVariables: async (f: { processInstanceKey?: string; scopeKey?: string; name?: string } = {}) => {
      const ck = f.processInstanceKey ?? "";
      if (ck === PIK) return base.searchVariables(f);
      if (f.name === "nodeElement") return [{ name: "nodeElement", value: JSON.stringify("n2"), scopeKey: ck }];
      childCalls.add(ck);
      if (f.scopeKey !== loopOf(ck)) return [];
      return [
        { name: "ready", value: "false", scopeKey: loopOf(ck) },
        { name: "detail", value: JSON.stringify(ck === NEW ? "newest" : "stale"), scopeKey: loopOf(ck) },
      ];
    },
    searchIncidents: async (f: { processInstanceKey?: string } = {}) =>
      f.processInstanceKey === NEW ? [{ incidentKey: "inc-new", elementId: "probe" }] : [],
  };
  const read = await readEngineFacts(engine, PIK, NODES);
  const landed = deriveNodeProgress({ nodes: NODES, processInstanceKey: PIK, ...read }).find((n) => n.id === "landed");
  assert.deepEqual(landed?.lastProbe, { ready: false, detail: "newest", observed: null });
  assert.equal(landed?.incident?.incidentKey, "inc-new");
  assert.deepEqual([...childCalls], [NEW]);
  assert.equal(read.truncated, false);
});

// PR #1839 review: the wait-probe child discovery starts before the parent reads finish. If it rejects
// while those reads are still pending, the rejection must never surface as an UNHANDLED rejection (which
// can terminate the Node host) — the caller sees it only through the awaited readEngineFacts promise.
test("a wait-probe discovery that rejects during slow parent reads is never an unhandled rejection", async () => {
  const parent: ElementInstanceFact[] = [{ elementId: "n2", elementInstanceKey: "4", state: "ACTIVE" }];
  const base = pagedEngine({ elements: parent, variables: [] });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const engine = {
      ...base,
      searchProcessInstances: async (f: { parentProcessInstanceKey?: string; processDefinitionId?: string } = {}) => {
        if (f.processDefinitionId === "wait-probe") throw new Error("discovery boom");
        return f.parentProcessInstanceKey === PIK ? [] : [{ state: "ACTIVE" }];
      },
      searchElementInstances: async (f: { processInstanceKey?: string; elementId?: string; state?: string } = {}) => {
        await new Promise((r) => setTimeout(r, 50));
        return base.searchElementInstances(f);
      },
    };
    await readEngineFacts(engine, PIK, NODES).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

// PR #1839 review: the unfiltered child search returns ONE page. With 100 completed generations filling it,
// the active 101st child is absent from that page — so it must be found by its own ACTIVE-state read.
test("the active wait-probe child is read even when completed generations fill the unfiltered page", async () => {
  const OLD = Array.from({ length: 100 }, (_, i) => String(100 + i));
  const NEW = "9000";
  const parent: ElementInstanceFact[] = [
    { elementId: "n2", elementInstanceKey: "4", state: "ACTIVE" },
    { elementId: "n2_probeLoop", elementInstanceKey: "5", state: "ACTIVE" },
  ];
  const loopOf = (ck: string) => `${ck}1`;
  const base = pagedEngine({ elements: parent, variables: [] });
  const engine = {
    ...base,
    searchProcessInstances: async (f: { parentProcessInstanceKey?: string; processDefinitionId?: string; state?: string } = {}) =>
      f.parentProcessInstanceKey === PIK
        ? f.processDefinitionId === "wait-probe"
          ? f.state === "ACTIVE"
            ? [{ processInstanceKey: NEW, state: "ACTIVE" }]
            : OLD.map((k) => ({ processInstanceKey: k, state: "COMPLETED" }))
          : []
        : [{ state: "ACTIVE" }],
    searchElementInstances: async (f: { processInstanceKey?: string; elementId?: string; state?: string } = {}) => {
      const ck = f.processInstanceKey ?? "";
      if (ck === PIK) return base.searchElementInstances(f);
      const loop: ElementInstanceFact = { elementId: "probe-loop", elementInstanceKey: loopOf(ck), state: ck === NEW ? "ACTIVE" : "TERMINATED" };
      return (f.elementId === undefined || f.elementId === "probe-loop") && (f.state === undefined || loop.state === f.state) ? [loop] : [];
    },
    searchVariables: async (f: { processInstanceKey?: string; scopeKey?: string; name?: string } = {}) => {
      const ck = f.processInstanceKey ?? "";
      if (ck === PIK) return base.searchVariables(f);
      if (f.name === "nodeElement") return [{ name: "nodeElement", value: JSON.stringify("n2"), scopeKey: ck }];
      if (f.scopeKey !== loopOf(ck)) return [];
      return [
        { name: "ready", value: "false", scopeKey: loopOf(ck) },
        { name: "detail", value: JSON.stringify(ck === NEW ? "newest" : "stale"), scopeKey: loopOf(ck) },
      ];
    },
    searchIncidents: async (f: { processInstanceKey?: string } = {}) =>
      f.processInstanceKey === NEW ? [{ incidentKey: "inc-new", elementId: "probe" }] : [],
  };
  const read = await readEngineFacts(engine, PIK, NODES);
  const landed = deriveNodeProgress({ nodes: NODES, processInstanceKey: PIK, ...read }).find((n) => n.id === "landed");
  assert.deepEqual(landed?.lastProbe, { ready: false, detail: "newest", observed: null });
  assert.equal(landed?.incident?.incidentKey, "inc-new");
});

// PR #1839 review: a not-yet-started downstream wait (no `<el>_probeLoop` on the parent) must never force
// a historical-child scan — only executed waits without a live child look at history.
test("a pending wait node never triggers a historical wait-probe child scan", async () => {
  const LIVE = "9000";
  // NODES' `gate` wait (n0) has no `_probeLoop` on the parent: it has never called its probe child.
  const parent: ElementInstanceFact[] = [
    { elementId: "n2", elementInstanceKey: "4", state: "ACTIVE" },
    { elementId: "n2_probeLoop", elementInstanceKey: "5", state: "ACTIVE" },
  ];
  const base = pagedEngine({ elements: parent, variables: [] });
  let unfiltered = 0;
  const engine = {
    ...base,
    searchProcessInstances: async (f: { parentProcessInstanceKey?: string; processDefinitionId?: string; state?: string } = {}) => {
      if (f.parentProcessInstanceKey !== PIK) return [{ state: "ACTIVE" }];
      if (f.processDefinitionId !== "wait-probe") return [];
      if (f.state === "ACTIVE") return [{ processInstanceKey: LIVE, state: "ACTIVE" }];
      unfiltered++;
      return [];
    },
    searchElementInstances: async (f: { processInstanceKey?: string; elementId?: string; state?: string } = {}) =>
      f.processInstanceKey === PIK ? base.searchElementInstances(f) : [],
    searchVariables: async (f: { processInstanceKey?: string; scopeKey?: string; name?: string } = {}) =>
      f.processInstanceKey === PIK ? base.searchVariables(f) : f.name === "nodeElement" ? [{ name: "nodeElement", value: JSON.stringify("n2"), scopeKey: LIVE }] : [],
    searchIncidents: async () => [],
  };
  await readEngineFacts(engine, PIK, NODES);
  assert.equal(unfiltered, 0);
});

// PR #1839 review: the final attempt's result is read BY NAME from the child root, so propagated graph
// variables filling an unfiltered 100-row page can never page it out.
test("a wait-probe last attempt reads its result vars by name from the child root", async () => {
  const CHILD = "950";
  const parent: ElementInstanceFact[] = [
    { elementId: "n2", elementInstanceKey: "4", state: "ACTIVE" },
    { elementId: "n2_probeLoop", elementInstanceKey: "5", state: "COMPLETED" },
  ];
  const child: ElementInstanceFact[] = [{ elementId: "probe-last-attempt", elementInstanceKey: "955", state: "COMPLETED" }];
  const inherited: VariableFact[] = Array.from({ length: 100 }, (_, i) => ({ name: `graphVar${i}`, value: "1", scopeKey: CHILD }));
  const rootVars: VariableFact[] = [
    { name: "nodeElement", value: JSON.stringify("n2"), scopeKey: CHILD },
    ...inherited,
    { name: "ready", value: "false", scopeKey: CHILD },
    { name: "detail", value: '"final"', scopeKey: CHILD },
  ];
  const base = pagedEngine({ elements: parent, variables: [] });
  const engine = {
    ...base,
    searchProcessInstances: async (f: { parentProcessInstanceKey?: string; processDefinitionId?: string; state?: string } = {}) =>
      f.parentProcessInstanceKey === PIK ? (f.processDefinitionId === "wait-probe" ? [{ processInstanceKey: CHILD, state: "COMPLETED" }] : []) : [{ state: "ACTIVE" }],
    searchElementInstances: async (f: { processInstanceKey?: string; elementId?: string; state?: string } = {}) =>
      f.processInstanceKey === CHILD
        ? child.filter((e) => (f.elementId === undefined || e.elementId === f.elementId) && (f.state === undefined || e.state === f.state))
        : base.searchElementInstances(f),
    searchVariables: async (f: { processInstanceKey?: string; scopeKey?: string; name?: string } = {}) =>
      f.processInstanceKey === CHILD
        ? rootVars.filter((v) => (f.scopeKey === undefined || v.scopeKey === f.scopeKey) && (f.name === undefined || v.name === f.name)).slice(0, 100)
        : base.searchVariables(f),
    searchIncidents: async () => [],
  };
  const read = await readEngineFacts(engine, PIK, NODES);
  const landed = deriveNodeProgress({ nodes: NODES, processInstanceKey: PIK, ...read }).find((n) => n.id === "landed");
  assert.deepEqual(landed?.lastProbe, { ready: false, detail: "final", observed: null });
});

// PR #1907 review (issue #1813): an agent node's converge/merge enrollment runs in a called `converge-cell`
// CHILD instance, so an incident on its `enroll-delivery` must fail the calling node (via `nodeElement`).
test("a converge-cell enrollment child's incident surfaces on the calling agent node", async () => {
  const CHILD = "971";
  const elements: ElementInstanceFact[] = [
    { elementId: "n1", elementInstanceKey: "2", state: "ACTIVE" },
    { elementId: "n1_enroll", elementInstanceKey: "3", state: "ACTIVE" },
  ];
  const base = pagedEngine({ elements, variables: [] });
  const engine = {
    ...base,
    searchProcessInstances: async (f: { parentProcessInstanceKey?: string; processDefinitionId?: string } = {}) =>
      f.parentProcessInstanceKey === PIK ? (f.processDefinitionId === "converge-cell" ? [{ processInstanceKey: CHILD, state: "ACTIVE" }] : []) : [{ state: "ACTIVE" }],
    searchVariables: async (f: { processInstanceKey?: string; name?: string } = {}) =>
      f.processInstanceKey === CHILD && f.name === "nodeElement"
        ? [{ name: "nodeElement", value: JSON.stringify("n1"), scopeKey: CHILD, variableKey: "v1", isTruncated: false }]
        : base.searchVariables(f),
    searchIncidents: async (f: { processInstanceKey?: string } = {}) =>
      f.processInstanceKey === CHILD ? [{ incidentKey: "inc-enroll", elementId: "enroll-delivery" }] : [],
  };
  const read = await readEngineFacts(engine, PIK, NODES);
  const build = deriveNodeProgress({ nodes: NODES, processInstanceKey: PIK, ...read }).find((n) => n.id === "build");
  assert.equal(build?.incident?.incidentKey, "inc-enroll");
  assert.equal(build?.incident?.elementId, "n1_enroll");
  assert.equal(build?.state, "failed");
});

test("issue #1362 review: a wide graph's per-node root reads cannot exhaust the budget before an open lock-drain task is read", async () => {
  const nodes: ResolvedNodeRef[] = [];
  for (let i = 0; i < 66; i++) nodes.push({ id: `n${i}`, kind: "agent", element: `e${i}`, emits: [], dependsOn: [] });
  const base = pagedEngine({ elements: [], variables: [] });
  const engine = {
    ...base,
    searchProcessInstances: async (f: { parentProcessInstanceKey?: string; processDefinitionId?: string } = {}) =>
      f.parentProcessInstanceKey === PIK
        ? f.processDefinitionId === LOCK_DRAIN_GATE_PROCESS_ID
          ? [{ processInstanceKey: "777", state: "ACTIVE" }]
          : []
        : [{ state: "ACTIVE" }],
    searchVariables: async (f: { processInstanceKey?: string; scopeKey?: string; name?: string } = {}) =>
      f.processInstanceKey === "777" ? [{ name: "nodeElement", value: JSON.stringify("e3"), scopeKey: "777" }] : base.searchVariables(f),
    searchUserTasks: async (f: { processInstanceKey?: string } = {}) => (f.processInstanceKey === "777" ? [{ userTaskKey: "u1", elementId: "lock-drain-escalation" }] : []),
  };
  const read = await readEngineFacts(engine, PIK, nodes);
  assert.ok(read.userTasks.some((t) => t.elementId === "e3_lockDrain"), JSON.stringify(read.userTasks));
});

test("PR #1981 review: a wide graph's optional facts never crowd out an agent's published status", async () => {
  const nodes: ResolvedNodeRef[] = [];
  for (let i = 0; i < 5; i++) {
    const emits = Array.from({ length: 29 }, (_, k) => ({ name: `out${k}`, required: false }));
    nodes.push({ id: `a${i}`, kind: "agent", element: `e${i}`, emits, dependsOn: [] } as ResolvedNodeRef);
  }
  const engine = pagedEngine({ elements: [], variables: [{ name: "e4_status", value: JSON.stringify("skipped"), scopeKey: PIK }] });
  const read = await readEngineFacts(engine, PIK, nodes);
  assert.ok(read.variables.some((v) => v.name === "e4_status"), "the fifth agent's status was read");
});

test("PR #1981 review: a burst of drain gates cannot spend the budget a human node's open task needs", async () => {
  const nodes: ResolvedNodeRef[] = [{ id: "h", kind: "human", element: "h0", emits: [], dependsOn: [] } as unknown as ResolvedNodeRef];
  for (let i = 0; i < 47; i++) nodes.push({ id: `a${i}`, kind: "agent", element: `e${i}`, emits: [], dependsOn: [] });
  const base = pagedEngine({ elements: [], variables: [] });
  const gates = Array.from({ length: 47 }, (_, i) => ({ processInstanceKey: String(5000 + i), state: "ACTIVE" }));
  const engine = {
    ...base,
    searchProcessInstances: async (f: { parentProcessInstanceKey?: string; processDefinitionId?: string } = {}) =>
      f.parentProcessInstanceKey === PIK
        ? f.processDefinitionId === LOCK_DRAIN_GATE_PROCESS_ID
          ? gates
          : f.processDefinitionId === DELIVERY_HUMAN_PROCESS_ID
            ? [{ processInstanceKey: "900", state: "ACTIVE" }]
            : []
        : [{ state: "ACTIVE" }],
    searchVariables: async (f: { processInstanceKey?: string; scopeKey?: string; name?: string } = {}) =>
      f.processInstanceKey === "900"
        ? [{ name: "nodeElement", value: JSON.stringify("h0"), scopeKey: "900" }]
        : Number(f.processInstanceKey) >= 5000
          ? [{ name: "nodeElement", value: JSON.stringify(`e${Number(f.processInstanceKey) - 5000}`), scopeKey: String(f.processInstanceKey) }]
          : base.searchVariables(f),
    searchUserTasks: async (f: { processInstanceKey?: string } = {}) =>
      f.processInstanceKey === "900" ? [{ userTaskKey: "uh", elementId: "task" }] : Number(f.processInstanceKey) >= 5000 ? [{ userTaskKey: `u${f.processInstanceKey}`, elementId: "lock-drain-escalation" }] : [],
  };
  const read = await readEngineFacts(engine, PIK, nodes);
  assert.ok(read.userTasks.some((t) => t.userTaskKey === "uh"), "the human node's open task was read");
  assert.ok(read.userTasks.some((t) => t.elementId.endsWith("_lockDrain")), "drain gates are still attributed");
  assert.equal(read.truncated, true, "the dropped drain gates mark the read truncated");
});

test("PR #1981 review: a type's children past its fixed share still read with the remaining request budget", async () => {
  const nodes: ResolvedNodeRef[] = [];
  for (let i = 0; i < 31; i++) nodes.push({ id: `h${i}`, kind: "human", element: `h${i}`, emits: [], dependsOn: [] } as unknown as ResolvedNodeRef);
  const base = pagedEngine({ elements: [], variables: [] });
  const cells = Array.from({ length: 31 }, (_, i) => ({ processInstanceKey: String(6000 + i), state: "ACTIVE" }));
  const engine = {
    ...base,
    searchProcessInstances: async (f: { parentProcessInstanceKey?: string; processDefinitionId?: string } = {}) =>
      f.parentProcessInstanceKey === PIK ? (f.processDefinitionId === DELIVERY_HUMAN_PROCESS_ID ? cells : []) : [{ state: "ACTIVE" }],
    searchVariables: async (f: { processInstanceKey?: string; scopeKey?: string; name?: string } = {}) =>
      Number(f.processInstanceKey) >= 6000
        ? [{ name: "nodeElement", value: JSON.stringify(`h${Number(f.processInstanceKey) - 6000}`), scopeKey: String(f.processInstanceKey) }]
        : base.searchVariables(f),
    searchUserTasks: async (f: { processInstanceKey?: string } = {}) =>
      Number(f.processInstanceKey) >= 6000 ? [{ userTaskKey: `u${f.processInstanceKey}`, elementId: "task" }] : [],
  };
  const read = await readEngineFacts(engine, PIK, nodes);
  for (let i = 0; i < 31; i++) assert.ok(read.userTasks.some((t) => t.userTaskKey === `u${6000 + i}`), `human h${i}'s open task was read`);
});

test("PR #1981 review: 50 agents' speculative PR reads never starve an 11th open human task", async () => {
  const nodes: ResolvedNodeRef[] = [];
  for (let i = 0; i < 50; i++) nodes.push({ id: `a${i}`, kind: "agent", element: `e${i}`, emits: [], dependsOn: [] });
  for (let i = 0; i < 11; i++) nodes.push({ id: `h${i}`, kind: "human", element: `h${i}`, emits: [], dependsOn: [] } as unknown as ResolvedNodeRef);
  const base = pagedEngine({ elements: [], variables: [] });
  const cells = Array.from({ length: 11 }, (_, i) => ({ processInstanceKey: String(7000 + i), state: "ACTIVE" }));
  const engine = {
    ...base,
    searchProcessInstances: async (f: { parentProcessInstanceKey?: string; processDefinitionId?: string } = {}) =>
      f.parentProcessInstanceKey === PIK ? (f.processDefinitionId === DELIVERY_HUMAN_PROCESS_ID ? cells : []) : [{ state: "ACTIVE" }],
    searchVariables: async (f: { processInstanceKey?: string; scopeKey?: string; name?: string } = {}) =>
      Number(f.processInstanceKey) >= 7000
        ? [{ name: "nodeElement", value: JSON.stringify(`h${Number(f.processInstanceKey) - 7000}`), scopeKey: String(f.processInstanceKey) }]
        : base.searchVariables(f),
    searchUserTasks: async (f: { processInstanceKey?: string } = {}) =>
      Number(f.processInstanceKey) >= 7000 ? [{ userTaskKey: `u${f.processInstanceKey}`, elementId: "task" }] : [],
  };
  const read = await readEngineFacts(engine, PIK, nodes);
  for (let i = 0; i < 11; i++) assert.ok(read.userTasks.some((t) => t.userTaskKey === `u${7000 + i}`), `human h${i}'s open task was read`);
});

test("PR #1981 review: an active lock-drain child with no attributable nodeElement marks the view truncated", async () => {
  const nodes: ResolvedNodeRef[] = [{ id: "n0", kind: "agent", element: "e0", emits: [], dependsOn: [] }];
  const base = pagedEngine({ elements: [], variables: [] });
  const engine = {
    ...base,
    searchProcessInstances: async (f: { parentProcessInstanceKey?: string; processDefinitionId?: string } = {}) =>
      f.parentProcessInstanceKey === PIK
        ? f.processDefinitionId === LOCK_DRAIN_GATE_PROCESS_ID
          ? [{ processInstanceKey: "778", state: "ACTIVE" }]
          : []
        : [{ state: "ACTIVE" }],
    searchVariables: async (f: { processInstanceKey?: string; scopeKey?: string; name?: string } = {}) =>
      f.processInstanceKey === "778" ? [] : base.searchVariables(f),
    searchUserTasks: async (f: { processInstanceKey?: string } = {}) => (f.processInstanceKey === "778" ? [{ userTaskKey: "u1", elementId: "lock-drain-escalation" }] : []),
  };
  const read = await readEngineFacts(engine, PIK, nodes);
  assert.equal(read.truncated, true);
});
