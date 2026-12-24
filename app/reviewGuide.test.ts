// Issue #1948: one per-repo review guide shared by Copilot and every nwf reviewer; guide-cap
// declines never block convergence; review metrics derive from the canonical finding history.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { hasRecordedDisposition, isContestingReply } from "./convergedThreads.ts";
import { type ReviewThread, toReviewFinding } from "./github.ts";
import {
  isNitBody,
  isReviewGuideDeclineBody,
  NIT_CAP,
  REVIEW_GUIDE_BLOCK_BEGIN,
  REVIEW_GUIDE_BLOCK_END,
  REVIEW_GUIDE_PATH,
  REVIEW_GUIDE_PROMPT_BLOCK,
  REVIEWER_PROMPTS,
  reviewMetrics,
  roundsToConverge,
} from "./reviewGuide.ts";
import { reviewedHeads } from "./roundChurn.ts";
import { classifyThread } from "./threadRouting.ts";

const root = new URL("../", import.meta.url);
const CLOSED = "<!-- nano-disposition: closed -->";
const AGENT = "<!-- nano-agent -->";
const GUIDE_DECLINE = `Declined.\nnano-review-guide: nit over the ${NIT_CAP}-per-review cap — see ${REVIEW_GUIDE_PATH}\n${CLOSED}\n${AGENT}`;
const DISPUTE = `Declined, false positive — the caller validates.\n${CLOSED}\n${AGENT}`;
const thread = (bodies: string[]): ReviewThread => ({ id: "T1", isResolved: false, path: "app/a.ts", bodies, lastLogin: "maintainer", lastAssociation: "OWNER" });

test("the repo ships its review guide, short and covering the shared policy", () => {
  const guide = readFileSync(new URL(REVIEW_GUIDE_PATH, root), "utf8");
  assert.ok(guide.trimEnd().split("\n").length <= 40, "guide must stay under 40 lines");
  for (const must of ["file:line", "pattern", "CI", "Generated", "lockfiles", `at most ${NIT_CAP}`, "delta since your last review", "re-raise"]) {
    assert.ok(guide.includes(must), `guide is missing: ${must}`);
  }
});

test("every reviewer prompt carries the canonical guide block verbatim (no restated drift)", () => {
  for (const id of REVIEWER_PROMPTS) {
    const text = readFileSync(new URL(`resources/${id}`, root), "utf8");
    const start = text.indexOf(REVIEW_GUIDE_BLOCK_BEGIN);
    const end = text.indexOf(REVIEW_GUIDE_BLOCK_END);
    assert.ok(start >= 0 && end > start, `${id} has no review-guide block`);
    assert.equal(text.slice(start, end + REVIEW_GUIDE_BLOCK_END.length), REVIEW_GUIDE_PROMPT_BLOCK, `${id} block drifted`);
    assert.equal(text.indexOf(REVIEW_GUIDE_BLOCK_BEGIN, start + 1), -1, `${id} carries the block twice`);
  }
});

test("the review-round prompt tells the triage how to decline under the caps", () => {
  const text = readFileSync(new URL("resources/prompts/review-round.md", root), "utf8");
  assert.ok(text.includes("`nano-review-guide: <one-line rationale>`"));
});

test("a guide decline is recognised only as a prose line with a rationale", () => {
  assert.equal(isReviewGuideDeclineBody("nano-review-guide: nit over the cap"), true);
  assert.equal(isReviewGuideDeclineBody("  NANO-REVIEW-GUIDE: re-raised declined point"), true);
  assert.equal(isReviewGuideDeclineBody("nano-review-guide:   "), false);
  assert.equal(isReviewGuideDeclineBody("> nano-review-guide: quoted"), false);
  assert.equal(isReviewGuideDeclineBody("```\nnano-review-guide: example\n```"), false);
  assert.equal(isReviewGuideDeclineBody("see nano-review-guide: inline"), false);
  assert.equal(isReviewGuideDeclineBody(null), false);
});

test("a guide-cap decline closes its thread; a substantive dispute still goes to a human", () => {
  assert.equal(isContestingReply(GUIDE_DECLINE), false);
  assert.equal(isContestingReply(DISPUTE), true);
  assert.equal(hasRecordedDisposition(thread(["Nit: rename x to count", GUIDE_DECLINE])), true);
  assert.equal(hasRecordedDisposition(thread(["Null deref at a.ts:3", DISPUTE])), false);
  assert.deepEqual(classifyThread(thread(["Nit: rename x", GUIDE_DECLINE])), { route: "remediate" });
  assert.equal(classifyThread(thread(["Null deref", DISPUTE])).route, "escalate");
  // A reviewer pushing back after the guide decline re-opens it as a live conversation.
  assert.equal(hasRecordedDisposition(thread(["Nit: rename x", GUIDE_DECLINE, "No, this matters"])), false);
});

test("a trusted guide decline removes its thread from the churn signal; an outsider's does not", () => {
  const finding = (id: number, commit: string) => ({ id, path: "a.ts", original_commit_id: commit, created_at: `2026-01-0${id}T00:00:00Z`, user: { login: "copilot" }, body: "Nit: rename" });
  const reply = (assoc: string) => ({ id: 99, in_reply_to_id: 1, path: "a.ts", commit_id: "c1", created_at: "2026-01-05T00:00:00Z", user: { login: "op" }, author_association: assoc, body: GUIDE_DECLINE });
  const trusted = reviewedHeads({ prAuthor: "op", comments: [finding(1, "c1"), reply("OWNER")].map(toReviewFinding) });
  assert.equal(trusted[0]?.files.size, 0);
  const outsider = reviewedHeads({ prAuthor: "op", comments: [finding(1, "c1"), reply("NONE")].map(toReviewFinding) });
  assert.equal(outsider[0]?.files.get("a.ts"), 1);
});

