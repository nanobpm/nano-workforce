// Issue #901: an UNSTABLE PR whose red check GitHub REQUIRES (rulesets / classic branch protection on
// the default branch) must classify `blocked` → fix-ci, even when the repo declares no merge protocol.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { classicProtectionRequiredCheckNames, classifyMergeability, isClassicBranchPolicy, isClassicChecksPolicy, collectGithubPages, githubRequiredChecksVerdict, type PrState, rulesetRequiredCheckNames } from "./github.ts";
import { DEFAULT_MERGE_PROTOCOL, type MergeProtocol, withGithubRequiredChecks } from "./mergeProtocol.ts";
import { landTimeFailingChecks } from "../workers/merge/worker.ts";

function prState(over: Partial<PrState>): PrState {
  return {
    merged: false,
    state: "open",
    mergeStateStatus: "UNSTABLE",
    failingChecks: 0,
    failingCheckNames: [],
    presentCheckNames: [],
    pendingCheckNames: [],
    checkGateConclusions: {},
    totalChecks: 0,
    isDraft: false,
    headRefOid: null,
    mergeQueueEntry: null,
    unresolvedThreads: -1,
    ...over,
  };
}

const RULES = [
  { type: "pull_request", parameters: {} },
  { type: "required_status_checks", parameters: { required_status_checks: [{ context: "rustfmt" }, { context: "commitlint", integration_id: 15368 }] } },
];
const CLASSIC = { name: "main", protection: { enabled: true, required_status_checks: { contexts: ["build"], checks: [{ context: "lint", app_id: null }] } } };

const red = prState({
  failingChecks: 2,
  failingCheckNames: ["rustfmt", "docs"],
  presentCheckNames: ["rustfmt", "docs", "build"],
  checkGateConclusions: { rustfmt: ["FAILURE"], docs: ["FAILURE"], build: ["SUCCESS"] },
});
const optionalRed = prState({
  failingChecks: 1,
  failingCheckNames: ["docs"],
  presentCheckNames: ["rustfmt", "docs"],
  checkGateConclusions: { rustfmt: ["SUCCESS"], docs: ["FAILURE"] },
});

test("rulesetRequiredCheckNames reads required_status_checks rules and tolerates junk", () => {
  assertEquals(rulesetRequiredCheckNames(RULES), [{ name: "rustfmt" }, { name: "commitlint", appId: 15368 }]);
  assertEquals(rulesetRequiredCheckNames(null), []);
  assertEquals(rulesetRequiredCheckNames({ message: "Not Found" }), []);
  assertEquals(rulesetRequiredCheckNames([{ type: "required_status_checks" }]), []);
});

test("classicProtectionRequiredCheckNames reads contexts and checks", () => {
  assertEquals(classicProtectionRequiredCheckNames(CLASSIC), [{ name: "lint" }, { name: "build" }]);
  assertEquals(classicProtectionRequiredCheckNames({ name: "main", protected: false }), []);
  assertEquals(classicProtectionRequiredCheckNames(null), []);
});

test("classicProtectionRequiredCheckNames: a context mirrored by an app-pinned check stays app-pinned", () => {
  const branch = { protection: { required_status_checks: { contexts: ["build", "lint"], checks: [{ context: "build", app_id: 123 }, { context: "lint", app_id: null }] } } };
  const req = classicProtectionRequiredCheckNames(branch);
  assertEquals(req, [{ name: "build", appId: 123 }, { name: "lint" }]);
});

test("UNSTABLE with a red ruleset-required check (no declared protocol) classifies blocked", async () => {
  const protocol = await withGithubRequiredChecks(DEFAULT_MERGE_PROTOCOL, "o/r", "", async () => rulesetRequiredCheckNames(RULES));
  assertEquals(classifyMergeability(red, protocol ?? undefined), "blocked");
});

test("UNSTABLE with a red classic-protection-required check classifies blocked", async () => {
  const st = prState({ failingChecks: 1, presentCheckNames: ["lint"], checkGateConclusions: { lint: ["FAILURE"] } });
  const protocol = await withGithubRequiredChecks(null, "o/r", "", async () => classicProtectionRequiredCheckNames(CLASSIC));
  assertEquals(classifyMergeability(st, protocol ?? undefined), "blocked");
});

test("UNSTABLE whose only red checks are non-required still classifies ready", async () => {
  const protocol = await withGithubRequiredChecks(DEFAULT_MERGE_PROTOCOL, "o/r", "", async () => [{ name: "rustfmt" }, { name: "commitlint" }]);
  assertEquals(classifyMergeability(optionalRed, protocol ?? undefined), "ready");
});

