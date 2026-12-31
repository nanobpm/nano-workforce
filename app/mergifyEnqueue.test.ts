import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assertEquals } from "../test/assert.ts";
import { awaitMergifyEnqueue, classifyMergifyEnqueue, classifyMergifyReply, mergifyCheckSighting, mergifyCommentSighting, mergifyQueueState } from "./mergifyEnqueue.ts";
import type { IssueComment } from "./issuePrLink.ts";

const posted = "2026-12-05T06:27:47Z";
const c = (login: string, body: string, createdAt: string, id = 1) => ({ id, login, body, association: "NONE", createdAt });

test("classifyMergifyEnqueue: no Mergify reply after the post is pending", () => {
  assertEquals(classifyMergifyEnqueue([c("mergify[bot]", "Queue requested", "2026-12-05T04:45:54Z")], posted).kind, "pending");
  assertEquals(classifyMergifyEnqueue([c("jwulf", "@mergifyio queue", "2026-12-05T06:27:47Z")], posted).kind, "pending");
});

test("classifyMergifyEnqueue: confirmed / rejected replies (newest wins)", () => {
  assertEquals(classifyMergifyEnqueue([c("mergify[bot]", "Queue requested — status below", "2026-12-05T06:27:57Z")], posted).kind, "confirmed");
  assertEquals(classifyMergifyEnqueue([c("mergify[bot]", "### 🛑 Queue command cancelled", "2026-12-05T06:28:00Z")], posted).kind, "rejected");
  assertEquals(
    classifyMergifyEnqueue(
      [c("mergify[bot]", "Queue requested", "2026-12-05T06:27:57Z", 1), c("mergify[bot]", "🛑 The queue request has been cancelled", "2026-12-05T06:30:00Z", 2)],
      posted,
    ).kind,
    "rejected",
  );
});

test("awaitMergifyEnqueue: polls until a reply, and reports unconfirmed on timeout", async () => {
  let n = 0;
  const v = await awaitMergifyEnqueue({
    postedAt: posted,
    readComments: async () => (++n < 3 ? [] : [c("mergify[bot]", "Queue requested", "2026-12-05T06:27:57Z")]),
    timeoutMs: 1000,
    pollMs: 1,
  });
  assertEquals(v.kind, "confirmed");
  const u = await awaitMergifyEnqueue({ postedAt: posted, readComments: async () => null, timeoutMs: 5, pollMs: 1 });
  assertEquals(u.kind, "unconfirmed");
});

test("awaitMergifyEnqueue: the deadline bounds a slow comment read (escalates on time)", async () => {
  const started = Date.now();
  const u = await awaitMergifyEnqueue({
    postedAt: posted,
    readComments: () => new Promise(() => {}), // never resolves
    timeoutMs: 50,
    pollMs: 1,
  });
  assertEquals(u.kind, "unconfirmed");
  assertEquals(Date.now() - started < 1000, true);
});

test("classifyMergifyEnqueue #1165: check NAMES in a successful status never read as a rejection", () => {
  const body = 'Queue requested\n\n- [X] `check-success = error handling`\n- [X] `check-success = failed-build-guard`';
  assertEquals(classifyMergifyEnqueue([c("mergify[bot]", body, "2026-12-05T06:27:57Z")], posted).kind, "confirmed");
  const structured = '<!-- {"state": "queued"} -->\n### Waiting\n- `check-success = error handling`';
  assertEquals(classifyMergifyEnqueue([c("mergify[bot]", structured, "2026-12-05T06:27:57Z")], posted).kind, "confirmed");
  const dequeued = '<!-- {"state": "dequeued"} -->\nThe pull request has been dequeued';
  assertEquals(classifyMergifyEnqueue([c("mergify[bot]", dequeued, "2026-12-05T06:27:57Z")], posted).kind, "rejected");
});

test("classifyMergifyReply #1165: a quoted command echo is never the result headline", () => {
  // Mergify's real cancellation reply (nano-bpm#2507) starts with a `> \`queue\`` echo.
  const cancelled =
    "> `queue`\n\n#### 🛑 The queue request has been cancelled: new commits were pushed\n\n<details>\n\n@jwulf pushed after `queue` was requested.\n\n</details>\n";
  assertEquals(classifyMergifyReply(cancelled), "rejected");
  assertEquals(classifyMergifyReply("> `queue`\n\n## Queue requested\n"), "confirmed");
  assertEquals(classifyMergifyReply("> `queue`\n"), null);
});

