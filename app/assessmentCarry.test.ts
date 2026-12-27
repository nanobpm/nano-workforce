// Issue #1052: carry an accepted closer-look assessment across merge-only heads.
import { test } from "node:test";
import { hasAgentAttributionLine, isRunOwnComment, markdownProseLines } from "./operatorFeedback.ts";
import { assert, assertEquals, assertStringIncludes, assertThrows } from "#test-assert";
import { BoundedCache, compareMergeBase, isFullSha, parseMergeOnly, parsePrSideDiff as parseWithModes, parseTreeModes } from "./assessmentCarry.ts";
import {
  type AssessmentCarryReader,
  acceptanceFor,
  assessmentQuestion,
  isAssessmentAccepted,
  latestAcceptance,
  normalisePatch,
  postCarriedOnce,
  stewardAssessmentMarker,
  prDiffDelta,
  type PrSideDiff,
} from "./humanAssessment.ts";

const ACC = "1f098ba0000000000000000000000000000000aa";
const HEAD = "60a2020000000000000000000000000000000bbb";
const c = (body: string, createdAt = "2026-12-01T00:00:00Z", association = "MEMBER", login = "alice") => ({
  id: 1,
  body,
  login,
  association,
  createdAt,
});
const accepted = [c(`nano-assessment: accept ${ACC.slice(0, 7)}`)];
const diff = (o: Record<string, string | null>): PrSideDiff => new Map(Object.entries(o));
const reader = (diffs: Record<string, PrSideDiff | null | "throw">, mergeOnly: boolean | null = true): AssessmentCarryReader => ({
  prSideDiff: async (sha) => {
    const d = diffs[sha];
    if (d === "throw") throw new Error("compare failed");
    return d ?? null;
  },
  mergeOnly: async () => mergeOnly,
});
const PR = diff({ "a.ts": "@@ -1,2 +1,3 @@\n x\n+y" });

test("a clean merge from main carries the acceptance and posts a carried marker", async () => {
  const r = await acceptanceFor(accepted, HEAD, reader({ [ACC.slice(0, 7)]: PR, [HEAD]: PR }));
  assertEquals(r.kind, "carried");
  if (r.kind !== "carried") return;
  assertEquals(r.acceptor, "alice");
  assertStringIncludes(r.marker, "nano-assessment: carried 60a2020 from 1f098ba");
  // The marker is itself an acceptance of the new head.
  assertEquals(isAssessmentAccepted([c(r.marker)], HEAD), true);
});

test("a rebase with an identical diff carries it (not a descendant, diff unchanged)", async () => {
  const r = await acceptanceFor(accepted, HEAD, reader({ [ACC.slice(0, 7)]: PR, [HEAD]: PR }, null));
  assertEquals(r.kind, "carried");
});

test("a conflict-resolved merge escalates and names the files", async () => {
  const resolved = diff({ "a.ts": "@@ -1,2 +1,3 @@\n x\n+z", "b.ts": "@@ -1 +1 @@\n+q" });
  const r = await acceptanceFor(accepted, HEAD, reader({ [ACC.slice(0, 7)]: PR, [HEAD]: resolved }, true));
  assertEquals(r, { kind: "conflicts", from: ACC.slice(0, 7), files: ["a.ts", "b.ts"] });
  if (r.kind !== "conflicts") return;
  const q = assessmentQuestion({ repo: "o/r", prNumber: 3, head: HEAD, verdict: "v", conflicts: r });
  assertStringIncludes(q, "conflicts resolved in a.ts, b.ts; assess the resolution");
});

test("a head with an added commit escalates as before", async () => {
  const more = diff({ "a.ts": "@@ -1,2 +1,4 @@\n x\n+y\n+w" });
  assertEquals((await acceptanceFor(accepted, HEAD, reader({ [ACC.slice(0, 7)]: PR, [HEAD]: more }, false))).kind, "none");
  assertEquals((await acceptanceFor(accepted, HEAD, reader({ [ACC.slice(0, 7)]: PR, [HEAD]: more }, null))).kind, "none");
});

