// Issue #1465 review: a KNOWN conflict / base-change queue removal is not a check failure — it must
// never enter failed-job classification (an unrelated failed workflow since enqueue would otherwise
// turn it into a fix round), whatever the current PR read's mergeStateStatus says.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { PrState } from "./github.ts";
import { classifyMergeGroupEviction, isWithdrawalReplay, RemovalReasonUnreadableError } from "./mergeStage.ts";
import { isMergeGroupPending } from "./mergeGroupSkew.ts";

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

// PR #1925 review: a dependency withdrawal recorded WHILE the removal timeline is being read must
// still win — the app's own dequeue is replayed, never persisted as a person's `manual` removal.
const WITHDRAWN = { id: 2, outcome: "dequeued", detail: "withdrawn: dependency o/r#9 open (removed) [gen 1]", at: "2026-01-01T00:01:00Z" };
const ENQUEUED = { id: 1, outcome: "queued", detail: "enqueued", at: "2026-01-01T00:00:00Z" };
const MANUAL_EVENT = [{ reason: "MANUAL", actorLogin: "operator", actorType: "User", createdAt: "2026-01-01T00:01:00Z" }];

test("classifyMergeGroupEviction: a withdrawal recorded during the timeline lookup is replayed, not recorded as manual", async () => {
  const rows: unknown[] = [ENQUEUED];
  const inserted: unknown[] = [];
  const data: any = { table: () => ({ find: async () => [...rows], insert: async (r: unknown) => void inserted.push(r) }) };
  const out = await classifyMergeGroupEviction(data, { repo: "o/r", number: 1, pr_key: "o/r#1" }, st, "", async () => {
    rows.push(WITHDRAWN);
    return MANUAL_EVENT;
  });
  assertEquals(isWithdrawalReplay(out), true);
  assertEquals(inserted.length, 0);
});

for (const [label, outcome] of [
  ["null", "null"],
  ["thrown", "throw"],
] as const) {
  test(`classifyMergeGroupEviction: a withdrawal recorded during a ${label} timeline lookup is replayed, not unreadable`, async () => {
    const rows: unknown[] = [ENQUEUED];
    const inserted: unknown[] = [];
    const data: any = { table: () => ({ find: async () => [...rows], insert: async (r: unknown) => void inserted.push(r) }) };
    let caught: unknown = null;
    const out = await classifyMergeGroupEviction(data, { repo: "o/r", number: 1, pr_key: "o/r#1" }, st, "", async () => {
      rows.push(WITHDRAWN);
      if (outcome === "throw") throw new Error("timeout");
      return null;
    }).catch((e) => {
      caught = e;
      return null;
    });
    assertEquals(caught instanceof RemovalReasonUnreadableError, false);
    assertEquals(isWithdrawalReplay(out), true);
    assertEquals(inserted.length, 0);
  });
}

test("classifyMergeGroupEviction: a withdrawal recorded just before the manual-removal lock is re-checked in-lock", async () => {
  const rows: unknown[] = [ENQUEUED];
  const inserted: unknown[] = [];
  let reads = 0;
  const data: any = {
    table: () => ({
      find: async () => {
        reads += 1;
        if (reads === 3) rows.push(WITHDRAWN); // the in-lock re-read: the withdrawal landed after the pre-lock checks
        return [...rows];
      },
      insert: async (r: unknown) => void inserted.push(r),
    }),
  };
  const out = await classifyMergeGroupEviction(data, { repo: "o/r", number: 1, pr_key: "o/r#1" }, st, "", async () => MANUAL_EVENT);
  assertEquals(isWithdrawalReplay(out), true);
  assertEquals(inserted.length, 0);
});

// PR #2007 review: a Mergify departure observed before a re-enqueue belongs to the previous attempt —
// it must be deferred, never classified (its failing checks would re-arm a PR already back in the queue).
test("classifyMergeGroupEviction: a Mergify departure made stale by a concurrent re-enqueue is deferred", async () => {
  const before = [{ id: 1, outcome: "queued", detail: "enqueued", at: "2026-01-01T08:00:00Z" }];
  const after = [...before, { id: 3, outcome: "queued", detail: "enqueued", at: "2026-01-01T08:11:00Z" }];
  let reads = 0;
  const inserted: unknown[] = [];
  const data: any = { table: () => ({ find: async () => (reads++ === 0 ? before : after), insert: async (r: unknown) => void inserted.push(r) }) };
  const departure = {
    event: { reason: "FAILED_CHECKS", actorLogin: "mergify[bot]", actorType: "Bot", createdAt: "2026-01-01T08:10:00Z" },
    checks: [{ name: "ci" }],
    failedAlone: false,
    ownDequeue: false,
  } as any;
  const out = await classifyMergeGroupEviction(data, { repo: "o/r", number: 1, pr_key: "o/r#1" }, st, "", async () => [], departure);
  assertEquals(isMergeGroupPending(out), true);
  assertEquals(inserted.length, 0);
});
