// Non-converging churn detector — unit tests for the canonical detector (app/roundChurn.ts) used by
// the pr.progress-check worker (issues #870, #1869). The signal is the PR's inline review findings per
// reviewed head, not the round agent's summary.
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assert, assertEquals, assertStringIncludes } from "#test-assert";
import { toReviewFinding } from "./github.ts";
import {
  CHURN_WINDOW,
  churnQuestion,
  detectChurn,
  isScopeLimitBody,
  type ReviewFinding,
  type ReviewFindingHistory,
  reviewedHeads,
} from "./roundChurn.ts";

function loadFixture(name: string): ReviewFindingHistory {
  const raw: unknown = JSON.parse(readFileSync(new URL(`./fixtures/churn/${name}`, import.meta.url), "utf8"));
  // biome-ignore lint/plugin: recorded fixture shape, written by hand from the GitHub REST response.
  return raw as ReviewFindingHistory;
}

let clock = Date.parse("2026-01-01T00:00:00Z");
function finding(commit: string, path: string, over: Partial<ReviewFinding> = {}): ReviewFinding {
  clock += 60_000;
  return { path, commit, createdAt: new Date(clock).toISOString(), author: "Copilot", isReply: false, ...over };
}
const hist = (comments: ReviewFinding[]): ReviewFindingHistory => ({ prAuthor: "pr-author", comments });

/** Replay a recorded history in time order and return the reviewed-head index (1-based) at which the
 * detector first fires, or null. Each prefix is what the detector would have seen at that point. */
function firstFiringHead(h: ReviewFindingHistory): { head: number; file: string } | null {
  const ordered = [...h.comments].sort((a, b) => Date.parse(a.createdAt ?? "") - Date.parse(b.createdAt ?? ""));
  let lastHeads = 0;
  for (let i = 1; i <= ordered.length; i++) {
    const prefix = { prAuthor: h.prAuthor, comments: ordered.slice(0, i) };
    const heads = reviewedHeads(prefix).length;
    if (heads === lastHeads) continue;
    lastHeads = heads;
    const r = detectChurn(prefix);
    if (r.churning && r.file) return { head: heads, file: r.file };
  }
  return null;
}

// ── Regression replays (recorded fixtures) ───────────────────────────────────

test("replay camunda/c8ctl#1656: fires on src/core/redact.ts well before round 20 (#1869)", () => {
  const h = loadFixture("c8ctl-1656.json");
  // Waiting rounds (no new review) contribute no head, so this history has the summary-invisible churn.
  const hit = firstFiringHead(h);
  assert(hit !== null, "the detector fires on the recorded history");
  assertEquals(hit.file, "src/core/redact.ts");
  assert(hit.head <= 8, `fires by reviewed head 8 (fired at ${hit.head}), far below the 20-round cap`);
});

test("replay camunda/c8ctl#1644: fires on src/core/redact.ts well before round 20 (#1869)", () => {
  const hit = firstFiringHead(loadFixture("c8ctl-1644.json"));
  assert(hit !== null, "the detector fires on the recorded history");
  assertEquals(hit.file, "src/core/redact.ts");
  assert(hit.head <= 8, `fires by reviewed head 8 (fired at ${hit.head})`);
});

test("replay: the escalation reports the finding count and head count", () => {
  const r = detectChurn(loadFixture("c8ctl-1644.json"));
  assert(r.churning);
  assertEquals(r.heads, CHURN_WINDOW);
  assert((r.findings ?? 0) >= CHURN_WINDOW);
  assertStringIncludes(String(r.question), `${r.findings} finding(s) on \`src/core/redact.ts\``);
  assertStringIncludes(String(r.question), `last ${CHURN_WINDOW} reviewed heads`);
});

// ── Unit cases ───────────────────────────────────────────────────────────────

test("detectChurn: same file on every head of the window escalates", () => {
  const r = detectChurn(hist(["h1", "h2", "h3", "h4"].map((c) => finding(c, "src/a.ts"))));
  assertEquals(r.churning, true);
  assertEquals(r.file, "src/a.ts");
  assertEquals(r.heads, 4);
  assertEquals(r.findings, 4);
});

