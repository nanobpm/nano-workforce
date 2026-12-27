// Red-first coverage for the implement-cell reconcile decision (issue #801) — the implement-stage twin
// of #796. The defect: an implement-step that returns NO machine-readable `status` but has an OPEN PR
// on its `feat/<task.id>` branch was dead-ended at a human escalation instead of adopting that PR and
// converging. These tests pin the canonical `ic_reconcile_gw` decision that reconciles from GitHub
// before escalating.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { HeadPr } from "./github.ts";
import { KEYLESS_OPENED_SUMMARY } from "./plan.ts";
import {
  commitsReferenceIssue,
  globallyUniqueIssueNumber,
  implementCellBranch,
  isKeylessOpened,
  reconcileBranches,
  pickAdoptablePr,
  classifyAdoptablePrs,
  reconcileImplement,
  retryNudgeFor,
  shouldReconcileImplement,
} from "./implementReconcile.ts";

const openPr = (number: number, base = "main"): HeadPr => ({
  number,
  url: `https://github.com/owner/repo/pull/${number}`,
  state: "open",
  baseRef: base,
});

// The non-adopt, non-retry tail every escalate/adopt assertion carries (issue #865 widened the result
// shape with the auto-retry fields; #865 review added `deliveryVerified`). Spread it into each expected
// object so the tests stay focused on the reconcile/pr decision. `deliveryVerified: false` is the
// fall-through default (no lookup ran / it threw / transport unavailable); the adopt and
// verified-absence cases override it to `true`.
const tail = { retry: false, retryNudge: null, retried: false, deliveryVerified: false, summary: null } as const;
// The tail for a SUCCESSFUL lookup: delivery state was confirmed (an adoptable PR, or a verified
// absence), so `deliveryVerified` is `true`.
const verified = { ...tail, deliveryVerified: true } as const;

test("implementCellBranch: the deterministic feat/<task.id> branch", () => {
  assertEquals(implementCellBranch("issue-796"), "feat/issue-796");
});

test("shouldReconcileImplement: blank or a claimed-completion (off-vocabulary) status reconciles; a recognised status or an answerable question does not", () => {
  assertEquals(shouldReconcileImplement(null), true);
  assertEquals(shouldReconcileImplement(undefined), true);
  assertEquals(shouldReconcileImplement("  "), true);
  // Off-vocabulary "claimed completion" (issue #865) — look for a delivered PR before escalating.
  assertEquals(shouldReconcileImplement("completed"), true);
  assertEquals(shouldReconcileImplement("done"), true);
  // Recognised statuses are the agent's own clean terminal / escalation — never auto-reconciled.
  assertEquals(shouldReconcileImplement("escalated"), false);
  // A KEYED `opened` is a clean terminal; a KEYLESS one (issue #1011) must reconcile.
  assertEquals(shouldReconcileImplement("opened", null, "owner/repo#1"), false);
  assertEquals(shouldReconcileImplement("opened"), true);
  assertEquals(shouldReconcileImplement("opened", null, "  "), true);
  assertEquals(shouldReconcileImplement("blocked"), false);
  assertEquals(shouldReconcileImplement("skipped"), false);
  // An off-vocabulary status carrying an answerable question is a GENUINE escalation — honour it.
  assertEquals(shouldReconcileImplement("completed", "Which API should I use?"), false);
});

test("pickAdoptablePr: the single OPEN PR wins; merged/closed are not adoptable", () => {
  assertEquals(pickAdoptablePr(null), null);
  assertEquals(pickAdoptablePr([]), null);
  assertEquals(pickAdoptablePr([{ ...openPr(1), state: "merged" }]), null);
  assertEquals(pickAdoptablePr([{ ...openPr(2), state: "closed" }, openPr(3)])?.number, 3);
});

test("pickAdoptablePr: a known baseBranch adopts only an open PR that targets it", () => {
  // Multiple open PRs from the same head branch to different bases — only the one matching the
  // run's pinned base is adoptable; a stale/wrong-base PR (even if first) is never adopted.
  const prs = [openPr(10, "old-epic-base"), openPr(11, "epic/feat-x")];
  assertEquals(pickAdoptablePr(prs, "epic/feat-x")?.number, 11);
  // No open PR targets the pinned base → nothing adoptable (escalate rather than converge the wrong PR).
  assertEquals(pickAdoptablePr([openPr(12, "some-other-base")], "epic/feat-x"), null);
  // Whitespace-only base is treated as "unknown" → first-open fallback.
  assertEquals(pickAdoptablePr([openPr(13, "main")], "  ")?.number, 13);
});

// The core defect reproduction: blank status + an open PR on the branch → adopt & converge, no escalation.
test("reconcileImplement: blank status + open PR on feat/<task.id> → adopt (status=opened, pr set)", async () => {
  const calls: Array<{ repo: string; branch: string }> = [];
  const lookup = async (repo: string, branch: string): Promise<HeadPr[]> => {
    calls.push({ repo, branch });
    return [openPr(800)];
  };
  const res = await reconcileImplement(
    { status: null, subjectKey: "nanobpm/nano-workforce#796", taskId: "issue-796" },
    lookup,
    "token",
  );
  assertEquals(res, { reconciled: true, status: "opened", pr: "nanobpm/nano-workforce#800", ...verified });
  assertEquals(calls, [{ repo: "nanobpm/nano-workforce", branch: "feat/issue-796" }]);
});

test("reconcileImplement: blank status but NO branch/PR → escalate (unchanged behaviour)", async () => {
  const res = await reconcileImplement(
    { status: null, subjectKey: "owner/repo#7", taskId: "issue-7" },
    async () => [],
    "token",
  );
  assertEquals(res, { reconciled: false, status: null, pr: null, ...verified });
});

test("reconcileImplement: a genuine escalation status is honoured, GitHub never consulted", async () => {
  let consulted = false;
  const res = await reconcileImplement(
    { status: "escalated", subjectKey: "owner/repo#7", taskId: "issue-7" },
    async () => {
      consulted = true;
      return [openPr(9)];
    },
    "token",
  );
  assertEquals(res, { reconciled: false, status: "escalated", pr: null, ...tail });
  assertEquals(consulted, false);
});

