// Issue #1037: a "Needs a closer look" verdict is a human-assessment request, not a fix finding.
import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "#test-assert";
import {
  assessmentFixCompletionId,
  assessmentFixCompletionToken,
  assessmentHeadFromQuestion,
  assessmentQuestion,
  auditRowCoversReview,
  HUMAN_DECISION_TOKEN,
  latestAcceptance,
  classifyAssessmentAnswer,
  completionStillHumanAccepted,
  isAssessmentAccepted,
  isAssessmentOnly,
  NEEDS_CLOSER_LOOK,
} from "./humanAssessment.ts";
import { type ReviewThread, reconcileReviewOpenFindings } from "./github.ts";
import { escalatedWaitReason, reviewHeadToken, reviewWaitReason } from "./reviewWait.ts";

const HEAD = "68de21c0aaaabbbbccccddddeeeeffff00001111";
const c = (body: string, association = "MEMBER", login = "alice") => ({ id: 1, body, login, association, createdAt: "" });

test("isAssessmentOnly: only the closer-look verdict with a readable, fully-resolved thread set", () => {
  assertEquals(isAssessmentOnly([NEEDS_CLOSER_LOOK], []), true);
  assertEquals(isAssessmentOnly([NEEDS_CLOSER_LOOK], [{ isResolved: true }]), true);
  assertEquals(isAssessmentOnly([NEEDS_CLOSER_LOOK], [{ isResolved: false }]), false);
  assertEquals(isAssessmentOnly([NEEDS_CLOSER_LOOK], null), false);
  // Issue #1205: the verdict's own open-issue count (frozen in the overview body) is part of the verdict.
  assertEquals(isAssessmentOnly([NEEDS_CLOSER_LOOK, "1 open issue"], []), true);
  assertEquals(isAssessmentOnly([NEEDS_CLOSER_LOOK, "2 open findings"], [{ isResolved: true }]), true);
  assertEquals(isAssessmentOnly([NEEDS_CLOSER_LOOK, "1 open issue"], [{ isResolved: false }]), false);
  assertEquals(isAssessmentOnly([NEEDS_CLOSER_LOOK, "1 open issue"], null), false);
  assertEquals(isAssessmentOnly(["1 open issue"], []), false);
  assertEquals(isAssessmentOnly([NEEDS_CLOSER_LOOK, "changes recommended", "1 open issue"], []), false);
  assertEquals(isAssessmentOnly(["changes recommended"], []), false);
  assertEquals(isAssessmentOnly([], []), false);
});

test("isAssessmentAccepted: trusted, line-start marker for a prefix of this head", () => {
  assertEquals(isAssessmentAccepted([c("looks fine\nnano-assessment: accept 68de21c")], HEAD), true);
  assertEquals(isAssessmentAccepted([c(`nano-assessment: accept ${HEAD}`, "OWNER")], HEAD), true);
  assertEquals(isAssessmentAccepted([c("> nano-assessment: accept 68de21c")], HEAD), false);
  assertEquals(isAssessmentAccepted([c("ok nano-assessment: accept 68de21c")], HEAD), false);
  assertEquals(isAssessmentAccepted([c("nano-assessment: accept 68de21d")], HEAD), false);
  assertEquals(isAssessmentAccepted([c("nano-assessment: accept 68de21c", "CONTRIBUTOR")], HEAD), false);
  assertEquals(isAssessmentAccepted([c("nano-assessment: accept 68de21c", "MEMBER", "copilot[bot]")], HEAD), false);
  assertEquals(isAssessmentAccepted([c("nano-assessment: accept 68de21c")], ""), false);
});

test("classifyAssessmentAnswer: accept / fix / unrecognised", () => {
  assertEquals(classifyAssessmentAnswer("Accept"), "accept");
  assertEquals(classifyAssessmentAnswer("LGTM."), "accept");
  assertEquals(classifyAssessmentAnswer("lgtm, ship it"), null);
  assertEquals(classifyAssessmentAnswer("accept only after fixing the pool"), null);
  assertEquals(classifyAssessmentAnswer("merge is not safe; fix the pool first"), null);
  assertEquals(classifyAssessmentAnswer("approve? no"), null);
  assertEquals(classifyAssessmentAnswer("fix: bound the probe pool"), "fix");
  assertEquals(classifyAssessmentAnswer("retry"), null);
  assertEquals(classifyAssessmentAnswer(null), null);
});