test("classifyMergifyEnqueue #1165: a prior command's reply inside the skew window never answers the new command", () => {
  // Old reply (id 10) lands in the same second as the new post; the new command is id 11.
  const comments = [
    c("jwulf", "@mergifyio queue", "2026-12-05T06:27:46Z", 9),
    c("mergify[bot]", "### 🛑 Queue command cancelled", "2026-12-05T06:27:47Z", 10),
    c("jwulf", "@mergifyio queue", "2026-12-05T06:27:47Z", 11),
  ];
  assertEquals(classifyMergifyEnqueue(comments, posted, "@mergifyio queue").kind, "pending");
  const confirmed = [...comments, c("mergify[bot]", "Queue requested", "2026-12-05T06:27:48Z", 12)];
  assertEquals(classifyMergifyEnqueue(confirmed, posted, "@mergifyio queue").kind, "confirmed");
  // A confirmation for the old command never confirms the new one either.
  const oldOk = [comments[0], c("mergify[bot]", "Queue requested", "2026-12-05T06:27:47Z", 10), comments[2]];
  assertEquals(classifyMergifyEnqueue(oldOk, posted, "@mergifyio queue").kind, "pending");
});

test("classifyMergifyEnqueue #1165: the saved command id anchors replies, so a LATER identical command never hides our confirmation", () => {
  const comments = [
    c("jwulf", "@mergifyio queue", "2026-12-05T06:27:47Z", 100),
    c("mergify[bot]", "Queue requested", "2026-12-05T06:27:50Z", 101),
    c("maintainer", "@mergifyio queue", "2026-12-05T06:30:00Z", 102),
  ];
  // Text-only anchoring picks #102 and loses #101 (the defect); the saved id keeps it.
  assertEquals(classifyMergifyEnqueue(comments, posted, "@mergifyio queue", 100).kind, "confirmed");
});

test("an unposted command (no saved id, no matching command comment) is never confirmed by an older ack", () => {
  const posted = "2026-12-05T06:27:56Z";
  // A prior attempt's ack lands inside the skew window, but OUR command was never posted (crash after
  // the write-ahead reservation): without an anchor it must stay pending, not confirm.
  const stale = [c("mergify[bot]", "Queue requested", "2026-12-05T06:27:56Z")];
  assertEquals(classifyMergifyEnqueue(stale, posted, "@mergifyio queue").kind, "pending");
  assertEquals(classifyMergifyEnqueue(stale, posted, "@mergifyio queue", null).kind, "pending");
});

// Issue #1216: the real Mergify bodies that produced false `unconfirmed` / `rejected` escalations.
for (const [body, want] of [
  ["☑️ Command `queue` ignored because it is already running from a previous command.", "confirmed"],
  ["Waiting for the failed checks of #2973", "confirmed"],
  ["Entered the queue", "confirmed"],
  ["Left the queue · `formal (tlc)` failed", "rejected"],
  ["✅ Merged into main", "confirmed"],
] as const) {
  test(`classifyMergifyReply #1216: ${JSON.stringify(body)} → ${want}`, () => {
    assertEquals(classifyMergifyReply(body), want);
  });
}

test("mergifyQueueState #1216: the newest EDIT of the status comment wins", () => {
  const status = (body: string, updatedAt: string) => ({ ...c("mergify[bot]", body, "2026-01-01T00:00:05Z", 2), updatedAt });
  assertEquals(mergifyQueueState([status("Entered the queue", "2026-01-01T00:00:05Z")]).kind, "queued");
  assertEquals(mergifyQueueState([status("✅ Merged into main", "2026-01-01T00:40:00Z")]).kind, "merged");
  assertEquals(mergifyQueueState([status("Left the queue · `formal (tlc)` failed", "2026-01-01T00:40:00Z")]).kind, "left");
  assertEquals(mergifyQueueState([c("someone", "Entered the queue", "2026-01-01T00:00:05Z")]).kind, "unknown");
});

