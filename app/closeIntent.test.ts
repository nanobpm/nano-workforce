// Issue #1782: every transition of the close-intent state machine is idempotent and conditional, and the
// forward migration converts the legacy reopen markers.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { serialSection } from "./serialTx.ts";
import { closeIntentDb } from "../test/closeIntentDb.ts";
import {
  CLOSE_REQUEST_LEASE_MS,
  classifyClosedObservation,
  classifyOpenObservation,
  closeIntentGuard,
  CLOSE_ATTEMPT_TABLE,
  closedPrIsGone,
  completeNudge,
  confirmClosed,
  observeOpen,
  readCloseIntent,
  recordCompletedToggleNudge,
  recordNudgedHead,
  reopenNwfClosed,
  requestClose,
  settleCloseIntent,
} from "./closeIntent.ts";

const KEY = "o/r#1";
const OPEN = async (): Promise<boolean> => true;
const LIVE = { trackingRelation: "pull_requests__tracking", terminalStatuses: ["abandoned", "merged"] };

test("closeIntent: request → confirm → settle, each transition idempotent", async () => {
  const { data } = closeIntentDb([{ pr_key: KEY, process_key: "p1" }]);
  assertEquals(await requestClose(data, KEY, "h1", { owner: "p1", requireLiveOwner: LIVE }), true);
  assertEquals(await requestClose(data, KEY, "h1"), false, "an existing intent vetoes a second request");
  assertEquals((await readCloseIntent(data, KEY))?.state, "close-requested");
  assertEquals(await confirmClosed(data, KEY, "h1"), true);
  assertEquals(await confirmClosed(data, KEY, "h1"), true, "confirming twice is a no-op success");
  assertEquals((await readCloseIntent(data, KEY))?.state, "closed-observed");
  assertEquals(await settleCloseIntent(data, KEY, "h1", ["close-requested"]), false, "a confirmed close is never dropped as a request");
  assertEquals(await settleCloseIntent(data, KEY, "h1", ["closed-observed"]), true);
  assertEquals(await settleCloseIntent(data, KEY, "h1", ["closed-observed"]), false, "settling twice is a no-op");
  assertEquals(await readCloseIntent(data, KEY), null);
});

test("closeIntent: a request is vetoed for a replaced or terminal owner", async () => {
  const replaced = closeIntentDb([{ pr_key: KEY, process_key: "p2" }]);
  assertEquals(await requestClose(replaced.data, KEY, "h1", { owner: "p1", requireLiveOwner: LIVE }), false);
  const terminal = closeIntentDb([{ pr_key: KEY, process_key: "p1", status: "abandoned" }]);
  assertEquals(await requestClose(terminal.data, KEY, "h1", { owner: "p1", requireLiveOwner: LIVE }), false);
  assertEquals([replaced.intent(KEY), terminal.intent(KEY)], [undefined, undefined]);
});

test("closeIntent: a confirmed close with no request row is still recorded; another head's intent is kept", async () => {
  const { data } = closeIntentDb([{ pr_key: KEY }]);
  assertEquals(await confirmClosed(data, KEY, "h1"), true);
  assertEquals((await readCloseIntent(data, KEY))?.state, "closed-observed");
  assertEquals(await confirmClosed(data, KEY, "h2"), false);
  assertEquals((await readCloseIntent(data, KEY))?.head, "h1");
});

test("classifyOpenObservation: in-flight inside the lease, never-closed after it, nudged once confirmed", () => {
  const at = Date.parse("2026-01-01T00:00:00.000Z");
  const req = { pr_key: KEY, state: "close-requested" as const, head: "h1", requested_at: "2026-01-01T00:00:00.000Z", updated_at: "" };
  assertEquals(classifyOpenObservation(null, at).kind, "none");
  assertEquals(classifyOpenObservation(req, at + CLOSE_REQUEST_LEASE_MS - 1).kind, "in-flight");
  assertEquals(classifyOpenObservation(req, at + CLOSE_REQUEST_LEASE_MS).kind, "never-closed");
  assertEquals(classifyOpenObservation({ ...req, requested_at: "garbage" }, at).kind, "never-closed");
  assertEquals(classifyOpenObservation({ ...req, state: "closed-observed" }, at).kind, "nudged");
  assertEquals(classifyClosedObservation(null), "none");
  assertEquals(classifyClosedObservation(req), "unknown");
  assertEquals(classifyClosedObservation({ ...req, state: "closed-observed" }), "reopen");
});

test("observeOpen: keeps an in-flight request, settles stale and confirmed ones", async () => {
  const { data, intent } = closeIntentDb([{ pr_key: KEY }]);
  await requestClose(data, KEY, "h1");
  const requestedAt = Date.parse(String(intent(KEY)?.requested_at));
  assertEquals((await observeOpen(data, KEY, OPEN, requestedAt + 1)).kind, "in-flight");
  assertEquals(intent(KEY)?.state, "close-requested");
  assertEquals((await observeOpen(data, KEY, OPEN, requestedAt + CLOSE_REQUEST_LEASE_MS)).kind, "never-closed");
  assertEquals(intent(KEY), undefined);
  await confirmClosed(data, KEY, "h2");
  assertEquals((await observeOpen(data, KEY, OPEN)).kind, "nudged");
  assertEquals(intent(KEY), undefined);
});

test("recordNudgedHead: records the head but never overwrites a draft-toggle marker", async () => {
  const d = closeIntentDb([
    { pr_key: "a#1", fresh_head_run_head: null },
    { pr_key: "a#2", fresh_head_run_head: "toggle-pending:h0@1" },
    { pr_key: "a#3", fresh_head_run_head: "toggle-converted:h0@1" },
    { pr_key: "a#4", fresh_head_run_head: "h0" },
    { pr_key: "a#5", fresh_head_run_head: "toggle-pending:h1@1" },
    { pr_key: "a#6", fresh_head_run_head: "toggle-converted:h1@1" },
    { pr_key: "a#7", fresh_head_run_head: "toggle-pending:h10@1" },
  ]);
  const keys = ["a#1", "a#2", "a#3", "a#4", "a#5", "a#6", "a#7"];
  for (const k of keys) await recordNudgedHead(d.data, k, "h1");
  assertEquals(
    keys.map((k) => d.pr(k)?.fresh_head_run_head),
    // PR #1791 review: the nudged head's own intent-only toggle marker (the refused toggle the reopen
    // fallback replaced) is superseded; a converted marker and another head's marker (even a prefix match) are kept.
    ["h1", "toggle-pending:h0@1", "toggle-converted:h0@1", "h1", "h1", "toggle-converted:h1@1", "toggle-pending:h10@1"],
  );
});

test("migration 272: live reopen markers become close intents", () => {
  const d = closeIntentDb([
    { pr_key: "a#1", fresh_head_run_head: "reopen-pending:h1" },
    { pr_key: "a#2", fresh_head_run_head: "reopen-closed:h2" },
    { pr_key: "a#3", fresh_head_run_head: "h3" },
    { pr_key: "a#4", fresh_head_run_head: "toggle-pending:h4@1" },
  ]);
  assertEquals([d.intent("a#1")?.state, d.intent("a#1")?.head], ["close-requested", "h1"]);
  assertEquals([d.intent("a#2")?.state, d.intent("a#2")?.head], ["closed-observed", "h2"]);
  assertEquals([d.intent("a#3"), d.intent("a#4")], [undefined, undefined]);
});

