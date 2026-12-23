// Issue #1700: the rebase-failure classifier, fingerprint and bounded retry decision.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyPushStderr,
  classifyRebaseFailure,
  conflictPathsOf,
  decideRebaseFailure,
  parseLedger,
  REBASE_FAILURE_QUESTION_PREFIX,
  type RebaseFailureEvidence,
  rebaseFailureKey,
  rebaseFailureQuestion,
  TRANSIENT_RETRY_MAX,
} from "./rebaseFailure.ts";

const base: RebaseFailureEvidence = { status: "blocked", summary: null, question: null, slaElapsed: false, activated: true, hasEnvelope: true };

test("classifies each failure cause from the worker evidence", () => {
  assert.equal(classifyRebaseFailure({ ...base, slaElapsed: true, activated: false }), "never-activated");
  assert.equal(classifyRebaseFailure({ ...base, hasEnvelope: false, summary: "Merge conflict in a.ts" }), "missing-workspace");
  assert.equal(classifyRebaseFailure({ ...base, summary: "no provisioned workspace: AGENT_WORKSPACE unset" }), "missing-workspace");
  assert.equal(classifyRebaseFailure({ ...base, summary: "git fetch failed: 502 Bad Gateway" }), "transient");
  assert.equal(classifyRebaseFailure({ ...base, summary: "These changes are already on the base; superseded by #12" }), "superseded");
  assert.equal(classifyRebaseFailure({ ...base, summary: "CONFLICT (content): Merge conflict in src/a.ts" }), "content-conflict");
  assert.equal(classifyRebaseFailure({ ...base, summary: "semantic conflict in the API" }), "content-conflict");
  assert.equal(classifyRebaseFailure({ ...base, summary: "gave up" }), "unknown");
  // An activated job that hit its SLA is not "never activated".
  assert.equal(classifyRebaseFailure({ ...base, slaElapsed: true, activated: true }), "unknown");
});

test("a real conflict that also mentions a timeout is a content conflict, not transient", () => {
  assert.equal(classifyRebaseFailure({ ...base, summary: "tests timed out\nCONFLICT (content): Merge conflict in a.ts" }), "content-conflict");
});

test("extracts the conflicting paths git reports, sorted and de-duplicated", () => {
  const text = "CONFLICT (content): Merge conflict in b/x.ts\nboth modified:   a/y.ts\nCONFLICT (add/add): Merge conflict in b/x.ts";
  assert.deepEqual(conflictPathsOf(text, null), ["a/y.ts", "b/x.ts"]);
});

test("the fingerprint ignores run noise but changes on head, base, category or paths", () => {
  const k = { prKey: "o/r#1", headSha: "h1", baseSha: "b1", category: "content-conflict" as const, paths: ["a.ts"], evidence: "failed at 10:01 on abcdef1234" };
  assert.equal(rebaseFailureKey(k), rebaseFailureKey({ ...k, evidence: "failed at 11:47 on 9876543fed" }));
  assert.notEqual(rebaseFailureKey(k), rebaseFailureKey({ ...k, baseSha: "b2" }));
  assert.notEqual(rebaseFailureKey(k), rebaseFailureKey({ ...k, headSha: "h2" }));
  assert.notEqual(rebaseFailureKey(k), rebaseFailureKey({ ...k, paths: ["b.ts"] }));
  assert.notEqual(rebaseFailureKey(k), rebaseFailureKey({ ...k, category: "unknown" }));
});

test("an unchanged failure accumulates attempts; a material change resets them", () => {
  const first = decideRebaseFailure({ key: "k1", category: "content-conflict", previous: null, canRebuildEnvelope: false });
  assert.equal(first.action, "escalate");
  assert.equal(first.attempts, 1);
  assert.equal(first.unchanged, false);
  const again = decideRebaseFailure({ key: "k1", category: "content-conflict", previous: first.ledger, canRebuildEnvelope: false });
  assert.equal(again.attempts, 2);
  assert.equal(again.unchanged, true);
  const changed = decideRebaseFailure({ key: "k2", category: "content-conflict", previous: again.ledger, canRebuildEnvelope: false });
  assert.equal(changed.attempts, 1);
  assert.equal(changed.unchanged, false);
});

test("transient failures retry up to the bound, then escalate", () => {
  let prev = null;
  const actions: string[] = [];
  for (let i = 0; i < TRANSIENT_RETRY_MAX + 1; i++) {
    const d = decideRebaseFailure({ key: "t", category: "transient", previous: prev, canRebuildEnvelope: false });
    actions.push(d.action);
    prev = d.ledger;
  }
  assert.deepEqual(actions, [...Array(TRANSIENT_RETRY_MAX).fill("retry"), "escalate"]);
});

