import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { rebaseCarriedComment, rebaseReviewDecision, rebaseScopedComment } from "./rebaseReviewCarry.ts";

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
