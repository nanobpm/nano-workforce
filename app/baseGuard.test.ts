// Unit tests for the dead-end-base guard decision (#60).
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import {
  advanceDeadEnd,
  bindLandingEvidence,
  unprovenLandingQuestion,
  type BaseTarget,
  classifyBaseGuard,
  DEAD_END_INTENT,
  legacyResolvedUnbound,
  escalatedHoldForJob,
  escalationAckForJob,
  DEAD_END_REPLAY,
  DEAD_END_REPLAY_MAX,
  DEAD_END_RESOLVED,
  deadEndQuestion,
  encodeDeadEndIntent,
  encodeDeadEndReplay,
  resolvedRearmForJob,
  shq,
  isDeadEndBase,
  landedElsewhereQuestion,
  oldBaseIsAncestor,
  encodeDeadEndResolved,
  pendingDeadEnd,
} from "./baseGuard.ts";

const t = (base: string, defaultBranch: string, landed: BaseTarget["landed"]): BaseTarget => ({
  base,
  defaultBranch,
  landed,
});

test("dead-end: a non-default base that has already landed", () => {
  // The exact #54 case: base 'feat/coordination-blackboard' merged to 'main' but wasn't deleted.
  assertEquals(isDeadEndBase(t("feat/coordination-blackboard", "main", "landed")), true);
});

test("NOT a dead-end: the base IS the default branch (the common straight-to-main PR)", () => {
  // Even if a same-named 'main' somehow reported landed, a PR targeting the default branch is the
  // normal terminal target — never a dead-end.
  assertEquals(isDeadEndBase(t("main", "main", "landed")), false);
});

test("NOT a dead-end: a live stacked base whose PR is still open", () => {
  assertEquals(isDeadEndBase(t("feat/tier2", "main", "open")), false);
});

test("NOT a dead-end on ambiguity: base has no PR / transport couldn't tell (unknown)", () => {
  // We block only on a positive `landed` signal, so a legitimately-stacked feature branch that
  // simply has no PR yet is never wrongly held.
  assertEquals(isDeadEndBase(t("feat/tier2", "main", "unknown")), false);
});

test("unknown-safe: blank base or blank default is never a dead-end", () => {
  assertEquals(isDeadEndBase(t("", "main", "landed")), false);
  assertEquals(isDeadEndBase(t("feat/x", "", "landed")), false);
});

// The dead-end base is classified against the canonical escalation taxonomy: a confirmed dead end
// is a decision-required escalation (a human must retarget); anything else is not an escalation, so
// the merge worker never blocks a valid merge on ambiguity.
test("classifyBaseGuard: a confirmed dead end is decision-required, else none", () => {
  assertEquals(classifyBaseGuard({ deadEnd: true }), "decision-required");
  assertEquals(classifyBaseGuard({ deadEnd: false }), "none");
});

// Issue #899: a dead end is fixed one idempotent step at a time, re-derived from GitHub.

const CUT = "c".repeat(40);
const ARGS = { repo: "o/r", prNumber: 1, oldBase: "feat/x", cutoff: CUT as string | null, defaultBranch: "main", prBase: "feat/x", head: "h1", dispatches: 0 };
/** `def` = compare(main...feat/x) verdict; `head` = compare(<cutoff>...h1) verdict. */
const deps = (def: string | null, head: string | null = "ahead", retarget: () => Promise<"updated" | null> = async () => "updated") => {
  const calls: string[] = [];
  return {
    calls,
    retarget: async () => {
      calls.push("retarget");
      return retarget();
    },
    compare: async (_r: string, base: string) => {
      calls.push(`compare:${base}`);
      const s = base === "main" ? def : head;
      return s === null ? null : { status: s };
    },
  };
};

test("#899: a base landed via merge commit (ancestor of default) is retargeted and re-armed without a replay", async () => {
  assertEquals(await advanceDeadEnd(ARGS, deps("behind")), { kind: "rearm" });
  assertEquals(oldBaseIsAncestor({ status: "identical" }), true);
});