test("a compare failure or inconclusive diff escalates (fail closed)", async () => {
  assertEquals((await acceptanceFor(accepted, HEAD, reader({ [ACC.slice(0, 7)]: PR, [HEAD]: "throw" }))).kind, "none");
  assertEquals((await acceptanceFor(accepted, HEAD, reader({ [ACC.slice(0, 7)]: PR, [HEAD]: null }))).kind, "none");
  const omitted = diff({ "a.ts": null });
  assertEquals((await acceptanceFor(accepted, HEAD, reader({ [ACC.slice(0, 7)]: omitted, [HEAD]: omitted }))).kind, "none");
  assertEquals((await acceptanceFor(accepted, HEAD, null)).kind, "none");
});

test("an untrusted or quoted marker is never carried", async () => {
  const r = reader({ [ACC.slice(0, 7)]: PR, [HEAD]: PR });
  assertEquals((await acceptanceFor([c(`> nano-assessment: accept ${ACC.slice(0, 7)}`)], HEAD, r)).kind, "none");
  assertEquals((await acceptanceFor([c(`nano-assessment: accept ${ACC.slice(0, 7)}`, "x", "CONTRIBUTOR")], HEAD, r)).kind, "none");
  assertEquals((await acceptanceFor([c(`nano-assessment: accept ${ACC.slice(0, 7)}`, "x", "MEMBER", "copilot[bot]")], HEAD, r)).kind, "none");
});

test("markers in HTML quote/pre blocks and lazy blockquote continuations are never acceptances", async () => {
  const s7 = ACC.slice(0, 7);
  const h7 = HEAD.slice(0, 7);
  const r = reader({ [s7]: PR, [HEAD]: PR });
  const quotedBodies = (sha: string) => [
    `> Example only:\nnano-assessment: accept ${sha}`,
    `<blockquote>\nnano-assessment: accept ${sha}\n</blockquote>`,
    `<pre>\nnano-assessment: accept ${sha}\n</pre>`,
    `<blockquote>\n<blockquote>\nexample\n</blockquote>\nnano-assessment: accept ${sha}\n</blockquote>`,
    `> Example only:\n2. example\nnano-assessment: accept ${sha}`,
    `> Example only:\n<em>example</em>\nnano-assessment: accept ${sha}`,
    `> Example only:\n-\nnano-assessment: accept ${sha}`,
    `<BLOCKQUOTE class="x">\n\nnano-assessment: accept ${sha}\n\n</BLOCKQUOTE>`,
    `<q>Example only:\nnano-assessment: accept ${sha}\n</q>`,
    `<!-- Example only:\nnano-assessment: accept ${sha}\n-->`,
    `<!--\n<!-- nested-looking\nnano-assessment: accept ${sha}\n-->`,
    `Example <!--\nnano-assessment: accept ${sha}\n-->`,
    `Example <!-- a --> then <!--\nnano-assessment: accept ${sha}\n-->`,
  ];
  for (const body of quotedBodies(s7)) {
    assertEquals((await acceptanceFor([c(body)], HEAD, r)).kind, "none", body);
    assertEquals(latestAcceptance([c(body)]), null, body);
  }
  for (const body of quotedBodies(h7)) assertEquals((await acceptanceFor([c(body)], HEAD, r)).kind, "none", body);
  // Prose after the quote closes (blank line / closing tag) still counts.
  assertEquals(latestAcceptance([c(`> quote\n\nnano-assessment: accept ${s7}`)])?.sha, s7);
  assertEquals(latestAcceptance([c(`<pre>x</pre>\nnano-assessment: accept ${s7}`)])?.sha, s7);
  assertEquals(latestAcceptance([c(`<blockquote>\nx\n</blockquote>\nnano-assessment: accept ${s7}`)])?.sha, s7);
  assertEquals(latestAcceptance([c(`<!-- note -->\nnano-assessment: accept ${s7}`)])?.sha, s7);
  assertEquals(latestAcceptance([c(`<!-- a\nb -->\nnano-assessment: accept ${s7}`)])?.sha, s7);
  // A real lazy continuation (with a preceding lazy line) is still rejected.
  assertEquals(latestAcceptance([c(`> quote\nmore\nnano-assessment: accept ${s7}`)]), null);
});

