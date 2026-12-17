// Issue #1350: the readiness escalation question names the real blocker, never claims the upstream
// is "now-published", and spells out what acknowledge / abandon do.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readinessWaitLabel } from "./feature.ts";
import { readFileSync } from "node:fs";
import { issueStateCommand, parseProbe, type ReadinessProbe } from "./readiness.ts";
import { READINESS_ACK_RECHECK_CAP, readinessEscalationQuestion } from "./userTasks.ts";

const blockedOn = (repo: string, n: number): ReadinessProbe => parseProbe({ kind: "command", target: issueStateCommand(repo, n), onTimeout: "escalate" });

test("readinessWaitLabel: a blockedOn dispatch names each blocker and its open state", () => {
  const label = readinessWaitLabel([blockedOn("nanobpm/nano-workforce", 1345)]);
  assert.equal(label, "waiting on nanobpm/nano-workforce#1345 (still open: not yet closed/merged)");
});

test("readinessWaitLabel: an ungated run has no label", () => {
  assert.equal(readinessWaitLabel(null), null);
  assert.equal(readinessWaitLabel([]), null);
});

test("readinessEscalationQuestion: a blockedOn timeout names the blocker and never says now-published", () => {
  const q = readinessEscalationQuestion(readinessWaitLabel([blockedOn("nanobpm/nano-coder", 490)]));
  assert.match(q, /nanobpm\/nano-coder#490 \(still open/);
  assert.doesNotMatch(q, /now-published|published/i);
  assert.match(q, /Acknowledge = keep waiting/);
  assert.match(q, /Abandon = end the run/);
  assert.ok(q.includes(READINESS_ACK_RECHECK_CAP));
});

test("readinessEscalationQuestion: the fallback does not claim publication", () => {
  for (const label of [null, undefined, "", "   "]) {
    const q = readinessEscalationQuestion(label);
    assert.doesNotMatch(q, /published/i);
    assert.match(q, /not ready yet/);
    assert.match(q, /Abandon = end the run/);
  }
});

test("readinessEscalationQuestion: a plan wait-gate label is wrapped, not replaced", () => {
  const q = readinessEscalationQuestion("waiting on @scope/upstream@1.2.0 · re-checks every 30s");
  assert.match(q, /^The readiness preflight timed out while still waiting on @scope\/upstream@1\.2\.0/);
});

test("the acknowledge re-check cap in feature.bpmn matches READINESS_ACK_RECHECK_CAP (no drift)", () => {
  const bpmn = readFileSync(new URL("../resources/processes/feature.bpmn", import.meta.url), "utf8");
  assert.ok(
    bpmn.includes(`=if readinessResolution = "acknowledge" then "${READINESS_ACK_RECHECK_CAP}" else `),
    "be_pf_probe_timeout must use the acknowledged re-check cap",
  );
});

test("readinessEscalationQuestion: a wait-gate never claims publication nor promises a quiet re-check", () => {
  const q = readinessEscalationQuestion(null, "wait-gate");
  assert.doesNotMatch(q, /published|keep waiting/i);
  assert.match(q, /Acknowledge = proceed without the upstream/);
});