test("reconcileImplement: only merged/closed PRs on the branch → escalate (nothing in-flight to adopt)", async () => {
  const res = await reconcileImplement(
    { status: null, subjectKey: "owner/repo#7", taskId: "issue-7" },
    async () => [{ ...openPr(5), state: "merged" }],
    "token",
  );
  assertEquals(res.reconciled, false);
});

test("reconcileImplement: a lookup transport failure falls through to escalate (best-effort)", async () => {
  const res = await reconcileImplement(
    { status: null, subjectKey: "owner/repo#7", taskId: "issue-7" },
    async () => {
      throw new Error("github 502");
    },
    "token",
  );
  assertEquals(res, { reconciled: false, status: null, pr: null, ...tail });
});

test("reconcileImplement: an existing pr is carried through unchanged on fall-through (never wiped)", async () => {
  // A genuine escalation status → escalate; any pr already in scope must survive the re-emit.
  const escalated = await reconcileImplement(
    { status: "escalated", subjectKey: "owner/repo#7", taskId: "issue-7", pr: "owner/repo#42" },
    async () => [],
    "token",
  );
  assertEquals(escalated, { reconciled: false, status: "escalated", pr: "owner/repo#42", ...tail });

  // Blank status but no adoptable PR → escalate; an existing pr still survives.
  const noAdopt = await reconcileImplement(
    { status: null, subjectKey: "owner/repo#7", taskId: "issue-7", pr: "owner/repo#42" },
    async () => [],
    "token",
  );
  assertEquals(noAdopt, { reconciled: false, status: null, pr: "owner/repo#42", ...verified });
});

test("reconcileImplement: a successful adoption overwrites any existing pr with the adopted key", async () => {
  const res = await reconcileImplement(
    { status: null, subjectKey: "owner/repo#7", taskId: "issue-7", pr: "owner/repo#42" },
    async () => [openPr(99)],
    "token",
  );
  assertEquals(res, { reconciled: true, status: "opened", pr: "owner/repo#99", ...verified });
});

test("reconcileImplement: with a pinned baseBranch, only a PR targeting it is adopted", async () => {
  // The head branch carries two open PRs to different bases — adopt the one matching the run's base.
  const adopt = await reconcileImplement(
    { status: null, subjectKey: "owner/repo#7", taskId: "issue-7", baseBranch: "epic/feat-x" },
    async () => [openPr(50, "stale-base"), openPr(51, "epic/feat-x")],
    "token",
  );
  assertEquals(adopt, { reconciled: true, status: "opened", pr: "owner/repo#51", ...verified });

  // Only a wrong-base PR exists → escalate rather than converge the wrong branch. The lookup SUCCEEDED
  // and confirmed no PR targets the pinned base — a verified absence.
  const escalate = await reconcileImplement(
    { status: null, subjectKey: "owner/repo#7", taskId: "issue-7", baseBranch: "epic/feat-x", pr: "owner/repo#42" },
    async () => [openPr(52, "stale-base")],
    "token",
  );
  assertEquals(escalate, { reconciled: false, status: null, pr: "owner/repo#42", ...verified });
});

test("reconcileImplement: a missing taskId or unparseable subjectKey → escalate, no lookup", async () => {
  let consulted = false;
  const lookup = async (): Promise<HeadPr[]> => {
    consulted = true;
    return [openPr(1)];
  };
  assertEquals((await reconcileImplement({ status: null, subjectKey: "owner/repo#7", taskId: null }, lookup, "t")).reconciled, false);
  assertEquals((await reconcileImplement({ status: null, subjectKey: "not-a-key", taskId: "issue-7" }, lookup, "t")).reconciled, false);
  assertEquals(consulted, false);
});

// Issue #865 — a claimed-completion status (an off-vocabulary `completed`) is no longer dead-ended at a
// false "no result" escalation: it reconciles from GitHub (adopting a delivered PR), and when none
// exists it is auto-retried ONCE before escalating.
test("reconcileImplement: claimed-completion status + an open PR on the branch → adopt (status=opened)", async () => {
  const calls: Array<{ repo: string; branch: string }> = [];
  const res = await reconcileImplement(
    { status: "completed", subjectKey: "owner/repo#41", taskId: "issue-41" },
    async (repo, branch) => {
      calls.push({ repo, branch });
      return [openPr(900)];
    },
    "token",
  );
  assertEquals(res, { reconciled: true, status: "opened", pr: "owner/repo#900", retry: false, retryNudge: null, retried: false, deliveryVerified: true, summary: null });
  assertEquals(calls, [{ repo: "owner/repo", branch: "feat/issue-41" }]);
});

test("reconcileImplement: claimed-completion + NO PR + not yet retried → auto-retry once with a nudge", async () => {
  const res = await reconcileImplement(
    { status: "completed", subjectKey: "owner/repo#41", taskId: "issue-41" },
    async () => [],
    "token",
  );
  assertEquals(res.reconciled, false);
  assertEquals(res.retry, true);
  assertEquals(res.retried, true);
  assertEquals(res.status, "completed");
  assertEquals(typeof res.retryNudge === "string" && res.retryNudge.includes("completed"), true);
});

// Issue #865 review ("previously missed"): the retry nudge must not over-assert "pushed NO branch, so
// your work was discarded" — it also fires when an open PR merely targets the WRONG base (a verified
// absence ON THIS BASE), where the pushed work was NOT discarded. The nudge must describe the missing
// ADOPTABLE PR and tell the agent to recover pushed work / retarget an existing PR (feature.md resume
// guidance), not claim the work is gone.
test("retryNudgeFor: describes the missing ADOPTABLE PR and points at recovery/retarget, never a false 'work was discarded' (#865 review)", () => {
  const nudge = retryNudgeFor("completed");
  // It names the reported status.
  assertEquals(nudge.includes('"completed"'), true);
  // It does NOT over-assert that no branch was pushed / the work was discarded.
  assertEquals(nudge.includes("your work was discarded"), false);
  assertEquals(nudge.includes("pushed NO branch"), false);
  // It describes the missing adoptable PR (none adoptable on the run's base) and the recovery path:
  // recover an already-pushed branch / retarget an existing PR (consistent with feature.md resume).
  assertEquals(nudge.includes("no adoptable pull request"), true);
  assertEquals(/recover|retarget/i.test(nudge), true);
});

