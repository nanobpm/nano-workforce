// Issue #2055: a cancelled CI run is pending, not failing, while a newer run of the same workflow on
// the same head is queued or running; a cancelled non-required check never blocks or escalates.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { checkGateApps, checkGateConclusions, classifyMergeability, failingCheckNames, headHasRedRequiredChecks, pendingCheckNames, allCheckNames, type PrState, withoutNonRequiredCancelled } from "./github.ts";
import { DEFAULT_MERGE_PROTOCOL, type MergeProtocol } from "./mergeProtocol.ts";

const OLD = "https://github.com/o/r/actions/runs/100/job/1";
const OLDER = "https://github.com/o/r/actions/runs/50/job/3";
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
    { name: "deploy", workflowName: "CI", event: "pull_request", status: "IN_PROGRESS", startedAt: "2026-12-27T13:00:00Z", detailsUrl: OLDER },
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

test("#2055: an OLDER queued run with no timestamps is not a replacement", () => {
  // `gh` renders an unset time as year 1; it proves nothing, exactly like an absent one.
  for (const startedAt of [undefined, "0001-01-01T00:00:00Z"]) {
    const rollup = [...cancelledOld, { name: "deploy", workflowName: "CI", event: "pull_request", status: "QUEUED", startedAt, detailsUrl: OLDER }];
    assertEquals(failingCheckNames(rollup), ["build", "test"]);
    assertEquals(classifyMergeability(stateOf(rollup), required), "blocked");
  }
});

test("#2055: a re-run of an older run id that started later is a replacement", () => {
  const rollup = [...cancelledOld, { name: "setup", workflowName: "CI", event: "pull_request", status: "IN_PROGRESS", startedAt: "2026-12-27T14:09:00Z", detailsUrl: OLDER }];
  assertEquals(failingCheckNames(rollup), []);
});

test("#2055: a run cancelled while queued (stamped started at its cancellation) still waits for the newer run", () => {
  const rollup = [
    { ...cancelledOld[0], startedAt: "2026-12-27T14:08:00Z" },
    { name: "setup", workflowName: "CI", event: "pull_request", status: "QUEUED", startedAt: "2026-12-27T14:07:58Z", detailsUrl: NEW },
  ];
  assertEquals(failingCheckNames(rollup), []);
  assertEquals(pendingCheckNames(rollup), ["build", "setup"]);
});

test("#2055: a running replacement's own result beats the cancellation that finished after it", () => {
  const replacement = (conclusion: string) => [
    ...cancelledOld,
    { name: "test", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion, startedAt: "2026-12-27T14:01:00Z", completedAt: "2026-12-27T14:03:00Z", detailsUrl: NEW },
    { name: "deploy", workflowName: "CI", event: "pull_request", status: "IN_PROGRESS", startedAt: "2026-12-27T14:03:00Z", detailsUrl: NEW },
  ];
  for (const rollup of [replacement("FAILURE"), replacement("FAILURE").reverse()]) {
    assertEquals(failingCheckNames(rollup), ["test"]);
    assertEquals(classifyMergeability(stateOf(rollup), required), "blocked");
  }
  assertEquals(checkGateConclusions(replacement("SUCCESS")).test, ["SUCCESS"]);
  assertEquals([...pendingCheckNames(replacement("SUCCESS"))].sort(), ["build", "deploy"]);
});

