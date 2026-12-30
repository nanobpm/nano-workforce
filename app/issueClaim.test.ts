// Unit coverage for the cross-instance issue claim (issue #1349): the pure decision, the sticky
// "we added it" record, and the release rule that never removes another login.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runClaim } from "../workers/issue-claim/worker.ts";
import { runRelease } from "../workers/issue-claim-release/worker.ts";
import { ESCALATION_TASK_ELEMENTS, HUMAN_COMPLETABLE_ELEMENTS } from "./agentCompletion.ts";
import { STEWARD_NEVER_RESOLVE_ELEMENTS } from "./escalationSteward.ts";
import { assigneeWriteLanded, type ClaimIo, type ClaimLedger, type ClaimLedgerState, claimIssue, decideClaim, formatHolders, releaseIssueClaim, shouldRelease } from "./issueClaim.ts";
import { type ClaimBackoff, reconcileIssueClaims } from "./issueClaimStore.ts";
import type { RunLiveness } from "./repoLockReconciler.ts";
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
  for (const f of ["gw-readiness->issue-claim", "readiness-preflight->issue-claim", "issue-claim->gw-claim", "gw-claim->gw-pr-slot-needed", "gw-pr-slot-needed->gw-lock-join", "pr-slot-call->gw-lock-join", "gw-claim->issue-claim-escalation", "gw-claim-resolution->issue-claim", "gw-claim-resolution->claim-wait", "gw-claim-resolution->record-feature-claim-cancelled", "be_claim_wait->issue-claim-escalation", "claim-wait->gw-pr-slot-needed", "gw-blocked->issue-claim-release-blocked", "issue-claim-release-blocked->lock-release-blocked"]) {
    assert.ok(flows.includes(f), `missing flow ${f}`);
  }
  assert.ok(!flows.includes("gw-readiness->gw-lock-join"), "the repo lock is never taken before the claim");
});

function memLedger(): ClaimLedger & { rows: Map<string, ClaimLedgerState>; owners: Map<string, string> } {
  const rows = new Map<string, ClaimLedgerState>();
  const owners = new Map<string, string>();
  const prior = new Map<string, string[]>();
  const logins = new Map<string, string>();
  const k = (run: string, repo: string, n: number) => `${run}|${repo}|${n}`;
  return {
    rows,
    owners,
    async owns(run, repo, n) {
      const s = rows.get(k(run, repo, n));
      return s === "claiming" || s === "held" || s === "release_pending";
    },
    async state(run, repo, n) {
      return rows.get(k(run, repo, n)) ?? null;
    },
    async mark(run, repo, n, state, instance, priorHolders, login) {
      rows.set(k(run, repo, n), state);
      if (instance) owners.set(k(run, repo, n), instance);
      if (priorHolders) prior.set(k(run, repo, n), [...priorHolders]);
      if (login) logins.set(k(run, repo, n), login);
    },
    async claimLogin(run, repo, n) {
      return logins.get(k(run, repo, n)) ?? null;
    },
    async priorHolders(run, repo, n) {
      return prior.get(k(run, repo, n)) ?? null;
    },
    async instance(run, repo, n) {
      return owners.get(k(run, repo, n)) ?? null;
    },
  };
}

test("claimIssue: a concurrent claim by another login is detected after the write and we yield", async () => {
  // Both instances read an empty list; the other login's POST lands alongside ours.
  const io = fakeIo([]);
  const add = io.addAssignee.bind(io);
  io.addAssignee = async (r, n, login) => {
    io.list.push("other");
    return await add(r, n, login);
  };
  const ledger = memLedger();
  const r = await claimIssue(io, "o/r", 1, { ref: { ledger, runKey: "f1" } });
  assert.deepEqual(r, { outcome: "held", holders: ["other"], claimedByUs: false });
  assert.deepEqual(io.list, ["other"]);
  assert.equal(ledger.rows.get("f1|o/r|1"), "released");
});

test("claimIssue: take-over yields only to a NEW contender, never to the holders it took over from", async () => {
  const io = fakeIo(["alice"]);
  assert.equal((await claimIssue(io, "o/r", 1, { takeover: true })).outcome, "claimed");
});

test("claimIssue: a replay after a lost completion recovers ownership from the ledger", async () => {
  const io = fakeIo([]);
  const ledger = memLedger();
  const ref = { ledger, runKey: "f1" };
  await claimIssue(io, "o/r", 1, { ref }); // assignment landed; the job's completion is lost
  const replay = await claimIssue(io, "o/r", 1, { ref, claimedByUs: false });
  assert.deepEqual(replay, { outcome: "ours", holders: [], claimedByUs: true });
  // A pre-existing assignment (no ledger row for this run) is never run-owned.
  assert.equal((await claimIssue(fakeIo(["nwf"]), "o/r", 2, { ref })).claimedByUs, false);
});

test("claimIssue: intent is recorded before the write, so a POST that fails ambiguously stays releasable", async () => {
  const io = fakeIo([]);
  io.addAssignee = async () => false;
  let reads = 0;
  io.assignees = async () => (reads++ === 0 ? [] : null); // the confirming read is unreadable: ambiguous
  const ledger = memLedger();
  await claimIssue(io, "o/r", 1, { ref: { ledger, runKey: "f1" } });
  assert.equal(ledger.rows.get("f1|o/r|1"), "claiming");
});

test("claimIssue: a POST GitHub confirms did not apply clears ownership (PR #1669 review)", async () => {
  const io = fakeIo([]);
  io.addAssignee = async () => false; // definitively rejected: the list is readable and lacks us
  const ledger = memLedger();
  const r = await claimIssue(io, "o/r", 1, { ref: { ledger, runKey: "f1" } });
  assert.deepEqual(r, { outcome: "unknown", holders: [], claimedByUs: false });
  assert.equal(ledger.rows.get("f1|o/r|1"), "released");
  // A person later assigns our login: teardown never removes it.
  io.list = ["nwf"];
  assert.equal(await releaseIssueClaim(io, "o/r", 1, true, { ledger, runKey: "f1" }), true);
  assert.deepEqual(io.list, ["nwf"]);
});

