// Issue #2055: a cancelled CI run is pending, not failing, while a newer run of the same workflow on
// the same head is queued or running.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { allCheckNames, applyRollupEvents, awaitingRerunCheckNames, checkGateApps, checkGateConclusions, classifyMergeability, decidedFailingCheckNames, failingCheckNames, type PrState, pendingCheckNames } from "./github.ts";
import { DEFAULT_MERGE_PROTOCOL, type MergeProtocol } from "./mergeProtocol.ts";

type Rollup = Parameters<typeof failingCheckNames>[0];
type Entry = Rollup[number];

function stateOf(rollup: Rollup, mergeStateStatus = "BLOCKED"): PrState {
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
    checkGateApps: checkGateApps(rollup),
    awaitingRerunCheckNames: awaitingRerunCheckNames(rollup),
    decidedFailingCheckNames: decidedFailingCheckNames(rollup),
    totalChecks: rollup.length,
    isDraft: false,
    headRefOid: null,
    mergeQueueEntry: null,
    unresolvedThreads: 0,
  };
}

/** Every ordering of a rollup: a verdict must never depend on the order GitHub lists the runs in. */
function orderings<T>(xs: T[]): T[][] {
  return xs.length < 2 ? [xs] : xs.flatMap((x, i) => orderings([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest]));
}

/** One check of run `run` (attempt `attempt`). `result` is a conclusion, or QUEUED / IN_PROGRESS.
 * Older runs FINISH LAST here, so any ordering by job time would pick the wrong run. */
function check(name: string, run: number, result: string, over: Partial<Entry> = {}): Entry {
  const live = result === "QUEUED" || result === "IN_PROGRESS";
  const attempt = over.runAttempt ?? 1;
  const minute = String(50 - run * 10 - attempt).padStart(2, "0");
  return {
    name,
    workflowName: "CI",
    workflowId: 9,
    event: "pull_request",
    appId: 1,
    runNumber: run,
    runAttempt: attempt,
    runStatus: live ? "IN_PROGRESS" : "COMPLETED",
    ...(live ? { status: result } : { status: "COMPLETED", conclusion: result, startedAt: "2026-12-27T14:00:00Z", completedAt: `2026-12-27T14:${minute}:00Z` }),
    ...over,
  };
}

const buildRequired: MergeProtocol = { ...DEFAULT_MERGE_PROTOCOL, requiredChecks: [{ name: "build", acceptedConclusions: ["SUCCESS"] }] };
const running = { runStatus: "IN_PROGRESS" };

