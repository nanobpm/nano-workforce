// Issue #1254: pre-dispatch delivery check + verification of an agent's "already delivered" claim,
// driven by fake GitHub REST responses.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import {
  classifyIssueDelivery,
  closesIssue,
  extractPrRefs,
  fetchSubIssueKeys,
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
/** A full REST pull that GitHub confirms merged into o/r (overridable). */
const fullPr = (n: number, body: string, extra: Record<string, unknown> = {}) => ({
  number: n,
  html_url: `https://github.com/o/r/pull/${n}`,
  title: "t",
  body,
  merged: true,
  state: "closed",
  merged_at: "2026-12-01",
  base: { ref: "main", repo: { full_name: "o/r" } },
  ...extra,
});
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
    "GET repos/o/r/pulls/3027": fullPr(3027, "Fixes #5"),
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
    "GET repos/o/r/pulls": [{ ...fullPr(9, "Closes #5"), merged: undefined }],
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
  const w = f.calls.filter((c) => !c.startsWith("GET"));
  assert(w[0].startsWith("POST") && w[0].includes("EVIDENCE") && w[0].includes("nano-agent"));
  assert(w[1].startsWith("PATCH") && w[1].includes("completed"));
  const g = fakeRest({ "POST repos/o/r/issues/5/comments": {} });
  await settleIssueWithEvidence(g.rest, REPO, 5, "superseded", "E", false);
  assertEquals(g.calls.filter((c) => !c.startsWith("GET")).length, 1);
});

test("verifyDeliveredClaim: merged + touches the issue verifies; otherwise null", async () => {
  const pr = (merged: boolean, body: string) => fullPr(9, body, merged ? {} : { merged: false, merged_at: null });
  const ok = fakeRest({ "GET repos/o/r/pulls/9": pr(true, "Closes #5"), "GET repos/o/r/issues/5/timeline": [] });
  assert((await verifyDeliveredClaim(ok.rest, REPO, 5, "already delivered by #9")) !== null);
  const unmerged = fakeRest({ "GET repos/o/r/pulls/9": pr(false, "Closes #5"), "GET repos/o/r/issues/5/timeline": [] });
  assertEquals(await verifyDeliveredClaim(unmerged.rest, REPO, 5, "delivered by o/r#9"), null);
  const unrelated = fakeRest({ "GET repos/o/r/pulls/9": pr(true, "Closes #6"), "GET repos/o/r/issues/5/timeline": [] });
  assertEquals(await verifyDeliveredClaim(unrelated.rest, REPO, 5, "https://github.com/o/r/pull/9"), null);
  assertEquals(await verifyDeliveredClaim(ok.rest, REPO, 5, "no link at all"), null);
});

