// The repo-lock wait is bounded (issue #1318): in feature.bpmn, plan-fanout.bpmn and convergence-loop.bpmn the whole wait loop
// sits in a `lock-wait` subprocess raced by an interrupting drain-timeout boundary that escalates to a
// human-only `lock-drain-escalation` task (keep waiting → re-enter the wait; abandon → lock.release).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { ESCALATION_TASK_ELEMENTS, HUMAN_COMPLETABLE_ELEMENTS } from "./agentCompletion.ts";
import { STEWARD_NEVER_RESOLVE_ELEMENTS } from "./escalationSteward.ts";
import { LOCK_DRAIN_TIMEOUT } from "./repoLock.ts";
import { LOCK_DRAIN_ESCALATION_ELEMENT, lockDrainEscalationQuestion, userTaskKindLabel } from "./userTasks.ts";

const read = (f: string) => readFileSync(new URL(`../resources/processes/${f}`, import.meta.url), "utf8");

// What the held lock leads into, and which recorder persists a lock abandon, per process.
const AFTER_LOCK: Record<string, string> = { "feature.bpmn": "ensure-base-branch", "plan-fanout.bpmn": "ensure-base-branch", "convergence-loop.bpmn": "capture-head" };
const RECORDER: Record<string, string> = { "feature.bpmn": "pr.record-feature-abandoned", "plan-fanout.bpmn": "pr.record-plan-abandoned", "convergence-loop.bpmn": "pr.record-pr-abandoned" };

for (const file of ["feature.bpmn", "plan-fanout.bpmn", "convergence-loop.bpmn"]) {
  const xml = read(file);
  const proc = xml.slice(xml.indexOf("<bpmn:process"), xml.indexOf("</bpmn:process>"));
  const flows = [...proc.matchAll(/<bpmn:sequenceFlow id="([^"]+)"[^>]*sourceRef="([^"]+)" targetRef="([^"]+)"/g)].map((m) => ({ source: m[2], target: m[3] }));
  const into = (id: string) => flows.filter((f) => f.target === id).map((f) => f.source).sort();
  const outOf = (id: string) => flows.filter((f) => f.source === id).map((f) => f.target).sort();

  test(`${file}: the whole lock wait loop lives inside the lock-wait subprocess`, () => {
    const sub = /<bpmn:subProcess id="lock-wait"[\s\S]*?<\/bpmn:subProcess>/.exec(proc)?.[0] ?? "";
    for (const id of ["lock-acquire", "gw-lock", "gw-wait-lock", "wait-lock", "lock-recheck", "lock-wait-end"]) {
      assert.match(sub, new RegExp(`id="${id}"`), `${id} is inside lock-wait`);
    }
    assert.deepEqual(outOf("lock-wait"), [AFTER_LOCK[file]]);
  });

  test(`${file}: an interrupting drain-timeout boundary escalates to the human lock-drain task`, () => {
    const be = /<bpmn:boundaryEvent id="be_lock_drain"([^>]*)>[\s\S]*?<\/bpmn:boundaryEvent>/.exec(proc);
    assert.ok(be, "be_lock_drain exists");
    assert.match(be[1], /attachedToRef="lock-wait"/);
    assert.doesNotMatch(be[1], /cancelActivity="false"/, "the drain timeout interrupts the wait");
    const dur = /<bpmn:timeDuration[^>]*>([^<]+)<\/bpmn:timeDuration>/.exec(be[0])?.[1] ?? "";
    assert.match(dur, /lockDrainTimeout/);
    assert.ok(dur.includes(`"${LOCK_DRAIN_TIMEOUT}"`), `the FEEL fallback (${dur}) mirrors LOCK_DRAIN_TIMEOUT`);
    assert.deepEqual(outOf("be_lock_drain"), [LOCK_DRAIN_ESCALATION_ELEMENT]);
    assert.match(proc, /<bpmn:userTask id="lock-drain-escalation"[\s\S]*?formId="lock-drain-escalation"/);
  });

  test(`${file}: keep waiting re-enters the wait; abandon releases the lock before ending`, () => {
    // feature.bpmn drops its cross-instance issue claim first (issue #1349), then releases the lock.
    const abandonHead = file === "feature.bpmn" ? "issue-claim-release-abandoned" : "lock-release-abandoned";
    assert.deepEqual(outOf("gw-lock-drain"), ["gw-lock-join", abandonHead]);
    if (file === "feature.bpmn") assert.deepEqual(outOf(abandonHead), ["lock-release-abandoned"]);
    assert.match(proc, /<bpmn:exclusiveGateway id="gw-lock-drain"[^>]*default="f_lockDrainWait"/);
    assert.deepEqual(outOf("gw-lock-join"), ["lock-wait"]);
    assert.match(proc, /<bpmn:serviceTask id="lock-release-abandoned"[^>]*>\s*<bpmn:extensionElements>\s*<zeebe:taskDefinition type="lock.release" \/>/);
    const end = /<bpmn:endEvent id="EndLockAbandoned"/.test(proc);
    assert.ok(end);
    assert.ok(into("EndLockAbandoned").length === 1);
  });

  // PR #1504 review: an abandon that only releases the lock ends COMPLETED with a live row, which the
  // completion reconcilers fold to a success outcome. Every lock abandon must PERSIST the abandon.
  test(`${file}: the abandon edge records the abandonment before ending`, () => {
    const recorder = RECORDER[file];
    const [src] = into("EndLockAbandoned");
    const task = new RegExp(`<bpmn:serviceTask id="${src}"[^>]*>\\s*<bpmn:extensionElements>\\s*<zeebe:taskDefinition type="([^"]+)"`).exec(proc);
    assert.equal(task?.[1], recorder);
    let [prev] = into(src ?? "");
    // Issue #1668: a plan releases its issue claim between the lock release and the record.
    if (prev === "issue-claim-release-abandoned") [prev] = into(prev);
    assert.equal(prev, "lock-release-abandoned");
  });
}

test("the lock-drain escalation is a registered, human-only decision with a deployed form", () => {
  assert.ok(userTaskKindLabel(LOCK_DRAIN_ESCALATION_ELEMENT));
  assert.ok(HUMAN_COMPLETABLE_ELEMENTS.has(LOCK_DRAIN_ESCALATION_ELEMENT));
  assert.equal(ESCALATION_TASK_ELEMENTS.has(LOCK_DRAIN_ESCALATION_ELEMENT), false);
  assert.ok(STEWARD_NEVER_RESOLVE_ELEMENTS.has(LOCK_DRAIN_ESCALATION_ELEMENT));
  assert.ok(existsSync(new URL("../resources/forms/lock-drain-escalation.form", import.meta.url)));
});

test("lockDrainEscalationQuestion names the repo, with a fallback", () => {
  assert.match(lockDrainEscalationQuestion("owner/repo"), /owner\/repo/);
  assert.match(lockDrainEscalationQuestion(null), /its repository/);
  // Issue #1362 review: a graph step names itself and says Abandon skips only it.
  const q = lockDrainEscalationQuestion("owner/repo", "n3");
  assert.match(q, /step n3/);
  assert.match(q, /skip this step/);
  assert.doesNotMatch(q, /abandon the run/);
});