test("claimIssue: a rejected POST whose confirming read shows another login reports held (PR #1669 review)", async () => {
  const io = fakeIo([]);
  io.addAssignee = async () => {
    io.list.push("other"); // a competing claimant lands while our write is rejected
    return false;
  };
  const ledger = memLedger();
  const r = await claimIssue(io, "o/r", 1, { ref: { ledger, runKey: "f1" } });
  assert.deepEqual(r, { outcome: "held", holders: ["other"], claimedByUs: false });
  assert.deepEqual(io.list, ["other"]);
  assert.equal(ledger.rows.get("f1|o/r|1"), "released");
});

test("claimIssue: a POST whose ack is lost still runs the contender check and withdraws (PR #1669 review)", async () => {
  const io = fakeIo([]);
  const add = io.addAssignee.bind(io);
  io.addAssignee = async (r, n, login) => {
    await add(r, n, login); // the write lands…
    io.list.push("other"); // …a competing claimant lands alongside it…
    return false; // …but our acknowledgement is lost
  };
  const ledger = memLedger();
  const r = await claimIssue(io, "o/r", 1, { ref: { ledger, runKey: "f1" } });
  assert.deepEqual(r, { outcome: "held", holders: ["other"], claimedByUs: false });
  assert.deepEqual(io.list, ["other"]);
  assert.equal(ledger.rows.get("f1|o/r|1"), "released");
});

test("claimIssue: a POST whose ack is lost but whose write landed uncontested is certified (PR #1669 review)", async () => {
  const io = fakeIo([]);
  const add = io.addAssignee.bind(io);
  io.addAssignee = async (r, n, login) => {
    await add(r, n, login);
    return false;
  };
  const ledger = memLedger();
  const r = await claimIssue(io, "o/r", 1, { ref: { ledger, runKey: "f1" } });
  assert.deepEqual(r, { outcome: "claimed", holders: [], claimedByUs: true });
  assert.equal(ledger.rows.get("f1|o/r|1"), "held");
});

test("claimIssue: a wait recheck never re-owns a durably released row via sticky claimedByUs (PR #1669 review)", async () => {
  const ledger = memLedger();
  await ledger.mark("f1", "o/r", 1, "released");
  const io = fakeIo(["nwf"]); // someone re-assigned our login after the release
  const r = await claimIssue(io, "o/r", 1, { claimedByUs: true, ref: { ledger, runKey: "f1" } });
  assert.deepEqual(r, { outcome: "ours", holders: [], claimedByUs: false });
  assert.equal(ledger.rows.get("f1|o/r|1"), "released");
});

test("pr.issue-claim-release: ledger ownership releases without the variable; a failed release is pending", async () => {
  const ledger = memLedger();
  await ledger.mark("f1", "o/r", 1, "held");
  const io = fakeIo(["nwf"]);
  io.removeAssignee = async () => false;
  assert.deepEqual(await runRelease(io, { repo: "o/r", issueNumber: 1, featureKey: "f1" }, ledger), { issueClaimedByUs: true });
  assert.equal(ledger.rows.get("f1|o/r|1"), "release_pending");
  const ok = fakeIo(["nwf", "alice"]);
  assert.deepEqual(await runRelease(ok, { repo: "o/r", issueNumber: 1, featureKey: "f1" }, ledger), { issueClaimedByUs: false });
  assert.deepEqual(ok.list, ["alice"]);
  assert.equal(ledger.rows.get("f1|o/r|1"), "released");
});

test("pr.issue-claim-release: a plan-fanout release settles the ledger from the seeded planKey (PR #1792 review)", async () => {
  // plan-fanout has no `featureKey` in scope; its run key must derive from `planKey` (`plan:<planKey>`).
  const ledger = memLedger();
  await ledger.mark("plan:o/r#1", "o/r", 1, "held");
  const io = fakeIo(["nwf"]);
  assert.deepEqual(await runRelease(io, { repo: "o/r", issueNumber: 1, planKey: "o/r#1" }, ledger), { issueClaimedByUs: false });
  assert.equal(ledger.rows.get("plan:o/r#1|o/r|1"), "released");
});

test("pr.issue-claim-release: a stale job from a replaced instance never releases the replacement's claim", async () => {
  // Instance 100 claimed, was cancelled; replacement 200 reuses the featureKey and acquires the claim.
  const ledger = memLedger();
  await claimIssue(fakeIo([]), "o/r", 1, { ref: { ledger, runKey: "f1", instance: "100" } });
  const io = fakeIo(["nwf"]);
  await claimIssue(io, "o/r", 1, { ref: { ledger, runKey: "f1", instance: "200" } });
  assert.equal(ledger.owners.get("f1|o/r|1"), "200");
  // The stale release job (instance 100), even carrying issueClaimedByUs=true, must not touch it.
  const stale = await runRelease(io, { repo: "o/r", issueNumber: 1, featureKey: "f1", issueClaimedByUs: true }, ledger, "100");
  assert.deepEqual(stale, { issueClaimedByUs: false });
  assert.deepEqual(io.list, ["nwf"]);
  assert.equal(ledger.rows.get("f1|o/r|1"), "held");
  // The owning instance's release still works.
  assert.deepEqual(await runRelease(io, { repo: "o/r", issueNumber: 1, featureKey: "f1" }, ledger, "200"), { issueClaimedByUs: false });
  assert.deepEqual(io.list, []);
  assert.equal(ledger.rows.get("f1|o/r|1"), "released");
});

test("reconcileIssueClaims: ended runs release open issues (cancel/supersede), retain closed ones, retry pending", async () => {
  const ledger = memLedger();
  await ledger.mark("cancelled", "o/r", 1, "held");
  await ledger.mark("merged", "o/r", 2, "held");
  await ledger.mark("live", "o/r", 3, "held");
  await ledger.mark("pending", "o/r", 4, "release_pending");
  await ledger.mark("unknown", "o/r", 5, "claiming");
  const io = fakeIo(["nwf"]);
  const claims = async () =>
    [...ledger.rows].filter(([, s]) => s === "claiming" || s === "held" || s === "release_pending").map(([key, state]) => {
      const [run_key, repo, n] = key.split("|");
      return { run_key, repo, issue_number: Number(n), state };
    });
  const liveness = async (k: string) => (k === "live" ? "live" : k === "unknown" ? "unknown" : "ended") as RunLiveness;
  const issueState = async (_r: string, n: number) => (n === 2 ? "closed" : "open") as "open" | "closed";
  const r = await reconcileIssueClaims({ claims, ledger, io, liveness, issueState });
  assert.deepEqual(r.released.map((x) => x.runKey).sort(), ["cancelled", "pending"]);
  assert.deepEqual(r.retained.map((x) => x.runKey), ["merged"]);
  assert.equal(ledger.rows.get("live|o/r|3"), "held");
  assert.equal(ledger.rows.get("unknown|o/r|5"), "claiming");
  // An unreadable issue state is never a guessed release.
  await ledger.mark("cancelled2", "o/r", 6, "held");
  const r2 = await reconcileIssueClaims({ claims, ledger, io, liveness, issueState: async () => null });
  assert.equal(r2.released.length, 0);
  assert.equal(ledger.rows.get("cancelled2|o/r|6"), "held");
});