test("assessmentQuestion quotes the verdict and names the head", () => {
  const q = assessmentQuestion({ repo: "o/r", prNumber: 5, head: HEAD, verdict: "🔵 Needs a closer look Risky." });
  assertStringIncludes(q, "Risky.");
  assertStringIncludes(q, "nano-assessment: accept 68de21c");
});

test("assessmentQuestion channel=comment offers ONLY the PR-comment marker (converge-gate never reads answer)", () => {
  const q = assessmentQuestion({ repo: "o/r", prNumber: 5, head: HEAD, verdict: "", channel: "comment" });
  assertStringIncludes(q, "nano-assessment: accept 68de21c");
  assertStringIncludes(q, "NOT read here");
  assertEquals(/reply "accept" to land/.test(q), false);
  // Default (merge) wording keeps the reply path it actually honours.
  assertStringIncludes(assessmentQuestion({ repo: "o/r", prNumber: 5, head: HEAD, verdict: "" }), 'reply "accept"');
});

test("/status: an escalated PR's assessment reason comes from its CURRENT user-task question, not merge history", () => {
  const merge = assessmentQuestion({ repo: "o/r", prNumber: 5, head: HEAD, verdict: "" });
  const gate = `Convergence blocked: the latest head-current Copilot review reports needs a closer look (a human assessment). ${assessmentQuestion({ repo: "o/r", prNumber: 5, head: HEAD, verdict: "", channel: "comment" })}`;
  assertEquals(escalatedWaitReason([merge], assessmentHeadFromQuestion), "waiting_human_assessment(68de21c)");
  // A converge-gate assessment writes no merge row; it is still named.
  assertEquals(escalatedWaitReason([gate], assessmentHeadFromQuestion), "waiting_human_assessment(68de21c)");
  // An unrelated current escalation never inherits a historical assessment.
  assertEquals(escalatedWaitReason(["CI is red — what now?"], assessmentHeadFromQuestion), null);
  assertEquals(escalatedWaitReason([], assessmentHeadFromQuestion), null);
});

test("/status names a human-assessment wait distinctly (not merging)", () => {
  const rows = [
    { id: 1, outcome: "review-pending", detail: `x ${reviewHeadToken("51c424c0")}` },
    { id: 2, outcome: "human-assessment", detail: `y ${reviewHeadToken(HEAD)}` },
  ];
  assertEquals(reviewWaitReason(rows), "waiting_human_assessment(68de21c)");
  assertEquals(reviewWaitReason([...rows, { id: 3, outcome: "assessment-accepted", detail: "" }]), null);
});

test("assessmentHeadFromQuestion reads the builder head, never a marker quoted from the verdict excerpt (#1037 review)", () => {
  const OLD = "1234567aaaa";
  for (const channel of ["answer", "comment"] as const) {
    const q = assessmentQuestion({ repo: "o/r", prNumber: 5, head: HEAD, verdict: `see \`nano-assessment: accept ${OLD}\``, channel });
    assertEquals(assessmentHeadFromQuestion(q), HEAD);
  }
  assertEquals(assessmentHeadFromQuestion(`x \`nano-assessment: accept ${OLD}\` Needs a closer look`), null);
  assertEquals(assessmentHeadFromQuestion(null), null);
});

test("assessmentHeadFromQuestion recognises the persisted converge-gate and merge-loop question forms (#1037 review)", () => {
  const q = assessmentQuestion({ repo: "o/r", prNumber: 5, head: HEAD, verdict: "", channel: "comment" });
  const gate = `Convergence blocked: the latest head-current Copilot review reports needs a closer look (a human assessment). ${q} Do NOT dispatch a fix round for this verdict.`;
  assertEquals(assessmentHeadFromQuestion(gate), HEAD);
  assertEquals(assessmentHeadFromQuestion(`This PR cannot be merged and needs a human decision. ${q}`), HEAD);
  // Any other lead-in is not builder-controlled, so it is never recognised.
  assertEquals(assessmentHeadFromQuestion(`Reviewer says: ${q}`), null);
});

test("assessmentFixCompletionToken round-trips through a detail string", () => {
  assertEquals(assessmentFixCompletionId(`re-entering ${assessmentFixCompletionToken(42)}`), 42);
  assertEquals(assessmentFixCompletionId("no token"), null);
});

