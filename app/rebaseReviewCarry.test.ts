import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { PrState } from "./github.ts";
import { DEFAULT_MERGE_PROTOCOL, type MergeProtocol } from "./mergeProtocol.ts";
import { headCiGreen, isRebaseDecisionComment, rebaseCarriedComment, rebaseDecisionHeadline, rebaseDecisionMarker, rebaseReviewDecision, rebaseScopedComment, recordRebaseDecision, reviewVerdictClean } from "./rebaseReviewCarry.ts";

const A = "aaaaaaa111111111111111111111111111111111";
const B = "bbbbbbb222222222222222222222222222222222";
const same = new Map([["a.ts", "p1"]]);

function reader(newDiff: Map<string, string | null> | null, mergeOnly: boolean | null | "throw") {
  return {
    prSideDiff: async (sha: string) => (sha === A ? same : newDiff),
    mergeOnly: async () => {
      if (mergeOnly === "throw") throw new Error("unreadable");
      return mergeOnly;
    },
  };
}

test("#1497: identical PR diff after a rebase carries a clean review", async () => {
  assertEquals(await rebaseReviewDecision({ reviewedHead: A, head: B, reviewClean: true, reader: reader(same, null) }), { kind: "carried", from: A, head: B });
  // a merge from base carries too
  assertEquals((await rebaseReviewDecision({ reviewedHead: A, head: B, reviewClean: true, reader: reader(same, true) })).kind, "carried");
});

test("#1497: a review with open findings never carries", async () => {
  assertEquals(await rebaseReviewDecision({ reviewedHead: A, head: B, reviewClean: false, reader: reader(same, null) }), { kind: "none" });
});

test("#1497: a hand-resolved conflict scopes the review round to the changed files", async () => {
  const d = await rebaseReviewDecision({ reviewedHead: A, head: B, reviewClean: true, reader: reader(new Map([["a.ts", "p2"], ["b.ts", "p3"]]), null) });
  assertEquals(d, { kind: "scoped", from: A, head: B, files: ["a.ts", "b.ts"] });
});

test("#1497: fails closed (full review) on a new PR commit, unreadable reads, or missing inputs", async () => {
  for (const r of [reader(same, false), reader(same, "throw"), reader(null, null), reader(new Map([["a.ts", null]]), null)]) {
    assertEquals(await rebaseReviewDecision({ reviewedHead: A, head: B, reviewClean: true, reader: r }), { kind: "none" });
  }
  assertEquals(await rebaseReviewDecision({ reviewedHead: null, head: B, reviewClean: true, reader: reader(same, null) }), { kind: "none" });
  assertEquals(await rebaseReviewDecision({ reviewedHead: A, head: B, reviewClean: true, reader: null }), { kind: "none" });
  assertEquals(await rebaseReviewDecision({ reviewedHead: "not-a-sha", head: B, reviewClean: true, reader: reader(same, null) }), { kind: "none" });
});

test("#1497: timeline comments name the path taken", () => {
  assertEquals(rebaseCarriedComment({ from: A, head: B }).startsWith("nano-review: carried bbbbbbb from aaaaaaa"), true);
  assertEquals(rebaseScopedComment({ from: A, head: B, files: ["x.ts"] }).includes("git range-diff aaaaaaa...bbbbbbb"), true);
});

test("#1502 review: a changed diff over an UNCLEAN prior verdict is not described as scoped", async () => {
  const d = await rebaseReviewDecision({ reviewedHead: A, head: B, reviewClean: false, reader: reader(new Map([["a.ts", "p2"], ["b.ts", "p3"]]), null) });
  assertEquals(d, { kind: "none" });
});

test("#1502 review: reviewVerdictClean reconciles live threads and fails closed when unreadable", async () => {
  assertEquals(await reviewVerdictClean("lgtm", async () => null), true);
  const body = "<!-- ccr-overview-v2 -->\n<details open>\n<summary><strong>1 open issue</strong></summary>\n\n- [Bug](https://github.com/o/r/pull/1#discussion_r42) · New\n</details>";
  assertEquals(await reviewVerdictClean(body, async () => null), false);
  assertEquals(await reviewVerdictClean(body, async () => { throw new Error("x"); }), false);
});