test("migration 272: every converted intent gets its own unique generation (PR #1791 review)", () => {
  const d = closeIntentDb([
    { pr_key: "a#1", fresh_head_run_head: "reopen-pending:h1" },
    { pr_key: "a#2", fresh_head_run_head: "reopen-closed:h2@1700000000000~42" },
  ]);
  const ids = [d.intent("a#1")?.request_id, d.intent("a#2")?.request_id];
  for (const id of ids) assertEquals(typeof id === "string" && id.length > 0, true, "a converted intent is never generation-less");
  assertEquals(ids[0] !== ids[1], true);
});

test("migration 272: a confirmed-close marker's close evidence (PR #1780) is carried over, never into the head", () => {
  const d = closeIntentDb([
    { pr_key: "a#1", fresh_head_run_head: "reopen-closed:h1@1700000000000~42" },
    { pr_key: "a#2", fresh_head_run_head: "reopen-closed:h2@1700000000000" },
    { pr_key: "a#3", fresh_head_run_head: "reopen-closed:h3" },
  ]);
  const ev = (k: string) => [d.intent(k)?.head, d.intent(k)?.closed_since_ms, d.intent(k)?.closed_event_id];
  assertEquals(ev("a#1"), ["h1", 1700000000000, 42]);
  assertEquals(ev("a#2"), ["h2", 1700000000000, null]);
  assertEquals(ev("a#3"), ["h3", null, null]);
});

test("confirmClosed: records the close evidence; a retry without it keeps it; an evidence-less close gains it once", async () => {
  const d = closeIntentDb([{ pr_key: KEY }]);
  await requestClose(d.data, KEY, "h1");
  assertEquals(await confirmClosed(d.data, KEY, "h1", { closedSinceMs: 5, closedEventId: 7 }), true);
  assertEquals(await confirmClosed(d.data, KEY, "h1"), true);
  assertEquals([d.intent(KEY)?.closed_since_ms, d.intent(KEY)?.closed_event_id], [5, 7]);
  assertEquals(await confirmClosed(d.data, KEY, "h1", { closedSinceMs: 9 }), true);
  assertEquals(d.intent(KEY)?.closed_since_ms, 5, "recorded evidence is never replaced");
  const e = closeIntentDb([{ pr_key: KEY }]);
  await confirmClosed(e.data, KEY, "h1");
  assertEquals(e.intent(KEY)?.closed_since_ms, null);
  await confirmClosed(e.data, KEY, "h1", { closedSinceMs: 3 });
  assertEquals(e.intent(KEY)?.closed_since_ms, 3);
});

test("closeIntentGuard (PR #1780): holds only while the intent stands and the owner is live", async () => {
  const d = closeIntentDb([{ pr_key: KEY, process_key: "p1" }]);
  await confirmClosed(d.data, KEY, "h1", { closedSinceMs: 1 });
  assertEquals(await closeIntentGuard(d.data, KEY, "h1", ["closed-observed"], LIVE)(), true);
  assertEquals(await closeIntentGuard(d.data, KEY, "h2", ["closed-observed"], LIVE)(), false, "another head");
  assertEquals(await closeIntentGuard(d.data, KEY, "h1", ["close-requested"], LIVE)(), false, "another state");
  d.db.prepare(`UPDATE pull_requests SET status = 'abandoned' WHERE pr_key = ?`).run(KEY);
  assertEquals(await closeIntentGuard(d.data, KEY, "h1", ["closed-observed"], LIVE)(), false, "a cancelled run");
});

test("reopenNwfClosed (PR #1780): bound to the evidence and guard; settles only on success; never without evidence", async () => {
  const d = closeIntentDb([{ pr_key: KEY, process_key: "p1" }]);
  await confirmClosed(d.data, KEY, "h1");
  const calls: unknown[] = [];
  const reopen = async (_r: string, _n: number, since: number, id?: number, stillOwns?: () => Promise<boolean>) => {
    calls.push([since, id, await stillOwns?.()]);
    return true;
  };
  const intent = async () => {
    const i = await readCloseIntent(d.data, KEY);
    if (i === null) throw new Error("no intent");
    return i;
  };
  assertEquals(await reopenNwfClosed(d.data, await intent(), reopen, "o/r", 1, LIVE), false);
  assertEquals(calls, [], "an evidence-less close never reopens");
  await confirmClosed(d.data, KEY, "h1", { closedSinceMs: 11, closedEventId: 12 });
  assertEquals(await reopenNwfClosed(d.data, await intent(), async () => false, "o/r", 1, LIVE), false);
  assertEquals(d.intent(KEY)?.state, "closed-observed", "a refused reopen keeps the intent");
  assertEquals(await reopenNwfClosed(d.data, await intent(), reopen, "o/r", 1, LIVE), true);
  assertEquals(calls, [[11, 12, true]]);
  assertEquals([d.intent(KEY), d.pr(KEY)?.fresh_head_run_head], [undefined, "h1"]);
});

// PR #1791 review: the caller's OPEN read can predate a concurrent nudge's confirmed close.
test("observeOpen: a fresh read that is not OPEN settles nothing", async () => {
  const { data, intent } = closeIntentDb([{ pr_key: KEY }]);
  await confirmClosed(data, KEY, "h1");
  assertEquals((await observeOpen(data, KEY, async () => false)).kind, "in-flight");
  assertEquals((await observeOpen(data, KEY, async () => Promise.reject(new Error("gh down")))).kind, "in-flight");
  assertEquals(intent(KEY)?.state, "closed-observed");
});

test("observeOpen: an intent that changed after the sample is never settled", async () => {
  const { data, intent } = closeIntentDb([{ pr_key: KEY }]);
  await requestClose(data, KEY, "h1");
  const requestedAt = Date.parse(String(intent(KEY)?.requested_at));
  // Stale request sampled; a concurrent nudge confirms the close before the settle.
  const obs = await observeOpen(
    data,
    KEY,
    async () => {
      await data.open().exec(`UPDATE pr_close_intents SET state = 'closed-observed', updated_at = 'later' WHERE pr_key = ?`, [KEY]);
      return true;
    },
    requestedAt + CLOSE_REQUEST_LEASE_MS,
  );
  assertEquals(obs.kind, "in-flight");
  assertEquals(intent(KEY)?.state, "closed-observed");
});

// PR #1791 review: every write shares one SQLite connection, so a transition must not run while another
// handler's transaction is open (it would join it and roll back with it).
test("close-intent writes wait for the process-wide transaction queue", async () => {
  const { data, intent } = closeIntentDb([{ pr_key: KEY }]);
  let release: () => void = () => undefined;
  const held = serialSection(() => new Promise<void>((r) => (release = r)));
  const writes = [requestClose(data, KEY, "h1"), confirmClosed(data, KEY, "h1"), recordNudgedHead(data, KEY, "h1")];
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(intent(KEY), undefined, "no write ran while the queue was held");
  release();
  await held;
  await Promise.all(writes);
  assertEquals(intent(KEY)?.state, "closed-observed");
  assertEquals(await settleCloseIntent(data, KEY, "h1", ["closed-observed"]), true);
});

