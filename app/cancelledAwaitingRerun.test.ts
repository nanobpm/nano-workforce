// Issue #2055: a cancelled CI run is pending, not failing, while a newer run of the same workflow on
// the same head is queued or running; a cancelled non-required check never blocks or escalates.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { checkGateConclusions, classifyMergeability, failingCheckNames, pendingCheckNames, allCheckNames, type PrState, withoutNonRequiredCancelled } from "./github.ts";
import { DEFAULT_MERGE_PROTOCOL, type MergeProtocol } from "./mergeProtocol.ts";

const OLD = "https://github.com/o/r/actions/runs/100/job/1";
const NEW = "https://github.com/o/r/actions/runs/200/job/2";

const cancelledOld = [
  { name: "build", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion: "CANCELLED", startedAt: "2026-12-27T14:00:00Z", completedAt: "2026-12-27T14:08:00Z", detailsUrl: OLD },
  { name: "test", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion: "CANCELLED", startedAt: "2026-12-27T14:00:00Z", completedAt: "2026-12-27T14:08:00Z", detailsUrl: OLD },
];

function stateOf(rollup: Parameters<typeof failingCheckNames>[0], mergeStateStatus = "BLOCKED"): PrState {
  const names = failingCheckNames(rollup);
  return {
    merged: false,
    state: "open",
    mergeStateStatus,
    failingChecks: names.length,
    failingCheckNames: names,
    presentCheckNames: allCheckNames(rollup),
    pendingCheckNames: pendingCheckNames(rollup),
    checkGateConclusions: checkGateConclusions(rollup),
    totalChecks: rollup.length,
    isDraft: false,
    headRefOid: null,
    mergeQueueEntry: null,
    unresolvedThreads: 0,
  };
}

const required: MergeProtocol = { ...DEFAULT_MERGE_PROTOCOL, requiredChecks: [{ name: "build", acceptedConclusions: ["SUCCESS"] }, { name: "test", acceptedConclusions: ["SUCCESS"] }] };

test("#2055: an older cancelled run with its replacement queued waits (no fix-ci, no escalation)", () => {
  const rollup = [
    ...cancelledOld,
    { name: "build", workflowName: "CI", event: "pull_request", status: "QUEUED", detailsUrl: NEW },
    { name: "test", workflowName: "CI", event: "pull_request", status: "QUEUED", detailsUrl: NEW },
  ];
  assertEquals(failingCheckNames(rollup), []);
  assertEquals(pendingCheckNames(rollup), ["build", "test"]);
  assertEquals(classifyMergeability(stateOf(rollup)), "waiting");
  assertEquals(classifyMergeability(stateOf(rollup), required), "waiting");
});

test("#2055: a replacement run that has not reported the cancelled job's name yet still holds it pending", () => {
  const rollup = [...cancelledOld, { name: "setup", workflowName: "CI", event: "pull_request", status: "IN_PROGRESS", startedAt: "2026-12-27T14:09:00Z", detailsUrl: NEW }];
  assertEquals(failingCheckNames(rollup), []);
  assertEquals(classifyMergeability(stateOf(rollup)), "waiting");
});

test("#2055: the replacement passes -> ready", () => {
  const rollup = [
    ...cancelledOld,
    { name: "build", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-27T15:00:00Z", completedAt: "2026-12-27T15:13:00Z", detailsUrl: NEW },
    { name: "test", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-27T15:00:00Z", completedAt: "2026-12-27T15:13:00Z", detailsUrl: NEW },
  ];
  assertEquals(failingCheckNames(rollup), []);
  assertEquals(classifyMergeability(stateOf(rollup, "CLEAN"), required), "ready");
});

test("#2055: the replacement fails -> blocked, listing only its failures", () => {
  const rollup = [
    ...cancelledOld,
    { name: "build", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-27T15:00:00Z", completedAt: "2026-12-27T15:13:00Z", detailsUrl: NEW },
    { name: "test", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-12-27T15:00:00Z", completedAt: "2026-12-27T15:13:00Z", detailsUrl: NEW },
  ];
  assertEquals(failingCheckNames(rollup), ["test"]);
  assertEquals(classifyMergeability(stateOf(rollup), required), "blocked");
});

test("#2055: a cancelled required check with no other run of its workflow still fails as today", () => {
  assertEquals(failingCheckNames(cancelledOld), ["build", "test"]);
  assertEquals(classifyMergeability(stateOf(cancelledOld), required), "blocked");
});

test("#2055: an in-flight run of a DIFFERENT workflow does not hold a cancellation pending", () => {
  const rollup = [...cancelledOld, { name: "lint", workflowName: "Lint", event: "pull_request", status: "QUEUED", detailsUrl: NEW }];
  assertEquals(failingCheckNames(rollup), ["build", "test"]);
});

test("#2055: an in-flight run that started BEFORE the cancelled run does not hold it pending", () => {
  const rollup = [
    { ...cancelledOld[0], startedAt: "2026-12-27T14:05:00Z" },
    { name: "deploy", workflowName: "CI", event: "pull_request", status: "IN_PROGRESS", startedAt: "2026-12-27T13:00:00Z", detailsUrl: NEW },
  ];
  assertEquals(failingCheckNames(rollup), ["build"]);
});

test("#2055: a cancelled non-required check neither blocks nor is listed", () => {
  const rollup = [
    { name: "build", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: NEW },
    { name: "test", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: NEW },
    { name: "upgrade", workflowName: "Upgrade harness", event: "schedule", status: "COMPLETED", conclusion: "CANCELLED", detailsUrl: OLD },
  ];
  const st = withoutNonRequiredCancelled(stateOf(rollup), required);
  assertEquals(st.failingCheckNames, []);
  assertEquals(st.failingChecks, 0);
  assertEquals(classifyMergeability(st, required) === "blocked", false);
  // A real failure of a non-required check, or unknown requirements, keep today's behaviour.
  const failed = [...rollup.slice(0, 2), { ...rollup[2], conclusion: "FAILURE" }];
  assertEquals(withoutNonRequiredCancelled(stateOf(failed), required).failingCheckNames, ["upgrade"]);
  assertEquals(withoutNonRequiredCancelled(stateOf(rollup), DEFAULT_MERGE_PROTOCOL).failingCheckNames, ["upgrade"]);
});
