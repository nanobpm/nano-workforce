// Issue #1193: false "restore GitHub auth" escalations — the canonical detector and its two consumers
// (the review-loop taxonomy and the implement-cell reconcile).
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { isAuthFaultText, isFalseAuthEscalation, supervisorPush } from "./authFaultEscalation.ts";
import { classifyEscalation } from "./escalationTaxonomy.ts";
import { reconcileImplement, shouldReconcileImplement } from "./implementReconcile.ts";

const AUTH_Q = "fatal: could not read Username for 'https://github.com': No such device or address — please restore GitHub auth for this worker";

test("isAuthFaultText recognises git/gh credential faults and nothing else", () => {
  for (const t of [
    AUTH_Q,
    "remote: Authentication failed for 'https://github.com/o/r.git/'",
    "fatal: could not read Password",
    "gh: To get started with GitHub CLI, please run:  gh auth login",
    "Please restore GitHub auth for this worker",
    "GitHub credentials are missing on this worker",
    "Permission denied (publickey).",
  ]) assert(isAuthFaultText(t), t);
  for (const t of ["Should I split the parser into two modules?", "Which base branch should this PR target?", "", null, 3]) {
    assert(!isAuthFaultText(t), String(t));
  }
});

test("supervisorPush reads only a literal pushed:true from the supervisor envelope only", () => {
  assertEquals(supervisorPush({ "io.nanobpm.agentResult": { pushed: true, headSha: "abc" } }), { pushed: true, head: "abc" });
  // An agent-claimed / stale top-level pushed:true must NOT count — that escalation still pages a human.
  assertEquals(supervisorPush({ pushed: true, headSha: "def" }), { pushed: false, head: null });
  assertEquals(supervisorPush({ pushed: true, "io.nanobpm.agentResult": { pushed: false } }), { pushed: false, head: null });
  assertEquals(supervisorPush({ pushed: "true" }), { pushed: false, head: null });
  assertEquals(supervisorPush({ "io.nanobpm.agentResult": { pushed: false, headSha: "abc" } }), { pushed: false, head: null });
  assertEquals(supervisorPush(undefined), { pushed: false, head: null });
});

test("isFalseAuthEscalation needs BOTH an auth-fault question and a successful supervisor push", () => {
  assert(isFalseAuthEscalation({ question: AUTH_Q, supervisorPushed: true }));
  assert(!isFalseAuthEscalation({ question: AUTH_Q, supervisorPushed: false }));
  assert(!isFalseAuthEscalation({ question: AUTH_Q }));
  assert(!isFalseAuthEscalation({ question: "Which design?", supervisorPushed: true }));
});

test("classifyEscalation reclassifies a false auth escalation as transient (review-round and task)", () => {
  assertEquals(classifyEscalation({ kind: "review-round", status: "needs_input", question: AUTH_Q, supervisorPushed: true }), "transient");
  assertEquals(classifyEscalation({ kind: "review-round", status: "blocked", question: AUTH_Q, supervisorPushed: true }), "transient");
  assertEquals(classifyEscalation({ kind: "task", status: "escalated", question: AUTH_Q, supervisorPushed: true }), "transient");
  // Not pushed → still a real decision (fail closed).
  assertEquals(classifyEscalation({ kind: "review-round", status: "needs_input", question: AUTH_Q }), "decision-required");
  assertEquals(classifyEscalation({ kind: "task", status: "escalated", question: AUTH_Q, supervisorPushed: false }), "decision-required");
  // A genuine question is unaffected by a successful push.
  assertEquals(classifyEscalation({ kind: "review-round", status: "needs_input", question: "Which design?", supervisorPushed: true }), "decision-required");
});

test("implement-cell: a false auth escalation reconciles (adopts the PR on the pushed branch) instead of paging", async () => {
  assert(shouldReconcileImplement("escalated", AUTH_Q, null, true));
  assert(!shouldReconcileImplement("escalated", AUTH_Q, null, false));
  const lookup = async () => [{ number: 7, url: "https://github.com/o/r/pull/7", state: "open", baseRef: "main" }];
  const res = await reconcileImplement(
    { status: "escalated", question: AUTH_Q, subjectKey: "o/r#5", taskId: "issue-5", baseBranch: "main", supervisorPushed: true },
    lookup,
    "tok",
  );
  assertEquals(res.reconciled, true);
  assertEquals(res.status, "opened");
  assertEquals(res.pr, "o/r#7");
  const paged = await reconcileImplement(
    { status: "escalated", question: AUTH_Q, subjectKey: "o/r#5", taskId: "issue-5", baseBranch: "main" },
    lookup,
    "tok",
  );
  assertEquals(paged.reconciled, false, "no supervisor push → honour the escalation");
});
