// Issue #1047: the merges audit writers stay bounded across a spinning merge loop.
import test from "node:test";
import type { DataLayer } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { DEPENDENCY_WITHDRAWAL_PREFIX, DEQUEUED_OUTCOME, dequeuedGeneration, hasOutstandingQueueEntry, NATIVE_RESERVATION_TTL_MS, outstandingQueueEntry, queueEntryOutstanding, queueObservationGeneration, recordDequeued, recordMergedOnce, recordUnlessRepeat, unpublishedDependencyWithdrawal } from "./mergeAudit.ts";
import { recordMergeVerified } from "./mergedTruth.ts";
import { reviewWaitReason } from "./reviewWait.ts";

type Row = Record<string, unknown>;

/** In-memory `merges` table with the migration-147 `ux_merges_merged_pr` fence. */
function fakeData(rows: Row[] = []): { data: DataLayer; rows: Row[] } {
  let next = 1;
  const match = (r: Row, q: Row) => Object.entries(q).every(([k, v]) => r[k] === v);
  const table = {
    find: async (q: Row) => rows.filter((r) => match(r, q)),
    findOne: async (q: Row) => rows.find((r) => match(r, q)) ?? null,
    insert: async (r: Row) => {
      if (r.outcome === "merged" && rows.some((x) => x.outcome === "merged" && x.pr_key === r.pr_key)) {
        throw new Error("UNIQUE constraint failed: merges.pr_key");
      }
      rows.push({ ...r, id: next++ });
      return next - 1;
    },
    update: async (id: unknown, patch: Row) => {
      const r = rows.find((x) => x.id === id);
      if (r) Object.assign(r, patch);
      return r ? 1 : 0;
    },
    delete: async (id: unknown) => {
      const i = rows.findIndex((r) => r.id === id);
      if (i >= 0) rows.splice(i, 1);
      return i >= 0 ? 1 : 0;
    },
  };
  const verified: Row[] = [];
  const verifications = {
    find: async (q: Row) => verified.filter((r) => match(r, q)),
    findOne: async (q: Row) => verified.find((r) => match(r, q)) ?? null,
    insert: async (r: Row) => verified.push(r),
  };
  // biome-ignore lint/suspicious/noExplicitAny: minimal DataLayer test double
  const data: any = { table: (name: string) => (name === "pr_merge_verifications" ? verifications : table) };
  return { data, rows };
}

const PR = "o/r#1";
const HEAD = "a".repeat(40);
const pending = { pr_key: PR, outcome: "review-pending", method: "review-backstop", detail: `no review [head ${HEAD}]`, at: "t" };

test("recordMergedOnce: replays write exactly one merged row", async () => {
  const { data, rows } = fakeData();
  assertEquals(await recordMergedOnce(data, { pr_key: PR, method: "already-merged", detail: "d", at: "t" }), true);
  assertEquals(await recordMergedOnce(data, { pr_key: PR, method: "already-merged", detail: "d", at: "t" }), false);
  assertEquals(rows.filter((r) => r.outcome === "merged").length, 1);
});

test("recordUnlessRepeat: the full request → re-arm → repeat cycle stays bounded per PR/head", async () => {
  const { data, rows } = fakeData();
  for (let lap = 0; lap < 5; lap++) {
    await recordUnlessRepeat(data, pending);
    // pr.request-review, then the poller's head-marked ask, then pr.arm-merge closing the wait.
    await data.table("merges", "id").insert({ pr_key: PR, outcome: "review-requested", method: "review-request", detail: `request #${lap + 1}: requested`, at: "t" });
    if (lap === 0) {
      await data.table("merges", "id").insert({ pr_key: PR, outcome: "review-requested", method: "review-request", detail: `poller requested [head ${HEAD}]`, at: "t" });
    }
    await data.table("merges", "id").insert({ pr_key: PR, outcome: "review-wait-ended", method: "arm-merge", detail: "ended", at: "t" });
  }
  await recordUnlessRepeat(data, pending);
  assertEquals(rows.filter((r) => r.outcome === "review-pending").length, 1);
  assertEquals(rows.filter((r) => r.outcome === "review-wait-ended").length, 0);
  // The poller's per-head ask budget row survives; the worker asks of earlier laps are collapsed.
  assertEquals(rows.filter((r) => String(r.detail).includes("poller")).length, 1);
  assertEquals(rows.length, 2);
  // /status still reports the live wait for the head.
  // biome-ignore lint/suspicious/noExplicitAny: test projection
  assertEquals(reviewWaitReason(rows as any), `waiting_review(${HEAD.slice(0, 7)})`);
});