test("claimIssue: an unverified `claiming` replay with another login present yields, never `ours` (PR #1669 review)", async () => {
  const ledger = memLedger();
  await ledger.mark("f1", "o/r", 1, "claiming"); // POST landed, completion lost before verification
  const io = fakeIo(["nwf", "other"]);
  const r = await claimIssue(io, "o/r", 1, { ref: { ledger, runKey: "f1" } });
  assert.deepEqual(r, { outcome: "held", holders: ["other"], claimedByUs: false });
  assert.deepEqual(io.list, ["other"]);
  assert.equal(ledger.rows.get("f1|o/r|1"), "released");
  // A take-over replay keeps the claim beside the holders it took over from (recorded with the intent).
  await ledger.mark("f2", "o/r", 2, "claiming", undefined, ["alice"]);
  assert.equal((await claimIssue(fakeIo(["nwf", "alice"]), "o/r", 2, { takeover: true, ref: { ledger, runKey: "f2" } })).outcome, "ours");
});

test("claimIssue: a `release_pending` recheck retries the withdrawal instead of promoting to held (PR #1669 review)", async () => {
  const ledger = memLedger();
  await ledger.mark("f1", "o/r", 1, "release_pending");
  const io = fakeIo(["nwf", "other"]);
  io.removeAssignee = async () => false;
  assert.deepEqual(await claimIssue(io, "o/r", 1, { ref: { ledger, runKey: "f1" } }), { outcome: "held", holders: ["other"], claimedByUs: true });
  assert.equal(ledger.rows.get("f1|o/r|1"), "release_pending");
  // Withdrawal lands and the contender has left: evaluate afresh and claim cleanly.
  const free = fakeIo(["nwf"]);
  assert.deepEqual(await claimIssue(free, "o/r", 1, { ref: { ledger, runKey: "f1" } }), { outcome: "claimed", holders: [], claimedByUs: true });
  assert.deepEqual(free.calls, ["remove:nwf", "add:nwf"]);
  assert.equal(ledger.rows.get("f1|o/r|1"), "held");
});

test("reconcileIssueClaims: a stale snapshot never releases a replacement run's live assignment (PR #1669 review)", async () => {
  const ledger = memLedger();
  await ledger.mark("f1", "o/r", 1, "held");
  await ledger.mark("f2", "o/r", 2, "release_pending");
  const io = fakeIo(["nwf"]);
  const snapshot = [
    { run_key: "f1", repo: "o/r", issue_number: 1, state: "held" },
    { run_key: "f2", repo: "o/r", issue_number: 2, state: "release_pending" },
  ];
  let restarted = false;
  const liveness = async () => (restarted ? "live" : "ended") as RunLiveness;
  // While the pass awaits GitHub, both run keys restart and re-acquire.
  const issueState = async () => {
    restarted = true;
    await ledger.mark("f2", "o/r", 2, "held");
    return "open" as const;
  };
  const r = await reconcileIssueClaims({ claims: async () => snapshot, ledger, io, liveness, issueState });
  assert.deepEqual(r, { released: [], retained: [], pending: [], deferred: 0 });
  assert.deepEqual(io.calls, []);
  assert.equal(ledger.rows.get("f1|o/r|1"), "held");
  assert.equal(ledger.rows.get("f2|o/r|2"), "held");
});

test("reconcileIssueClaims: a replacement instance that re-acquired the run key keeps its assignment (PR #1669 review)", async () => {
  const ledger = memLedger();
  await ledger.mark("f1", "o/r", 1, "held", "old");
  await ledger.mark("f2", "o/r", 2, "held", "old");
  const io = fakeIo(["nwf"]);
  const snapshot = [
    { run_key: "f1", repo: "o/r", issue_number: 1, state: "held", instance_key: "old" },
    { run_key: "f2", repo: "o/r", issue_number: 2, state: "held", instance_key: "old" },
  ];
  // While the issue state is pending, each replacement acquires under a new instance and ends again
  // in `held` with liveness `ended`.
  const issueState = async (_r: string, n: number) => {
    await ledger.mark(`f${n}`, "o/r", n, "held", "new");
    return (n === 1 ? "open" : "closed") as "open" | "closed";
  };
  const r = await reconcileIssueClaims({ claims: async () => snapshot, ledger, io, liveness: async () => "ended" as RunLiveness, issueState });
  assert.deepEqual(r, { released: [], retained: [], pending: [], deferred: 0 });
  assert.deepEqual(io.calls, []);
  assert.equal(ledger.rows.get("f1|o/r|1"), "held");
  assert.equal(ledger.rows.get("f2|o/r|2"), "held");
});

test("claimIssue: an unreadable post-write verification stays `claiming` and reports unknown (PR #1669 review)", async () => {
  const ledger = memLedger();
  const io = fakeIo([]);
  let reads = 0;
  io.assignees = async () => (reads++ === 0 ? [...io.list] : null);
  assert.deepEqual(await claimIssue(io, "o/r", 1, { ref: { ledger, runKey: "f1" } }), { outcome: "unknown", holders: [], claimedByUs: true });
  assert.equal(ledger.rows.get("f1|o/r|1"), "claiming");
});

test("claimIssue: an authorised take-over after a failed withdrawal proceeds to a fresh acquisition (PR #1669 review)", async () => {
  const ledger = memLedger();
  await ledger.mark("f1", "o/r", 1, "release_pending");
  const io = fakeIo(["nwf", "other"]);
  const res = await claimIssue(io, "o/r", 1, { takeover: true, ref: { ledger, runKey: "f1" } });
  assert.equal(res.outcome, "claimed");
  assert.deepEqual(io.calls, ["remove:nwf", "add:nwf"]);
  assert.equal(ledger.rows.get("f1|o/r|1"), "held");
});