test("classifyMergifyEnqueue #1216: a status comment edited to Merged after the enqueue window confirms", () => {
  const cmd = c("jwulf", "@mergifyio queue", "2026-01-01T00:00:00Z", 10);
  // Created by a PRIOR command (older id, before the window), edited in place after our command.
  const status = { ...c("mergify[bot]", "✅ Merged into main", "2025-12-31T23:00:00Z", 5), updatedAt: "2026-01-01T00:30:00Z" };
  assertEquals(classifyMergifyEnqueue([cmd, status], "2026-01-01T00:00:00Z", "@mergifyio queue", 10).kind, "confirmed");
});

test("mergifyQueueState: scoped to the current enqueue, ignoring stale and 'already running' notices", () => {
  const status = (body: string, at: string, id = 2) => ({ ...c("mergify[bot]", body, at, id), updatedAt: at });
  // A status comment from an earlier enqueue cycle is stale once a newer enqueue happened.
  assertEquals(mergifyQueueState([status("Entered the queue", "2026-01-01T00:00:05Z")], "2026-01-02T00:00:00Z").kind, "unknown");
  assertEquals(mergifyQueueState([status("Entered the queue", "2026-01-02T00:00:05Z")], "2026-01-02T00:00:00Z").kind, "queued");
  // An "already running" notice answers a duplicate command; it is not queue state.
  assertEquals(mergifyQueueState([status("The command `queue` is ignored because it is already running", "2026-01-02T00:00:05Z")]).kind, "unknown");
  // Unparseable scope fails closed.
  assertEquals(mergifyQueueState([status("Entered the queue", "2026-01-02T00:00:05Z")], "").kind, "unknown");
});

test("classifyMergifyEnqueue #1220: an edit in the same second as a sub-second post is an acknowledgement", () => {
  const cmd = { ...c("jwulf", "@mergifyio queue", "2026-01-01T00:00:00Z", 10) };
  const status = { ...c("mergify[bot]", "Entered the queue", "2025-12-31T23:00:00Z", 5), updatedAt: "2026-01-01T00:00:00Z" };
  assertEquals(classifyMergifyEnqueue([status, cmd], "2026-01-01T00:00:00.750Z", "@mergifyio queue", 10).kind, "confirmed");
});

test("classifyMergifyEnqueue #1220: an unedited older reply (updatedAt == createdAt) never bypasses the anchor", () => {
  const old = { ...c("mergify[bot]", "Entered the queue", "2026-01-01T00:00:00Z", 5), updatedAt: "2026-01-01T00:00:00Z" };
  assertEquals(classifyMergifyEnqueue([old], "2026-01-01T00:00:00.500Z", "@mergifyio queue", 10).kind, "pending");
});

test("mergifyQueueState/classify #1220: a superseded report linking its replacement is never the active one", () => {
  const live = { ...c("mergify[bot]", "Entered the queue", "2026-01-01T00:10:00Z", 20), updatedAt: "2026-01-01T00:10:00Z" };
  const old = {
    ...c("mergify[bot]", "🛑 Left the queue · superseded by https://github.com/o/r/pull/1#issuecomment-20", "2026-01-01T00:00:00Z", 5),
    updatedAt: "2026-01-01T00:20:00Z",
  };
  assertEquals(mergifyQueueState([old, live]).kind, "queued");
  assertEquals(classifyMergifyEnqueue([old, live], "2026-01-01T00:09:00Z", "@mergifyio queue", 15).kind, "confirmed");
});

test("mergifyQueueState PR #1137 review: a command refusal is membership-neutral, never `left`", () => {
  const m = (body: string, id = 9, at = "2026-01-01T00:00:00Z"): IssueComment => ({ id, login: "mergify[bot]", body, association: "NONE", createdAt: at });
  assertEquals(mergifyQueueState([m("## Command not allowed\nnope")]).kind, "unknown");
  // A refusal of an unrelated command after a queue report does not mask the PR still being queued.
  const queued = m("Entered the queue", 5, "2026-01-01T00:00:00Z");
  assertEquals(mergifyQueueState([queued, m("> rebase\n\n## Command not allowed\nnope", 9, "2026-01-01T00:05:00Z")]).kind, "queued");
  assertEquals(mergifyQueueState([m("Left the queue · `ci` failed")]).kind, "left");
});

