import assert from "node:assert/strict";
import { test } from "node:test";
import type { Rest } from "../../app/deliveryPrecheck.ts";
import { runDeliveredIssueCheck } from "./worker.ts";

const rest =
  (issueState: string, merged: boolean): Rest =>
  async (_m, path) =>
    path.includes("/pulls/") ? { merged } : { state: issueState };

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