// PR #1791 review: a head SHA does not identify a close attempt. An expired request A retried for the SAME
// head as request B must never let A's late cleanup settle, confirm or guard B's intent.
test("closeIntent: a same-head retry's intent is isolated from the earlier attempt's generation", async () => {
  const { data, intent } = closeIntentDb([{ pr_key: KEY }]);
  assertEquals(await requestClose(data, KEY, "h1", { requestId: "B" }), true);
  assertEquals(await settleCloseIntent(data, KEY, "h1", ["close-requested"], "A"), false, "A's disproven-close cleanup");
  assertEquals(await closeIntentGuard(data, KEY, "h1", ["close-requested"], LIVE, "A")(), false, "A's guard");
  assertEquals(await closeIntentGuard(data, KEY, "h1", ["close-requested"], LIVE, () => "B")(), true, "B's guard");
  assertEquals(await completeNudge(data, KEY, "h1", ["close-requested", "closed-observed"], "A"), false, "A's completion");
  assertEquals(intent(KEY)?.request_id, "B");
  assertEquals(await confirmClosed(data, KEY, "h1", { closedSinceMs: 1 }, "B"), true);
  assertEquals(await completeNudge(data, KEY, "h1", ["closed-observed"], "B"), true);
  assertEquals(intent(KEY), undefined);
});

// PR #1791 interleaving test: A's request expired and was dropped, B requested, then A's close lands late.
// The PR is closed by A, so A's confirmation takes over B's unconfirmed request (it is the only recovery
// evidence); B's later cleanup can no longer settle it, and only A's generation recovers it.
test("closeIntent: a late confirmed close takes over another attempt's unconfirmed request", async () => {
  const { data, intent } = closeIntentDb([{ pr_key: KEY }]);
  assertEquals(await requestClose(data, KEY, "h2", { requestId: "B" }), true);
  assertEquals(await confirmClosed(data, KEY, "h1", { closedSinceMs: 1 }, "A"), true, "A's late confirm");
  assertEquals([intent(KEY)?.state, intent(KEY)?.head, intent(KEY)?.request_id, intent(KEY)?.closed_since_ms], ["closed-observed", "h1", "A", 1]);
  assertEquals(await closeIntentGuard(data, KEY, "h2", ["close-requested", "closed-observed"], LIVE, "B")(), false, "B's guard");
  assertEquals(await closeIntentGuard(data, KEY, "h1", ["closed-observed"], LIVE, "A")(), true, "A's guard");
  // A's recovery completes: B's parked request (its close may still land) is restored, not lost.
  assertEquals(await completeNudge(data, KEY, "h1", ["closed-observed"], "A"), true);
  assertEquals([intent(KEY)?.state, intent(KEY)?.head, intent(KEY)?.request_id, intent(KEY)?.pending_request_id], ["close-requested", "h2", "B", null]);
});

// PR #1791 review: after the takeover, A's reopen lands while its response is still awaited, then B closes
// and CONFIRMS before A settles. B's confirmation must be kept with its parked request (never rejected), so
// settling A restores B as `closed-observed` WITH its close evidence and B's recovery reopen is authorised.
test("closeIntent: a parked request confirmed before the takeover settles is restored confirmed with its evidence", async () => {
  const { data, intent } = closeIntentDb([{ pr_key: KEY }]);
  assertEquals(await requestClose(data, KEY, "h2", { requestId: "B" }), true);
  assertEquals(await confirmClosed(data, KEY, "h1", { closedSinceMs: 1 }, "A"), true, "A's late confirm takes over");
  assertEquals(await confirmClosed(data, KEY, "h2", { closedSinceMs: 2, closedEventId: 9 }, "B"), true, "B's confirm is kept with its parked request");
  assertEquals([intent(KEY)?.state, intent(KEY)?.head, intent(KEY)?.request_id, intent(KEY)?.closed_since_ms], ["closed-observed", "h1", "A", 1], "A's row is untouched");
  assertEquals(await confirmClosed(data, KEY, "h2", { closedSinceMs: 3 }, "B"), true, "idempotent; recorded evidence is never replaced");
  assertEquals(await settleCloseIntent(data, KEY, "h2", ["close-requested"], "B"), false, "a confirmed parked request is not dropped as unconfirmed");
  assertEquals(await completeNudge(data, KEY, "h1", ["closed-observed"], "A"), true);
  const b = await readCloseIntent(data, KEY);
  assertEquals([b?.state, b?.head, b?.request_id, b?.closed_since_ms, b?.closed_event_id], ["closed-observed", "h2", "B", 2, 9]);
  assertEquals(intent(KEY)?.pending_request_id, null);
  assertEquals(await closeIntentGuard(data, KEY, "h2", ["closed-observed"], LIVE, "B")(), true, "B's recovery may reopen");
  assertEquals(await completeNudge(data, KEY, "h2", ["closed-observed"], "B"), true);
  assertEquals(intent(KEY), undefined);
});

// PR #1791 review: A's reopen lands, parked B closes and confirms, then the process restarts before A
// settles (A's reopen response is lost). The PR's last close is B's, so a recovery bound only to A's
// evidence is refused forever. Recovery must reopen on B's confirmed parked evidence without A completing.
test("reopenNwfClosed: a confirmed parked request recovers after a restart lost the takeover's reopen", async () => {
  const { data, intent, pr } = closeIntentDb([{ pr_key: KEY }]);
  // A requested first; its request expired and was dropped before B requested.
  assertEquals(await requestClose(data, KEY, "h1", { requestId: "A" }), true);
  assertEquals(await settleCloseIntent(data, KEY, "h1", ["close-requested"], "A"), true);
  assertEquals(await requestClose(data, KEY, "h2", { requestId: "B" }), true);
  assertEquals(await confirmClosed(data, KEY, "h1", { closedSinceMs: 1 }, "A"), true);
  assertEquals(await confirmClosed(data, KEY, "h2", { closedSinceMs: 2, closedEventId: 9 }, "B"), true);
  const calls: number[] = [];
  // GitHub's last close is B's (event 9): only a reopen bound to B's evidence is accepted.
  const reopen = async (_r: string, _n: number, since: number, id: number | undefined, stillOwns?: () => Promise<boolean>) => {
    calls.push(since);
    return since === 2 && id === 9 && (stillOwns ? await stillOwns() : true);
  };
  const a = await readCloseIntent(data, KEY);
  if (a === null) throw new Error("intent");
  assertEquals(await reopenNwfClosed(data, a, reopen, "o/r", 1, LIVE), true, "B's parked evidence recovers the PR");
  assertEquals(calls, [1, 2]);
  assertEquals(intent(KEY), undefined, "A and B both settled");
  assertEquals(pr(KEY)?.fresh_head_run_head, "h2", "the newer head is recorded last");
  // An UNCONFIRMED parked request never authorises a reopen.
  const u = closeIntentDb([{ pr_key: KEY }]);
  assertEquals(await requestClose(u.data, KEY, "h2", { requestId: "B" }), true);
  assertEquals(await confirmClosed(u.data, KEY, "h1", { closedSinceMs: 1 }, "A"), true);
  const ua = await readCloseIntent(u.data, KEY);
  if (ua === null) throw new Error("intent");
  const seen: number[] = [];
  const refuse = async (_r: string, _n: number, s: number) => {
    seen.push(s);
    return false;
  };
  assertEquals(await reopenNwfClosed(u.data, ua, refuse, "o/r", 1, LIVE), false);
  assertEquals(seen, [1]);
  assertEquals(u.intent(KEY)?.request_id, "A", "nothing settled");
});