test("assigneeWriteLanded: a 2xx write counts only when the returned issue reflects it (PR #1669 review)", () => {
  const issue = (...l: string[]) => ({ assignees: l.map((login) => ({ login })) });
  assert.equal(assigneeWriteLanded("POST", issue("NWF"), "nwf"), true);
  assert.equal(assigneeWriteLanded("POST", issue(), "nwf"), false); // silently ignored add
  assert.equal(assigneeWriteLanded("DELETE", issue(), "nwf"), true);
  assert.equal(assigneeWriteLanded("DELETE", issue("nwf"), "nwf"), false); // silently ignored removal
  assert.equal(assigneeWriteLanded("POST", null, "nwf"), false);
  assert.equal(assigneeWriteLanded("DELETE", {}, "nwf"), false);
});

test("claimIssue: a verification read without our login never certifies the claim (PR #1669 review)", async () => {
  const io = fakeIo([]);
  io.addAssignee = async () => true; // reported success, but nothing was added
  const ledger = memLedger();
  const r = await claimIssue(io, "o/r", 1, { ref: { ledger, runKey: "f1" } });
  assert.deepEqual(r, { outcome: "unknown", holders: [], claimedByUs: false });
  assert.equal(ledger.rows.get("f1|o/r|1"), "released");
  // Take-over: only the original holders remain after the write — the issue is confirmed held by them.
  const t = fakeIo(["alice"]);
  t.addAssignee = async () => true;
  assert.deepEqual(await claimIssue(t, "o/r", 2, { takeover: true }), { outcome: "held", holders: ["alice"], claimedByUs: false });
});

test("claimIssue: a stale job from a replaced instance never assigns nor re-owns the row (PR #1669 review)", async () => {
  const ledger = Object.assign(memLedger(), { currentInstance: async () => "new" });
  const io = fakeIo([]);
  await claimIssue(io, "o/r", 1, { ref: { ledger, runKey: "f1", instance: "new" } });
  assert.equal(ledger.owners.get("f1|o/r|1"), "new");
  io.calls.length = 0;
  const stale = await claimIssue(io, "o/r", 1, { ref: { ledger, runKey: "f1", instance: "old" } });
  assert.deepEqual(stale, { outcome: "unknown", holders: [], claimedByUs: false });
  assert.deepEqual(io.calls, []);
  assert.equal(ledger.owners.get("f1|o/r|1"), "new");
  // The stale instance's release then leaves the replacement's assignment alone.
  assert.equal(await releaseIssueClaim(io, "o/r", 1, true, { ledger, runKey: "f1", instance: "old" }), true);
  assert.deepEqual(io.list, ["nwf"]);
});

test("releaseIssueClaim: a redelivered release after a durable `released` never removes a later re-assignment", async () => {
  const ledger = memLedger();
  await ledger.mark("f1", "o/r", 1, "held");
  const io = fakeIo(["nwf"]);
  assert.equal(await releaseIssueClaim(io, "o/r", 1, true, { ledger, runKey: "f1" }), true);
  assert.equal(ledger.rows.get("f1|o/r|1"), "released");
  io.list.push("nwf"); // someone re-assigns our login after the release
  io.calls.length = 0;
  // The redelivered job still carries the sticky claimedByUs=true.
  assert.equal(await releaseIssueClaim(io, "o/r", 1, true, { ledger, runKey: "f1" }), true);
  assert.deepEqual(io.calls, []);
  assert.deepEqual(io.list, ["nwf"]);
});

test("claimIssue: a replaced launch's delayed job is fenced while the replacement's key is unbound (PR #1669 review)", async () => {
  // The replacement row is re-seeded (`process_key` NULL, new launch generation) before its instance exists.
  const ledger = Object.assign(memLedger(), { currentInstance: async () => null, currentLaunch: async () => "L2" });
  const io = fakeIo([]);
  const stale = await claimIssue(io, "o/r", 1, { ref: { ledger, runKey: "f1", instance: "old", launch: "L1" } });
  assert.deepEqual(stale, { outcome: "unknown", holders: [], claimedByUs: false });
  // A job without any launch token cannot prove it is current either.
  assert.equal((await claimIssue(io, "o/r", 1, { ref: { ledger, runKey: "f1", instance: "old" } })).outcome, "unknown");
  assert.deepEqual(io.calls, []);
  assert.equal(ledger.owners.get("f1|o/r|1"), undefined);
  // The replacement (current launch) claims; the old instance's release then leaves it alone.
  assert.equal((await claimIssue(io, "o/r", 1, { ref: { ledger, runKey: "f1", instance: "new", launch: "L2" } })).outcome, "claimed");
  assert.equal(ledger.owners.get("f1|o/r|1"), "new");
  assert.equal(await releaseIssueClaim(io, "o/r", 1, true, { ledger, runKey: "f1", instance: "old" }), true);
  assert.deepEqual(io.list, ["nwf"]);
  // Even once bound, an old launch's token is refused.
  const bound = Object.assign(memLedger(), { currentInstance: async () => "new", currentLaunch: async () => "L2" });
  assert.equal((await claimIssue(fakeIo([]), "o/r", 2, { ref: { ledger: bound, runKey: "f1", instance: "new", launch: "L1" } })).outcome, "unknown");
});

test("claimIssue: a replayed take-over yields to a contender that arrived after the original read (PR #1669 review)", async () => {
  const io = fakeIo(["alice"]);
  let reads = 0;
  io.assignees = async () => (reads++ === 0 ? [...io.list] : null); // the confirming read is lost
  const ledger = memLedger();
  const ref = { ledger, runKey: "f1" };
  await claimIssue(io, "o/r", 1, { ref, takeover: true });
  assert.equal(ledger.rows.get("f1|o/r|1"), "claiming");
  io.assignees = async () => [...io.list];
  io.list.push("bob"); // a new contender lands before the replay
  // Unrecorded holders fail closed too: every other login is a contender.
  await ledger.mark("f9", "o/r", 9, "claiming");
  assert.equal((await claimIssue(fakeIo(["nwf", "carol"]), "o/r", 9, { ref: { ledger, runKey: "f9" }, takeover: true })).outcome, "held");
  const r = await claimIssue(io, "o/r", 1, { ref, takeover: true });
  assert.deepEqual(r, { outcome: "held", holders: ["bob"], claimedByUs: false });
  assert.deepEqual(io.list, ["alice", "bob"]);
  assert.equal(ledger.rows.get("f1|o/r|1"), "released");
});

