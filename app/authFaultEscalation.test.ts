// Issue #1193: false "restore GitHub auth" escalations — the canonical detector and its two consumers
// (the review-loop taxonomy and the implement-cell reconcile).
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { isAuthFaultText, isFalseAuthEscalation, runAuthoredHead, supervisorPush } from "./authFaultEscalation.ts";
import { classifyEscalation } from "./escalationTaxonomy.ts";
import { reconcileImplement, shouldReconcileImplement } from "./implementReconcile.ts";

const AUTH_Q = "fatal: could not read Username for 'https://github.com': No such device or address — please restore GitHub auth for this worker";

test("isAuthFaultText recognises git/gh credential faults and nothing else", () => {
  for (const t of [
    AUTH_Q,
    "remote: Authentication failed for 'https://github.com/o/r.git/'",
    "git push: fatal: could not read Password for 'https://x-access-token@github.com'",
    "gh: To get started with GitHub CLI, please run:  gh auth login",
    "Please restore GitHub auth for this worker",
    "GitHub credentials are missing on this worker",
    "git@github.com: Permission denied (publickey).",
    "gh: failed to read configuration: open /home/u/.config/gh/config.yml: permission denied",
    "gh: failed to read configuration: open /home/u/.config/gh/config.yml: operation not permitted",
    "GH_TOKEN is unset",
    "GITHUB_TOKEN is missing",
    // A fix-ci round's OWN sandbox push fault merely mentions CI — it must still be detected.
    "git push failed: Authentication failed while pushing my CI fix",
    "fatal: could not read Username for 'https://github.com' pushing feat/fix-ci",
  ]) assert(isAuthFaultText(t), t);
  for (const t of [
    "Should I split the parser into two modules?",
    "Which base branch should this PR target?",
    // Credential failures of OTHER tools are genuine blockers the branch push does not clear.
    "npm publish: Authentication failed for the private registry. Please configure NPM_TOKEN",
    "deploy@prod.example: Permission denied (publickey).",
    "terminal prompts disabled",
    // A bare token-name mention is a design question, not a fault.
    "Which secret should CI use: GH_TOKEN or GITHUB_TOKEN?",
    // A credential missing in CI / repository secrets is not fixed by the supervisor's branch push.
    "GH_TOKEN is missing from the release workflow environment. Please add the repository secret so CI can publish.",
    "GITHUB_TOKEN is missing in .github/workflows/ci.yml",
    "Please configure the GitHub token as an Actions secret",
    "",
    null,
    3,
  ]) {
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

test("the delivery-cell push contract keeps brokered-gh guidance but makes committing conditional (issue #1193)", async () => {
  const { renderPushContract, PUSH_CONTRACT_PROMPT, CODE_CHANGING_PROMPTS } = await import("./pushContract.ts");
  const cell = renderPushContract();
  assert(cell.includes("brokered `gh`"), "gh guidance applies to every role");
  assert(cell.includes("If your task changes code"), "commit instruction is conditional");
  assert(cell.includes("do NOT commit"), "a read-only role's no-commit rule takes precedence");
  assert(!cell.includes("**Commit, don't push.**"), "no unconditional commit instruction");
  assert(PUSH_CONTRACT_PROMPT.includes("**Commit, don't push.**"));
  assert(!CODE_CHANGING_PROMPTS.includes("trial-merge.md"), "trial-merge is scratch-only");
});

test("a MIXED escalation (auth fault + an unrelated decision) is never auto-resolved", () => {
  const mixed =
    "git push failed: could not read Username for 'https://github.com'. I committed the partial implementation. Should getUser() throw or return null when the user is absent?";
  assert(!isFalseAuthEscalation({ question: mixed, supervisorPushed: true }));
  const mixedNewline = "gh auth login is required to push.\nWhich API shape should the endpoint use?";
  assert(!isFalseAuthEscalation({ question: mixedNewline, supervisorPushed: true }));
  for (const q of [
    "git push failed: could not read Username for 'https://github.com'. should getUser() throw or return null?",
    "git push failed: could not read Username for 'https://github.com', and should getUser() throw or return null?",
    "git push failed: could not read Username for 'https://github.com'. Please decide whether getUser() throws or returns null.",
  ]) {
    assert(!isFalseAuthEscalation({ question: q, supervisorPushed: true }), q);
  }
  // A coordinated credential request keeps its shared GitHub-auth context (#1195 review).
  for (const q of [
    "Can you restore GitHub auth or fix credentials for this worker?",
    "Please restore GitHub auth and refresh the token for this worker?",
    "gh auth login is required, or can you re-authenticate this worker?",
    "Can you restore GitHub auth or fix credentials for this worker.",
    "Please restore GitHub auth and refresh the token for this worker.",
  ]) {
    assert(isFalseAuthEscalation({ question: q, supervisorPushed: true }), q);
  }
  // A raw git diagnostic's full repository URL is part of the auth span, not a stray request (#1195 review).
  for (const q of [
    "fatal: Authentication failed for 'https://github.com/owner/repo.git/'",
    "fatal: could not read Username for 'https://github.com/owner/repo.git': No such device or address",
    "fatal: Authentication failed for https://x-access-token@github.com/owner/repo.git",
  ]) {
    assert(isFalseAuthEscalation({ question: q, supervisorPushed: true }), q);
  }
  // …without weakening the veto: a decision or another tool's credential in the coordinated clause pages.
  for (const q of [
    "Can you restore GitHub auth or should I fix the credentials differently?",
    "Can you restore GitHub auth or fix the npm registry token?",
    "Can you restore GitHub auth or which credentials should I use?",
    // Fail closed: tools NOT on any list must still page (adversarial review, round 5).
    "Can you restore GitHub auth or fix the database credentials?",
    "Can you restore GitHub auth or provide the OpenAI API token?",
    // Declarative / mid-clause requests fail closed (adversarial review, round 6).
    "Restore GitHub auth. I also need the Stripe key.",
    "Restore GitHub auth. Kindly provide the OpenAI token.",
    "Restore GitHub auth. We need you to add the Stripe key.",
    "Can you restore GitHub auth or refresh the Sentry token?",
    "Can you restore GitHub auth or re-authenticate the Postgres connection?",
  ]) {
    // Punctuation must not matter: the same independent request ending in "." / "!" / nothing pages too.
    for (const variant of [q, q.replace(/\?$/, "."), q.replace(/\?$/, "!"), q.replace(/\?$/, "")]) {
      assert(!isFalseAuthEscalation({ question: variant, supervisorPushed: true }), variant);
    }
  }
  for (const q of [
    "Restore GitHub auth. Also provide the OpenAI API token.",
    "Please restore GitHub auth for this worker. Please add the Stripe key.",
  ]) {
    assert(!isFalseAuthEscalation({ question: q, supervisorPushed: true }), q);
  }
  // An auth-only question — even one phrased as a question — still auto-resolves.
  assert(isFalseAuthEscalation({ question: "Can you restore GitHub auth for this worker?", supervisorPushed: true }));
  assert(
    isFalseAuthEscalation({
      question: "git push failed: could not read Username for 'https://github.com'. Please restore GitHub auth for this worker.",
      supervisorPushed: true,
    }),
  );
});

test("an auth-fault clause that also carries an unrelated decision is never auto-resolved", () => {
  for (const q of [
    "Which HTTP status should getUser() return once I fix GitHub auth?",
    "Should getUser() throw after I restore GitHub auth?",
    "Whether to drop the cache once gh auth login works",
    "git push: could not read Username — I need the Stripe key too",
    "git push failed: could not read Username — please approve the schema migration",
    "gh auth login failed — I need the Stripe token",
    "gh auth login failed – can you rotate the Stripe credentials",
  ]) {
    assert(!isFalseAuthEscalation({ question: q, supervisorPushed: true }), q);
  }
});

test("gh CLI login diagnostic and full 'authentication' wording are auth-only false escalations (PR #1195 review)", () => {
  for (const question of [
    "gh: To get started with GitHub CLI, please run: gh auth login",
    "To get started with GitHub CLI, please run:  gh auth login",
    "Please restore GitHub authentication for this worker.",
    "Please fix GitHub credentials for this worker.",
    "Can you configure GitHub authentication for this worker?",
  ]) {
    assert(isFalseAuthEscalation({ question, supervisorPushed: true }), question);
  }
  // Still pages: an independent ask after the diagnostic.
  assert(!isFalseAuthEscalation({ question: "please run: gh auth login, and approve the schema migration", supervisorPushed: true }));
  assert(!isFalseAuthEscalation({ question: "Please run the migration then gh auth login", supervisorPushed: true }));
});

test("an independent request BEFORE or AFTER the auth span pages (review r4882166925)", () => {
  for (const q of [
    "Approve the schema migration once I restore GitHub auth.",
    "Restore GitHub auth: May I delete the audit log?",
    "Restore GitHub auth, then merge the release branch.",
    "Once I fix GitHub auth, deploy to production?",
    // Unlisted verbs: the veto must fail closed, not rely on a verb deny-list.
    "Restore GitHub auth, then publish the release.",
    "Restore GitHub auth, then close the issue.",
    "Once I fix GitHub auth, force-push main.",
    "Restore GitHub auth and revert the last commit.",
  ]) {
    assert(!isFalseAuthEscalation({ question: q, supervisorPushed: true }), q);
  }
  assert(isFalseAuthEscalation({ question: "Restore GitHub auth for this worker.", supervisorPushed: true }));
  assert(isFalseAuthEscalation({ question: "Can you restore GitHub auth for this worker?", supervisorPushed: true }));
});

test("a foreign credential request before the GitHub auth span pages (review r4882492938)", () => {
  for (const q of [
    "Can you fix database credentials before restoring GitHub auth?",
    "Please fix the npm token before restoring GitHub auth.",
  ]) {
    assert(!isFalseAuthEscalation({ question: q, supervisorPushed: true }), q);
  }
  assert(isFalseAuthEscalation({ question: "Please fix the worker's GitHub credentials.", supervisorPushed: true }));
});

test("runAuthoredHead: only a pushed head this run authored is ownership evidence (#1198 review)", () => {
  const env = (e: Record<string, unknown>) => ({ "io.nanobpm.agentResult": e });
  assertEquals(runAuthoredHead(env({ pushed: true, headSha: "ABC", commits: ["abc", "def"] })), "ABC");
  // A successful re-push of an unchanged pre-existing head: pushed:true but no new commits.
  assertEquals(runAuthoredHead(env({ pushed: true, headSha: "abc", commits: [] })), null);
  // Head not among this run's commits (leftover head re-pushed alongside unrelated work).
  assertEquals(runAuthoredHead(env({ pushed: true, headSha: "abc", commits: ["def"] })), null);
  // Missing / malformed commits fail closed.
  assertEquals(runAuthoredHead(env({ pushed: true, headSha: "abc" })), null);
  assertEquals(runAuthoredHead(env({ pushed: true, headSha: "abc", commits: "abc" })), null);
  // Not pushed, or only a top-level (agent-claimed) result, never counts.
  assertEquals(runAuthoredHead(env({ pushed: false, headSha: "abc", commits: ["abc"] })), null);
  assertEquals(runAuthoredHead({ pushed: true, headSha: "abc", commits: ["abc"] }), null);
});
