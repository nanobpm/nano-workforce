// Issue #1701: route routine unresolved review threads to bounded remediation; escalate only true
// human decisions, with thread links and previous actions.
import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "#test-assert";
import { evaluateConvergeGate } from "./convergeGate.ts";
import type { ReviewThread } from "./github.ts";
import { classifyThread, findingKey, requestsHandoff, isDisputeReply, isRemediationAttempt, routeThreads, routineThreads, threadEscalations } from "./threadRouting.ts";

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
    [t({ bodies: ["x", `Fixed in a1.\n<!-- nano-disposition: closed -->${AGENT}`, `Fixed again in b2.\n<!-- nano-disposition: closed -->${AGENT}`] }), "repeated"],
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
  const r = gate([t({ bodies: ["x", `Fixed.\n<!-- nano-disposition: closed -->${AGENT}`, `Fixed.\n<!-- nano-disposition: closed -->${AGENT}`], commentIds: ["9", "10", "11"] })]);
  assertEquals(r.ackOnly, false);
  assertStringIncludes(r.convergeBlockReason, "repeated failed attempts");
});

test("dispute detection is affirmative and unquoted: negations and quoted reviewer text stay routine", () => {
  for (const body of [`This was not intentional; corrected in abc123.${AGENT}`, `> reviewer: is this by design?\nFixed in abc.${AGENT}`, `It wasn't a false positive after all; fixed.${AGENT}`]) {
    assertEquals(isDisputeReply(body), false, body);
    assertEquals(classifyThread(t({ bodies: ["x", body] })).route, "remediate", body);
  }
  for (const body of [`Declined, false positive — validated upstream.${AGENT}`, `Won't fix: by design.${AGENT}`, `This is intentional.${AGENT}`]) {
    assertEquals(isDisputeReply(body), true, body);
  }
});

test("progress replies do not consume the remediation budget; only evidenced attempts do", () => {
  const progress = t({ bodies: ["x", `Investigating this.${AGENT}`, `Found the cause; preparing a fix.${AGENT}`] });
  assertEquals(classifyThread(progress).route, "remediate");
  const one = t({ bodies: ["x", `Investigating.${AGENT}`, `Fixed in a1.\n<!-- nano-disposition: closed -->${AGENT}`] });
  assertEquals(classifyThread(one).route, "remediate");
});

test("dedupe preserves every constituent thread's link and previous actions (both survival orders)", () => {
  const a = t({ commentIds: ["1", "2"], bodies: ["Null check missing here.", `Tried a fix.${AGENT}`] });
  const b = t({ commentIds: ["3", "4"], path: "app/a.ts", bodies: ["Null check missing here.", "no, wrong"] });
  for (const order of [[a, b], [b, a]]) {
    const r = routeThreads(order, "o/r", 7);
    assertEquals(r.length, 1);
    assertEquals(r[0]?.route.route, "escalate");
    const reason = threadEscalations(r)[0]?.label ?? "";
    assertStringIncludes(reason, "#discussion_r1");
    assertStringIncludes(reason, "#discussion_r3");
    assertStringIncludes(reason, "Tried a fix.");
    assertStringIncludes(reason, "no, wrong");
  }
});

test("affirmative subject-prefixed disagreement is a dispute (#1742 review)", () => {
  for (const body of [`I disagree with this finding.${AGENT}`, `This is not a bug.${AGENT}`, `We respectfully disagree.${AGENT}`, `This isn't an issue.${AGENT}`]) {
    assertEquals(isDisputeReply(body), true, body);
  }
});

test("dispute phrases in fenced, indented or HTML-quoted examples are ignored", () => {
  for (const body of [
    "Fixed in abc.\n\n```\nWon't fix: by design\n```" + AGENT,
    "Fixed in abc.\n\n    Won't fix: by design" + AGENT,
    "Fixed in abc.\n<blockquote>\nWon't fix: by design\n</blockquote>" + AGENT,
  ]) {
    assertEquals(isDisputeReply(body), false, body);
  }
});

test("closing markers in quoted/fenced examples or inline mentions are not remediation attempts", () => {
  const quoted = `Working on it; the reply will end with:\n> <!-- nano-disposition: closed -->${AGENT}`;
  const fenced = "Still investigating, e.g.\n```\n<!-- nano-disposition: closed -->\n```" + AGENT;
  const inline = `Investigating; will add \`<!-- nano-disposition: closed -->\` when done.${AGENT}`;
  for (const body of [quoted, fenced, inline]) assertEquals(isRemediationAttempt(body), false, body);
  assertEquals(classifyThread(t({ bodies: ["x", quoted, fenced] })).route, "remediate");
});