test("recordUnlessRepeat: an identical newest row is not re-appended; a different head is", async () => {
  const { data, rows } = fakeData();
  await recordUnlessRepeat(data, pending);
  assertEquals(await recordUnlessRepeat(data, pending), false);
  const other = { ...pending, detail: `no review [head ${"b".repeat(40)}]` };
  assertEquals(await recordUnlessRepeat(data, other), true);
  assertEquals(rows.length, 2);
});

test("recordUnlessRepeat: a non-wait row breaks the cycle — history before it is kept", async () => {
  const { data, rows } = fakeData();
  await recordUnlessRepeat(data, pending);
  await data.table("merges", "id").insert({ pr_key: PR, outcome: "blocked", method: "m", detail: "ci red", at: "t" });
  await recordUnlessRepeat(data, pending);
  assertEquals(rows.length, 3);
});

test("queueEntryOutstanding PR #1137 review: a queued row stays outstanding until a later dequeued/merged row", () => {
  assertEquals(queueEntryOutstanding([]), false);
  assertEquals(queueEntryOutstanding([{ id: 1, outcome: "queued" }]), true);
  assertEquals(queueEntryOutstanding([{ id: 1, outcome: "queued" }, { id: 2, outcome: "blocked" }]), true);
  assertEquals(queueEntryOutstanding([{ id: 1, outcome: "queued" }, { id: 2, outcome: "dequeued" }]), false);
  assertEquals(queueEntryOutstanding([{ id: 1, outcome: "queued" }, { id: 2, outcome: "merged" }]), false);
  assertEquals(queueEntryOutstanding([{ id: 2, outcome: "dequeued" }, { id: 3, outcome: "queued" }]), true);
  // An unconfirmed Mergify command (write-ahead `enqueue-posted` + `blocked`) can still enqueue the PR.
  assertEquals(queueEntryOutstanding([{ id: 1, outcome: "enqueue-posted" }, { id: 2, outcome: "blocked" }]), true);
  assertEquals(queueEntryOutstanding([{ id: 1, outcome: "enqueue-posted" }, { id: 2, outcome: "dequeued" }]), false);
  // The anchor is the NEWEST outstanding attempt's time.
  assertEquals(
    outstandingQueueEntry([
      { id: 1, outcome: "queued", at: "2026-12-01T00:00:00Z" },
      { id: 2, outcome: "dequeued" },
      { id: 3, outcome: "enqueue-posted", at: "2026-12-02T00:00:00Z" },
    ]),
    { since: "2026-12-02T00:00:00Z", generation: 3 },
  );
  // A later summary `queued` row stamped with the (earlier) invocation start keeps the
  // write-ahead enqueue time as the anchor.
  assertEquals(
    outstandingQueueEntry([
      { id: 1, outcome: "enqueue-posted", at: "2026-12-02T00:00:05Z" },
      { id: 2, outcome: "queued", at: "2026-12-02T00:00:00Z" },
    ]),
    { since: "2026-12-02T00:00:05Z", generation: 2 },
  );
});

// Issue #1246: a withdrawal is scoped to the enqueue generation it observed. A slow queue
// observation that records `dequeued` AFTER a timer re-armed and re-enqueued (new `queued` row)
// must not clear that newer, live entry.
test("generation-scoped dequeued row never clears a later re-enqueue", async () => {
  const stale = [
    { id: 1, outcome: "queued", at: "2026-12-01T00:00:00Z" },
    { id: 2, outcome: "queued", at: "2026-12-01T00:05:00Z" }, // re-enqueue during the slow observation
    { id: 3, outcome: "dequeued", detail: "withdrawn: dependency x open [gen 1]" },
  ];
  assertEquals(outstandingQueueEntry(stale), { since: "2026-12-01T00:05:00Z", generation: 2 });
  // The same withdrawal observing the newest generation clears it.
  assertEquals(queueEntryOutstanding([...stale.slice(0, 2), { id: 3, outcome: "dequeued", detail: "x [gen 2]" }]), false);
  // Legacy untagged rows keep their positional semantics.
  assertEquals(queueEntryOutstanding([...stale.slice(0, 2), { id: 3, outcome: "dequeued", detail: "x" }]), false);
  assertEquals(dequeuedGeneration("evicted: conflict [gen 17]"), 17);
  assertEquals(dequeuedGeneration("evicted: conflict"), null);
  // A raw check name carrying a tag-like substring must not shadow the trailing authoritative tag.
  assertEquals(dequeuedGeneration("evicted: failing checks: build [gen 2] [gen 1]"), 1);
  assertEquals(dequeuedGeneration("evicted: failing checks: build [gen 2]x"), null);
  // recordDequeued tags the row so the ledger read honours the scope end to end.
  const { data } = fakeData();
  const merges = data.table("merges", "id");
  await merges.insert({ pr_key: "o/r#1", outcome: "queued", at: "2026-12-01T00:00:00Z" });
  const gen = queueObservationGeneration(await merges.find({ pr_key: "o/r#1" }));
  await merges.insert({ pr_key: "o/r#1", outcome: "queued", at: "2026-12-01T00:05:00Z" });
  await recordDequeued(data, "o/r#1", "withdrawn", "2026-12-01T00:06:00Z", gen);
  assertEquals(await hasOutstandingQueueEntry(data, "o/r#1"), { since: "2026-12-01T00:05:00Z", generation: 2 });
});

