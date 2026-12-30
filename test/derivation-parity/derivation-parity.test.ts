// Derivation-parity suite for epic nanobpm/nano-ide#314 (S5, sub-issue #320).
//
// For every nano-workforce golden in `resources/processes/*.bpmn`, assert that
// its code-first `defineFlow` port (see `./flows.ts`) derives a BPMN model that
// is STRUCTURALLY EQUAL to the checked-in golden, using the S0 parity harness
// (`@nanobpm/workflow/test-support`). The harness normalizes both models (strips
// DI, canonicalizes ids/ordering) and diffs their semantic structure — nodes,
// sequence flows, message subscriptions, timer/boundary definitions, user tasks,
// and linked resources — with a legible red/green diff on mismatch.
//
// Ported models run a real `assertDerivationParity`; parked models (see
// `./flows.ts`) are reported as skipped WITH their precise reason, in three
// blocker classes — class 1: multiple top-level start/end events; class 2:
// arbitrary control-flow graph (`convergence-loop`); class 3: the engine-native
// agent-task marker (`retro`, issue #745). Companion diagnostics prove each
// blocker is real against the goldens themselves. No golden is modified to
// force a match — the derivation must reproduce the checked-in file.

import { test } from "node:test";
import { readFileSync } from "node:fs";
import { assert, assertEquals } from "#test-assert";
import { assertDerivationParity, diffModels, modelsEqual, normalize } from "@nanobpm/workflow/test-support";
import { declarativeToBpmn, defineFlow } from "@nanobpm/workflow";
import { PORTS, retroFlow } from "./flows.ts";

const ROOT = decodeURIComponent(new URL("../../", import.meta.url).pathname);
const goldenPath = (model: string): string => `${ROOT}resources/processes/${model}.bpmn`;

test("derivation parity — nano-workforce corpus", async (t) => {
  for (const port of PORTS) {
    const golden = goldenPath(port.model);
    const flow = port.flow;
    if (flow) {
      await t.test(`${port.model} derives its golden`, () => {
        assertDerivationParity(flow, golden);
      });
    } else {
      await t.test(`${port.model} (pending port)`, { skip: port.blockedReason ?? "pending" }, () => {});
    }
  }
});

// Every entry either derives its golden or documents why it cannot — so the
// corpus is fully accounted for and no model is silently dropped.
test("every corpus model is either ported or has a documented blocker", () => {
  const expected = [
    "retro",
    "spine-demo",
    "readiness-gate",
    "feature",
    "convergence-loop",
    "merge-loop",
    "plan-fanout",
    "delivery-human",
    "friction-sweep",
    "issue-triage",
    "batch-plan",
    "implement-cell",
    "agent-work-sla",
    "converge-cell",
    "merge-cell",
    "wait-gate",
    "human-escalation",
    "escalation-steward",
    "prerequisite-wait",
    "issue-labelling",
    "followup-review",
    "issue-delivery-settle",
    "release-gate",
    "issue-claim-gate",
    "pr-slot-gate",
    "lock-drain-gate",
    "wait-probe",
    "delivery-connector",
    "integration-fix",
  ];
  assertEquals(
    PORTS.map((p) => p.model),
    expected,
    "PORTS must cover all corpus goldens in the epic's authoring order",
  );
  for (const port of PORTS) {
    assert(
      port.flow !== undefined || (port.blockedReason && port.blockedReason.length > 0),
      `${port.model} must either be ported (flow) or carry a blockedReason`,
    );
  }
});

/**
 * Issue #1159/#1161: an activation-anchored agent SLA wraps the agent task in a `<x>-work` subProcess
 * (serial `pr.agent-sla-check` loop + queue-starvation timers) entered through a `<x>-sla-arm` throw
 * event, bounded by an interrupting CONDITIONAL boundary. Collapse that apparatus back to the bare agent
 * task (rewiring the arm's incomings and the scope's outgoings onto it) so a golden can be compared with
 * a code-first port that cannot express it. The boundary itself is stripped by the caller with the other
 * SLA boundaries.
 */
