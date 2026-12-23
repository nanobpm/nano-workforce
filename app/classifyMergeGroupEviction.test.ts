// Issue #1465 review: a KNOWN conflict / base-change queue removal is not a check failure — it must
// never enter failed-job classification (an unrelated failed workflow since enqueue would otherwise
// turn it into a fix round), whatever the current PR read's mergeStateStatus says.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { PrState } from "./github.ts";
import { classifyMergeGroupEviction, isWithdrawalReplay, RemovalReasonUnreadableError } from "./mergeStage.ts";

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

// Issue #1465 review: an UNREADABLE removal timeline is not "no removal" — a person's dequeue must not
// be re-queued before its reason is known. Both a null read and a thrown read fail closed.
for (const [label, read] of [
  ["null", async () => null],
  ["thrown", async () => { throw new Error("timeout"); }],
] as const) {
  test(`classifyMergeGroupEviction: a ${label} removal-timeline read throws RemovalReasonUnreadableError`, async () => {
    const inserted: unknown[] = [];
    const data: any = {
      table: () => ({ find: async () => [], insert: async (r: unknown) => void inserted.push(r) }),
    };
    let caught: unknown = null;
    await classifyMergeGroupEviction(data, { repo: "o/r", number: 1, pr_key: "o/r#1" }, st, "", read).catch((e) => {
      caught = e;
    });
    assertEquals(caught instanceof RemovalReasonUnreadableError, true);
    assertEquals(inserted.length, 0);
  });
}

// Issue #1465 review: a CONFIRMED manual removal whose `manual` decision cannot be persisted (audit
// insert rejects, or no head to record against) fails closed too — never `null`, which re-arms.
for (const [label, insert, head] of [
  ["insert rejects", async () => { throw new Error("db locked"); }, "abc"],
  ["no head", async () => undefined, null],
] as const) {
  test(`classifyMergeGroupEviction: a manual removal that cannot be recorded (${label}) fails closed`, async () => {
    const data: any = { table: () => ({ find: async () => [], insert }) };
    let caught: unknown = null;
    const out = await classifyMergeGroupEviction(data, { repo: "o/r", number: 1, pr_key: "o/r#1" }, { ...st, headRefOid: head } as PrState, "", async () => [
      { reason: "MANUAL", actorLogin: "alice", actorType: "User", createdAt: "2026-01-01T00:00:00Z" },
    ]).catch((e) => {
      caught = e;
      return "threw";
    });
    assertEquals(out, "threw");
    assertEquals(caught instanceof RemovalReasonUnreadableError, true);
  });
}

// Issue #1465 review: the prerequisite ledger read failing is as unreadable as the timeline itself.
test("classifyMergeGroupEviction: a rejected ledger read throws RemovalReasonUnreadableError", async () => {
  const data: any = { table: () => ({ find: async () => { throw new Error("db locked"); }, insert: async () => undefined }) };
  let caught: unknown = null;
  await classifyMergeGroupEviction(data, { repo: "o/r", number: 1, pr_key: "o/r#1" }, st, "", async () => []).catch((e) => {
    caught = e;
  });
  assertEquals(caught instanceof RemovalReasonUnreadableError, true);
});

// Issue #1886: the app's own recorded dependency withdrawal (its `merge-evicted` publish failed) is
// replayed, never classified — its MANUAL removal event must not be recorded as a person's dequeue.
test("classifyMergeGroupEviction: the app's own unpublished dependency withdrawal is not classified as a manual removal", async () => {
  const inserted: unknown[] = [];
  const rows = [
    { id: 1, outcome: "queued", detail: "enqueued", at: "2026-01-01T00:00:00Z" },
    { id: 2, outcome: "dequeued", detail: "withdrawn: dependency o/r#9 open (removed) [gen 1]", at: "2026-01-01T00:01:00Z" },
  ];
  const data: any = { table: () => ({ find: async () => rows, insert: async (r: unknown) => void inserted.push(r) }) };
  let read = false;
  const out = await classifyMergeGroupEviction(data, { repo: "o/r", number: 1, pr_key: "o/r#1" }, st, "", async () => {
    read = true;
    return [{ reason: "MANUAL", actorLogin: "operator", actorType: "User", createdAt: "2026-01-01T00:01:00Z" }];
  });
  assertEquals(isWithdrawalReplay(out), true);
  assertEquals(read, false);
  assertEquals(inserted.length, 0);
});
