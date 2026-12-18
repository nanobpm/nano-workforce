// Structural guard for the inter-epic capability PREFLIGHT wired into plan-fanout (issue #292, slice
// S3). Before S3, `plan-fanout.bpmn` fanned out every epic immediately and `readiness-gate.bpmn` was a
// standalone process it never invoked. S3 seeds a LEADING capability readiness-gate before wave 0 for
// dependent epics: an exclusive gateway after Start routes a ROOT (readinessProbes == null) straight to
// ensure-base-branch, and a DEPENDENT into a multi-instance preflight subprocess (over =readinessProbes)
// that polls each producer's capability via the reused `pr.readiness-probe` worker and escalates
// (bounded) via the reused `readiness-escalation` form — never fanning a wave until the gate is green.
// The bound `pkg@version`s (resolvedArtifacts) ride the implement task's appendPrompt.
//
// Pure text assertions over the committed BPMN (no engine), matching the repo's model-guard style
// (see mergeEscalationUserTask.test.ts / mergeRebaseArm.test.ts).
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assert, assertEquals, assertStringIncludes } from "#test-assert";

const bpmn = readFileSync("resources/processes/plan-fanout.bpmn", "utf8");
const flat = bpmn.replace(/\s+/g, " ");

function hasFlow(source: string, target: string): boolean {
  const re = new RegExp(
    `<bpmn:sequenceFlow\\b[^>]*\\bsourceRef="${source}"[^>]*\\btargetRef="${target}"|` +
      `<bpmn:sequenceFlow\\b[^>]*\\btargetRef="${target}"[^>]*\\bsourceRef="${source}"`,
  );
  return re.test(flat);
}

test("Start routes through a readiness gateway that a ROOT skips and a DEPENDENT enters", () => {
  assert(hasFlow("Start", "gw-readiness"), "Start must reach the readiness gateway");
  const gw = flat.match(/<bpmn:exclusiveGateway\b[^>]*\bid="gw-readiness"[\s\S]*?<\/bpmn:exclusiveGateway>/);
  assert(gw, "gw-readiness must be an exclusiveGateway");
  // Default (root) skips straight to ensure-base-branch; the gated flow enters the preflight only when
  // readinessProbes is present (a dependent).
  assertStringIncludes(gw![0], 'default="f_readiness_skip"', "root (no probes) is the default skip flow");
  // Issue #1317: both readiness exits first take the repo lock, then ensure-base-branch.
  assert(hasFlow("gw-readiness", "gw-lock-join"), "root skips straight to the repo lock");
  assert(hasFlow("lock-wait", "ensure-base-branch"), "the granted lock leads to ensure-base-branch");
  assert(hasFlow("gw-readiness", "readiness-preflight"), "dependent enters the preflight subprocess");
  const gate = flat.match(/<bpmn:sequenceFlow\b[^>]*\bid="f_readiness_gate"[\s\S]*?<\/bpmn:sequenceFlow>/);
  assert(gate, "the gated flow must be conditional");
  assertStringIncludes(gate![0], "readinessProbes != null", "only a dependent (has probes) is gated");
});

test("the preflight is a multi-instance subprocess over =readinessProbes collecting resolvedArtifacts", () => {
  const sub = flat.match(/<bpmn:subProcess\b[^>]*\bid="readiness-preflight"[\s\S]*?<\/bpmn:subProcess>/);
  assert(sub, "readiness-preflight must be a subProcess");
  assertStringIncludes(sub![0], "<bpmn:multiInstanceLoopCharacteristics", "it waits for ALL producers in parallel");
  assertStringIncludes(sub![0], 'inputCollection="=readinessProbes"', "one instance per seeded capability probe");
  assertStringIncludes(sub![0], 'outputCollection="resolvedArtifacts"', "binds each resolved pkg@version");
  assert(hasFlow("readiness-preflight", "gw-lock-join"), "the gate leads (via the repo lock) into the fan-out, before wave 0");
});

test("the preflight reuses the pr.readiness-probe worker (no reinvention)", () => {
  assertStringIncludes(flat, 'type="pr.readiness-probe"', "reuses the existing capability probe worker");
  assertStringIncludes(flat, 'value="ReadinessProbeIn"', "feeds the shared probe input envelope");
  assertStringIncludes(flat, 'value="ReadinessProbeOut"', "reads the shared probe output envelope");
});

test("issue #1147: a never-green producer PARKS the dependent — no escalation, and never a dispatch past an unmet gate", () => {
  // The probe loop is still bounded by =probeTimeout (each bound runs one last empirical probe), but a
  // still-not-ready result re-parks into the loop instead of escalating — and nothing but a green probe
  // reaches pf_end, so the fan-out can never run ahead of an unmet capability (the pi:773674 class:
  // an escalation's acknowledge/SLA/abandon arms used to fall through to pf_end and dispatch).
  assertStringIncludes(flat, "=probeTimeout", "the probe loop is bounded by the reused =probeTimeout");
  assertStringIncludes(flat, "=probePollEvery", "retry cadence is driven by the engine timer");
  assert(hasFlow("be_pf_probe_timeout", "preflight-probe-last-attempt"), "a timed-out loop routes to one last empirical probe");
  assert(hasFlow("preflight-probe-last-attempt", "pf_gw"), "the last attempt can still take the ready path");
  assert(hasFlow("pf_gw", "preflight-probe-loop"), "a not-ready final probe re-parks into the probe loop");
  assert(!flat.includes('id="readiness-escalation-pf"'), "the preflight opens no escalation task");
  const intoEnd = [...flat.matchAll(/<bpmn:sequenceFlow\b[^>]*\btargetRef="pf_end"[^>]*>/g)];
  assertEquals(intoEnd.length, 1, "only the ready path settles the preflight");
  assert(hasFlow("pf_gw", "pf_end"), "the one path into pf_end is the ready gateway arm");
});

test("the bound resolvedArtifacts version rides the implement cell's appendPrompt", () => {
  // The per-wave implement/escalation segment is composed into `implement-cell` (ADR 0006 S4), so the
  // bound `pkg@version`s ride the MI `implement-cell` callActivity's ioMapping into the cell, whose
  // `implement-task` threads them into the slice prompt's appendPrompt.
  const call = flat.match(/<bpmn:callActivity\b[^>]*\bid="implement-cell-call"[\s\S]*?<\/bpmn:callActivity>/);
  assert(call, "the implement-cell callActivity must exist");
  assertStringIncludes(call![0], "resolvedArtifacts", "the bound pkg@version is threaded into the cell's slice prompt");
  const cell = readFileSync("resources/processes/implement-cell.bpmn", "utf8").replace(/\s+/g, " ");
  const task = cell.match(/<bpmn:serviceTask\b[^>]*\bid="implement-task"[\s\S]*?<\/bpmn:serviceTask>/);
  assert(task, "implement-cell must own the implement-task");
  assertStringIncludes(task![0], "resolvedArtifacts", "the cell's implement-task appendPrompt consumes the bound pkg@version");
});