test("a missing workspace is rebuilt once where safe, never twice, and never when unsafe", () => {
  const once = decideRebaseFailure({ key: "w", category: "missing-workspace", previous: null, canRebuildEnvelope: true });
  assert.equal(once.action, "retry");
  assert.equal(once.rebuildEnvelope, true);
  const twice = decideRebaseFailure({ key: "w", category: "missing-workspace", previous: once.ledger, canRebuildEnvelope: true });
  assert.equal(twice.action, "escalate");
  const unsafe = decideRebaseFailure({ key: "w", category: "missing-workspace", previous: null, canRebuildEnvelope: false });
  assert.equal(unsafe.action, "escalate");
});

test("never-activated, superseded and content conflicts are never retried automatically", () => {
  for (const category of ["never-activated", "superseded", "content-conflict", "unknown"] as const) {
    assert.equal(decideRebaseFailure({ key: "x", category, previous: null, canRebuildEnvelope: true }).action, "escalate", category);
  }
});

test("parseLedger tolerates absent or malformed values", () => {
  assert.equal(parseLedger(undefined), null);
  assert.equal(parseLedger("not json"), null);
  assert.equal(parseLedger('{"key":1}'), null);
  assert.deepEqual(parseLedger('{"key":"k","attempts":2}'), { key: "k", attempts: 2, rebuiltEnvelope: false });
});

