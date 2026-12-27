// Issue #2024: the declared agent id header — parsing, and its rendering on GitHub comments.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { DECLARED_AGENT_HEADER, declaredAgentCommentLine, declaredAgentOf, parseDeclaredAgent, withDeclaredAgentLine } from "./declaredAgent.ts";
import { assessmentAcceptMarker, isAssessmentAccepted } from "./humanAssessment.ts";
import type { IssueComment } from "./issuePrLink.ts";
import { agentScopeDecisionNote } from "./scopeDecision.ts";

const req = (value?: string) => ({ headers: new Headers(value === undefined ? {} : { [DECLARED_AGENT_HEADER]: value }) });

test("valid ids are accepted, trimmed, at 1 and 128 characters", () => {
  assertEquals(parseDeclaredAgent("nano-coder:release-steward"), "nano-coder:release-steward");
  assertEquals(parseDeclaredAgent("  nano-coder:sess-1a2b3c4d "), "nano-coder:sess-1a2b3c4d");
  assertEquals(parseDeclaredAgent("a"), "a");
  assertEquals(parseDeclaredAgent("A.b_c:d/e@f-9"), "A.b_c:d/e@f-9");
  assertEquals(parseDeclaredAgent("x".repeat(128)), "x".repeat(128));
});

test("invalid ids are ignored: too long, empty, or outside the charset", () => {
  for (const bad of ["", "   ", "x".repeat(129), "has space", "back`tick", "<script>", "a\nb", "ünï", "a,b"]) {
    assertEquals(parseDeclaredAgent(bad), null, JSON.stringify(bad));
  }
  assertEquals(parseDeclaredAgent(undefined), null);
});

test("the header is read case-insensitively; an invalid one is warned about and never throws", () => {
  const warnings: string[] = [];
  const log = { warn: (m: string) => warnings.push(m) };
  assertEquals(declaredAgentOf({ headers: new Headers({ "x-nano-agent-id": "nano-coder:a" }) }, log), "nano-coder:a");
  assertEquals(declaredAgentOf(req(), log), null);
  assertEquals(warnings.length, 0, "an absent header is not a warning");
  assertEquals(declaredAgentOf(req("bad value!"), log), null);
  assertEquals(warnings.length, 1);
  assert(!warnings[0].includes("bad value!"), "the raw value is never echoed");
  assertEquals(declaredAgentOf(undefined, log), null);
});

test("the comment line escapes the value in a code span and is empty without one", () => {
  assertEquals(declaredAgentCommentLine(null), "");
  assertEquals(declaredAgentCommentLine("not valid!"), "");
  assertEquals(declaredAgentCommentLine("@octocat"), "Requested by agent (declared): `@octocat` (self-declared, not verified)");
  assertEquals(withDeclaredAgentLine("body", null), "body");
});

test("the accept marker stays unchanged and still counts with the declared-agent line appended", () => {
  const head = "abcdef1234567";
  const body = withDeclaredAgentLine(assessmentAcceptMarker(head), "nano-coder:release-steward");
  assertEquals(body.split("\n")[0], assessmentAcceptMarker(head));
  const comment: IssueComment = { id: 1, login: "alice", association: "MEMBER", body, createdAt: "2026-01-01T00:00:00Z" };
  assertEquals(isAssessmentAccepted([comment], head), true);
});

test("the agent scope-decision note names the declared agent, and is unchanged without one", () => {
  const base = { prUrl: "https://example.com/o/r/pull/1", answeredBy: "agent" as const, answer: "partial is fine" };
  const without = agentScopeDecisionNote(base);
  assert(!without.includes("declared"));
  const withAgent = agentScopeDecisionNote({ ...base, declaredAgent: "nano-coder:sess-1" });
  assert(withAgent.startsWith(without));
  assert(withAgent.endsWith("Requested by agent (declared): `nano-coder:sess-1` (self-declared, not verified)"));
});