test("explicit human-handoff phrasing in the root escalates even without design-choice vocabulary (#1749)", () => {
  for (const root of [
    "Please escalate this to a maintainer before changing it.",
    "Please check with the owner whether this API is public.",
    "Maintainer sign-off is required for this change.",
    "This needs a human to decide which behaviour is correct.",
    "Defer this to the team; do not auto-fix.",
  ]) {
    const c = classifyThread(t({ bodies: [root] }));
    assertEquals(c.route, "escalate", root);
    if (c.route === "escalate") assertStringIncludes(c.reason, "handoff", root);
  }
  assertEquals(classifyThread(t({ bodies: ["Escalation path drops the error; add a null check."] })).route, "remediate");
});

test("widened dispute detection: reasoned won't-change replies are disputes (#1749)", () => {
  for (const body of [`Working as intended — the cache is per request.${AGENT}`, `Not applicable here: the input is validated.${AGENT}`, `No change needed; covered by the caller.${AGENT}`, `Leaving this as-is, the order matters.${AGENT}`, `Out of scope for this PR.${AGENT}`, `Not changing this; it mirrors upstream.${AGENT}`]) {
    assertEquals(isDisputeReply(body), true, body);
    assertEquals(classifyThread(t({ bodies: ["x", body] })).route, "escalate", body);
  }
  assertEquals(isDisputeReply(`Changed as suggested in abc.${AGENT}`), false);
});

test("findingKey keeps distinct defects that share a path and a long common prefix apart (#1749)", () => {
  const prefix = "This function has a problem that should be addressed before merge. ".repeat(4);
  const a = t({ commentIds: ["1"], bodies: [`${prefix}It leaks a file handle.`] });
  const b = t({ commentIds: ["2"], bodies: [`${prefix}It swallows the parse error.`] });
  assertEquals(findingKey(a) === findingKey(b), false);
  assertEquals(routeThreads([a, b], "o/r", 7).length, 2);
});

test("handoff: bare 'please escalate' escalates; fenced/inline-code/comment examples do not (#1749)", () => {
  for (const root of ["Please escalate.", "Please escalate before making changes."]) assertEquals(classifyThread(t({ bodies: [root] })).route, "escalate", root);
  const fenced = "Change the validation message:\n\n```\nDo not auto-fix\n```\n";
  const inline = "Change the message to `Do not auto-fix` for clarity.";
  const comment = "Rename the variable.\n<!-- do not auto-fix -->";
  for (const root of [fenced, inline, comment]) {
    assertEquals(requestsHandoff(root), false, root);
    assertEquals(classifyThread(t({ bodies: [root] })).route, "remediate", root);
  }
});

test("dispute: fix confirmations and conditional explanations are not disputes (#1749)", () => {
  for (const body of [
    `Working as intended after fixing the cache key in abc123.${AGENT}`,
    `Not fixing this would leave the race unfixed, so I updated the lock in abc123.${AGENT}`,
    `Out of scope concerns aside, fixed in abc123.${AGENT}`,
    `Working as intended now that the guard runs first.${AGENT}`,
  ]) {
    assertEquals(isDisputeReply(body), false, body);
    assertEquals(classifyThread(t({ bodies: ["x", body] })).route, "remediate", body);
  }
});

test("dispute: reasoned refusals with an explanatory continuation are disputes (#1749 round 3)", () => {
  for (const body of [
    `Not changing this because the caller already validates the input.${AGENT}`,
    `Not applicable because the caller validates the input.${AGENT}`,
    `Leaving it as-is since the caller validates.${AGENT}`,
  ]) {
    assertEquals(isDisputeReply(body), true, body);
    assertEquals(classifyThread(t({ bodies: ["x", body] })).route, "escalate", body);
  }
});

test("handoff: negated requests do not hand off (#1749 round 3)", () => {
  for (const root of ["No need to escalate this; just add the missing null check.", "No maintainer approval is required for this rename.", "This does not require a human; add the guard."]) {
    assertEquals(requestsHandoff(root), false, root);
    assertEquals(classifyThread(t({ bodies: [root] })).route, "remediate", root);
  }
  for (const root of ["Not trivial; please escalate.", "This is risky, a maintainer should decide."]) assertEquals(requestsHandoff(root), true, root);
});