function unwrapActivationAnchoredSla(xml: string): string {
  let out = xml;
  const scope = /^[ \t]*<(?:\w+:)?subProcess\b[^>]*\bid="([^"]+)-work"[^>]*>[\s\S]*?<\/(?:\w+:)?subProcess>\r?\n/m;
  for (let m = out.match(scope); m; m = out.match(scope)) {
    const [block, prefix] = m;
    assert(block.includes("pr.agent-sla-check"), `${prefix}-work is an activation-anchored SLA scope`);
    const indent = block.match(/^[ \t]*/)?.[0] ?? "";
    const task = block.match(/^[ \t]*<(?:\w+:)?serviceTask\b[^>]*>(?:(?!<\/(?:\w+:)?serviceTask>)[\s\S])*agentType="external"[\s\S]*?<\/(?:\w+:)?serviceTask>/m)?.[0];
    assert(task, `${prefix}-work wraps one external agent task`);
    const taskId = task.match(/\bid="([^"]+)"/)?.[1] ?? "";
    const armRe = new RegExp(`^[ \\t]*<(?:\\w+:)?intermediateThrowEvent\\b[^>]*\\bid="${prefix}-sla-arm"[\\s\\S]*?<\\/(?:\\w+:)?intermediateThrowEvent>\\r?\\n`, "m");
    const arm = out.match(armRe)?.[0] ?? "";
    assert(arm, `${prefix}-sla-arm precedes ${prefix}-work`);
    const ins = [...arm.matchAll(/<(?:\w+:)?incoming>([^<]+)<\/(?:\w+:)?incoming>/g)].map((x) => x[1]);
    const head = block.slice(0, block.search(/<(?:\w+:)?startEvent\b/));
    const outs = [...head.matchAll(/<(?:\w+:)?outgoing>([^<]+)<\/(?:\w+:)?outgoing>/g)].map((x) => x[1]);
    const body = task
      .replace(/^[ \t]*<(?:\w+:)?(?:incoming|outgoing)>[^<]*<\/(?:\w+:)?(?:incoming|outgoing)>\r?\n/gm, "")
      .replace(/(<\/(?:\w+:)?serviceTask>)$/, `${ins.map((f) => `  <bpmn:incoming>${f}</bpmn:incoming>\n${indent}`).join("")}${outs.map((f) => `  <bpmn:outgoing>${f}</bpmn:outgoing>\n${indent}`).join("")}$1`)
      .split("\n")
      .map((l, i) => (i === 0 ? indent + l.trimStart() : l.replace(/^ {2}/, "")))
      .join("\n");
    out = out
      .replace(block, `${body}\n`)
      .replace(arm, "")
      .replace(new RegExp(`^[ \\t]*<(?:\\w+:)?sequenceFlow\\b[^>]*\\bsourceRef="${prefix}-sla-arm"[^>]*\\/>[ \\t]*\\r?\\n`, "m"), "")
      .replaceAll(`targetRef="${prefix}-sla-arm"`, `targetRef="${taskId}"`)
      .replaceAll(`sourceRef="${prefix}-work"`, `sourceRef="${taskId}"`);
  }
  return out;
}

