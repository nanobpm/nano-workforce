// Issue #1884: a `pr` wait whose awaited PR was closed WITHOUT merging must not poll forever.
import { test } from "node:test";
import { assert, assertEquals, assertRejects, assertStringIncludes } from "#test-assert";
import { type ProbeExec, ProbeUnobservableError, parseProbe, probeOnce } from "./readiness.ts";

type Reply = { code: number; stdout: string; stderr: string };
const ok = (v: unknown): Reply => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });

/** Route each `gh` command by its shape; anything unrouted (graphql event enrichment) fails softly. */
function routedExec(routes: Array<[RegExp, Reply]>, calls: string[] = []): ProbeExec {
  return {
    async httpGet() {
      return { status: 0, body: "" };
    },
    async run(command) {
      calls.push(command);
      for (const [re, reply] of routes) if (re.test(command)) return reply;
      return { code: 1, stdout: "", stderr: "unrouted" };
    },
  };
}

const closedPr = ok({ state: "CLOSED", mergedAt: null, isDraft: false, headRefOid: "h", mergeCommit: null, statusCheckRollup: [] });
const openPr = ok({ state: "OPEN", mergedAt: null, isDraft: false, headRefOid: "h", mergeCommit: null, statusCheckRollup: [] });
const awaited = /gh pr view '1618' --repo 'o\/r' --json 'state,mergedAt/;
const closingIssues = /gh pr view '1618' --repo 'o\/r' --json 'closingIssuesReferences'/;
const issueView = /gh issue view '1560' --repo 'o\/r'/;
const probe = () => parseProbe({ kind: "pr", target: "o/r#1618", match: { prState: "merged" } });

test("#1884 closed-unmerged PR with a merged replacement that closed its issue: ready, binds the replacement", async () => {
  const exec = routedExec([
    [awaited, closedPr],
    [closingIssues, ok({ closingIssuesReferences: [{ number: 1560, repository: { name: "r", owner: { login: "o" } } }] })],
    [issueView, ok({ state: "CLOSED", stateReason: "COMPLETED", closedByPullRequestsReferences: [{ number: 1855, url: "https://github.com/o/r/pull/1855" }] })],
    [/gh pr view '1855' --repo 'o\/r' --json 'state'$/, ok({ state: "MERGED" })],
    [/gh pr view '1855' --repo 'o\/r' --json 'state,mergedAt/, ok({ state: "MERGED", mergedAt: "2026-12-22T10:00:00Z", mergeCommit: { oid: "beef" } })],
  ]);
  const res = await probeOnce(probe(), exec, {});
  assert(res.ready);
  assertEquals(res.bind?.pr, "o/r#1855");
  assertEquals(res.bind?.closingPr, "o/r#1855", "#1887: the replacement is the bound pr fact source");
  assertEquals(res.bind?.mergedSha, "beef");
  assertStringIncludes(res.detail, "replacement o/r#1855");
});

test("#1884 closed-unmerged PR with no merged replacement raises (one incident, not a silent poll)", async () => {
  const exec = routedExec([
    [awaited, closedPr],
    [closingIssues, ok({ closingIssuesReferences: [{ number: 1560 }] })],
    [issueView, ok({ state: "OPEN", stateReason: null, closedByPullRequestsReferences: [] })],
  ]);
  await assertRejects(() => probeOnce(probe(), exec, {}), ProbeUnobservableError, "o/r#1618 was closed without merging");
});

test("#1884 a closed PR that is reopened keeps polling as not-ready (no replacement lookup)", async () => {
  const calls: string[] = [];
  const res = await probeOnce(probe(), routedExec([[awaited, openPr]], calls), {});
  assertEquals(res.ready, false);
  assertEquals(res.detail, "pr not merged yet");
  assert(!calls.some((c) => closingIssues.test(c)));
});

test("#1884 an unreadable GitHub response is not a closed PR: stays not-ready, never escalates", async () => {
  // The awaited PR read itself fails.
  const r1 = await probeOnce(probe(), routedExec([[awaited, { code: 1, stdout: "", stderr: "HTTP 502" }]]), {});
  assertEquals(r1.ready, false);
  // The replacement lookup fails / is garbled.
  const r2 = await probeOnce(probe(), routedExec([[awaited, closedPr], [closingIssues, { code: 1, stdout: "", stderr: "HTTP 502" }]]), {});
  assertEquals(r2.ready, false);
  const r3 = await probeOnce(probe(), routedExec([[awaited, closedPr], [closingIssues, { code: 0, stdout: "garbage", stderr: "" }]]), {});
  assertEquals(r3.ready, false);
  const r4 = await probeOnce(
    probe(),
    routedExec([[awaited, closedPr], [closingIssues, ok({ closingIssuesReferences: [{ number: 1560 }] })], [issueView, { code: 1, stdout: "", stderr: "HTTP 500" }]]),
    {},
  );
  assertEquals(r4.ready, false);
});

test("#1885 review: every unreadable replacement-lookup stage stays not-ready, never a no-replacement incident", async () => {
  const issue1560 = ok({ closingIssuesReferences: [{ number: 1560 }] });
  const closedIssue = ok({ state: "CLOSED", stateReason: "COMPLETED", closedByPullRequestsReferences: [{ number: 1855, url: "https://github.com/o/r/pull/1855" }] });
  const cases: Array<Array<[RegExp, Reply]>> = [
    // malformed closing-issue entries
    [[awaited, closedPr], [closingIssues, ok({ closingIssuesReferences: ["x"] })]],
    [[awaited, closedPr], [closingIssues, ok({ closingIssuesReferences: [{ number: "nope" }] })]],
    // incomplete issue object
    [[awaited, closedPr], [closingIssues, issue1560], [issueView, ok({ stateReason: "COMPLETED" })]],
    [[awaited, closedPr], [closingIssues, issue1560], [issueView, ok({ state: "CLOSED", stateReason: "COMPLETED" })]],
    // failed closing-PR state read (previously swallowed by enrichment)
    [[awaited, closedPr], [closingIssues, issue1560], [issueView, closedIssue], [/--json 'state'$/, { code: 1, stdout: "", stderr: "HTTP 502" }]],
    [[awaited, closedPr], [closingIssues, issue1560], [issueView, closedIssue], [/--json 'state'$/, ok({})]],
    // garbled final PR view
    [[awaited, closedPr], [closingIssues, issue1560], [issueView, closedIssue], [/--json 'state'$/, ok({ state: "MERGED" })], [/gh pr view '1855' --repo 'o\/r' --json 'state,mergedAt/, { code: 0, stdout: "garbage", stderr: "" }]],
  ];
  for (const routes of cases) {
    const res = await probeOnce(probe(), routedExec(routes), {});
    assertEquals(res.ready, false);
  }
});

test("#1887 a merged awaited PR binds itself as closingPr (the node's bound pr fact)", async () => {
  const res = await probeOnce(
    probe(),
    routedExec([[awaited, ok({ state: "MERGED", mergedAt: "2026-12-22T10:00:00Z", mergeCommit: { oid: "cafe" } })]], []),
    {},
  );
  assertEquals(res.ready, true);
  assertEquals(res.bind?.closingPr, "o/r#1618");
  assertEquals(res.bind?.mergedSha, "cafe");
});