test("#899: a squash-merged base (diverged) or an unknown verdict replays via the base repo's nano-base remote", async () => {
  for (const s of ["diverged", "ahead", null]) {
    const r = await advanceDeadEnd(ARGS, deps(s));
    assertEquals(r.kind, "replay");
    const brief = r.kind === "replay" ? r.brief : "";
    assertEquals(brief.includes(`git rebase --onto 'refs/remotes/nano-base/main' '${CUT}'`), true);
    assertEquals(brief.includes("git fetch nano-base 'refs/heads/main:refs/remotes/nano-base/main'"), true);
    assertEquals(/https:\/\/github\.com\/o\/r\.git/.test(brief), true);
    assertEquals(/origin\/(main|feat)/.test(brief), false);
  }
});

test("#899: a resumed fix (PR already on the default branch) still replays until the head drops the old base", async () => {
  const d = deps("diverged", "ahead");
  assertEquals((await advanceDeadEnd({ ...ARGS, prBase: "main" }, d)).kind, "replay");
  assertEquals(d.calls.includes("retarget"), false); // no second retarget
  assertEquals(d.calls.includes(`compare:${CUT}`), true); // replay is verified against the pinned cutoff, not the old base's tip
  assertEquals(d.calls.includes("compare:feat/x"), false);
  assertEquals((await advanceDeadEnd({ ...ARGS, prBase: "main", head: null }, deps("diverged", "diverged"))).kind, "replay"); // unknown head fails closed
  assertEquals(await advanceDeadEnd({ ...ARGS, prBase: "main" }, deps("diverged", "diverged")), { kind: "done" });
});

test("#899: an unconfirmed replay is bounded — it escalates after DEAD_END_REPLAY_MAX dispatches", async () => {
  const r = await advanceDeadEnd({ ...ARGS, prBase: "main", dispatches: DEAD_END_REPLAY_MAX }, deps("diverged", "ahead"));
  assertEquals(r.kind === "failed" && /replay attempt/.test(r.question), true);
});

test("#899: a failed or transport-less retarget yields the dead-end question", async () => {
  const thrown = await advanceDeadEnd(ARGS, deps("diverged", "ahead", async () => { throw new Error("boom"); }));
  assertEquals(thrown.kind === "failed" && thrown.question.startsWith("Dead-end base:"), true);
  const none = await advanceDeadEnd(ARGS, deps("diverged", "ahead", async () => null));
  assertEquals(none.kind === "failed" && /no GitHub transport/.test(none.question), true);
});

test("#899: pendingDeadEnd tracks the intent until it is resolved, counting replay dispatches", () => {
  const row = (id: number, outcome: string, detail = "feat/x") => ({ id, method: "base-guard", outcome, detail });
  assertEquals(pendingDeadEnd([]), null);
  const legacy = { oldBase: "feat/x", cutoff: null, dispatchedByCurrentJob: false, bound: false };
  assertEquals(pendingDeadEnd([row(1, DEAD_END_INTENT)]), { ...legacy, dispatches: 0 });
  assertEquals(pendingDeadEnd([row(1, DEAD_END_INTENT), row(2, DEAD_END_REPLAY), row(3, "blocked"), row(4, DEAD_END_REPLAY)]), { ...legacy, dispatches: 2 });
  assertEquals(pendingDeadEnd([row(1, DEAD_END_INTENT, encodeDeadEndIntent("feat/x", CUT))])?.cutoff, CUT);
  assertEquals(pendingDeadEnd([row(1, DEAD_END_INTENT, encodeDeadEndIntent("feat/x", "not-a-sha"))])?.cutoff, null);
  assertEquals(pendingDeadEnd([row(1, DEAD_END_INTENT), row(2, DEAD_END_RESOLVED)]), null);
  assertEquals(pendingDeadEnd([{ id: 1, method: "queue", outcome: DEAD_END_INTENT, detail: "x" }]), null);
});