test("claimIssue: a replayed take-over with only the original holders is promoted to held", async () => {
  const io = fakeIo(["alice"]);
  let reads = 0;
  io.assignees = async () => (reads++ === 0 ? ["alice"] : null);
  const ledger = memLedger();
  const ref = { ledger, runKey: "f1" };
  await claimIssue(io, "o/r", 1, { ref, takeover: true });
  io.assignees = async () => [...io.list];
  const r = await claimIssue(io, "o/r", 1, { ref, takeover: true });
  assert.equal(r.outcome, "ours");
  assert.equal(ledger.rows.get("f1|o/r|1"), "held");
});

test("releaseIssueClaim: a release racing terminal reconciliation never removes a `retained` assignment (PR #1669 review)", async () => {
  const io = fakeIo(["nwf"]);
  const ledger = memLedger();
  await ledger.mark("f1", "o/r", 1, "retained");
  assert.equal(await releaseIssueClaim(io, "o/r", 1, true, { ledger, runKey: "f1" }), true);
  assert.deepEqual(io.list, ["nwf"]);
  assert.equal(ledger.rows.get("f1|o/r|1"), "retained");
});

test("claimIssue: a reseed between the launch and instance reads cannot pass a stale job (PR #1669 review)", async () => {
  // Split reads straddling the reseed see L1 (launch, read first) then a cleared instance; the one-row
  // snapshot sees the reseeded run (L2, unbound) and fences the stale L1 job.
  const ledger = Object.assign(memLedger(), {
    currentLaunch: async () => "L1",
    currentInstance: async () => null,
    currentRun: async () => ({ launch: "L2", instance: null }),
  });
  const io = fakeIo([]);
  const r = await claimIssue(io, "o/r", 1, { ref: { ledger, runKey: "f1", instance: "old", launch: "L1" } });
  assert.deepEqual(r, { outcome: "unknown", holders: [], claimedByUs: false });
  assert.deepEqual(io.calls, []);
});

test("claimIssue: a reseed landing during the reads or the write never leaves the stale job assigned (PR #1669 review)", async () => {
  // Variant 1: reseeded while the assignee read awaited GitHub -> no write at all.
  let run = { launch: "L1", instance: "old" as string | null };
  const ledger = Object.assign(memLedger(), { currentRun: async () => run });
  const io = fakeIo([]);
  const read = io.assignees.bind(io);
  io.assignees = async (repo, n) => {
    run = { launch: "L2", instance: null };
    return await read(repo, n);
  };
  assert.equal((await claimIssue(io, "o/r", 1, { ref: { ledger, runKey: "f1", instance: "old", launch: "L1" } })).outcome, "unknown");
  assert.deepEqual(io.list, []);
  assert.equal(ledger.rows.get("f1|o/r|1"), undefined);
  // Variant 2: reseeded during the POST -> the stale job withdraws what it added.
  run = { launch: "L1", instance: "old" };
  const io2 = fakeIo([]);
  const add = io2.addAssignee.bind(io2);
  io2.addAssignee = async (repo, n, login) => {
    run = { launch: "L2", instance: null };
    return await add(repo, n, login);
  };
  const ledger2 = Object.assign(memLedger(), { currentRun: async () => run });
  assert.equal((await claimIssue(io2, "o/r", 1, { ref: { ledger: ledger2, runKey: "f1", instance: "old", launch: "L1" } })).outcome, "unknown");
  assert.deepEqual(io2.list, []);
  assert.equal(ledger2.rows.get("f1|o/r|1"), "released");
});

test("claimIssue: a reseed landing during the post-write verification read withdraws instead of committing held (PR #1669 review)", async () => {
  let run = { launch: "L1", instance: "old" as string | null };
  const ledger = Object.assign(memLedger(), { currentRun: async () => run });
  const io = fakeIo([]);
  const read = io.assignees.bind(io);
  let reads = 0;
  io.assignees = async (repo, n) => {
    if (reads++ === 1) run = { launch: "L2", instance: null }; // the confirming read straddles the reseed
    return await read(repo, n);
  };
  const r = await claimIssue(io, "o/r", 1, { ref: { ledger, runKey: "f1", instance: "old", launch: "L1" } });
  assert.deepEqual(r, { outcome: "unknown", holders: [], claimedByUs: false });
  assert.deepEqual(io.list, []);
  assert.equal(ledger.rows.get("f1|o/r|1"), "released");
});

test("decideClaim/shouldRelease: an App bot login matches its REST `[bot]` assignee form (PR #1669 review)", async () => {
  assert.equal(decideClaim(["nwf-app[bot]"], "nwf-app"), "ours");
  assert.equal(shouldRelease(["NWF-App[bot]"], "nwf-app", true), true);
  const io = fakeIo(["nwf-app[bot]", "alice"], "nwf-app");
  assert.equal((await claimIssue(io, "o/r", 1)).outcome, "ours");
});

test("claimIssue: an already-owned claim whose assignee read straddles a reseed withdraws instead of re-committing held (PR #1669 review)", async () => {
  let run = { launch: "L1", instance: "old" as string | null };
  const ledger = Object.assign(memLedger(), { currentRun: async () => run });
  await ledger.mark("f1", "o/r", 1, "held", "old");
  const io = fakeIo(["nwf"]);
  const read = io.assignees.bind(io);
  io.assignees = async (repo, n) => {
    run = { launch: "L2", instance: null };
    return await read(repo, n);
  };
  const r = await claimIssue(io, "o/r", 1, { ref: { ledger, runKey: "f1", instance: "old", launch: "L1" } });
  assert.deepEqual(r, { outcome: "unknown", holders: [], claimedByUs: false });
  assert.deepEqual(io.list, []);
  assert.equal(ledger.rows.get("f1|o/r|1"), "released");
});

test("claimIssue: a recheck that finds our held assignment gone marks the row released (issue #1687)", async () => {
  const io = fakeIo([]);
  const ledger = memLedger();
  const ref = { ledger, runKey: "f1" };
  assert.equal((await claimIssue(io, "o/r", 1, { ref })).outcome, "claimed");
  io.list = ["alice"]; // someone removed our assignment
  const r = await claimIssue(io, "o/r", 1, { ref, claimedByUs: true });
  assert.deepEqual(r, { outcome: "held", holders: ["alice"], claimedByUs: false });
  assert.equal(ledger.rows.get("f1|o/r|1"), "released");
  // A later manual assignment of our login is never treated as run-owned on release.
  io.list = ["alice", "nwf"];
  assert.equal(await releaseIssueClaim(io, "o/r", 1, true, ref), true);
  assert.deepEqual(io.list, ["alice", "nwf"]);
});