// A re-take-over parks a FRESH (unconfirmed) request: no stale parked confirmation survives it.
test("closeIntent: a newly parked request carries no earlier parked confirmation", async () => {
  const { data, intent } = closeIntentDb([{ pr_key: KEY }]);
  await requestClose(data, KEY, "h2", { requestId: "B" });
  await confirmClosed(data, KEY, "h1", { closedSinceMs: 1 }, "A");
  assertEquals(await settleCloseIntent(data, KEY, "h2", ["close-requested"], "B"), true);
  await completeNudge(data, KEY, "h1", ["closed-observed"], "A");
  assertEquals(intent(KEY), undefined);
  await requestClose(data, KEY, "h3", { requestId: "C" });
  await confirmClosed(data, KEY, "h1", { closedSinceMs: 4 }, "A2");
  assertEquals([intent(KEY)?.pending_request_id, intent(KEY)?.pending_confirmed, intent(KEY)?.pending_closed_since_ms], ["C", null, null]);
});

// PR #1791 review: the takeover above, driven through B's completion. A completion is ordered by its
// ORIGINATING request, so A's late completion (recorded after B requested) is still older than B: B's
// completion records h2 and settles its intent, instead of skipping h2 and allowing a second nudge of it.
test("closeIntent: after a takeover, the newer attempt's completion still records its head", async () => {
  const { data, intent, pr } = closeIntentDb([{ pr_key: KEY }]);
  assertEquals(await requestClose(data, KEY, "h1", { requestId: "A" }), true);
  assertEquals(await settleCloseIntent(data, KEY, "h1", ["close-requested"], "A"), true, "A's request expires");
  assertEquals(await requestClose(data, KEY, "h2", { requestId: "B" }), true);
  assertEquals(await confirmClosed(data, KEY, "h1", { closedSinceMs: 1 }, "A"), true, "A's late confirm");
  assertEquals(await completeNudge(data, KEY, "h1", ["closed-observed"], "A"), true);
  assertEquals(pr(KEY)?.fresh_head_run_head, "h1");
  assertEquals(await confirmClosed(data, KEY, "h2", { closedSinceMs: 2 }, "B"), true);
  assertEquals(await completeNudge(data, KEY, "h2", ["closed-observed"], "B"), true);
  assertEquals(pr(KEY)?.fresh_head_run_head, "h2", "B's newer head is recorded");
  assertEquals(intent(KEY), undefined);
  // A replayed completion of A can never overwrite it.
  assertEquals(await completeNudge(data, KEY, "h1", ["closed-observed"], "A"), false);
  assertEquals(pr(KEY)?.fresh_head_run_head, "h2");
});

// PR #1791 review: a legacy-converted intent's generation is backfilled into the attempt history, so a
// toggle nudge completing before the legacy intent is reconciled is still newer, and reconciling the
// legacy intent settles it without overwriting the newer head.
test("closeIntent: a converted legacy intent never overwrites a newer completed toggle head", async () => {
  const { data, intent, pr } = closeIntentDb([{ pr_key: KEY, fresh_head_run_head: "reopen-closed:h1@5" }]);
  const legacy = await readCloseIntent(data, KEY);
  assertEquals([legacy?.state, legacy?.head, legacy?.request_id?.startsWith("legacy-")], ["closed-observed", "h1", true]);
  const hist = await data.open().query(`SELECT 1 FROM "pr_close_attempts" WHERE "request_id" = ?`, [legacy?.request_id]);
  assertEquals(hist.length, 1, "the legacy generation is in the history");
  await recordCompletedToggleNudge(data, KEY, "h2");
  assertEquals(await completeNudge(data, KEY, "h1", ["closed-observed"], legacy?.request_id ?? undefined), true);
  assertEquals(pr(KEY)?.fresh_head_run_head, "h2");
  assertEquals(intent(KEY), undefined);
});

test("closeIntent: a parked request settled while taken over is dropped from the slot, then the row deletes", async () => {
  const { data, intent } = closeIntentDb([{ pr_key: KEY }]);
  await requestClose(data, KEY, "h2", { requestId: "B" });
  await confirmClosed(data, KEY, "h1", { closedSinceMs: 1 }, "A");
  assertEquals(await settleCloseIntent(data, KEY, "h2", ["close-requested"], "B"), true, "B's refused (already closed) close");
  assertEquals([intent(KEY)?.request_id, intent(KEY)?.pending_request_id], ["A", null]);
  assertEquals(await completeNudge(data, KEY, "h1", ["closed-observed"], "A"), true);
  assertEquals(intent(KEY), undefined);
});

// PR #1791 review: A expires, a newer nudge B completes (its row deleted), then A's delayed confirmation
// arrives. It must not resurrect A's intent; a late confirmation of the LATEST attempt is still recorded.
// PR #1791 interleaving test: a superseded attempt's late confirmation is genuine evidence that nwf closed
// the PR, so it IS recorded (dropping it stranded the PR closed and let it be abandoned). Its recovery then
// settles it under A's generation, which never records A's older head over B's newer completed one.
test("closeIntent: a superseded attempt's late confirmation keeps its evidence but never overwrites the newer head", async () => {
  const { data, intent, pr } = closeIntentDb([{ pr_key: KEY }]);
  assertEquals(await requestClose(data, KEY, "h1", { requestId: "A" }), true);
  assertEquals(await settleCloseIntent(data, KEY, "h1", ["close-requested"], "A"), true, "A expires");
  assertEquals(await requestClose(data, KEY, "h2", { requestId: "B" }), true);
  assertEquals(await confirmClosed(data, KEY, "h2", { closedSinceMs: 2 }, "B"), true);
  assertEquals(await completeNudge(data, KEY, "h2", ["closed-observed"], "B"), true, "B completes");
  assertEquals(await confirmClosed(data, KEY, "h1", { closedSinceMs: 1 }, "A"), true, "A's delayed confirm is recorded");
  assertEquals([intent(KEY)?.request_id, intent(KEY)?.state], ["A", "closed-observed"]);
  const late = await readCloseIntent(data, KEY);
  if (late === null) throw new Error("A's evidence was dropped");
  const reopened = await reopenNwfClosed(data, late, async (_r, _n, _s, _e, stillOwns) => (stillOwns ? stillOwns() : true), "o/r", 1, LIVE);
  assertEquals(reopened, true, "nwf reopens the PR its late close closed");
  assertEquals([intent(KEY), pr(KEY)?.fresh_head_run_head], [undefined, "h2"], "A settled, B's newer head kept");
});