test("#899: a redelivered job's replay handoff is charged once (keyed by job key)", () => {
  const row = (id: number, outcome: string, detail: string) => ({ id, method: "base-guard", outcome, detail });
  const rows = [row(1, DEAD_END_INTENT, encodeDeadEndIntent("feat/x", CUT)), row(2, DEAD_END_REPLAY, encodeDeadEndReplay("feat/x", "j1")), row(3, DEAD_END_REPLAY, encodeDeadEndReplay("feat/x", "j1"))];
  assertEquals(pendingDeadEnd(rows)?.dispatches, 1);
  assertEquals(pendingDeadEnd(rows, "j1"), { oldBase: "feat/x", cutoff: CUT, dispatches: 0, dispatchedByCurrentJob: true, bound: true });
  assertEquals(pendingDeadEnd(rows, "j2")?.dispatches, 1);
});

test("#899: an unknown replay cutoff fails closed — never inferred from the old base's live tip", async () => {
  // The old base advanced after the child branched: compare(feat/x...head) would read `diverged`
  // even though no replay happened. Without a pinned cutoff the step escalates instead of landing.
  const d = deps("diverged", "diverged");
  const r = await advanceDeadEnd({ ...ARGS, prBase: "main", cutoff: null }, d);
  assertEquals(r.kind === "failed" && /replay boundary/.test(r.question), true);
  assertEquals(d.calls.includes("compare:feat/x"), false);
});

test("#899: every interpolated ref in the brief and the questions is shell-quoted", async () => {
  assertEquals(shq("feat/$USER"), "'feat/$USER'");
  assertEquals(shq("a'b"), "'a'\\''b'");
  const r = await advanceDeadEnd({ ...ARGS, defaultBranch: "ma$(id)in", prBase: "ma$(id)in" }, deps("diverged"));
  const brief = r.kind === "replay" ? r.brief : "";
  const bare = brief.split("$(id)").length - 1;
  assertEquals(bare > 0, true);
  assertEquals(brief.replace(/'[^'\s]*\$\(id\)[^'\s]*'/g, "").includes("$(id)"), false); // every occurrence sits inside a quoted token
  const q = deadEndQuestion("o/r", 1, "feat/$X", "main", "boom", CUT);
  assertEquals(q.includes(`'${CUT}'`), true);
  assertEquals(q.includes("--base 'main'"), true);
});

test("#899: a base merged into a non-default branch is a dead end, but never auto-retargeted", () => {
  assertEquals(isDeadEndBase(t("feat/b", "main", "landed-elsewhere")), true);
  assertEquals(/not into 'main'/.test(landedElsewhereQuestion("o/r", 1, "feat/b", "main")), true);
});

test("#899: ancestry is checked on the pinned cutoff, not the old base's mutable tip", async () => {
  const seen: string[] = [];
  const d = {
    retarget: async () => "updated" as const,
    compare: async (_r: string, base: string, head: string) => {
      seen.push(`${base}...${head}`);
      // The old base's tip advanced after landing via merge commit (diverged), but the cutoff landed.
      if (base === "main") return { status: head === CUT ? "behind" : "diverged" };
      return { status: "ahead" };
    },
  };
  assertEquals(await advanceDeadEnd({ ...ARGS, prBase: "main" }, d), { kind: "done" });
  assertEquals(seen, [`main...${CUT}`]);
});

test("#899: a resolution is bound to its verified head — a moved head reopens the fix for revalidation", () => {
  const H1 = "1".repeat(40);
  const H2 = "2".repeat(40);
  const row = (id: number, outcome: string, detail: string) => ({ id, method: "base-guard", outcome, detail });
  const rows = [row(1, DEAD_END_INTENT, encodeDeadEndIntent("feat/x", CUT)), row(2, DEAD_END_REPLAY, JSON.stringify({ jobKey: "j1" })), row(3, DEAD_END_RESOLVED, encodeDeadEndResolved("feat/x", "main", H1))];
  assertEquals(pendingDeadEnd(rows, "", H1), null);
  assertEquals(pendingDeadEnd(rows, "", null), null);
  assertEquals(pendingDeadEnd(rows, "", H2), { oldBase: "feat/x", cutoff: CUT, dispatches: 1, dispatchedByCurrentJob: false, bound: true });
  // A newer resolution against the new head closes it again.
  assertEquals(pendingDeadEnd([...rows, row(4, DEAD_END_RESOLVED, encodeDeadEndResolved("feat/x", "main", H2))], "", H2), null);
});