test("reconcileImplement: claimed-completion + NO PR but ALREADY retried → escalate (retry is bounded once)", async () => {
  const res = await reconcileImplement(
    { status: "completed", subjectKey: "owner/repo#41", taskId: "issue-41", retried: true },
    async () => [],
    "token",
  );
  assertEquals(res, { reconciled: false, status: "completed", pr: null, retry: false, retryNudge: null, retried: true, deliveryVerified: true, summary: null });
});

test("reconcileImplement: claimed-completion carrying an answerable question → escalate, no lookup, no retry", async () => {
  let consulted = false;
  const res = await reconcileImplement(
    { status: "completed", subjectKey: "owner/repo#41", taskId: "issue-41", question: "Which design?" },
    async () => {
      consulted = true;
      return [];
    },
    "token",
  );
  assertEquals(res, { reconciled: false, status: "completed", pr: null, retry: false, retryNudge: null, retried: false, deliveryVerified: false, summary: null });
  assertEquals(consulted, false);
});

test("reconcileImplement: a true no-result (blank status) with no PR escalates — it is NOT auto-retried", async () => {
  const res = await reconcileImplement(
    { status: null, subjectKey: "owner/repo#7", taskId: "issue-7" },
    async () => [],
    "token",
  );
  assertEquals(res.retry, false);
});

// Issue #865 review — a non-affirmative off-vocabulary status (a reported failure / input-required /
// unknown) is NOT a claimed completion: it is never reconciled/adopted as success, never auto-retried.
test("shouldReconcileImplement: a reported non-completion off-vocabulary status does NOT reconcile (#865 review)", () => {
  assertEquals(shouldReconcileImplement("failed"), false);
  assertEquals(shouldReconcileImplement("needs_input"), false);
  assertEquals(shouldReconcileImplement("error"), false);
});

test("reconcileImplement: a reported 'failed' status + a branch PR → escalate, NOT adopted as success (#865 review)", async () => {
  let consulted = false;
  const res = await reconcileImplement(
    { status: "failed", subjectKey: "owner/repo#7", taskId: "issue-7" },
    async () => {
      consulted = true;
      return [openPr(9)];
    },
    "token",
  );
  // The open branch PR is never adopted as a success for a reported failure; GitHub is never consulted.
  assertEquals(res, { reconciled: false, status: "failed", pr: null, ...tail });
  assertEquals(consulted, false);
});

// Issue #865 review — a failed/unavailable GitHub lookup does NOT establish that delivery is missing,
// so it must NEVER consume the one automatic retry. Only a SUCCESSFUL lookup confirming no adoptable PR
// may retry a claimed completion.
test("reconcileImplement: claimed-completion + a THROWN lookup → escalate, the retry is NOT consumed (#865 review)", async () => {
  const res = await reconcileImplement(
    { status: "completed", subjectKey: "owner/repo#41", taskId: "issue-41" },
    async () => {
      throw new Error("github 502");
    },
    "token",
  );
  // Escalate, retry untouched — the next pass can still retry/adopt once GitHub recovers. The lookup
  // THREW, so delivery is UNVERIFIED (deliveryVerified: false).
  assertEquals(res, { reconciled: false, status: "completed", pr: null, retry: false, retryNudge: null, retried: false, deliveryVerified: false, summary: null });
});

test("reconcileImplement: claimed-completion + a NULL listing (no transport) → escalate, the retry is NOT consumed (#865 review)", async () => {
  const res = await reconcileImplement(
    { status: "completed", subjectKey: "owner/repo#41", taskId: "issue-41" },
    async () => null,
    "token",
  );
  assertEquals(res, { reconciled: false, status: "completed", pr: null, retry: false, retryNudge: null, retried: false, deliveryVerified: false, summary: null });
});

test("reconcileImplement: a blank status + a NULL listing → escalate (unavailable transport, unchanged)", async () => {
  const res = await reconcileImplement(
    { status: null, subjectKey: "owner/repo#7", taskId: "issue-7", pr: "owner/repo#42" },
    async () => null,
    "token",
  );
  assertEquals(res, { reconciled: false, status: null, pr: "owner/repo#42", ...tail });
});

// ── Issue #1011: an `opened` result with no `pr` key ────────────────────────────────────────────────

test("isKeylessOpened: only `opened` with a blank/absent pr", () => {
  assertEquals(isKeylessOpened("opened", null), true);
  assertEquals(isKeylessOpened("opened", undefined), true);
  assertEquals(isKeylessOpened("opened", ""), true);
  assertEquals(isKeylessOpened("opened", "owner/repo#1"), false);
  assertEquals(isKeylessOpened("blocked", null), false);
  assertEquals(isKeylessOpened(null, null), false);
});

test("reconcileBranches: the reported branch first, then the deterministic fallback, de-duplicated", () => {
  assertEquals(reconcileBranches("t1", "feat/custom"), ["feat/custom", "feat/t1"]);
  assertEquals(reconcileBranches("t1", "feat/t1"), ["feat/t1"]);
  assertEquals(reconcileBranches("t1", null), ["feat/t1"]);
});

test("reconcileImplement: opened + no pr + an adoptable PR on feat/<task.id> → pr is set", async () => {
  const res = await reconcileImplement(
    { status: "opened", pr: null, subjectKey: "owner/repo#1011", taskId: "issue-1011", baseBranch: "main" },
    async () => [openPr(1010)],
    "t",
  );
  assertEquals(res, { reconciled: true, status: "opened", pr: "owner/repo#1010", ...verified });
});

test("reconcileImplement: opened + no pr looks up the REPORTED branch before the deterministic one", async () => {
  const calls: string[] = [];
  const res = await reconcileImplement(
    { status: "opened", subjectKey: "owner/repo#7", taskId: "t1", baseBranch: "main", branch: "feat/custom" },
    async (_repo, branch) => {
      calls.push(branch);
      return branch === "feat/custom" ? [openPr(225)] : [];
    },
    "t",
  );
  assertEquals(calls, ["feat/custom"]);
  assertEquals(res.pr, "owner/repo#225");
  assertEquals(res.reconciled, true);
});