// PR #1791 review: the completed head is recorded BEFORE the intent is deleted, so a failed record keeps
// the intent (the next pass settles it) and never deletes it with the head unrecorded.
test("closeIntent: completeNudge records the head first; a failed record leaves the intent", async () => {
  const ok = closeIntentDb([{ pr_key: KEY }]);
  await requestClose(ok.data, KEY, "h1", { requestId: "R" });
  assertEquals(await completeNudge(ok.data, KEY, "h1", ["close-requested"], "R"), true);
  assertEquals([ok.intent(KEY), ok.pr(KEY)?.fresh_head_run_head], [undefined, "h1"]);

  const bad = closeIntentDb([{ pr_key: KEY }]);
  await requestClose(bad.data, KEY, "h1", { requestId: "R" });
  bad.db.exec(`CREATE TRIGGER fail_record BEFORE UPDATE ON pull_requests BEGIN SELECT RAISE(ABORT, 'boom'); END`);
  await assertRejects(() => completeNudge(bad.data, KEY, "h1", ["close-requested"], "R"));
  assertEquals(bad.intent(KEY)?.state, "close-requested", "the intent survives a failed record");

  const open = closeIntentDb([{ pr_key: KEY }]);
  await confirmClosed(open.data, KEY, "h1", { closedSinceMs: 1 });
  open.db.exec(`CREATE TRIGGER fail_record BEFORE UPDATE ON pull_requests BEGIN SELECT RAISE(ABORT, 'boom'); END`);
  await observeOpen(open.data, KEY, OPEN).catch(() => undefined);
  assertEquals(open.intent(KEY)?.state, "closed-observed", "an OPEN reconciliation never deletes before recording");
});

// PR #1791 review: a delayed completion whose intent was already settled or replaced records NO head — it
// would otherwise overwrite a newer completed head and let that head be nudged again.
test("closeIntent: a stale completion records nothing (completeNudge and observeOpen)", async () => {
  const c = closeIntentDb([{ pr_key: KEY, fresh_head_run_head: "h2" }]);
  assertEquals(await completeNudge(c.data, KEY, "h1", ["closed-observed"], "A"), false);
  assertEquals(c.pr(KEY)?.fresh_head_run_head, "h2", "completeNudge without a matching intent");
  await requestClose(c.data, KEY, "h1", { requestId: "B" });
  assertEquals(await completeNudge(c.data, KEY, "h1", ["close-requested"], "A"), false);
  assertEquals(c.pr(KEY)?.fresh_head_run_head, "h2", "completeNudge for another generation");

  const o = closeIntentDb([{ pr_key: KEY, fresh_head_run_head: "h2" }]);
  await confirmClosed(o.data, KEY, "h1", { closedSinceMs: 1 }, "A");
  const obs = await observeOpen(o.data, KEY, async () => {
    // A concurrent same-head retry replaces the sampled generation before the settle.
    await o.data.open().exec(`UPDATE pr_close_intents SET request_id = 'B' WHERE pr_key = ?`, [KEY]);
    return true;
  });
  assertEquals(obs.kind, "in-flight");
  assertEquals([o.pr(KEY)?.fresh_head_run_head, o.intent(KEY)?.request_id], ["h2", "B"], "observeOpen records nothing for a changed intent");
});

// PR #1791 review: the ONE gate for treating a CLOSED read as terminal.
test("closedPrIsGone: only an empty intent read plus a fresh CLOSED re-read is gone; errors propagate", async () => {
  const { data } = closeIntentDb([{ pr_key: KEY }]);
  assertEquals(await closedPrIsGone(data, KEY, async () => true), true);
  assertEquals(await closedPrIsGone(data, KEY, async () => false), false, "reopened since the first read");
  await assertRejects(() => closedPrIsGone(data, KEY, async () => Promise.reject(new Error("gh down"))));
  // The gone verdict is a terminal claim for this owner: a replacement run (new owner) may close again.
  await data.open().exec(`UPDATE pull_requests SET process_key = 'p-next' WHERE pr_key = ?`, [KEY]);
  assertEquals(await requestClose(data, KEY, "h1"), true);
  let reread = false;
  assertEquals(await closedPrIsGone(data, KEY, async () => (reread = true)), false, "an intent is never gone");
  assertEquals(reread, false);
  const broken = { ...data, table: () => ({ get: async () => Promise.reject(new Error("db down")) }) };
  // biome-ignore lint/plugin: narrow failing table double
  await assertRejects(() => closedPrIsGone(broken as unknown as typeof data, KEY, async () => true));
});

// PR #1791 review: the terminal claim and a close request for the same owner are mutually exclusive.
test("closedPrIsGone: a gone verdict refuses a later close request for the same owner", async () => {
  const { data } = closeIntentDb([{ pr_key: KEY, process_key: "p1" }]);
  assertEquals(await closedPrIsGone(data, KEY, async () => true), true);
  assertEquals(await requestClose(data, KEY, "h1"), false, "no close may start for an owner already claimed terminal");
  assertEquals(await closedPrIsGone(data, KEY, async () => true), true, "the claim is idempotent");
});

test("closedPrIsGone: a close request queued before the claim commits wins", async () => {
  const { data } = closeIntentDb([{ pr_key: KEY, process_key: "p1" }]);
  let racing: Promise<boolean> | undefined;
  const gone = await closedPrIsGone(data, KEY, async () => {
    racing = serialSection(async () => true).then(() => requestClose(data, KEY, "h1"));
    await racing;
    return true;
  });
  assertEquals([gone, await racing], [false, true]);
});

// PR #1791 review: a close transition landing while the CLOSED re-read is in flight fences the decision.
test("closedPrIsGone: an intent committed during the re-read is not gone", async () => {
  const { data } = closeIntentDb([{ pr_key: KEY }]);
  assertEquals(await closedPrIsGone(data, KEY, async () => {
    await requestClose(data, KEY, "h1");
    return true;
  }), false);
});

test("closedPrIsGone: a full close/reopen/settle cycle during the re-read is not gone", async () => {
  const { data } = closeIntentDb([{ pr_key: KEY }]);
  assertEquals(await closedPrIsGone(data, KEY, async () => {
    await requestClose(data, KEY, "h1");
    await confirmClosed(data, KEY, "h1", { closedSinceMs: 1 });
    await settleCloseIntent(data, KEY, "h1", ["closed-observed"]);
    return true;
  }), false);
  assertEquals(await closedPrIsGone(data, KEY, async () => true), true, "the next quiet pass decides on settled state");
});

// PR #1791 review: a close starting after the FINAL intent read sampled empty (but before that read's
// continuation runs) must still fence the decision — the epoch is checked after the last await.
test("closedPrIsGone: a close starting after the final intent read samples empty is not gone", async () => {
  const { data } = closeIntentDb([{ pr_key: KEY }]);
  let reads = 0;
  let racing: Promise<boolean> | undefined;
  const racy = {
    ...data,
    table: <T extends Record<string, unknown>>(name: string, pk: string) => {
      const t = data.table<T>(name, pk);
      return {
        ...t,
        get: async (k: string) => {
          const r = await t.get(k);
          reads += 1;
          if (reads === 2) racing = requestClose(data, KEY, "h1");
          return r;
        },
      };
    },
  };
  // biome-ignore lint/plugin: racy table double
  assertEquals(await closedPrIsGone(racy as unknown as typeof data, KEY, async () => true), false);
  assertEquals(await racing, true);
});