test("#899: successive resolutions and post-resolution replays keep the retained intent", () => {
  const H1 = "1".repeat(40);
  const H2 = "2".repeat(40);
  const H3 = "3".repeat(40);
  const row = (id: number, outcome: string, detail: string) => ({ id, method: "base-guard", outcome, detail });
  const base = [row(1, DEAD_END_INTENT, encodeDeadEndIntent("feat/x", CUT)), row(2, DEAD_END_REPLAY, encodeDeadEndReplay("feat/x", "j1")), row(3, DEAD_END_RESOLVED, encodeDeadEndResolved("feat/x", "main", H1))];
  // A second resolution (head H2) must not discard the intent: a later force-push to H3 reopens it.
  const twice = [...base, row(4, DEAD_END_RESOLVED, encodeDeadEndResolved("feat/x", "main", H2))];
  assertEquals(pendingDeadEnd(twice, "", H2), null);
  assertEquals(pendingDeadEnd(twice, "", H3), { oldBase: "feat/x", cutoff: CUT, dispatches: 1, dispatchedByCurrentJob: false, bound: true });
  // A replay dispatched after the head moved still counts toward the limit and is recognised on redelivery.
  const replayed = [...base, row(4, DEAD_END_REPLAY, encodeDeadEndReplay("feat/x", "j2"))];
  assertEquals(pendingDeadEnd(replayed, "", H2), { oldBase: "feat/x", cutoff: CUT, dispatches: 2, dispatchedByCurrentJob: false, bound: true });
  assertEquals(pendingDeadEnd(replayed, "j2", H2), { oldBase: "feat/x", cutoff: CUT, dispatches: 1, dispatchedByCurrentJob: true, bound: true });
  // And a resolution after that replay keeps both handoffs.
  const again = [...replayed, row(5, DEAD_END_RESOLVED, encodeDeadEndResolved("feat/x", "main", H2))];
  assertEquals(pendingDeadEnd(again, "", H3), { oldBase: "feat/x", cutoff: CUT, dispatches: 2, dispatchedByCurrentJob: false, bound: true });
});

test("advanceDeadEnd: a base retargeted elsewhere by an operator pauses without retargeting", async () => {
  const calls: string[] = [];
  const d = { retarget: async (_r: string, _n: number, b: string) => (calls.push(b), "updated" as const), compare: async () => ({ status: "behind" }) };
  const r = await advanceDeadEnd({ ...ARGS, prBase: "feat/y" }, d);
  assertEquals(r.kind, "failed");
  assertEquals(calls, []);
});

test("resolvedRearmForJob: only the resolving job's own re-arm on the same head is replayed", () => {
  const rows = [
    { id: 1, method: "base-guard", outcome: "dead-end-intent", detail: JSON.stringify({ oldBase: "feat/x", cutoff: CUT }) },
    { id: 2, method: "base-guard", outcome: "dead-end-resolved", detail: encodeDeadEndResolved("feat/x", "main", "a".repeat(40), { rearm: true, jobKey: "j1" }) },
  ];
  assertEquals(resolvedRearmForJob(rows, "j1", "a".repeat(40)), "feat/x");
  assertEquals(resolvedRearmForJob(rows, "j2", "a".repeat(40)), null);
  assertEquals(resolvedRearmForJob(rows, "j1", "b".repeat(40)), null);
  assertEquals(resolvedRearmForJob(rows, "", "a".repeat(40)), null);
  const noRearm = [rows[0], { ...rows[1], detail: encodeDeadEndResolved("feat/x", "main", "a".repeat(40), { rearm: false, jobKey: "j1" }) }];
  assertEquals(resolvedRearmForJob(noRearm, "j1", "a".repeat(40)), null);
});