// The blockers are not guesses — prove each against the goldens themselves.
//
// CLASS 1 — six goldens have MORE THAN ONE top-level start and/or end event,
// which the published `@nanobpm/workflow@0.12.0` compiler (a single
// `<startEvent id="Start">` + single `<endEvent id="End">`) cannot derive.
test("class-1 blocked goldens genuinely have multiple top-level start/end events", () => {
  const countTag = (xml: string, tag: string): number =>
    (xml.match(new RegExp(`<bpmn:${tag}\\b`, "g")) ?? []).length;

  const multiStartEndBlocked = new Set([
    "spine-demo",
    "readiness-gate",
    "feature",
    "merge-loop",
    "plan-fanout",
    "delivery-human",
    "friction-sweep",
    "issue-triage",
    "batch-plan",
    // Since issue #976 (the MCP tool message start + terminate end alongside the API's none start).
    "convergence-loop",
    // Issue #1384: an embedded poll subProcess (its own start/end) under a timer boundary.
    "prerequisite-wait",
  ]);
  for (const model of multiStartEndBlocked) {
    const xml = readFileSync(goldenPath(model), "utf8");
    const starts = countTag(xml, "startEvent");
    const ends = countTag(xml, "endEvent");
    assert(
      starts > 1 || ends > 1,
      `${model} is marked compiler-blocked but has ${starts} start(s)/${ends} end(s) — reclassify it`,
    );
  }

  // The single-start/single-end golden (retro) clears class 1; it is blocked on a LATER class
  // instead — the class-3 agent-task marker (proven below). (convergence-loop moved INTO class 1
  // with issue #976's MCP tool message start + terminate end, alongside its class-2 arbitrary
  // graph.)
  for (const model of ["retro"]) {
    // Its activation-anchored SLA scopes (issue #1161) are embedded subProcesses, not top-level events.
    const xml = unwrapActivationAnchoredSla(readFileSync(goldenPath(model), "utf8"));
    assertEquals(countTag(xml, "startEvent"), 1, `${model} should have one start event`);
    assertEquals(countTag(xml, "endEvent"), 1, `${model} should have one end event`);
  }
});

// CLASS 2 — convergence-loop has an ARBITRARY control-flow graph the structured-only builder cannot
// emit (independently of its class-1 multi-start/end, which issue #976 added with the MCP tool
// message start). Prove the three specific features against the golden itself.
test("convergence-loop golden has arbitrary-graph features the structured builder cannot emit", () => {
  const xml = readFileSync(goldenPath("convergence-loop"), "utf8");
  const between = (id: string, closeTag: string, tag: string): number => {
    // Count <bpmn:<tag>> occurrences inside the element `id`, whose end is its
    // own </bpmn:<closeTag>> (not the first nested close tag).
    const open = xml.indexOf(`id="${id}"`);
    assert(open >= 0, `convergence-loop golden is missing element id="${id}"`);
    const rest = xml.slice(open);
    const close = rest.indexOf(`</bpmn:${closeTag}>`);
    assert(close >= 0, `convergence-loop golden element id="${id}" is missing its closing </bpmn:${closeTag}>`);
    const body = rest.slice(0, close);
    return (body.match(new RegExp(`<bpmn:${tag}\\b`, "g")) ?? []).length;
  };
  // (a) the loop head is a serviceTask that MERGES its back-edges directly — after #786/#789 the
  // round-entry head capture (`capture-head`) is the loop head sitting BEFORE `review-round`, so it
  // is `capture-head` that absorbs the back-edges (f_start, the review loop, the answer resume, the
  // #786 husk auto-retry, the #796 bounded auto-ack re-entry f_ackRetry, and the #826 merge-approval
  // change request f_revise, and the #1252 GitHub-transient retry f_captureRetry, and the #791 review-wait timeout reconcile f_reviewReconciledLoop, and the #1548 uncounted no-workspace retry f_wsRetry; since #1876 the review loop and the reconcile loop join at gw-cap-route first, so one f_capRouteLoop edge replaces both; and the #1880 single waiting re-run f_waitingRerun); `review-round` then takes its single `f_capture` in-edge. A serviceTask
  // merging SIX back-edges directly is the arbitrary-graph shape the structured builder cannot emit —
  // the feature this asserts, now on `capture-head`.
  assertEquals(between("capture-head", "serviceTask", "incoming"), 9, "capture-head should merge 9 flows on the task itself");
  // #844: review-round also merges the bounded adversarial-findings back-edge (f_advFindings).
  assertEquals(between("review-round", "serviceTask", "incoming"), 2, "review-round takes f_capture + the f_advFindings back-edge");
  // (b) a single exclusive gateway forks FIVE heterogeneous-condition out-edges.
  assertEquals(between("gw-status", "exclusiveGateway", "outgoing"), 5, "gw-status should be a 5-way exclusive gateway (incl. the #1548 no-workspace arm)");
  // (c) a single exclusive gateway is at once an 8-way merge (incl. the #2014 f_conflictEscGate) and a 2-way split.
  assertEquals(between("gw-escalated", "exclusiveGateway", "incoming"), 8, "gw-escalated should merge 8 flows");
  assertEquals(between("gw-escalated", "exclusiveGateway", "outgoing"), 2, "gw-escalated should also split 2 ways");
});

