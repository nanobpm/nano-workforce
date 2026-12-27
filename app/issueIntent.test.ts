import assert from "node:assert/strict";
import { test } from "node:test";
import { type IssueIntentErrorCode, MAX_INTENT_ISSUES, MAX_INTENT_PREDECESSORS, parseIssueIntent } from "./issueIntent.ts";

const base = { name: "Diamond", repository: "nanobpm/nano-workforce", baseBranch: "main" };
const diamond = { ...base, issues: [1, { issue: 2, id: "api", after: [1] }, { issue: 3, after: [1] }, { issue: 4, after: ["api", 3] }] };

function codes(input: unknown): IssueIntentErrorCode[] {
  const r = parseIssueIntent(input);
  assert.equal(r.ok, false);
  return r.errors.map((e) => e.code);
}

test("parses the epic diamond into canonical identities, predecessor sets and paths", () => {
  const r = parseIssueIntent(diamond);
  assert.ok(r.ok);
  assert.deepEqual(r.intent, {
    name: "Diamond",
    repository: "nanobpm/nano-workforce",
    baseBranch: "main",
    issues: [
      { issue: 1, ref: "nanobpm/nano-workforce#1", alias: null, path: "issues[0]", after: [] },
      { issue: 2, ref: "nanobpm/nano-workforce#2", alias: "api", path: "issues[1]", after: [1] },
      { issue: 3, ref: "nanobpm/nano-workforce#3", alias: null, path: "issues[2]", after: [1] },
      { issue: 4, ref: "nanobpm/nano-workforce#4", alias: null, path: "issues[3]", after: [2, 3] },
    ],
  });
});

test("reordered input (forward references) yields the same predecessor sets", () => {
  const r = parseIssueIntent({ ...base, issues: [{ issue: 4, after: [3, "api"] }, { issue: 3, after: [1] }, { issue: 2, id: "api", after: [1] }, 1] });
  assert.ok(r.ok);
  const sets = Object.fromEntries(r.intent.issues.map((i) => [i.issue, i.after]));
  assert.deepEqual(sets, { 1: [], 2: [1], 3: [1], 4: [2, 3] });
  assert.equal(r.intent.issues[0]?.path, "issues[0]");
});

test("independent roots carry no dependencies; array order implies none", () => {
  const r = parseIssueIntent({ ...base, issues: [5, 6, 7] });
  assert.ok(r.ok);
  assert.ok(r.intent.issues.every((i) => i.after.length === 0));
});

test("rejects non-object, unknown fields and malformed repo/branch/name", () => {
  assert.deepEqual(codes(null), ["not_object"]);
  assert.deepEqual(codes([1]), ["not_object"]);
  assert.deepEqual(codes({ ...diamond, extra: 1 }), ["unknown_field"]);
  assert.deepEqual(codes({ ...base, issues: [{ issue: 1, needs: [] }] }), ["unknown_field"]);
  const known = parseIssueIntent({ ...base, issues: [{ issue: 1, needs: [] }] });
  assert.equal(known.ok, false);
  assert.equal(known.errors[0]?.issue, 1);
  const unknown = parseIssueIntent({ ...base, issues: [{ issue: 0, needs: [] }] });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.errors.find((e) => e.code === "unknown_field")?.issue, undefined);
  assert.deepEqual(codes({ ...diamond, repository: "nanobpm" }), ["invalid_repository"]);
  assert.deepEqual(codes({ ...diamond, repository: "a/b.git" }), ["invalid_repository"]);
  assert.deepEqual(codes({ ...diamond, baseBranch: "-x" }), ["invalid_base_branch"]);
  assert.deepEqual(codes({ ...diamond, baseBranch: "a b" }), ["invalid_base_branch"]);
  assert.deepEqual(codes({ ...diamond, name: "" }), ["invalid_name"]);
  assert.deepEqual(codes({ ...diamond, name: "x".repeat(201) }), ["invalid_name"]);
});