// PR #1791 review: a transition QUEUED before the epoch sample (its enqueue-time bump is invisible to the
// gate) that executes while the final intent read is in flight must still fence — every writer bumps the
// epoch again at the write. One variant per queued writer.
for (const [name, prep, write] of [
  ["requestClose", async () => {}, (d: ReturnType<typeof closeIntentDb>["data"]) => requestClose(d, KEY, "h1")],
  ["confirmClosed", async () => {}, (d: ReturnType<typeof closeIntentDb>["data"]) => confirmClosed(d, KEY, "h1", { closedSinceMs: 1 })],
  [
    "settleCloseIntent",
    async (d: ReturnType<typeof closeIntentDb>["data"]) => {
      await requestClose(d, KEY, "h1");
    },
    (d: ReturnType<typeof closeIntentDb>["data"]) => settleCloseIntent(d, KEY, "h1", ["close-requested"]),
  ],
] as const) {
  test(`closedPrIsGone: a ${name} queued before the epoch sample and run during the final read is not gone`, async () => {
    const { data } = closeIntentDb([{ pr_key: KEY }]);
    await prep(data);
    let release: () => void = () => {};
    const held = serialSection(() => new Promise<void>((r) => (release = r)));
    const queued = write(data);
    let reads = 0;
    const racy = {
      ...data,
      table: <T extends Record<string, unknown>>(n: string, pk: string) => {
        const t = data.table<T>(n, pk);
        return {
          ...t,
          get: async (k: string) => {
            reads += 1;
            // The first read must see no intent (settle variant: hide the pre-existing row).
            const r = reads === 1 ? undefined : await t.get(k);
            if (reads === 2) {
              release();
              await held;
              await queued;
              return undefined;
            }
            return r;
          },
        };
      },
    };
    // biome-ignore lint/plugin: racy table double
    assertEquals(await closedPrIsGone(racy as unknown as typeof data, KEY, async () => true), false);
  });
}

// PR #1791 review: a transition whose epoch bump lands during the claim's OWN in-section intent read must
// fence the claim (the epoch is re-checked after that await, before the tombstone is written).
test("closedPrIsGone: a confirmation landing during the in-section read is not gone", async () => {
  const { data } = closeIntentDb([{ pr_key: KEY, process_key: "p1" }]);
  let reads = 0;
  let racing: Promise<boolean> | undefined;
  const racy = {
    ...data,
    table: <T extends Record<string, unknown>>(n: string, pk: string) => {
      const t = data.table<T>(n, pk);
      return {
        ...t,
        get: async (k: string) => {
          reads += 1;
          const r = await t.get(k);
          if (reads === 3) racing = confirmClosed(data, KEY, "h1", { closedSinceMs: 1 });
          return r;
        },
      };
    },
  };
  // biome-ignore lint/plugin: racy table double
  assertEquals(await closedPrIsGone(racy as unknown as typeof data, KEY, async () => true), false);
  assertEquals(await racing, true, "the late confirmation is recorded");
  const tomb = await data.open().query(`SELECT 1 FROM "${CLOSE_ATTEMPT_TABLE}" WHERE "request_id" LIKE 'terminal:%'`, []);
  assertEquals(tomb.length, 0, "no tombstone was written");
});

// PR #1791 review: an old run's gate never tombstones a replacement owner's generation.
// A superseded observation is not a terminal decision: it must stay pending, never authorise abandonment.
test("closedPrIsGone: a superseded owner's claim writes no tombstone and is not gone", async () => {
  const { data } = closeIntentDb([{ pr_key: KEY, process_key: "p2" }]);
  assertEquals(await closedPrIsGone(data, KEY, async () => true, "p1"), false, "superseded observation stays pending");
  assertEquals(await requestClose(data, KEY, "h1"), true, "the replacement may still nudge");
});

test("closedPrIsGone: a claim for the current owner succeeds", async () => {
  const { data } = closeIntentDb([{ pr_key: KEY, process_key: "p1" }]);
  assertEquals(await closedPrIsGone(data, KEY, async () => true, "p1"), true);
  assertEquals(await requestClose(data, KEY, "h1"), false);
});

async function assertRejects(fn: () => Promise<unknown>): Promise<void> {
  let threw = false;
  await fn().catch(() => {
    threw = true;
  });
  assertEquals(threw, true);
}

// PR #1791 review: a completed toggle/ready nudge (no close-attempt of its own) also supersedes an older
// close attempt, so A's delayed confirmation cannot recreate h1's intent over the newer h2.
test("closeIntent: a completed non-close nudge keeps an older attempt's late confirmation from overwriting its head", async () => {
  const { data, intent, pr } = closeIntentDb([{ pr_key: KEY }]);
  assertEquals(await requestClose(data, KEY, "h1", { requestId: "A" }), true);
  assertEquals(await settleCloseIntent(data, KEY, "h1", ["close-requested"], "A"), true, "A expires");
  await recordCompletedToggleNudge(data, KEY, "h2");
  assertEquals(await confirmClosed(data, KEY, "h1", { closedSinceMs: 1 }, "A"), true, "A's delayed confirm keeps its evidence");
  assertEquals((await observeOpen(data, KEY, OPEN)).kind, "nudged");
  assertEquals([intent(KEY), pr(KEY)?.fresh_head_run_head], [undefined, "h2"]);
});

// PR #1791 review: A's delayed confirmation lands BEFORE toggle B supersedes it, so A's intent survives B's
// completion. The OPEN reconciliation settles A's intent but must not record h1 over B's newer h2.
test("closeIntent: an intent recreated before a newer nudge's supersession never overwrites its head", async () => {
  const { data, intent, pr } = closeIntentDb([{ pr_key: KEY }]);
  assertEquals(await requestClose(data, KEY, "h1", { requestId: "A" }), true);
  assertEquals(await settleCloseIntent(data, KEY, "h1", ["close-requested"], "A"), true, "A expires");
  assertEquals(await confirmClosed(data, KEY, "h1", { closedSinceMs: 1 }, "A"), true, "A confirms while B awaits GitHub");
  await recordCompletedToggleNudge(data, KEY, "h2");
  const obs = await observeOpen(data, KEY, OPEN);
  assertEquals(obs.kind, "nudged");
  assertEquals([intent(KEY), pr(KEY)?.fresh_head_run_head], [undefined, "h2"], "A's evidence settled, B's head kept");
});