// Issue #1777: landing evidence is bound to the base REVISION that contains the child's fork point.
test("#1777: a reused branch name — older revision merged into main, newer only into open parent — is landed-elsewhere", async () => {
  const OLD = "a".repeat(40);
  const prs = [
    { number: 1, base: "main", merged: true, open: false }, // older revision of feat/x
    { number: 2, base: "feat/a", merged: true, open: false }, // newer revision, into a still-open parent
  ];
  const commits: Record<number, string[]> = { 1: [OLD], 2: [CUT] };
  assertEquals(await bindLandingEvidence({ prs, cutoff: CUT, defaultBranch: "main" }, async (n) => commits[n] ?? null), "landed-elsewhere");
});

test("#1777: a parent rewritten before its squash-merge (cutoff is not one of its commits) is unproven", async () => {
  const MAIN_EARLIER = "e".repeat(40);
  const prs = [{ number: 3, base: "main", merged: true, open: false }];
  const rewritten = ["1".repeat(40), "2".repeat(40)];
  assertEquals(await bindLandingEvidence({ prs, cutoff: MAIN_EARLIER, defaultBranch: "main" }, async () => rewritten), "unproven");
  assertEquals(unprovenLandingQuestion("o/r", 7, "feat/x", "main", MAIN_EARLIER).startsWith("Dead-end base:"), true);
  {
    const q = unprovenLandingQuestion("o/r", 7, "feat/x", "main", MAIN_EARLIER);
    assertEquals(q.includes("was reused"), false);
    assertEquals(/unreadable/.test(q), true);
    assertEquals(q.includes("could not be proven"), true);
    assertEquals(q.includes("gh pr edit 7"), true);
  }
});

test("#1777: the revision containing the cutoff merged into main is landed; unreadable evidence fails closed", async () => {
  const prs = [{ number: 4, base: "main", merged: true, open: false }];
  assertEquals(await bindLandingEvidence({ prs, cutoff: CUT, defaultBranch: "main" }, async () => ["9".repeat(40), CUT]), "landed");
  // cutoff present but not the tip — fails closed
  assertEquals(await bindLandingEvidence({ prs, cutoff: CUT, defaultBranch: "main" }, async () => [CUT, "9".repeat(40)]), "unproven");
  assertEquals(await bindLandingEvidence({ prs, cutoff: CUT, defaultBranch: "main" }, async () => null), "unproven");
  assertEquals(await bindLandingEvidence({ prs, cutoff: CUT, defaultBranch: "main" }, async () => { throw new Error("x"); }), "unproven");
  assertEquals(await bindLandingEvidence({ prs: [], cutoff: CUT, defaultBranch: "main" }, async () => [CUT]), "unproven");
});

test("#1777: a PARTIAL parent rewrite (M-A-B -> M-A-B', child M-A-B-C; cutoff A still in the PR) is unproven", async () => {
  const A = "a".repeat(40);
  const B2 = "b".repeat(40);
  const prs = [{ number: 5, base: "main", merged: true, open: false }];
  assertEquals(await bindLandingEvidence({ prs, cutoff: A, defaultBranch: "main" }, async () => [A, B2]), "unproven");
});

test("#1777: a tip match on an OLDER PR of a reused branch (newer revision rewritten back onto it) is unproven", async () => {
  const prs = [
    { number: 6, base: "main", merged: true, open: false }, // older revision whose tip is the cutoff
    { number: 9, base: "main", merged: true, open: false }, // newer revision, later rewritten
  ];
  const commits: Record<number, string[]> = { 6: [CUT], 9: ["9".repeat(40)] };
  assertEquals(await bindLandingEvidence({ prs, cutoff: CUT, defaultBranch: "main" }, async (n) => commits[n] ?? null), "unproven");
});

test("#1777: a parent that DROPPED its tail (M-A-B -> M-A, child M-A-B-C) is unproven when its commit evidence is withheld", async () => {
  // fetchPrCommitShas returns null for a force-pushed PR, so the tail-drop tip match never proves landing.
  const prs = [{ number: 5, base: "main", merged: true, open: false }];
  assertEquals(await bindLandingEvidence({ prs, cutoff: "a".repeat(40), defaultBranch: "main" }, async () => null), "unproven");
});

