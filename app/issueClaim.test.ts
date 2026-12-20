// Unit coverage for the cross-instance issue claim (issue #1349): the pure decision, the sticky
// "we added it" record, and the release rule that never removes another login.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runClaim } from "../workers/issue-claim/worker.ts";
import { runRelease } from "../workers/issue-claim-release/worker.ts";
import { ESCALATION_TASK_ELEMENTS, HUMAN_COMPLETABLE_ELEMENTS } from "./agentCompletion.ts";
import { STEWARD_NEVER_RESOLVE_ELEMENTS } from "./escalationSteward.ts";
import { type ClaimIo, claimIssue, decideClaim, formatHolders, releaseIssueClaim, shouldRelease } from "./issueClaim.ts";
import { ISSUE_CLAIM_ESCALATION_ELEMENT, issueClaimEscalationQuestion, userTaskKindLabel } from "./userTasks.ts";

function fakeIo(initial: string[], self: string | null = "nwf"): ClaimIo & { list: string[]; calls: string[] } {
  const io = {
    list: [...initial],
    calls: [] as string[],
    async viewerLogin() {
      return self;
    },
    async assignees() {
      return [...io.list];
    },
    async addAssignee(_r: string, _n: number, login: string) {
      io.calls.push(`add:${login}`);
      io.list.push(login);
      return true;
    },
    async removeAssignee(_r: string, _n: number, login: string) {
      io.calls.push(`remove:${login}`);
      io.list = io.list.filter((a) => a !== login);
      return true;
    },
  };
  return io;
}

test("decideClaim: none → claim, includes us → ours (case-insensitive), only others → held, take-over → claim", () => {
  assert.equal(decideClaim([], "nwf"), "claim");
  assert.equal(decideClaim(["NWF", "x"], "nwf"), "ours");
  assert.equal(decideClaim(["x"], "nwf"), "held");
  assert.equal(decideClaim(["x"], "nwf", true), "claim");
});

test("shouldRelease: only an assignment we added and still hold", () => {
  assert.equal(shouldRelease(["nwf"], "nwf", true), true);
  assert.equal(shouldRelease(["nwf"], "nwf", false), false);
  assert.equal(shouldRelease(["x"], "nwf", true), false);
  assert.equal(shouldRelease(null, "nwf", true), false);
  assert.equal(shouldRelease(["nwf"], null, true), false);
});

test("claimIssue: claims a free issue and records that we added it", async () => {
  const io = fakeIo([]);
  assert.deepEqual(await claimIssue(io, "o/r", 1), { outcome: "claimed", holders: [], claimedByUs: true });
  assert.deepEqual(io.list, ["nwf"]);
});

test("claimIssue: an issue already ours is idempotent and keeps the sticky record", async () => {
  const io = fakeIo(["nwf"]);
  assert.deepEqual(await claimIssue(io, "o/r", 1, { claimedByUs: true }), { outcome: "ours", holders: [], claimedByUs: true });
  assert.deepEqual(await claimIssue(io, "o/r", 1), { outcome: "ours", holders: [], claimedByUs: false });
  assert.deepEqual(io.calls, []);
});

test("claimIssue: held by others reports the holders and never writes; take-over adds us beside them", async () => {
  const io = fakeIo(["alice"]);
  assert.deepEqual(await claimIssue(io, "o/r", 1), { outcome: "held", holders: ["alice"], claimedByUs: false });
  assert.deepEqual(io.calls, []);
  assert.equal((await claimIssue(io, "o/r", 1, { takeover: true })).outcome, "claimed");
  assert.deepEqual(io.list, ["alice", "nwf"]);
});

test("claimIssue: an unknown viewer or assignee read fails open as unknown", async () => {
  assert.equal((await claimIssue(fakeIo([], null), "o/r", 1)).outcome, "unknown");
  const io = fakeIo([]);
  io.assignees = async () => null;
  assert.equal((await claimIssue(io, "o/r", 1)).outcome, "unknown");
});

