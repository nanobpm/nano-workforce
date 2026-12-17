import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { reconcileRetroPromotion, reportedRetroBranch, retroBranchCreate, retroPrTitle, type RetroPromotionIo } from "./retroPromotion.ts";

function io(over: Partial<RetroPromotionIo> = {}) {
  const created: unknown[] = [];
  const base: RetroPromotionIo = {
    listPrsForHead: async () => [],
    branchHead: async () => "sha1",
    defaultBranch: async () => "main",
    compare: async () => ({ aheadBy: 2 }),
    createPr: async (repo, head, b, title, body) => {
      created.push({ repo, head, base: b, title, body });
      return { number: 77, url: "u" };
    },
    ...over,
  };
  return { io: base, created };
}

const filed = { status: "filed", repo: "o/r", branch: "retro/x", summary: "promoted lessons", planKey: "o/r#1" };

test("retroPromotion: a reported PR passes through untouched", async () => {
  const { io: d, created } = io();
  const r = await reconcileRetroPromotion({ ...filed, pr: "o/r#5" }, d, "");
  assertEquals(r, { pr: "o/r#5", retroBranch: "retro/x", retroPromotion: "passthrough" });
  assertEquals(created.length, 0);
});

test("retroPromotion: a non-filed result is a passthrough", async () => {
  const { io: d, created } = io();
  const r = await reconcileRetroPromotion({ ...filed, status: "skipped" }, d, "");
  assertEquals(r.retroPromotion, "passthrough");
  assertEquals(r.pr, null);
  assertEquals(created.length, 0);
});

test("retroPromotion: adopts an open PR on the pushed branch", async () => {
  const { io: d, created } = io({
    listPrsForHead: async () => [
      { number: 3, url: "u", state: "CLOSED", baseRef: "main" },
      { number: 4, url: "u", state: "OPEN", baseRef: "main" },
    ],
  });
  const r = await reconcileRetroPromotion(filed, d, "");
  assertEquals(r, { pr: "o/r#4", retroBranch: "retro/x", retroPromotion: "adopted" });
  assertEquals(created.length, 0);
});

test("retroPromotion: opens a ready PR from a branch pushed ahead of base", async () => {
  const { io: d, created } = io();
  const r = await reconcileRetroPromotion(filed, d, "");
  assertEquals(r, { pr: "o/r#77", retroBranch: "retro/x", retroPromotion: "opened" });
  assertEquals(created.length, 1);
  const c = created[0] as { head: string; base: string; title: string };
  assertEquals([c.head, c.base, c.title], ["retro/x", "main", "docs(retro): promoted lessons"]);
});

test("retroPromotion: reads the branch from the harness agentResult envelope", async () => {
  const { io: d } = io();
  const r = await reconcileRetroPromotion(
    { status: "filed", repo: "o/r", agentResult: { branch: "retro/env" } },
    d,
    "",
  );
  assertEquals(r.retroBranch, "retro/env");
  assertEquals(r.retroPromotion, "opened");
});

test("retroPromotion: stays pending when the branch is not pushed yet / not ahead / unknown", async () => {
  for (const over of [
    { branchHead: async () => null },
    { compare: async () => ({ aheadBy: 0 }) },
    { defaultBranch: async () => null },
    { createPr: async () => null },
  ] as Partial<RetroPromotionIo>[]) {
    const { io: d } = io(over);
    const r = await reconcileRetroPromotion(filed, d, "");
    assertEquals(r, { pr: null, retroBranch: "retro/x", retroPromotion: "pending" });
  }
  const { io: d } = io();
  assertEquals((await reconcileRetroPromotion({ status: "filed", repo: "o/r" }, d, "")).retroPromotion, "pending");
});

test("retroPromotion: helpers", () => {
  assertEquals(reportedRetroBranch({ branch: " b ", agentResult: { branch: "e" } }), "b");
  assertEquals(reportedRetroBranch({}), null);
  assertEquals(retroPrTitle("Promoted 3 lessons"), "docs(retro): promoted 3 lessons");
  assertEquals(retroPrTitle(null), "docs(retro): promote epic learnings");
  assertEquals(retroPrTitle("x".repeat(100)).length, "docs(retro): ".length + 72);
});

test("retroPromotion: a redelivery adopts a MERGED PR whose head branch was deleted", async () => {
  const { io: d, created } = io({
    listPrsForHead: async () => [{ number: 9, url: "u", state: "closed", baseRef: "main", merged: true }],
    branchHead: async () => null,
  });
  const r = await reconcileRetroPromotion(filed, d, "");
  assertEquals(r, { pr: "o/r#9", retroBranch: "retro/x", retroPromotion: "adopted" });
  assertEquals(created.length, 0);
});

test("retroPromotion: a closed-unmerged PR is not adopted", async () => {
  const { io: d, created } = io({
    listPrsForHead: async () => [{ number: 9, url: "u", state: "closed", baseRef: "main", merged: false }],
  });
  const r = await reconcileRetroPromotion(filed, d, "");
  assertEquals(r.retroPromotion, "opened");
  assertEquals(created.length, 1);
});

test("retroBranchCreate: a deterministic, ref-safe branch per plan key", () => {
  assertEquals(retroBranchCreate("acme/widgets#10"), "retro/acme-widgets-10");
});
