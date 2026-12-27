// Operator feedback (issue #985): trusted-human issue/PR comments and review threads posted after a run
// starts must reach the round agent and gate convergence until acknowledged.
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { assert, assertEquals, assertStringIncludes } from "#test-assert";
import { evaluateConvergeGate } from "./convergeGate.ts";
import { fetchPrReviews } from "./github.ts";
import { type IssueComment, listIssueComments } from "./issuePrLink.ts";
import {
  NANO_AGENT_COMMENT_MARKER,
  CLAIM_COMMENT_PREFIX,
  deriveOperatorFeedback,
  type FeedbackReview,
  feedbackAckMarker,
  IMPLEMENT_FEEDBACK_CHECKPOINTS,
  issueReadCommand,
  isRunOwnComment,
  markdownProseLines,
  parseClosingIssueNumbers,
  renderOperatorFeedbackBrief,
  reviewAckMarker,
  runStartOnIssue,
  toFeedbackReview,
} from "./operatorFeedback.ts";

const c = (id: number, login: string, association: string, createdAt: string, body: string): IssueComment => ({
  id,
  login,
  association,
  createdAt,
  body,
});

const START = "2026-11-21T10:00:00Z";
const claim = c(1, "jwulf", "OWNER", START, `${CLAIM_COMMENT_PREFIX} — branch \`feat/issue-9\`.`);

function derive(issueComments: IssueComment[], prComments: IssueComment[] = []) {
  const comments = [claim, ...issueComments];
  return deriveOperatorFeedback({
    repo: "o/r",
    issues: [{ number: 9, comments, since: runStartOnIssue(comments, null) }],
    prComments,
    threads: [],
  });
}

test("an unacknowledged post-start trusted issue comment blocks convergence (ack-only route)", () => {
  const items = derive([c(42, "jwulf", "OWNER", "2026-11-21T10:05:00Z", "also update the docs")]);
  assertEquals(items.length, 1);
  assertEquals(items[0].id, 42);
  const gate = evaluateConvergeGate({
    unresolvedThreadCount: 0,
    suppressedAdvisories: [],
    acknowledgedKeys: [],
    operatorFeedback: items.map((i) => ({ label: i.label })),
  });
  assertEquals(gate.convergeBlocked, true);
  assertEquals(gate.ackOnly, true);
  assertStringIncludes(gate.convergeBlockReason, "issuecomment-42");
  assertStringIncludes(renderOperatorFeedbackBrief(items), "nano-ack: issuecomment-42");
});

test("an acknowledged operator comment passes (ack on the issue or on the PR)", () => {
  const fb = c(42, "jwulf", "OWNER", "2026-11-21T10:05:00Z", "also update the docs");
  assertEquals(derive([fb, c(43, "jwulf", "OWNER", "2026-11-21T10:09:00Z", "Done.\nnano-ack: issuecomment-42")]), []);
  assertEquals(derive([fb], [c(77, "jwulf", "OWNER", "2026-11-21T10:09:00Z", "nano-ack: issuecomment-42")]), []);
  const gate = evaluateConvergeGate({ unresolvedThreadCount: 0, suppressedAdvisories: [], acknowledgedKeys: [], operatorFeedback: [] });
  assertEquals(gate.convergeBlocked, false);
});

test("pre-start, bot, untrusted and the run's own comments are ignored", () => {
  assertEquals(
    derive([
      c(10, "jwulf", "OWNER", "2026-11-21T09:00:00Z", "old scope note"),
      c(11, "copilot-swe-agent[bot]", "NONE", "2026-11-21T10:05:00Z", "bot noise"),
      c(12, "rando", "NONE", "2026-11-21T10:05:00Z", "drive-by"),
      c(13, "jwulf", "OWNER", "2026-11-21T10:06:00Z", "🤖 Pull request opened: #5\n\n<!-- nwf:pr-linked:#5 x -->"),
    ]),
    [],
  );
});

