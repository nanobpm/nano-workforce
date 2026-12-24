import assert from "node:assert/strict";
import { test } from "node:test";
import { GithubReadError } from "../../app/githubTransient.ts";
import { makeHandler } from "./worker.ts";

const app = { log: { info: () => {}, warn: () => {} } };
const job = { variables: { repo: "o/r", issueNumber: 7 } };
// biome-ignore lint/suspicious/noExplicitAny: minimal job/app doubles for the handler under test
const run = (h: ReturnType<typeof makeHandler>) => h(job as any, app as any);

test("discover-sub-issues: a transient read failure is rethrown unchanged (retried), never an empty list", async () => {
  const err = new GithubReadError("github 503 Service Unavailable", { status: 503 });
  await assert.rejects(
    run(makeHandler(async () => Promise.reject(err))),
    (e) => e === err,
  );
});

test("discover-sub-issues: a permanent read failure fails with a clear classified error, never an empty list", async () => {
  const err = new GithubReadError("github 404 Not Found", { status: 404 });
  await assert.rejects(run(makeHandler(async () => Promise.reject(err))), (e) => {
    assert.ok(e instanceof Error && e !== err);
    assert.match(e.message, /\[discover-sub-issues\] cannot read o\/r#7's sub-issues: GitHub resource not found \(404\)/);
    return true;
  });
});

test("discover-sub-issues: a successful read is returned as the modelled outputs", async () => {
  const out = await run(makeHandler(async () => ({ adoptedTasks: [], subIssueCount: 0, subIssueBrief: "" })));
  assert.deepEqual(out, { adoptedTasks: [], subIssueCount: 0, subIssueBrief: "" });
});
