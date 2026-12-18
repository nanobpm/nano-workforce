import { test } from "node:test";
import { assertEquals } from "../test/assert.ts";
import type { IssueComment } from "./issuePrLink.ts";
import { DEFAULT_MERGE_PROTOCOL, type MergeProtocol } from "./mergeProtocol.ts";
import { evictFromLandingQueue, MERGIFY_DEQUEUE_COMMAND, type QueueEvictionDeps } from "./queueEviction.ts";

const MERGIFY: MergeProtocol = { ...DEFAULT_MERGE_PROTOCOL, land: { method: "mergify-queue" } };
const c = (id: number, login: string, body: string, createdAt: string): IssueComment => ({ id, login, body, association: "NONE", createdAt });
const queued = c(1, "mergify[bot]", '<!-- {"state": "queued"} -->\nEntered the queue', "2026-12-01T00:00:00Z");

function deps(over: Partial<QueueEvictionDeps>, log: string[] = []): QueueEvictionDeps {
  return {
    loadProtocol: async () => DEFAULT_MERGE_PROTOCOL,
    dequeueNative: async () => {
      log.push("dequeueNative");
      return true;
    },
    cancelAutoMerge: async () => true,
    nativeMembership: async () => null,
    readComments: async () => [],
    postComment: async (body) => {
      log.push(`post:${body}`);
      return true;
    },
    ...over,
  };
}

test("native queue: accepted dequeue is a confirmed removal", async () => {
  assertEquals((await evictFromLandingQueue(deps({}))).kind, "removed");
});

test("native queue: a REFUSED dequeue is not an eviction while membership is unconfirmed", async () => {
  for (const member of [true, null]) {
    const r = await evictFromLandingQueue(deps({ dequeueNative: async () => false, nativeMembership: async () => member }));
    assertEquals(r.kind, "pending");
  }
});

test("native queue: a refused dequeue with authoritative absence is removed", async () => {
  const r = await evictFromLandingQueue(deps({ dequeueNative: async () => false, nativeMembership: async () => false }));
  assertEquals(r.kind, "removed");
});

test("native queue: no transport stays pending", async () => {
  assertEquals((await evictFromLandingQueue(deps({ dequeueNative: async () => null }))).kind, "pending");
});

test("unreadable protocol fails closed (pending, nothing dequeued)", async () => {
  const log: string[] = [];
  const r = await evictFromLandingQueue(deps({ loadProtocol: async () => null }, log));
  assertEquals(r.kind, "pending");
  assertEquals(log, []);
});

test("mergify: cancels with @mergifyio dequeue (never the native mutation) and waits for confirmation", async () => {
  const log: string[] = [];
  const r = await evictFromLandingQueue(deps({ loadProtocol: async () => MERGIFY, readComments: async () => [queued] }, log));
  assertEquals(r.kind, "pending");
  assertEquals(log, [`post:${MERGIFY_DEQUEUE_COMMAND}`]);
});

test("mergify: an outstanding dequeue command is not re-posted", async () => {
  const log: string[] = [];
  const mine = c(2, "nano", MERGIFY_DEQUEUE_COMMAND, "2026-12-01T00:01:00Z");
  const r = await evictFromLandingQueue(deps({ loadProtocol: async () => MERGIFY, readComments: async () => [queued, mine] }, log));
  assertEquals(r.kind, "pending");
  assertEquals(log, []);
});

test("mergify: removed once Mergify reports the PR left the queue", async () => {
  const left = c(3, "mergify[bot]", '<!-- {"state": "dequeued"} -->\nThe pull request has been dequeued', "2026-12-01T00:02:00Z");
  const log: string[] = [];
  const r = await evictFromLandingQueue(deps({ loadProtocol: async () => MERGIFY, readComments: async () => [queued, left] }, log));
  assertEquals(r.kind, "removed");
  assertEquals(log, []);
});

test("mergify: unreadable comments stay pending", async () => {
  const r = await evictFromLandingQueue(deps({ loadProtocol: async () => MERGIFY, readComments: async () => null }));
  assertEquals(r.kind, "pending");
});