test("awaitMergifyEnqueue aborts a comment read that overruns the bound (issue #1430)", async () => {
  let seen: AbortSignal | undefined;
  const v = await awaitMergifyEnqueue({
    readComments: (signal) => {
      seen = signal;
      return new Promise(() => {});
    },
    postedAt: new Date().toISOString(),
    command: "@mergifyio queue",
    timeoutMs: 30,
    pollMs: 5,
  });
  assertEquals(v.kind, "unconfirmed");
  // The abandoned read is cancelled, never left running behind the caller's lock release.
  assertEquals(seen?.aborted, true);
});

// Issue #2097: the real status comments of four PRs at the moment each was escalated as "not queued".
const queuedFixture = (pr: number) => readFileSync(new URL(`../test/fixtures/mergify/queued-${pr}.md`, import.meta.url), "utf8");
for (const [pr, headline] of [[4985, "Testing"], [5026, "Testing"], [5027, "Bisecting to identify the failing pull request"], [5029, "Testing"]] as const) {
  test(`mergifyQueueState #2097: PR ${pr}'s "${headline}" status is queued, and its headline is readable`, () => {
    const older = c("mergify[bot]", "Queue requested — [the merge queue status](https://github.com/o/r/pull/1#issuecomment-20) continues in another comment.", "2026-12-30T19:00:00Z", 10);
    const s = mergifyQueueState([older, c("mergify[bot]", queuedFixture(pr), "2026-12-30T20:11:18Z", 20)]);
    assertEquals(s.kind, "queued");
    assertEquals(s.kind === "queued" && s.detail.startsWith(`### ${headline}`), true);
  });
}

const payload = (over: Record<string, unknown>, headline: string) =>
  `<!---\nDO NOT EDIT\n-*- Mergify Payload -*-\n${JSON.stringify({ version: 1, queued_at: "2026-12-30T20:11:17+00:00", ...over })}\n-*- Mergify Payload End -*-\n-->\n\n### <picture><img alt="failed"></picture> ${headline}`;

test("classifyMergifyReply #2097: every in-queue state is confirmed, whatever its name or headline", () => {
  for (const [state, headline] of [
    ["bisecting", "Bisecting to identify the failing pull request"],
    ["checking", "Checks aborted · will be requeued automatically"],
    ["checking", "Passed · merging"],
    ["a_state_added_later", "Something failed elsewhere"],
  ] as const) {
    assertEquals(classifyMergifyReply(payload({ state }, headline)), "confirmed", `${state}: ${headline}`);
  }
  // A PR that left the queue never reads as queued, even under an unknown state.
  assertEquals(classifyMergifyReply(payload({ state: "a_state_added_later", left_at: "2026-12-30T22:00:00+00:00" }, "Gone")), null);
  assertEquals(classifyMergifyReply(payload({ state: "a_state_added_later", queued_at: null }, "Not in yet")), null);
  assertEquals(classifyMergifyReply(payload({ state: "dequeued" }, "Left the queue")), "rejected");
});

test("mergify sightings #2097: say what Mergify reported and whether it shows an enqueue", () => {
  const odd = c("mergify[bot]", payload({ state: "odd", left_at: "2026-12-30T22:00:00+00:00" }, "Gone"), "2026-12-30T20:00:00Z", 1);
  const refused = c("mergify[bot]", "## Command not allowed", "2026-12-30T21:00:00Z", 2);
  const offer = c("mergify[bot]", "Tick the box to record a queue request for this pull request", "2026-12-30T21:00:00Z", 3);
  assertEquals(mergifyCommentSighting([]), null);
  assertEquals(mergifyCommentSighting([refused, odd]), { detail: "Mergify's comment (state `odd`) reads: ### Gone", queueSeen: true });
  assertEquals(mergifyCommentSighting([refused])?.queueSeen, false);
  assertEquals(mergifyCommentSighting([offer])?.queueSeen, false);
  assertEquals(mergifyCheckSighting({ status: "in_progress", title: "Running merge queue checks" }).queueSeen, true);
  assertEquals(mergifyCheckSighting({ status: "completed", title: "Dequeued — checks failed" }).queueSeen, true);
  assertEquals(mergifyCheckSighting({ status: "completed", title: "Merge queue is ready" }).queueSeen, false);
  assertEquals(mergifyCheckSighting({ status: "completed", title: "Waiting for queue conditions to match" }).queueSeen, false);
});
