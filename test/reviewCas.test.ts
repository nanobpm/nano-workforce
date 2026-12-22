import { test } from "node:test";
import { consumeReview } from "../app/reviewStage.ts";
import { assertEquals } from "./assert.ts";
import { reviewCasOpen } from "./reviewCas.ts";

const KEY = "o/r#1";
const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ pr_key: KEY, status: "waiting_review", last_review_id: 5, process_key: 42, ...over });
// biome-ignore lint/suspicious/noExplicitAny: minimal DataLayer double — consumeReview only uses open().exec
const dl = (r: Record<string, unknown>): any => ({ open: reviewCasOpen([r]) });

test("reviewCasOpen: a valid consumption (sampled wait still current) is accepted and advances the row", async () => {
  const r = row();
  assertEquals(await consumeReview(dl(r), KEY, { lastReviewId: 5, processKey: "42" }, 9), true);
  assertEquals(r.last_review_id, 9);
  assertEquals(r.status, "converging");
});

test("reviewCasOpen: a valid consumption of an unowned, never-reviewed row is accepted", async () => {
  const r = row({ last_review_id: null, process_key: null });
  assertEquals(await consumeReview(dl(r), KEY, { lastReviewId: 0, processKey: null }, 3), true);
  assertEquals(r.last_review_id, 3);
});

test("reviewCasOpen: any mismatched expected value fails and leaves the row untouched", async () => {
  const cases: [Record<string, unknown>, { lastReviewId: number; processKey: string | null }][] = [
    [row({ status: "converging" }), { lastReviewId: 5, processKey: "42" }],
    [row(), { lastReviewId: 4, processKey: "42" }],
    [row(), { lastReviewId: 5, processKey: "43" }],
    [row(), { lastReviewId: 5, processKey: null }],
    [row({ process_key: null }), { lastReviewId: 5, processKey: "null" }],
  ];
  for (const [r, sampled] of cases) {
    const before = { ...r };
    assertEquals(await consumeReview(dl(r), KEY, sampled, 9), false);
    assertEquals(r, before);
  }
  // A second consumer of the same sampled wait loses once the first has won.
  const r = row();
  assertEquals(await consumeReview(dl(r), KEY, { lastReviewId: 5, processKey: "42" }, 9), true);
  assertEquals(await consumeReview(dl(r), KEY, { lastReviewId: 5, processKey: "42" }, 10), false);
  assertEquals(r.last_review_id, 9);
});