test("detectChurn: below the window does not escalate", () => {
  assertEquals(detectChurn(hist(["h1", "h2", "h3"].map((c) => finding(c, "src/a.ts")))).churning, false);
});

test("detectChurn: waiting rounds between reviews neither count nor reset (no head without findings)", () => {
  // Rounds that only waited for a review leave no findings, so the four reviewed heads stay contiguous.
  const comments = [finding("h1", "src/a.ts"), finding("h2", "src/a.ts")];
  clock += 3_600_000; // a long waiting gap — several rounds with no review
  comments.push(finding("h3", "src/a.ts"), finding("h4", "src/a.ts"));
  assertEquals(detectChurn(hist(comments)).churning, true);
});

test("detectChurn: findings that move between files do not escalate", () => {
  const r = detectChurn(hist([finding("h1", "src/a.ts"), finding("h2", "src/b.ts"), finding("h3", "src/c.ts"), finding("h4", "src/d.ts")]));
  assertEquals(r.churning, false);
});

test("detectChurn: only the most recent window matters", () => {
  const comments = ["h1", "h2", "h3", "h4"].map((c) => finding(c, "src/a.ts"));
  comments.push(finding("h5", "src/b.ts"));
  assertEquals(detectChurn(hist(comments)).churning, false);
});

test("detectChurn: resolved and outdated threads count — a finding on an older head is attributed to it", () => {
  // The REST list keeps resolved/outdated comments; `original_commit_id` pins the head even when outdated.
  const projected = toReviewFinding({
    path: "src/a.ts",
    original_commit_id: "h1",
    commit_id: "h9",
    created_at: "2026-02-01T00:00:00Z",
    user: { login: "Copilot" },
    in_reply_to_id: null,
  });
  assertEquals(projected.commit, "h1");
  assertEquals(projected.isReply, false);
  assertEquals(toReviewFinding({ in_reply_to_id: 5 }).isReply, true);
});

test("detectChurn: the PR author's comments and thread replies are not findings", () => {
  const comments = [
    finding("h1", "src/a.ts"),
    finding("h2", "src/a.ts"),
    finding("h3", "src/a.ts"),
    finding("h4", "src/a.ts", { author: "PR-Author" }),
    finding("h4", "src/a.ts", { isReply: true }),
  ];
  assertEquals(detectChurn(hist(comments)).churning, false);
});

test("detectChurn: an unreadable GitHub response (null) does not escalate", () => {
  assertEquals(detectChurn(null).churning, false);
  assertEquals(detectChurn(undefined).churning, false);
});

test("detectChurn: the reset after an operator's answer restarts the clock", () => {
  const comments = ["h1", "h2", "h3", "h4"].map((c) => finding(c, "src/a.ts"));
  // The human answers a few minutes after the last pre-escalation review (well beyond the skew tolerance).
  const answeredAt = clock + 5 * 60_000;
  clock = answeredAt;
  assertEquals(detectChurn(hist(comments), CHURN_WINDOW, answeredAt).churning, false);
  comments.push(...["h5", "h6", "h7"].map((c) => finding(c, "src/a.ts")));
  assertEquals(detectChurn(hist(comments), CHURN_WINDOW, answeredAt).churning, false, "3 fresh heads < window");
  comments.push(finding("h8", "src/a.ts"));
  assertEquals(detectChurn(hist(comments), CHURN_WINDOW, answeredAt).churning, true, "a fresh window fires again");
});

test("detectChurn: picks the most-hit common file, deterministically", () => {
  const comments = ["h1", "h2", "h3", "h4"].flatMap((c) => [finding(c, "src/b.ts"), finding(c, "src/a.ts")]);
  comments.push(finding("h4", "src/b.ts"));
  assertEquals(detectChurn(hist(comments)).file, "src/b.ts");
});

test("churnQuestion: frames an actionable scope decision with counts", () => {
  const q = churnQuestion("src/a.ts", 4, 9);
  assertStringIncludes(q, "9 finding(s) on `src/a.ts`");
  assertStringIncludes(q, "last 4 reviewed heads");
  assertStringIncludes(q, "follow-up issue");
});

