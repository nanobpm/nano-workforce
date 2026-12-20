// Issue #1701: route routine unresolved review threads to bounded remediation; escalate only true
// human decisions, with thread links and previous actions.
import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "#test-assert";
import { evaluateConvergeGate } from "./convergeGate.ts";
import type { ReviewThread } from "./github.ts";
import { classifyThread, routeThreads, routineThreads, threadEscalations } from "./threadRouting.ts";

const AGENT = "\n<!-- nano-agent -->";
const t = (o: Partial<ReviewThread>): ReviewThread => ({ isResolved: false, path: "app/a.ts", bodies: ["Null check missing here."], ...o });

function gate(threads: ReviewThread[]) {
  const routed = routeThreads(threads, "o/r", 7);
  return evaluateConvergeGate({
    unresolvedThreadCount: threads.filter((x) => !x.isResolved).length,
    suppressedAdvisories: [],
    acknowledgedKeys: [],
    threadEscalations: threadEscalations(routed),
    routineThreads: routineThreads(routed),
  });
}

test("a current actionable thread is routine — bounded remediation, no human", () => {
  assertEquals(classifyThread(t({})), { route: "remediate" });
  const r = gate([t({ commentIds: ["11"] })]);
  assertEquals([r.convergeBlocked, r.ackOnly], [true, true]);
  assertStringIncludes(r.convergeBlockReason, "https://github.com/o/r/pull/7#discussion_r11");
});

test("each escalation class needs a human decision", () => {
  const cases: [ReviewThread, string][] = [
    [t({ bodies: ["x", "I disagree with this"] }), "disputed"],
    [t({ bodies: ["x", `This is intentional.${AGENT}`] }), "disputed"],
    [t({ path: ".github/workflows/ci.yml" }), "sensitive"],
    [t({ path: "db/migrations/090_x.sql" }), "sensitive"],
    [t({ bodies: ["This is a design choice: should we instead use a queue?"] }), "design"],
    [t({ bodies: ["x", `Fixed in a1.${AGENT}`, `Fixed again in b2.${AGENT}`] }), "repeated"],
    [t({ commentsTruncated: true }), "fail closed"],
  ];
  for (const [thread, why] of cases) {
    const c = classifyThread(thread);
    assertEquals(c.route, "escalate", why);
    if (c.route === "escalate") assertStringIncludes(c.reason, why);
  }
});

test("mixed findings: one escalating thread escalates the block, with links and previous actions", () => {
  const r = gate([
    t({ commentIds: ["1"] }),
    t({ path: ".github/workflows/ci.yml", bodies: ["pin this", `Pinned in c3.${AGENT}`], commentIds: ["2", "3"] }),
  ]);
  assertEquals([r.convergeBlocked, r.ackOnly], [true, false]);
  assertStringIncludes(r.convergeBlockReason, "#discussion_r2");
  assertStringIncludes(r.convergeBlockReason, "previous actions: Pinned in c3.");
  assertStringIncludes(r.convergeBlockReason, "#discussion_r1");
});

test("redelivery / re-posted finding dedupes by material finding; escalate wins a duplicate", () => {
  const same = [t({ commentIds: ["1"] }), t({ commentIds: ["2"], bodies: ["Null  check missing here. "] })];
  assertEquals(routeThreads(same, "o/r", 7).length, 1);
  // Routing is deterministic across a redelivery of the same snapshot.
  assertEquals(routeThreads(same, "o/r", 7), routeThreads(same, "o/r", 7));
  const dup = routeThreads([t({}), t({ bodies: ["Null check missing here.", "no"] })], "o/r", 7);
  assertEquals(dup.length, 1);
  assertEquals(dup[0]?.route.route, "escalate");
});

test("a newly opened thread on a later head is routed afresh; resolved threads are never routed", () => {
  const routed = routeThreads([t({ isResolved: true }), t({ bodies: ["New: off-by-one."] })], "o/r", 7);
  assertEquals(routed.length, 1);
  assertEquals(routed[0]?.route.route, "remediate");
});

test("nothing is dismissed: a routed block still blocks, and an unrouted (legacy) input escalates", () => {
  assertEquals(gate([t({})]).convergeBlocked, true);
  const legacy = evaluateConvergeGate({ unresolvedThreadCount: 1, suppressedAdvisories: [], acknowledgedKeys: [] });
  assertEquals([legacy.convergeBlocked, legacy.ackOnly], [true, false]);
});

test("exhaustion: repeated failed attempts on one thread escalate even though it was routine", () => {
  const r = gate([t({ bodies: ["x", `Fixed.${AGENT}`, `Fixed.${AGENT}`], commentIds: ["9", "10", "11"] })]);
  assertEquals(r.ackOnly, false);
  assertStringIncludes(r.convergeBlockReason, "repeated failed attempts");
});