// CLASS 2, empirical — demonstrate WHY the structured builder cannot reproduce
// (a): a `loop()` whose body starts with a task derives an exclusive-gateway
// loop head that absorbs the back-edge (in>=2), leaving the task itself at
// in=1. The golden instead merges its back-edges directly into `capture-head`
// (capture-head in=7: f_start, f_reviewLoop, f_answerLoop, the #786 f_huskRetry, the #796
// f_ackRetry re-entry, the #826 f_revise, and the #1252 f_captureRetry) with no loop-head gateway — a shape the builder cannot express.
test("loop() inserts a gateway head, so back-edges cannot merge into a task", () => {
  const probe = defineFlow("loop-head-probe", (w) => {
    w.loop((b) => {
      b.task("review-round", { jobType: "senior:pr-review" });
      b.branch("done", { then: (g) => g.break() });
    });
  });
  const model = normalize(declarativeToBpmn(probe));
  const inDegree = (n: string): number => Number(/<in=(\d+)/.exec(n)?.[1] ?? "0");
  const gateways = model.nodes.filter((n) => n.startsWith("exclusiveGateway"));
  const tasks = model.nodes.filter((n) => n.startsWith("serviceTask"));
  assert(
    gateways.some((n) => inDegree(n) >= 2),
    "loop() should derive an exclusive-gateway head that absorbs the back-edge (in>=2)",
  );
  assert(
    tasks.every((n) => inDegree(n) <= 1),
    "the loop-body task cannot itself be the back-edge merge (it stays in<=1)",
  );
});