test("nits are labelled findings", () => {
  for (const b of ["Nit: rename", "nitpick: spacing", "**Nit:** x", "[nit] x", "(nit) x"]) assert.equal(isNitBody(b), true, b);
  for (const b of ["Null deref", "This is not a nit: real bug", "", null]) assert.equal(isNitBody(b), false, String(b));
});

test("review metrics: findings per reviewed head split nit vs. fix, plus rounds to converge", () => {
  const c = (id: number, commit: string, body: string, extra: Record<string, unknown> = {}) => ({
    id,
    path: "a.ts",
    original_commit_id: commit,
    created_at: `2026-01-0${id}T00:00:00Z`,
    user: { login: "copilot" },
    body,
    ...extra,
  });
  const comments = [
    c(1, "h1", "Nit: rename"),
    c(2, "h1", "Null deref at a.ts:3"),
    c(3, "h2", "Missing await"),
    c(4, "h2", "reply", { in_reply_to_id: 3 }),
    c(5, "h2", "author note", { user: { login: "op" } }),
  ].map(toReviewFinding);
  const m = reviewMetrics({ prAuthor: "op", comments }, 3);
  assert.deepEqual(m.heads, [
    { commit: "h1", findings: 2, nits: 1, fixes: 1 },
    { commit: "h2", findings: 1, nits: 0, fixes: 1 },
  ]);
  assert.equal(m.findings, 3);
  assert.equal(m.nitShare, 1 / 3);
  assert.equal(m.roundsToConverge, 3);
  assert.equal(reviewMetrics(null).findings, 0);
  assert.equal(reviewMetrics(null).nitShare, 0);
  const legacy = { convergedAt: "2026-01-01T00:00:00Z" };
  assert.equal(roundsToConverge([{ roundNo: 1, status: "addressed" }, { roundNo: 4, status: "converged" }], legacy), 4);
  assert.equal(roundsToConverge([{ roundNo: 1, status: "addressed" }], legacy), null);
  assert.equal(roundsToConverge([], legacy), null);
});

test("roundsToConverge derives from the authoritative convergence stamp, not history order or run key", () => {
  const prior = [
    { roundNo: 1, status: "addressed", endedAt: "2026-01-01T00:00:00Z" },
    { roundNo: 8, status: "converged", endedAt: "2026-01-01T01:00:00Z" },
  ];
  const cur = [
    { roundNo: 1, status: "addressed", endedAt: "2026-01-02T00:00:00Z" },
    { roundNo: 2, status: "converged", endedAt: "2026-01-02T01:00:00Z" },
  ];
  const at = { convergedAt: "2026-01-02T01:00:00Z" };
  // Current run converged at round 2: the prior run's 8 must not win.
  assert.equal(roundsToConverge([...prior, ...cur], at), 2);
  // Just resubmitted (converged_at cleared): null, not the prior run's 8.
  assert.equal(roundsToConverge(prior, { convergedAt: null }), null);
  // A delayed old-run round 8 written AFTER the stamp must not replace round 2, wherever it sorts.
  assert.equal(roundsToConverge([...cur, { roundNo: 8, status: "converged", endedAt: "2026-01-02T02:00:00Z" }], at), 2);
  assert.equal(roundsToConverge([{ roundNo: 8, status: "converged", endedAt: "2026-01-02T02:00:00Z" }, ...cur], at), 2);
});

test("roundsToConverge keys on the committed current_round across a finalize retry interleaving", () => {
  // Current round 2 inserts at t1, a superseded run's round 8 inserts at t2, the retry commits at t3.
  const rows = [
    { roundNo: 2, status: "converged", endedAt: "2026-01-02T01:00:00Z" },
    { roundNo: 8, status: "converged", endedAt: "2026-01-02T02:00:00Z" },
  ];
  const t3 = "2026-01-02T03:00:00Z";
  assert.equal(roundsToConverge(rows, { convergedAt: t3 }), 8); // timestamp-only selection is fooled
  assert.equal(roundsToConverge(rows, { convergedAt: t3, currentRound: 2 }), 2);
  assert.equal(roundsToConverge(rows, { convergedAt: t3, currentRound: 3 }), null);
  assert.equal(roundsToConverge(rows, { convergedAt: null, currentRound: 2 }), null);
});

test("the sync script refreshes a drifted guide block in a reviewer prompt only", async () => {
  const { applyReviewGuideBlock } = await import("./reviewGuide.ts");
  const drifted = `# P\n\n${REVIEW_GUIDE_BLOCK_BEGIN}\nold policy\n${REVIEW_GUIDE_BLOCK_END}\n\n## Next\n`;
  assert.equal(applyReviewGuideBlock("review-round.md", drifted), `# P\n\n${REVIEW_GUIDE_PROMPT_BLOCK}\n\n## Next\n`);
  assert.equal(applyReviewGuideBlock("feature.md", drifted), drifted);
  assert.equal(applyReviewGuideBlock("review-round.md", "# no markers\n"), "# no markers\n");
});
