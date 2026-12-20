// Unit tests for the dead-end-base guard decision (#60).
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { type BaseTarget, classifyBaseGuard, isDeadEndBase, oldBaseIsAncestor, resolveDeadEndBase } from "./baseGuard.ts";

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

// Issue #899: resolving a dead end retargets it and decides whether the PR's commits need a replay.

const G = { base: "feat/x", defaultBranch: "main" };
const deps = (status: string | null, retarget: () => Promise<"updated" | null> = async () => "updated") => ({
  retarget,
  compare: async () => (status === null ? null : { status }),
});

test("#899: a base landed via merge commit (ancestor of default) needs no replay", async () => {
  assertEquals(await resolveDeadEndBase("o/r", 1, G, deps("behind")), { kind: "retargeted", rebase: false, brief: null });
  assertEquals(oldBaseIsAncestor({ status: "identical" }), true);
});

test("#899: a squash-merged base (diverged) or an unknown verdict replays with rebase --onto", async () => {
  for (const s of ["diverged", "ahead", null]) {
    const r = await resolveDeadEndBase("o/r", 1, G, deps(s));
    assertEquals(r.kind === "retargeted" && r.rebase, true);
    assertEquals(r.kind === "retargeted" && /git rebase --onto origin\/main origin\/feat\/x/.test(r.brief ?? ""), true);
  }
});

test("#899: a failed or transport-less retarget yields the dead-end question", async () => {
  const thrown = await resolveDeadEndBase("o/r", 1, G, deps("diverged", async () => { throw new Error("boom"); }));
  assertEquals(thrown.kind === "failed" && thrown.question.startsWith("Dead-end base:"), true);
  const none = await resolveDeadEndBase("o/r", 1, G, deps("diverged", async () => null));
  assertEquals(none.kind === "failed" && /no GitHub transport/.test(none.question), true);
});