test("a block-start line ends a blockquote's lazy continuation (agent marker after a quote)", () => {
  for (const body of [
    "> quoted\n<!-- nano-agent -->",
    "> please fix X\nDone.\n<!-- nano-agent -->",
    "> fixed\n<!-- nano-agent-attribution -->",
    "> q\n# Heading\n<!-- nano-agent -->",
    "> q\n- item\n\n<!-- nano-agent -->",
    "> q\n1. item\n\n<!-- nano-agent -->",
    "> q\n<div>x</div>\n<!-- nano-agent -->",
  ]) {
    assert(hasAgentAttributionLine(body), body);
    assert(isRunOwnComment(body), body);
  }
  assert(!hasAgentAttributionLine("> <!-- nano-agent -->"));
  assertEquals(markdownProseLines("> q\nlazy\n# H"), ["# H"]);
  assertEquals(markdownProseLines("Example <!--\nhidden\n-->\nshown"), ["Example <!--", "shown"]);
  assertEquals(markdownProseLines("use `<!--` here\nshown"), ["use `<!--` here", "shown"]);
});

test("exact-head acceptance wins without any compare", async () => {
  const r = await acceptanceFor([c(`nano-assessment: accept ${HEAD.slice(0, 7)}`)], HEAD, reader({}));
  assertEquals(r, { kind: "exact", acceptor: "alice" });
});

test("latestAcceptance picks the newest trusted marker", () => {
  const got = latestAcceptance([
    c("nano-assessment: accept aaaaaaa", "2026-12-02T00:00:00Z"),
    c("nano-assessment: accept bbbbbbb", "2026-12-01T00:00:00Z"),
  ]);
  assertEquals(got?.sha, "aaaaaaa");
});

test("normalisePatch keeps carriage returns, hunk ranges and content whitespace", () => {
  assert(normalisePatch("@@ -1 +1 @@\n+#!/bin/sh\r\n") !== normalisePatch("@@ -1 +1 @@\n+#!/bin/sh\n"), "a CR is source content");
  assert(normalisePatch("@@ -1 +1 @@\n+a") !== normalisePatch("@@ -9 +9 @@\n+a"), "hunk location is substantive");
  assert(normalisePatch("@@ -1 +1 @@\n+a ") !== normalisePatch("@@ -1 +1 @@\n+a"), "a trailing-space edit is substantive");
  assert(normalisePatch("@@ -1 +1 @@\n+a\n") !== normalisePatch("@@ -1 +1 @@\n+a"), "a trailing newline is substantive");
});

test("a carried marker naming a hyphenated bot never matches a partial login", () => {
  assertEquals(latestAcceptance([c("nano-assessment: carried aaaaaaa from bbbbbbb by @github-actions[bot] (x)", "2026-12-01T00:00:00Z")]), null);
});

const NO_MODES = { base: new Map<string, string>(), head: new Map<string, string>() };
const parsePrSideDiff = (j: unknown) => parseWithModes(j, NO_MODES);

