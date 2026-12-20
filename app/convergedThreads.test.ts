import assert from "node:assert/strict";
import { test } from "node:test";
import { convergedThreadIds, hasRecordedDisposition, resolveConvergedThreads, threadHealRoute } from "./convergedThreads.ts";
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
  const out = await resolveConvergedThreads(snap, async (id) => (calls.push(id), true), { rereadThread: async (id) => fresh.find((x) => x.id === id) ?? null });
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
  const out2 = await resolveConvergedThreads(snap, async () => true, { rereadThread: async () => null });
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
    rereadThread: async () => {
      owned = false; // cancelled while the re-read was in flight
      return snap[0] ?? null;
    },
  });
  assert.deepEqual(calls, []);
  assert.equal(out.resolved, 0);
});

test("resolveConvergedThreads keeps new threads from the final read and fails closed without it", async () => {
  const snap = [t("A", ["f", AGENT])];
  const withB = [t("A", ["f", AGENT]), t("B", ["new finding"])];
  const out = await resolveConvergedThreads(snap, async () => true, { rereadThread: async () => snap[0] ?? null, rereadAll: async () => withB });
  assert.deepEqual(
    out.threads.filter((x) => !x.isResolved).map((x) => x.id),
    ["A", "B"],
    "final read is authoritative (stub never flips A) and B is kept",
  );
  const out2 = await resolveConvergedThreads(snap, async () => true, { rereadThread: async () => snap[0] ?? null, rereadAll: async () => null });
  assert.equal(out2.resolved, 0);
  assert.ok(out2.threads.every((x) => !x.isResolved), "unverified resolution is not reported");
});

test("resolveConvergedThreads propagates transient read errors (per-thread and final)", async () => {
  const snap = [t("A", ["f", AGENT])];
  const boom = () => Promise.reject(new Error("HTTP 502"));
  await assert.rejects(resolveConvergedThreads(snap, async () => true, { rereadThread: boom }), /502/);
  await assert.rejects(resolveConvergedThreads(snap, async () => true, { rereadThread: async () => snap[0] ?? null, rereadAll: boom }), /502/);
});

test("resolveConvergedThreads reads each thread individually and the full set only once", async () => {
  const snap = Array.from({ length: 5 }, (_, i) => t(`T${i}`, ["f", AGENT]));
  const single: string[] = [];
  let full = 0;
  const out = await resolveConvergedThreads(snap, async () => true, {
    rereadThread: async (id) => (single.push(id), snap.find((x) => x.id === id) ?? null),
    rereadAll: async () => (full++, snap.map((x) => ({ ...x, isResolved: true }))),
  });
  assert.deepEqual(single, ["T0", "T1", "T2", "T3", "T4"]);
  assert.equal(full, 1);
  assert.equal(out.resolved, 5);
});

test("parseReviewThreadNode parses a node(id:) payload and rejects a missing node", async () => {
  const { parseReviewThreadNode } = await import("./github.ts");
  const th = parseReviewThreadNode({ data: { node: { id: "PRRT_9", isResolved: false, path: "a.ts", comments: { nodes: [{ body: "x" }, { body: "y", author: { login: "op" }, authorAssociation: "OWNER" }] } } } });
  assert.equal(th?.id, "PRRT_9");
  assert.equal(th?.lastLogin, "op");
  assert.equal(parseReviewThreadNode({ data: { node: null } }), null);
  assert.equal(parseReviewThreadNode({ data: { node: { id: "X" } } }), null);
});

test("resolveConvergedThreads reconciles when a re-read changed the snapshot even with no mutation", async () => {
  const snap = [t("A", ["f", AGENT])];
  const resolvedA = { ...t("A", ["f", AGENT]), isResolved: true };
  const withB = [resolvedA, t("B", ["new finding"])];
  const out = await resolveConvergedThreads(snap, async () => true, { rereadThread: async () => resolvedA, rereadAll: async () => withB });
  assert.deepEqual(
    out.threads.filter((x) => !x.isResolved).map((x) => x.id),
    ["B"],
    "B (appeared while A was resolved elsewhere) is seen by the gate",
  );
  const out2 = await resolveConvergedThreads(snap, async () => true, { rereadThread: async () => resolvedA, rereadAll: async () => null });
  assert.deepEqual(
    out2.threads.filter((x) => !x.isResolved).map((x) => x.id),
    ["A"],
    "verification unavailable: the original blocking state is retained",
  );
});