test("GitHub-required checks that are absent or pending never newly wait (GitHub's state owns that)", () => {
  const st = prState({ pendingCheckNames: ["rustfmt"], presentCheckNames: ["rustfmt"], checkGateConclusions: { rustfmt: [""] } });
  const protocol: MergeProtocol = { ...DEFAULT_MERGE_PROTOCOL, githubRequiredChecks: [{ name: "rustfmt" }, { name: "merge-group-only" }] };
  assertEquals(classifyMergeability(st, protocol), "ready");
});

test("token mode (checks unenumerable) keeps today's behaviour", () => {
  const st = prState({ failingChecks: -1 });
  assertEquals(githubRequiredChecksVerdict(st, [{ name: "rustfmt" }]), "pass");
  assertEquals(classifyMergeability(st, { ...DEFAULT_MERGE_PROTOCOL, githubRequiredChecks: [{ name: "rustfmt" }] }), "ready");
});

test("a declared protocol is authoritative: GitHub's required checks never gate, they only say what is required", async () => {
  const declared: MergeProtocol = { ...DEFAULT_MERGE_PROTOCOL, requiredChecksRead: true, requiredChecks: [{ name: "ci", acceptedConclusions: ["SUCCESS"] }] };
  const out = await withGithubRequiredChecks(declared, "o/r", "", async () => ({ names: [{ name: "rustfmt" }], complete: true, branch: "main" }));
  assertEquals(out, { ...declared, knownRequiredChecks: ["ci", "rustfmt"], knownRequiredChecksBranch: "main" });
});

test("an unreadable GitHub policy adds nothing", async () => {
  const out = await withGithubRequiredChecks(DEFAULT_MERGE_PROTOCOL, "o/r", "", async () => {
    throw new Error("boom");
  });
  assertEquals(out, DEFAULT_MERGE_PROTOCOL);
});

test("landTimeFailingChecks flags a land-time block on a red head, not on a green/unreadable one", () => {
  const redAt = { ...red, headRefOid: "h1" };
  assertEquals(landTimeFailingChecks(redAt, "h1"), { blockedByChecks: true, attemptFailingChecks: 2, attemptFailingChecksList: "rustfmt\ndocs" });
  assertEquals(landTimeFailingChecks({ ...prState({}), headRefOid: "h1" }, "h1"), { blockedByChecks: false });
  assertEquals(landTimeFailingChecks({ ...prState({ failingChecks: -1 }), headRefOid: "h1" }, "h1"), { blockedByChecks: false });
  assertEquals(landTimeFailingChecks(null, "h1"), { blockedByChecks: false });
});

test("landTimeFailingChecks ignores a snapshot of a different or unknown head", () => {
  assertEquals(landTimeFailingChecks({ ...red, headRefOid: "h2" }, "h1"), { blockedByChecks: false });
  assertEquals(landTimeFailingChecks({ ...red, headRefOid: null }, "h1"), { blockedByChecks: false });
});

// PR #1396 review: checks are stale ONLY when their head SHA differs from the current head — an
// unknown attempted head is not a difference, so the current head's red checks still count.
test("landTimeFailingChecks counts checks stale only when the head SHA differs", () => {
  assertEquals(landTimeFailingChecks({ ...red, headRefOid: "h1" }, null), { blockedByChecks: true, attemptFailingChecks: 2, attemptFailingChecksList: "rustfmt\ndocs" });
});

// PR #1396 review: an app-pinned required check is matched by name AND app id — another app's
// same-named run can neither satisfy nor block it.
test("an app-pinned required check is matched by name and app id", () => {
  const required = [{ name: "rustfmt", appId: 15368 }];
  const otherRed = prState({ failingChecks: 1, checkGateConclusions: { rustfmt: ["FAILURE"] }, checkGateApps: { rustfmt: [999] } });
  assertEquals(githubRequiredChecksVerdict(otherRed, required), "pass");
  const ownRedOtherGreen = prState({ failingChecks: 1, checkGateConclusions: { rustfmt: ["SUCCESS", "FAILURE"] }, checkGateApps: { rustfmt: [999, 15368] } });
  assertEquals(githubRequiredChecksVerdict(ownRedOtherGreen, required), "blocked");
});

test("classicProtectionRequiredCheckNames: contexts with no app-aware checks list are marked app-unknown, not unpinned", () => {
  const branch = { protection: { required_status_checks: { contexts: ["build"] } } };
  assertEquals(classicProtectionRequiredCheckNames(branch), [{ name: "build", appUnknown: true }]);
});