test("reconcileImplement: opened + no pr falls back to feat/<task.id> when the reported branch has none", async () => {
  const calls: string[] = [];
  const res = await reconcileImplement(
    { status: "opened", subjectKey: "owner/repo#7", taskId: "t1", baseBranch: "main", branch: "feat/custom" },
    async (_repo, branch) => {
      calls.push(branch);
      return branch === "feat/t1" ? [openPr(226)] : [];
    },
    "t",
  );
  assertEquals(calls, ["feat/custom", "feat/t1"]);
  assertEquals(res.pr, "owner/repo#226");
});

test("reconcileImplement: opened + no pr + NO PR after its retry → escalates with evidence (verified absence)", async () => {
  // The first keyless `opened` with no PR is retried once (#1007); once that retry is spent it escalates.
  const res = await reconcileImplement(
    { status: "opened", subjectKey: "owner/repo#7", taskId: "t1", baseBranch: "epic/x", retried: true },
    async () => [openPr(5, "main")],
    "t",
  );
  assertEquals(res, {
    reconciled: false,
    status: "blocked",
    pr: null,
    ...verified,
    retried: true,
    summary: KEYLESS_OPENED_SUMMARY,
    evidence: "reported opened but no PR from feat/t1 into epic/x",
  });
});

// Issue #1011 review: the fail-closed `blocked` must carry keyless-`opened` PROVENANCE in its summary so an
// Abandon / SLA auto-abandon can't lose it — record-feature refuses blocked-delivery recovery for it and
// record-wave / the finalizer name it (the plan-fanout projection forwards only status/summary/pr/delta).
test("reconcileImplement: fail-closed keyless opened stamps the provenance marker on the summary (idempotent)", async () => {
  const base = { status: "opened", subjectKey: "owner/repo#7", taskId: "t1", baseBranch: "main" };
  const withSummary = await reconcileImplement({ ...base, summary: "did it" }, async () => [], "t");
  assertEquals(withSummary.summary, `${KEYLESS_OPENED_SUMMARY} — did it`);
  const restamped = await reconcileImplement({ ...base, summary: withSummary.summary }, async () => [], "t");
  assertEquals(restamped.summary, withSummary.summary);
  // A non-keyless result passes its summary through untouched.
  const blocked = await reconcileImplement({ ...base, status: "blocked", summary: "stuck" }, async () => [], "t");
  assertEquals(blocked.summary, "stuck");
});

// Issue #1011 review: an unreconciled keyless `opened` must never leave the cell with the SUCCESS status
// `opened` + `pr: null` — an Abandon / SLA auto-abandon would record it as delivered. Every
// non-reconciled variant fails closed to `blocked`.
test("reconcileImplement: unreconciled keyless opened always fails closed to blocked (every variant)", async () => {
  const base = { status: "opened", subjectKey: "owner/repo#7", taskId: "t1", baseBranch: "main" };
  const thrown = await reconcileImplement(base, async () => {
    throw new Error("down");
  }, "t");
  assertEquals(thrown.status, "blocked");
  assertEquals(thrown.evidence, "reported opened but its PR could not be looked up on GitHub");
  const nullListing = await reconcileImplement(base, async () => null, "t");
  assertEquals(nullListing.status, "blocked");
  const noTask = await reconcileImplement({ ...base, taskId: "" }, async () => [openPr(1)], "t");
  assertEquals(noTask.status, "blocked");
  const question = await reconcileImplement({ ...base, question: "Which base should I target?" }, async () => [openPr(1)], "t");
  assertEquals(question.status, "blocked");
  assertEquals(question.reconciled, false);
});

test("pickAdoptablePr / classifyAdoptablePrs: two matching open PRs are AMBIGUOUS, never first-wins", () => {
  const prs = [openPr(1), openPr(2)];
  assertEquals(pickAdoptablePr(prs, "main"), null);
  assertEquals(classifyAdoptablePrs(prs, "main").kind, "ambiguous");
  assertEquals(classifyAdoptablePrs([openPr(1), openPr(2, "other")], "main").kind, "one");
});

test("reconcileImplement: two open PRs on the branch into base → escalates with ambiguity evidence", async () => {
  const keyless = await reconcileImplement(
    { status: "opened", subjectKey: "owner/repo#7", taskId: "t1", baseBranch: "main" },
    async () => [openPr(3), openPr(4)],
    "t",
  );
  assertEquals(keyless.reconciled, false);
  assertEquals(keyless.status, "blocked");
  assertEquals(keyless.pr, null);
  assertEquals(keyless.evidence, "reported opened but ambiguous: 2 open PRs (#3, #4) from feat/t1 into main");
  const noResult = await reconcileImplement(
    { status: null, subjectKey: "owner/repo#7", taskId: "t1", baseBranch: "main" },
    async () => [openPr(3), openPr(4)],
    "t",
  );
  assertEquals(noResult.reconciled, false);
  assertEquals(noResult.retry, false);
  assertEquals(noResult.evidence, "ambiguous: 2 open PRs (#3, #4) from feat/t1 into main");
});

test("reconcileImplement: opened + pr set is unchanged (no lookup)", async () => {
  let called = false;
  const res = await reconcileImplement(
    { status: "opened", pr: "owner/repo#9", subjectKey: "owner/repo#7", taskId: "t1" },
    async () => {
      called = true;
      return [];
    },
    "t",
  );
  assertEquals(called, false);
  assertEquals(res, { reconciled: false, status: "opened", pr: "owner/repo#9", ...tail });
});

// Issue #1007 (Related): a wave-1 slice whose agent opened the PR itself was recorded as
// `status: opened, pr: null`, so it was never converged and its dependants were never dispatched.
// A KEYLESS `opened` must resolve the PR from the deterministic slice branch.
test("shouldReconcileImplement: a keyless 'opened' reconciles; an 'opened' carrying a PR key does not (#1007)", () => {
  assertEquals(shouldReconcileImplement("opened", null, null), true);
  assertEquals(shouldReconcileImplement("opened", null, "  "), true);
  assertEquals(shouldReconcileImplement("opened", null, "owner/repo#5"), false);
});