test("detectChurn: canonical nano-ack roots are not findings, even under a non-PR-author login (contributor PR)", () => {
  const ack = (c: string) =>
    toReviewFinding({
      path: "src/a.ts",
      original_commit_id: c,
      created_at: new Date((clock += 60_000)).toISOString(),
      user: { login: "operator" },
      in_reply_to_id: null,
      body: "Declined. nano-ack: src/a.ts :: Some advisory\n<!-- nano-agent -->",
    });
  const comments = ["h1", "h2", "h3", "h4"].map(ack);
  assertEquals(comments[0].isAck, true);
  assertEquals(detectChurn(hist(comments)).churning, false);
  assertEquals(toReviewFinding({ body: "nano-ack: src/a.ts:12" }).isAck, false);
});

// ── After churn (issue #1871) ────────────────────────────────────────────────

test("a repeat churn on a file an earlier answered escalation named asks the changed question", () => {
  const h = hist([1, 2, 3, 4].map((i) => finding(`r-${i}`, "src/x.ts")));
  const first = detectChurn(h);
  assertEquals(first.repeat, false);
  assertStringIncludes(String(first.question), "defer the remaining findings");
  const again = detectChurn(h, CHURN_WINDOW, 0, new Set(["src/x.ts"]));
  assert(again.churning && again.repeat === true);
  const q = String(again.question);
  assert(q.startsWith("Convergence is not converging:"), "keeps the churn prefix (ruling classification)");
  for (const s of ["SIMPLIFY", "ACCEPT A STATED LIMIT", "SPLIT the rest into a follow-up issue", "ALREADY churned"]) assertStringIncludes(q, s);
  assert(!q.includes("accept the residual findings as non-blocking"), "no plain retry/accept-as-is option");
  assertEquals(detectChurn(h, CHURN_WINDOW, 0, new Set(["src/other.ts"])).repeat, false, "another file is a first churn");
  assertEquals(churnQuestion("a.ts", 4, 5, true).includes("`a.ts`"), true);
});

test("a finding declined as outside a stated limit is not a churn finding", () => {
  const comments: ReviewFinding[] = [];
  for (let i = 1; i <= 4; i++) {
    comments.push(finding(`h-${i}`, "src/x.ts", { id: i * 10 }));
    if (i === 4) comments.push(finding(`h-${i}`, "src/x.ts", { id: 41, isReply: true, inReplyTo: 40, author: "pr-author", scopeLimit: true }));
  }
  assertEquals(detectChurn(hist(comments)).churning, false, "head 4's only finding is out of scope, so the window breaks");
  const inside = comments.map((c) => ({ ...c, scopeLimit: false }));
  assertEquals(detectChurn(hist(inside)).churning, true, "inside the limit, the finding counts as before");
});

test("isScopeLimitBody needs a line starting with the marker and a cited limit", () => {
  assert(isScopeLimitBody("nano-scope-limit: threat model excludes local attackers (issue body)\n<!-- nano-agent -->"));
  assert(isScopeLimitBody("Thanks.\n  NANO-SCOPE-LIMIT: out of scope per R12"));
  assert(!isScopeLimitBody("> nano-scope-limit: quoted"));
  assert(!isScopeLimitBody("see nano-scope-limit: mid-sentence"));
  assert(!isScopeLimitBody("nano-scope-limit:   "));
  assert(!isScopeLimitBody(null));
  const f = toReviewFinding({ id: 7, in_reply_to_id: 3, path: "a.ts", body: "nano-scope-limit: out of scope", user: { login: "op" }, author_association: "OWNER" });
  assertEquals([f.id, f.inReplyTo, f.scopeLimit], [7, 3, true]);
});

test("isScopeLimitBody ignores markers in code blocks, HTML comments and quote blocks", () => {
  assert(!isScopeLimitBody("Example:\n```\nnano-scope-limit: out of scope\n```"));
  assert(!isScopeLimitBody("Example:\n\n    nano-scope-limit: out of scope"));
  assert(!isScopeLimitBody("<!--\nnano-scope-limit: out of scope\n-->"));
  assert(!isScopeLimitBody("<blockquote>\nnano-scope-limit: out of scope\n</blockquote>"));
  assert(!isScopeLimitBody("<pre>\nnano-scope-limit: out of scope\n</pre>"));
});

