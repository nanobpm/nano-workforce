// Issue #1254: pre-dispatch delivery check + verification of an agent's "already delivered" claim,
// driven by fake GitHub REST responses.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import {
  classifyIssueDelivery,
  closesIssue,
  extractPrRefs,
  precheckIssueDelivery,
  type Rest,
  SUPERSEDED_LABEL,
  settleIssueWithEvidence,
  verifyDeliveredClaim,
} from "./deliveryPrecheck.ts";
import { flagUnownedOpenIssue } from "./issueOwnership.ts";

const REPO = "o/r";

function fakeRest(routes: Record<string, unknown>): { rest: Rest; calls: string[] } {
  const calls: string[] = [];
  const rest: Rest = async (method, path, body) => {
    calls.push(`${method} ${path}${body ? ` ${JSON.stringify(body)}` : ""}`);
    const key = `${method} ${path.split("?")[0]}`;
    if (!(key in routes)) throw new Error(`404 ${key}`);
    return routes[key];
  };
  return { rest, calls };
}

const openIssue = { state: "open", sub_issues_summary: { total: 0 } };
const xref = (n: number, body: string, merged: boolean) => ({
  event: "cross-referenced",
  source: { issue: { html_url: `https://github.com/o/r/pull/${n}`, title: "t", body, pull_request: { merged_at: merged ? "2026-12-01" : null } } },
});

test("an already-CLOSED issue is already-delivered and is not re-closed", async () => {
  const { rest } = fakeRest({ "GET repos/o/r/issues/5": { state: "closed" }, "GET repos/o/r/issues/5/timeline": [] });
  const d = await precheckIssueDelivery(rest, REPO, 5, "feat/issue-5");
  assertEquals(d.verdict, "already-delivered");
  assertEquals(d.close, false);
});

test("an open issue closed by a MERGED PR's closing reference is already-delivered and closed", async () => {
  const { rest } = fakeRest({
    "GET repos/o/r/issues/5": openIssue,
    "GET repos/o/r/issues/5/timeline": [xref(3027, "Fixes #5", true)],
    "GET repos/o/r/pulls": [],
  });
  const d = await precheckIssueDelivery(rest, REPO, 5, "feat/issue-5");
  assertEquals(d.verdict, "already-delivered");
  assertEquals(d.close, true);
  assert(d.evidence.includes("https://github.com/o/r/pull/3027"));
});

test("a merged 'Part of' slice, or an unmerged closing PR, is NOT evidence — dispatch", async () => {
  const { rest } = fakeRest({
    "GET repos/o/r/issues/5": openIssue,
    "GET repos/o/r/issues/5/timeline": [xref(1, "Part of #5", true), xref(2, "Closes #5", false), xref(3, "Closes #55", true)],
    "GET repos/o/r/pulls": [],
  });
  assertEquals((await precheckIssueDelivery(rest, REPO, 5, "feat/issue-5")).verdict, "none");
});

test("an issue turned into an EPIC with sub-issues is superseded and left open", async () => {
  const { rest } = fakeRest({
    "GET repos/o/r/issues/5": { state: "open", sub_issues_summary: { total: 2 } },
    "GET repos/o/r/issues/5/sub_issues": [{ html_url: "https://github.com/o/r/issues/6" }, { html_url: "https://github.com/o/r/issues/7" }],
    "GET repos/o/r/issues/5/timeline": [],
    "GET repos/o/r/pulls": [],
  });
  const d = await precheckIssueDelivery(rest, REPO, 5, "feat/issue-5");
  assertEquals(d.verdict, "superseded");
  assertEquals(d.close, false);
  assert(d.evidence.includes("o/r#6") && d.evidence.includes("o/r#7"));
});

test("branch deleted but a merged PR from it exists → delivered, not a first run", async () => {
  const { rest, calls } = fakeRest({
    "GET repos/o/r/issues/5": openIssue,
    "GET repos/o/r/issues/5/timeline": [],
    "GET repos/o/r/pulls": [{ number: 9, merged_at: "2026-12-01", html_url: "https://github.com/o/r/pull/9" }],
  });
  const d = await precheckIssueDelivery(rest, REPO, 5, "feat/issue-5");
  assertEquals(d.verdict, "already-delivered");
  assert(d.evidence.includes("merged from this run's branch"));
  assert(calls.some((c) => c.includes("head=o%3Afeat%2Fissue-5")), "looked up the run's own branch");
});

test("unreadable GitHub fails OPEN (dispatch as before)", async () => {
  const { rest } = fakeRest({});
  assertEquals((await precheckIssueDelivery(rest, REPO, 5, "feat/issue-5")).verdict, "none");
});

test("settleIssueWithEvidence comments with the evidence and closes only when asked", async () => {
  const f = fakeRest({ "POST repos/o/r/issues/5/comments": {}, "PATCH repos/o/r/issues/5": {} });
  await settleIssueWithEvidence(f.rest, REPO, 5, "already-delivered", "EVIDENCE", true);
  assert(f.calls[0].includes("EVIDENCE") && f.calls[0].includes("nano-agent"));
  assert(f.calls[1].startsWith("PATCH") && f.calls[1].includes("completed"));
  const g = fakeRest({ "POST repos/o/r/issues/5/comments": {} });
  await settleIssueWithEvidence(g.rest, REPO, 5, "superseded", "E", false);
  assertEquals(g.calls.length, 1);
});

test("verifyDeliveredClaim: merged + touches the issue verifies; otherwise null", async () => {
  const pr = (merged: boolean, body: string) => ({ merged_at: merged ? "x" : null, title: "t", body, html_url: "https://github.com/o/r/pull/9" });
  const ok = fakeRest({ "GET repos/o/r/pulls/9": pr(true, "Closes #5") });
  assert((await verifyDeliveredClaim(ok.rest, REPO, 5, "already delivered by #9")) !== null);
  const unmerged = fakeRest({ "GET repos/o/r/pulls/9": pr(false, "Closes #5") });
  assertEquals(await verifyDeliveredClaim(unmerged.rest, REPO, 5, "delivered by o/r#9"), null);
  const unrelated = fakeRest({ "GET repos/o/r/pulls/9": pr(true, "Closes #6") });
  assertEquals(await verifyDeliveredClaim(unrelated.rest, REPO, 5, "https://github.com/o/r/pull/9"), null);
  assertEquals(await verifyDeliveredClaim(ok.rest, REPO, 5, "no link at all"), null);
});

test("helpers: closing keywords and PR-ref extraction", () => {
  assert(closesIssue("Closes #5", REPO, 5, REPO));
  assert(closesIssue("resolves o/r#5", REPO, 5, "x/y"));
  assert(!closesIssue("Closes #5", REPO, 5, "x/y"), "a bare #5 in another repo is not this issue");
  assert(!closesIssue("Closes #50", REPO, 5, REPO));
  assertEquals(extractPrRefs("see https://github.com/a/b/pull/3 and x/y#4 and #5", REPO), [
    { repo: "a/b", number: 3 },
    { repo: "x/y", number: 4 },
    { repo: REPO, number: 5 },
  ]);
  assertEquals(classifyIssueDelivery("o/r#1", { state: "open", subIssues: [], subIssueCount: 0, mergedPrs: [] }).verdict, "none");
});

test("an epic-superseded run is not flagged as an unowned open issue", () => {
  assertEquals(flagUnownedOpenIssue(SUPERSEDED_LABEL, "open"), null);
});