test("helpers: closing keywords and PR-ref extraction", () => {
  assert(closesIssue("Closes #5", REPO, 5, REPO));
  assert(closesIssue("resolves o/r#5", REPO, 5, "x/y"));
  assert(!closesIssue("Closes #5", REPO, 5, "x/y"), "a bare #5 in another repo is not this issue");
  assert(!closesIssue("Closes #50", REPO, 5, REPO));
  // A numeric PREFIX of an invalid token is not a reference (review r4940635496).
  assert(!closesIssue("Closes #5abc", REPO, 5, REPO));
  assert(!closesIssue("Closes o/r#5abc", REPO, 5, "x/y"));
  assert(!closesIssue("Fixes https://github.com/o/r/issues/5abc", REPO, 5, "x/y"));
  assert(!closesIssue("Closes o/r#5/x", REPO, 5, "x/y"));
  // Sentence punctuation after a complete token still counts.
  assert(closesIssue("This closes #5.", REPO, 5, REPO));
  assert(closesIssue("(fixes o/r#5)", REPO, 5, "x/y"));
  assert(closesIssue("Resolves: https://github.com/o/r/issues/5, thanks", REPO, 5, "x/y"));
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

const reopened = (at: string) => ({ event: "reopened", created_at: at });
const xrefAt = (n: number, body: string, mergedAt: string) => ({
  event: "cross-referenced",
  source: { issue: { html_url: `https://github.com/o/r/pull/${n}`, title: "t", body, pull_request: { merged_at: mergedAt } } },
});

test("a REOPENED issue is not re-closed by a closing PR merged before the reopen — dispatch", async () => {
  const { rest, calls } = fakeRest({
    "GET repos/o/r/issues/5": openIssue,
    "GET repos/o/r/issues/5/timeline": [xrefAt(3, "Fixes #5", "2026-12-01T00:00:00Z"), reopened("2026-12-05T00:00:00Z")],
    "GET repos/o/r/pulls/3": fullPr(3, "Fixes #5", { merged_at: "2026-12-01T00:00:00Z" }),
    "GET repos/o/r/pulls": [{ ...fullPr(9, "Closes #5", { merged_at: "2026-12-02T00:00:00Z" }), merged: undefined }],
  });
  const d = await precheckIssueDelivery(rest, REPO, 5, "feat/issue-5");
  assertEquals(d.verdict, "none");
  assert(!calls.some((c) => c.startsWith("PATCH")));
});

test("a reopened issue IS delivered by a closing PR merged after the reopen", async () => {
  const { rest } = fakeRest({
    "GET repos/o/r/issues/5": openIssue,
    "GET repos/o/r/issues/5/timeline": [reopened("2026-12-05T00:00:00Z"), xrefAt(3, "Fixes #5", "2026-12-06T00:00:00Z")],
    "GET repos/o/r/pulls/3": fullPr(3, "Fixes #5", { merged_at: "2026-12-06T00:00:00Z" }),
    "GET repos/o/r/pulls": [],
  });
  assertEquals((await precheckIssueDelivery(rest, REPO, 5, "feat/issue-5")).verdict, "already-delivered");
});

test("a merged 'Part of' PR from the run's own branch is NOT evidence — dispatch", async () => {
  const { rest } = fakeRest({
    "GET repos/o/r/issues/5": openIssue,
    "GET repos/o/r/issues/5/timeline": [],
    "GET repos/o/r/pulls": [{ ...fullPr(9, "Part of #5"), merged: undefined }],
  });
  assertEquals((await precheckIssueDelivery(rest, REPO, 5, "feat/issue-5")).verdict, "none");
});

test("an unreadable timeline trusts no merged-PR evidence (head-branch included) — dispatch", async () => {
  const { rest } = fakeRest({
    "GET repos/o/r/issues/5": openIssue,
    "GET repos/o/r/pulls": [{ ...fullPr(9, "Closes #5"), merged: undefined }],
  });
  assertEquals((await precheckIssueDelivery(rest, REPO, 5, "feat/issue-5")).verdict, "none");
});

test("verifyDeliveredClaim uses the precheck rule: 'Part of', pre-reopen, or unreadable timeline → null", async () => {
  const pr = (body: string, mergedAt = "2026-12-01T00:00:00Z") => fullPr(9, body, { merged_at: mergedAt });
  const partOf = fakeRest({ "GET repos/o/r/pulls/9": pr("Part of #5"), "GET repos/o/r/issues/5/timeline": [] });
  assertEquals(await verifyDeliveredClaim(partOf.rest, REPO, 5, "delivered by #9"), null);
  const mention = fakeRest({ "GET repos/o/r/pulls/9": pr("see o/r#5"), "GET repos/o/r/issues/5/timeline": [] });
  assertEquals(await verifyDeliveredClaim(mention.rest, REPO, 5, "delivered by #9"), null);
  const stale = fakeRest({ "GET repos/o/r/pulls/9": pr("Closes #5"), "GET repos/o/r/issues/5/timeline": [reopened("2026-12-05T00:00:00Z")] });
  assertEquals(await verifyDeliveredClaim(stale.rest, REPO, 5, "delivered by #9"), null);
  const noTimeline = fakeRest({ "GET repos/o/r/pulls/9": pr("Closes #5") });
  assertEquals(await verifyDeliveredClaim(noTimeline.rest, REPO, 5, "delivered by #9"), null);
});

test("settleIssueWithEvidence throws when the comment or close has no transport (null reply)", async () => {
  const noComment: Rest = async () => null;
  let threw = false;
  try {
    await settleIssueWithEvidence(noComment, REPO, 5, "already-delivered", "E", true);
  } catch {
    threw = true;
  }
  assert(threw, "comment with no transport must throw");
  const noClose: Rest = async (method) => (method === "POST" ? {} : null);
  threw = false;
  try {
    await settleIssueWithEvidence(noClose, REPO, 5, "already-delivered", "E", true);
  } catch {
    threw = true;
  }
  assert(threw, "close with no transport must throw");
});

test("unknown current issue state never skips, even with merged-PR evidence (fail open)", async () => {
  const { rest } = fakeRest({ "GET repos/o/r/issues/5/timeline": [xref(3027, "Fixes #5", true)], "GET repos/o/r/pulls": [] });
  assertEquals((await precheckIssueDelivery(rest, REPO, 5, "feat/issue-5")).verdict, "none");
});

test("an incomplete timeline (unreadable later page, or page cap hit) is never trusted", async () => {
  const full = Array.from({ length: 100 }, () => xref(3027, "Fixes #5", true));
  const pages = (n: number | "fail"): Rest => async (_m, path) => {
    if (path === "repos/o/r/issues/5") return openIssue;
    if (path.startsWith("repos/o/r/issues/5/timeline")) {
      const page = Number(new URL(`http://x/${path}`).searchParams.get("page"));
      if (n === "fail") { if (page === 1) return full; throw new Error("500"); }
      return full;
    }
    if (path.startsWith("repos/o/r/pulls/")) return fullPr(3027, "Fixes #5");
    return [];
  };
  for (const rest of [pages("fail"), pages(0)]) {
    assertEquals((await precheckIssueDelivery(rest, REPO, 5, undefined)).verdict, "none");
    assertEquals(await verifyDeliveredClaim(rest, REPO, 5, "#3027"), null);
  }
});

test("settleIssueWithEvidence is idempotent: an already-posted evidence comment is not re-posted, the close still retries", async () => {
  const first = fakeRest({ "GET repos/o/r/issues/5/comments": [], "POST repos/o/r/issues/5/comments": {}, "PATCH repos/o/r/issues/5": null });
  await settleIssueWithEvidence(first.rest, REPO, 5, "already-delivered", "EV", true).catch(() => undefined);
  const body = JSON.parse(first.calls.find((c) => c.startsWith("POST"))?.replace(/^POST \S+ /, "") ?? "{}").body;
  const again = fakeRest({ "GET repos/o/r/issues/5/comments": [{ body }], "PATCH repos/o/r/issues/5": {} });
  await settleIssueWithEvidence(again.rest, REPO, 5, "already-delivered", "EV", true);
  assert(!again.calls.some((c) => c.startsWith("POST")), "no duplicate evidence comment");
  assert(again.calls.some((c) => c.startsWith("PATCH")), "the unfinished close is retried");
});

test("delivery evidence must have merged into the run's base: a PR merged into another branch is not delivery", async () => {
  const pr = (n: number, ref: string) => fullPr(n, "Closes #5", { base: { ref, repo: { full_name: "o/r" } } });
  const { rest } = fakeRest({
    "GET repos/o/r/issues/5": openIssue,
    "GET repos/o/r/issues/5/timeline": [xref(7, "Closes #5", true)],
    "GET repos/o/r/pulls/7": pr(7, "epic/old"),
    "GET repos/o/r/pulls": [{ ...pr(8, "epic/old"), merged: undefined }],
  });
  // cross-reference AND head-branch evidence both target epic/old → dispatch on main
  assertEquals((await precheckIssueDelivery(rest, REPO, 5, "feat/issue-5", "main")).verdict, "none");
  assertEquals((await precheckIssueDelivery(rest, REPO, 5, "feat/issue-5", "epic/old")).verdict, "already-delivered");
  // agent-claim verification applies the same base rule
  const v = fakeRest({ "GET repos/o/r/issues/5/timeline": [], "GET repos/o/r/pulls/7": pr(7, "epic/old") });
  assertEquals(await verifyDeliveredClaim(v.rest, REPO, 5, "done in #7", "main"), null);
  assert((await verifyDeliveredClaim(v.rest, REPO, 5, "done in #7", "epic/old")) !== null);
});

test("a retried settlement after a successful close recognises its own comment despite changed evidence", async () => {
  const posted: string[] = [];
  const rest: Rest = async (method, path, body) => {
    if (method === "GET" && path.startsWith("repos/o/r/issues/5/comments")) return posted.map((b) => ({ body: b }));
    if (method === "POST") {
      const b = body && typeof body === "object" && "body" in body ? String(body.body) : "";
      posted.push(b);
      return {};
    }
    return {};
  };
  await settleIssueWithEvidence(rest, REPO, 5, "already-delivered", "o/r#5 is delivered by merged pull request(s):", true, 0);
  await settleIssueWithEvidence(rest, REPO, 5, "already-delivered", "o/r#5 is already closed.", false, 0);
  assertEquals(posted.length, 1);
  // a new delivery cycle (after a later reopen) posts afresh
  await settleIssueWithEvidence(rest, REPO, 5, "already-delivered", "o/r#5 is already closed.", false, 1765000000000);
  assertEquals(posted.length, 2);
});

test("a superseded exemption holds only while a LIVE delivery owner exists (attached children are not enough)", () => {
  assertEquals(flagUnownedOpenIssue(SUPERSEDED_LABEL, "open", true), null);
  assertEquals(flagUnownedOpenIssue(SUPERSEDED_LABEL, "open", null), null);
  // children attached but none dispatched → no live owner → flagged unowned
  assertEquals(flagUnownedOpenIssue(SUPERSEDED_LABEL, "open", false), "superseded by epic — no live run owns it");
  assertEquals(flagUnownedOpenIssue(SUPERSEDED_LABEL, "closed", false), null);
  // a FLAGGED superseded run is revalidated: a live owner restores the exemption (PR #1258 review)
  const flagged = "superseded by epic — no live run owns it";
  assertEquals(flagUnownedOpenIssue(flagged, "open", true), SUPERSEDED_LABEL);
  assertEquals(flagUnownedOpenIssue(flagged, "open", false), null, "idempotent");
  assertEquals(flagUnownedOpenIssue(flagged, "open", null), null, "unknown changes nothing");
  // close clears the warning back to the exemption, keeping provenance for a reopen (PR #1258 review)
  const cleared = flagUnownedOpenIssue(flagged, "closed", null);
  assertEquals(cleared, SUPERSEDED_LABEL);
  assertEquals(flagUnownedOpenIssue(cleared, "open", true), null, "reopen with live owner stays exempt");
  assertEquals(flagUnownedOpenIssue(cleared, "open", false), flagged, "reopen unowned re-flags");
});

test("fetchSubIssueKeys lists open sub-issues and fails closed (null) on an unreadable response", async () => {
  const { rest } = fakeRest({
    "GET repos/o/r/issues/5/sub_issues": [
      { html_url: "https://github.com/o/r/issues/6", state: "open" },
      { html_url: "https://github.com/o/r/issues/7", state: "closed" },
    ],
  });
  assertEquals(await fetchSubIssueKeys(rest, REPO, 5), ["o/r#6"]);
  const bad: Rest = async () => {
    throw new Error("boom");
  };
  assertEquals(await fetchSubIssueKeys(bad, REPO, 5), null);
});

test("merged-PR evidence must land in the ISSUE's repository: a PR merged into a fork's main is not delivery", async () => {
  const fork = fullPr(7, "Closes o/r#5", { base: { ref: "main", repo: { full_name: "fork/r" } } });
  const noRepo = fullPr(7, "Closes #5", { base: { ref: "main" } });
  for (const pr of [fork, noRepo]) {
    const { rest } = fakeRest({
      "GET repos/o/r/issues/5": openIssue,
      "GET repos/o/r/issues/5/timeline": [xref(7, "Closes #5", true)],
      "GET repos/o/r/pulls/7": pr,
      "GET repos/o/r/pulls": [{ ...pr, merged: undefined }],
    });
    assertEquals((await precheckIssueDelivery(rest, REPO, 5, "feat/issue-5", "main")).verdict, "none");
    assertEquals(await verifyDeliveredClaim(rest, REPO, 5, "done in #7", "main"), null);
  }
});

test("a contradictory merge response (merged:false/open with merged_at, or merged:true while open) never verifies", async () => {
  for (const extra of [{ merged: false, state: "open" }, { merged: false, state: "closed" }, { merged: true, state: "open" }]) {
    const p = fullPr(7, "Closes #5", extra);
    const { rest } = fakeRest({
      "GET repos/o/r/issues/5": openIssue,
      "GET repos/o/r/issues/5/timeline": [xref(7, "Closes #5", true)],
      "GET repos/o/r/pulls/7": p,
      "GET repos/o/r/pulls": [{ ...p, merged: undefined, state: "open" }],
    });
    assertEquals(await verifyDeliveredClaim(rest, REPO, 5, "done in #7"), null, JSON.stringify(extra));
    assertEquals((await precheckIssueDelivery(rest, REPO, 5, "feat/issue-5")).verdict, "none", JSON.stringify(extra));
  }
});

test("verifyDeliveredClaim returns the reopen epoch so each delivery cycle records its own evidence", async () => {
  const at = "2026-12-05T00:00:00Z";
  const { rest } = fakeRest({
    "GET repos/o/r/issues/5/timeline": [{ event: "reopened", created_at: at }],
    "GET repos/o/r/pulls/7": fullPr(7, "Closes #5", { merged_at: "2026-12-06T00:00:00Z" }),
  });
  const v = await verifyDeliveredClaim(rest, REPO, 5, "done in #7");
  assertEquals(v?.reopenedAt, Date.parse(at));
});