test("handoff: multiline inline-code and HTML-comment examples do not hand off (#1749 round 3)", () => {
  for (const root of ["Change the message to `Do not auto-fix\nwithout checking inputs` for clarity.", "Rename the variable. <!-- do not auto-fix\nexample only -->"]) {
    assertEquals(requestsHandoff(root), false, root);
    assertEquals(classifyThread(t({ bodies: [root] })).route, "remediate", root);
  }
});

test("handoff: a request soft-wrapped across lines of one paragraph hands off (#1749 round 3)", () => {
  for (const root of ["Maintainer sign-off\nis required before changing this.", "Please\nescalate."]) {
    assertEquals(requestsHandoff(root), true, root);
    assertEquals(classifyThread(t({ bodies: [root] })).route, "escalate", root);
  }
  assertEquals(requestsHandoff("Fix the guard.\n\n```\nMaintainer sign-off\nis required\n```\n"), false);
});

test("#1749 round 5: handoff paragraphs group by source line, flush on blank lines, scope negation", () => {
  for (const root of [
    'See <span title="context\n">the note.</span>\n\nPlease escalate.',
    "No public API changes\n\nPlease escalate this to a maintainer.",
    "This is not safe and requires a human to decide.",
  ]) {
    assertEquals(requestsHandoff(root), true, root);
  }
  for (const root of ["No need to escalate this.", "No maintainer approval is required.", "This does not require a human."]) {
    assertEquals(requestsHandoff(root), false, root);
  }
});

test("#1749 round 5: a because-clause reporting a completed fix is not a dispute", () => {
  assertEquals(isDisputeReply("Working as intended because I fixed the cache key in abc123."), false);
  assertEquals(isDisputeReply("Not changing this because it was already fixed upstream."), false);
  assertEquals(isDisputeReply("Working as intended because the caller validates."), true);
  assertEquals(isDisputeReply("Not changing this because if I fixed it as requested, it would break compatibility."), true);
});

// Issue #1776: table-driven Markdown / soft-wrap edge cases for the handoff and dispute classifiers.
const HANDOFF_CASES: [string, string, boolean][] = [
  ["soft-wrapped request", "Please\nescalate this.", true],
  ["list item request", "- please escalate this", true],
  ["wrapped list-item request", "1. a maintainer should\n   decide here", true],
  ["emphasised request", "**Please escalate** this", true],
  ["blockquote example", "> please escalate this", false],
  ["fenced example", "```\nplease escalate\n```", false],
  ["indented example", "    please escalate", false],
  ["multiline inline code", "See `please\nescalate` example", false],
  ["plain negation", "No need to escalate this", false],
  ["emphasised negation", "*No need to* escalate this", false],
  ["wrapped negation", "No need to\nescalate this", false],
  ["struck-through negation is retracted", "~~No need to~~ escalate this", true],
  ["struck-through negation wrapped in emphasis", "*~~No need to~~* escalate this", true],
  ["heading does not continue into the next line", "# No need to\nescalate this", true],
  ["list item does not continue a previous item", "- No change needed, no need to\n- escalate this to a maintainer", true],
  ["blank line separates paragraphs", "There is no\n\nplease escalate", true],
];
for (const [name, body, want] of HANDOFF_CASES) {
  test(`requestsHandoff (#1776): ${name}`, () => assertEquals(requestsHandoff(body), want));
}

const DISPUTE_CASES: [string, string, boolean][] = [
  ["soft-wrapped refusal", "Not changing\nthis because the caller validates.", true],
  ["list-item refusal", "- Not changing this.", true],
  ["emphasised refusal", "**Not changing this**, caller validates", true],
  ["refusal after a completion line", "Fixed.\nNot changing this", true],
  ["refusal across a hard break", "Working as intended  \nbecause I fixed X", true],
  ["quoted refusal", "> Not changing this.", false],
  ["fenced refusal", "```\nNot changing this\n```", false],
  ["wrapped completed fix", "Not changing this because\nI fixed the cache key", false],
  ["wrapped completed fix in a list item", "- Not changing this because\n  I fixed it", false],
];
for (const [name, body, want] of DISPUTE_CASES) {
  test(`isDisputeReply (#1776): ${name}`, () => assertEquals(isDisputeReply(body), want));
}