test("the question reports the last attempt, paths, worker outcome and recovery — never an auto-close", () => {
  const decision = decideRebaseFailure({ key: "k", category: "superseded", previous: { key: "k", attempts: 1, rebuiltEnvelope: false }, canRebuildEnvelope: false });
  const q = rebaseFailureQuestion({
    prKey: "o/r#1",
    category: "superseded",
    decision,
    headSha: "0123456789abcdef",
    baseRef: "main",
    baseSha: "fedcba9876543210",
    paths: ["a.ts"],
    status: "blocked",
    summary: "already merged in #9",
    slaElapsed: false,
    activated: true,
    worker: "w1",
    durationSeconds: 17,
    conflictStrategy: "merge",
  });
  assert.ok(q.startsWith(`${REBASE_FAILURE_QUESTION_PREFIX} superseded.`));
  assert.match(q, /head 0123456789ab onto main at fedcba987654/);
  assert.match(q, /worker outcome: reported blocked on worker w1 \(activated 17s before this check\)/);
  assert.match(q, /Conflicting paths: a\.ts/);
  assert.match(q, /unchanged across 2 attempts/);
  assert.match(q, /it was not closed automatically/);
  assert.match(q, /Agent summary: already merged in #9/);
});

test("a never-activated report names no worker and no duration from an earlier attempt", () => {
  const decision = decideRebaseFailure({ key: "k", category: "never-activated", previous: null, canRebuildEnvelope: false });
  const q = rebaseFailureQuestion({
    prKey: "o/r#1",
    category: "never-activated",
    decision,
    headSha: "0123456789abcdef",
    baseRef: "main",
    baseSha: "fedcba9876543210",
    paths: [],
    status: null,
    summary: null,
    slaElapsed: true,
    activated: false,
    worker: "earlier-worker",
    durationSeconds: 900,
    conflictStrategy: "merge",
  });
  assert.match(q, /never activated \(no worker leased the job\)\./);
  assert.doesNotMatch(q, /earlier-worker/);
  assert.doesNotMatch(q, /activated 900s/);
});

test("modify/delete and rename conflicts yield exactly the conflicting path", () => {
  assert.deepEqual(conflictPathsOf("CONFLICT (modify/delete): src/a.ts deleted in HEAD and modified in abc123.  Version abc123 of src/a.ts left in tree."), ["src/a.ts"]);
  assert.deepEqual(conflictPathsOf("CONFLICT (rename/delete): src/b.ts deleted in HEAD and modified in topic."), ["src/b.ts"]);
  assert.deepEqual(conflictPathsOf("CONFLICT (rename/rename): Merge conflict in src/c.ts"), ["src/c.ts"]);
});

test("prose mentioning 'both modified:' or 'Merge conflict in' mid-sentence yields no path", () => {
  assert.deepEqual(conflictPathsOf("I checked whether files were both modified: none were."), []);
  assert.deepEqual(conflictPathsOf("There was no Merge conflict in the end, see CONFLICT (content): Merge conflict in x.ts"), []);
});

// Issue #1733: regression cases from reviewing the classifier against realistic agent summaries.
test("a bare 5xx-looking number (PR/issue/line number) is not a transient provider error", () => {
  assert.equal(classifyRebaseFailure({ ...base, summary: "could not rebase onto the changes from #512" }), "unknown");
  assert.equal(classifyRebaseFailure({ ...base, summary: "stopped at line 503 of the plan" }), "unknown");
  assert.equal(classifyRebaseFailure({ ...base, summary: "git push failed: HTTP 503" }), "transient");
  assert.equal(classifyRebaseFailure({ ...base, summary: "remote returned error 500" }), "transient");
  assert.equal(classifyRebaseFailure({ ...base, summary: "git push failed: HTTP/1.1 503" }), "transient");
  assert.equal(classifyRebaseFailure({ ...base, summary: "git push failed: HTTP/2 503" }), "transient");
  assert.equal(classifyRebaseFailure({ ...base, summary: "The requested URL returned error: 502" }), "transient");
});

test("a negated conflict mention is not a content conflict", () => {
  assert.equal(classifyRebaseFailure({ ...base, summary: "Rebase applied with no conflicts, but tests fail" }), "unknown");
  assert.equal(classifyRebaseFailure({ ...base, summary: "rebased cleanly without any conflicts; push rejected (non-fast-forward)" }), "unknown");
  assert.equal(classifyRebaseFailure({ ...base, summary: "no conflict markers left, but one conflict in a.ts remains unresolved" }), "content-conflict");
});

test("a repository-policy refusal is its own category, never retried", () => {
  for (const summary of [
    "remote: error: GH006: Protected branch update failed for refs/heads/feat/x.",
    "! [remote rejected] feat/x -> feat/x (protected branch hook declined)",
    "force-push is not allowed on this branch",
    "remote: error: GH013: Repository rule violations found for refs/heads/feat/x",
    "push declined: commits must have verified signatures",
    "remote: error: commits require signed commits on this branch",
    "push rejected: this branch requires linear history",
  ]) {
    assert.equal(classifyRebaseFailure({ ...base, summary }), "policy-refusal", summary);
    assert.equal(decideRebaseFailure({ key: "k", category: "policy-refusal", previous: null, canRebuildEnvelope: true }).action, "escalate");
  }
  // A satisfied policy followed by a network failure is transient, not a refusal.
  for (const summary of [
    "Rebased with signed commits and preserved linear history; git push failed: HTTP 503",
    "kept verified signatures intact; git push failed: HTTP/2 502",
  ]) {
    assert.equal(classifyRebaseFailure({ ...base, summary }), "transient", summary);
  }
  // Reported conflicts are still the blocker even when a push was also refused.
  assert.equal(
    classifyRebaseFailure({ ...base, summary: "CONFLICT (content): Merge conflict in a.ts\nprotected branch hook declined" }),
    "content-conflict",
  );
});

test("a failed-resolution sentence keeps its content-conflict category", () => {
  for (const summary of [
    "No conflicts could be resolved automatically; manual intervention required",
    "no conflicts were resolved",
  ]) {
    assert.equal(classifyRebaseFailure({ ...base, summary }), "content-conflict", summary);
  }
});

test("a conflict-absence statement is not a content conflict", () => {
  for (const summary of ["No conflicts were found; tests failed", "No conflicts remain; tests failed"]) {
    assert.equal(classifyRebaseFailure({ ...base, summary }), "unknown", summary);
  }
});

test("an explicit signing requirement is a refusal, alone or alongside a network failure", () => {
  for (const summary of ["Push rejected: commits must be signed", "Push rejected: commits must be signed\ngit push failed: HTTP 503"]) {
    assert.equal(classifyRebaseFailure({ ...base, summary }), "policy-refusal", summary);
  }
});

test("a descriptive protected-branch mention needs refusal context", () => {
  for (const summary of [
    "Rebased onto protected branch main; git push failed: HTTP 503",
    "branch protection is enabled on main; git push failed: HTTP 502",
    "Rebased onto protected branch main; git push failed: connection refused",
  ]) {
    assert.equal(classifyRebaseFailure({ ...base, summary }), "transient", summary);
  }
  assert.equal(classifyRebaseFailure({ ...base, summary: "push rejected by branch protection on main" }), "policy-refusal");
});

test("GitHub's own protected-ref refusal wordings win over accompanying network noise (issue #1826)", () => {
  for (const summary of [
    "remote: error: Cannot update this protected ref.\ngit fetch retry failed: HTTP 503",
    "remote: error: Cannot force-push to this protected branch\nconnection reset by peer",
    "remote: error: Changes must be made through a pull request.\ngit push failed: HTTP 502",
    "remote: error: Required status check \"ci\" is expected.\ngit push failed: connection refused",
    "remote: error: At least 1 approving review is required by reviewers with write access.\nnetwork is unreachable",
    "protected branch main; git push failed: HTTP 503 after the remote refused the update",
    // A causal policy clause stays a refusal when network noise sits in a separate clause.
    "Cannot push because of branch protection on main; a subsequent fetch failed: HTTP 503",
    "Failed to push due to branch protection, then git fetch failed: connection reset",
    "Cannot push because of branch protection on main, a subsequent fetch failed: HTTP 503",
  ]) {
    assert.equal(classifyRebaseFailure({ ...base, summary }), "policy-refusal", summary);
  }
  // Descriptive mentions with only network failures stay transient (incl. weak refusal verbs).
  for (const summary of [
    "Rebased onto protected branch main; push failed: connection refused",
    "Rebased onto protected branch main; failed to push: connection refused",
    "Rebased onto protected branch main; cannot push: HTTP 503",
    "Rebased onto protected branch main; can't push: connection timed out",
    "Rebased onto protected branch main; failed to update: bad gateway",
    "Rebased onto protected branch main; failed to push, connection refused",
    "Rebased onto protected branch main; cannot push, HTTP 503",
    "Rebased onto protected branch main; cannot push because connection refused",
    "Rebased onto protected branch main; failed to push due to HTTP 503",
  ]) {
    assert.equal(classifyRebaseFailure({ ...base, summary }), "transient", summary);
  }
});

// Issue #1845: classify a push refusal from the captured `git push` stderr, not the agent's prose.
test("structured push stderr: a GH00x / remote-rejected refusal is policy even beside a network error in the summary", () => {
  const pushStderr = [
    "remote: error: GH006: Protected branch update failed for refs/heads/main.",
    "remote: error: Changes must be pushed by an approved actor",
    "To https://github.com/o/r.git",
    " ! [remote rejected] feat -> main (protected branch hook declined)",
    "error: failed to push some refs to 'https://github.com/o/r.git'",
  ].join("\n");
  const summary = "push failed; the earlier fetch hit a 502 Bad Gateway, retried";
  assert.equal(classifyRebaseFailure({ ...base, summary }), "transient", "precondition: prose alone reads transient");
  assert.equal(classifyRebaseFailure({ ...base, summary, pushStderr }), "policy-refusal");
  assert.equal(classifyRebaseFailure({ ...base, summary, pushStderr: " ! [remote rejected] x -> x (refusing to allow a rule bypass)" }), "policy-refusal");
});

test("structured push stderr: a network failure is transient even when the prose mentions branch protection", () => {
  const pushStderr = "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 503";
  const summary = "Could not push to the protected branch, push refused";
  assert.equal(classifyRebaseFailure({ ...base, summary }), "policy-refusal", "precondition: prose alone reads policy");
  assert.equal(classifyRebaseFailure({ ...base, summary, pushStderr }), "transient");
});

test("structured push stderr: unrecognised or absent stderr falls back to the text heuristics", () => {
  assert.equal(classifyRebaseFailure({ ...base, summary: "git fetch failed: 502 Bad Gateway", pushStderr: "Everything up-to-date" }), "transient");
  assert.equal(classifyRebaseFailure({ ...base, summary: "gave up", pushStderr: null }), "unknown");
  assert.equal(classifyPushStderr("! [rejected] a -> a (non-fast-forward)"), null);
});

test("structured push stderr: permanent access failures are never transient (fall back to text)", () => {
  for (const pushStderr of [
    "remote: Permission to o/r.git denied to bot.\nfatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403",
    "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights",
    "remote: Repository not found.\nfatal: repository 'https://github.com/o/r.git/' not found",
    "fatal: unable to access 'https://github.com/o/r.git/': Some unexplained failure",
    "error: RPC failed; HTTP 413 curl 22 The requested URL returned error: 413\nfatal: the remote end hung up unexpectedly",
    "error: RPC failed; HTTP 422 curl 22 The requested URL returned error: 422",
    // The sandbox's own missing-credential failure (the supervisor pushes): never evidence either way.
    "fatal: could not read Username for 'https://github.com': No such device or address",
  ]) {
    assert.equal(classifyPushStderr(pushStderr), null, pushStderr);
  }
  assert.equal(classifyPushStderr("fatal: unable to access 'https://x/': Could not resolve host: x"), "transient");
  assert.equal(classifyPushStderr("error: RPC failed; HTTP 429 curl 22 The requested URL returned error: 429"), "transient");
  // Fatal-only 408/429 (no `error: RPC failed` line) is still a retryable transport failure.
  for (const code of ["408", "429"]) {
    assert.equal(classifyPushStderr(`fatal: unable to access 'https://x/': The requested URL returned error: ${code}`), "transient", code);
  }
});

test("merge-loop: pushStderr is reset on rebase-task entry so a retry never inherits stale stderr", async () => {
  const { readFileSync } = await import("node:fs");
  const xml = readFileSync(new URL("../resources/processes/merge-loop.bpmn", import.meta.url), "utf8");
  const resets = xml.match(/<zeebe:input source="=null" target="pushStderr" \/>/g) ?? [];
  const readers = xml.match(/then pushStderr else null" target="rebaseLastPushStderr"/g) ?? [];
  assert.ok(readers.length > 0);
  assert.equal(resets.length, readers.length);
});
