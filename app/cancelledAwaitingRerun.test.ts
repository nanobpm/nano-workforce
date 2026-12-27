// Issue #2055: a cancelled CI run is pending, not failing, while a newer run of the same workflow on
// the same head is queued or running; a cancelled non-required check never blocks or escalates.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { allCheckNames, applyRollupEvents, awaitingRerunCheckNames, checkGateApps, checkGateConclusions, classifyMergeability, decidedFailingCheckNames, failingCheckNames, headHasRedRequiredChecks, type PrState, isClassicChecksPolicy, isRulesetChecksReadable, pendingCheckNames, requiredChecksFromPolicies, withoutNonRequiredCancelled } from "./github.ts";
import { DEFAULT_MERGE_PROTOCOL, expireMergeProtocolCacheForTest, loadMergeProtocolChecked, type MergeProtocol, withGithubRequiredChecks } from "./mergeProtocol.ts";

type Rollup = Parameters<typeof failingCheckNames>[0];
type Entry = Rollup[number];

function stateOf(rollup: Rollup, mergeStateStatus = "BLOCKED"): PrState {
  const names = failingCheckNames(rollup);
  return {
    baseRefName: "main",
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

const known = (names: string[], over: Partial<MergeProtocol> = {}): MergeProtocol => ({ ...DEFAULT_MERGE_PROTOCOL, knownRequiredChecks: names, knownRequiredChecksBranch: "main", ...over });

test("#2055: a cancelled non-required check neither blocks nor is listed", () => {
  const upgrade = (conclusion: string) => [check("build", 1, "SUCCESS"), check("upgrade", 1, conclusion, { workflowName: "Upgrade", event: "schedule" })];
  const st = stateOf(upgrade("CANCELLED"));
  assertEquals(withoutNonRequiredCancelled(st, known(["build"])).failingCheckNames, []);
  assertEquals(classifyMergeability(st, known(["build"])), "waiting");
  // A real failure, a required check, or unknown requirements keep today's behaviour.
  assertEquals(withoutNonRequiredCancelled(stateOf(upgrade("FAILURE")), known(["build"])).failingCheckNames, ["upgrade"]);
  assertEquals(withoutNonRequiredCancelled(st, known(["build", "upgrade"])).failingCheckNames, ["upgrade"]);
  assertEquals(withoutNonRequiredCancelled(st, buildRequired).failingCheckNames, ["upgrade"]);
  // The policy was read for `main`: a PR targeting another (or an unread) base keeps today's behaviour.
  assertEquals(withoutNonRequiredCancelled({ ...st, baseRefName: "release" }, known(["build"])).failingCheckNames, ["upgrade"]);
  assertEquals(withoutNonRequiredCancelled({ ...st, baseRefName: null }, known(["build"])).failingCheckNames, ["upgrade"]);
  assertEquals(withoutNonRequiredCancelled(st, known(["build"], { knownRequiredChecksBranch: undefined })).failingCheckNames, ["upgrade"]);
});

test("#2055: requirements are known only when the descriptor AND GitHub's policy were read", async () => {
  const read = (complete: boolean, branch: string | undefined = "main") => async () => ({ names: [{ name: "rustfmt" }], complete, ...(branch ? { branch } : {}) });
  const ok = await withGithubRequiredChecks(buildRequired, "o/r", "", read(true));
  assertEquals([ok?.knownRequiredChecks, ok?.knownRequiredChecksBranch], [["build", "rustfmt"], "main"]);
  assertEquals((await withGithubRequiredChecks(buildRequired, "o/r", "", read(true, "")))?.knownRequiredChecks, undefined);
  assertEquals((await withGithubRequiredChecks(buildRequired, "o/r", "", async () => [{ name: "rustfmt" }]))?.knownRequiredChecks, undefined);
  assertEquals((await withGithubRequiredChecks(buildRequired, "o/r", "", read(false)))?.knownRequiredChecks, undefined);
  assertEquals((await withGithubRequiredChecks(null, "o/r", "", read(true)))?.knownRequiredChecks, undefined);
  const failed = await withGithubRequiredChecks(buildRequired, "o/r", "", async () => {
    throw new Error("boom");
  });
  assertEquals(failed, buildRequired);
});

test("#2055: an ignored cancellation leaves the gate conclusions and apps, so a Mergify PR still enqueues", () => {
  const own = (name: string, conclusion: string, appId: number, event = "pull_request") => check(name, 1, conclusion, { workflowName: name, appId, event });
  const rollup = [own("build", "SUCCESS", 1), own("Mergify Merge Queue", "NEUTRAL", 2), own("upgrade", "CANCELLED", 3, "schedule"), own("upgrade", "SUCCESS", 4, "push"), own("parity", "CANCELLED", 5, "schedule")];
  const mergify = known(["build"], { land: { method: "mergify-queue", comment: "@mergifyio queue" }, requiredChecks: buildRequired.requiredChecks });
  const raw = stateOf(rollup);
  const st = withoutNonRequiredCancelled(raw, mergify);
  assertEquals({ ...st.checkGateConclusions }, { build: ["SUCCESS"], "Mergify Merge Queue": ["NEUTRAL"], upgrade: ["SUCCESS"] });
  assertEquals({ ...st.checkGateApps }, { build: [1], "Mergify Merge Queue": [2], upgrade: [4] });
  // The verdict functions normalise a raw state themselves.
  assertEquals(classifyMergeability(raw, mergify), "ready");
  assertEquals(headHasRedRequiredChecks(raw, mergify), false);
});

test("#2055: a policy source with any element the parser would skip is not a complete read", () => {
  assertEquals(isClassicChecksPolicy({ contexts: ["build"] }), true);
  assertEquals(isClassicChecksPolicy({ contexts: ["build"], checks: [{ context: "build", app_id: 1 }] }), true);
  assertEquals(isClassicChecksPolicy({ contexts: [null] }), false);
  assertEquals(isClassicChecksPolicy({ contexts: [""] }), false);
  assertEquals(isClassicChecksPolicy({ contexts: [], checks: [{ app_id: 1 }] }), false);
  assertEquals(isClassicChecksPolicy({ contexts: [], checks: "x" }), false);
  assertEquals(isRulesetChecksReadable([]), true);
  assertEquals(isRulesetChecksReadable([{ type: "deletion" }, { type: "required_status_checks", parameters: { required_status_checks: [{ context: "build" }] } }]), true);
  assertEquals(isRulesetChecksReadable([{ type: "required_status_checks", parameters: { required_status_checks: null } }]), false);
  assertEquals(isRulesetChecksReadable([{ type: "required_status_checks" }]), false);
  assertEquals(isRulesetChecksReadable([{ type: "required_status_checks", parameters: { required_status_checks: [{ context: 3 }] } }]), false);
  assertEquals(isRulesetChecksReadable([null]), false);
  // Only a recognized rule type proves the rule requires no check.
  for (const type of [null, 3, "", "a_future_rule", "workflows", "code_scanning", "required_deployments"]) assertEquals(isRulesetChecksReadable([{ type }]), false);
});

test("#2055: a stale descriptor served after a failed refresh never proves the requirements", async () => {
  const files: Record<string, string | null> = { "AGENTS.md": null, ".github/merge-protocol.json": JSON.stringify({ requiredChecks: [{ name: "build" }] }) };
  let fail = false;
  const fetchFile = async (_r: string, path: string) => {
    if (fail) throw new Error("rate limited");
    return files[path] ?? null;
  };
  const repo = `o/stale-${Date.now()}`;
  const read = async () => ({ names: [], complete: true, branch: "main" });
  const fresh = await loadMergeProtocolChecked(repo, "", fetchFile);
  assertEquals((await withGithubRequiredChecks(fresh, repo, "", read))?.knownRequiredChecks, ["build"]);
  expireMergeProtocolCacheForTest(repo);
  fail = true;
  const stale = await loadMergeProtocolChecked(repo, "", fetchFile);
  assertEquals(stale?.requiredChecks.map((c) => c.name), ["build"]);
  assertEquals((await withGithubRequiredChecks(stale, repo, "", read))?.knownRequiredChecks, undefined);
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

test("#2055: a malformed policy element keeps its readable siblings gating but clears completeness", () => {
  const names = (...reads: Parameters<typeof requiredChecksFromPolicies>) => {
    const r = requiredChecksFromPolicies(...reads);
    return [r.names.map((c) => c.name), r.complete];
  };
  const branch = { protection: { required_status_checks: { contexts: ["build", "lint"] } } };
  assertEquals(names([], { contexts: ["build", null] }, null), [["build"], false]);
  assertEquals(names([], { contexts: ["build", null] }, branch), [["build", "lint"], false]);
  assertEquals(names([], { contexts: ["build"] }, null), [["build"], true]);
  assertEquals(names([], null, branch), [["build", "lint"], true]);
  assertEquals(names([], null, null), [[], false]);
  assertEquals(names(null, { contexts: ["build"] }, branch), [["build"], false]);
  assertEquals(names([{ type: null }], { contexts: ["build"] }, branch), [["build"], false]);
  // A name both sources give keeps the admin source's app identity.
  assertEquals(requiredChecksFromPolicies([], { contexts: [null], checks: [{ context: "build", app_id: 7 }] }, branch).names, [{ name: "build", appId: 7 }, { name: "lint", appUnknown: true }]);
  // A red `build` still blocks when only a sibling element is malformed.
  const st = stateOf([check("build", 1, "FAILURE")], "UNSTABLE");
  assertEquals(classifyMergeability(st, { ...DEFAULT_MERGE_PROTOCOL, githubRequiredChecks: requiredChecksFromPolicies([], { contexts: ["build", null] }, null).names }), "blocked");
});

test("#2055: a descriptor entry the parser drops keeps the rest gating but never proves the requirements", async () => {
  const read = async () => ({ names: [{ name: "build" }], complete: true, branch: "main" });
  const knownOf = async (requiredChecks: unknown) => {
    const json = JSON.stringify({ requiredChecks });
    const repo = `o/dropped-${json}`;
    const p = await loadMergeProtocolChecked(repo, "", async (_r, path) => (path === "AGENTS.md" ? null : json));
    return [p?.requiredChecks.map((c) => c.name), (await withGithubRequiredChecks(p, repo, "", read))?.knownRequiredChecks];
  };
  assertEquals(await knownOf(["build", "test"]), [["build", "test"], ["build", "test"]]);
  assertEquals(await knownOf(undefined), [[], ["build"]]);
  for (const bad of [{ context: "test" }, "", null, 3]) assertEquals(await knownOf(["build", bad]), [["build"], undefined]);
  for (const bad of ["build", null, { build: true }]) assertEquals(await knownOf(bad), [[], undefined]);
});