function st(over: Partial<PrState> = {}): PrState {
  return {
    merged: false,
    state: "open",
    mergeStateStatus: "CLEAN",
    failingChecks: 0,
    failingCheckNames: [],
    presentCheckNames: ["ci"],
    pendingCheckNames: [],
    checkGateConclusions: { ci: ["SUCCESS"] },
    totalChecks: 1,
    isDraft: false,
    headRefOid: B,
    mergeQueueEntry: null,
    unresolvedThreads: -1,
    ...over,
  };
}
const requireCi: MergeProtocol = { ...DEFAULT_MERGE_PROTOCOL, requiredChecks: [{ name: "ci", acceptedConclusions: ["SUCCESS"] }] };

test("#1502 review: headCiGreen pins merge readiness to the exact head", () => {
  assertEquals(headCiGreen(st(), B, DEFAULT_MERGE_PROTOCOL), true);
  assertEquals(headCiGreen(st(), A, DEFAULT_MERGE_PROTOCOL), false);
  assertEquals(headCiGreen(st({ mergeStateStatus: "BLOCKED" }), B, DEFAULT_MERGE_PROTOCOL), false);
  assertEquals(headCiGreen(st({ failingChecks: 1, mergeStateStatus: "BLOCKED" }), B, DEFAULT_MERGE_PROTOCOL), false);
  assertEquals(headCiGreen(st({ mergeStateStatus: "UNKNOWN" }), B, DEFAULT_MERGE_PROTOCOL), false);
  assertEquals(headCiGreen(null, B, DEFAULT_MERGE_PROTOCOL), false);
  // an unreadable protocol fails closed
  assertEquals(headCiGreen(st(), B, null), false);
});

test("#1502 review: a CLEAN head missing a DECLARED required check is not carried", () => {
  const noRuns = st({ presentCheckNames: [], checkGateConclusions: {}, totalChecks: 0 });
  assertEquals(headCiGreen(noRuns, B, requireCi), false);
  assertEquals(headCiGreen(st(), B, requireCi), true);
});

test("#1502 review: a token-mode read (checks unenumerable) never carries when checks are declared", () => {
  const token = st({ failingChecks: -1, presentCheckNames: [], checkGateConclusions: {}, totalChecks: 0 });
  assertEquals(headCiGreen(token, B, requireCi), false);
  // no declared checks: mergeStateStatus alone still decides
  assertEquals(headCiGreen(token, B, DEFAULT_MERGE_PROTOCOL), true);
});

test("#1502 review: Mergify pre-enqueue BLOCKED is ready for a carry on a mergify-queue repo", () => {
  const preEnqueue = st({
    mergeStateStatus: "BLOCKED",
    unresolvedThreads: 0,
    presentCheckNames: ["ci", "Mergify Merge Queue"],
    checkGateConclusions: { ci: ["SUCCESS"], "Mergify Merge Queue": ["NEUTRAL"] },
    totalChecks: 2,
  });
  assertEquals(headCiGreen(preEnqueue, B, { ...DEFAULT_MERGE_PROTOCOL, land: { method: "mergify-queue" } }), true);
  assertEquals(headCiGreen(preEnqueue, B, DEFAULT_MERGE_PROTOCOL), false);
});

test("#1502 review: an unclean verdict reads no diff", async () => {
  let reads = 0;
  const r = { prSideDiff: async () => { reads++; return same; }, mergeOnly: async () => { reads++; return null; } };
  assertEquals(await rebaseReviewDecision({ reviewedHead: A, head: B, reviewClean: false, reader: r }), { kind: "none" });
  assertEquals(reads, 0);
});

// PR #1502 review: THE shared recorder (pr.merge + poller) — reconcile, dedupe, serialize, fail closed.
function memAudit() {
  const rows: Array<Record<string, unknown>> = [];
  return {
    rows,
    find: async (q: { pr_key: string }) => rows.filter((r) => r.pr_key === q.pr_key),
    insert: async (r: Record<string, unknown>) => {
      rows.push(r);
    },
  };
}
const SCOPED = { kind: "scoped" as const, from: "a".repeat(40), head: "b".repeat(40), files: ["x.ts"] };

test("#1502 review: recordRebaseDecision posts once, then dedupes on the audit row", async () => {
  const audit = memAudit();
  const posts: string[] = [];
  const deps = { audit, listComments: async () => posts, post: async (b: string) => void posts.push(b), now: "t" };
  assertEquals(await recordRebaseDecision("o/r#1", SCOPED, deps), true);
  assertEquals(await recordRebaseDecision("o/r#1", SCOPED, deps), true);
  assertEquals(posts.length, 1);
  assertEquals(audit.rows.length, 1);
});