test("resolveConvergedThreads propagates a TRANSIENT resolve/guard failure but keeps a definitive one open (issue #1661)", async () => {
  const snap = [t("A", ["f", AGENT])];
  const transient = () => Promise.reject(new Error("HTTP 503 Service Unavailable"));
  await assert.rejects(resolveConvergedThreads(snap, transient), /503/);
  await assert.rejects(resolveConvergedThreads(snap, async () => true, { guard: transient }), /503/);
  // A definitive failure (e.g. permissions) still fails closed in-loop: the thread stays open.
  const denied = await resolveConvergedThreads(snap, () => Promise.reject(new Error("HTTP 403 Resource not accessible by integration")));
  assert.equal(denied.resolved, 0);
  const lost = await resolveConvergedThreads(snap, async () => true, { guard: () => Promise.reject(new Error("row gone")) });
  assert.equal(lost.resolved, 0);
});

test("threadHealRoute re-polls on a transient error and on a fully healed PR, hands off otherwise (issue #1661)", async () => {
  assert.equal(await threadHealRoute(async () => ({ resolved: 1, remaining: 0 })), "repoll");
  assert.equal(await threadHealRoute(async () => ({ resolved: 0, remaining: 2 })), "handoff");
  assert.equal(await threadHealRoute(async () => null), "handoff");
  assert.equal(await threadHealRoute(() => Promise.reject(new Error("connect ETIMEDOUT"))), "repoll");
  assert.equal(await threadHealRoute(() => Promise.reject(new Error("HTTP 502 Bad Gateway"))), "repoll");
  assert.equal(await threadHealRoute(() => Promise.reject(new Error("HTTP 404 Not Found"))), "handoff");
});

test("a DISPUTED finding is never auto-resolved — it stays open for human escalation (#1701)", async () => {
  const declined = t("T9", ["finding", "Declined, false positive — validated upstream.\n\n<!-- nano-disposition: closed -->\n<!-- nano-agent -->"]);
  assert.equal(hasRecordedDisposition(declined), false);
  const resolved: string[] = [];
  const out = await resolveConvergedThreads([declined], async (id) => {
    resolved.push(id);
    return true;
  });
  assert.deepEqual(resolved, []);
  assert.equal(out.threads[0]?.isResolved, false);
});

test("a reviewer/human reply anywhere after the root blocks auto-resolution, even under a later closing reply (#1701)", () => {
  assert.equal(hasRecordedDisposition(t("T", ["finding", "I disagree; the issue is still present.", AGENT])), false);
  assert.equal(hasRecordedDisposition(t("T", ["finding", AGENT, "still broken", AGENT])), false);
});

test("the review-round prompt never tells the agent to resolve or close a disputed thread (#1701)", async () => {
  const { readFileSync } = await import("node:fs");
  const md = readFileSync(new URL("../resources/prompts/review-round.md", import.meta.url), "utf8");
  const step5 = md.slice(md.indexOf("5. **Resolve the thread**"), md.indexOf("5a."));
  assert.doesNotMatch(step5, /every \*push back\* you consider closed/);
  assert.match(step5, /Do \*\*not\*\* resolve a \*push back\*/);
  assert.doesNotMatch(md, /finding you \*\*fixed or declined\*\*/);
});

test("#1749 round 7: a refusal with a hypothetical completion clause never auto-resolves", () => {
  for (const reply of [
    "Not changing this because if I fixed it as requested, it would break compatibility.",
    "Working as intended because, had we fixed it, callers would break.",
  ]) {
    const body = `${reply}\n\n<!-- nano-disposition: closed -->\n<!-- nano-agent -->`;
    assert.equal(hasRecordedDisposition(t("T", ["finding", body])), false, reply);
  }
  const fixed = "Not changing this because it was already fixed upstream.\n\n<!-- nano-disposition: closed -->\n<!-- nano-agent -->";
  assert.equal(hasRecordedDisposition(t("T", ["finding", fixed])), true);
});

