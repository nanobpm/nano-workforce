// Model guard for issue #1252: capture-head's transient GitHub failure is a MODELLED wait (a FEEL
// timer re-entering capture-head), bounded by an escalation — never an immediate-retry incident.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const flat = readFileSync(new URL("../resources/processes/convergence-loop.bpmn", import.meta.url), "utf8").replace(/\n\s*/g, " ");
const el = (tag: string, id: string) => flat.match(new RegExp(`<bpmn:${tag}\\b[^>]*\\bid="${id}".*?</bpmn:${tag}>`))?.[0] ?? "";
const flow = (id: string) => flat.match(new RegExp(`<bpmn:sequenceFlow\\b[^>]*\\bid="${id}"[^>]*?(?:/>|>.*?</bpmn:sequenceFlow>)`))?.[0] ?? "";

test("capture-head seeds the retry-capable marker and resets the retry vars on every result (#1252)", () => {
  const task = el("serviceTask", "capture-head");
  assert.ok(task.includes('<zeebe:input source="=true" target="captureRetryCapable" />'));
  assert.ok(task.includes('source="=if captureTransient = true then captureRetryRound else 0" target="captureRetryRound"'));
  assert.ok(task.includes("<bpmn:outgoing>f_toCaptureGate</bpmn:outgoing>"));
});

test("gw-capture: transient → FEEL timer → back to capture-head; exhausted → escalation; default → liveness (#1252)", () => {
  const gw = el("exclusiveGateway", "gw-capture");
  assert.ok(gw.includes('default="f_capture"'));
  assert.match(flow("f_captureTransient"), /targetRef="wait-capture-retry".*=captureTransient = true/);
  assert.match(el("intermediateCatchEvent", "wait-capture-retry"), /<bpmn:timeDuration[^>]*>=captureRetryDelay</);
  assert.match(flow("f_captureRetry"), /sourceRef="wait-capture-retry" targetRef="capture-head"/);
  assert.match(flow("f_captureEscalate"), /targetRef="persist-escalation-capturehead".*=captureEscalate = true/);
  assert.ok(el("serviceTask", "persist-escalation-capturehead").includes('source="=captureEscalateReason" target="question"'));
  assert.match(flow("f_captureEscGate"), /targetRef="gw-escalated"/);
  assert.match(flow("f_capture"), /sourceRef="gw-capture" targetRef="liveness-round"/);
});