test("rejects empty and oversized input", () => {
  assert.deepEqual(codes({ ...base, issues: [] }), ["empty_issues"]);
  assert.deepEqual(codes({ ...base }), ["empty_issues"]);
  const many = Array.from({ length: MAX_INTENT_ISSUES + 1 }, (_, i) => i + 1);
  assert.deepEqual(codes({ ...base, issues: many }), ["too_many_issues"]);
  const preds = Array.from({ length: MAX_INTENT_PREDECESSORS + 1 }, (_, i) => i + 2);
  assert.deepEqual(codes({ ...base, issues: [{ issue: 1, after: preds }] }), ["too_many_predecessors"]);
});

test("rejects unsafe issue numbers and aliases", () => {
  for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(codes({ ...base, issues: [bad] }), ["invalid_issue_number"]);
    assert.deepEqual(codes({ ...base, issues: [{ issue: bad }] }), ["invalid_issue_number"]);
  }
  assert.deepEqual(codes({ ...base, issues: ["1"] }), ["invalid_entry"]);
  for (const bad of ["1x", "a b", "", "x".repeat(65), "$(rm)", 3]) {
    assert.deepEqual(codes({ ...base, issues: [{ issue: 1, id: bad }] }), ["invalid_alias"]);
  }
});

test("rejects duplicate numbers, aliases and predecessors with paths", () => {
  const dupIssue = parseIssueIntent({ ...base, issues: [1, { issue: 1 }] });
  assert.deepEqual(dupIssue.errors, [{ code: "duplicate_issue", path: "issues[1]", issue: 1, message: "issue #1 is already listed at issues[0]." }]);
  assert.deepEqual(codes({ ...base, issues: [{ issue: 1, id: "a" }, { issue: 2, id: "a" }] }), ["duplicate_alias"]);
  const dupPred = parseIssueIntent({ ...base, issues: [{ issue: 1, id: "one" }, { issue: 2, after: [1, "one"] }] });
  assert.equal(dupPred.errors[0]?.code, "duplicate_predecessor");
  assert.equal(dupPred.errors[0]?.path, "issues[1].after[1]");
});

test("rejects ambiguous, unknown and invalid refs and self-edges", () => {
  assert.deepEqual(codes({ ...base, issues: [1, { issue: 2, after: ["1"] }] }), ["ambiguous_ref"]);
  assert.deepEqual(codes({ ...base, issues: [1, { issue: 2, after: ["#1"] }] }), ["ambiguous_ref"]);
  assert.deepEqual(codes({ ...base, issues: [1, { issue: 2, after: [9] }] }), ["unknown_ref"]);
  assert.deepEqual(codes({ ...base, issues: [1, { issue: 2, after: ["nope"] }] }), ["unknown_ref"]);
  assert.deepEqual(codes({ ...base, issues: [1, { issue: 2, after: [{}] }] }), ["invalid_ref"]);
  assert.deepEqual(codes({ ...base, issues: [1, { issue: 2, after: [0] }] }), ["invalid_ref"]);
  assert.deepEqual(codes({ ...base, issues: [{ issue: 2, after: "1" }] }), ["invalid_after"]);
  const self = parseIssueIntent({ ...base, issues: [{ issue: 2, id: "me", after: ["me"] }] });
  assert.deepEqual(self.errors.map((e) => [e.code, e.path, e.issue]), [["self_dependency", "issues[0].after[0]", 2]]);
});

test("rejects cycles with a stable, deterministic report", () => {
  const input = { ...base, issues: [{ issue: 3, after: [1] }, { issue: 1, after: [2] }, { issue: 2, after: [3] }, 4] };
  const r = parseIssueIntent(input);
  assert.deepEqual(r.errors, [{ code: "cycle", path: "issues[1].after", issue: 1, message: "dependency cycle: #1 → #2 → #3 → #1." }]);
  assert.deepEqual(parseIssueIntent(input), r);
});

test("collects multiple independent errors in one pass", () => {
  assert.deepEqual(codes({ name: "x", repository: "bad", baseBranch: "", issues: [1, 1] }), [
    "invalid_repository",
    "invalid_base_branch",
    "duplicate_issue",
  ]);
});