test("claimIssue: a lost `release_pending` assignment settles as released (issue #1687)", async () => {
  const io = fakeIo(["alice"]);
  const ledger = memLedger();
  const ref = { ledger, runKey: "f1" };
  await ledger.mark("f1", "o/r", 1, "release_pending", undefined, [], "nwf");
  const r = await claimIssue(io, "o/r", 1, { ref, claimedByUs: true });
  assert.deepEqual(r, { outcome: "held", holders: ["alice"], claimedByUs: false });
  assert.equal(ledger.rows.get("f1|o/r|1"), "released");
  // A later manual assignment of our login is preserved on release.
  io.list = ["alice", "nwf"];
  assert.equal(await releaseIssueClaim(io, "o/r", 1, r.claimedByUs, ref), true);
  assert.deepEqual(io.list, ["alice", "nwf"]);
});

test("claimIssue: a take-over replay with our login absent keeps the persisted pre-write holders (issue #1687)", async () => {
  const io = fakeIo(["alice"]);
  io.addAssignee = async () => false;
  let reads = 0;
  io.assignees = async () => (reads++ === 0 ? [...io.list] : null); // first attempt: ambiguous
  const ledger = memLedger();
  const ref = { ledger, runKey: "f1" };
  assert.equal((await claimIssue(io, "o/r", 1, { ref, takeover: true })).outcome, "unknown");
  assert.equal(ledger.rows.get("f1|o/r|1"), "claiming");
  io.list.push("bob"); // a contender arrives after the original attempt
  io.assignees = async () => [...io.list];
  io.addAssignee = async (_r, _n, login) => {
    io.list.push(login);
    return true;
  };
  const r = await claimIssue(io, "o/r", 1, { ref, takeover: true });
  assert.deepEqual(r, { outcome: "held", holders: ["bob"], claimedByUs: false });
  assert.deepEqual(io.list, ["alice", "bob"]);
  assert.deepEqual(await ledger.priorHolders("f1", "o/r", 1), ["alice"]);
});

test("claim ledger: the claiming login is persisted and only that login is released (issue #1687)", async () => {
  const ledger = memLedger();
  const ref = { ledger, runKey: "f1" };
  const io = fakeIo([]);
  await claimIssue(io, "o/r", 1, { ref });
  assert.equal(await ledger.claimLogin("f1", "o/r", 1), "nwf");
  // Restart under a different login: release never deletes the new viewer's (unowned) assignment.
  const io2 = fakeIo(["nwf", "nwf2"], "nwf2");
  assert.equal(await releaseIssueClaim(io2, "o/r", 1, true, ref), true);
  assert.deepEqual(io2.calls, ["remove:nwf"]);
  assert.deepEqual(io2.list, ["nwf2"]);
  // A recheck under the new login refuses to treat the old login's row as its own.
  await ledger.mark("f2", "o/r", 2, "held", undefined, [], "nwf");
  const io3 = fakeIo(["nwf", "nwf2"], "nwf2");
  const r = await claimIssue(io3, "o/r", 2, { ref: { ledger, runKey: "f2" }, claimedByUs: true });
  assert.equal(r.outcome, "unknown");
  assert.deepEqual(io3.calls, []);
  assert.equal(ledger.rows.get("f2|o/r|2"), "held");
});

test("reconcileIssueClaims: bounds per-pass work, backs off unreadable rows, stops early on an outage (#1696)", async () => {
  const ledger = memLedger();
  for (let n = 1; n <= 6; n++) await ledger.mark(`r${n}`, "o/r", n, "held");
  const claims = async () =>
    [...ledger.rows].filter(([, s]) => s === "held").map(([key, state]) => {
      const [run_key, repo, n] = key.split("|");
      return { run_key, repo, issue_number: Number(n), state };
    });
  const liveness = async () => "ended" as RunLiveness;
  let reads = 0;
  let t = 0;
  const now = () => t;
  const backoff = new Map();
  const limits = { maxRows: 4, outageAfter: 2, baseBackoffMs: 1000, maxBackoffMs: 4000, budgetMs: 1e9 };
  // Outage: two consecutive unreadable states stop the pass early; the rest are deferred.
  const down = async () => {
    reads++;
    return null;
  };
  const r1 = await reconcileIssueClaims({ claims, ledger, io: fakeIo([]), liveness, issueState: down, limits, backoff, now });
  assert.equal(reads, 2);
  assert.equal(r1.deferred, 4);
  // Backed-off rows are skipped; the row cap bounds the rest.
  reads = 0;
  const r2 = await reconcileIssueClaims({ claims, ledger, io: fakeIo([]), liveness, issueState: async () => (reads++, "closed"), limits, backoff, now });
  assert.equal(reads, 4);
  assert.equal(r2.retained.length, 4);
  assert.equal(r2.deferred, 2);
  // After the backoff elapses the failed rows are retried.
  t = 1000;
  const r3 = await reconcileIssueClaims({ claims, ledger, io: fakeIo([]), liveness, issueState: async () => "closed", limits, backoff, now });
  assert.equal(r3.retained.length, 2);
  assert.equal(backoff.size, 0);
});

test("reconcileIssueClaims: rotates the scan so a budget-consuming prefix cannot starve later rows (#1696)", async () => {
  const ledger = memLedger();
  for (let n = 1; n <= 3; n++) await ledger.mark(`r${n}`, "o/r", n, "held");
  const claims = async () =>
    [...ledger.rows].filter(([, s]) => s === "held").map(([key, state]) => {
      const [run_key, repo, n] = key.split("|");
      return { run_key, repo, issue_number: Number(n), state };
    });
  const seen: number[] = [];
  const cursor = { nextKey: null };
  const limits = { maxRows: 1, outageAfter: 99, baseBackoffMs: 0, maxBackoffMs: 0, budgetMs: 1e9 };
  // Unreadable state (no backoff delay) keeps every row "held", so without rotation row 1 would win every pass.
  const issueState = async (_r: string, n: number) => {
    seen.push(n);
    return null;
  };
  for (let i = 0; i < 3; i++) await reconcileIssueClaims({ claims, ledger, io: fakeIo([]), liveness: async () => "ended" as RunLiveness, issueState, limits, cursor, backoff: new Map(), now: () => 0 });
  assert.deepEqual(seen, [1, 2, 3]);
});

