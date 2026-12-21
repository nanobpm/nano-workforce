// Issue #1782: every transition of the close-intent state machine is idempotent and conditional, and the
// forward migration converts the legacy reopen markers.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { closeIntentDb } from "../test/closeIntentDb.ts";
import {
  CLOSE_REQUEST_LEASE_MS,
  classifyClosedObservation,
  classifyOpenObservation,
  confirmClosed,
  observeOpen,
  readCloseIntent,
  recordNudgedHead,
  requestClose,
  settleCloseIntent,
} from "./closeIntent.ts";

const KEY = "o/r#1";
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
  assertEquals((await observeOpen(data, KEY, requestedAt + 1)).kind, "in-flight");
  assertEquals(intent(KEY)?.state, "close-requested");
  assertEquals((await observeOpen(data, KEY, requestedAt + CLOSE_REQUEST_LEASE_MS)).kind, "never-closed");
  assertEquals(intent(KEY), undefined);
  await confirmClosed(data, KEY, "h2");
  assertEquals((await observeOpen(data, KEY)).kind, "nudged");
  assertEquals(intent(KEY), undefined);
});

test("recordNudgedHead: records the head but never overwrites a draft-toggle marker", async () => {
  const d = closeIntentDb([
    { pr_key: "a#1", fresh_head_run_head: null },
    { pr_key: "a#2", fresh_head_run_head: "toggle-pending:h0@1" },
    { pr_key: "a#3", fresh_head_run_head: "toggle-converted:h0@1" },
    { pr_key: "a#4", fresh_head_run_head: "h0" },
  ]);
  for (const k of ["a#1", "a#2", "a#3", "a#4"]) await recordNudgedHead(d.data, k, "h1");
  assertEquals(
    ["a#1", "a#2", "a#3", "a#4"].map((k) => d.pr(k)?.fresh_head_run_head),
    ["h1", "toggle-pending:h0@1", "toggle-converted:h0@1", "h1"],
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