test("releaseIssueClaim: removes only our login, and only when we added it", async () => {
  const io = fakeIo(["alice", "nwf"]);
  assert.equal(await releaseIssueClaim(io, "o/r", 1, false), false);
  assert.deepEqual(io.list, ["alice", "nwf"]);
  assert.equal(await releaseIssueClaim(io, "o/r", 1, true), true);
  assert.deepEqual(io.list, ["alice"]);
  assert.deepEqual(io.calls, ["remove:nwf"]);
});

test("pr.issue-claim: resets the one-shot take-over flag and formats holders", async () => {
  const held = await runClaim(fakeIo(["alice", "bob"]), { repo: "o/r", issueNumber: 1 });
  assert.deepEqual(held, { claimOutcome: "held", claimHolders: "@alice, @bob", issueClaimedByUs: false, claimTakeover: false });
  const taken = await runClaim(fakeIo(["alice"]), { repo: "o/r", issueNumber: 1, claimTakeover: true });
  assert.deepEqual(taken, { claimOutcome: "claimed", claimHolders: "", issueClaimedByUs: true, claimTakeover: false });
  assert.equal((await runClaim(fakeIo([]), { repo: "", issueNumber: 1 })).claimOutcome, "unknown");
  assert.equal(formatHolders([]), "");
});

test("pr.issue-claim-release: a no-op unless this run added the claim", async () => {
  const io = fakeIo(["nwf"]);
  assert.deepEqual(await runRelease(io, { repo: "o/r", issueNumber: 1, issueClaimedByUs: false }), { issueClaimedByUs: false });
  assert.deepEqual(io.list, ["nwf"]);
  assert.deepEqual(await runRelease(io, { repo: "o/r", issueNumber: 1, issueClaimedByUs: true }), { issueClaimedByUs: false });
  assert.deepEqual(io.list, []);
});

test("the issue-claim escalation is a registered, human-only decision with a deployed form", () => {
  assert.ok(userTaskKindLabel(ISSUE_CLAIM_ESCALATION_ELEMENT));
  assert.ok(HUMAN_COMPLETABLE_ELEMENTS.has(ISSUE_CLAIM_ESCALATION_ELEMENT));
  assert.equal(ESCALATION_TASK_ELEMENTS.has(ISSUE_CLAIM_ESCALATION_ELEMENT), false);
  assert.ok(STEWARD_NEVER_RESOLVE_ELEMENTS.has(ISSUE_CLAIM_ESCALATION_ELEMENT));
  const form = JSON.parse(readFileSync(new URL("../resources/forms/issue-claim-escalation.form", import.meta.url), "utf8"));
  const select = form.components.find((c: { key?: string }) => c.key === "resolution");
  assert.deepEqual(select.values.map((v: { value: string }) => v.value), ["takeover", "wait", "cancel"]);
});

test("issueClaimEscalationQuestion names the issue, holders and run, with fallbacks", () => {
  const q = issueClaimEscalationQuestion("o/r#1", "@alice", "42");
  assert.match(q, /o\/r#1/);
  assert.match(q, /@alice/);
  assert.match(q, /run 42/);
  assert.match(issueClaimEscalationQuestion(null, null, null), /other GitHub logins/);
});

test("feature.bpmn: the claim precedes the repo lock and every escalation answer is routed", () => {
  const xml = readFileSync(new URL("../resources/processes/feature.bpmn", import.meta.url), "utf8");
  const flows = [...xml.matchAll(/<bpmn:sequenceFlow id="[^"]+"[^>]*sourceRef="([^"]+)" targetRef="([^"]+)"/g)].map((m) => `${m[1]}->${m[2]}`);
  for (const f of ["gw-readiness->issue-claim", "readiness-preflight->issue-claim", "issue-claim->gw-claim", "gw-claim->gw-lock-join", "gw-claim->issue-claim-escalation", "gw-claim-resolution->issue-claim", "gw-claim-resolution->claim-wait", "gw-claim-resolution->record-feature-claim-cancelled", "be_claim_wait->issue-claim-escalation", "claim-wait->gw-lock-join", "gw-blocked->issue-claim-release-blocked", "issue-claim-release-blocked->lock-release-blocked"]) {
    assert.ok(flows.includes(f), `missing flow ${f}`);
  }
  assert.ok(!flows.includes("gw-readiness->gw-lock-join"), "the repo lock is never taken before the claim");
});