// PR #1791 review: only a COMPLETED nudge supersedes an older attempt. A expires, newer request B is refused
// or settled as a no-op (never completing a nudge), then A's delayed confirmation lands: it is genuine
// evidence that nwf closed the PR and must be recorded, or the app-closed PR reads as a person's close.
test("closeIntent: a newer attempt that never completed does not discard an older attempt's confirmation", async () => {
  for (const variant of ["refused", "no-op"] as const) {
    const { data, intent } = closeIntentDb([{ pr_key: KEY }]);
    assertEquals(await requestClose(data, KEY, "h1", { requestId: "A" }), true);
    assertEquals(await settleCloseIntent(data, KEY, "h1", ["close-requested"], "A"), true, "A expires");
    assertEquals(await requestClose(data, KEY, "h2", { requestId: "B" }), true);
    assertEquals(await settleCloseIntent(data, KEY, "h2", ["close-requested"], "B"), true, `B ${variant}: its intent is removed`);
    assertEquals(await confirmClosed(data, KEY, "h1", { closedSinceMs: 1 }, "A"), true, `${variant}: A's delayed confirm is kept`);
    assertEquals([intent(KEY)?.state, intent(KEY)?.request_id], ["closed-observed", "A"]);
  }
});

// PR #1791 review: an older completion whose newer attempt never completed still records its head.
test("closeIntent: an older completion records its head when the newer attempt never completed", async () => {
  const { data, pr } = closeIntentDb([{ pr_key: KEY }]);
  assertEquals(await requestClose(data, KEY, "h1", { requestId: "A" }), true);
  assertEquals(await confirmClosed(data, KEY, "h1", { closedSinceMs: 1 }, "A"), true);
  // B's request is refused while A's intent exists, so it adds no history; A completes.
  assertEquals(await requestClose(data, KEY, "h2", { requestId: "B" }), false);
  assertEquals(await completeNudge(data, KEY, "h1", ["closed-observed"], "A"), true);
  assertEquals(pr(KEY)?.fresh_head_run_head, "h1");
});

// PR #1791 review: a terminal claim whose retirement never finished (the run is still live and its PR is
// OPEN again past the lease) is revoked, so the live owner can nudge again; a fresh claim is kept.
test("observeOpen: a stale terminal claim for a still-live owner is revoked on a confirmed OPEN", async () => {
  const { data } = closeIntentDb([{ pr_key: KEY, process_key: "p1" }]);
  assertEquals(await closedPrIsGone(data, KEY, async () => true, "p1"), true);
  assertEquals((await observeOpen(data, KEY, OPEN)).kind, "none");
  assertEquals(await requestClose(data, KEY, "h1"), false, "an in-flight retirement keeps its claim");
  assertEquals((await observeOpen(data, KEY, async () => false, Date.now() + CLOSE_REQUEST_LEASE_MS + 1)).kind, "none");
  assertEquals(await requestClose(data, KEY, "h1"), false, "an unconfirmed OPEN revokes nothing");
  await observeOpen(data, KEY, OPEN, Date.now() + CLOSE_REQUEST_LEASE_MS + 1);
  assertEquals(await requestClose(data, KEY, "h1"), true, "the stale claim was revoked");
});

test("observeOpen: a terminal owner's claim is never revoked", async () => {
  const { data } = closeIntentDb([{ pr_key: KEY, process_key: "p1" }]);
  assertEquals(await closedPrIsGone(data, KEY, async () => true, "p1"), true);
  const dead = closeIntentDb([{ pr_key: KEY, process_key: "p1", status: "abandoned" }]);
  assertEquals(await closedPrIsGone(dead.data, KEY, async () => true, "p1"), true);
  await observeOpen(dead.data, KEY, OPEN, Date.now() + CLOSE_REQUEST_LEASE_MS + 1);
  const tomb = await dead.data.open().query(`SELECT 1 FROM "${CLOSE_ATTEMPT_TABLE}" WHERE "request_id" LIKE 'terminal:%'`, []);
  assertEquals(tomb.length, 1);
});

// PR #1791 review: re-acquiring an existing same-owner claim renews its lease, so OPEN reconciliation cannot
// revoke it while the new retirement it authorises is still running.
test("closedPrIsGone: re-acquiring an expired same-owner claim renews its lease", async () => {
  const { data } = closeIntentDb([{ pr_key: KEY, process_key: "p1" }]);
  assertEquals(await closedPrIsGone(data, KEY, async () => true, "p1"), true);
  const old = new Date(Date.now() - CLOSE_REQUEST_LEASE_MS - 60_000).toISOString();
  await data.open().exec(`UPDATE "${CLOSE_ATTEMPT_TABLE}" SET "requested_at" = ? WHERE "request_id" LIKE 'terminal:%'`, [old]);
  assertEquals(await closedPrIsGone(data, KEY, async () => true, "p1"), true);
  await observeOpen(data, KEY, OPEN);
  assertEquals(await requestClose(data, KEY, "h1"), false, "the renewed claim is still held");
});

// PR #1791 review: an observation of an OWNERLESS row is an explicit `null` expectation — an owner enrolled
// during the re-read fences the terminal claim instead of being claimed by it.
test("closedPrIsGone: a null expected owner is fenced by an owner enrolled during the re-read", async () => {
  const { data } = closeIntentDb([{ pr_key: KEY }]);
  assertEquals(await closedPrIsGone(data, KEY, async () => {
    await data.open().exec(`UPDATE pull_requests SET process_key = 'p-new' WHERE pr_key = ?`, [KEY]);
    return true;
  }, null), false);
  assertEquals(await requestClose(data, KEY, "h1"), true, "the newly enrolled owner holds no terminal claim");
  const quiet = closeIntentDb([{ pr_key: KEY }]);
  assertEquals(await closedPrIsGone(quiet.data, KEY, async () => true, null), true, "still ownerless → gone");
});

// PR #1791 review: a confirmation that starts while the terminal claim's writes are awaited bumps the epoch
// before it queues, so the claim must re-check the epoch at EVERY successful return (owner-bound and not).
for (const owner of [undefined, "p1"] as const) {
  test(`closedPrIsGone: a confirmation starting during the claim writes fences the claim (owner ${owner ?? "unbound"})`, async () => {
    const { data } = closeIntentDb([{ pr_key: KEY, process_key: "p1" }]);
    const inner = data.open();
    let pending: Promise<unknown> | null = null;
    const fenced = {
      ...data,
      open: () => ({
        ...inner,
        exec: async (sql: string, params?: unknown[]) => {
          if (pending === null && sql.startsWith("INSERT OR IGNORE")) pending = confirmClosed(data, KEY, "h1");
          return inner.exec(sql, params as never);
        },
        query: (sql: string, params?: unknown[]) => inner.query(sql, params as never),
      }),
    } as typeof data;
    assertEquals(await closedPrIsGone(fenced, KEY, async () => true, owner), false);
    await pending;
  });
}

// Issue #1865: the close-attempt history records when a request was first confirmed CLOSED and when it was
// dropped as never-closed, so the lease can be measured against real close latency.
function attemptTimings(db: import("node:sqlite").DatabaseSync, requestId: string): Record<string, unknown> | undefined {
  const row = db.prepare(`SELECT first_closed_at, dropped_never_closed_at FROM ${CLOSE_ATTEMPT_TABLE} WHERE request_id = ?`).get(requestId);
  return row === undefined ? undefined : { ...row };
}

