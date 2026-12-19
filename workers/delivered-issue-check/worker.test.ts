import assert from "node:assert/strict";
import { test } from "node:test";
import type { Rest } from "../../app/deliveryPrecheck.ts";
import { DeliveredIssueUnreadableError } from "../../app/deliveredIssue.ts";
import { GithubReadError } from "../../app/githubTransient.ts";
import { runDeliveredIssueCheck, settleReadFailure } from "./worker.ts";

const rest =
  (issueState: string, merged: boolean): Rest =>
  async (_m, path) =>
    path.includes("/pulls/") ? (merged ? { merged, state: "closed", merged_at: "2026-01-01T00:00:00Z" } : { merged, state: "open", merged_at: null }) : { state: issueState };

test("check worker: merged PR + open issue → issueOpenAfterDelivery with the PR url", async () => {
  assert.deepEqual(await runDeliveredIssueCheck(rest("open", true), { repo: "o/r", issueNumber: 7, prKey: "o/r#9" }), {
    issueOpenAfterDelivery: true,
    deliveredPrs: "https://github.com/o/r/pull/9",
  });
});

test("check worker: closed issue or missing inputs → nothing to settle", async () => {
  const no = { issueOpenAfterDelivery: false, deliveredPrs: "" };
  assert.deepEqual(await runDeliveredIssueCheck(rest("closed", true), { repo: "o/r", issueNumber: 7, prKey: "o/r#9" }), no);
  assert.deepEqual(await runDeliveredIssueCheck(rest("open", true), { repo: "o/r", issueNumber: 7, prKey: null }), no);
});

test("check worker: an unreadable GitHub response propagates (retry), never issueOpenAfterDelivery=false", async () => {
  const none: Rest = async () => null;
  await assert.rejects(runDeliveredIssueCheck(none, { repo: "o/r", issueNumber: 7, prKey: "o/r#9" }), DeliveredIssueUnreadableError);
});

test("check worker: only a not-found ends quietly; auth/permission and unknown failures propagate", () => {
  assert.equal(settleReadFailure(new GithubReadError("github 404 Not Found", { status: 404 })).cause, "not-found");
  for (const status of [401, 403, 422, 500]) {
    const err = new GithubReadError(`github ${status} x`, { status });
    assert.throws(() => settleReadFailure(err), (e) => e === err, `status ${status} must propagate`);
  }
  const unknown = new Error("boom");
  assert.throws(() => settleReadFailure(unknown), (e) => e === unknown);
});
