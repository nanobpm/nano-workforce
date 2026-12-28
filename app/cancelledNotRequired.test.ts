// Issue #2064: a cancelled check that is provably not required never blocks, escalates or is listed as
// failing. Every case where the proof is missing keeps the cancellation.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { allCheckNames, awaitingRerunCheckNames, checkGateApps, checkGateConclusions, classifyMergeability, decidedFailingCheckNames, failingCheckNames, headHasRedRequiredChecks, isClassicChecksPolicy, isRulesetChecksReadable, type PrState, pendingCheckNames, requiredChecksFromPolicies, withoutNonRequiredCancelled } from "./github.ts";
import { DEFAULT_MERGE_PROTOCOL, loadMergeProtocolChecked, type MergeProtocol, withGithubRequiredChecks } from "./mergeProtocol.ts";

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
const known = (names: string[], over: Partial<MergeProtocol> = {}): MergeProtocol => ({ ...DEFAULT_MERGE_PROTOCOL, knownRequiredChecks: names, knownRequiredChecksBranch: "main", ...over });

test("#2064: a cancelled non-required check neither blocks nor is listed", () => {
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

test("#2064: requirements are known only when the descriptor AND GitHub's policy were read", async () => {
  const declared: MergeProtocol = { ...buildRequired, requiredChecksRead: true };
  const read = (complete: boolean, branch: string | undefined = "main") => async () => ({ names: [{ name: "rustfmt" }], complete, ...(branch ? { branch } : {}) });
  const ok = await withGithubRequiredChecks(declared, "o/r", "", read(true));
  assertEquals([ok?.knownRequiredChecks, ok?.knownRequiredChecksBranch], [["build", "rustfmt"], "main"]);
  assertEquals((await withGithubRequiredChecks(declared, "o/r", "", read(true, "")))?.knownRequiredChecks, undefined);
  assertEquals((await withGithubRequiredChecks(declared, "o/r", "", async () => [{ name: "rustfmt" }]))?.knownRequiredChecks, undefined);
  assertEquals((await withGithubRequiredChecks(declared, "o/r", "", read(false)))?.knownRequiredChecks, undefined);
  assertEquals((await withGithubRequiredChecks(null, "o/r", "", read(true)))?.knownRequiredChecks, undefined);
  const failed = await withGithubRequiredChecks(declared, "o/r", "", async () => {
    throw new Error("boom");
  });
  assertEquals(failed, declared);
  // A protocol not marked as a full current read (a fallback or a stale one) proves nothing.
  assertEquals((await withGithubRequiredChecks(buildRequired, "o/r", "", read(true)))?.knownRequiredChecks, undefined);
});

test("#2064: an ignored cancellation leaves the gate conclusions and apps, so a Mergify PR still enqueues", () => {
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

test("#2064: a policy source with any element the parser would skip is not a complete read", () => {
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

test("#2064: a stale descriptor served after a failed refresh never proves the requirements", async (t) => {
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
  // Age the cached entry past its TTL instead of sleeping.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60 * 60_000 });
  fail = true;
  const stale = await loadMergeProtocolChecked(repo, "", fetchFile);
  assertEquals(stale?.requiredChecks.map((c) => c.name), ["build"]);
  assertEquals((await withGithubRequiredChecks(stale, repo, "", read))?.knownRequiredChecks, undefined);
});

test("#2064: a malformed policy element keeps its readable siblings gating but clears completeness", () => {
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
  assertEquals(names(null, { contexts: ["build"] }, branch), [["build", "lint"], false]);
  assertEquals(names([{ type: null }], { contexts: ["build"] }, branch), [["build", "lint"], false]);
  // A name both sources give keeps the admin source's app identity.
  assertEquals(requiredChecksFromPolicies([], { contexts: [null], checks: [{ context: "build", app_id: 7 }] }, branch).names, [{ name: "build", appId: 7 }, { name: "lint", appUnknown: true }]);
  // A red `build` still blocks when only a sibling element is malformed.
  const st = stateOf([check("build", 1, "FAILURE")], "UNSTABLE");
  assertEquals(classifyMergeability(st, { ...DEFAULT_MERGE_PROTOCOL, githubRequiredChecks: requiredChecksFromPolicies([], { contexts: ["build", null] }, null).names }), "blocked");
});

// The two classic reads are not atomic: protection edited between them makes both answers valid but different.
test("#2064: a requirement only one of two disagreeing classic reads names is never dropped", () => {
  const branchOf = (required_status_checks: unknown) => ({ protection: { enabled: true, required_status_checks } });
  const adminEmpty = requiredChecksFromPolicies([], { contexts: [], checks: [] }, branchOf({ contexts: ["build"] }));
  assertEquals(adminEmpty, { names: [{ name: "build", appUnknown: true }], complete: true });
  assertEquals(requiredChecksFromPolicies([], { contexts: ["build"], checks: [{ context: "build", app_id: 7 }] }, branchOf({ contexts: [] })), { names: [{ name: "build", appId: 7 }], complete: true });
  // A shared name keeps the admin source's app identity.
  assertEquals(requiredChecksFromPolicies([], { contexts: ["build"], checks: [{ context: "build", app_id: 7 }] }, branchOf({ contexts: ["build", "lint"] })).names, [{ name: "build", appId: 7 }, { name: "lint", appUnknown: true }]);
  const st = stateOf([check("build", 1, "CANCELLED")]);
  assertEquals(withoutNonRequiredCancelled(st, known(adminEmpty.names.map((c) => c.name))).failingCheckNames, ["build"]);
  // A branch answer that can't be parsed is an unknown requirement even beside a readable admin policy; no answer is not.
  assertEquals(requiredChecksFromPolicies([], { contexts: [] }, branchOf({ contexts: [null] })).complete, false);
  assertEquals(requiredChecksFromPolicies([], { contexts: [] }, { protection: null }).complete, false);
  assertEquals(requiredChecksFromPolicies([], { contexts: [] }, null).complete, true);
});

test("#2064: a descriptor entry the parser drops keeps the rest gating but never proves the requirements", async () => {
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

test("#2064: an authoritative empty required list makes every cancelled check optional; an unknown one none", async () => {
  const st = stateOf([check("upgrade", 1, "CANCELLED")]);
  const repo = "o/empty-required";
  const protocol = await loadMergeProtocolChecked(repo, "", async () => null);
  const read = (complete: boolean) => async () => ({ names: [], complete, branch: "main" });
  const empty = (await withGithubRequiredChecks(protocol, repo, "", read(true))) ?? undefined;
  assertEquals(empty?.knownRequiredChecks, []);
  assertEquals(withoutNonRequiredCancelled(st, empty).failingCheckNames, []);
  assertEquals(classifyMergeability(st, empty), "waiting");
  const unknown = (await withGithubRequiredChecks(protocol, repo, "", read(false))) ?? undefined;
  assertEquals(withoutNonRequiredCancelled(st, unknown).failingCheckNames, ["upgrade"]);
  assertEquals(classifyMergeability(st, unknown), "blocked");
});

test("#2064: a descriptor block that can't be extracted from AGENTS.md never proves the requirements", async () => {
  const p = await loadMergeProtocolChecked("o/unclosed", "", async (_r, path) => (path === "AGENTS.md" ? '```merge-protocol\n{ "requiredChecks": ["build"] }' : null));
  assertEquals((await withGithubRequiredChecks(p, "o/unclosed", "", async () => ({ names: [], complete: true, branch: "main" })))?.knownRequiredChecks, undefined);
});
