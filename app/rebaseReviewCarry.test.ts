import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { PrState } from "./github.ts";
import { DEFAULT_MERGE_PROTOCOL, type MergeProtocol } from "./mergeProtocol.ts";
import { headCiGreen, rebaseCarriedComment, rebaseReviewDecision, rebaseScopedComment, reviewVerdictClean } from "./rebaseReviewCarry.ts";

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