test("reconcileImplement: keyless 'opened' + an open PR on feat/<task.id> → adopt that PR (#1007)", async () => {
  const res = await reconcileImplement(
    { status: "opened", pr: null, subjectKey: "owner/repo#1", taskId: "t1", baseBranch: "main" },
    async () => [openPr(225)],
    "token",
  );
  assertEquals(res, { reconciled: true, status: "opened", pr: "owner/repo#225", ...verified });
});

test("reconcileImplement: keyless 'opened' + NO PR → auto-retry once, like a claimed completion (#1007)", async () => {
  const res = await reconcileImplement(
    { status: "opened", pr: null, subjectKey: "owner/repo#1", taskId: "t1" },
    async () => [],
    "token",
  );
  assertEquals(res.reconciled, false);
  assertEquals(res.retry, true);
  assertEquals(res.retried, true);
});

// Issue #1138: recovery must not repeat implementation work that is already on the remote.
type Created = { number: number; url: string };
function deliverIo(
  aheadBy: number | null,
  created: Created | null = { number: 900, url: "u" },
  opts: { head?: string | null | "throw"; compareThrows?: boolean; createThrows?: boolean; messages?: string[] } = {},
) {
  const commitMessages = opts.messages ?? ["feat: work (#2186)", "fix: more\n\nRefs #5"];
  const creates: Array<{ head: string; base: string; title: string; draft: boolean }> = [];
  // Default: the branch exists unless the comparison models "absent" (aheadBy === null).
  const head = "head" in opts ? opts.head : aheadBy === null ? null : "sha1";
  return {
    creates,
    io: {
      branch: async () => {
        if (head === "throw") throw new Error("github 502");
        return head ?? null;
      },
      compare: async () => {
        if (opts.compareThrows) throw new Error("github 502");
        return aheadBy === null ? null : { status: "ahead" as const, aheadBy, behindBy: 0, commitMessages };
      },
      createPr: async (_r: string, head: string, base: string, title: string, _b: string, draft: boolean) => {
        creates.push({ head, base, title, draft });
        if (opts.createThrows) throw new Error("github 502");
        return created;
      },
    },
  };
}

test("reconcileImplement (#1138): pushed branch with NO PR and no result → opens a draft PR and adopts it", async () => {
  const d = deliverIo(3);
  const res = await reconcileImplement(
    { status: null, subjectKey: "nanobpm/nano-bpm#2186", taskId: "issue-2186", baseBranch: "main" },
    async () => [],
    "token",
    d.io,
  );
  assertEquals(res, { reconciled: true, status: "opened", pr: "nanobpm/nano-bpm#900", ...verified });
  assertEquals(d.creates.length, 1);
  assertEquals(d.creates[0].head, "feat/issue-2186");
  assertEquals(d.creates[0].base, "main");
  assertEquals(d.creates[0].draft, true);
});

test("reconcileImplement (#1138): crash mid-implementation after a push (claimed completion) → adopt the branch, NOT an auto-retry", async () => {
  const d = deliverIo(1);
  const res = await reconcileImplement(
    { status: "completed", subjectKey: "owner/repo#5", taskId: "issue-5", baseBranch: "main" },
    async () => [],
    "token",
    d.io,
  );
  assertEquals(res.reconciled, true);
  assertEquals(res.retry, false);
  assertEquals(res.pr, "owner/repo#900");
});

test("reconcileImplement (#1138): a branch with nothing over base (or absent) still retries/escalates; no PR is opened", async () => {
  const empty = deliverIo(0);
  const r1 = await reconcileImplement({ status: "completed", subjectKey: "owner/repo#5", taskId: "issue-5", baseBranch: "main" }, async () => [], "t", empty.io);
  assertEquals(r1.retry, true);
  const absent = deliverIo(null);
  const r2 = await reconcileImplement({ status: null, subjectKey: "owner/repo#5", taskId: "issue-5", baseBranch: "main" }, async () => [], "t", absent.io);
  assertEquals(r2, { reconciled: false, status: null, pr: null, ...verified });
  assertEquals(empty.creates.length + absent.creates.length, 0);
});

test("reconcileImplement (#1138): an open PR on ANOTHER base does not block recovery — the pushed branch delivers onto the run's base", async () => {
  const d = deliverIo(4);
  const res = await reconcileImplement(
    { status: "completed", subjectKey: "owner/repo#5", taskId: "issue-5", baseBranch: "main" },
    async () => [openPr(77, "old-base")],
    "token",
    d.io,
  );
  assertEquals(res.reconciled, true);
  assertEquals(res.retry, false);
  assertEquals(res.pr, "owner/repo#900");
  assertEquals(d.creates.map((c) => c.base), ["main"]);
});

test("reconcileImplement (#1138): a re-run adopts the PR an earlier recovery opened (idempotent, no second create)", async () => {
  const d = deliverIo(4);
  const res = await reconcileImplement(
    { status: null, subjectKey: "owner/repo#5", taskId: "issue-5", baseBranch: "main" },
    async () => [openPr(900, "main")],
    "token",
    d.io,
  );
  assertEquals(res.pr, "owner/repo#900");
  assertEquals(d.creates.length, 0);
});

// #1142 review: an UNKNOWN delivery state (branch/compare read failed, or the branch is ahead but the
// PR create failed or its response was lost) must never be treated as confirmed absence — no
// auto-retry (that would redispatch work already on the remote), escalate unverified instead.
for (const [name, d] of [
  ["branch read throws", () => deliverIo(2, undefined, { head: "throw" })],
  ["compare throws", () => deliverIo(2, undefined, { compareThrows: true })],
  ["compare unavailable (null) on an existing branch", () => deliverIo(null, undefined, { head: "sha1" })],
  ["create throws on an ahead branch", () => deliverIo(2, undefined, { createThrows: true })],
  ["create returns no PR (lost response) on an ahead branch", () => deliverIo(2, null)],
] as const) {
  for (const status of ["completed", "opened"]) {
    test(`reconcileImplement (#1142): ${name} → escalate unverified, NO retry (status ${status})`, async () => {
      const res = await reconcileImplement(
        { status, subjectKey: "owner/repo#5", taskId: "issue-5", baseBranch: "main" },
        async () => [],
        "t",
        d().io,
      );
      assertEquals(res.retry, false);
      assertEquals(res.retried, false);
      assertEquals(res.reconciled, false);
      assertEquals(res.deliveryVerified, false);
    });
  }
}