// CLASS 3 — retro has a single top-level start/end (clears class 1) and a fully
// structured topology (clears class 2), but issue #745 added the engine-native
// AgentTask marker `<zeebe:agentDefinition agentType="external" />` to its two
// prompt-bearing `senior:*` tasks and the published compiler cannot emit it.
// Issue #849 then added an interrupting `agentSlaTimeout` timer boundary to each
// of those tasks (routing to the `conformance-escalation` user task) — the
// code-first builder cannot express a boundary event on a task either (its
// `FlowNode` union has no such node; AGENTS.md). Prove the blockers are real AND
// that they are the ONLY divergence, so the parked entry is a complete, verified
// port held ready — not an abandoned one.
test("retro's complete port differs from its golden by ONLY the agent-task marker + SLA boundaries (+ start envelope)", () => {
  const golden = readFileSync(goldenPath("retro"), "utf8");
  const derived = declarativeToBpmn(retroFlow);
  const markers = (xml: string): number =>
    (xml.match(/<(?:\w+:)?agentDefinition\b[^>]*\bagentType="external"/g) ?? []).length;
  const boundaries = (xml: string): number =>
    (xml.match(/<(?:\w+:)?boundaryEvent\b/g) ?? []).length;

  // (a) the golden really carries the marker, on BOTH of its agent tasks — and it
  //     cannot simply be dropped: app/agentic/vocab/agent-marker.test.ts is a
  //     defect-class guard requiring it on every deployed prompt-bearing agent task.
  assertEquals(markers(golden), 2, "retro's golden should mark senior:conformance and senior:retro");
  //     …and each marked task is SLA-bounded (issue #849; the defect-class guard is
  //     app/agentic/vocab/agent-sla-boundary.test.ts).
  assertEquals(boundaries(golden), 2, "retro's golden should SLA-bound both agent tasks");

  // (b) the published compiler emits none of it — the blockers are real, not a guess.
  //     When the marker assertion starts failing, upstream task() grew marker support;
  //     when the boundary assertion starts failing, the builder grew boundary events:
  //     un-park retro by threading `retroFlow` back into its PORTS entry in ./flows.ts.
  //     @nanobpm/workflow 0.20 task() now emits the marker on both agent tasks, so the
  //     marker is no longer a blocker — only the SLA boundaries keep retro parked.
  assertEquals(markers(derived), 2, "@nanobpm/workflow should emit <zeebe:agentDefinition/> on both agent tasks");
  assertEquals(boundaries(derived), 0, "@nanobpm/workflow can now emit boundary events — un-park retro");

  // (c) strip exactly the marker lines AND the SLA boundary blocks (plus their
  //     sequence flows, the two SLA recorder service tasks they feed, and the
  //     extra incomings on the escalation user task) from the golden and the port
  //     derives the WHOLE model green, through the shared harness's own
  //     normalize/equality — so nothing but the marker + SLA-escalation apparatus
  //     diverges.
  const unmarked = unwrapActivationAnchoredSla(golden)
    .replace(/^[ \t]*<(?:\w+:)?boundaryEvent\b[\s\S]*?<\/(?:\w+:)?boundaryEvent>\r?\n/gm, "")
    // the SLA recorder service tasks (record-conformance-sla / record-synthesize-sla) and the
    // `<!-- Agent-SLA recorders: … -->` comment block immediately preceding them
    .replace(/^[ \t]*<!--[\s\S]*?-->[ \t]*\r?\n(?=[ \t]*<(?:\w+:)?serviceTask\b[^>]*\bid="record-(?:conformance|synthesize)-sla")/gm, "")
    .replace(/^[ \t]*<(?:\w+:)?serviceTask\b[^>]*\bid="record-(?:conformance|synthesize)-sla"[\s\S]*?<\/(?:\w+:)?serviceTask>\r?\n/gm, "")
    .replace(/^[ \t]*<(?:\w+:)?sequenceFlow\b[^>]*\bsourceRef="be_[^"]*"[^>]*\/>[ \t]*\r?\n/gm, "")
    .replace(/^[ \t]*<(?:\w+:)?sequenceFlow\b[^>]*\bsourceRef="record-(?:conformance|synthesize)-sla"[^>]*\/>[ \t]*\r?\n/gm, "")
    .replace(/^[ \t]*<(?:\w+:)?incoming>f_(?:conformanceSla|synthesizeSla)(?:ToEsc)?<\/(?:\w+:)?incoming>[ \t]*\r?\n/gm, "")
    // the start-event data envelope (issue #975): the builder's start event carries no extension
    // elements, so strip the golden's `io.nanobpm.dataEnvelope.in` start declaration too. Its field
    // set is pinned against the app seed by app/startEnvelopeDrift.test.ts.
    .replace(/(<(?:\w+:)?startEvent\b[^>]*>)\s*<(?:\w+:)?extensionElements>[\s\S]*?<\/(?:\w+:)?extensionElements>/, "$1");
  assertEquals(markers(unmarked), 2, "the strip must keep both marker lines (the builder emits them)");
  assertEquals(boundaries(unmarked), 0, "the strip must remove every SLA boundary");
  const expected = normalize(unmarked);
  const actual = normalize(derived);
  assert(
    modelsEqual(expected, actual),
    `retro's port must derive its golden once the agent-task marker and SLA boundaries are stripped — residual drift:\n${diffModels(expected, actual)}`,
  );
});