test("#1502 review: recordRebaseDecision reconciles a comment posted before a failed insert (no duplicate)", async () => {
  const audit = memAudit();
  const posts: string[] = [];
  let failInsert = true;
  const deps = {
    audit: { find: audit.find, insert: async (r: Record<string, unknown>) => (failInsert ? Promise.reject(new Error("db")) : audit.insert(r)) },
    listComments: async () => posts,
    post: async (b: string) => void posts.push(b),
    now: "t",
  };
  assertEquals(await recordRebaseDecision("o/r#2", SCOPED, deps), false);
  failInsert = false;
  assertEquals(await recordRebaseDecision("o/r#2", SCOPED, deps), true);
  assertEquals(posts.length, 1);
  assertEquals(audit.rows.length, 1);
});

test("#1502 review: concurrent recorders for one PR are serialized — one post", async () => {
  const audit = memAudit();
  const posts: string[] = [];
  const deps = {
    audit,
    listComments: async () => [...posts],
    post: async (b: string) => {
      await new Promise((r) => setTimeout(r, 10));
      posts.push(b);
    },
    now: "t",
  };
  const res = await Promise.all([recordRebaseDecision("o/r#3", SCOPED, deps), recordRebaseDecision("o/r#3", SCOPED, deps)]);
  assertEquals(res, [true, true]);
  assertEquals(posts.length, 1);
  assertEquals(audit.rows.length, 1);
});

test("#1502 review: recordRebaseDecision fails closed on an unreadable comment list or failed post", async () => {
  const audit = memAudit();
  const posts: string[] = [];
  assertEquals(await recordRebaseDecision("o/r#4", SCOPED, { audit, listComments: async () => null, post: async (b) => void posts.push(b), now: "t" }), false);
  assertEquals(await recordRebaseDecision("o/r#4", SCOPED, { audit, listComments: async () => [], post: async () => Promise.reject(new Error("500")), now: "t" }), false);
  assertEquals(posts.length, 0);
  assertEquals(audit.rows.length, 0);
});

test("#1535: a post that LANDED but reported failure is reconciled by its hidden marker — no duplicate", async () => {
  const audit = memAudit();
  const posts: string[] = [];
  let failAfterLanding = true;
  const deps = {
    audit,
    listComments: async () => [...posts],
    post: async (b: string) => {
      posts.push(b);
      if (failAfterLanding) throw new Error("502 after write");
    },
    now: "t",
  };
  assertEquals(await recordRebaseDecision("o/r#5", SCOPED, deps), false);
  failAfterLanding = false;
  assertEquals(await recordRebaseDecision("o/r#5", SCOPED, deps), true);
  assertEquals(posts.length, 1);
  assertEquals(audit.rows.length, 1);
});

test("#1535: the hidden marker keys the comment per head and survives an edited headline", async () => {
  const marker = rebaseDecisionMarker(SCOPED);
  assertEquals(rebaseScopedComment(SCOPED).trimEnd().endsWith(marker), true);
  assertEquals(rebaseCarriedComment(SCOPED).includes(rebaseDecisionMarker({ kind: "carried", head: SCOPED.head })), true);
  assertEquals(isRebaseDecisionComment(`edited by a human\n\n${marker}`, SCOPED), true);
  // a different head's marker does not count — that head still gets its own comment
  const other = { ...SCOPED, head: "c".repeat(40) };
  assertEquals(isRebaseDecisionComment(rebaseScopedComment(SCOPED), other), false);
  // a legacy pre-marker comment still reconciles on its visible headline
  assertEquals(isRebaseDecisionComment(rebaseDecisionHeadline(SCOPED), SCOPED), true);
  // a MARKED comment for a different full head sharing the 7-char prefix (same visible headline)
  // must not reconcile via the legacy headline fallback
  const samePrefix = { ...SCOPED, head: `${"b".repeat(7)}${"d".repeat(33)}` };
  assertEquals(rebaseDecisionHeadline(samePrefix), rebaseDecisionHeadline(SCOPED));
  assertEquals(isRebaseDecisionComment(rebaseScopedComment(SCOPED), samePrefix), false);
  const samePrefixCarried = { kind: "carried" as const, from: SCOPED.from, head: samePrefix.head };
  assertEquals(isRebaseDecisionComment(rebaseCarriedComment({ from: SCOPED.from, head: SCOPED.head }), samePrefixCarried), false);
});
