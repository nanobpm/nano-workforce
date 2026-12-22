// Issue #1465 review: a KNOWN conflict / base-change queue removal is not a check failure — it must
// never enter failed-job classification (an unrelated failed workflow since enqueue would otherwise
// turn it into a fix round), whatever the current PR read's mergeStateStatus says.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { PrState } from "./github.ts";
import { classifyMergeGroupEviction } from "./service.ts";

const st = { headRefOid: "abc", mergeStateStatus: "BLOCKED", failingCheckNames: [], failingChecks: 0 } as unknown as PrState;

for (const [reason, kind] of [
  ["MERGE_CONFLICT", "conflict"],
  ["BASE_BRANCH_CHANGED", "base_changed"],
] as const) {
  test(`classifyMergeGroupEviction: a ${kind} removal returns its reason without reading failed jobs`, async () => {
    const inserted: unknown[] = [];
    const data: any = {
      table: () => ({ find: async () => [], insert: async (r: unknown) => void inserted.push(r) }),
    };
    const out = await classifyMergeGroupEviction(data, { repo: "o/r", number: 1, pr_key: "o/r#1" }, st, "", async () => [
      { reason, actorLogin: "github-merge-queue", actorType: "Bot", createdAt: "2026-01-01T00:00:00Z" },
    ]);
    assertEquals(out, { decision: null, removal: kind });
    assertEquals(inserted.length, 0);
  });
}