/** `build` gives the gate's conclusions: `""` is pending. */
const table: { name: string; rollup: Entry[]; build: string[]; verdict: string }[] = [
  { name: "newest queued", rollup: [check("build", 1, "CANCELLED"), check("build", 2, "QUEUED")], build: [""], verdict: "waiting" },
  { name: "newest in progress, gate not reported yet", rollup: [check("build", 1, "CANCELLED"), check("setup", 2, "IN_PROGRESS")], build: [""], verdict: "waiting" },
  { name: "newest between two jobs (all its checks completed)", rollup: [check("build", 1, "CANCELLED"), check("setup", 2, "SUCCESS", running)], build: [""], verdict: "waiting" },
  { name: "newest running, an older SUCCESS is not promoted", rollup: [check("build", 1, "SUCCESS"), check("build", 2, "CANCELLED"), check("setup", 3, "QUEUED")], build: [""], verdict: "waiting" },
  { name: "newest running, its own FAILURE stays visible", rollup: [check("build", 1, "CANCELLED"), check("build", 2, "FAILURE", running), check("deploy", 2, "IN_PROGRESS")], build: ["FAILURE"], verdict: "blocked" },
  { name: "newest running, a FAILURE newer than the cancellation stays visible", rollup: [check("build", 1, "CANCELLED"), check("build", 2, "FAILURE"), check("setup", 3, "QUEUED")], build: ["FAILURE"], verdict: "blocked" },
  { name: "newest attempt queued", rollup: [check("build", 1, "CANCELLED"), check("build", 1, "QUEUED", { runAttempt: 2 })], build: [""], verdict: "waiting" },
  { name: "newest settled green", rollup: [check("build", 1, "CANCELLED"), check("build", 2, "SUCCESS")], build: ["SUCCESS"], verdict: "ready" },
  { name: "newest settled red", rollup: [check("build", 1, "CANCELLED"), check("build", 2, "SUCCESS"), check("build", 3, "FAILURE")], build: ["FAILURE"], verdict: "blocked" },
  { name: "newest settled cancelled: its own cancellation counts", rollup: [check("build", 1, "CANCELLED"), check("build", 2, "SUCCESS"), check("build", 3, "CANCELLED")], build: ["CANCELLED"], verdict: "blocked" },
  { name: "newest settled without the gate: an older failure does not vanish", rollup: [check("build", 1, "FAILURE"), check("setup", 2, "SUCCESS")], build: ["FAILURE"], verdict: "blocked" },
  { name: "only one run", rollup: [check("build", 1, "CANCELLED"), check("setup", 1, "SUCCESS")], build: ["CANCELLED"], verdict: "blocked" },
  { name: "the running run is older", rollup: [check("deploy", 1, "IN_PROGRESS"), check("build", 2, "CANCELLED")], build: ["CANCELLED"], verdict: "blocked" },
  { name: "the running run is another workflow", rollup: [check("build", 1, "CANCELLED"), check("lint", 2, "QUEUED", { workflowName: "Lint", workflowId: 10 })], build: ["CANCELLED"], verdict: "blocked" },
  { name: "the running run has another event", rollup: [check("build", 1, "CANCELLED"), check("setup", 2, "QUEUED", { event: "push" })], build: ["CANCELLED"], verdict: "blocked" },
  { name: "the running run is another app's", rollup: [check("build", 1, "CANCELLED"), check("setup", 2, "QUEUED", { appId: 2 })], build: ["CANCELLED"], verdict: "blocked" },
];

for (const row of table) {
  test(`#2055: ${row.name}`, () => {
    for (const rollup of orderings(row.rollup)) {
      assertEquals(checkGateConclusions(rollup).build, row.build);
      assertEquals(classifyMergeability(stateOf(rollup, "UNSTABLE"), buildRequired), row.verdict);
    }
  });
}

test("#2055: an unknown workflow id, run number or attempt anywhere in the workflow leaves it as it was", () => {
  for (const unknown of [{ workflowId: undefined }, { runNumber: undefined }, { runAttempt: undefined }]) {
    const rollup = [check("build", 1, "CANCELLED"), check("setup", 2, "QUEUED"), check("docs", 2, "SUCCESS", unknown)];
    for (const o of orderings(rollup)) assertEquals(failingCheckNames(o), ["build"]);
  }
});

test("#2055: a GitHub-required cancelled check awaiting its replacement waits, even when GitHub says UNSTABLE", () => {
  const st = stateOf([check("build", 1, "CANCELLED"), check("setup", 2, "QUEUED")], "UNSTABLE");
  for (const pin of [{}, { appId: 1 }, { appUnknown: true }]) {
    assertEquals(classifyMergeability(st, { ...DEFAULT_MERGE_PROTOCOL, githubRequiredChecks: [{ name: "build", ...pin }] }), "waiting");
  }
});

test("#2055: the gh rollup is stamped with run number, attempt and run status", () => {
  const rollup: Rollup = [{ name: "build", workflowName: "CI", status: "COMPLETED", conclusion: "CANCELLED", detailsUrl: "https://example.com/1" }];
  applyRollupEvents(rollup, [{ __typename: "CheckRun", name: "build", detailsUrl: "https://example.com/1", checkSuite: { status: "IN_PROGRESS", workflowRun: { event: "push", runNumber: 7, runAttempt: 2, workflow: { databaseId: 9 } } } }]);
  assertEquals([rollup[0].workflowId, rollup[0].runNumber, rollup[0].runAttempt, rollup[0].runStatus], [9, 7, 2, "IN_PROGRESS"]);
});