test("reconcileIssueClaims: prunes backoff entries for claims no longer owned (#1696)", async () => {
  const ledger = memLedger();
  const backoff = new Map([["gone|o/r|9", { failures: 3, until: 1e12 }]]);
  await reconcileIssueClaims({ claims: async () => [], ledger, io: fakeIo([]), liveness: async () => "ended" as RunLiveness, issueState: async () => null, backoff });
  assert.equal(backoff.size, 0);
});

test("reconcileIssueClaims: the wall-clock budget stops GitHub calls and the cursor resumes the cut rows (#1696)", async () => {
  const ledger = memLedger();
  for (let n = 1; n <= 4; n++) await ledger.mark(`r${n}`, "o/r", n, "held");
  const claims = async () =>
    [...ledger.rows].filter(([, s]) => s === "held").map(([key, state]) => {
      const [run_key, repo, n] = key.split("|");
      return { run_key, repo, issue_number: Number(n), state };
    });
  let t = 0;
  const seen: number[] = [];
  const cursor = { nextKey: null };
  const limits = { maxRows: 99, outageAfter: 99, baseBackoffMs: 0, maxBackoffMs: 0, budgetMs: 100 };
  // Each GitHub read costs 60ms of fake wall clock, so the 100ms budget is exhausted after two reads.
  const issueState = async (_r: string, n: number) => {
    seen.push(n);
    t += 60;
    return null;
  };
  const pass = () => reconcileIssueClaims({ claims, ledger, io: fakeIo([]), liveness: async () => "ended" as RunLiveness, issueState, limits, cursor, backoff: new Map(), now: () => t });
  const r1 = await pass();
  assert.deepEqual(seen, [1, 2]);
  assert.equal(r1.deferred, 2);
  const r2 = await pass();
  assert.deepEqual(seen, [1, 2, 3, 4]);
  assert.equal(r2.deferred, 2);
});

function heldClaims(ledger: ReturnType<typeof memLedger>) {
  return async () =>
    [...ledger.rows].filter(([, s]) => s === "held" || s === "release_pending").map(([key, state]) => {
      const [run_key, repo, n] = key.split("|");
      return { run_key, repo, issue_number: Number(n), state };
    });
}

test("reconcileIssueClaims: backoff doubles per failure, caps at maxBackoffMs, and resets on success (#1696)", async () => {
  const ledger = memLedger();
  await ledger.mark("r1", "o/r", 1, "held");
  const key = "r1|o/r|1";
  let t = 0;
  const backoff: ClaimBackoff = new Map();
  const limits = { baseBackoffMs: 1000, maxBackoffMs: 4000, outageAfter: 99, maxRows: 99, budgetMs: 1e9 };
  let state: "open" | "closed" | null = null;
  const pass = () =>
    reconcileIssueClaims({ claims: heldClaims(ledger), ledger, io: fakeIo([]), liveness: async () => "ended" as RunLiveness, issueState: async () => state, limits, backoff, now: () => t });
  const delays: number[] = [];
  for (let i = 0; i < 4; i++) {
    t = backoff.get(key)?.until ?? t;
    await pass();
    const e = backoff.get(key);
    assert.ok(e);
    assert.equal(e.failures, i + 1);
    delays.push(e.until - t);
  }
  assert.deepEqual(delays, [1000, 2000, 4000, 4000]);
  // Deferred before the backoff elapses: no read happens and the entry is unchanged.
  const before = backoff.get(key);
  t += 1;
  const r = await pass();
  assert.equal(r.deferred, 1);
  assert.deepEqual(backoff.get(key), before);
  // A successful read (closed issue -> retained) deletes the entry.
  t = before?.until ?? t;
  state = "closed";
  await pass();
  assert.equal(backoff.has(key), false);
  // A later failure on the same key starts again at baseBackoffMs.
  await ledger.mark("r1", "o/r", 1, "held");
  state = null;
  await pass();
  assert.deepEqual(backoff.get(key), { failures: 1, until: t + 1000 });
});

test("reconcileIssueClaims: an unconfirmed release is pending, backs off, is deferred, and resets on success (#1696)", async () => {
  const ledger = memLedger();
  await ledger.mark("r1", "o/r", 1, "release_pending", undefined, [], "nwf");
  const key = "r1|o/r|1";
  let t = 0;
  const backoff: ClaimBackoff = new Map();
  const limits = { baseBackoffMs: 1000, maxBackoffMs: 4000, outageAfter: 99, maxRows: 99, budgetMs: 1e9 };
  const io = fakeIo(["nwf"]);
  let removeOk = false;
  io.removeAssignee = async () => removeOk;
  const pass = () =>
    reconcileIssueClaims({ claims: heldClaims(ledger), ledger, io, liveness: async () => "ended" as RunLiveness, issueState: async () => "open", limits, backoff, now: () => t });
  const r1 = await pass();
  assert.deepEqual(r1.pending, [{ repo: "o/r", issueNumber: 1, runKey: "r1" }]);
  assert.deepEqual(backoff.get(key), { failures: 1, until: 1000 });
  t = 999;
  const r2 = await pass();
  assert.equal(r2.deferred, 1);
  assert.equal(r2.pending.length, 0);
  assert.deepEqual(backoff.get(key), { failures: 1, until: 1000 });
  t = 1000;
  await pass();
  assert.deepEqual(backoff.get(key), { failures: 2, until: 3000 });
  // A confirmed release deletes the entry.
  t = 3000;
  removeOk = true;
  io.removeAssignee = async (_r, _n, login) => {
    io.list = io.list.filter((a) => a !== login);
    return true;
  };
  const r4 = await pass();
  assert.equal(r4.released.length, 1);
  assert.equal(backoff.has(key), false);
  // The next failure on a fresh claim for the same key starts again at baseBackoffMs.
  await ledger.mark("r1", "o/r", 1, "release_pending", undefined, [], "nwf");
  io.list = ["nwf"];
  io.removeAssignee = async () => false;
  await pass();
  assert.deepEqual(backoff.get(key), { failures: 1, until: 4000 });
});