test("close attempt timings (issue #1865): the first confirming CLOSED read is stamped once, at the read's time", async () => {
  const { data, db } = closeIntentDb([{ pr_key: KEY }]);
  await requestClose(data, KEY, "h1", { requestId: "r1" });
  assertEquals(attemptTimings(db, "r1"), { first_closed_at: null, dropped_never_closed_at: null });
  assertEquals(await confirmClosed(data, KEY, "h1", { closedSinceMs: 1, closedEventId: 2, observedAt: "t-read" }, "r1"), true);
  assertEquals(attemptTimings(db, "r1")?.first_closed_at, "t-read");
  assertEquals(await confirmClosed(data, KEY, "h1", { closedSinceMs: 1, closedEventId: 2, observedAt: "t-later" }, "r1"), true);
  assertEquals(attemptTimings(db, "r1")?.first_closed_at, "t-read", "a later confirmation never moves the first one");
});

test("close attempt timings (issue #1865): a confirmation with no confirming read stamps nothing", async () => {
  const { data, db } = closeIntentDb([{ pr_key: KEY }]);
  await requestClose(data, KEY, "h1", { requestId: "r1" });
  assertEquals(await confirmClosed(data, KEY, "h1", undefined, "r1"), true);
  assertEquals(await confirmClosed(data, KEY, "h1", { closedSinceMs: 1 }, "r1"), true);
  assertEquals(attemptTimings(db, "r1")?.first_closed_at, null);
});

test("close attempt timings (issue #1865): a confirmation without a generation stamps the intent's attempt", async () => {
  const { data, db } = closeIntentDb([{ pr_key: KEY }]);
  await requestClose(data, KEY, "h1", { requestId: "r1" });
  assertEquals(await confirmClosed(data, KEY, "h1", { closedSinceMs: 1, observedAt: "t" }), true);
  assertEquals(attemptTimings(db, "r1")?.first_closed_at, "t");
});

test("close attempt timings (issue #1865): an OPEN read past the lease stamps the drop; inside it, nothing", async () => {
  const { data, db, intent } = closeIntentDb([{ pr_key: KEY }]);
  await requestClose(data, KEY, "h1", { requestId: "r1" });
  const requestedAt = Date.parse(String(intent(KEY)?.requested_at));
  assertEquals((await observeOpen(data, KEY, OPEN, requestedAt + 1)).kind, "in-flight");
  assertEquals(attemptTimings(db, "r1"), { first_closed_at: null, dropped_never_closed_at: null });
  assertEquals((await observeOpen(data, KEY, OPEN, requestedAt + CLOSE_REQUEST_LEASE_MS)).kind, "never-closed");
  const t = attemptTimings(db, "r1");
  assertEquals([t?.first_closed_at, typeof t?.dropped_never_closed_at], [null, "string"]);
});

test("close attempt timings (issue #1865): a nudged (confirmed) settle is not a never-closed drop", async () => {
  const { data, db } = closeIntentDb([{ pr_key: KEY }]);
  await requestClose(data, KEY, "h1", { requestId: "r1" });
  await confirmClosed(data, KEY, "h1", undefined, "r1");
  assertEquals((await observeOpen(data, KEY, OPEN)).kind, "nudged");
  assertEquals(attemptTimings(db, "r1")?.dropped_never_closed_at, null);
});

// Issue #1865 / PR #1928 review: a timing stamp is best-effort and runs only AFTER its transition committed, so a
// failed stamp never blocks the transition, and a failed transition never records a stamp.
function failingOn(data: ReturnType<typeof closeIntentDb>["data"], match: RegExp): typeof data {
  const open = () => {
    const src = data.open();
    return { ...src, exec: async (sql: string, params?: unknown[]) => (match.test(sql) ? Promise.reject(new Error("crash")) : src.exec(sql, params)) };
  };
  return { ...data, open } as typeof data;
}

test("close attempt timings (PR #1928): a failed first_closed_at stamp never blocks the confirmation", async () => {
  const { data, db, intent } = closeIntentDb([{ pr_key: KEY }]);
  await requestClose(data, KEY, "h1", { requestId: "r1" });
  assertEquals(await confirmClosed(failingOn(data, /first_closed_at/), KEY, "h1", { closedSinceMs: 1, closedEventId: 2, observedAt: "t" }, "r1"), true);
  assertEquals(intent(KEY)?.state, "closed-observed", "the confirmation commits; only the sample is lost");
  assertEquals(attemptTimings(db, "r1")?.first_closed_at, null);
});

test("close attempt timings (PR #1928): a failed request-id lookup for the stamp never blocks the confirmation", async () => {
  const { data, intent } = closeIntentDb([{ pr_key: KEY }]);
  await requestClose(data, KEY, "h1", { requestId: "r1" });
  const failingRead = { ...data, table: () => ({ get: async () => Promise.reject(new Error("crash")) }) } as unknown as typeof data;
  assertEquals(await confirmClosed(failingRead, KEY, "h1", { closedSinceMs: 1, closedEventId: 2, observedAt: "t" }), true);
  assertEquals(intent(KEY)?.state, "closed-observed", "the confirmation commits; only the sample is lost");
});

test("close attempt timings (PR #1928): a failed drop stamp never blocks the settle", async () => {
  const { data, db, intent } = closeIntentDb([{ pr_key: KEY }]);
  await requestClose(data, KEY, "h1", { requestId: "r1" });
  const requestedAt = Date.parse(String(intent(KEY)?.requested_at));
  assertEquals((await observeOpen(failingOn(data, /dropped_never_closed_at/), KEY, OPEN, requestedAt + CLOSE_REQUEST_LEASE_MS)).kind, "never-closed");
  assertEquals(intent(KEY), undefined, "the expired request settles");
  assertEquals(attemptTimings(db, "r1")?.dropped_never_closed_at, null);
});

test("close attempt timings (PR #1928): no stamp opens a transaction on the shared connection", async () => {
  const { data } = closeIntentDb([{ pr_key: KEY }]);
  const seen: string[] = [];
  const spy = { ...data, open: () => { const src = data.open(); return { ...src, exec: async (sql: string, params?: unknown[]) => { seen.push(sql); return src.exec(sql, params); } }; } } as typeof data;
  await requestClose(spy, KEY, "h1", { requestId: "r1" });
  await confirmClosed(spy, KEY, "h1", { closedSinceMs: 1, closedEventId: 2, observedAt: "t" }, "r1");
  assertEquals(seen.filter((s) => /^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(s)), []);
});

test("close attempt timings (PR #1928): a failed settle rolls back the drop stamp", async () => {
  const { data, db, intent } = closeIntentDb([{ pr_key: KEY }]);
  await requestClose(data, KEY, "h1", { requestId: "r1" });
  const requestedAt = Date.parse(String(intent(KEY)?.requested_at));
  await observeOpen(failingOn(data, /^DELETE FROM/), KEY, OPEN, requestedAt + CLOSE_REQUEST_LEASE_MS).catch(() => undefined);
  assertEquals(intent(KEY)?.state, "close-requested");
  assertEquals(attemptTimings(db, "r1")?.dropped_never_closed_at, null, "no drop is recorded for a live request");
});