// PR #2056 review: a decided gate keeps its workflow's identity through the final collapse.
test("#2055: another workflow's same-named check never erases a decided gate, whatever its job times", () => {
  const at = (minute: string) => ({ startedAt: `2026-12-27T14:${minute}:00Z`, completedAt: `2026-12-27T14:${minute}:00Z` });
  const other = { workflowName: "Other", workflowId: 10 };
  const sorted = (rollup: Rollup) => [...checkGateConclusions(rollup).build].sort();
  for (const minute of ["01", "03", "05"]) {
    const rerun = [check("build", 1, "CANCELLED", at("02")), check("build", 2, "CANCELLED", at("04")), check("setup", 3, "QUEUED"), check("build", 1, "SUCCESS", { ...other, ...at(minute) })];
    for (const o of orderings(rerun)) {
      assertEquals(sorted(o), ["", "SUCCESS"]);
      const st = stateOf(o, "UNSTABLE");
      assertEquals(classifyMergeability(st, buildRequired), "waiting");
      for (const pin of [{}, { appId: 1 }, { appUnknown: true }]) {
        assertEquals(classifyMergeability(st, { ...DEFAULT_MERGE_PROTOCOL, githubRequiredChecks: [{ name: "build", ...pin }] }), "waiting");
      }
    }
    // The other direction: a green newest run never hides another workflow's failure.
    const green = [check("build", 1, "CANCELLED", at("04")), check("build", 2, "SUCCESS", at("04")), check("build", 1, "FAILURE", { ...other, ...at(minute) })];
    for (const o of orderings(green)) assertEquals(sorted(o), ["FAILURE", "SUCCESS"]);
  }
});

test("#2055: another workflow's same-named success never answers for a gate the newest run decided red", () => {
  const passing = check("build", 1, "SUCCESS", { workflowName: "Other", workflowId: 10 });
  const verdict = (rollup: Rollup, pin: object) => classifyMergeability(stateOf(rollup, "UNSTABLE"), { ...DEFAULT_MERGE_PROTOCOL, githubRequiredChecks: [{ name: "build", ...pin }] });
  const red: Rollup[] = [
    [check("build", 1, "CANCELLED"), check("build", 2, "FAILURE"), passing],
    [check("build", 1, "CANCELLED"), check("build", 2, "CANCELLED"), passing],
    [check("build", 1, "CANCELLED"), check("build", 2, "FAILURE", running), check("deploy", 2, "IN_PROGRESS"), passing],
    [check("build", 1, "CANCELLED"), check("build", 2, "FAILURE"), check("setup", 3, "QUEUED"), passing],
  ];
  for (const rollup of red) {
    for (const o of orderings(rollup)) for (const pin of [{}, { appId: 1 }, { appUnknown: true }]) assertEquals(verdict(o, pin), "blocked");
  }
  for (const o of orderings([check("build", 1, "CANCELLED"), check("build", 2, "SUCCESS"), passing])) assertEquals(verdict(o, { appUnknown: true }), "ready");
  // An undecided red gate (one run, another event) keeps today's reading: the green run may be the pinned app's.
  for (const o of orderings([check("build", 1, "FAILURE", { event: "push" }), passing])) assertEquals(verdict(o, { appUnknown: true }), "ready");
});

test("#2055: two workflows sharing a display name are never ordered against each other", () => {
  const rollup = [check("build", 1, "FAILURE", { workflowId: 10 }), check("build", 500, "SUCCESS", { completedAt: "2026-12-27T14:01:00Z" })];
  for (const o of orderings(rollup)) assertEquals(failingCheckNames(o), ["build"]);
});