test("claimIssue: a claim-gate caller is fenced (retryable) when its tracked run goes keyless under the lock (PR #1792 review)", async () => {
  // Interleaving: the job passed the pre-lock binding wait, then a relaunch cleared process_key.
  const io = fakeIo([]);
  const run: { launch: string | null; instance: string | null } = { launch: null, instance: null };
  const ledger = { ...memLedger(), currentRun: async () => ({ ...run }) };
  const ref = { ledger, runKey: "plan:p", instance: "7", requireBound: true };
  await assert.rejects(claimIssue(io, "o/r", 1, { ref }), /no bound instance/);
  assert.deepEqual(io.list, [], "a keyless-window caller never assigns");
  // Same window opening mid-acquisition (after the first fence, before the write): still fails, no write.
  let reads = 0;
  const flipping = { ...memLedger(), currentRun: async () => (reads++ === 0 ? { launch: null, instance: "7" } : { launch: null, instance: null }) };
  await assert.rejects(claimIssue(io, "o/r", 1, { ref: { ...ref, ledger: flipping } }), /no bound instance/);
  assert.deepEqual(io.list, []);
  // An already-ours issue re-validated in the window: never re-owned.
  const ours = fakeIo(["nwf"]);
  await assert.rejects(claimIssue(ours, "o/r", 1, { ref, claimedByUs: true }), /no bound instance/);
  // Bound to this instance, or an untracked key: acquires normally; non-caller refs keep the old fence.
  assert.equal((await claimIssue(fakeIo([]), "o/r", 1, { ref: { ...ref, ledger: { ...memLedger(), currentRun: async () => ({ launch: null, instance: "7" }) } } })).outcome, "claimed");
  assert.equal((await claimIssue(fakeIo([]), "o/r", 1, { ref: { ...ref, ledger: { ...memLedger(), currentRun: async () => null } } })).outcome, "claimed");
  assert.equal((await claimIssue(fakeIo([]), "o/r", 1, { ref: { ...ref, requireBound: false } })).outcome, "claimed");
});

test("claimIssue: a binding cleared DURING the write withdraws the assignment and settles the row before failing (PR #1792 review)", async () => {
  const io = fakeIo([]);
  const run: { launch: string | null; instance: string | null } = { launch: null, instance: "7" };
  const ledger = { ...memLedger(), currentRun: async () => ({ ...run }) };
  const add = io.addAssignee.bind(io);
  io.addAssignee = async (r, n, login) => {
    const ok = await add(r, n, login);
    run.instance = null; // relaunch clears process_key mid-POST
    return ok;
  };
  const ref = { ledger, runKey: "plan:p", instance: "7", requireBound: true };
  await assert.rejects(claimIssue(io, "o/r", 1, { ref }), /no bound instance/);
  assert.deepEqual(io.list, [], "the mid-write assignment is withdrawn");
  assert.equal(await ledger.state("plan:p", "o/r", 1), "released", "the row never stays `claiming`");
});

test("issue #2017: a skipped step's release sees a sibling claim that wrote while the release waited on the claim lock", async () => {
  const ledger = memLedger();
  const io = fakeIo([]);
  let unpause!: () => void;
  const paused = new Promise<void>((r) => (unpause = r));
  const assignees = io.assignees.bind(io);
  io.assignees = async (repo, n) => {
    await paused;
    return await assignees(repo, n);
  };
  // The sibling claim is inside the lock, paused on its first GitHub read; no ledger row exists yet.
  const claim = claimIssue(io, "o/r", 1, { ref: { ledger, runKey: "g:n0:lock", instance: "500" } });
  const release = runRelease(io, { repo: "o/r", issueNumber: 1, featureKey: "g:n0:lock", issueClaimedByUs: false }, ledger, "500");
  unpause();
  assert.equal((await claim).outcome, "claimed");
  assert.deepEqual(await release, { issueClaimedByUs: false });
  assert.deepEqual(io.list, []);
  assert.equal(ledger.rows.get("g:n0:lock|o/r|1"), "released");
});

test("issue #2017: a claim attempt whose gate was terminated never writes, before or after its reads; a fresh attempt claims", async () => {
  const ledger = memLedger();
  // Delayed before acquisition: the attempt is already dead when the job runs.
  const early = fakeIo([]);
  const r1 = await claimIssue(early, "o/r", 1, { ref: { ledger, runKey: "g:n0:lock", instance: "500", attemptLive: async () => false } });
  assert.equal(r1.outcome, "unknown");
  assert.deepEqual(early.list, []);
  assert.equal(ledger.rows.get("g:n0:lock|o/r|1"), undefined);
  // Paused on its reads while the step skipped: the attempt dies between the first fence and the write.
  let live = true;
  const late = fakeIo([]);
  const assignees = late.assignees.bind(late);
  late.assignees = async (repo, n) => {
    live = false;
    return await assignees(repo, n);
  };
  const r2 = await claimIssue(late, "o/r", 1, { ref: { ledger, runKey: "g:n0:lock", instance: "500", attemptLive: async () => live } });
  assert.equal(r2.outcome, "unknown");
  assert.deepEqual(late.list, []);
  // A Retry runs a fresh gate (a live attempt) and claims normally.
  const fresh = fakeIo([]);
  const r3 = await claimIssue(fresh, "o/r", 1, { ref: { ledger, runKey: "g:n0:lock", instance: "500", attemptLive: async () => true } });
  assert.equal(r3.outcome, "claimed");
  assert.deepEqual(fresh.list, ["nwf"]);
});

test("PR #2049 review: a dead attempt re-reading an assignment the run already holds never withdraws it (shared target)", async () => {
  const ledger = memLedger();
  const io = fakeIo([]);
  const ref = { ledger, runKey: "g:n0:lock", instance: "500" };
  assert.equal((await claimIssue(io, "o/r", 7, { ref })).outcome, "claimed");
  // Retry/replay of the held target: the gate is terminated (a sibling target cancelled) while it reads.
  let live = true;
  const assignees = io.assignees.bind(io);
  io.assignees = async (repo, n) => {
    live = false;
    return await assignees(repo, n);
  };
  const r = await claimIssue(io, "o/r", 7, { ref: { ...ref, attemptLive: async () => live } });
  assert.equal(r.outcome, "unknown");
  assert.deepEqual(io.list, ["nwf"], "the shared assignment a sibling works under is kept");
  assert.equal(ledger.rows.get("g:n0:lock|o/r|7"), "held", "the run-ended reconcile still owns its release");
});
