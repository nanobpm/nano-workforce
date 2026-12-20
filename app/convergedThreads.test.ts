import assert from "node:assert/strict";
import { test } from "node:test";
import { convergedThreadIds, hasRecordedDisposition, resolveConvergedThreads } from "./convergedThreads.ts";
import { parseReviewThreadsPage, type ReviewThread } from "./github.ts";

const AGENT = "Fixed in abc123.\n\n<!-- nano-agent -->";
const t = (id: string, bodies: string[], extra: Partial<ReviewThread> = {}): ReviewThread => ({ id, isResolved: false, path: "a.ts", bodies, ...extra });

test("a finding answered by the agent with nothing since has a recorded disposition", () => {
  assert.equal(hasRecordedDisposition(t("T1", ["finding", AGENT])), true);
});

test("threads without a recorded disposition are left for review", () => {
  assert.equal(hasRecordedDisposition(t("T", ["finding"])), false, "no reply");
  assert.equal(hasRecordedDisposition(t("T", ["finding", AGENT, "I disagree"])), false, "re-opened after reply");
  assert.equal(hasRecordedDisposition(t("T", ["finding", "human reply"])), false, "non-agent reply");
  assert.equal(hasRecordedDisposition(t("T", [AGENT, AGENT])), false, "agent-rooted thread");
  assert.equal(hasRecordedDisposition(t("T", ["finding", "> <!-- nano-agent -->\nquoted"])), false, "quoted marker");
  assert.equal(hasRecordedDisposition(t("T", ["finding", AGENT], { commentsTruncated: true })), false, "truncated");
  assert.equal(hasRecordedDisposition(t("T", ["finding", AGENT], { isResolved: true })), false, "already resolved");
  const { id: _id, ...noId } = t("T", ["finding", AGENT]);
  assert.equal(hasRecordedDisposition(noId), false, "no node id");
});

test("resolveConvergedThreads resolves only dispositioned threads and keeps failures open", async () => {
  const calls: string[] = [];
  const threads = [t("A", ["f", AGENT]), t("B", ["f"]), t("C", ["f", AGENT])];
  assert.deepEqual(convergedThreadIds(threads), ["A", "C"]);
  const out = await resolveConvergedThreads(threads, async (id) => {
    calls.push(id);
    if (id === "C") throw new Error("boom");
    return true;
  });
  assert.deepEqual(calls, ["A", "C"]);
  assert.equal(out.resolved, 1);
  assert.deepEqual(out.threads.map((x) => x.isResolved), [true, false, false]);
});

test("parseReviewThreadsPage carries the thread node id", () => {
  const page = parseReviewThreadsPage({
    data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [{ id: "PRRT_1", isResolved: false, path: "a.ts", comments: { nodes: [{ body: "x" }] } }] } } } },
  });
  assert.equal(page?.threads[0]?.id, "PRRT_1");
});