test("issue #1205: the #917 review (🔵 verdict + 1 open issue, every thread resolved) takes the assessment path", () => {
  const body = [
    "## Pull request overview",
    "",
    "### 🔵 Needs a closer look",
    "",
    "The change looks plausible but a human should confirm the retry semantics.",
    "",
    "<details>",
    "<summary><strong>1 open issue</strong></summary>",
    "",
    "- Retry budget may be exceeded on slow brokers.",
    "</details>",
  ].join("\n");
  const threads: ReviewThread[] = Array.from({ length: 13 }, () => ({ isResolved: true, path: "src/a.ts", bodies: ["fixed"] }));
  const findings = reconcileReviewOpenFindings(body, threads);
  assertEquals(findings, [NEEDS_CLOSER_LOOK, "1 open issue"]);
  assertEquals(isAssessmentOnly(findings, threads), true);
  assertEquals(isAssessmentAccepted([c("nano-assessment: accept 68de21c")], HEAD), true);
});

// ── Issue #2045 upgrade regressions (review r5068250021, r5068250035) ───────────────────────────
const A = "aaaaaaa1111111111111111111111111111111111";
const B = "bbbbbbb2222222222222222222222222222222222";
const LEGACY_AUTO = `nano-assessment: accept ${A}\n\n<!-- nwf:auto-accept -->`;
const LEGACY_CARRY = `nano-assessment: carried ${B.slice(0, 7)} from ${A.slice(0, 7)} by @alice (merge-only head; PR diff unchanged)`;

test("#2045: a pre-upgrade carried line whose source was an auto-accept grants nothing", () => {
  assertEquals(isAssessmentAccepted([c(LEGACY_AUTO), c(LEGACY_CARRY, "MEMBER", "alice")], B), false);
  assertEquals(latestAcceptance([c(LEGACY_AUTO), c(LEGACY_CARRY)]), null);
});

test("#2045: a carry from an auto-accepted head by a first-hand human acceptance (or a backed carry chain) still counts", () => {
  const C = "ccccccc3333333333333333333333333333333333";
  const human = c(`nano-assessment: accept ${A}`);
  const chain = c(`nano-assessment: carried ${C.slice(0, 7)} from ${B.slice(0, 7)} by @alice`);
  assertEquals(isAssessmentAccepted([c(LEGACY_AUTO), human, c(LEGACY_CARRY)], B), true);
  assertEquals(isAssessmentAccepted([c(LEGACY_AUTO), chain, human, c(LEGACY_CARRY)], C), true);
  assertEquals(isAssessmentAccepted([c(LEGACY_AUTO), c(`nano-assessment: accept ${A}`, "MEMBER", "bob"), c(LEGACY_CARRY)], B), false);
  assertEquals(isAssessmentAccepted([c(LEGACY_AUTO), chain, c(LEGACY_CARRY)], C), false);
});

test("#2045: an unstamped (legacy) human-assessment audit row needs a live human acceptance; a stamped one counts", () => {
  const legacy = `a human accepted the "Needs a closer look" verdict ${reviewHeadToken(A)}`;
  assertEquals(auditRowCoversReview("human-assessment", legacy, "any review"), false);
  assertEquals(auditRowCoversReview("human-assessment", legacy, "any review", true), true);
  assertEquals(auditRowCoversReview("human-assessment", `${legacy} ${HUMAN_DECISION_TOKEN}`, "any review"), true);
});

test("#2045: a legacy marker-resume completion stands only while a live first-hand human acceptance backs it", () => {
  const resumed = JSON.stringify({ answer: "accept", assessmentHead: A, assessmentPrKey: "o/r#1" });
  assertEquals(completionStillHumanAccepted(resumed, [c(LEGACY_AUTO)], A), false);
  assertEquals(completionStillHumanAccepted(resumed, null, A), false);
  assertEquals(completionStillHumanAccepted(resumed, [c(`nano-assessment: accept ${A}`)], A), true);
  assertEquals(completionStillHumanAccepted(JSON.stringify({ answer: "accept" }), null, A), true);
});

test("#2045: a long duplicated legacy carry chain validates in polynomial time", () => {
  const heads = Array.from({ length: 40 }, (_, i) => i.toString(16).padStart(7, "0") + "f".repeat(33));
  const comments = [c(`nano-assessment: accept ${heads[0]}\n\n<!-- nwf:auto-accept -->`)];
  for (let i = 1; i < heads.length; i++) {
    const line = `nano-assessment: carried ${heads[i].slice(0, 7)} from ${heads[i - 1].slice(0, 7)} by @alice`;
    comments.push(c(line), c(line));
  }
  const t = Date.now();
  assertEquals(isAssessmentAccepted(comments, heads[39]), false);
  assertEquals(isAssessmentAccepted([c(`nano-assessment: accept ${heads[0]}`), ...comments], heads[39]), true);
  assertEquals(Date.now() - t < 2000, true);
});