test("#1777: an intent recorded without the bound marker (legacy code) is reported unbound", () => {
  const row = (detail: string) => ({ id: 1, method: "base-guard", outcome: DEAD_END_INTENT, detail });
  assertEquals(pendingDeadEnd([row(JSON.stringify({ oldBase: "feat/x", cutoff: CUT }))])?.bound, false);
  assertEquals(pendingDeadEnd([row(encodeDeadEndIntent("feat/x", CUT))])?.bound, true);
  assertEquals(pendingDeadEnd([row(JSON.stringify({ oldBase: "feat/x", cutoff: "bad", bound: true }))])?.bound, false);
});

test("#1777: legacyResolvedUnbound flags only a non-escalated closure of an unbound intent", () => {
  const legacyIntent = { id: 1, method: "base-guard", outcome: DEAD_END_INTENT, detail: JSON.stringify({ oldBase: "feat/x", cutoff: "c".repeat(40) }) };
  const boundIntent = { id: 1, method: "base-guard", outcome: DEAD_END_INTENT, detail: encodeDeadEndIntent("feat/x", "c".repeat(40)) };
  const plain = { id: 2, method: "base-guard", outcome: DEAD_END_RESOLVED, detail: JSON.stringify({ oldBase: "feat/x" }) };
  const escalated = { id: 3, method: "base-guard", outcome: DEAD_END_RESOLVED, detail: JSON.stringify({ oldBase: "feat/x", escalated: true, jobKey: "9" }) };
  assertEquals(legacyResolvedUnbound([legacyIntent, plain]), "feat/x");
  assertEquals(legacyResolvedUnbound([legacyIntent, plain, escalated]), null);
  assertEquals(legacyResolvedUnbound([boundIntent, plain]), null);
  assertEquals(legacyResolvedUnbound([legacyIntent]), null);
});

test("escalatedHoldForJob #1777: the same job's escalated hold survives a head change on redelivery (full-length SHAs)", () => {
  const h1 = "a".repeat(40);
  const rows = [
    { id: 1, method: "base-guard", outcome: "dead-end-intent", detail: "feat/x" },
    { id: 2, method: "base-guard", outcome: "dead-end-resolved", detail: JSON.stringify({ oldBase: "feat/x", head: h1, escalated: true, jobKey: "42" }) },
  ];
  const yes = () => true;
  const no = () => false;
  assertEquals(escalatedHoldForJob(rows, yes), "feat/x"); // no escalation timestamp: fail closed, stay held
  const stamped = rows.map((r) => ({ ...r, at: "2026-01-01T00:00:00.000Z" }));
  assertEquals(escalatedHoldForJob(stamped, no), "feat/x");
  // Only a VERIFIED answer to the escalation releases it — a new job key alone does not (review r4998027594).
  assertEquals(escalatedHoldForJob(stamped, yes), null);
  let seen = "";
  let seenBase = "";
  escalatedHoldForJob(stamped, (at, base) => ((seen = at), (seenBase = base), false));
  assertEquals(seen, "2026-01-01T00:00:00.000Z");
  // The answer is bound to THIS recovery's escalation (its old base), not any later completion (review r4998222397).
  assertEquals(seenBase, "feat/x");
  assertEquals(escalatedHoldForJob(stamped, (_at, base) => base === "feat/other"), "feat/x");
});

test("#1777: a parent rewritten BEFORE its PR opened (M-A-B -> M-A, child PR open on M-A-B-C) is unproven via the child's base_ref_force_pushed", async () => {
  // The parent PR carries no force-push event (the rewrite predates it) and its commits end at A = the cutoff,
  // so only the child PR's own event history records the dropped B.
  const A = "a".repeat(40);
  const prs = [{ number: 5, base: "main", merged: true, open: false }];
  const bind = (rewritten: () => Promise<boolean | null>) =>
    bindLandingEvidence({ prs, cutoff: A, defaultBranch: "main" }, async () => [A], rewritten);
  assertEquals(await bind(async () => true), "unproven");
  assertEquals(await bind(async () => null), "unproven");
  assertEquals(await bind(async () => { throw new Error("x"); }), "unproven");
  assertEquals(await bind(async () => false), "landed");
});