test("#2055: an even older green run never outranks the queued replacement", () => {
  const rollup = [
    { name: "test", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-27T13:00:00Z", completedAt: "2026-12-27T13:10:00Z", detailsUrl: OLDER },
    cancelledOld[1],
    { name: "test", workflowName: "CI", event: "pull_request", status: "QUEUED", detailsUrl: NEW },
  ];
  // The older run is red elsewhere, so it is no proof the cancellation is a duplicate.
  const red = { name: "build", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-12-27T13:00:00Z", completedAt: "2026-12-27T13:10:00Z", detailsUrl: OLDER };
  assertEquals(pendingCheckNames([...rollup, red]), ["test"]);
});

test("#2055: an ignored cancellation leaves the gate conclusions and apps, so a Mergify PR still enqueues", () => {
  const check = (name: string, conclusion: string, appId: number, event = "pull_request") => ({ name, workflowName: name, event, status: "COMPLETED", conclusion, appId });
  const rollup = [
    check("build", "SUCCESS", 1),
    check("Mergify Merge Queue", "NEUTRAL", 2),
    check("upgrade", "CANCELLED", 3, "schedule"),
    check("upgrade", "SUCCESS", 4, "push"),
    check("parity", "CANCELLED", 5, "schedule"),
  ];
  const mergify: MergeProtocol = { ...DEFAULT_MERGE_PROTOCOL, land: { method: "mergify-queue", comment: "@mergifyio queue" }, requiredChecks: [{ name: "build", acceptedConclusions: ["SUCCESS"] }] };
  const raw = { ...stateOf(rollup), checkGateApps: checkGateApps(rollup) };
  const st = withoutNonRequiredCancelled(raw, mergify);
  assertEquals({ ...st.checkGateConclusions }, { build: ["SUCCESS"], "Mergify Merge Queue": ["NEUTRAL"], upgrade: ["SUCCESS"] });
  assertEquals({ ...st.checkGateApps }, { build: [1], "Mergify Merge Queue": [2], upgrade: [4] });
  assertEquals(classifyMergeability(st, mergify), "ready");
  // The verdict functions normalise a raw state themselves.
  assertEquals(classifyMergeability(raw, mergify), "ready");
  assertEquals(headHasRedRequiredChecks(raw, mergify), false);
});

const NEWEST = "https://github.com/o/r/actions/runs/300/job/4";

test("#2056 review: an older green run never drops a cancellation whose newer replacement is queued", () => {
  const rollup = [
    { name: "build", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-27T13:55:00Z", completedAt: "2026-12-27T14:05:00Z", detailsUrl: OLDER },
    cancelledOld[0],
    { name: "setup", workflowName: "CI", event: "pull_request", status: "QUEUED", detailsUrl: NEW },
  ];
  assertEquals(failingCheckNames(rollup), []);
  assertEquals(pendingCheckNames(rollup), ["build", "setup"]);
});

test("#2056 review: the newest replacement decides even when it has settled and an older one still runs", () => {
  const rollup = [
    { ...cancelledOld[0], completedAt: "2026-12-27T14:20:00Z" },
    { name: "build", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-27T14:01:00Z", completedAt: "2026-12-27T14:03:00Z", detailsUrl: NEW },
    { name: "deploy", workflowName: "CI", event: "pull_request", status: "IN_PROGRESS", startedAt: "2026-12-27T14:01:00Z", detailsUrl: NEW },
    { name: "build", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-12-27T14:02:00Z", completedAt: "2026-12-27T14:04:00Z", detailsUrl: NEWEST },
    { name: "deploy", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-27T14:02:00Z", completedAt: "2026-12-27T14:05:00Z", detailsUrl: NEWEST },
  ];
  assertEquals(failingCheckNames(rollup), ["build"]);
});

test("#2056 review: a settled replacement's green result supersedes a cancellation that finished later", () => {
  const rollup = [
    { ...cancelledOld[0], completedAt: "2026-12-27T14:20:00Z" },
    { name: "build", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-27T14:01:00Z", completedAt: "2026-12-27T14:03:00Z", detailsUrl: NEW },
  ];
  assertEquals(failingCheckNames(rollup), []);
});

test("#2056 review: an incomplete GitHub required-check read keeps every cancellation", () => {
  const rollup = [{ name: "test", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion: "CANCELLED", completedAt: "2026-12-27T14:08:00Z", detailsUrl: OLD }];
  const partial: MergeProtocol = { ...DEFAULT_MERGE_PROTOCOL, githubRequiredChecks: [{ name: "build" }], githubRequiredChecksComplete: false };
  assertEquals(withoutNonRequiredCancelled(stateOf(rollup), partial).failingCheckNames, ["test"]);
  assertEquals(withoutNonRequiredCancelled(stateOf(rollup), { ...partial, githubRequiredChecksComplete: true }).failingCheckNames, []);
});

test("#2056 review: the replacement choice is rollup-order independent (highest run id wins)", () => {
  const cancelled = { ...cancelledOld[0], completedAt: "2026-12-27T14:20:00Z" };
  const run200 = { name: "build", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-27T14:10:00Z", completedAt: "2026-12-27T14:12:00Z", detailsUrl: NEW };
  const run300 = { name: "build", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-12-27T14:02:00Z", completedAt: "2026-12-27T14:04:00Z", detailsUrl: NEWEST };
  assertEquals(failingCheckNames([cancelled, run300, run200]), ["build"]);
  assertEquals(failingCheckNames([cancelled, run200, run300]), ["build"]);
});

test("#2056 review: an older run finishing last never hides the selected replacement's failure", () => {
  const cancelled = { ...cancelledOld[0], completedAt: "2026-12-27T14:08:00Z" };
  const run200 = { name: "build", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-27T14:01:00Z", completedAt: "2026-12-27T14:10:00Z", detailsUrl: NEW };
  const run300 = { name: "build", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-12-27T14:02:00Z", completedAt: "2026-12-27T14:09:00Z", detailsUrl: NEWEST };
  assertEquals(failingCheckNames([cancelled, run200, run300]), ["build"]);
  assertEquals(failingCheckNames([run300, run200, cancelled]), ["build"]);
});

/** Every ordering of a rollup: a verdict must never depend on the order GitHub lists the runs in. */
function orderings<T>(xs: T[]): T[][] {
  return xs.length < 2 ? [xs] : xs.flatMap((x, i) => orderings([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest]));
}

const buildRun = (detailsUrl: string, conclusion: string, start: string, end: string) => ({
  name: "build", workflowName: "CI", event: "pull_request", status: "COMPLETED", conclusion, startedAt: `2026-12-27T${start}:00Z`, completedAt: `2026-12-27T${end}:00Z`, detailsUrl,
});

test("#2056 review: a replacement that was itself cancelled decides nothing, so the gate never vanishes", () => {
  const run100 = buildRun(OLD, "CANCELLED", "14:00", "14:08");
  const run200 = buildRun(NEW, "SUCCESS", "14:01", "14:10");
  const run300 = buildRun(NEWEST, "CANCELLED", "14:02", "14:09");
  // Same verdict as without run 100: run 300 is a cancelled duplicate of the overlapping green run (#1985).
  assertEquals(checkGateConclusions([run200, run300]).build, ["SUCCESS"]);
  for (const rollup of orderings([run100, run200, run300])) {
    assertEquals(checkGateConclusions(rollup).build, ["SUCCESS"]);
    assertEquals(classifyMergeability(stateOf(rollup, "CLEAN"), { ...required, requiredChecks: [{ name: "build", acceptedConclusions: ["SUCCESS"] }] }), "ready");
  }
});

test("#2056 review: a cancelled replacement with no green run of the workflow still reads as failing", () => {
  const run100 = buildRun(OLD, "CANCELLED", "14:00", "14:08");
  const run300 = buildRun(NEWEST, "CANCELLED", "14:02", "14:09");
  for (const rollup of orderings([run100, run300])) assertEquals(failingCheckNames(rollup), ["build"]);
  for (const rollup of orderings([run100, buildRun(NEW, "FAILURE", "14:01", "14:10"), run300])) assertEquals(checkGateConclusions(rollup).build, ["FAILURE"]);
});

test("#2056 review: a later re-run decides the gate when the highest run id was cancelled", () => {
  const run100 = buildRun(OLD, "CANCELLED", "14:00", "14:20");
  const rerun200 = buildRun(NEW, "FAILURE", "14:10", "14:12");
  const run300 = buildRun(NEWEST, "CANCELLED", "14:02", "14:09");
  for (const rollup of orderings([run100, rerun200, run300])) assertEquals(checkGateConclusions(rollup).build, ["FAILURE"]);
});