test("mergify: a REFUSED dequeue command (Command not allowed) stays pending, never removed", async () => {
  const dq = c(2, "jwulf", MERGIFY_DEQUEUE_COMMAND, "2026-12-01T00:01:00Z");
  const refused = c(3, "mergify[bot]", "> dequeue\n\n## Command not allowed\n\nYou are not allowed to run this command", "2026-12-01T00:02:00Z");
  const log: string[] = [];
  const r = await evictFromLandingQueue(deps({ loadProtocol: async () => MERGIFY, readComments: async () => [queued, dq, refused] }, log));
  assertEquals(r.kind, "pending");
  assertEquals(log, []);
});

test("mergify PR #1137 review: a refusal of an UNRELATED command never suppresses the dequeue", async () => {
  const rebase = c(2, "contributor", "@mergifyio rebase", "2026-12-01T00:01:00Z");
  const refused = c(3, "mergify[bot]", "> rebase\n\n## Command not allowed\n\nYou are not allowed to run this command", "2026-12-01T00:02:00Z");
  const log: string[] = [];
  const r = await evictFromLandingQueue(deps({ loadProtocol: async () => MERGIFY, readComments: async () => [queued, rebase, refused] }, log));
  assertEquals(r.kind, "pending");
  assertEquals(log, [`post:${MERGIFY_DEQUEUE_COMMAND}`]);
  // Our dequeue posted after that unrelated refusal is still outstanding (awaiting its own reply).
  const dq = c(4, "nano", MERGIFY_DEQUEUE_COMMAND, "2026-12-01T00:03:00Z");
  const log2: string[] = [];
  const r2 = await evictFromLandingQueue(deps({ loadProtocol: async () => MERGIFY, readComments: async () => [queued, rebase, refused, dq] }, log2));
  assertEquals(r2.detail, "awaiting Mergify's reply to the dequeue command");
  assertEquals(log2, []);
});

test("mergify PR #1137 review: a refusal echoing OUR dequeue stays pending without re-posting", async () => {
  const dq = c(2, "nano", MERGIFY_DEQUEUE_COMMAND, "2026-12-01T00:01:00Z");
  const refused = c(3, "mergify[bot]", "> dequeue\n\n## Command not allowed", "2026-12-01T00:02:00Z");
  const log: string[] = [];
  const r = await evictFromLandingQueue(deps({ loadProtocol: async () => MERGIFY, readComments: async () => [queued, dq, refused] }, log));
  assertEquals(r.detail, "Mergify refused the dequeue command");
  assertEquals(log, []);
});

test("mergify: a `left` report older than the outstanding enqueue is not a removal of the new entry", async () => {
  const left = c(3, "mergify[bot]", '<!-- {"state": "dequeued"} -->\nThe pull request has been dequeued', "2026-12-01T00:02:00Z");
  const log: string[] = [];
  const r = await evictFromLandingQueue(
    deps({ loadProtocol: async () => MERGIFY, readComments: async () => [queued, left], since: "2026-12-01T00:10:00Z" }, log),
  );
  assertEquals(r.kind, "pending");
  assertEquals(log, [`post:${MERGIFY_DEQUEUE_COMMAND}`]);
});

// PR #1314 review: `queued` can be an ARMED auto-merge with no queue entry yet — a refused dequeue +
// absent membership is not a removal until the pending auto-merge is confirmed cancelled.
test("native queue: a pending auto-merge that cannot be cancelled is never a removal", async () => {
  for (const cancelled of [false, null]) {
    for (const dq of [true, false]) {
      const log: string[] = [];
      const r = await evictFromLandingQueue(
        deps({ cancelAutoMerge: async () => cancelled, nativeMembership: async () => false, dequeueNative: async () => { log.push("dequeueNative"); return dq; } }, log),
      );
      assertEquals(r.kind, "pending");
      assertEquals(log, ["dequeueNative"], "the dequeue is still attempted independently of the auto-merge disarm");
    }
  }
  const ok = await evictFromLandingQueue(deps({ dequeueNative: async () => false, nativeMembership: async () => false }));
  assertEquals(ok.kind, "removed", "auto-merge confirmed disarmed + absent from the queue = removed");
});
