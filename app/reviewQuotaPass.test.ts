import { test } from "node:test";
import { assertEquals } from "#test-assert";
import {
  beginGithubQuotaPass,
  beginGithubReviewQuotaPass,
  endGithubQuotaPass,
  endGithubReviewQuotaPass,
  githubQuotaPools,
  recordGithubQuota,
  resetGithubBudgetForTests,
} from "./githubTransient.ts";

// Issue #1390: the review sweep's cost is a shared-balance delta, so it must only be recorded when no
// full poll pass overlapped it — otherwise the full pass's calls inflate it and suppress sweeps.
const reset = String(Math.floor(Date.now() / 1000) + 3600);
function see(remaining: number): void {
  const h = new Map([["x-ratelimit-remaining", String(remaining)], ["x-ratelimit-limit", "5000"], ["x-ratelimit-reset", reset]]);
  recordGithubQuota({ get: (k: string) => h.get(k) ?? null });
}
const reviewCost = (): number | null | undefined => githubQuotaPools().find((q) => q.resource === "core")?.reviewPassCost;

test("a clean review sweep records its own delta", () => {
  resetGithubBudgetForTests();
  see(1000);
  beginGithubReviewQuotaPass();
  see(990);
  endGithubReviewQuotaPass();
  assertEquals(reviewCost(), 10);
});

test("a full pass already in flight when the sweep starts → cost not recorded", () => {
  resetGithubBudgetForTests();
  see(1000);
  beginGithubQuotaPass();
  beginGithubReviewQuotaPass();
  see(800);
  endGithubReviewQuotaPass();
  endGithubQuotaPass();
  assertEquals(reviewCost() ?? null, null);
});

test("a full pass that starts and ends during the sweep → cost not recorded, last clean kept", () => {
  resetGithubBudgetForTests();
  see(1000);
  beginGithubReviewQuotaPass();
  see(995);
  endGithubReviewQuotaPass();
  beginGithubReviewQuotaPass();
  beginGithubQuotaPass();
  see(700);
  endGithubQuotaPass();
  endGithubReviewQuotaPass();
  assertEquals(reviewCost(), 5);
});