test("#1749 round 9: soft-wrapped refusals and negated remediation reports never auto-resolve", () => {
  const close = (r: string) => `${r}\n\n<!-- nano-disposition: closed -->\n<!-- nano-agent -->`;
  for (const reply of [
    "Working as\nintended — the cache is per request.",
    "Not changing\nthis because the caller validates.",
    "Not changing this because I changed my mind; the existing behaviour is intentional.",
    "Not changing this because I fixed neither issue; both are false positives.",
    "Working as intended because we fixed nothing here.",
  ]) {
    assert.equal(hasRecordedDisposition(t("T", ["finding", close(reply)])), false, reply);
  }
  for (const reply of ["Working as intended because\nI fixed the cache key in abc123.", "Working as\n\nintended reading aside, fixed in abc123."]) {
    assert.equal(hasRecordedDisposition(t("T", ["finding", close(reply)])), true, reply);
  }
});

test("#1749 round 10: hard breaks end a paragraph join; hyphenated adjectives are not a completed fix", () => {
  const close = (r: string) => `${r}\n\n<!-- nano-disposition: closed -->\n<!-- nano-agent -->`;
  for (const reply of [
    "Not changing this  \nFixed a documentation typo elsewhere.",
    "Not changing this\\\nFixed a documentation typo elsewhere.",
    "Not changing this because it is fixed-width by design.",
    "Not changing this because it was updated_by the caller.",
  ]) {
    assert.equal(hasRecordedDisposition(t("T", ["finding", close(reply)])), false, reply);
  }
  assert.equal(hasRecordedDisposition(t("T", ["finding", close("Not changing this because it is fixed now.")])), true);
});

test("#1749 round 13: soft-wrap joins stop at Markdown block starts (heading, list, quote, rule, fence)", () => {
  const close = (r: string) => `${r}\n\n<!-- nano-disposition: closed -->\n<!-- nano-agent -->`;
  for (const reply of [
    "Not changing this\n# Validation\nThe caller already validates the input.",
    "Not changing this\n1. The caller already validates the input.",
    "Not changing this\n2) The caller already validates the input.",
    "Not changing this\n- The caller already validates the input.",
    "Not changing this\n+ The caller already validates the input.",
    "Not changing this\n---\nThe caller already validates the input.",
    "Not changing this\n***\nThe caller already validates the input.",
    "Not changing this\n```\ncode\n```",
    "Not changing this\n~~~\ncode\n~~~",
    "# Not changing this\nThe caller already validates the input.",
  ]) {
    assert.equal(hasRecordedDisposition(t("T", ["finding", close(reply)])), false, reply);
  }
});

test("#1749 round 14: list/heading-formatted refusals and refusals followed by an explanation never auto-resolve", () => {
  const close = (r: string) => `${r}\n\n<!-- nano-disposition: closed -->\n<!-- nano-agent -->`;
  for (const reply of [
    "- Not changing this",
    "* Not changing this",
    "+ Not changing this",
    "1. Not changing this",
    "2) Not changing this",
    "# Not changing this #",
    "## Not changing this ##",
    "Not changing this\nThe caller already validates the input.",
    "Working as intended\nThe cache is per request.",
  ]) {
    assert.equal(hasRecordedDisposition(t("T", ["finding", close(reply)])), false, reply);
  }
  for (const reply of ["- Fixed in abc123.", "1. Fixed the cache key in abc123.", "Working as intended because\nI fixed the cache key in abc123."]) {
    assert.equal(hasRecordedDisposition(t("T", ["finding", close(reply)])), true, reply);
  }
});

test("#1749 round 16: a because-clause describing existing behaviour is a refusal and never auto-resolves", () => {
  const close = (r: string) => `${r}\n\n<!-- nano-disposition: closed -->\n<!-- nano-agent -->`;
  for (const reply of [
    "Not changing this because it is updated by the caller on every request.",
    "Not changing this because it is fixed by design.",
    "Working as intended because it was updated on every request.",
    "Working as intended because this is changed by the caller.",
  ]) {
    assert.equal(hasRecordedDisposition(t("T", ["finding", close(reply)])), false, reply);
  }
  for (const reply of ["Not changing this because it was already fixed upstream.", "Working as intended because it has been addressed in abc123."]) {
    assert.equal(hasRecordedDisposition(t("T", ["finding", close(reply)])), true, reply);
  }
});