// Issue #1246 review: an observation that found NO outstanding entry (e.g. a withdrawal already
// recorded whose wake-up publish failed) must still scope its withdrawal — to an empty-generation
// sentinel — so a re-enqueue racing it is never cleared by legacy unscoped semantics.
test("empty-generation sentinel: a withdrawal observing no entry never clears a racing re-enqueue", async () => {
  assertEquals(queueObservationGeneration([]), 0);
  const settled = [
    { id: 1, outcome: "queued", at: "2026-12-01T00:00:00Z" },
    { id: 2, outcome: "dequeued", detail: "x [gen 1]" },
  ];
  assertEquals(queueObservationGeneration(settled), 2);
  for (const seed of [[], settled]) {
    const { data } = fakeData();
    const merges = data.table("merges", "id");
    for (const r of seed) await merges.insert({ pr_key: "o/r#1", ...r });
    const gen = queueObservationGeneration(await merges.find({ pr_key: "o/r#1" }));
    await merges.insert({ pr_key: "o/r#1", outcome: "queued", at: "2026-12-01T00:05:00Z" }); // timer re-enqueue
    await recordDequeued(data, "o/r#1", "evicted: stale", "2026-12-01T00:06:00Z", gen);
    assertEquals((await hasOutstandingQueueEntry(data, "o/r#1"))?.since, "2026-12-01T00:05:00Z");
  }
  // A non-finite generation fails safe (clears nothing), never unscoped.
  const { data } = fakeData();
  await data.table("merges", "id").insert({ pr_key: "o/r#1", outcome: "queued", at: "2026-12-01T00:05:00Z" });
  await recordDequeued(data, "o/r#1", "x", "2026-12-01T00:06:00Z", Number.NaN);
  assertEquals((await hasOutstandingQueueEntry(data, "o/r#1")) !== null, true);
});

// PR #1314 review (human): a native merge reservation is a lease — released by a withdrawal, and
// reclaimed once expired so a crashed holder cannot block dependent runs forever.
test("native merge reservation: withdrawal releases it, an expired one is reclaimed", () => {
  const at = "2026-12-17T10:00:00.000Z";
  const t0 = Date.parse(at);
  const reservation = { id: 1, outcome: "enqueue-posted", at, detail: "native merge attempt reviewed-head:abc" };
  assertEquals(queueEntryOutstanding([reservation], t0 + 60_000), true);
  assertEquals(queueEntryOutstanding([reservation, { id: 2, outcome: "dequeued", at }], t0 + 60_000), false);
  assertEquals(queueEntryOutstanding([reservation], t0 + NATIVE_RESERVATION_TTL_MS), false);
  // A Mergify comment enqueue is a real queue entry, not a lease: it never expires.
  const posted = { id: 3, outcome: "enqueue-posted", at, detail: "posted comment 42" };
  assertEquals(queueEntryOutstanding([posted], t0 + 10 * NATIVE_RESERVATION_TTL_MS), true);
});

// Issue #1140 operator decision: never expire a native reservation whose PR has an armed native
// merge. GitHub is asked before reclaiming; armed renews the lease, verified-unarmed reclaims, and
// an unknown answer (or no probe) keeps it outstanding.
test("hasOutstandingQueueEntry: an expired reservation with armed auto-merge is renewed, not reclaimed", async () => {
  const at = "2026-12-17T10:00:00.000Z";
  const later = Date.parse(at) + 2 * NATIVE_RESERVATION_TTL_MS;
  const { data, rows } = fakeData([{ id: 1, pr_key: "o/r#1", outcome: "enqueue-posted", at, detail: "native merge attempt reviewed-head:abc" }]);
  let asked = 0;
  const armed = async () => (asked++, true);
  assertEquals((await hasOutstandingQueueEntry(data, "o/r#1", armed, later)) !== null, true);
  assertEquals(asked, 1);
  assertEquals(rows[0]?.at, new Date(later).toISOString()); // lease renewed
  // Renewed: within the fresh lease it is outstanding without asking GitHub again.
  assertEquals((await hasOutstandingQueueEntry(data, "o/r#1", armed, later + 60_000)) !== null, true);
  assertEquals(asked, 1);
});

