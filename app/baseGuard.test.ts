// Unit tests for the dead-end-base guard decision (#60).
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import {
  advanceDeadEnd,
  type BaseTarget,
  classifyBaseGuard,
  DEAD_END_INTENT,
  DEAD_END_REPLAY,
  DEAD_END_REPLAY_MAX,
  DEAD_END_RESOLVED,
  isDeadEndBase,
  landedElsewhereQuestion,
  oldBaseIsAncestor,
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

const ARGS = { repo: "o/r", prNumber: 1, oldBase: "feat/x", defaultBranch: "main", prBase: "feat/x", head: "h1", dispatches: 0 };
/** `def` = compare(main...feat/x) verdict; `head` = compare(feat/x...h1) verdict. */
const deps = (def: string | null, head: string | null = "ahead", retarget: () => Promise<"updated" | null> = async () => "updated") => {
  const calls: string[] = [];
  return {
    calls,
    retarget: async () => {
      calls.push("retarget");
      return retarget();
    },
    compare: async (_r: string, base: string) => {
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
    assertEquals(/git rebase --onto nano-base\/main nano-base\/feat\/x/.test(brief), true);
    assertEquals(/git fetch nano-base main feat\/x/.test(brief), true);
    assertEquals(/https:\/\/github\.com\/o\/r\.git/.test(brief), true);
    assertEquals(/origin\/(main|feat)/.test(brief), false);
  }
});

test("#899: a resumed fix (PR already on the default branch) still replays until the head drops the old base", async () => {
  const d = deps("diverged", "ahead");
  assertEquals((await advanceDeadEnd({ ...ARGS, prBase: "main" }, d)).kind, "replay");
  assertEquals(d.calls, []); // no second retarget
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
  assertEquals(pendingDeadEnd([row(1, DEAD_END_INTENT)]), { oldBase: "feat/x", dispatches: 0 });
  assertEquals(pendingDeadEnd([row(1, DEAD_END_INTENT), row(2, DEAD_END_REPLAY), row(3, "blocked"), row(4, DEAD_END_REPLAY)]), { oldBase: "feat/x", dispatches: 2 });
  assertEquals(pendingDeadEnd([row(1, DEAD_END_INTENT), row(2, DEAD_END_RESOLVED)]), null);
  assertEquals(pendingDeadEnd([{ id: 1, method: "queue", outcome: DEAD_END_INTENT, detail: "x" }]), null);
});

test("#899: a base merged into a non-default branch is a dead end, but never auto-retargeted", () => {
  assertEquals(isDeadEndBase(t("feat/b", "main", "landed-elsewhere")), true);
  assertEquals(/not into 'main'/.test(landedElsewhereQuestion("o/r", 1, "feat/b", "main")), true);
});
