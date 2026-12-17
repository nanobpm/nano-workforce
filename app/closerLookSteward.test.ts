// Issue #1358: the steward's closer-look policy — abstain categories, the round cap's default accept,
// the loop guard, the agent-attributed accept comment, and which acceptances the gates count.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import {
  closerLookAbstainCategory,
  closerLookMaxRounds,
  decideCloserLook,
  isStewardAcceptanceComment,
  STEWARD_ACCEPTOR,
  stewardAssessmentComment,
} from "./closerLookSteward.ts";
import { assessmentAcceptor, assessmentQuestion, latestAcceptance, verifiedAssessmentAnswer } from "./humanAssessment.ts";
import type { IssueComment } from "./issuePrLink.ts";

const HEAD = "68de21c0aa";
const Q = assessmentQuestion({ repo: "o/r", prNumber: 5, head: HEAD, verdict: "naming could be clearer" });
const accept = { action: "accept" as const, reason: "minor naming nit", findings: "rename x", followUps: ["https://github.com/o/r/issues/9"] };

test("closerLookMaxRounds: defaults to 3, honours a positive integer override", () => {
  assertEquals(closerLookMaxRounds({}), 3);
  assertEquals(closerLookMaxRounds({ NANO_CLOSER_LOOK_MAX_ROUNDS: "5" }), 5);
  assertEquals(closerLookMaxRounds({ NANO_CLOSER_LOOK_MAX_ROUNDS: "0" }), 3);
  assertEquals(closerLookMaxRounds({ NANO_CLOSER_LOOK_MAX_ROUNDS: "x" }), 3);
});

test("closerLookAbstainCategory: each abstain surface is detected; a benign nit is not", () => {
  assertEquals(closerLookAbstainCategory(["the API key is logged"]), "security");
  assertEquals(closerLookAbstainCategory(["unauthenticated users can read it"]), "security");
  assertEquals(closerLookAbstainCategory(["this drops the table on rollback"]), "data-loss");
  assertEquals(closerLookAbstainCategory(["a breaking change for clients"]), "breaking-change");
  assertEquals(closerLookAbstainCategory(["this is really a design question"]), "design");
  assertEquals(closerLookAbstainCategory(["the author could rename this variable"]), null);
  assertEquals(closerLookAbstainCategory([null, ""]), null);
});

test("decideCloserLook: abstain categories are refused even when the agent accepts", () => {
  const d = decideCloserLook({ head: HEAD, question: Q, assessment: { ...accept, findings: "secret leaked to logs" }, priorRounds: 0, maxRounds: 3 });
  assertEquals(d.kind, "abstain");
});

test("decideCloserLook: abstain categories win over the cap's default accept", () => {
  const d = decideCloserLook({ head: HEAD, question: Q, assessment: { action: "fix", instructions: "fix the auth check, add a test" }, priorRounds: 3, maxRounds: 3 });
  assertEquals(d.kind, "abstain");
});

test("decideCloserLook: the cap triggers the default accept, even over a send-back", () => {
  const d = decideCloserLook({ head: HEAD, question: Q, assessment: { action: "fix", instructions: "rename x, add a test" }, priorRounds: 3, maxRounds: 3 });
  assertEquals(d.kind, "accept");
  if (d.kind === "accept") assertEquals(d.capDefault, true);
  const none = decideCloserLook({ head: HEAD, question: Q, assessment: null, priorRounds: 3, maxRounds: 3 });
  assertEquals(none.kind, "accept");
});

test("decideCloserLook: the loop guard abstains once the PR escalates again after the cap", () => {
  assertEquals(decideCloserLook({ head: HEAD, question: Q, assessment: accept, priorRounds: 4, maxRounds: 3 }).kind, "abstain");
});

test("decideCloserLook: below the cap the agent's accept / fix stands; incomplete ones abstain", () => {
  const a = decideCloserLook({ head: HEAD, question: Q, assessment: accept, priorRounds: 0, maxRounds: 3 });
  assertEquals(a.kind, "accept");
  if (a.kind === "accept") assertEquals(a.followUps, ["https://github.com/o/r/issues/9"]);
  const f = decideCloserLook({ head: HEAD, question: Q, assessment: { action: "fix", instructions: "handle null, add a test" }, priorRounds: 1, maxRounds: 3 });
  assertEquals(f, { kind: "fix", answer: "fix: handle null, add a test" });
  assertEquals(decideCloserLook({ head: HEAD, question: Q, assessment: { action: "fix" }, priorRounds: 0, maxRounds: 3 }).kind, "abstain");
  assertEquals(decideCloserLook({ head: HEAD, question: Q, assessment: { action: "accept" }, priorRounds: 0, maxRounds: 3 }).kind, "abstain");
  assertEquals(decideCloserLook({ head: HEAD, question: Q, assessment: null, priorRounds: 0, maxRounds: 3 }).kind, "abstain");
});

const comment = (body: string, login = "jwulf"): IssueComment => ({ id: 1, login, association: "OWNER", body, createdAt: "2026-12-17T00:00:00Z" });

test("stewardAssessmentComment: line 1 is the accept marker; the comment is agent-attributed and steward-marked", () => {
  const body = stewardAssessmentComment({ head: HEAD, reason: "minor nit", followUps: ["https://github.com/o/r/issues/9"] });
  assertEquals(body.split("\n")[0], "nano-assessment: accept 68de21c — minor nit");
  assertEquals(body.includes("<!-- nano-agent -->"), true);
  assertEquals(isStewardAcceptanceComment(body), true);
});

test("gates: a steward acceptance counts and is attributed to the steward, never the posting human", () => {
  const body = stewardAssessmentComment({ head: HEAD, reason: "minor nit", followUps: [] });
  assertEquals(assessmentAcceptor([comment(body)], HEAD), STEWARD_ACCEPTOR);
  assertEquals(latestAcceptance([comment(body)])?.login, STEWARD_ACCEPTOR);
});

test("gates: an agent-attributed acceptance WITHOUT the steward marker never counts", () => {
  const body = "nano-assessment: accept 68de21c — looks fine\n\n<!-- nano-agent -->";
  assertEquals(assessmentAcceptor([comment(body)], HEAD), null);
  assertEquals(latestAcceptance([comment(body)]), null);
  // A human's own acceptance still counts as theirs.
  assertEquals(assessmentAcceptor([comment("nano-assessment: accept 68de21c")], HEAD), "jwulf");
});

test("verifiedAssessmentAnswer: the steward's answer counts; any other agent's does not", () => {
  const row = (actor_id: string) => ({
    element_id: "wait-merge-answer",
    process_instance_key: "PI",
    actor_kind: "agent",
    actor_id,
    auto_applied: 0,
    reverted: 0,
    variables_json: JSON.stringify({ answer: "accept" }),
    created_at: "2026-12-17T01:00:00Z",
  });
  const expect = { elementId: "wait-merge-answer", processInstanceKey: "PI", parkedAt: "2026-12-17T00:00:00Z" };
  assertEquals(verifiedAssessmentAnswer(row("escalation-steward:7"), expect), "accept");
  assertEquals(verifiedAssessmentAnswer(row("implementer"), expect), null);
});