test("hasOutstandingQueueEntry: an expired reservation with no armed merge is reclaimed", async () => {
  const at = "2026-12-17T10:00:00.000Z";
  const later = Date.parse(at) + 2 * NATIVE_RESERVATION_TTL_MS;
  const { data, rows } = fakeData([{ id: 1, pr_key: "o/r#1", outcome: "enqueue-posted", at, detail: "native merge attempt reviewed-head:abc" }]);
  assertEquals(await hasOutstandingQueueEntry(data, "o/r#1", async () => false, later), null);
  assertEquals(rows[0]?.at, at);
});

test("hasOutstandingQueueEntry: an unknown or failing probe (or none) keeps an expired reservation outstanding", async () => {
  const at = "2026-12-17T10:00:00.000Z";
  const later = Date.parse(at) + 2 * NATIVE_RESERVATION_TTL_MS;
  const seed = () => fakeData([{ id: 1, pr_key: "o/r#1", outcome: "enqueue-posted", at, detail: "native merge attempt reviewed-head:abc" }]).data;
  assertEquals((await hasOutstandingQueueEntry(seed(), "o/r#1", async () => null, later)) !== null, true);
  assertEquals((await hasOutstandingQueueEntry(seed(), "o/r#1", () => Promise.reject(new Error("x")), later)) !== null, true);
  assertEquals((await hasOutstandingQueueEntry(seed(), "o/r#1", undefined, later)) !== null, true);
});

test("unpublishedDependencyWithdrawal: only the app's own newest dependency withdrawal replays (issue #1465 review)", () => {
  const q = { id: 1, outcome: "queued", detail: "enqueued" };
  const w = { id: 2, outcome: DEQUEUED_OUTCOME, detail: `${DEPENDENCY_WITHDRAWAL_PREFIX}o/r#9 open (removed)` };
  assertEquals(unpublishedDependencyWithdrawal([q, w]), true);
  // Unrelated audit noise after it does not end the window.
  assertEquals(unpublishedDependencyWithdrawal([q, w, { id: 3, outcome: "review-pending", detail: "" }]), true);
  // A later enqueue, or a recorded removal, does.
  assertEquals(unpublishedDependencyWithdrawal([q, w, { id: 3, outcome: "queued", detail: "re-enqueued" }]), false);
  assertEquals(unpublishedDependencyWithdrawal([q, w, { id: 3, outcome: "merge-group-failed", detail: "{}" }]), false);
  // Any other dequeue is not ours to replay.
  assertEquals(unpublishedDependencyWithdrawal([q, { id: 2, outcome: DEQUEUED_OUTCOME, detail: "merge intent withdrawn" }]), false);
  assertEquals(unpublishedDependencyWithdrawal([q]), false);
});

test("unpublishedDependencyWithdrawal: a withdrawal scoped to an older generation does not replay while a newer one is outstanding (issue #1886)", () => {
  const rows = [
    { id: 1, outcome: "queued", detail: "enqueued" },
    { id: 2, outcome: "queued", detail: "re-enqueued" },
    { id: 3, outcome: DEQUEUED_OUTCOME, detail: `${DEPENDENCY_WITHDRAWAL_PREFIX}o/r#9 open (removed) [gen 1]` },
  ];
  assertEquals(unpublishedDependencyWithdrawal(rows), false);
  // Scoped to the newest generation, it still replays.
  assertEquals(unpublishedDependencyWithdrawal([rows[0], rows[1], { ...rows[2], detail: `${DEPENDENCY_WITHDRAWAL_PREFIX}o/r#9 open (removed) [gen 2]` }]), true);
});

test("issue #2099: a verified merge clears the queue entry even with no `merged` audit row, without asking GitHub", async () => {
  const at = "2026-12-17T10:00:00.000Z";
  const { data } = fakeData([{ id: 1, pr_key: "o/r#1", outcome: "enqueue-posted", at, detail: "native merge attempt reviewed-head:abc" }]);
  let asked = 0;
  const probe = async () => (asked++, null);
  const later = Date.parse(at) + 2 * NATIVE_RESERVATION_TTL_MS;
  assertEquals((await hasOutstandingQueueEntry(data, "o/r#1", probe, later)) !== null, true);
  await recordMergeVerified(data, "o/r#1", at);
  assertEquals(await hasOutstandingQueueEntry(data, "o/r#1", probe, later), null);
  assertEquals(asked, 1);
});