test("escalationAckForJob #1777: only a later job at a repaired head acknowledges the escalation (full-length SHAs)", () => {
  const h1 = "a".repeat(40);
  const h2 = "b".repeat(40);
  const rows = [
    { id: 1, method: "base-guard", outcome: "dead-end-intent", detail: "feat/x" },
    { id: 2, method: "base-guard", outcome: "dead-end-resolved", detail: JSON.stringify({ oldBase: "feat/x", head: h1, escalated: true, jobKey: "42" }), at: "2026-01-01T00:00:00.000Z" },
    { id: 3, method: "base-guard", outcome: "blocked", detail: "held" },
  ];
  const yes = () => true;
  const no = () => false;
  assertEquals(escalationAckForJob(rows, "43", h2, yes), "feat/x");
  // A new job WITHOUT a verified answer (a head-move redelivery, an unattended adoption) is not an ack (review r4998027594).
  assertEquals(escalationAckForJob(rows, "43", h2, no), null);
  assertEquals(escalationAckForJob(rows, "42", h2, yes), null); // the escalating job's redelivery stays held
  assertEquals(escalationAckForJob(rows, "43", h1, yes), "feat/x"); // same-head reply is consumed too
  assertEquals(escalationAckForJob(rows, "43", "abc", yes), null); // non-SHA head fails closed
  const unstamped = rows.map(({ at: _at, ...r }) => r);
  assertEquals(escalationAckForJob(unstamped, "43", h2, yes), null); // no escalation timestamp: fail closed
  const acked = [...rows, { id: 4, method: "base-guard", outcome: "dead-end-resolved", detail: JSON.stringify({ oldBase: "feat/x", head: h2, acked: true, jobKey: "43" }) }];
  assertEquals(escalationAckForJob(acked, "44", "c".repeat(40), yes), null); // a later head change is not acked
});

test("pendingDeadEnd #1777: a same-head operator ack, then a push, reopens the recovery", () => {
  const h1 = "a".repeat(40);
  const h2 = "b".repeat(40);
  const rows = [
    { id: 100, method: "base-guard", outcome: "dead-end-intent", detail: "feat/x" },
    { id: 101, method: "base-guard", outcome: "dead-end-resolved", detail: JSON.stringify({ oldBase: "feat/x", head: h1, escalated: true, jobKey: "42" }) },
    { id: 102, method: "base-guard", outcome: "dead-end-resolved", detail: JSON.stringify({ oldBase: "feat/x", head: h1, acked: true, jobKey: "43" }) },
  ];
  assertEquals(escalationAckForJob(rows, "44", h2, () => true), null); // the ack is consumed; a push is not acked
  assertEquals(pendingDeadEnd(rows, "44", h2)?.oldBase, "feat/x");
});

test("pendingDeadEnd #1777: a headless legacy resolution keeps the intent, so a head change after the operator ack reopens recovery", () => {
  const h1 = "a".repeat(40);
  const h2 = "b".repeat(40);
  const rows = [
    { id: 1, method: "base-guard", outcome: "dead-end-intent", detail: "feat/x" },
    { id: 2, method: "base-guard", outcome: "dead-end-resolved", detail: JSON.stringify({ oldBase: "feat/x" }) },
    { id: 3, method: "base-guard", outcome: "dead-end-resolved", detail: JSON.stringify({ oldBase: "feat/x", head: h1, escalated: true, jobKey: "42" }) },
    { id: 4, method: "base-guard", outcome: "dead-end-resolved", detail: JSON.stringify({ oldBase: "feat/x", head: h1, acked: true, jobKey: "43" }) },
  ];
  assertEquals(pendingDeadEnd(rows, "44", h1), null);
  assertEquals(pendingDeadEnd(rows, "44", h2)?.oldBase, "feat/x");
});