test("toReviewFinding honours a scope-limit marker only from a trusted human author", () => {
  const body = "nano-scope-limit: out of scope";
  const mk = (login: string, assoc?: string) =>
    toReviewFinding({ id: 7, in_reply_to_id: 3, path: "a.ts", body, user: { login }, ...(assoc ? { author_association: assoc } : {}) }).scopeLimit;
  for (const a of ["OWNER", "MEMBER", "COLLABORATOR"]) assertEquals(mk("op", a), true, a);
  for (const a of ["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "NONE"]) assertEquals(mk("someone", a), false, a);
  assertEquals(mk("someone"), false, "no association");
  assertEquals(mk("copilot-pull-request-reviewer[bot]", "OWNER"), false, "bots never");
});

test("a declined finding keeps its head in the window, so it breaks a streak (A,A,A,B,A)", () => {
  const comments: ReviewFinding[] = [];
  for (let i = 1; i <= 5; i++) {
    const file = i === 4 ? "src/b.ts" : "src/a.ts";
    comments.push(finding(`h-${i}`, file, { id: i * 10 }));
    if (i === 4) comments.push(finding(`h-${i}`, file, { id: 41, isReply: true, inReplyTo: 40, author: "pr-author", scopeLimit: true }));
  }
  assertEquals(detectChurn(hist(comments)).churning, false, "the B head still separates the A heads");
});

test("reviewedHeads: the reset cutoff tolerates app↔GitHub clock skew and anchors on heads (#1875)", () => {
  const t0 = Date.parse("2026-03-01T00:00:00Z");
  const at = (ms: number): string => new Date(t0 + ms).toISOString();
  const f = (commit: string, ms: number): ReviewFinding => ({ path: "src/a.ts", commit, createdAt: at(ms), author: "Copilot", isReply: false });
  // The app's clock runs 30s ahead: a post-answer finding on new head h2 carries a GitHub time BEFORE the cutoff.
  const cutoff = t0 + 600_000;
  const comments = [f("h1", 0), f("h1", 650_000), f("h2", 570_000), f("h3", 700_000)];
  const heads = reviewedHeads(hist(comments), cutoff).map((h) => h.commit);
  // h1 was reviewed before the answer: dropped entirely, even its later finding. h2 survives the skew.
  assertEquals(heads, ["h2", "h3"]);
  // With skew injected, four fresh post-answer heads still fire churn.
  const fresh = ["h2", "h3", "h4", "h5"].map((c, i) => f(c, 570_000 + i * 60_000));
  assertEquals(detectChurn(hist([f("h1", 0), ...fresh]), CHURN_WINDOW, cutoff).churning, true);
  // Without a reset, nothing is dropped.
  assertEquals(reviewedHeads(hist(comments)).length, 3);
});

test("reviewedHeads: only reviewer findings mark a head pre-reset (#1875)", () => {
  const t0 = Date.parse("2026-03-01T00:00:00Z");
  const at = (ms: number): string => new Date(t0 + ms).toISOString();
  const f = (commit: string, ms: number, over: Partial<ReviewFinding> = {}): ReviewFinding => ({
    path: "src/a.ts",
    commit,
    createdAt: at(ms),
    author: "Copilot",
    isReply: false,
    ...over,
  });
  const cutoff = t0 + 600_000;
  // Old ignored comments on h2/h3/h4 (author, ack root, path-less) must not discard those heads.
  const comments = [
    f("h1", 0),
    f("h2", 10_000, { author: "pr-author" }),
    f("h3", 20_000, { isAck: true }),
    f("h4", 30_000, { path: null }),
    f("h5", 40_000, { isReply: true }),
    f("h2", 700_000),
    f("h3", 710_000),
    f("h4", 720_000),
    f("h5", 730_000),
  ];
  assertEquals(
    reviewedHeads(hist(comments), cutoff).map((h) => h.commit),
    ["h2", "h3", "h4", "h5"],
  );
});
