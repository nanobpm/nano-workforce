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
  assert(hasFlow("gw-readiness", "issue-claim-call"), "root skips straight to the issue claim (issue #1668), then the repo lock");
  assert(hasFlow("gw-plan-claim", "gw-lock-join"), "a held claim continues to the repo lock");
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
  assert(hasFlow("readiness-preflight", "issue-claim-call"), "the gate leads (via the issue claim and repo lock) into the fan-out, before wave 0");
});

test("the preflight reuses the pr.readiness-probe worker (no reinvention)", () => {
  assertStringIncludes(flat, 'type="pr.readiness-probe"', "reuses the existing capability probe worker");
  assertStringIncludes(flat, 'value="ReadinessProbeIn"', "feeds the shared probe input envelope");
  assertStringIncludes(flat, 'value="ReadinessProbeOut"', "reads the shared probe output envelope");
});

test("issue #1147: a never-green producer PARKS the dependent — never a dispatch past an unmet gate", () => {
  assertStringIncludes(flat, "duration(probeTimeout)", "the probe loop is bounded by the reused =probeTimeout");
  assertStringIncludes(flat, "=probePollEvery", "retry cadence is driven by the engine timer");
  assert(hasFlow("be_pf_probe_timeout", "preflight-probe-last-attempt"), "a timed-out loop routes to one last empirical probe");
  assert(hasFlow("preflight-probe-last-attempt", "pf_gw"), "the last attempt can still take the ready path");
  assert(hasFlow("pf_gw", "preflight-probe-loop"), "a not-ready final probe (no escalate) re-parks into the probe loop");
  const intoEnd = [...flat.matchAll(/<bpmn:sequenceFlow\b[^>]*\btargetRef="pf_end"[^>]*>/g)];
  assertEquals(intoEnd.length, 1, "only the ready path settles the preflight");
  assert(hasFlow("pf_gw", "pf_end"), "the one path into pf_end is the ready gateway arm");
});

test("issue #1303: a stalled probe with onTimeout = escalate raises readiness-escalation-pf; ack re-parks, abandon ends without dispatch", () => {
  const esc = flat.match(/<bpmn:sequenceFlow\b[^>]*\bid="pf_escalate"[\s\S]*?<\/bpmn:sequenceFlow>/);
  assert(esc, "pf_escalate must exist");
  assert(hasFlow("pf_gw", "readiness-escalation-pf"), "the escalate arm opens the escalation task");
  assertStringIncludes(esc![0], 'trim(string(probe.onTimeout)) = "escalate"', "only an escalate-on-timeout probe escalates");
  // PR #1739 review: parseProbe() defaults an omitted/blank onTimeout to "escalate", so the gate must too.
  assertStringIncludes(esc![0], "probe.onTimeout = null", "an omitted onTimeout takes the default escalate policy");
  assertStringIncludes(esc![0], 'trim(string(probe.onTimeout)) = ""', "a blank onTimeout takes the default escalate policy");
  assertStringIncludes(esc![0], "ready != true", "a ready probe never escalates");
  assert(hasFlow("readiness-escalation-pf", "pf_gw_res"), "the human resolution is routed");
  assert(hasFlow("pf_gw_res", "preflight-probe-loop"), "acknowledge re-parks (never dispatches)");
  assert(hasFlow("pf_gw_res", "pf_abandoned"), "abandon ends the preflight");
  assertStringIncludes(flat, 'errorRef="Error_readinessAbandoned"', "abandon throws the readiness-abandoned error");
  assert(hasFlow("be_readiness_abandoned", "record-plan-readiness-abandoned"), "the abandon is persisted");
  assert(hasFlow("record-plan-readiness-abandoned", "EndReadinessAbandoned"), "and ends without dispatch");
  const be = flat.match(/<bpmn:boundaryEvent\b[^>]*\bid="be_readiness_abandoned"[^>]*>/);
  assertStringIncludes(be![0], 'attachedToRef="readiness-preflight"', "caught on the preflight subprocess");
  assert(!hasFlow("pf_gw_res", "pf_end"), "no resolution arm settles the gate");
});

test("PR #1739 review: the preflight normalises a week-based probeTimeout at entry (FEEL duration() rejects weeks)", () => {
  const sub = flat.match(/<bpmn:subProcess\b[^>]*\bid="readiness-preflight"[\s\S]*?<\/bpmn:extensionElements>/);
  assert(sub, "readiness-preflight must carry an ioMapping");
  assertStringIncludes(sub![0], 'target="probeTimeout"', "probeTimeout is re-mapped at subprocess entry");
  assertStringIncludes(sub![0], "^P[0-9]+W", "week forms are folded into days");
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

test("PR #1739 closer-look: mixed calendar/week probeTimeouts are canonicalised to FEEL-parseable day form", async () => {
  const { canonicalProbeTimeout } = await import("./plan.ts");
  assertEquals(canonicalProbeTimeout("P1M5D"), "P35D");
  assertEquals(canonicalProbeTimeout("P1Y2M"), "P425D");
  assertEquals(canonicalProbeTimeout("P1M2DT6H"), "P32DT6H");
  assertEquals(canonicalProbeTimeout("P1M1W"), "P37D");
  assertEquals(canonicalProbeTimeout(" PT30M "), "PT30M");
  for (const bad of ["P", "PT", "P0D", "1D", "P1DT", "P1.5D", "garbage"]) {
    let threw = false;
    try {
      canonicalProbeTimeout(bad);
    } catch {
      threw = true;
    }
    assert(threw, `expected ${bad} to be rejected`);
  }
});