test("parsePrSideDiff folds file modes in, so a mode change with an identical patch never carries", () => {
  const files = { files: [{ filename: "s.sh", status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" }] };
  const exec = parseWithModes(files, { base: new Map([["s.sh", "100755"]]), head: new Map([["s.sh", "100755"]]) });
  const plain = parseWithModes(files, { base: new Map([["s.sh", "100755"]]), head: new Map([["s.sh", "100644"]]) });
  assert(exec !== null && plain !== null);
  assertEquals(prDiffDelta(exec, plain), ["s.sh"]);
  // Base-side mode (looked up at the previous filename for a rename) is compared too.
  const ren = (m: string) =>
    parseWithModes({ files: [{ filename: "b", previous_filename: "a", status: "renamed", patch: "p" }] }, { base: new Map([["a", m]]), head: new Map([["b", "100644"]]) });
  assertEquals(prDiffDelta(ren("100755") ?? new Map(), ren("100644") ?? new Map()), ["b"]);
  // Unverifiable modes fail closed.
  assertEquals(parseWithModes(files, null), null);
  assertEquals(parseTreeModes({ tree: [{ path: "a", mode: "100644" }], truncated: true }), null);
  assertEquals(parseTreeModes({ tree: [{ path: "a" }], truncated: false }), null);
  assertEquals(parseTreeModes({ tree: [] }), null);
  assertEquals(parseTreeModes({ tree: [{ path: "a", mode: "100755" }], truncated: false })?.get("a"), "100755");
  assertEquals(compareMergeBase({ merge_base_commit: { sha: "abc" } }), "abc");
  assertEquals(compareMergeBase({}), null);
});

test("parsePrSideDiff / parseMergeOnly read the compare API shape, failing closed", () => {
  assertEquals(parsePrSideDiff({ files: [{ filename: "a", patch: "p", status: "modified" }] })?.get("a"), JSON.stringify(["modified", "", "", "", "p"]));
  assertEquals(parsePrSideDiff({ files: [{ filename: "a", status: "modified" }] })?.get("a"), null);
  assertEquals(parsePrSideDiff({}), null);
  // A duplicate filename never overwrites: fail closed.
  assertEquals(parsePrSideDiff({ files: [{ filename: "a", status: "modified", patch: "p" }, { filename: "a", status: "modified", patch: "q" }] }), null);
  const side = (f: Record<string, string>) => parsePrSideDiff({ files: [f] }) ?? new Map<string, string | null>();
  // Emptying vs deleting a file with an identical patch must differ (status is compared).
  assertEquals(prDiffDelta(side({ filename: "a", status: "modified", patch: "@@ -1 +0,0 @@\n-x" }), side({ filename: "a", status: "removed", patch: "@@ -1 +0,0 @@\n-x" })), ["a"]);
  // A rename a→b vs an edit to a file literally named "a -> b" must differ (filenames are compared).
  assertEquals(
    prDiffDelta(side({ filename: "b", previous_filename: "a", status: "renamed", patch: "p" }), side({ filename: "a -> b", status: "modified", patch: "p" })),
    ["a -> b", "b"],
  );
  // A rename from a different source must differ too.
  assertEquals(prDiffDelta(side({ filename: "b", previous_filename: "a", status: "renamed", patch: "p" }), side({ filename: "b", previous_filename: "c", status: "renamed", patch: "p" })), ["b"]);
  assertEquals(parsePrSideDiff({ files: Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}`, patch: "p" })) }), null);
  for (const status of ["renamed", "removed"]) {
    assertEquals(parsePrSideDiff({ files: [{ filename: "a", previous_filename: "b", status }] })?.size, 1);
    assert([...(parsePrSideDiff({ files: [{ filename: "a", previous_filename: "b", status }] })?.values() ?? [])][0] === null, `${status} without patch fails closed`);
  }
  const F = "f000000aaaa";
  const H = "h000000aaaa";
  const cm = (sha: string, ...ps: string[]) => ({ sha, parents: ps.map((p) => ({ sha: p })) });
  assertEquals(parseMergeOnly({ status: "ahead", commits: [cm(H, F, "m1")] }, F, H), true);
  // Base commits brought in by the merge (second-parent side) are ignored — only the first-parent chain counts.
  assertEquals(parseMergeOnly({ status: "ahead", commits: [cm("m1", "m0"), cm(H, F, "m1")] }, F, H), true);
  assertEquals(parseMergeOnly({ status: "ahead", commits: [cm("x0000000", F), cm(H, "x0000000", "m1")] }, F, H), false);
  // Unreadable ancestry THROWS (fail closed) — only a verified non-descendant is null.
  assertThrows(() => parseMergeOnly({ status: "ahead", commits: [cm(H, "gone000", "m1")] }, F, H), Error, "unreadable");
  assertThrows(() => parseMergeOnly({ status: "ahead", commits: [{ parents: [{}, {}] }] }, F, H), Error, "unreadable");
  assertThrows(() => parseMergeOnly({ status: "ahead", commits: [] }, F, H), Error, "unreadable");
  assertThrows(() => parseMergeOnly({}, F, H), Error, "unreadable");
  assertEquals(parseMergeOnly({ status: "diverged", commits: [] }, F, H), null);
  assertEquals(parseMergeOnly({ status: "behind", commits: [] }, F, H), null);
});

test("a carried marker posted under the operator account resumes attributed to the ORIGINAL acceptor", async () => {
  const r = await acceptanceFor(accepted, HEAD, reader({ [ACC.slice(0, 7)]: PR, [HEAD]: PR }));
  if (r.kind !== "carried") throw new Error(`expected carried, got ${r.kind}`);
  assertStringIncludes(r.marker, "by @alice");
  // The app posts the audit line under the operator's credentials — the author is NOT the acceptor.
  const audit = [c(`${r.marker}\n<!-- nano-agent -->`, "2026-12-03T00:00:00Z", "OWNER", "operator")];
  assertEquals(await acceptanceFor(audit, HEAD, null), { kind: "exact", acceptor: "alice" });
  assertEquals(latestAcceptance(audit), { sha: HEAD.slice(0, 7), login: "alice" });
});

test("a carried line without a valid embedded human acceptor is never an acceptance (fail closed)", async () => {
  for (const body of [
    `nano-assessment: carried ${HEAD.slice(0, 7)} from ${ACC.slice(0, 7)} (merge-only head; PR diff unchanged)`,
    `nano-assessment: carried ${HEAD.slice(0, 7)} from ${ACC.slice(0, 7)} by @copilot[bot]`,
  ]) {
    assertEquals((await acceptanceFor([c(body)], HEAD, null)).kind, "none", body);
    assertEquals(latestAcceptance([c(body)]), null, body);
  }
});

test("a NON-merge commit never carries, even when the normalised diff is identical (moved edit)", async () => {
  const r = await acceptanceFor(accepted, HEAD, reader({ [ACC.slice(0, 7)]: PR, [HEAD]: PR }, false));
  assertEquals(r.kind, "none");
});

test("a merge-only head whose context changed escalates as conflicts — an edit may have been relocated", async () => {
  const ctx = diff({ "a.ts": "@@ -3,2 +3,3 @@\n x2\n+y" });
  const r = await acceptanceFor(accepted, HEAD, reader({ [ACC.slice(0, 7)]: PR, [HEAD]: ctx }, true));
  assertEquals(r, { kind: "conflicts", from: ACC.slice(0, 7), files: ["a.ts"] });
  // Same added/removed lines moved to a different function by a conflict resolution: never carried.
  const moved = diff({ "a.ts": "@@ -1,2 +1,3 @@ fn other\n x\n+y" });
  assertEquals((await acceptanceFor(accepted, HEAD, reader({ [ACC.slice(0, 7)]: PR, [HEAD]: moved }, true))).kind, "conflicts");
});

test("unreadable ancestry (the reader throws) never carries, even with an identical diff", async () => {
  const r: AssessmentCarryReader = {
    prSideDiff: async () => PR,
    mergeOnly: async () => parseMergeOnly({ status: "ahead", commits: [{ sha: HEAD, parents: [{ sha: "gone000" }, { sha: "m1" }] }] }, ACC, HEAD),
  };
  assertEquals((await acceptanceFor(accepted, HEAD, r)).kind, "none");
});

test("a context-only change on a NON-descendant (rebase) does not carry — context is ignored only with ancestry proof", async () => {
  const ctx = diff({ "a.ts": "@@ -3,2 +3,3 @@\n x2\n+y" });
  const r = await acceptanceFor(accepted, HEAD, reader({ [ACC.slice(0, 7)]: PR, [HEAD]: ctx }, null));
  assertEquals(r.kind, "none");
});

test("fenced or indented acceptance markers never count (accept and carried forms)", async () => {
  const fenced = [
    c(["```", `nano-assessment: accept ${HEAD.slice(0, 7)}`, `nano-assessment: carried ${HEAD.slice(0, 7)} from ${ACC.slice(0, 7)} by @alice`, "```"].join("\n")),
    c(`~~~\nnano-assessment: accept ${ACC.slice(0, 7)}\n~~~`),
    c(`    nano-assessment: accept ${HEAD.slice(0, 7)}`),
  ];
  assertEquals(isAssessmentAccepted(fenced, HEAD), false);
  const r = await acceptanceFor(fenced, HEAD, reader({ [ACC.slice(0, 7)]: PR, [HEAD]: PR }, true));
  assertEquals(r.kind, "none");
});

test("an edit relocated between blocks with identical patch context never carries (hunk ranges compared)", async () => {
  const relocated = diff({ "a.ts": "@@ -40,2 +40,3 @@\n x\n+y" });
  assertEquals((await acceptanceFor(accepted, HEAD, reader({ [ACC.slice(0, 7)]: PR, [HEAD]: relocated }, true))).kind, "conflicts");
  assertEquals((await acceptanceFor(accepted, HEAD, reader({ [ACC.slice(0, 7)]: PR, [HEAD]: relocated }, null))).kind, "none");
});

test("markdownProseLines: unmatched backtick is literal and does not hide following markers", () => {
  assertEquals(markdownProseLines("a ` b\nnano-assessment: accept 60a2020"), ["a ` b", "nano-assessment: accept 60a2020"]);
  assertEquals(markdownProseLines("a ` b\n<!-- nano-agent -->"), ["a ` b", "<!-- nano-agent -->"]);
  assertEquals(markdownProseLines("a ` b\nnano-assessment: accept 1 `"), ["a ` b"]);
});

test("markdownProseLines: tag left open across lines hides its attribute text", () => {
  assertEquals(
    markdownProseLines('<span title="\nnano-assessment: accept 60a2020\n">Example</span>\nshown'),
    ['<span title="', "Example</span>", "shown"],
  );
  assertEquals(markdownProseLines("<span title='a>b\nnano-assessment: accept 1\n'>x\nshown"), ["<span title='a>b", "x", "shown"]);
});

test("PR #1502 review: BoundedCache memoizes successful immutable reads, skips failures, and stays bounded", async () => {
  const c = new BoundedCache<string | null>(2);
  let reads = 0;
  const read = (v: string | null) => async () => {
    reads += 1;
    return v;
  };
  const keep = (v: string | null) => v !== null;
  assertEquals(await c.through("a", read("A"), keep), "A");
  assertEquals(await c.through("a", read("X"), keep), "A");
  assertEquals(reads, 1);
  assertEquals(await c.through("n", read(null), keep), null);
  assertEquals(await c.through("n", read("N"), keep), "N");
  assertEquals(reads, 3);
  await c.through("z", read("Z"), keep);
  assertEquals(c.size, 2);
  assert(isFullSha("a".repeat(40)));
  assert(!isFullSha("main"));
});

test("#1994: a re-derived carry posts its audit line once per source/target head", async () => {
  // A steward carry is never an acceptance on reread, so every gate / merge pass derives it again.
  const steward = c(`nano-assessment: accept ${ACC.slice(0, 7)}\n\n${stewardAssessmentMarker("42")}\n<!-- nano-agent -->`);
  const grants = new Map([["42", ACC]]);
  const comments = [steward];
  const pass = async (head: string) => {
    const r = await acceptanceFor(comments, head, reader({ [ACC.slice(0, 7)]: PR, [head]: PR }), grants);
    assertEquals(r.kind, "carried");
    await postCarriedOnce(r, comments, async (m) => void comments.push(c(`${m}\n\n<!-- nano-agent -->`)));
  };
  await pass(HEAD);
  await pass(HEAD);
  assertEquals(comments.length, 2);
  // Another target head is a different carry.
  await pass("70b3131000000000000000000000000000000ccc");
  assertEquals(comments.length, 3);
});

test("#1994: a quoted or untrusted copy of the audit line does not suppress the post", async () => {
  const r = await acceptanceFor(accepted, HEAD, reader({ [ACC.slice(0, 7)]: PR, [HEAD]: PR }));
  assert(r.kind === "carried");
  let posts = 0;
  const post = async () => void posts++;
  await postCarriedOnce(r, [c(`> ${r.marker}`), c(r.marker, "2026-12-02T00:00:00Z", "NONE", "stranger")], post);
  assertEquals(posts, 1);
  await postCarriedOnce(r, [c(r.marker)], post);
  assertEquals(posts, 1);
});