test("reconcileImplement (#1142): a branch that was never pushed is CONFIRMED absent → the one auto-retry still fires", async () => {
  const d = deliverIo(2, undefined, { head: null });
  const res = await reconcileImplement({ status: "completed", subjectKey: "owner/repo#5", taskId: "issue-5", baseBranch: "main" }, async () => [], "t", d.io);
  assertEquals(res.retry, true);
  assertEquals(res.deliveryVerified, true);
  assertEquals(d.creates.length, 0);
});

test("reconcileImplement (#1142): delivery I/O wired but NO base → escalate unverified, never auto-retry", async () => {
  const d = deliverIo(2);
  const res = await reconcileImplement({ status: "completed", subjectKey: "owner/repo#5", taskId: "issue-5" }, async () => [], "t", d.io);
  assertEquals(res.retry, false);
  assertEquals(res.deliveryVerified, false);
  assertEquals(d.creates.length, 0);
});

test("reconcileImplement (#1142): an unknown create on the REPORTED branch stops recovery — no PR from the fallback", async () => {
  const creates: string[] = [];
  const res = await reconcileImplement(
    { status: "completed", subjectKey: "owner/repo#5", taskId: "issue-5", baseBranch: "main", branch: "feat/custom" },
    async () => [],
    "t",
    {
      branch: async () => "sha1",
      compare: async () => ({ status: "ahead" as const, aheadBy: 2, behindBy: 0 }),
      createPr: async (_r: string, head: string) => {
        creates.push(head);
        if (head === "feat/custom") throw new Error("lost response");
        return { number: 901, url: "u" };
      },
    },
  );
  assertEquals(res.reconciled, false);
  assertEquals(res.retry, false);
  assertEquals(res.deliveryVerified, false);
  // A pushed NON-deterministic branch has unverifiable ownership: escalate before any create.
  assertEquals(creates, []);
});

test("reconcileImplement (#1142): an unknown branch read on the REPORTED branch stops recovery before the fallback", async () => {
  const reads: string[] = [];
  const res = await reconcileImplement(
    { status: "completed", subjectKey: "owner/repo#5", taskId: "issue-5", baseBranch: "main", branch: "feat/custom" },
    async () => [],
    "t",
    {
      branch: async (_r: string, b: string) => {
        reads.push(b);
        throw new Error("502");
      },
      compare: async () => ({ status: "ahead" as const, aheadBy: 2, behindBy: 0 }),
      createPr: async () => ({ number: 901, url: "u" }),
    },
  );
  assertEquals(res.retry, false);
  assertEquals(reads, ["feat/custom"]);
});

// #1142 escalation answer (B): auto-open only the deterministic branch of a globally-unique
// `issue-<N>` id whose commits reference `#<N>`; anything else escalates unverified.
test("reconcileImplement (#1142): a plan-local id (t1) with a pushed ahead branch escalates unverified — no PR opened", async () => {
  const d = deliverIo(2, undefined, { messages: ["feat: t1 work (#7)"] });
  const res = await reconcileImplement({ status: "completed", subjectKey: "owner/repo#7", taskId: "t1", baseBranch: "main" }, async () => [], "t", d.io);
  assertEquals(res.reconciled, false);
  assertEquals(res.retry, false);
  assertEquals(res.deliveryVerified, false);
  assertEquals(d.creates.length, 0);
});

test("reconcileImplement (#1142): issue-N branch whose commits reference #N auto-opens", async () => {
  const d = deliverIo(2, undefined, { messages: ["feat: thing\n\nCloses #77"] });
  const res = await reconcileImplement({ status: null, subjectKey: "owner/repo#77", taskId: "issue-77", baseBranch: "main" }, async () => [], "t", d.io);
  assertEquals(res.pr, "owner/repo#900");
  assertEquals(d.creates.map((c) => c.head), ["feat/issue-77"]);
});

for (const [name, messages] of [
  ["commits reference no issue", ["feat: unrelated"]],
  ["commits reference only a longer number (#770)", ["feat: x (#770)"]],
  ["compare lists no commits", undefined],
] as const) {
  test(`reconcileImplement (#1142): issue-N branch whose ${name} escalates unverified`, async () => {
    const d = deliverIo(2);
    const io = { ...d.io, compare: async () => ({ status: "ahead" as const, aheadBy: 2, behindBy: 0, commitMessages: messages }) };
    const res = await reconcileImplement({ status: "completed", subjectKey: "owner/repo#77", taskId: "issue-77", baseBranch: "main" }, async () => [], "t", io);
    assertEquals(res.reconciled, false);
    assertEquals(res.retry, false);
    assertEquals(res.deliveryVerified, false);
    assertEquals(d.creates.length, 0);
  });
}

test("globallyUniqueIssueNumber / commitsReferenceIssue", () => {
  assertEquals(globallyUniqueIssueNumber("issue-12"), 12);
  assertEquals(globallyUniqueIssueNumber("t1"), null);
  assertEquals(globallyUniqueIssueNumber("issue-0"), null);
  assertEquals(globallyUniqueIssueNumber("issue-12a"), null);
  assertEquals(commitsReferenceIssue(["x #12"], 12, "owner/repo"), true);
  assertEquals(commitsReferenceIssue(["x #123"], 12, "owner/repo"), false);
  assertEquals(commitsReferenceIssue(undefined, 12, "owner/repo"), false);
});