test("a PR conversation comment and a trusted review thread are operator feedback; a Copilot thread is not", () => {
  const items = deriveOperatorFeedback({
    repo: "o/r",
    issues: [],
    prComments: [c(50, "maint", "MEMBER", "2026-11-21T11:00:00Z", "please rename this")],
    threads: [
      { isResolved: false, path: "a.ts", bodies: ["nit"], rootLogin: "maint", rootAssociation: "COLLABORATOR" },
      { isResolved: false, path: "b.ts", bodies: ["x"], rootLogin: "Copilot", rootAssociation: "NONE" },
      { isResolved: true, path: "c.ts", bodies: ["y"], rootLogin: "maint", rootAssociation: "MEMBER" },
    ],
  });
  assertEquals(
    items.map((i) => i.source),
    ["pr", "thread"],
  );
});

test("only CLOSING-keyword issues are scanned (an epic slice's `Part of #N` parent is advisory)", () => {
  assertEquals(parseClosingIssueNumbers("feat: x\n\nCloses #9\nPart of #3\nFixes o/r#11\nResolves x/y#12", "o/r"), [9, 11]);
});

test("pagination: comments beyond the first 100 are read (the ONE issue-comments pager)", async () => {
  const prevT = process.env.NANO_PR_GITHUB_TRANSPORT;
  const prevF = globalThis.fetch;
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  const mk = (id: number) => ({ id, body: `c${id}`, user: { login: "jwulf" }, author_association: "OWNER", created_at: START });
  // biome-ignore lint/plugin: test stub for the fetch boundary
  globalThis.fetch = (async (url: string | URL | Request) => {
    const page = Number(new URL(String(url)).searchParams.get("page"));
    const arr = page === 1 ? Array.from({ length: 100 }, (_, i) => mk(i + 1)) : page === 2 ? [mk(101)] : [];
    return new Response(JSON.stringify(arr), { status: 200 });
  }) as typeof fetch;
  try {
    const all = await listIssueComments("o/r", 9, "tok");
    assert(all !== null);
    assertEquals(all.length, 101);
    assertEquals(all[100].id, 101);
  } finally {
    globalThis.fetch = prevF;
    if (prevT === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = prevT;
  }
});

// Defect-class guard: EVERY agent-facing issue-read instruction must read the body AND comments.
// Plain `gh issue view` prints only a comment count (#985); `--comments` without a TTY (always the
// case for agent jobs) prints ONLY the comments, dropping title and body (#1464). The one blessed
// form is a `--json` read that selects body and comments explicitly.
test("every agent-facing `gh issue view` instruction reads body and comments without a TTY", () => {
  const cmd = issueReadCommand(9, "o/r");
  assertEquals(cmd, "gh issue view 9 -R o/r --json title,body,state,labels,comments");
  const files = [
    ...readdirSync("resources/prompts").map((f) => `resources/prompts/${f}`),
    "app/feature.ts",
    "app/triage.ts",
    "skills/triaging-issues/SKILL.md",
  ];
  const offenders: string[] = [];
  for (const f of files) {
    for (const m of readFileSync(f, "utf8").matchAll(/`gh issue view([^`]*)`/g)) {
      const args = m[1];
      if (/--comments/.test(args) || !/--json\s+\S*\bbody\b/.test(args) || !/--json\s+\S*\bcomments\b/.test(args)) {
        offenders.push(`${f}: ${m[0]}`);
      }
    }
  }
  assertEquals(offenders, []);
});

test("the review-round agent's appendPrompt injects the converge gate's operatorFeedbackBrief", () => {
  const bpmn = readFileSync("resources/processes/convergence-loop.bpmn", "utf8");
  const round = bpmn.slice(bpmn.indexOf('id="review-round"'), bpmn.indexOf("</bpmn:serviceTask>", bpmn.indexOf('id="review-round"')));
  assertStringIncludes(round, "operatorFeedbackBrief");
  assertStringIncludes(bpmn, '<nano:extend name="operatorFeedbackBrief"');
});

test("an ack forged by an untrusted commenter does not clear feedback", () => {
  const fb = c(42, "jwulf", "OWNER", "2026-11-21T10:05:00Z", "also update the docs");
  assertEquals(derive([fb, c(43, "rando", "NONE", "2026-11-21T10:09:00Z", "nano-ack: issuecomment-42")]).map((i) => i.id), [42]);
  assertEquals(derive([fb], [c(77, "rando", "NONE", "2026-11-21T10:09:00Z", "nano-ack: issuecomment-42")]).map((i) => i.id), [42]);
  assertEquals(derive([fb], [c(78, "bot[bot]", "MEMBER", "2026-11-21T10:09:00Z", "nano-ack: issuecomment-42")]).map((i) => i.id), [42]);
  // A review-thread reply is not an ack source (no per-reply authorship).
  const items = deriveOperatorFeedback({
    repo: "o/r",
    issues: [],
    prComments: [c(50, "maint", "MEMBER", "2026-11-21T11:00:00Z", "please rename this")],
    threads: [{ isResolved: false, path: "a.ts", bodies: ["x", "nano-ack: issuecomment-50"], rootLogin: "Copilot", rootAssociation: "NONE" }],
  });
  assertEquals(items.map((i) => i.id), [50]);
});

test("a mentioned or quoted ack marker is new feedback, not an ack", () => {
  const fb = c(42, "jwulf", "OWNER", "2026-11-21T10:05:00Z", "also update the docs");
  const followUp = c(44, "jwulf", "OWNER", "2026-11-21T10:10:00Z", "You posted nano-ack: issuecomment-42, but the docs are still missing");
  assertEquals(derive([fb, followUp]).map((i) => i.id), [42, 44]);
  const quoted = c(45, "jwulf", "OWNER", "2026-11-21T10:11:00Z", "> nano-ack: issuecomment-42\nnot done");
  assertEquals(derive([fb, quoted]).map((i) => i.id), [42, 45]);
});

test("URL-form closing references are parsed through the issue grammar", () => {
  assertEquals(
    parseClosingIssueNumbers("Closes https://github.com/o/r/issues/9\nFixes https://github.com/x/y/issues/3\nResolves https://github.com/o/r/pull/4", "o/r"),
    [9],
  );
});

test("runStartOnIssue ignores claim-prefixed comments from untrusted authors and bots (fallback wins)", () => {
  const fallback = "2026-11-21T09:00:00Z";
  const late = "2026-11-21T12:00:00Z";
  const body = `${CLAIM_COMMENT_PREFIX} — branch \`feat/issue-9\`.`;
  assertEquals(runStartOnIssue([c(5, "outsider", "NONE", late, body)], fallback), fallback);
  assertEquals(runStartOnIssue([c(6, "someone", "CONTRIBUTOR", late, body)], fallback), fallback);
  assertEquals(runStartOnIssue([c(7, "github-actions[bot]", "MEMBER", late, body)], fallback), fallback);
  // A trusted claim still sets the cutoff, even alongside an untrusted one.
  assertEquals(runStartOnIssue([c(5, "outsider", "NONE", START, body), c(1, "jwulf", "OWNER", late, body)], fallback), late);
});

// Issue #986: a running implementation agent re-reads the issue at fixed checkpoints, before the PR.
test("feature prompt renders exactly the canonical implement-feedback checkpoints, with the ack marker", () => {
  const md = readFileSync("resources/prompts/feature.md", "utf8");
  const block = md.slice(md.indexOf("<!-- checkpoints:begin -->"), md.indexOf("<!-- checkpoints:end -->"));
  const ids = [...block.matchAll(/\*\*([a-z-]+)\*\*/g)].map((m) => m[1]);
  assertEquals(ids, [...IMPLEMENT_FEEDBACK_CHECKPOINTS]);
  assertStringIncludes(md, feedbackAckMarker(0).replace("0", "<id>"));
  assertStringIncludes(md, "author_association");
});

test("a comment posted mid-implement and acked on the issue before the PR opens does not gate", () => {
  const mid = c(60, "jwulf", "OWNER", "2026-11-21T10:30:00Z", "stop — X already exists, reuse it");
  assertEquals(derive([mid]).map((i) => i.id), [60]);
  const ack = c(61, "jwulf", "OWNER", "2026-11-21T10:40:00Z", `${feedbackAckMarker(60)}\nreused X`);
  assertEquals(derive([mid, ack]), []);
});

test("a consumed assessment-acceptance marker is not operator feedback; other lines in it still are (#1037)", () => {
  const items = derive(
    [],
    [
      c(50, "jwulf", "OWNER", "2026-11-21T10:05:00Z", "nano-assessment: accept 68de21c"),
      c(51, "jwulf", "OWNER", "2026-11-21T10:06:00Z", "nano-assessment: accept 68de21c\nalso rename the helper"),
    ],
  );
  assertEquals(items.length, 1);
  assertEquals(items[0].id, 51);
  assertEquals(items[0].body, "also rename the helper");
});

test("an instruction after the assessment marker on the SAME line is still operator feedback (#1037)", () => {
  const items = derive([], [c(52, "jwulf", "OWNER", "2026-11-21T10:07:00Z", "nano-assessment: accept 68de21c; also add a timeout")]);
  assertEquals(items.map((i) => [i.id, i.body]), [[52, "also add a timeout"]]);
});

// Issue #1039: a trusted human's submitted PR REVIEW BODY (the "Submit review" summary, no inline
// threads) is operator feedback — it must gate convergence until acked with `nano-ack: review-<id>`.
const rv = (
  id: number,
  login: string,
  association: string,
  submittedAt: string,
  body: string,
  state = "COMMENTED",
): FeedbackReview => ({ id, login, association, submittedAt, body, state, url: `https://github.com/o/r/pull/5#pullrequestreview-${id}` });

function deriveReviews(reviews: FeedbackReview[], prComments: IssueComment[] = []) {
  return deriveOperatorFeedback({ repo: "o/r", issues: [], prComments, threads: [], reviews, reviewsSince: START });
}

test("a trusted COMMENTED review body with no threads blocks convergence until acked", () => {
  const items = deriveReviews([rv(900, "jwulf", "OWNER", "2026-11-21T10:05:00Z", "please change X")]);
  assertEquals(items.map((i) => [i.source, i.id]), [["review", 900]]);
  const gate = evaluateConvergeGate({
    unresolvedThreadCount: 0,
    suppressedAdvisories: [],
    acknowledgedKeys: [],
    operatorFeedback: items.map((i) => ({ label: i.label })),
  });
  assertEquals(gate.convergeBlocked, true);
  const brief = renderOperatorFeedbackBrief(items);
  assertStringIncludes(brief, reviewAckMarker(900));
  assertStringIncludes(brief, "https://github.com/o/r/pull/5#pullrequestreview-900");
  assertStringIncludes(brief, "please change X");
  assertEquals(reviewAckMarker(900), "nano-ack: review-900");
});

test("CHANGES_REQUESTED review bodies count; APPROVED/DISMISSED do not", () => {
  const at = "2026-11-21T10:05:00Z";
  const items = deriveReviews([
    rv(1, "jwulf", "OWNER", at, "fix it", "CHANGES_REQUESTED"),
    rv(2, "jwulf", "OWNER", at, "lgtm", "APPROVED"),
    rv(3, "jwulf", "OWNER", at, "old", "DISMISSED"),
  ]);
  assertEquals(items.map((i) => i.id), [1]);
});

test("review bodies from bots/Copilot/untrusted, pre-start, blank, or run-own are ignored", () => {
  const at = "2026-11-21T10:05:00Z";
  assertEquals(
    deriveReviews([
      rv(1, "Copilot", "NONE", at, "advisory"),
      rv(2, "copilot-pull-request-reviewer[bot]", "MEMBER", at, "advisory"),
      rv(3, "rando", "NONE", at, "do X"),
      rv(4, "jwulf", "OWNER", "2026-11-21T09:00:00Z", "before start"),
      rv(5, "jwulf", "OWNER", at, "   \n "),
      rv(6, "jwulf", "OWNER", at, "Done.\nnano-ack: review-1"),
    ]),
    [],
  );
});

test("an acked review clears; a quoted, mid-sentence, or untrusted ack does not", () => {
  const fb = rv(900, "jwulf", "OWNER", "2026-11-21T10:05:00Z", "please change X");
  const at = "2026-11-21T10:09:00Z";
  assertEquals(deriveReviews([fb], [c(70, "jwulf", "OWNER", at, "Changed X.\nnano-ack: review-900")]), []);
  // A trusted review body may carry the ack line too (the agent posts under the operator's identity).
  assertEquals(deriveReviews([fb, rv(901, "jwulf", "OWNER", at, "nano-ack: review-900\nchanged")]), []);
  assertEquals(deriveReviews([fb], [c(71, "jwulf", "OWNER", at, "> nano-ack: review-900\nnot done")]).map((i) => i.id), [71, 900]);
  assertEquals(deriveReviews([fb], [c(72, "jwulf", "OWNER", at, "You wrote nano-ack: review-900 but no")]).map((i) => i.id), [72, 900]);
  assertEquals(deriveReviews([fb], [c(73, "rando", "NONE", at, "nano-ack: review-900")]).map((i) => i.id), [900]);
  // A PENDING (unsubmitted draft) review is never an ack source — it may be discarded.
  assertEquals(deriveReviews([fb, rv(902, "jwulf", "OWNER", at, "nano-ack: review-900", "PENDING")]).map((i) => i.id), [900]);
  assertEquals(deriveReviews([fb, rv(903, "jwulf", "OWNER", "", "nano-ack: review-900")]).map((i) => i.id), [900]);
  // An issuecomment ack with the same number does not clear a review (distinct namespaces).
  assertEquals(deriveReviews([fb], [c(74, "jwulf", "OWNER", at, "nano-ack: issuecomment-900")]).map((i) => i.id), [900]);
  // A submitted trusted review can ack a COMMENT too (both parsers read the same sources); a pending one cannot.
  const cm = c(42, "jwulf", "OWNER", at, "please change Y");
  assertEquals(deriveReviews([rv(904, "jwulf", "OWNER", at, "nano-ack: issuecomment-42\ndone")], [cm]), []);
  assertEquals(deriveReviews([rv(905, "jwulf", "OWNER", at, "nano-ack: issuecomment-42", "PENDING")], [cm]).map((i) => i.id), [42]);
  assertEquals(deriveReviews([rv(906, "jwulf", "OWNER", at, "nano-ack: review-42")], [cm]).map((i) => i.id), [42]);
});

test("pagination: PR reviews beyond the first page (GitHub default 30) are read", async () => {
  const prevT = process.env.NANO_PR_GITHUB_TRANSPORT;
  const prevF = globalThis.fetch;
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  const mk = (id: number) => ({ id, state: "COMMENTED", body: `r${id}`, user: { login: "jwulf" }, author_association: "OWNER", submitted_at: START });
  // biome-ignore lint/plugin: test stub for the fetch boundary
  globalThis.fetch = (async (url: string | URL | Request) => {
    const page = Number(new URL(String(url)).searchParams.get("page"));
    const arr = page === 1 ? Array.from({ length: 100 }, (_, i) => mk(i + 1)) : page === 2 ? [mk(101)] : [];
    return new Response(JSON.stringify(arr), { status: 200 });
  }) as typeof fetch;
  try {
    const all = await fetchPrReviews("o/r", 5, "tok");
    assert(all !== null);
    assertEquals(all.length, 101);
    const reviews = all.map(toFeedbackReview);
    assertEquals(reviews[100], { id: 101, login: "jwulf", association: "OWNER", submittedAt: START, body: "r101", state: "COMMENTED", url: null });
  } finally {
    globalThis.fetch = prevF;
    if (prevT === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = prevT;
  }
});

// Issue #1156: agents post under the operator's credentials, so their own replies (e.g. to Copilot
// verdicts) carry the nano-agent attribution marker and are never counted as operator feedback.
test("agent-attributed comments, replies and review bodies are not operator feedback (#1156)", () => {
  const agentReply = `Fixed in abc123 — the helper now validates input.\n\n${NANO_AGENT_COMMENT_MARKER}`;
  assertEquals(derive([c(70, "jwulf", "OWNER", "2026-11-21T10:05:00Z", agentReply)], [c(71, "jwulf", "OWNER", "2026-11-21T10:06:00Z", agentReply)]), []);
  const items = deriveOperatorFeedback({
    repo: "o/r",
    issues: [],
    prComments: [],
    threads: [{ isResolved: false, path: "a.ts", bodies: [agentReply], rootLogin: "jwulf", rootAssociation: "OWNER" }],
    reviews: [{ id: 9, login: "jwulf", association: "OWNER", state: "COMMENTED", body: agentReply, submittedAt: "2026-11-21T10:07:00Z", url: null }],
    reviewsSince: START,
  });
  assertEquals(items, []);
  // A free-form operator comment without the marker still gates.
  assertEquals(derive([], [c(72, "jwulf", "OWNER", "2026-11-21T10:08:00Z", "please also add docs")]).map((i) => i.id), [72]);
});

test("a bare nano-assessment marker comment (no sha) is not operator feedback (#1156)", () => {
  assertEquals(derive([], [c(73, "jwulf", "OWNER", "2026-11-21T10:05:00Z", "nano-assessment: accept")]), []);
});

test("every prompt that posts GitHub comments instructs the nano-agent attribution marker (#1156)", () => {
  for (const f of readdirSync("resources/prompts")) {
    const md = readFileSync(`resources/prompts/${f}`, "utf8");
    if (!/gh (pr|issue) comment|gh pr review|Reply in-thread/.test(md)) continue;
    assertStringIncludes(md, NANO_AGENT_COMMENT_MARKER, `${f} must instruct the nano-agent attribution marker`);
  }
});

test("a non-accept nano-assessment marker (reject/hold/bare) stays operator feedback (#1156)", () => {
  for (const [id, body] of [[74, "nano-assessment: reject"], [75, "nano-assessment: hold"], [76, "nano-assessment:"], [77, "nano-assessment: no 68de21c"]] as const) {
    assertEquals(derive([], [c(id, "jwulf", "OWNER", "2026-11-21T10:05:00Z", body)]).length, 1, body);
  }
});

// Copilot review of #1173: the existing `<!-- nano-agent-attribution -->` header is recognised, and the
// marker only counts as a dedicated line — a quoted or inline mention never hides operator feedback.
test("agent attribution is a dedicated marker line, incl. the nano-agent-attribution header (#1156)", () => {
  assertEquals(isRunOwnComment("<!-- nano-agent-attribution -->\n**Agent note**: did X"), true);
  assertEquals(isRunOwnComment(`Fixed.\n\n  ${NANO_AGENT_COMMENT_MARKER}  `), true);
  assertEquals(isRunOwnComment(`> ${NANO_AGENT_COMMENT_MARKER}\nThe timeout is still missing`), false);
  assertEquals(isRunOwnComment(`Why does your reply say ${NANO_AGENT_COMMENT_MARKER}? The timeout is still missing`), false);
  assertEquals(isRunOwnComment("> <!-- nano-agent-attribution -->\nstill wrong"), false);
});

test("#1156: an attribution marker inside fenced or indented Markdown code is an example, not run-owned", () => {
  const m = NANO_AGENT_COMMENT_MARKER;
  assertEquals(isRunOwnComment(`Please stop doing X.\n\n\`\`\`html\n${m}\n\`\`\``), false);
  assertEquals(isRunOwnComment(`Please stop doing X.\n\n~~~\n${m}\n~~~`), false);
  assertEquals(isRunOwnComment(`Please stop doing X, e.g.\n\n    ${m}`), false);
  assertEquals(isRunOwnComment(`Please stop doing X, e.g.\n\n\t${m}`), false);
  // A real attribution line after a closed fence still counts.
  assertEquals(isRunOwnComment(`\`\`\`\nexample\n\`\`\`\n${m}`), true);
});

test("markers inside an HTML-wrapped blockquote or a multiline inline-code span are not prose (#1217)", () => {
  const wrapped = markdownProseLines("<div><blockquote>\nnano-assessment: accept 60a2020\n</blockquote></div>\n\nafter");
  assert(!wrapped.some((l) => l.includes("nano-assessment")));
  assert(wrapped.includes("after"));
  const code = markdownProseLines("see `\nnano-assessment: accept 60a2020\n` here\n\nnano-assessment: accept abc1234");
  assertEquals(
    code.filter((l) => l.includes("nano-assessment")),
    ["nano-assessment: accept abc1234"],
  );
  const closedSpan = markdownProseLines("a `x` b\nnano-assessment: accept abc1234");
  assert(closedSpan.includes("nano-assessment: accept abc1234"));
});

test("escaped backticks and blank lines inside HTML quoting elements never expose a marker (#1217)", () => {
  const esc = markdownProseLines("say \\` then `\nnano-assessment: accept 60a2020\n` done");
  assert(!esc.some((l) => l.includes("nano-assessment")));
  const pre = markdownProseLines("<div><pre>\n\nnano-assessment: accept 60a2020\n\n</pre></div>\n\nafter");
  assert(!pre.some((l) => l.includes("nano-assessment")));
  assert(pre.includes("after"));
  const bq = markdownProseLines("<div><blockquote>\n\nnano-assessment: accept 60a2020\n\n</blockquote></div>\n\nafter");
  assert(!bq.some((l) => l.includes("nano-assessment")));
  assert(bq.includes("after"));
  const cm = markdownProseLines("<!-- x\nnano-assessment: accept 60a2020\n-->\n<!-- nano-agent -->");
  assert(!cm.some((l) => l.includes("nano-assessment")));
  assert(cm.includes("<!-- nano-agent -->"));
  const after = markdownProseLines("<div><pre>x</pre></div>\n\nnano-assessment: accept abc1234");
  assert(after.includes("nano-assessment: accept abc1234"));
});

test("closing-tag text inside attributes or comments never ends a quote; comments inside HTML blocks hide lines", () => {
  const cases = [
    // standalone quoting element: closing-tag text in an attribute value / comment
    '<blockquote title="</blockquote>">\nnano-assessment: accept 60a2020\n</blockquote>',
    "<blockquote><!-- </blockquote> -->\nnano-assessment: accept 60a2020\n</blockquote>",
    "<q>x <!--\n</q> -->\nnano-assessment: accept 60a2020\n</q>",
    // wrapped in a type-6 HTML block
    '<div><blockquote data-x="</blockquote>">\n\nnano-assessment: accept 60a2020\n\n</blockquote></div>',
    "<div><blockquote><!-- </blockquote> -->\n\nnano-assessment: accept 60a2020\n\n</blockquote></div>",
    // multiline comment opened inside an HTML block
    "<div>\n<!-- example\nnano-assessment: accept 60a2020\n-->\n</div>",
    "<div>\ntext <!-- example\nnano-assessment: accept 60a2020\n-->\n</div>",
    // a quoting tag NAME only inside an attribute/comment does not open a quote
  ];
  for (const c of cases) {
    const lines = markdownProseLines(c);
    assert(!lines.some((l) => l.includes("nano-assessment")), c);
  }
  const attr = markdownProseLines("<div>\n<!-- nano-agent -->\n</div>");
  assert(attr.includes("<!-- nano-agent -->"));
  const notQuote = markdownProseLines('<div title="<blockquote>">\nnano-assessment: accept abc1234\n</div>');
  assert(notQuote.includes("nano-assessment: accept abc1234"));
});

test("an incomplete `<letter` in prose opens no tag; text after a multiline tag's `>` stays prose", () => {
  for (const c of ["a<b\nnano-assessment: accept 60a2020", "List<String\nnano-assessment: accept 60a2020", "if a<b then\nnano-assessment: accept 60a2020"]) {
    assert(markdownProseLines(c).includes("nano-assessment: accept 60a2020"), c);
  }
  const hidden = markdownProseLines('x <span title="\nnano-assessment: accept 60a2020\n">y');
  assert(!hidden.some((l) => l.includes("nano-assessment")));
  const tail = markdownProseLines('x <span title="\nfoo\n">Example nano-assessment: accept 1');
  assert(tail.some((l) => l.includes("nano-assessment: accept 1")));
});