test("an app-unknown requirement does not block while a same-named run is green (it may be the pinned app's)", () => {
  const st = prState({
    failingChecks: 1,
    presentCheckNames: ["build"],
    checkGateConclusions: { build: ["SUCCESS", "FAILURE"] },
    checkGateApps: { build: [1, 2] },
  });
  assertEquals(githubRequiredChecksVerdict(st, [{ name: "build", appUnknown: true }]), "pass");
  assertEquals(githubRequiredChecksVerdict(st, [{ name: "build" }]), "blocked");
  const allRed = prState({ failingChecks: 1, presentCheckNames: ["build"], checkGateConclusions: { build: ["FAILURE"] }, checkGateApps: { build: [2] } });
  assertEquals(githubRequiredChecksVerdict(allRed, [{ name: "build", appUnknown: true }]), "blocked");
});

test("#1396: collectGithubPages reads every page, so a required rule on page 2 is not lost", async () => {
  const page1 = Array.from({ length: 100 }, (_, i) => ({ type: "deletion", i }));
  const page2 = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "late" }] } }];
  const seen: number[] = [];
  const all = await collectGithubPages(async (p) => {
    seen.push(p);
    return p === 1 ? page1 : page2;
  });
  assertEquals(seen, [1, 2]);
  assertEquals(rulesetRequiredCheckNames(all), [{ name: "late" }]);
});

test("#1396: collectGithubPages fails closed (null) on an unreadable page or runaway pagination", async () => {
  const full = Array.from({ length: 100 }, () => ({}));
  assertEquals(await collectGithubPages(async (p) => (p === 1 ? full : null)), null);
  assertEquals(await collectGithubPages(async () => full, 100, 3), null);
});

// PR #1396 review (3rd): a failing run of an app-pinned required check must count as failing.
test("an app-pinned required check: a red run whose app is unknown still blocks (fail closed)", () => {
  const required = [{ name: "rustfmt", appId: 15368 }];
  const unknownApp = prState({ failingChecks: 1, checkGateConclusions: { rustfmt: ["FAILURE"] }, checkGateApps: { rustfmt: [null] } });
  assertEquals(githubRequiredChecksVerdict(unknownApp, required), "blocked");
  const noApps = prState({ failingChecks: 1, checkGateConclusions: { rustfmt: ["FAILURE"] } });
  assertEquals(githubRequiredChecksVerdict(noApps, required), "blocked");
});

test("an app-pinned required check: every failing run of the pinned app counts; another app's green never satisfies it", () => {
  const required = [{ name: "rustfmt", appId: 15368 }];
  const st = prState({
    failingChecks: 1,
    checkGateConclusions: { rustfmt: ["SUCCESS", "SUCCESS", "FAILURE"] },
    checkGateApps: { rustfmt: [999, 15368, 15368] },
  });
  assertEquals(githubRequiredChecksVerdict(st, required), "blocked");
  const ownGreenOtherGreen = prState({ checkGateConclusions: { rustfmt: ["SUCCESS", "SUCCESS"] }, checkGateApps: { rustfmt: [999, 15368] } });
  assertEquals(githubRequiredChecksVerdict(ownGreenOtherGreen, required), "pass");
});

// PR #2056 review: a classic policy read is complete only when its CONTENTS are a policy.
test("isClassicChecksPolicy / isClassicBranchPolicy: only real policies or explicit 'off' are complete", () => {
  assertEquals(isClassicChecksPolicy({ contexts: null }), false);
  assertEquals(isClassicChecksPolicy({}), false);
  assertEquals(isClassicChecksPolicy(null), false);
  assertEquals(isClassicChecksPolicy({ contexts: [], checks: null }), false);
  assertEquals(isClassicChecksPolicy({ contexts: [] }), true);
  assertEquals(isClassicBranchPolicy({ protection: null }), false);
  assertEquals(isClassicBranchPolicy({ protected: true, protection: { enabled: true } }), false);
  assertEquals(isClassicBranchPolicy({ protection: { required_status_checks: { contexts: null } } }), false);
  assertEquals(isClassicBranchPolicy(null), false);
  assertEquals(isClassicBranchPolicy({ protected: false }), false);
  assertEquals(isClassicBranchPolicy({ protection: { enabled: false } }), true);
  assertEquals(isClassicBranchPolicy({ protection: { enabled: true, required_status_checks: { contexts: ["build"] } } }), true);
});