test("commitsReferenceIssue (#1143): ownership evidence is keyed by owner/repo + issue, never a same-numbered issue elsewhere", () => {
  assertEquals(commitsReferenceIssue(["fix: thing (other/repo#12)"], 12, "owner/repo"), false);
  assertEquals(commitsReferenceIssue(["Closes other-org/repo#12"], 12, "owner/repo"), false);
  assertEquals(commitsReferenceIssue(["Closes owner/repo#12"], 12, "owner/repo"), true);
  assertEquals(commitsReferenceIssue(["Closes Owner/Repo#12"], 12, "owner/repo"), true);
  assertEquals(commitsReferenceIssue(["other/repo#12 and also #12"], 12, "owner/repo"), true);
  assertEquals(commitsReferenceIssue(["see https://x/other/repo#12"], 12, "owner/repo"), false);
  // URL spans are never issue references, even in a query string (bare or qualified).
  assertEquals(commitsReferenceIssue(["see https://example.com/?q=#12"], 12, "owner/repo"), false);
  assertEquals(commitsReferenceIssue(["see https://example.com/search?q=owner/repo#12"], 12, "owner/repo"), false);
  assertEquals(commitsReferenceIssue(["see <http://example.com/x=#12>"], 12, "owner/repo"), false);
  assertEquals(commitsReferenceIssue(["see https://example.com/?q=1 then fixes #12"], 12, "owner/repo"), true);
});

test("reconcileImplement (#1143): a branch whose commits only reference ANOTHER repo's #N is not adopted", async () => {
  const d = deliverIo(2, { number: 900, url: "u" }, { messages: ["feat: work (other/repo#2186)"] });
  const res = await reconcileImplement(
    { status: null, subjectKey: "nanobpm/nano-bpm#2186", taskId: "issue-2186", baseBranch: "main" },
    async () => [],
    "t",
    d.io,
  );
  assertEquals(res.reconciled, false);
  assertEquals(d.creates.length, 0);
});

test("reconcileImplement (#1143): an epic child's recovered PR is attributed to the CHILD's own issue, not the epic", async () => {
  const bodies: string[] = [];
  const d = deliverIo(2, { number: 900, url: "u" }, { messages: ["feat: child work (#55)"] });
  const io = {
    ...d.io,
    createPr: async (r: string, h: string, b: string, title: string, body: string, draft: boolean) => {
      bodies.push(body);
      return d.io.createPr(r, h, b, title, body, draft);
    },
  };
  const res = await reconcileImplement(
    { status: null, subjectKey: "owner/repo#7", taskId: "issue-55", baseBranch: "epic/x" },
    async () => [],
    "t",
    io,
  );
  assertEquals(res.reconciled, true);
  assertEquals(d.creates[0].title, "feat: owner/repo#55 issue-55 (recovered delivery)");
  assertEquals(bodies[0].split("\n").slice(0, 2), ["Refs owner/repo#55", "Part of owner/repo#7"]);
});

// Issue #1198: a plan-local id (t1) slice is auto-opened ONLY with verified per-run ownership — the
// remote branch head is exactly the SHA the supervisor reported pushing for THIS run.
test("reconcileImplement (#1198): plan-local id whose remote head IS this run's supervisor-pushed head → opens a draft PR", async () => {
  const bodies: string[] = [];
  const d = deliverIo(2, undefined, { head: "abc123", messages: ["feat: t1 work"] });
  const io = {
    ...d.io,
    createPr: async (r: string, h: string, b: string, title: string, body: string, draft: boolean) => {
      bodies.push(body);
      return d.io.createPr(r, h, b, title, body, draft);
    },
  };
  const res = await reconcileImplement(
    { status: "opened", pr: null, subjectKey: "owner/repo#7", taskId: "t1", baseBranch: "epic/x", pushedHead: "ABC123", branchAbsentAtStart: true },
    async () => [],
    "t",
    io,
  );
  assertEquals(res.reconciled, true);
  assertEquals(res.status, "opened");
  assertEquals(res.pr, "owner/repo#900");
  assertEquals(d.creates, [{ head: "feat/t1", base: "epic/x", title: "feat: owner/repo#7 t1 (recovered delivery)", draft: true }]);
  assertEquals(bodies[0].split("\n")[0], "Refs owner/repo#7");
  assertEquals(bodies[0].includes("Part of"), false);
});

for (const [name, pushedHead, branch] of [
  ["no supervisor-reported head", undefined, undefined],
  ["a blank reported head", "  ", undefined],
  ["a remote head that differs from this run's push (another plan's leftover)", "def456", undefined],
  ["a matching head on a NON-deterministic reported branch", "abc123", "feat/custom"],
] as const) {
  test(`reconcileImplement (#1198): plan-local id with ${name} escalates unverified — no PR opened`, async () => {
    const d = deliverIo(2, undefined, { head: "abc123" });
    const res = await reconcileImplement(
      { status: "completed", subjectKey: "owner/repo#7", taskId: "t1", baseBranch: "main", pushedHead, branch, branchAbsentAtStart: true },
      async () => [],
      "t",
      d.io,
    );
    assertEquals(res.reconciled, false);
    assertEquals(res.retry, false);
    assertEquals(res.deliveryVerified, false);
    assertEquals(d.creates.length, 0);
  });
}

test("reconcileImplement (#1198): plan-local id with a verified push but nothing over base → confirmed absent, retry", async () => {
  const d = deliverIo(0, undefined, { head: "abc123" });
  const res = await reconcileImplement(
    { status: "completed", subjectKey: "owner/repo#7", taskId: "t1", baseBranch: "main", pushedHead: "abc123", branchAbsentAtStart: true },
    async () => [],
    "t",
    d.io,
  );
  assertEquals(res.retry, true);
  assertEquals(d.creates.length, 0);
});

test("reconcileImplement (#1198 review): plan-local branch that MOVES between the ownership check and PR creation escalates unverified", async () => {
  const d = deliverIo(2, undefined, { head: "abc123" });
  let reads = 0;
  const io = {
    ...d.io,
    // First read (ownership check) sees this run's push; the post-create re-read sees another run's head.
    branch: async (r: string, b: string, t: string) => (++reads === 1 ? d.io.branch(r, b, t) : "def456"),
  };
  const res = await reconcileImplement(
    { status: "completed", subjectKey: "owner/repo#7", taskId: "t1", baseBranch: "main", pushedHead: "abc123", branchAbsentAtStart: true },
    async () => [],
    "t",
    io,
  );
  assertEquals(res.reconciled, false);
  assertEquals(res.retry, false);
  assertEquals(res.deliveryVerified, false);
});

