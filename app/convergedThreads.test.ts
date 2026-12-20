import assert from "node:assert/strict";
import { test } from "node:test";
import { convergedThreadIds, hasRecordedDisposition, resolveConvergedThreads } from "./convergedThreads.ts";
import { parseReviewThreadsPage, type ReviewThread } from "./github.ts";

const AGENT = "Fixed in abc123.\n\n<!-- nano-disposition: closed -->\n<!-- nano-agent -->";
const PENDING = "Needs a human decision.\n\n<!-- nano-agent -->";
const t = (id: string, bodies: string[], extra: Partial<ReviewThread> = {}): ReviewThread => ({
  id,
  isResolved: false,
  path: "a.ts",
  bodies,
  lastLogin: "maintainer",
  lastAssociation: "OWNER",
  ...extra,
});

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
  assert.equal(hasRecordedDisposition(t("T", ["finding", PENDING])), false, "attributed reply without closing disposition (awaiting human)");
  assert.equal(hasRecordedDisposition(t("T", ["finding", AGENT], { lastLogin: "outsider", lastAssociation: "CONTRIBUTOR" })), false, "untrusted author spoofing markers");
  assert.equal(hasRecordedDisposition(t("T", ["finding", AGENT], { lastLogin: undefined, lastAssociation: undefined })), false, "unknown author");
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

test("resolveConvergedThreads re-validates each thread before its mutation", async () => {
  const calls: string[] = [];
  const snap = [t("A", ["f", AGENT]), t("B", ["f", AGENT])];
  // B gained a human reply after the snapshot: it must stay open.
  const fresh = [t("A", ["f", AGENT]), t("B", ["f", AGENT, "I still object"], { lastLogin: "human", lastAssociation: "MEMBER" })];
  const out = await resolveConvergedThreads(snap, async (id) => (calls.push(id), true), { reread: async () => fresh });
  assert.deepEqual(calls, ["A"]);
  assert.equal(out.resolved, 1);
});

test("resolveConvergedThreads stops mutating once ownership is lost or the re-read fails", async () => {
  const calls: string[] = [];
  const snap = [t("A", ["f", AGENT]), t("B", ["f", AGENT])];
  let owned = true;
  const out = await resolveConvergedThreads(
    snap,
    async (id) => {
      calls.push(id);
      owned = false;
      return true;
    },
    { guard: async () => owned },
  );
  assert.deepEqual(calls, ["A"]);
  assert.equal(out.resolved, 1);
  const out2 = await resolveConvergedThreads(snap, async () => true, { reread: async () => null });
  assert.equal(out2.resolved, 0);
});

test("parseReviewThreadsPage carries the last comment's author", () => {
  const page = parseReviewThreadsPage({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                id: "PRRT_1",
                isResolved: false,
                path: "a.ts",
                comments: {
                  nodes: [
                    { body: "x", author: { login: "copilot" }, authorAssociation: "NONE" },
                    { body: "y", author: { login: "op" }, authorAssociation: "OWNER" },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  });
  assert.equal(page?.threads[0]?.lastLogin, "op");
  assert.equal(page?.threads[0]?.lastAssociation, "OWNER");
});

test("a closing marker inside a code example is not a disposition", () => {
  const fenced = "Example:\n\n```\n<!-- nano-disposition: closed -->\n```\n\n<!-- nano-agent -->";
  const indented = "Example:\n\n    <!-- nano-disposition: closed -->\n\n<!-- nano-agent -->";
  assert.equal(hasRecordedDisposition(t("T", ["finding", fenced])), false, "fenced");
  assert.equal(hasRecordedDisposition(t("T", ["finding", indented])), false, "indented");
});

test("resolveConvergedThreads re-checks ownership after the re-read, right before the mutation", async () => {
  const calls: string[] = [];
  let owned = true;
  const snap = [t("A", ["f", AGENT])];
  const out = await resolveConvergedThreads(snap, async (id) => (calls.push(id), true), {
    guard: async () => owned,
    reread: async () => {
      owned = false; // cancelled while the re-read was in flight
      return snap;
    },
  });
  assert.deepEqual(calls, []);
  assert.equal(out.resolved, 0);
});

test("resolveConvergedThreads preserves new threads seen on a re-read and fails closed without a final read", async () => {
  const snap = [t("A", ["f", AGENT])];
  const withB = [t("A", ["f", AGENT]), t("B", ["new finding"])];
  const out = await resolveConvergedThreads(snap, async () => true, { reread: async () => withB });
  assert.deepEqual(
    out.threads.filter((x) => !x.isResolved).map((x) => x.id),
    ["A", "B"],
    "final read is authoritative (stub never flips A) and B is kept",
  );
  let n = 0;
  const out2 = await resolveConvergedThreads(snap, async () => true, { reread: async () => (n++ === 0 ? withB : null) });
  assert.equal(out2.resolved, 0);
  assert.ok(out2.threads.some((x) => x.id === "B" && !x.isResolved));
});