test("reconcileImplement (#1198 review): plan-local post-create head re-read failing escalates unverified", async () => {
  const d = deliverIo(2, undefined, { head: "abc123" });
  let reads = 0;
  const io = {
    ...d.io,
    branch: async (r: string, b: string, t: string) => {
      if (++reads === 1) return d.io.branch(r, b, t);
      throw new Error("boom");
    },
  };
  const res = await reconcileImplement(
    { status: "completed", subjectKey: "owner/repo#7", taskId: "t1", baseBranch: "main", pushedHead: "abc123", branchAbsentAtStart: true },
    async () => [],
    "t",
    io,
  );
  assertEquals(res.reconciled, false);
  assertEquals(res.deliveryVerified, false);
});

for (const [name, head] of [
  ["another run's head", "def456"],
  ["no head (branch deleted)", null],
] as const) {
  test(`reconcileImplement (#1198 review): plan-local open PR on feat/t1 whose branch carries ${name} is NOT adopted`, async () => {
    const d = deliverIo(2, undefined, { head: "abc123" });
    const io = { ...d.io, branch: async () => head };
    const res = await reconcileImplement(
      { status: "completed", subjectKey: "owner/repo#7", taskId: "t1", baseBranch: "main", pushedHead: "abc123", branchAbsentAtStart: true },
      async () => [{ number: 901, url: "u", state: "open", baseRef: "main" }],
      "t",
      io,
    );
    assertEquals(res.reconciled, false);
    assertEquals(res.deliveryVerified, false);
    assertEquals(d.creates.length, 0);
  });
}

// #1198 review: missing ownership proof (no run-authored head, e.g. a re-push with `commits: []`) must
// fail ownership validation for an EXISTING plan-local PR too — never adopt it as delivery-verified.
for (const [name, pushedHead] of [
  ["no run-authored head", undefined],
  ["a blank run-authored head", "  "],
  ["a null run-authored head", null],
] as const) {
  test(`reconcileImplement (#1198 review): plan-local open PR on feat/t1 with ${name} is NOT adopted`, async () => {
    const d = deliverIo(2, undefined, { head: "abc123" });
    const res = await reconcileImplement(
      { status: "completed", subjectKey: "owner/repo#7", taskId: "t1", baseBranch: "main", pushedHead, branchAbsentAtStart: true },
      async () => [{ number: 901, url: "u", state: "open", baseRef: "main" }],
      "t",
      d.io,
    );
    assertEquals(res.reconciled, false);
    assertEquals(res.deliveryVerified, false);
    assertEquals(d.creates.length, 0);
  });
}

test("reconcileImplement (#1198 review): plan-local open PR on feat/t1 whose head IS this run's push is adopted", async () => {
  const d = deliverIo(2, undefined, { head: "abc123" });
  const res = await reconcileImplement(
    { status: "completed", subjectKey: "owner/repo#7", taskId: "t1", baseBranch: "main", pushedHead: "abc123", branchAbsentAtStart: true },
    async () => [{ number: 901, url: "u", state: "open", baseRef: "main" }],
    "t",
    d.io,
  );
  assertEquals(res.reconciled, true);
  assertEquals(res.pr, "owner/repo#901");
});

// #1198 review: the head check must read the branch the adopted PR was FOUND on, not the deterministic one —
// and a reported branch OTHER than the probed `feat/<task.id>` is never owned: the slice-start absence
// marker proves nothing about it, so even this run's push on top of it must not adopt its PR.
for (const [name, heads, want] of [
  ["reported branch carries this run's push but was never absence-probed", { "feat/custom": "abc123", "feat/t1": "old999" }, false],
  ["feat/t1 matches but the reported branch's PR carries another head", { "feat/custom": "def456", "feat/t1": "abc123" }, false],
] as const) {
  test(`reconcileImplement (#1198 review): adopting a PR on the reported branch verifies THAT branch — ${name}`, async () => {
    const d = deliverIo(2, undefined, { head: "abc123" });
    const headsByBranch: Record<string, string> = heads;
    const io = { ...d.io, branch: async (_r: string, b: string) => headsByBranch[b] ?? null };
    const res = await reconcileImplement(
      { status: "completed", subjectKey: "owner/repo#7", taskId: "t1", baseBranch: "main", pushedHead: "abc123", branch: "feat/custom", branchAbsentAtStart: true },
      async (_r: string, b: string) => (b === "feat/custom" ? [{ number: 902, url: "u", state: "open", baseRef: "main" }] : []),
      "t",
      io,
    );
    assertEquals(res.reconciled, want);
    if (want) assertEquals(res.pr, "owner/repo#902");
    assertEquals(d.creates.length, 0);
  });
}

// #1198 decision (fail closed): plan-local ownership ALSO requires proof this run CREATED the branch —
// it was confirmed absent at slice start. A leftover branch with prior commits, on top of which this run
// pushed its own head, is foreign: never opened, never adopted.
for (const [name, branchAbsentAtStart] of [
  ["a leftover branch that EXISTED at slice start", false],
  ["no recorded slice-start absence", undefined],
  ["a non-boolean absence marker", "true"],
] as const) {
  test(`reconcileImplement (#1198): ${name} (prior commits + this run's push on top) is NOT opened`, async () => {
    const d = deliverIo(5, undefined, { head: "abc123", messages: ["feat: other plan t1", "feat: this run"] });
    const res = await reconcileImplement(
      { status: "completed", subjectKey: "owner/repo#7", taskId: "t1", baseBranch: "main", pushedHead: "abc123", branchAbsentAtStart },
      async () => [],
      "t",
      d.io,
    );
    assertEquals(res.reconciled, false);
    assertEquals(res.retry, false);
    assertEquals(res.deliveryVerified, false);
    assertEquals(d.creates.length, 0);
  });
  test(`reconcileImplement (#1198): open PR on ${name} is NOT adopted even at this run's head`, async () => {
    const d = deliverIo(5, undefined, { head: "abc123" });
    const res = await reconcileImplement(
      { status: "completed", subjectKey: "owner/repo#7", taskId: "t1", baseBranch: "main", pushedHead: "abc123", branchAbsentAtStart },
      async () => [{ number: 901, url: "u", state: "open", baseRef: "main" }],
      "t",
      d.io,
    );
    assertEquals(res.reconciled, false);
    assertEquals(res.deliveryVerified, false);
  });
}
