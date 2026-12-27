// Convergence comment-gate — unit tests for the canonical router (app/convergeGate.ts), the
// suppressed-advisory / ack-marker parsers + review-thread fetch helpers (app/github.ts), the
// pr.converge-gate worker (fail-closed, with injected GitHub readers), and a structural guard over
// the committed convergence-loop BPMN.
//
// The loop used to declare convergence on the agent's self-reported `status = "converged"` with no
// deterministic check that Copilot's comments were addressed. On Magikcraft/nano-bpm#770 a
// suppressed advisory was never applied across 20 rounds, yet the PR converged and auto-merged. The
// fix inserts a deterministic `pr.converge-gate` step on the converged path that blocks convergence
// while any review thread is unresolved OR any suppressed advisory lacks a RESOLVED `nano-ack:`
// thread, escalating to the human `wait-answer` task instead of finalizing.
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assert, assertEquals, assertNotEquals, assertStringIncludes } from "#test-assert";
import { evaluateConvergeGate } from "./convergeGate.ts";
import {
  advisoryStableKey,
  isAckThread,
  parseAckedAdvisories,
  parseReviewOpenFindings,
  reconcileReviewOpenFindings,
  reviewVerdictExcerpt,
  parseReviewThreadsPage,
  parseSuppressedAdvisories,
  pickLatestCopilotReview,
  pickLatestCopilotReviewBody,
  type ReviewThread,
} from "./github.ts";

// ── The canonical router ────────────────────────────────────────────────────

test("evaluateConvergeGate: a clean PR (no unresolved threads, no advisories) converges", () => {
  const r = evaluateConvergeGate({ unresolvedThreadCount: 0, suppressedAdvisories: [], acknowledgedKeys: [] });
  assertEquals(r.convergeBlocked, false);
  assertEquals(r.convergeBlockReason, "");
  assertEquals(r.ackOnly, false);
});

test("evaluateConvergeGate: an unresolved review thread blocks convergence", () => {
  const r = evaluateConvergeGate({ unresolvedThreadCount: 2, suppressedAdvisories: [], acknowledgedKeys: [] });
  assertEquals(r.convergeBlocked, true);
  assertStringIncludes(r.convergeBlockReason, "2 unresolved review threads");
  // An unresolved inline thread needs the round agent's code/reply work — NOT ack-only (#796).
  assertEquals(r.ackOnly, false);
});

test("evaluateConvergeGate: an unacknowledged suppressed advisory blocks convergence", () => {
  const r = evaluateConvergeGate({
    unresolvedThreadCount: 0,
    suppressedAdvisories: [{ key: "spec/a.json#deadbeef", label: "spec/a.json:613" }],
    acknowledgedKeys: [],
  });
  assertEquals(r.convergeBlocked, true);
  assertStringIncludes(r.convergeBlockReason, "spec/a.json:613");
  // Singular noun for exactly one advisory (explicit, not "advisor" + "y/ies" concatenation).
  assertStringIncludes(r.convergeBlockReason, "1 unacknowledged suppressed advisory (");
  // Blocked SOLELY on an unacked advisory → the recoverable, bounded-auto-ack case (#796).
  assertEquals(r.ackOnly, true);
});

test("evaluateConvergeGate: an ACKNOWLEDGED suppressed advisory no longer blocks convergence", () => {
  const r = evaluateConvergeGate({
    unresolvedThreadCount: 0,
    suppressedAdvisories: [{ key: "spec/a.json#deadbeef", label: "spec/a.json:613" }],
    acknowledgedKeys: ["spec/a.json#deadbeef"],
  });
  assertEquals(r.convergeBlocked, false);
});

test("evaluateConvergeGate: a prose-blind legacy `path:line` ack does NOT acknowledge an advisory (no false-OPEN)", () => {
  // A resolved `nano-ack: spec/a.json:613` for a PRIOR advisory would yield only the `path:line`
  // string — never a stable `<path>#<fp>` key. A genuinely new advisory at that same line carries a
  // different stable key, so a bare-line ack can never satisfy it: the gate stays blocked. This is
  // the guard for issue #787's re-review finding — honouring `path:line` let a resolved ack for
  // advisory A silently converge a NEW advisory B re-emitted at the same line.
  const r = evaluateConvergeGate({
    unresolvedThreadCount: 0,
    suppressedAdvisories: [{ key: "spec/a.json#deadbeef", label: "spec/a.json:613" }],
    acknowledgedKeys: ["spec/a.json:613"],
  });
  assertEquals(r.convergeBlocked, true);
  assertStringIncludes(r.convergeBlockReason, "spec/a.json:613");
});

test("evaluateConvergeGate: multiple unacknowledged advisories use the plural noun", () => {
  const r = evaluateConvergeGate({
    unresolvedThreadCount: 0,
    suppressedAdvisories: [
      { key: "x.ts#a", label: "x.ts:10" },
      { key: "y.ts#b", label: "y.ts:20" },
    ],
    acknowledgedKeys: [],
  });
  assertEquals(r.convergeBlocked, true);
  assertStringIncludes(r.convergeBlockReason, "2 unacknowledged suppressed advisories (");
});

test("evaluateConvergeGate: reports both a thread and an advisory when both are outstanding", () => {
  const r = evaluateConvergeGate({
    unresolvedThreadCount: 1,
    suppressedAdvisories: [
      { key: "x.ts#a", label: "x.ts:10" },
      { key: "y.ts#b", label: "y.ts:20" },
    ],
    acknowledgedKeys: ["x.ts#a"],
  });
  assertEquals(r.convergeBlocked, true);
  assertStringIncludes(r.convergeBlockReason, "1 unresolved review thread");
  assertStringIncludes(r.convergeBlockReason, "y.ts:20");
  assert(!r.convergeBlockReason.includes("x.ts:10"), "an acknowledged advisory must not be listed");
  // A mix of an unresolved thread AND an unacked advisory is NOT ack-only — the thread still needs
  // the round agent's code/reply work, so it escalates to a human as before (#796).
  assertEquals(r.ackOnly, false);
});

// ── The parsers (app/github.ts) ─────────────────────────────────────────────

const SAMPLE_REVIEW_BODY = [
  "## Pull Request Overview",
  "Some prose that mentions **not/an/advisory:1** in passing.",
  "",
  "<details>",
  "<summary>Suppressed comments (2)</summary>",
  "",
  "**spec-app/nano-app.schema.json:613**",
  "- The description could be clearer about the loopback default.",
  "",
  "**server/src/main.rs:42**",
  "- Consider narrowing this type.",
  "</details>",
].join("\n");

test("parseSuppressedAdvisories: extracts advisories inside the Suppressed comments block", () => {
  const advisories = parseSuppressedAdvisories(SAMPLE_REVIEW_BODY);
  assertEquals(
    advisories.map((a) => a.label),
    ["spec-app/nano-app.schema.json:613", "server/src/main.rs:42"],
  );
  // The line-stable key is `<path>#<fingerprint>` of the prose; `label` remains the human `path:line`.
  assertEquals(advisories[0].label, "spec-app/nano-app.schema.json:613");
  assertEquals(
    advisories[0].key,
    advisoryStableKey("spec-app/nano-app.schema.json", "The description could be clearer about the loopback default."),
  );
  assert(advisories[0].key.startsWith("spec-app/nano-app.schema.json#"), "stable key is path#fingerprint");
});

test("parseSuppressedAdvisories: returns [] when there is no suppressed block", () => {
  assertEquals(parseSuppressedAdvisories("## Overview\nLooks good, **file.ts:1** is fine."), []);
  assertEquals(parseSuppressedAdvisories(null), []);
  assertEquals(parseSuppressedAdvisories(undefined), []);
});

// An UNRESOLVED ack thread (one the round agent posted but has not resolved yet) must NOT count as
// an unresolved *review* thread: it is a partially-completed acknowledgement the bounded #796
// auto-ack retry can finish, so counting it would flip an otherwise ack-only block off the
// recoverable path and escalate to a human despite there being no substantive open code-review
// thread. `isAckThread` is the single source of truth the converge-gate worker filters on.
test("isAckThread: a thread carrying a nano-ack marker is an ack thread (resolved or not)", () => {
  assert(
    isAckThread({
      isResolved: false,
      path: "a.ts",
      bodies: ["Applied. nano-ack: app/x.ts :: Guard the empty input."],
    }),
  );
  assert(
    isAckThread({ isResolved: true, path: "a.ts", bodies: ["Declined. nano-ack: app/x.ts :: Narrow this type."] }),
  );
});

test("isAckThread: a substantive review thread (no nano-ack marker) is NOT an ack thread", () => {
  assertEquals(isAckThread({ isResolved: false, path: "a.ts", bodies: ["This can NPE on empty input."] }), false);
  assertEquals(isAckThread({ isResolved: false, path: "a.ts", bodies: [] }), false);
});

// FAIL-CLOSED guard #1 — the retired bare `nano-ack: <path>:<line>` form is prose-blind and NOT
// honoured by `parseAckedAdvisories`; classifying it as an ack thread would drop a genuine unresolved
// thread from the count and let the gate finalize with it still open. It must stay counted.
test("isAckThread: a bare `<path>:<line>` marker is NOT a dedicated ack thread (stays counted)", () => {
  assertEquals(
    isAckThread({ isResolved: false, path: "a.ts", bodies: ["Applied. nano-ack: app/x.ts:12"] }),
    false,
  );
});

// FAIL-CLOSED guard #2 — a substantive reviewer thread whose ROOT is the finding, with a later reply
// merely QUOTING a canonical marker, must NOT be classified as an ack thread. Only the thread root is
// inspected, and the root here carries no marker, so the substantive thread stays counted.
test("isAckThread: a substantive thread that only quotes nano-ack in a reply is NOT an ack thread", () => {
  assertEquals(
    isAckThread({
      isResolved: false,
      path: "a.ts",
      bodies: [
        "This can NPE on empty input.",
        "Re: your `nano-ack: app/x.ts :: Guard the empty input.` — that is unrelated to this finding.",
      ],
    }),
    false,
  );
});

// Mirrors the converge-gate worker's split: an unresolved ack thread is classified separately (it
// still BLOCKS but stays ack-only/recoverable), while a substantive unresolved thread escalates.
test("converge gate: an unresolved ack thread does not count as a SUBSTANTIVE thread (stays ack-only)", () => {
  const threads: ReviewThread[] = [
    { isResolved: false, path: "a.ts", bodies: ["Applied. nano-ack: app/x.ts :: Guard the empty input."] },
    { isResolved: true, path: "b.ts", bodies: ["already fixed"] },
  ];
  const unresolved = threads.filter((t) => !t.isResolved);
  const unresolvedAckThreadCount = unresolved.filter((t) => isAckThread(t)).length;
  const unresolvedThreadCount = unresolved.length - unresolvedAckThreadCount;
  assertEquals(unresolvedThreadCount, 0);
  assertEquals(unresolvedAckThreadCount, 1);
  const r = evaluateConvergeGate({
    unresolvedThreadCount,
    unresolvedAckThreadCount,
    suppressedAdvisories: [{ key: "app/x.ts#deadbeef", label: "app/x.ts:12" }],
    acknowledgedKeys: [],
  });
  assertEquals(r.convergeBlocked, true);
  assertEquals(r.ackOnly, true);
});

// FAIL-CLOSED regression (thread 2): an unresolved ack thread with NO outstanding advisory must NOT
// finalize the gate — dropping it entirely (the old `!isAckThread` filter) let the process converge
// with a genuinely-open GitHub thread. It now BLOCKS, classified ack-only (recoverable).
test("converge gate: a lone unresolved ack thread (no advisory) BLOCKS, ack-only (no fail-open finalize)", () => {
  const threads: ReviewThread[] = [
    { isResolved: false, path: "a.ts", bodies: ["Applied. nano-ack: app/x.ts :: Guard the empty input."] },
  ];
  const unresolved = threads.filter((t) => !t.isResolved);
  const unresolvedAckThreadCount = unresolved.filter((t) => isAckThread(t)).length;
  const unresolvedThreadCount = unresolved.length - unresolvedAckThreadCount;
  assertEquals(unresolvedThreadCount, 0);
  assertEquals(unresolvedAckThreadCount, 1);
  const r = evaluateConvergeGate({
    unresolvedThreadCount,
    unresolvedAckThreadCount,
    suppressedAdvisories: [],
    acknowledgedKeys: [],
  });
  assertEquals(r.convergeBlocked, true);
  assertEquals(r.ackOnly, true);
  assertStringIncludes(r.convergeBlockReason, "unresolved acknowledgement thread");
});

// A genuine reviewer thread left open still blocks off the ack-only path (fail-closed intact).
test("converge gate: a substantive unresolved thread still counts (not ack-only)", () => {
  const threads: ReviewThread[] = [
    { isResolved: false, path: "a.ts", bodies: ["This can NPE on empty input."] },
    { isResolved: false, path: "b.ts", bodies: ["Applied. nano-ack: app/x.ts :: Guard the empty input."] },
  ];
  const unresolved = threads.filter((t) => !t.isResolved);
  const unresolvedAckThreadCount = unresolved.filter((t) => isAckThread(t)).length;
  const unresolvedThreadCount = unresolved.length - unresolvedAckThreadCount;
  assertEquals(unresolvedThreadCount, 1);
  assertEquals(unresolvedAckThreadCount, 1);
  const r = evaluateConvergeGate({
    unresolvedThreadCount,
    unresolvedAckThreadCount,
    suppressedAdvisories: [{ key: "app/x.ts#deadbeef", label: "app/x.ts:12" }],
    acknowledgedKeys: [],
  });
  assertEquals(r.convergeBlocked, true);
  assertEquals(r.ackOnly, false);
});

test("parseAckedAdvisories: only RESOLVED threads carrying a nano-ack marker count", () => {
  const threads: ReviewThread[] = [
    {
      isResolved: true,
      path: "a.ts",
      bodies: ["Fixed. nano-ack: spec-app/nano-app.schema.json :: Clarify the loopback default."],
    },
    { isResolved: false, path: "b.ts", bodies: ["nano-ack: server/src/main.rs :: Narrow this type."] }, // open -> ignored
    { isResolved: true, path: "c.ts", bodies: ["unrelated resolved comment"] },
  ];
  const acked = parseAckedAdvisories(threads);
  assertEquals(acked, [advisoryStableKey("spec-app/nano-app.schema.json", "Clarify the loopback default.")]);
});

// A resolved bare `<path>:<line>` ack (the retired legacy form) must NOT count: it carries no
// advisory prose, so it cannot identify WHICH advisory it acknowledged. Honouring it would false-OPEN
// a genuinely new advisory re-emitted at that same line (issue #787's re-review finding).
test("parseAckedAdvisories: a bare legacy `<path>:<line>` marker is NOT honoured (no prose-blind ack)", () => {
  const threads: ReviewThread[] = [
    { isResolved: true, path: "a.ts", bodies: ["Fixed. nano-ack: spec-app/nano-app.schema.json:613"] },
  ];
  assertEquals(parseAckedAdvisories(threads), []);
});

test("parseAckedAdvisories: the new `<path> :: <text>` form yields the line-stable key", () => {
  const threads: ReviewThread[] = [
    { isResolved: true, path: "a.ts", bodies: ["Declined. nano-ack: server/src/main.rs :: Consider narrowing this type."] },
  ];
  const acked = parseAckedAdvisories(threads);
  assertEquals(acked, [advisoryStableKey("server/src/main.rs", "Consider narrowing this type.")]);
});

// A valid GitHub path can contain spaces; the ack form must not reject it (regression for the
// critical review finding — `\S+`/`[^\s]` path groups silently dropped a spaced-path ack, so the
// gate could never observe the acknowledgement and escalated forever).
test("parseAckedAdvisories: a path containing spaces is honoured in the new `<path> :: <text>` form", () => {
  const newForm: ReviewThread[] = [
    { isResolved: true, path: "d.md", bodies: ["Applied. nano-ack: docs/my file.md :: Clarify the loopback default."] },
  ];
  assertEquals(parseAckedAdvisories(newForm), [advisoryStableKey("docs/my file.md", "Clarify the loopback default.")]);
});

// A valid GitHub path can itself contain `::` (e.g. `src/a::b.ts`); the ` :: ` separator must be
// whitespace-delimited so a bare `::` inside the path is not mistaken for the delimiter (regression
// for the suppressed finding: `\s*::\s*` split `src/a::b.ts :: text` at the wrong `::`, mangling the
// path and producing a key that could never match the advisory).
// The `<path> :: <text>` separator is whitespace-delimited, so a path containing a bare `::` is not
// split at the interior `::` (a legacy `<path>:<line>` interior-colon test was retired with the
// prose-blind legacy form).
test("parseAckedAdvisories: a path containing `::` is not split at the interior `::`", () => {
  const threads: ReviewThread[] = [
    { isResolved: true, path: "a.ts", bodies: ["Applied. nano-ack: src/a::b.ts :: Narrow the return type here."] },
  ];
  assertEquals(parseAckedAdvisories(threads), [advisoryStableKey("src/a::b.ts", "Narrow the return type here.")]);
});

// Normalization must preserve word boundaries, punctuation, and Unicode so distinct advisories on
// one path do not alias to the same key (regression for the suppressed findings: deleting every
// separator made `foo-bar`/`foobar` collide and non-ASCII-only prose normalized to an empty key;
// collapsing punctuation-into-space aliased `Use foo() here` with `Use foo here` — a false-OPEN).
test("advisoryStableKey: word boundaries, punctuation and Unicode are preserved (distinct prose -> distinct keys)", () => {
  const p = "app/x.ts";
  assertNotEquals(advisoryStableKey(p, "foo-bar"), advisoryStableKey(p, "foobar"));
  // Two different non-ASCII-only advisories must not both collapse to the empty-string key.
  assertNotEquals(advisoryStableKey(p, "café"), advisoryStableKey(p, "naïve"));
  // Punctuation must NOT collapse into whitespace: prose differing only by punctuation-vs-space
  // stays distinct, so a resolved ack for one cannot silently acknowledge the other (false-OPEN).
  assertNotEquals(advisoryStableKey(p, "Use foo() here"), advisoryStableKey(p, "Use foo here"));
  assertNotEquals(advisoryStableKey(p, "foo/bar"), advisoryStableKey(p, "foo bar"));
  // Only case and whitespace runs are normalized (verbatim copy modulo reflow -> same key).
  assertEquals(advisoryStableKey(p, "Foo  bar,   baz."), advisoryStableKey(p, "foo bar, baz."));
  // NFC (not NFKC): compatibility variants must stay DISTINCT, or acking one false-OPENs the other.
  // Full-width `！` vs ASCII `!` (NFKC would fold them together); ligature `ﬁ` vs `fi`.
  assertNotEquals(advisoryStableKey(p, "Use foo\uFF01"), advisoryStableKey(p, "Use foo!"));
  assertNotEquals(advisoryStableKey(p, "The \uFB01le"), advisoryStableKey(p, "The file"));
  // A precomposed vs decomposed accent IS canonically equivalent (NFC unifies) -> same key.
  assertEquals(advisoryStableKey(p, "caf\u00E9"), advisoryStableKey(p, "cafe\u0301"));
});

// The advisory side strips a leading markdown bullet (Copilot renders suppressed prose as `* …`),
// and the prompt tells the agent to copy that first line VERBATIM — so an ack marker legitimately
// carries the `* ` bullet. Keying must therefore be bullet-insensitive on BOTH sides, else the ack
// key never matches the advisory key and the gate livelocks (fail-CLOSED). Regression for the
// suppressed finding that `parseSuppressedAdvisories` stripped the bullet but the ack path did not.
test("advisoryStableKey: a leading markdown bullet is stripped so bulleted ack text matches", () => {
  const p = "app/x.ts";
  assertEquals(advisoryStableKey(p, "* Consider narrowing this type."), advisoryStableKey(p, "Consider narrowing this type."));
  assertEquals(advisoryStableKey(p, "- Consider narrowing this type."), advisoryStableKey(p, "Consider narrowing this type."));
  // But a leading `-`/`*` with NO trailing whitespace is NOT a bullet: it is preserved, so distinct
  // first-line prose keeps a distinct key (else `-foo` false-acks `foo`). Regression for the finding
  // that the greedy `[-*]\s*` stripped a non-bullet leading punctuation char.
  assertNotEquals(advisoryStableKey(p, "-foo"), advisoryStableKey(p, "foo"));
  assertNotEquals(advisoryStableKey(p, "*foo"), advisoryStableKey(p, "foo"));
});

// End-to-end: an ack whose marker copies Copilot's bulleted first line verbatim acknowledges the
// advisory parsed from that same rendered bullet (the ack key == the parsed advisory key).
test("parseAckedAdvisories: an ack copying the rendered `* ` bullet verbatim matches the advisory key", () => {
  const advisories = parseSuppressedAdvisories(SAMPLE_REVIEW_BODY);
  const bulleted = advisories.map((a) => a.label); // ["…schema.json:613", "…main.rs:42"]
  assert(bulleted.length === 2);
  const threads: ReviewThread[] = [
    {
      isResolved: true,
      path: "a.ts",
      // Verbatim copy of Copilot's rendered first line, bullet included.
      bodies: ["Declined. nano-ack: server/src/main.rs :: - Consider narrowing this type."],
    },
  ];
  const acked = parseAckedAdvisories(threads);
  const mainRs = advisories.find((a) => a.path === "server/src/main.rs");
  assert(mainRs !== undefined);
  assert(acked.includes(mainRs.key), "bulleted verbatim ack resolves to the advisory's stable key");
});

// A collision in the advisory fingerprint would let a NEWER, unacknowledged advisory on the same
// path pass the gate on a resolved ack for a DIFFERENT advisory — a false-OPEN. The former 32-bit
// FNV-1a digest was cheaply collidable; the key now carries a 128-bit (32-hex) SHA-256 slice.
test("advisoryStableKey: digest is a collision-resistant 128-bit (32-hex) SHA-256 slice", () => {
  const p = "app/x.ts";
  const hash = advisoryStableKey(p, "Some advisory prose.").split("#")[1];
  assertEquals(hash.length, 32, "digest is 32 hex chars (128 bits)");
  assert(/^[0-9a-f]{32}$/.test(hash), "digest is lowercase hex");
  // Distinct prose on the same path yields distinct keys (no cheap collision surface).
  assertNotEquals(
    advisoryStableKey(p, "Narrow this return type."),
    advisoryStableKey(p, "Guard against a null argument here."),
  );
});

// ── Issue #787: a DECLINED advisory must not livelock the gate when its line drifts ──────────
//
// A declined advisory is re-emitted by Copilot every round; any unrelated edit shifts its line, so
// Copilot re-anchors it to a new line. Keying the ack on the line-stable prose fingerprint (not
// path:line) keeps a prior-round ack matching the re-emitted advisory across the drift.
test("converge gate #787: a stable-key ack survives a line drift and keeps the advisory acknowledged", () => {
  const proseText = "Consider narrowing this type.";
  // Round 1: Copilot suppressed the advisory at line 360; the agent acked it with the new form.
  const round1Body = [
    "<details>",
    "<summary>Suppressed comments (1)</summary>",
    "",
    "**app/deliveryRunner.ts:360**",
    `- ${proseText}`,
    "</details>",
  ].join("\n");
  // Round 2: an unrelated edit shifted the SAME advisory to line 369; Copilot re-emitted it there.
  const round2Body = round1Body.replace("app/deliveryRunner.ts:360", "app/deliveryRunner.ts:369");
  // The resolved ack thread from round 1 persists (its marker text is line-independent).
  const ackThreads: ReviewThread[] = [
    { isResolved: true, path: "app/deliveryRunner.ts", bodies: [`Declined, false positive. nano-ack: app/deliveryRunner.ts :: ${proseText}`] },
  ];
  const acknowledgedKeys = parseAckedAdvisories(ackThreads);

  const round1 = evaluateConvergeGate({
    unresolvedThreadCount: 0,
    suppressedAdvisories: parseSuppressedAdvisories(round1Body),
    acknowledgedKeys,
  });
  assertEquals(round1.convergeBlocked, false);

  // The drift MUST NOT re-block: the round-1 ack still acknowledges the round-2 re-emission.
  const round2 = evaluateConvergeGate({
    unresolvedThreadCount: 0,
    suppressedAdvisories: parseSuppressedAdvisories(round2Body),
    acknowledgedKeys,
  });
  assertEquals(round2.convergeBlocked, false);
});

test("converge gate #787: a genuinely new, never-acked advisory still blocks (no false-open)", () => {
  const body = [
    "<details>",
    "<summary>Suppressed comments (2)</summary>",
    "",
    "**app/x.ts:10**",
    "- The declined advisory that was acknowledged.",
    "",
    "**app/x.ts:20**", // SAME path, DIFFERENT advisory — never acknowledged.
    "- A brand-new concern that was never triaged.",
    "</details>",
  ].join("\n");
  const ackThreads: ReviewThread[] = [
    { isResolved: true, path: "app/x.ts", bodies: ["Declined. nano-ack: app/x.ts :: The declined advisory that was acknowledged."] },
  ];
  const r = evaluateConvergeGate({
    unresolvedThreadCount: 0,
    suppressedAdvisories: parseSuppressedAdvisories(body),
    acknowledgedKeys: parseAckedAdvisories(ackThreads),
  });
  assertEquals(r.convergeBlocked, true);
  // Only the un-acked advisory on the same path is reported; the acked one is not.
  assertStringIncludes(r.convergeBlockReason, "app/x.ts:20");
  assert(!r.convergeBlockReason.includes("app/x.ts:10"), "the acknowledged advisory must not be listed");
});

test("parseReviewThreadsPage: maps nodes and reports a complete (final) page", () => {
  const page = parseReviewThreadsPage({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ isResolved: false, path: "a.ts", comments: { nodes: [{ body: "please fix" }] } }],
          },
        },
      },
    },
  });
  assertEquals(page, {
    threads: [{ isResolved: false, path: "a.ts", bodies: ["please fix"] }],
    hasNextPage: false,
    endCursor: null,
  });
});

test("parseReviewThreadsPage: a TRUNCATED page reports hasNextPage + its cursor (caller pages on)", () => {
  // >100 threads: the first:100 page cannot see thread 101+, so instead of silently dropping the
  // overflow the mapper surfaces `hasNextPage`/`endCursor` and `fetchReviewThreads` pages to
  // completeness (or fails closed once its bounded page cap is exhausted).
  const page = parseReviewThreadsPage({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: true, endCursor: "CURSOR123" },
            nodes: [{ isResolved: true, path: "a.ts", comments: { nodes: [{ body: "ok" }] } }],
          },
        },
      },
    },
  });
  assertEquals(page, {
    threads: [{ isResolved: true, path: "a.ts", bodies: ["ok"] }],
    hasNextPage: true,
    endCursor: "CURSOR123",
  });
});

test("parseReviewThreadsPage: FAILS CLOSED (null) when the reviewThreads block is MISSING", () => {
  // GraphQL errors, permission issues, or a malformed payload can omit `reviewThreads`. Treating that
  // as "no threads" (empty array) is a fail-OPEN — an unverifiable read must return null so the worker
  // blocks/escalates rather than converging on a read that never happened.
  assertEquals(parseReviewThreadsPage({}), null);
  assertEquals(parseReviewThreadsPage({ data: { repository: { pullRequest: {} } } }), null);
});

test("parseReviewThreadsPage: FAILS CLOSED (null) when the completeness signal is UNREADABLE", () => {
  // A present block whose `pageInfo.hasNextPage` is not a readable boolean is unverifiable — we cannot
  // tell whether more pages exist, so we cannot safely page or map it.
  const page = parseReviewThreadsPage({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: [{ isResolved: true, path: "a.ts", comments: { nodes: [{ body: "ok" }] } }],
          },
        },
      },
    },
  });
  assertEquals(page, null);
});

test("pickLatestCopilotReviewBody: picks the NEWEST Copilot review body (oldest\u2192newest order)", () => {
  const body = pickLatestCopilotReviewBody(
    [
      { user: { login: "human" }, body: "human review" },
      { user: { login: "Copilot" }, body: "old copilot review" },
      { user: { login: "Copilot" }, body: "newest copilot review" },
    ],
    false,
  );
  assertEquals(body, "newest copilot review");
});

test('pickLatestCopilotReviewBody: a complete read with NO Copilot review is verified empty ("")', () => {
  assertEquals(pickLatestCopilotReviewBody([{ user: { login: "human" }, body: "hi" }], false), "");
  assertEquals(pickLatestCopilotReviewBody([], false), "");
});

test("pickLatestCopilotReviewBody: FAILS CLOSED (null) when the reviews read was TRUNCATED", () => {
  // >100 reviews (a long convergence loop): a first-page-only read returns the OLDEST 100 and misses
  // the genuinely newest Copilot review, so an unverifiable (truncated) read must block, never return
  // a stale page's body \u2014 a fail-OPEN on the advisory dimension is the class this gate prevents.
  assertEquals(
    pickLatestCopilotReviewBody(
      [{ user: { login: "Copilot" }, body: "possibly stale" }],
      true,
    ),
    null,
  );
});

// The COMMIT-ID-carrying picker (`pickLatestCopilotReview`) is the ONLY production path that carries
// GitHub's `commit_id` into the stale-review guard (#799); the worker tests inject `{ commitId }`
// directly, so without these the picker's commit_id selection could regress (disabling stale
// detection) while every other test stays green. These lock: the NEWEST Copilot review's commit_id
// (and body) is returned; a no-Copilot-review read is verified `{ body: "", commitId: null }`; a
// truncated read fails closed to `null`.
test("pickLatestCopilotReview: returns the NEWEST Copilot review's body AND commit_id (oldest\u2192newest)", () => {
  const picked = pickLatestCopilotReview(
    [
      { user: { login: "human" }, body: "human review", commit_id: "humansha" },
      { user: { login: "Copilot" }, body: "old copilot review", commit_id: "oldsha" },
      { user: { login: "Copilot" }, body: "newest copilot review", commit_id: "newsha" },
    ],
    false,
  );
  assertEquals(picked, { body: "newest copilot review", commitId: "newsha" });
});

test('pickLatestCopilotReview: a complete read with NO Copilot review is verified { body: "", commitId: null }', () => {
  assertEquals(pickLatestCopilotReview([{ user: { login: "human" }, body: "hi", commit_id: "x" }], false), {
    body: "",
    commitId: null,
  });
  assertEquals(pickLatestCopilotReview([], false), { body: "", commitId: null });
});

test("pickLatestCopilotReview: a Copilot review missing commit_id yields commitId null (not stale)", () => {
  // A review with no commit_id must not fabricate a stale verdict: `isReviewStale` fails safe on a
  // null review commit_id, and this picker must surface that null rather than an empty string.
  assertEquals(pickLatestCopilotReview([{ user: { login: "Copilot" }, body: "b" }], false), {
    body: "b",
    commitId: null,
  });
});

test("pickLatestCopilotReview: FAILS CLOSED (null) when the reviews read was TRUNCATED", () => {
  assertEquals(pickLatestCopilotReview([{ user: { login: "Copilot" }, body: "possibly stale", commit_id: "s" }], true), null);
});

async function makeUnderTest(deps: {
  readThreads: (repo: string, n: number) => Promise<ReviewThread[] | null>;
  readReviewBody: (repo: string, n: number) => Promise<string | null>;
  // The commit SHA the latest Copilot review was submitted against, and the PR's current HEAD SHA
  // (issue #799). Absent ⇒ both null ⇒ never stale (the pre-#799 behaviour every existing test
  // relies on). A stale-review test supplies a `reviewCommitId` that differs from `headSha`.
  reviewCommitId?: string | null;
  headSha?: string | null;
  readComments?: (repo: string, n: number) => Promise<any[] | null>;
  autoAccept?: any;
  carry?: any;
  resolveThread?: (id: string) => Promise<boolean | null>;
}) {
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  return makeHandler({
    resolveThread: deps.resolveThread,
    autoAccept: deps.autoAccept,
    carry: deps.carry,
    readComments: deps.readComments,
    readThreads: deps.readThreads,
    readReview: async (repo, n) => {
      const body = await deps.readReviewBody(repo, n);
      return body === null ? null : { body, commitId: deps.reviewCommitId ?? null };
    },
    readHeadSha: async () => deps.headSha ?? null,
  });
}

test("converge-gate: a clean PR is allowed to converge", async () => {
  const handler = await makeUnderTest({
    readThreads: async () => [{ isResolved: true, path: "a.ts", bodies: ["ok"] }],
    readReviewBody: async () => "## Overview\nNo suppressed block.",
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out, { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false, reviewStale: false, convergeTransient: false, transientRetryRound: 0 });
});

test("converge-gate: an unresolved thread blocks convergence", async () => {
  const handler = await makeUnderTest({
    readThreads: async () => [{ isResolved: false, path: "a.ts", bodies: ["please fix"] }],
    readReviewBody: async () => "",
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.convergeBlocked, true);
  assertStringIncludes(out.convergeBlockReason ?? "", "unresolved review thread");
  // Issue #1701: a routine actionable thread routes to bounded remediation, not a human.
  assertEquals(out.convergeAckOnly, true);
});

test("converge-gate (#1629): a thread the loop already dispositioned is resolved, not blocking", async () => {
  const resolved: string[] = [];
  const handler = await makeUnderTest({
    // Stateful like GitHub: once resolved, the (final verification) re-read reports it resolved.
    readThreads: async () => [
      {
        id: "T1",
        isResolved: resolved.includes("T1"),
        path: "a.ts",
        bodies: ["please fix", "Fixed.\n\n<!-- nano-disposition: closed -->\n<!-- nano-agent -->"],
        lastLogin: "op",
        lastAssociation: "OWNER",
      },
    ],
    readReviewBody: async () => "",
    resolveThread: async (id) => {
      resolved.push(id);
      return true;
    },
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(resolved, ["T1"]);
  assertEquals(out.convergeBlocked, false);
});

test("converge-gate (#1629): a thread with no recorded disposition stays open and blocks", async () => {
  const resolved: string[] = [];
  const handler = await makeUnderTest({
    readThreads: async () => [{ id: "T1", isResolved: false, path: "a.ts", bodies: ["please fix"] }],
    readReviewBody: async () => "",
    resolveThread: async (id) => {
      resolved.push(id);
      return true;
    },
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(resolved, []);
  assertEquals(out.convergeBlocked, true);
});

test("converge-gate: an unacknowledged suppressed advisory blocks convergence", async () => {
  const handler = await makeUnderTest({
    readThreads: async () => [],
    readReviewBody: async () => SAMPLE_REVIEW_BODY,
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.convergeBlocked, true);
  assertStringIncludes(out.convergeBlockReason ?? "", "spec-app/nano-app.schema.json:613");
  // Blocked SOLELY on unacked advisories → ack-only, so the loop auto-acks before a human (#796).
  assertEquals(out.convergeAckOnly, true);
});

test("converge-gate: an acknowledged advisory (resolved ack thread) is allowed", async () => {
  const handler = await makeUnderTest({
    readThreads: async () => [
      {
        isResolved: true,
        path: "spec-app/nano-app.schema.json",
        bodies: [
          "Applied. nano-ack: spec-app/nano-app.schema.json :: The description could be clearer about the loopback default.",
        ],
      },
      {
        isResolved: true,
        path: "server/src/main.rs",
        bodies: ["Declined, false positive. nano-ack: server/src/main.rs :: Consider narrowing this type."],
      },
    ],
    readReviewBody: async () => SAMPLE_REVIEW_BODY,
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out, { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false, reviewStale: false, convergeTransient: false, transientRetryRound: 0 });
});

// WIRING regression guard (through makeHandler, not a local re-implementation of the filter): an
// UNRESOLVED ack thread is classified separately (ack-only), so a block whose only substantive cause
// is unacked advisories stays ack-only. If the worker regressed to counting an unresolved ack thread
// as a SUBSTANTIVE thread, convergeAckOnly would flip to false and this handler-level test would fail.
test("converge-gate: an unresolved ack thread is classified ack-only, not substantive (through the handler)", async () => {
  const handler = await makeUnderTest({
    readThreads: async () => [
      // A partially-completed acknowledgement (posted, not yet resolved) — its root carries the
      // canonical marker, so isAckThread classifies it as an (unresolved) ack thread, not substantive.
      {
        isResolved: false,
        path: "spec-app/nano-app.schema.json",
        bodies: [
          "Applied. nano-ack: spec-app/nano-app.schema.json :: The description could be clearer about the loopback default.",
        ],
      },
    ],
    readReviewBody: async () => SAMPLE_REVIEW_BODY,
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.convergeBlocked, true);
  // No SUBSTANTIVE unresolved thread was counted → the block is ack-only (recoverable).
  assertEquals(out.convergeAckOnly, true);
  assertStringIncludes(out.convergeBlockReason ?? "", "unacknowledged suppressed");
});

// FAIL-CLOSED wiring guard (thread 2, through the handler): a lone UNRESOLVED ack thread with NO
// outstanding advisory must NOT let the gate finalize. The old `!isAckThread` filter dropped it
// entirely (unresolvedThreadCount = 0, no advisory) → convergeBlocked = false → the process could
// converge with a genuinely-open GitHub thread. It must now BLOCK (ack-only, recoverable).
test("converge-gate: a lone unresolved ack thread (no advisory) BLOCKS, ack-only — no fail-open finalize (through the handler)", async () => {
  const handler = await makeUnderTest({
    readThreads: async () => [
      {
        isResolved: false,
        path: "spec-app/nano-app.schema.json",
        bodies: [
          "Applied. nano-ack: spec-app/nano-app.schema.json :: The description could be clearer about the loopback default.",
        ],
      },
    ],
    readReviewBody: async () => "## Overview\nNo suppressed block.",
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.convergeBlocked, true);
  assertEquals(out.convergeAckOnly, true);
  assertStringIncludes(out.convergeBlockReason ?? "", "unresolved acknowledgement thread");
});

test("converge-gate: FAILS CLOSED when the threads read returns null (no transport)", async () => {
  const handler = await makeUnderTest({
    readThreads: async () => null,
    readReviewBody: async () => "",
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.convergeBlocked, true);
  assertStringIncludes(out.convergeBlockReason ?? "", "could not verify");
  // An unverifiable block is NOT ack-only — it must go to a human, never the auto-ack path (#796).
  assertEquals(out.convergeAckOnly, false);
});

test("converge-gate: FAILS CLOSED when the review-body read returns null (no transport)", async () => {
  // A null review body is unverifiable, not "no advisories" — the gate must block, not fail open on
  // the suppressed-advisory dimension while the threads read happened to succeed.
  const handler = await makeUnderTest({
    readThreads: async () => [{ isResolved: true, path: "a.ts", bodies: ["ok"] }],
    readReviewBody: async () => null,
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.convergeBlocked, true);
  assertStringIncludes(out.convergeBlockReason ?? "", "could not verify");
});

test("converge-gate: FAILS CLOSED when a reader throws", async () => {
  const handler = await makeUnderTest({
    readThreads: async () => {
      throw new Error("boom");
    },
    readReviewBody: async () => "",
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.convergeBlocked, true);
  assertStringIncludes(out.convergeBlockReason ?? "", "could not verify");
});

test("converge-gate: a transport failure's error text is surfaced in the block reason (#1123)", async () => {
  const handler = await makeUnderTest({
    readThreads: async () => {
      throw new Error("unknown flag: --slurp");
    },
    readReviewBody: async () => "",
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.convergeBlocked, true);
  assertStringIncludes(out.convergeBlockReason ?? "", "could not verify");
  assertStringIncludes(out.convergeBlockReason ?? "", "unknown flag: --slurp");
});

test("converge-gate: FAILS CLOSED when the target cannot be resolved", async () => {
  const handler = await makeUnderTest({
    readThreads: async () => [],
    readReviewBody: async () => "",
  });
  const out = await handler({ variables: { prKey: "not-a-pr-key" } } as any, {} as any);
  assertEquals(out.convergeBlocked, true);
  assertStringIncludes(out.convergeBlockReason ?? "", "could not verify");
});

test("converge-gate: a non-string prKey does not throw — resolves from repo/prNumber vars", async () => {
  // `parsePr` calls `.trim()`, so a missing/non-string prKey must not reach it: otherwise the job
  // throws and retries instead of running the fail-closed gate. A well-formed job carrying valid
  // repo + prNumber but no prKey must still evaluate normally.
  const handler = await makeUnderTest({
    readThreads: async () => [{ isResolved: true, path: "a.ts", bodies: ["ok"] }],
    readReviewBody: async () => "",
  });
  const out = await handler({ variables: { repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out, { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false, reviewStale: false, convergeTransient: false, transientRetryRound: 0 });
});

test("converge-gate: FAILS CLOSED (no throw) when prKey is non-string and repo/prNumber are absent", async () => {
  const handler = await makeUnderTest({
    readThreads: async () => [],
    readReviewBody: async () => "",
  });
  const out = await handler({ variables: { prKey: 123 } } as any, {} as any);
  assertEquals(out.convergeBlocked, true);
  assertStringIncludes(out.convergeBlockReason ?? "", "could not verify");
});

test("converge-gate: resolves repo/prNumber from the prKey when the vars are absent", async () => {
  let seen: [string, number] | null = null;
  const handler = await makeUnderTest({
    readThreads: async (repo, n) => {
      seen = [repo, n];
      return [];
    },
    readReviewBody: async () => "",
  });
  await handler({ variables: { prKey: "o/r#7" } } as any, {} as any);
  assertEquals(seen, ["o/r", 7]);
});

// ── Stale-review guard (issue #799) ──────────────────────────────────────────
// FM2: when the PR HEAD has advanced past the commit the latest Copilot review was submitted
// against, that review is stale — its suppressed advisories may already be fixed in code. The gate
// must NOT block/escalate on it; it must signal `reviewStale` so the loop re-solicits a fresh
// review of the current HEAD. FM1 (an applied-but-unacked advisory re-escalating forever) is
// structurally cured by this: once the fixing commit lands, the review that still lists the
// advisory is stale, so the gate re-solicits instead of re-blocking.

test("converge-gate #799: a STALE review (commit_id predates HEAD) does not block — signals reviewStale", async () => {
  // The review still lists an unacked suppressed advisory (would block if evaluated), but it was
  // submitted against an OLD commit — the agent has since pushed a fix. The gate must re-solicit,
  // not escalate.
  const handler = await makeUnderTest({
    readThreads: async () => [],
    readReviewBody: async () => SAMPLE_REVIEW_BODY,
    reviewCommitId: "oldsha1111111111111111111111111111111111",
    headSha: "newsha2222222222222222222222222222222222",
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.convergeBlocked, false);
  assertEquals(out.reviewStale, true);
  // The gate stamps the review-wait cutoff (the time of ITS review read) so a head-current review
  // landing in the read→park window still satisfies the wait (issue #923 review).
  assertEquals(typeof out.reviewWaitCutoff, "string");
});

test("converge-gate #799: a HEAD-CURRENT review still blocks on an unacked advisory (control)", async () => {
  // Same unacked advisory, but the review's commit_id MATCHES HEAD — it is fresh, so the ordinary
  // gate runs and blocks. Proves the stale guard does not swallow a genuine block.
  const handler = await makeUnderTest({
    readThreads: async () => [],
    readReviewBody: async () => SAMPLE_REVIEW_BODY,
    reviewCommitId: "samesha33333333333333333333333333333333",
    headSha: "samesha33333333333333333333333333333333",
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.convergeBlocked, true);
  assertEquals(out.reviewStale, false);
  assertStringIncludes(out.convergeBlockReason ?? "", "spec-app/nano-app.schema.json:613");
});

test("converge-gate #799/#923: a review commit_id GitHub did not carry is treated as MISSING — re-solicits (no fail-open)", async () => {
  // #799's fail-safe ("a null review commit_id is not stale") was written for a gate that only
  // handled a review that EXISTS. #923 closes the class: a null commit_id is ambiguous between "no
  // review at all" and "a review GitHub carried no commit_id for", and the gate cannot distinguish
  // them — converging on either is converging without a verifiable head-current verdict (the
  // #1443 fail-open). With a readable head the gate now signals reviewStale for BOTH, so the
  // poller re-solicits a review whose commit_id IS carried, un-wedging the loop. The head-side
  // fail-safe is unchanged: an unreadable head still evaluates normally (see the #923 test below).
  const handler = await makeUnderTest({
    readThreads: async () => [],
    readReviewBody: async () => SAMPLE_REVIEW_BODY,
    reviewCommitId: null,
    headSha: "newsha2222222222222222222222222222222222",
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.convergeBlocked, false);
  assertEquals(out.reviewStale, true);
  // The gate stamps the review-wait cutoff (the time of ITS review read) so a head-current review
  // landing in the read→park window still satisfies the wait (issue #923 review).
  assertEquals(typeof out.reviewWaitCutoff, "string");
});

// ── Fail closed on "no review exists" (issue #923 §1) ────────────────────────
// The gate used to treat `{ body: "", commitId: null }` — a VERIFIED "no Copilot review on this
// PR" — as "a verified clean review": zero threads + zero advisories → not blocked → merged with
// ZERO reviews (nano-bpm#1443). Convergence requires a HEAD-CURRENT reviewer verdict, so a missing
// review must signal `reviewStale` and route to the review wait (the poller solicits a review of
// the head), exactly like a stale one.

test("converge-gate #923: NO Copilot review at all signals reviewStale (never converges unreviewed)", async () => {
  // `readReview` returns `{ body: "", commitId: null }` (verified: no Copilot review) and the head
  // read succeeds. The old gate fell through as the most permissive case and converged.
  const handler = await makeUnderTest({
    readThreads: async () => [],
    readReviewBody: async () => "",
    reviewCommitId: null,
    headSha: "headsha4444444444444444444444444444444444",
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.convergeBlocked, false);
  assertEquals(out.reviewStale, true);
  // The gate stamps the review-wait cutoff (the time of ITS review read) so a head-current review
  // landing in the read→park window still satisfies the wait (issue #923 review).
  assertEquals(typeof out.reviewWaitCutoff, "string");
});

test("converge-gate #923: a review GitHub carried no commit_id for is ALSO treated as missing (fail closed)", async () => {
  // A null commit_id is ambiguous — "no review" vs "a review with no commit_id" — and the gate
  // cannot distinguish them, so BOTH must take the re-solicit path. Converging on an unverifiable
  // verdict is the fail-open this issue closes; the re-solicit produces a review whose commit_id
  // IS carried, un-wedging the loop.
  const handler = await makeUnderTest({
    readThreads: async () => [],
    readReviewBody: async () => "## Overview\nNo suppressed block.",
    reviewCommitId: null,
    headSha: "headsha4444444444444444444444444444444444",
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.reviewStale, true);
  assertEquals(out.convergeBlocked, false);
});

test("converge-gate #923: a missing review with an UNREADABLE head still fails safe (no fabricated re-solicit)", async () => {
  // Without the head we cannot prove anything — the gate keeps `isReviewStale`'s fail-safe and
  // falls through to the ordinary evaluation (here: a clean empty review converges). A transport
  // hiccup must never strand the loop re-soliciting forever; the review-wait timeout is the
  // backstop.
  const handler = await makeUnderTest({
    readThreads: async () => [],
    readReviewBody: async () => "",
    reviewCommitId: null,
    headSha: null,
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out, { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false, reviewStale: false, convergeTransient: false, transientRetryRound: 0 });
});

// ── NON-GATING shadow persistence wiring (issue #811, through the handler) ────
// The pure `recordConvergeShadow` path is unit-tested in convergeShadow.test.ts; these guard the
// WORKER wiring the existing handler tests skip (they pass `{}` as the app, so `app?.data` is
// falsy and the shadow branch never runs). They assert the handler (a) passes the real gate
// input/result to a persisting datasource, and (b) leaves the returned verdict unchanged when the
// datasource THROWS — the "a shadow failure never perturbs the gate" guarantee.

function makeShadowApp(onInsert: (row: Record<string, unknown>) => void) {
  return {
    data: {
      table() {
        return {
          async insert(row: Record<string, unknown>) {
            onInsert(row);
          },
        };
      },
    },
  };
}

test("converge-gate #811: the handler persists a shadow row carrying the real gate verdict", async () => {
  const handler = await makeUnderTest({
    readThreads: async () => [{ isResolved: true, path: "a.ts", bodies: ["ok"] }],
    readReviewBody: async () => "## Overview\nNo suppressed block.",
  });
  const rows: Record<string, unknown>[] = [];
  const out = await handler(
    { variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1, round: 3 } } as any,
    makeShadowApp((r) => rows.push(r)) as any,
  );
  // Verdict unchanged (clean PR converges) …
  assertEquals(out.convergeBlocked, false);
  assertEquals(out.convergeBlockReason, "");
  assertEquals(out.convergeAckOnly, false);
  assertEquals(out.reviewStale, false);
  // The write is deferred off the gate's path: nothing is persisted when the verdict returns …
  assertEquals(rows.length, 0);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // … then exactly one shadow row is written, carrying the gate's own verdict as ground truth.
  assertEquals(rows.length, 1);
  assertEquals(rows[0].pr_key, "o/r#1");
  assertEquals(rows[0].ground_truth, "converged");
  assertEquals(rows[0].round_no, 3);
});

test("converge-gate #811: a NEVER-SETTLING shadow write does not hold the gate open", async () => {
  // The shadow write is best-effort AND non-gating, so it must never be on the gate's critical path.
  // A locked/stalled SQLite write manifests as a promise that never settles (it does not reject, so
  // recordConvergeShadow's own try/catch cannot rescue it). If the handler AWAITED it, this test
  // would hang until the runner's timeout. Fire-and-forget dispatch means the handler returns on the
  // gate's own clock regardless.
  const handler = await makeUnderTest({
    readThreads: async () => [{ isResolved: true, path: "a.ts", bodies: ["ok"] }],
    readReviewBody: async () => "## Overview\nNo suppressed block.",
  });
  const stallingApp = {
    data: {
      table() {
        return {
          insert() {
            return new Promise<void>(() => {}); // never settles
          },
        };
      },
    },
  };
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, stallingApp as any);
  assertEquals(out.convergeBlocked, false);
  assertEquals(out.convergeBlockReason, "");
  assertEquals(out.convergeAckOnly, false);
  assertEquals(out.reviewStale, false);
});

test("converge-gate #811: a THROWING shadow datasource leaves the gate verdict unchanged", async () => {
  // An unresolved thread blocks; the shadow insert throws. The block verdict must survive intact —
  // the shadow pass is best-effort and can never turn a block into an error or a converge.
  const handler = await makeUnderTest({
    readThreads: async () => [{ isResolved: false, path: "a.ts", bodies: ["please fix"] }],
    readReviewBody: async () => "",
  });
  const throwingApp = {
    data: {
      table() {
        return {
          async insert() {
            throw new Error("datasource unavailable");
          },
        };
      },
    },
  };
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, throwingApp as any);
  assertEquals(out.convergeBlocked, true);
  assertStringIncludes(out.convergeBlockReason ?? "", "unresolved review thread");
  // Issue #1701: a routine actionable thread routes to bounded remediation, not a human.
  assertEquals(out.convergeAckOnly, true);
  assertEquals(out.reviewStale, false);
});

// ── Structural guard over the committed BPMN (no engine) ─────────────────────

const bpmn = readFileSync("resources/processes/convergence-loop.bpmn", "utf8");
const flat = bpmn.replace(/\s+/g, " ");

function flowElement(id: string): string | null {
  const re = new RegExp(
    `<bpmn:sequenceFlow\\b[^>]*?\\bid="${id}"[^>]*?(?:/>|>(?:(?!<bpmn:sequenceFlow\\b).)*?</bpmn:sequenceFlow>)`,
  );
  const m = flat.match(re);
  return m ? m[0] : null;
}

test("the converged status arm routes through the check-converge gate, not straight to finalize", () => {
  const f = flowElement("f_converged");
  assert(f, "f_converged flow missing");
  assertStringIncludes(f, 'sourceRef="gw-status"');
  assertStringIncludes(f, 'targetRef="check-converge"');
  assertStringIncludes(f, 'status = "converged"');
});

test("check-converge runs the deterministic converge-gate job and feeds gw-converge-gate", () => {
  const f = flowElement("f_toConvergeGate");
  assert(f, "f_toConvergeGate flow missing");
  assertStringIncludes(f, 'sourceRef="check-converge"');
  assertStringIncludes(f, 'targetRef="gw-converge-gate"');
  assertStringIncludes(flat, 'type="pr.converge-gate"');
});

test("gw-converge-gate blocks on an explicit convergeBlocked = true condition", () => {
  const f = flowElement("f_convergeBlocked");
  assert(f, "f_convergeBlocked flow missing");
  // A block now routes to the bounded auto-ack gateway first (#796), not straight to the human.
  assertStringIncludes(f, 'targetRef="gw-ack-retry"');
  assertStringIncludes(f, "convergeBlocked = true");
});

// ── Bounded agent auto-ack before human escalation (#796) ────────────────────
// A converge-gate block whose SOLE cause is unacked suppressed advisories is recoverable by
// re-dispatching the review-round agent to post the missing acks. gw-ack-retry sends such an
// ack-only block back into review-round (bounded by ackRetryMax), and only a non-ack-only block
// (an unresolved inline thread) or an exhausted budget escalates to the human wait-answer.

test("gw-ack-retry routes an ack-only block (within budget) back into the review-round agent", () => {
  const gw = flat.match(/<bpmn:exclusiveGateway\b[^>]*\bid="gw-ack-retry"[^>]*>/);
  assert(gw, "gw-ack-retry gateway missing");
  assertStringIncludes(gw[0], 'default="f_ackEscalate"');
  const retry = flowElement("f_ackRetry");
  assert(retry, "f_ackRetry flow missing");
  assertStringIncludes(retry, 'sourceRef="gw-ack-retry"');
  // The re-entry rejoins the loop at `capture-head` (the loop head that captures the round-entry
  // head, #786) which then flows straight into `review-round` — so the ack-only block re-dispatches
  // the review-round agent, freshly baselined.
  assertStringIncludes(retry, 'targetRef="capture-head"');
  assertStringIncludes(retry, "convergeAckOnly = true");
  // Bounded: re-dispatch only while the ack-retry budget is not exhausted.
  assert(/ackRetryRound &lt;= ackRetryMax|ackRetryRound <= ackRetryMax/.test(retry), "f_ackRetry must be budget-bounded");
});

test("gw-ack-retry default arm escalates to the human (threads or exhausted budget)", () => {
  const esc = flowElement("f_ackEscalate");
  assert(esc, "f_ackEscalate flow missing");
  assertStringIncludes(esc, 'sourceRef="gw-ack-retry"');
  assertStringIncludes(esc, 'targetRef="persist-escalation-blockedcomments"');
  assert(!/conditionExpression/.test(esc), "the escalate arm is the default — no conditionExpression");
});

test("capture-head accepts the ack-retry re-entry flow", () => {
  const task = flat.match(/<bpmn:serviceTask\b[^>]*\bid="capture-head"[^>]*>.*?<\/bpmn:serviceTask>/);
  assert(task, "capture-head task missing");
  assertStringIncludes(task[0], "<bpmn:incoming>f_ackRetry</bpmn:incoming>");
});

test("check-converge advances the ack-retry counter only on an ack-only block (bounded)", () => {
  const task = flat.match(/<bpmn:serviceTask\b[^>]*\bid="check-converge"[^>]*>.*?<\/bpmn:serviceTask>/);
  assert(task, "check-converge task missing");
  assertStringIncludes(
    task[0],
    "if convergeBlocked = true and convergeAckOnly = true then ackRetryRound + 1 else ackRetryRound",
  );
});

test("PrConvergeGateOut carries the convergeAckOnly signal for the auto-ack router", () => {
  const shape = flat.match(/<nano:shape\b[^>]*\bid="PrConvergeGateOut"[^>]*>.*?<\/nano:shape>/);
  assert(shape, "PrConvergeGateOut envelope missing");
  assertStringIncludes(shape[0], 'name="convergeAckOnly"');
});

test("gw-converge-gate routes a STALE review back to persist-round (re-solicit), not to escalation (#799)", () => {
  const f = flowElement("f_convergeStale");
  assert(f, "f_convergeStale flow missing");
  assertStringIncludes(f, 'sourceRef="gw-converge-gate"');
  // A stale review re-enters the round loop via gw-adv-due → persist-round → check-progress, which
  // parks waiting_review (the single writer) and the poller re-solicits a fresh review. Issue #846
  // review: it passes the canonical adversarial gate first, so a round-1 converged-without-review
  // first push is hardened before the park promotes its draft; later stale rounds skip the pass
  // (f_advSkip → persist-round).
  assertStringIncludes(f, 'targetRef="gw-adv-due"');
  assertStringIncludes(f, "reviewStale = true");
  const gw = flat.match(/<bpmn:exclusiveGateway\b[^>]*\bid="gw-adv-due"[^>]*>.*?<\/bpmn:exclusiveGateway>/);
  assert(gw, "gw-adv-due missing");
  assertStringIncludes(gw[0], "<bpmn:incoming>f_convergeStale</bpmn:incoming>");
  assertStringIncludes(flowElement("f_advDue") ?? "", "(reviewStale != true or round = 1)");
  assertStringIncludes(flowElement("f_advSkip") ?? "", 'targetRef="persist-round"');
  // The gate's output envelope must declare reviewStale for the FEEL condition to read it.
  assertStringIncludes(flat, 'id="PrConvergeGateOut"');
  assert(
    /<nano:shape\b[^>]*\bid="PrConvergeGateOut"[^>]*>.*?name="reviewStale".*?<\/nano:shape>/.test(flat),
    "PrConvergeGateOut must declare reviewStale",
  );
});

test("the round cap does NOT escalate a stale-retry round — f_guardMax is gated on reviewStale != true (#799)", () => {
  // A stale review re-enters persist-round → check-progress → gw-guard. On the FINAL configured round
  // the cap would escalate a human instead of soliciting a fresh review — but a stale review is not a
  // failure to converge, it is a review of obsolete code. The round cap must therefore bypass the
  // stale-retry path (the review-wait timeout remains the backstop against an indefinitely stalled
  // re-solicitation).
  const f = flowElement("f_guardMax");
  assert(f, "f_guardMax flow missing");
  assertStringIncludes(f, "maxRounds and reviewStale != true");
});

test("persist-round records a stale re-entry as 'review-stale', not the agent's self-report (#923 §4)", () => {
  // Round accounting must reflect whether a reviewer verdict was obtained: a round that re-enters
  // persist-round via f_convergeStale (no head-current review existed, or it predated the head)
  // never received a verdict, so recording the agent's self-reported status ("converged") would
  // tell the operator a review round happened that never did (/status showed nano-bpm#1443 as
  // "round 2" with zero reviews). The stale re-entry maps `status` from `reviewStale` so the
  // durable round history reads `review-stale`.
  const task = flat.match(/<bpmn:serviceTask\b[^>]*\bid="persist-round"[^>]*>.*?<\/bpmn:serviceTask>/);
  assert(task, "persist-round task missing");
  assertStringIncludes(task[0], 'target="status"');
  assertStringIncludes(task[0], "reviewStale");
  assertStringIncludes(task[0], "review-stale");
});

test("wait-review clears reviewStale when a fresh review lands, so the marker can't leak into a later round (#799)", () => {
  // reviewStale is written ONLY by the converge-gate; once a fresh review arrives it is no longer
  // known-stale, so wait-review resets it to false alongside the round increment. Without this reset
  // a stale marker would persist and disable the round cap for a subsequent addressed round.
  const wr = flat.match(/<bpmn:intermediateCatchEvent\b[^>]*\bid="wait-review"[^>]*>.*?<\/bpmn:intermediateCatchEvent>/);
  assert(wr, "wait-review catch event missing");
  // Issue #1876: the review wait at the round cap does not advance the round (the cap limits fix rounds).
  assertStringIncludes(wr[0], '<zeebe:output source="=if round &#62;= maxRounds then round else round + 1" target="round" />');
  assertStringIncludes(wr[0], '<zeebe:output source="=false" target="reviewStale" />');
});

test("record-answer clears reviewStale so a human-resumed round after a review-stall timeout is re-capped (#799)", () => {
  // reviewStale is cleared on the wait-review MESSAGE arm, but the review-wait TIMER arm bypasses it:
  // wait-review-timeout → persist-review-stalled → wait-answer → record-answer → capture-head. A
  // stale-retry round that times out and is resumed by a human therefore re-enters the loop still
  // carrying reviewStale = true, which — via `f_guardMax`'s `reviewStale != true` guard — would keep
  // the round cap disabled for that (and every subsequent) human-directed addressed round. Once a
  // human is answering escalations the automated stale-retry is over, so record-answer must reset the
  // marker; a genuinely-still-stale next review re-sets it at the converge-gate.
  const task = flat.match(/<bpmn:serviceTask\b[^>]*\bid="record-answer"[^>]*>.*?<\/bpmn:serviceTask>/);
  assert(task, "record-answer task missing");
  assertStringIncludes(task[0], '<zeebe:output source="=false" target="reviewStale" />');
});

test("gw-converge-gate default arm routes to the scope classifier (not straight to finalize)", () => {
  const gw = flat.match(/<bpmn:exclusiveGateway\b[^>]*\bid="gw-converge-gate"[^>]*>/);
  assert(gw, "gw-converge-gate gateway missing");
  assertStringIncludes(gw[0], 'default="f_convergeOk"');
  const ok = flowElement("f_convergeOk");
  assert(ok, "f_convergeOk flow missing");
  // #1794 review: first rebuild the scope rulings from live adjudications, then (#1023) the
  // pre-dispatch PR-liveness gate, whose open/default arm reaches the classifier.
  assertStringIncludes(ok, 'targetRef="scope-rulings"');
  const rebuild = flowElement("f_toLivenessScope");
  assert(rebuild, "f_toLivenessScope flow missing");
  assertStringIncludes(rebuild, 'sourceRef="scope-rulings"');
  assertStringIncludes(rebuild, 'targetRef="liveness-scope"');
  assert(!/conditionExpression/.test(ok), "the default arm must carry no conditionExpression");
  const live = flowElement("f_scopeLive");
  assert(live, "f_scopeLive flow missing");
  assertStringIncludes(live, 'targetRef="classify-scope"');
});

test("#1794: every path into classify-scope passes through the live scope-rulings rebuild", () => {
  // classify-scope and liveness-scope each have exactly one inbound flow, and liveness-scope's is
  // from scope-rulings — so no route can reach the classifier with a stale ruling ledger.
  const inbound = (id: string) => [...flat.matchAll(new RegExp(`<bpmn:sequenceFlow\\b[^>]*\\btargetRef="${id}"`, "g"))].map((m) => m[0]);
  const cls = inbound("classify-scope");
  assertEquals(cls.length, 1);
  assertStringIncludes(cls[0] ?? "", 'sourceRef="gw-scope-live"');
  assertEquals(inbound("gw-scope-live").length, 1);
  assertStringIncludes(inbound("gw-scope-live")[0] ?? "", 'sourceRef="liveness-scope"');
  const live = inbound("liveness-scope");
  assertEquals(live.length, 1);
  assertStringIncludes(live[0] ?? "", 'sourceRef="scope-rulings"');
});

// ── The scope classifier (agent task) replaces the deterministic scope regex ──

test("classify-scope is an agent task servicing senior:scope-classify with a linked prompt", () => {
  const task = flat.match(/<bpmn:serviceTask\b[^>]*\bid="classify-scope"[^>]*>.*?<\/bpmn:serviceTask>/);
  assert(task, "classify-scope service task missing");
  assertStringIncludes(task[0], 'type="senior:scope-classify"');
  assertStringIncludes(task[0], 'resourceId="prompts/scope-classify.md"');
  assertStringIncludes(task[0], 'linkName="prompt"');
  // After honouring (or ignoring) the human's scope answer, it clears the one-shot
  // scopeAnswer so a later round does not re-honour a stale decision.
  assertStringIncludes(task[0], 'source="=null" target="scopeAnswer"');
});

// ── The scope-answer plumbing (#395 loop-defect fix) ─────────────────────────
// review-round clears `answer` on every round, so a human's scope answer cannot reach
// the downstream classify-scope via `answer`. A dedicated `scopeAnswer` variable, gated
// by a `scopePending` marker, carries the decision across the review round without being
// confused with answers to other escalation kinds.

test("PrScopeClassifyIn feeds the classifier the surviving scopeAnswer, not the cleared answer", () => {
  const shape = flat.match(/<nano:shape\b[^>]*\bid="PrScopeClassifyIn"[^>]*>.*?<\/nano:shape>/);
  assert(shape, "PrScopeClassifyIn envelope missing");
  assertStringIncludes(shape[0], 'name="scopeAnswer"');
  assert(!/name="answer"/.test(shape[0]), "classifier must read scopeAnswer, not the shared answer");
});

test("PrScopeClassifyOut.scopeBlockReason is required (always emitted, empty when not blocked)", () => {
  const shape = flat.match(/<nano:shape\b[^>]*\bid="PrScopeClassifyOut"[^>]*>.*?<\/nano:shape>/);
  assert(shape, "PrScopeClassifyOut envelope missing");
  assert(
    /name="scopeBlockReason"(?![^>]*optional)/.test(shape[0]),
    "scopeBlockReason must not be optional — the wire contract requires it always present",
  );
});

test("persist-escalation-scope marks the open escalation as scope-kind (scopePending = true)", () => {
  const task = flat.match(/<bpmn:serviceTask\b[^>]*\bid="persist-escalation-scope"[^>]*>.*?<\/bpmn:serviceTask>/);
  assert(task, "persist-escalation-scope task missing");
  assertStringIncludes(task[0], 'source="=true" target="scopePending"');
});

test("record-answer captures a scope answer into scopeAnswer only while scopePending", () => {
  const task = flat.match(/<bpmn:serviceTask\b[^>]*\bid="record-answer"[^>]*>.*?<\/bpmn:serviceTask>/);
  assert(task, "record-answer task missing");
  // Capture is gated on scopePending so an answer to a *different* escalation is not
  // mis-read as a scope override; otherwise scopeAnswer is preserved.
  assertStringIncludes(
    task[0],
    'source="=(if scopePending = true then answer + (if is defined(question) and question != null then',
  );
  // The answered ruling keeps the question it decided (affected issue + material), issue #1704.
  assertStringIncludes(task[0], '+ question else &#34;&#34;) else scopeAnswer)" target="scopeAnswer"');
});

test("review-round resets the scopePending marker after record-answer has consumed it", () => {
  const task = flat.match(/<bpmn:serviceTask\b[^>]*\bid="review-round"[^>]*>.*?<\/bpmn:serviceTask>/);
  assert(task, "review-round task missing");
  assertStringIncludes(task[0], 'source="=false" target="scopePending"');
});

test("classify-scope feeds gw-scope-gate, which blocks on scopeBlocked = true", () => {
  const toGate = flowElement("f_toScopeGate");
  assert(toGate, "f_toScopeGate flow missing");
  assertStringIncludes(toGate, 'sourceRef="classify-scope"');
  assertStringIncludes(toGate, 'targetRef="gw-scope-gate"');
  const blocked = flowElement("f_scopeBlocked");
  assert(blocked, "f_scopeBlocked flow missing");
  assertStringIncludes(blocked, 'targetRef="persist-escalation-scope"');
  assertStringIncludes(blocked, "scopeBlocked = true");
});

test("gw-scope-gate default arm continues to the optional merge approval, whose default finalizes", () => {
  const gw = flat.match(/<bpmn:exclusiveGateway\b[^>]*\bid="gw-scope-gate"[^>]*>/);
  assert(gw, "gw-scope-gate gateway missing");
  assertStringIncludes(gw[0], 'default="f_scopeOk"');
  const ok = flowElement("f_scopeOk");
  assert(ok, "f_scopeOk flow missing");
  assertStringIncludes(ok, 'targetRef="gw-approval"');
  assert(!/conditionExpression/.test(ok), "the default arm must carry no conditionExpression");
  // Issue #826: without `humanApproval` the approval gateway's default arm finalizes as before.
  const approval = flat.match(/<bpmn:exclusiveGateway\b[^>]*\bid="gw-approval"[^>]*>/);
  assert(approval, "gw-approval gateway missing");
  assertStringIncludes(approval[0], 'default="f_noApproval"');
  const noApproval = flowElement("f_noApproval");
  assert(noApproval, "f_noApproval flow missing");
  // Issue #1821: the default arm finalizes through the commit-time scope-ruling re-check.
  assertStringIncludes(noApproval, 'targetRef="recheck-scope-rulings"');
  const unchanged = flowElement("f_rulingsUnchanged");
  assert(unchanged, "f_rulingsUnchanged flow missing");
  assertStringIncludes(unchanged, 'targetRef="persist-converged"');
});

test("#1821: every path into persist-converged passes through the scope-ruling re-check; a change re-runs the rebuild", () => {
  const persist = flat.match(/<bpmn:serviceTask\b[^>]*\bid="persist-converged"[\s\S]*?<\/bpmn:serviceTask>/);
  assert(persist, "persist-converged missing");
  assertEquals((persist[0].match(/<bpmn:incoming>/g) ?? []).length, 1);
  assertStringIncludes(persist[0], "<bpmn:incoming>f_rulingsUnchanged</bpmn:incoming>");
  assertStringIncludes(flowElement("f_approve") ?? "", 'targetRef="recheck-scope-rulings"');
  const changed = flowElement("f_rulingsChanged") ?? "";
  assertStringIncludes(changed, 'targetRef="scope-rulings"');
  assertStringIncludes(changed, "scopeRulingsChanged = true");
});

test("the scope escalation routes through gw-escalated with the classifier's specific reason", () => {
  const f = flowElement("f_scopeEscGate");
  assert(f, "f_scopeEscGate flow missing");
  assertStringIncludes(f, 'sourceRef="persist-escalation-scope"');
  assertStringIncludes(f, 'targetRef="gw-escalated"');
  const task = flat.match(/<bpmn:serviceTask\b[^>]*\bid="persist-escalation-scope"[^>]*>.*?<\/bpmn:serviceTask>/);
  assert(task, "persist-escalation-scope task missing");
  assertStringIncludes(task[0], 'type="pr.persist-escalation"');
  assertStringIncludes(task[0], 'target="question"');
  // The human sees the classifier's specific finding, not a generic boilerplate reason.
  assertStringIncludes(task[0], "scopeBlockReason");
});

test("the blocked-comments escalation routes through gw-escalated toward an answerable wait-answer", () => {
  // #333: previously this flowed UNCONDITIONALLY into wait-answer, so a blank convergeBlockReason
  // (the question is mapped from that OPTIONAL variable) opened no escalation yet still parked a
  // dead wait with a null question. It now routes through gw-escalated, which parks wait-answer
  // only on a real escalation and otherwise re-enters the loop.
  const f = flowElement("f_blockedGate");
  assert(f, "f_blockedGate flow missing");
  assertStringIncludes(f, 'sourceRef="persist-escalation-blockedcomments"');
  assertStringIncludes(f, 'targetRef="gw-escalated"');
  const task = flat.match(
    /<bpmn:serviceTask\b[^>]*\bid="persist-escalation-blockedcomments"[^>]*>.*?<\/bpmn:serviceTask>/,
  );
  assert(task, "persist-escalation-blockedcomments task missing");
  assertStringIncludes(task[0], 'type="pr.persist-escalation"');
  assertStringIncludes(task[0], 'target="status"');
  assertStringIncludes(task[0], 'target="question"');
  assertStringIncludes(task[0], 'target="recordRound"');
  // The human sees the gate's own reason (the unresolved threads / unacknowledged advisories).
  assertStringIncludes(task[0], "convergeBlockReason");
});

// ── Copilot ccr-overview-v2 review format (issue #835) ──────────────────────
// The v2 overview has no "Suppressed comments" block; findings without an inline thread live only in
// the "What changed" file table as `… (<severity>, N vote[s])` clauses. Paths carry zero-width spaces.
const V2_REVIEW_BODY = [
  "<!-- ccr-overview-v2 -->",
  "",
  "## Copilot review overview",
  "",
  "<details open>",
  "<summary><strong>Open (1)</strong></summary>",
  "",
  "- [Replace HEAD with a valid bootstrap commit SHA](#discussion_r1) · New",
  "</details>",
  "",
  "<details>",
  "<summary><strong>What changed in this PR</strong></summary>",
  "",
  "| File | Summary and final review notes |",
  "|---|---|",
  "| `skills/\u200bcamunda-forms/\u200bportability.json` | Adds dependency requirements. |",
  "| `skills/\u200bcamunda-job-workers/\u200bportability.json` | Adds dependency requirements; Camunda version conflicts with the documented Node fallback (moderate, 1 vote), and Java/TypeScript runtime paths are missing (moderate, 1 vote). |",
  "| `release-please-config.json` | Configures automated releases; `bootstrap-sha` must be removed or replaced with a full base commit SHA (moderate, 3 votes). |",
  "</details>",
].join("\n");

test("parseSuppressedAdvisories: ccr-overview-v2 table findings are gated advisories (#835)", () => {
  const advisories = parseSuppressedAdvisories(V2_REVIEW_BODY);
  assertEquals(
    advisories.map((a) => [a.path, a.text]),
    [
      [
        "skills/camunda-job-workers/portability.json",
        "Adds dependency requirements; Camunda version conflicts with the documented Node fallback",
      ],
      ["skills/camunda-job-workers/portability.json", "Java/TypeScript runtime paths are missing"],
      [
        "release-please-config.json",
        "Configures automated releases; `bootstrap-sha` must be removed or replaced with a full base commit SHA",
      ],
    ],
  );
  // Keyed on path + prose (vote count excluded, so a re-vote next round keeps the same key).
  assertEquals(
    advisories[1].key,
    advisoryStableKey("skills/camunda-job-workers/portability.json", "Java/TypeScript runtime paths are missing"),
  );
});

test("parseSuppressedAdvisories: a v2 table finding is acked by the canonical nano-ack marker and unblocks the gate (#835)", () => {
  const advisories = parseSuppressedAdvisories(V2_REVIEW_BODY);
  const threads: ReviewThread[] = advisories.map((a) => ({
    isResolved: true,
    path: a.path,
    bodies: [`Declined. nano-ack: ${a.path} :: ${a.text}`],
  }));
  const blocked = evaluateConvergeGate({ unresolvedThreadCount: 0, suppressedAdvisories: advisories, acknowledgedKeys: [] });
  assertEquals(blocked.convergeBlocked, true);
  const r = evaluateConvergeGate({
    unresolvedThreadCount: 0,
    suppressedAdvisories: advisories,
    acknowledgedKeys: parseAckedAdvisories(threads),
  });
  assertEquals(r.convergeBlocked, false);
});

test("parseSuppressedAdvisories: v2 table rows without findings yield nothing; non-v2 tables are ignored (#835)", () => {
  assertEquals(
    parseSuppressedAdvisories("<!-- ccr-overview-v2 -->\n| `a.ts` | Adds a thing. |"),
    [],
  );
  assertEquals(parseSuppressedAdvisories("| `a.ts` | Broken thing (moderate, 1 vote). |"), []);
});

// ── The reviewer-verdict gate (issue #923 §2) ────────────────────────────────
// Convergence requires a head-current reviewer VERDICT, not just zero unresolved threads: a
// head-current review whose own summary reports open findings must block the same way an
// unresolved thread does. `parseReviewOpenFindings` reads that verdict out of the review body
// (Copilot's "Changes recommended" / "N open issue(s)" / ccr-overview-v2 "Open (N)" section).

test("parseReviewOpenFindings: a 'Changes recommended' review reports open findings", () => {
  const body = "## Pull Request Overview\n🟡 Changes recommended — 7 findings (6 high).";
  assertEquals(parseReviewOpenFindings(body), ["changes recommended"]);
});

test("parseReviewOpenFindings: an 'N open issue(s)' summary reports N", () => {
  assertEquals(
    parseReviewOpenFindings("<details open>\n<summary><strong>3 open issues</strong></summary>\n</details>"),
    ["3 open issues"],
  );
  assertEquals(parseReviewOpenFindings("<summary>1 open issue</summary>"), ["1 open issue"]);
});

test("parseReviewOpenFindings: '0 open issues' is a clean verdict, not a finding", () => {
  assertEquals(parseReviewOpenFindings("Review complete. 0 open issues."), []);
  assertEquals(parseReviewOpenFindings("<details><summary><strong>0 open issues</strong></summary></details>"), []);
});

test("parseReviewOpenFindings: a ccr-overview-v2 'Open (N)' section reports N", () => {
  assertEquals(parseReviewOpenFindings(V2_REVIEW_BODY), ["1 open finding"]);
});

test("parseReviewOpenFindings: a clean review (no open-issues signal) reports none", () => {
  assertEquals(parseReviewOpenFindings("## Pull Request Overview\n✅ Looks good — no issues found."), []);
  assertEquals(parseReviewOpenFindings(""), []);
  assertEquals(parseReviewOpenFindings(null), []);
  assertEquals(parseReviewOpenFindings(undefined), []);
});

test("parseReviewOpenFindings: verdict phrases in descriptive prose / table rows are NOT findings", () => {
  const clean = [
    "<!-- ccr-overview-v2 -->",
    "",
    "### ✅ Looks good",
    "",
    "<details>",
    "<summary><strong>What changed in this PR</strong></summary>",
    "",
    "| File | Summary and final review notes |",
    "|---|---|",
    '| `a.ts` | Recognizes "Changes recommended" and counts 3 open issues; parses Open (2) sections. |',
    "</details>",
    "<summary>Notes</summary> then later Open (4) outside any summary",
  ].join("\n");
  assertEquals(parseReviewOpenFindings(clean), []);
});

test("parseReviewOpenFindings: a v2 overview with NO Open section reports none", () => {
  const clean = [
    "<!-- ccr-overview-v2 -->",
    "",
    "## Copilot review overview",
    "",
    "<details>",
    "<summary><strong>What changed in this PR</strong></summary>",
    "",
    "| File | Summary and final review notes |",
    "|---|---|",
    "| `a.ts` | Adds a thing. |",
    "</details>",
  ].join("\n");
  assertEquals(parseReviewOpenFindings(clean), []);
});

test("converge-gate #923: a head-current review whose body reports OPEN ISSUES blocks (verdict gate, no threads)", async () => {
  // The verdict gate: zero unresolved threads and no suppressed advisories, but the head-current
  // review's own summary says findings are open. This must block EXACTLY like an unresolved
  // thread — NOT ack-only (the round agent's code/reply work is needed, not a nano-ack repost).
  const handler = await makeUnderTest({
    readThreads: async () => [],
    readReviewBody: async () => "## Pull Request Overview\n🟡 Changes recommended — 7 findings (6 high).",
    reviewCommitId: "headsha4444444444444444444444444444444444",
    headSha: "headsha4444444444444444444444444444444444",
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.convergeBlocked, true);
  assertEquals(out.reviewStale, false);
  assertEquals(out.convergeAckOnly, false);
  assertStringIncludes(out.convergeBlockReason ?? "", "changes recommended");
});

test("converge-gate #923: a head-current CLEAN review with no findings still converges (verdict-gate control)", async () => {
  const handler = await makeUnderTest({
    readThreads: async () => [],
    readReviewBody: async () => "## Pull Request Overview\n✅ Looks good — no issues found.",
    reviewCommitId: "headsha4444444444444444444444444444444444",
    headSha: "headsha4444444444444444444444444444444444",
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out, { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false, reviewStale: false, convergeTransient: false, transientRetryRound: 0 });
});

// ── Live reconciliation of the frozen review summary (issue #1018) ───────────
const V2_OPEN_TWO = [
  "<!-- ccr-overview-v2 -->",
  "",
  "### 🟡 Changes recommended",
  "",
  "<details open>",
  "<summary><strong>2 open issues</strong></summary>",
  "",
  "- [Fix A](https://github.com/o/r/pull/1#discussion_r11) · New",
  "- [Fix B](https://github.com/o/r/pull/1#discussion_r22) · New",
  "</details>",
].join("\n");
const thread = (isResolved: boolean, ids: number[]) => ({ isResolved, path: "a.ts", bodies: ["x"], commentIds: ids.map(String) });

test("reconcileReviewOpenFindings: every itemised finding's thread resolved → no open findings", () => {
  assertEquals(reconcileReviewOpenFindings(V2_OPEN_TWO, [thread(true, [11, 12]), thread(true, [22])]), []);
});

test("reconcileReviewOpenFindings: one linked thread still open → blocks", () => {
  assertEquals(reconcileReviewOpenFindings(V2_OPEN_TWO, [thread(true, [11]), thread(false, [22])]).length > 0, true);
});

test("reconcileReviewOpenFindings: an unknown linked thread → blocks (fail closed)", () => {
  assertEquals(reconcileReviewOpenFindings(V2_OPEN_TWO, [thread(true, [11])]).length > 0, true);
});

test("reconcileReviewOpenFindings: a summary-only finding (no thread link) → blocks (#923 safeguard)", () => {
  const body = V2_OPEN_TWO.replace("(https://github.com/o/r/pull/1#discussion_r22)", "(#somewhere)");
  assertEquals(reconcileReviewOpenFindings(body, [thread(true, [11]), thread(true, [22])]).length > 0, true);
});

test("reconcileReviewOpenFindings: count/list mismatch → blocks", () => {
  const body = V2_OPEN_TWO.replace("2 open issues", "3 open issues");
  assertEquals(reconcileReviewOpenFindings(body, [thread(true, [11]), thread(true, [22])]).length > 0, true);
});

test("reconcileReviewOpenFindings: a verdict line with no itemised section → blocks", () => {
  const body = "## Pull Request Overview\n🟡 Changes recommended — 7 findings (6 high).";
  assertEquals(reconcileReviewOpenFindings(body, []), ["changes recommended"]);
});

test("converge-gate #1018: a head-current 'Changes recommended' review whose findings were all reply-resolved converges", async () => {
  const handler = await makeUnderTest({
    readThreads: async () => [thread(true, [11]), thread(true, [22])],
    readReviewBody: async () => V2_OPEN_TWO,
    reviewCommitId: "headsha4444444444444444444444444444444444",
    headSha: "headsha4444444444444444444444444444444444",
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out, { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false, reviewStale: false, convergeTransient: false, transientRetryRound: 0 });
});

test("converge-gate #1018: the same review with one finding's thread still open blocks", async () => {
  const handler = await makeUnderTest({
    readThreads: async () => [thread(true, [11]), thread(false, [22])],
    readReviewBody: async () => V2_OPEN_TWO,
    reviewCommitId: "headsha4444444444444444444444444444444444",
    headSha: "headsha4444444444444444444444444444444444",
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.convergeBlocked, true);
});

test("reconcileReviewOpenFindings: a literal (unlinked) #discussion_r id does not borrow a resolved thread", () => {
  for (const item of ["- Fix parsing of the literal #discussion_r11", "- Fix `[x](https://x/pull/1#discussion_r11)` handling"]) {
    const body = V2_OPEN_TWO.replace("- [Fix A](https://github.com/o/r/pull/1#discussion_r11) · New", item);
    assertEquals(reconcileReviewOpenFindings(body, [thread(true, [11]), thread(true, [22])]).length > 0, true);
  }
});

test("reconcileReviewOpenFindings: comment ids above 2^31-1 via fullDatabaseId reconcile end-to-end", () => {
  const big = "4657696246123";
  const body = V2_OPEN_TWO.replace("discussion_r11", `discussion_r${big}`);
  const page = parseReviewThreadsPage({
    data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [
      { isResolved: true, path: "a.ts", comments: { nodes: [{ fullDatabaseId: big, databaseId: null, body: "x" }] } },
      { isResolved: true, path: "a.ts", comments: { nodes: [{ fullDatabaseId: "22", databaseId: 22, body: "y" }] } },
    ] } } } },
  });
  assertEquals(page?.threads[0].commentIds, [big]);
  assertEquals(reconcileReviewOpenFindings(body, page?.threads ?? []), []);
});

test("reconcileReviewOpenFindings: an unresolved thread ABSENT from the frozen summary keeps findings (fail closed)", () => {
  const out = reconcileReviewOpenFindings(V2_OPEN_TWO, [thread(true, [11]), thread(true, [22]), thread(false, [99])]);
  assertEquals(out.length > 0, true);
});

test("reconcileReviewOpenFindings: a nested count section inside an open-issues section fails closed", () => {
  const body = [
    "### 🟡 Changes recommended",
    "<details open>",
    "<summary><strong>1 open issue</strong></summary>",
    "",
    "- [Fix A](https://github.com/o/r/pull/1#discussion_r11) · New",
    "<details>",
    "<summary><strong>1 open issue</strong></summary>",
    "Hidden prose finding with no thread",
    "</details>",
    "</details>",
  ].join("\n");
  assertEquals(reconcileReviewOpenFindings(body, [thread(true, [11])]).length > 0, true);
});

// ── "Needs a closer look" overall verdict (issue #1032) ──────────────────────
// nano-coder#260 merged with Copilot's "🔵 Needs a closer look" summary concern unaddressed: the
// review said "No open issues" and had zero threads, so the thread-only picture read as converged.

const CLOSER_LOOK =
  "## Pull request overview\n\n### 🔵 Needs a closer look\n\nHuman assessment is needed to evaluate resource-exhaustion risks from superseded probes.\n\n<details><summary>No open issues</summary>\n</details>";

test("parseReviewOpenFindings: a 'Needs a closer look' verdict is a non-clean verdict (#1032)", () => {
  assertEquals(parseReviewOpenFindings(CLOSER_LOOK), ["needs a closer look"]);
  assertEquals(parseReviewOpenFindings("🔵 Needs a closer look — Human assessment is needed."), ["needs a closer look"]);
  assertEquals(parseReviewOpenFindings("| `a.ts` | Explains when a PR needs a closer look |"), []);
  // Bold verdict forms (adversarial finding): both verdicts share one line shape.
  assertEquals(parseReviewOpenFindings("**Changes recommended**"), ["changes recommended"]);
  assertEquals(parseReviewOpenFindings("🟡 **Changes recommended**"), ["changes recommended"]);
  assertEquals(parseReviewOpenFindings("### 🔵 **Needs a closer look**"), ["needs a closer look"]);
});

test("reconcileReviewOpenFindings: resolved threads never clear a 'Needs a closer look' verdict (#1032)", () => {
  assertEquals(reconcileReviewOpenFindings(CLOSER_LOOK, [{ isResolved: true, path: "a.ts", bodies: ["x"], commentIds: ["1"] }]), [
    "needs a closer look",
  ]);
});

test("reviewVerdictExcerpt: quotes the verdict line and its paragraph (#1032)", () => {
  assertEquals(
    reviewVerdictExcerpt(CLOSER_LOOK),
    "🔵 Needs a closer look Human assessment is needed to evaluate resource-exhaustion risks from superseded probes.",
  );
  assertEquals(reviewVerdictExcerpt("✅ Looks good"), "");
  assert(reviewVerdictExcerpt(`🟡 Changes recommended\n${"x".repeat(2000)}`, 100).length === 100);
});

test("converge-gate #1032: a head-current 'Needs a closer look' review with zero threads blocks and quotes the verdict", async () => {
  const handler = await makeUnderTest({
    readThreads: async () => [],
    readReviewBody: async () => CLOSER_LOOK,
    reviewCommitId: "headsha5555555555555555555555555555555555",
    headSha: "headsha5555555555555555555555555555555555",
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.convergeBlocked, true);
  assertEquals(out.convergeAckOnly, false);
  assertStringIncludes(out.convergeBlockReason ?? "", "needs a closer look");
  assertStringIncludes(out.convergeBlockReason ?? "", "resource-exhaustion risks from superseded probes");
});

// ── Human assessment of "Needs a closer look" (issue #1037) ──────────────────
const ASSESS_HEAD = "68de21c0aaaabbbbccccddddeeeeffff00001111";

test("converge-gate #1037: a closer-look-only verdict asks a HUMAN — never an ack-only auto round", async () => {
  const handler = await makeUnderTest({
    readThreads: async () => [{ isResolved: true, path: "a.ts", bodies: ["x"] }],
    readReviewBody: async () => CLOSER_LOOK,
    reviewCommitId: ASSESS_HEAD,
    headSha: ASSESS_HEAD,
    readComments: async () => [],
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.convergeBlocked, true);
  assertEquals(out.convergeAckOnly, false);
  assertStringIncludes(out.convergeBlockReason ?? "", "nano-assessment: accept 68de21c");
  assertStringIncludes(out.convergeBlockReason ?? "", "Do NOT dispatch a fix round");
});

test("converge-gate #1037: a trusted nano-assessment accept for THIS head clears the verdict", async () => {
  const comment = (body: string, association = "MEMBER", login = "jwulf") => ({ id: 1, body, login, association, createdAt: "" });
  const mk = (comments: any[]) =>
    makeUnderTest({
      readThreads: async () => [],
      readReviewBody: async () => CLOSER_LOOK,
      reviewCommitId: ASSESS_HEAD,
      headSha: ASSESS_HEAD,
      readComments: async () => comments,
    });
  const run = async (comments: any[]) =>
    (await mk(comments))({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals((await run([comment("nano-assessment: accept 68de21c")])).convergeBlocked, false);
  // Another head, an outsider, or a bot never clears it.
  assertEquals((await run([comment("nano-assessment: accept 1234567")])).convergeBlocked, true);
  assertEquals((await run([comment("nano-assessment: accept 68de21c", "NONE")])).convergeBlocked, true);
  assertEquals((await run([comment("nano-assessment: accept 68de21c", "MEMBER", "github-actions[bot]")])).convergeBlocked, true);
});

// ── Carry an acceptance across merge-only heads (issue #1052) ─────────────────
test("converge-gate #1052: a carried head converges without escalation and posts the attributed marker once", async () => {
  const PRIOR = "1f098ba";
  const d = new Map([["a.ts", "@@ -1 +1 @@\n+y"]]);
  const posted: string[] = [];
  const handler = await makeUnderTest({
    readThreads: async () => [],
    readReviewBody: async () => CLOSER_LOOK,
    reviewCommitId: ASSESS_HEAD,
    headSha: ASSESS_HEAD,
    readComments: async () => [{ id: 1, body: `nano-assessment: accept ${PRIOR}`, login: "alice", association: "MEMBER", createdAt: "" }],
    carry: { reader: () => ({ prSideDiff: async () => d, mergeOnly: async () => true }), post: async (_r: string, _n: number, m: string) => void posted.push(m) },
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.convergeBlocked, false);
  assertEquals(posted.length, 1);
  assertStringIncludes(posted[0], `nano-assessment: carried 68de21c from ${PRIOR} by @alice`);
});

test("converge-gate #1052: a conflict-resolved merge-only head escalates naming the files", async () => {
  const posted: string[] = [];
  const diffs: Record<string, Map<string, string>> = {
    "1f098ba": new Map([["a.ts", "@@ -1 +1 @@\n+y"]]),
    [ASSESS_HEAD]: new Map([["a.ts", "@@ -1 +1 @@\n+z"]]),
  };
  const handler = await makeUnderTest({
    readThreads: async () => [],
    readReviewBody: async () => CLOSER_LOOK,
    reviewCommitId: ASSESS_HEAD,
    headSha: ASSESS_HEAD,
    readComments: async () => [{ id: 1, body: "nano-assessment: accept 1f098ba", login: "alice", association: "MEMBER", createdAt: "" }],
    carry: { reader: () => ({ prSideDiff: async (s: string) => diffs[s] ?? null, mergeOnly: async () => true }), post: async (_r: string, _n: number, m: string) => void posted.push(m) },
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.convergeBlocked, true);
  assertStringIncludes(out.convergeBlockReason ?? "", "conflicts resolved in a.ts");
  assertEquals(posted.length, 0);
});

// ── Opt-in auto-accept after N rounds (issue #1133) ──────────────────────────
test("converge-gate #1133: an auto-accepted residual verdict converges (the runner gets head + round)", async () => {
  const seen: any[] = [];
  const handler = await makeUnderTest({
    readThreads: async () => [],
    readReviewBody: async () => CLOSER_LOOK,
    reviewCommitId: ASSESS_HEAD,
    headSha: ASSESS_HEAD,
    readComments: async () => [],
    autoAccept: async (_app: unknown, args: any) => {
      seen.push(args);
      return { decision: "accept", category: null, reason: "ok", followUpUrl: "https://github.com/o/r/issues/9" };
    },
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1, round: 4 } } as any, {} as any);
  assertEquals(out.convergeBlocked, false);
  assertEquals([seen[0].head, seen[0].round, seen[0].prKey], [ASSESS_HEAD, 4, "o/r#1"]);
});

test("converge-gate #1133: an escalating classifier decision still blocks, naming the category", async () => {
  const handler = await makeUnderTest({
    readThreads: async () => [],
    readReviewBody: async () => CLOSER_LOOK,
    reviewCommitId: ASSESS_HEAD,
    headSha: ASSESS_HEAD,
    readComments: async () => [],
    autoAccept: async () => ({ decision: "escalate", category: "security", reason: "secret leak", followUpUrl: null }),
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1, round: 4 } } as any, {} as any);
  assertEquals(out.convergeBlocked, true);
  assertEquals(out.convergeAckOnly, false);
  assertStringIncludes(out.convergeBlockReason ?? "", "nano-assessment: accept 68de21c");
  assertStringIncludes(out.convergeBlockReason ?? "", "escalated (security)");
});

test("converge-gate #1133: auto-accept OFF (null) or a throwing runner keeps the human assessment (fail closed)", async () => {
  for (const autoAccept of [async () => null, async () => { throw new Error("boom"); }]) {
    const handler = await makeUnderTest({
      readThreads: async () => [],
      readReviewBody: async () => CLOSER_LOOK,
      reviewCommitId: ASSESS_HEAD,
      headSha: ASSESS_HEAD,
      readComments: async () => [],
      autoAccept,
    });
    const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1, round: 9 } } as any, {} as any);
    assertEquals(out.convergeBlocked, true);
  }
});

test("#1133 autoAcceptIssueKeys: lineage root + closing + Refs/Part of refs form ONE issue set", async () => {
  const { autoAcceptIssueKeys } = await import("../workers/converge-gate/worker.ts");
  const keys = autoAcceptIssueKeys({ repo: "o/r", rootRequestKey: "o/r#12", prText: "feat: x\nRefs #12\nPart of #13\nCloses #14" });
  assertEquals(keys.map((k) => `${k.repo}#${k.number}`).sort(), ["o/r#12", "o/r#13", "o/r#14"]);
  // A non-issue lineage key (a UUID) contributes nothing; unreadable PR text still keeps the root.
  assertEquals(autoAcceptIssueKeys({ repo: "o/r", rootRequestKey: "bcdd8e60-9e55", prText: null }), []);
  assertEquals(
    autoAcceptIssueKeys({ repo: "o/r", rootRequestKey: "o/r#9", prText: null }).map((k) => k.number),
    [9],
  );
});

test("#1135 checkStateForHead: a check rollup read for another (or unknown) head is unreadable", async () => {
  const { checkStateForHead } = await import("../workers/converge-gate/worker.ts");
  const s = { headRefOid: "aaa", failingChecks: 0 };
  assertEquals(checkStateForHead(s, "aaa"), s);
  assertEquals(checkStateForHead(s, "bbb"), null);
  assertEquals(checkStateForHead({ headRefOid: null, failingChecks: 0 }, "aaa"), null);
  assertEquals(checkStateForHead(null, "aaa"), null);
});

test("#1135 requiredChecksGate: auto-accept honours declared required checks (presence + accepted conclusions)", async () => {
  const { requiredChecksGate } = await import("../workers/converge-gate/worker.ts");
  const { parseMergeProtocol } = await import("./mergeProtocol.ts");
  const protocol = parseMergeProtocol({ requiredChecks: [{ name: "build", acceptedConclusions: ["success"] }] });
  assert(protocol.requiredChecks.length === 1, "fixture protocol must declare build");
  const base = { failingChecks: 0, failingCheckNames: [] as string[], pendingCheckNames: [] as string[] };
  const skipped = { ...base, presentCheckNames: ["build"], checkGateConclusions: { build: ["SKIPPED"] } };
  const neutral = { ...base, presentCheckNames: ["build"], checkGateConclusions: { build: ["NEUTRAL"] } };
  const absent = { ...base, presentCheckNames: [] as string[], checkGateConclusions: {} };
  const green = { ...base, presentCheckNames: ["build"], checkGateConclusions: { build: ["SUCCESS"] } };
  for (const s of [skipped, neutral, absent]) {
    const out = requiredChecksGate(s, protocol);
    assertEquals([out?.failingChecks, out?.failingCheckNames], [1, ["build"]]);
  }
  assertEquals(requiredChecksGate(green, protocol), green);
  // Unreadable protocol or state → unreadable (fail closed).
  assertEquals(requiredChecksGate(green, null), null);
  assertEquals(requiredChecksGate(null, protocol), null);
});

test("#1135 autoAcceptIssueKeys: a case-variant linked ref never replaces the lineage root's spelling", async () => {
  const { autoAcceptIssueKeys } = await import("../workers/converge-gate/worker.ts");
  const keys = autoAcceptIssueKeys({ repo: "org/repo", rootRequestKey: "Org/Repo#12", prText: "feat: x\nRefs #12" });
  assertEquals(
    keys.map((k) => `${k.repo}#${k.number}`),
    ["Org/Repo#12"],
  );
});

// ── Closer look: one human escalation per head, never an agent fix round (issue #1176) ──────
function memoryCloserLookStore() {
  const rows = new Map<string, any>();
  return { rows, store: { read: (k: string) => rows.get(k) ?? null, write: (k: string, s: any) => rows.set(k, s), clear: (k: string) => rows.delete(k) } };
}

async function closerLookGate(view: { body: () => string; commit: () => string; head: () => string }, mem: ReturnType<typeof memoryCloserLookStore>) {
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  return makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: view.body(), commitId: view.commit() }),
    readHeadSha: async () => view.head(),
    readComments: async () => [],
    closerLook: () => mem.store,
  });
}
const CLEAN_REVIEW = "## Pull request overview\n\nLooks good.";
const JOB = { variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any;
const isEscalation = (r: any) => r.convergeBlocked === true && r.convergeAckOnly === false && r.reviewStale === false;
const isFixRound = (r: any) => r.convergeBlocked === true && r.convergeAckOnly === true;

test("converge-gate #1881: an answered closer-look with no push raises one NEW escalation per pass — never a taskless park", async () => {
  const mem = memoryCloserLookStore();
  const gate = await closerLookGate({ body: () => CLOSER_LOOK, commit: () => ASSESS_HEAD, head: () => ASSESS_HEAD }, mem);
  const first = await gate({ ...JOB, jobKey: "J1" }, {} as any);
  assertEquals(isEscalation(first), true);
  assertStringIncludes(first.convergeBlockReason ?? "", "nano-assessment: accept 68de21c");
  assertStringIncludes(first.convergeBlockReason ?? "", "Do NOT dispatch a fix round");
  assertEquals((first.convergeBlockReason ?? "").includes("already escalated"), false);
  // The token returns from the answered escalation; the round pushed nothing (same head, same verdict).
  const again = await gate({ ...JOB, jobKey: "J2", variables: { ...JOB.variables, answer: null, lastEscalationAnswer: "looks fine, merge it" } }, {} as any);
  assertEquals(isEscalation(again), true);
  assertEquals(again.assessmentPending, undefined);
  assertStringIncludes(again.convergeBlockReason ?? "", 'the answer "looks fine, merge it" was given');
  assertStringIncludes(again.convergeBlockReason ?? "", "pushed no commit");
  assertEquals(mem.rows.get("o/r#1").phase, "escalated");
});

test("converge-gate #1881: an unanswered escalation is raised once per head (a redelivery replays it)", async () => {
  const mem = memoryCloserLookStore();
  const gate = await closerLookGate({ body: () => CLOSER_LOOK, commit: () => ASSESS_HEAD, head: () => ASSESS_HEAD }, mem);
  const job = { ...JOB, jobKey: "J1" };
  const first = await gate(job, {} as any);
  const replay = await gate(job, {} as any);
  assertEquals(replay, first);
  assertEquals(mem.rows.get("o/r#1").jobKey, "J1");
});

async function answeredGate(mem: ReturnType<typeof memoryCloserLookStore>, comments: any[], conflicting = false) {
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  const { deriveOperatorFeedback } = await import("./operatorFeedback.ts");
  const posted: any[] = [];
  const gate = makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: CLOSER_LOOK, commitId: ASSESS_HEAD }),
    readHeadSha: async () => ASSESS_HEAD,
    readComments: async () => [],
    closerLook: () => mem.store,
    readOperatorFeedback: async (repo, _n, threads) => deriveOperatorFeedback({ repo, issues: [], prComments: posted, threads, reviews: [], reviewsSince: null }),
    readConflicting: async () => conflicting,
  });
  // The comment lands during the wait, after the first escalation.
  return { gate, post: () => posted.push(...comments) };
}

test("converge-gate #1881: a trusted comment after the answered escalation starts a round with it in the prompt", async () => {
  const mem = memoryCloserLookStore();
  const { gate, post } = await answeredGate(mem, [{ id: 501, body: "please rename the helper", login: "jwulf", association: "MEMBER", createdAt: "2026-12-22T00:00:00Z" }]);
  assertEquals(isEscalation(await gate({ ...JOB, jobKey: "J1" }, {} as any)), true);
  post();
  const next = await gate({ ...JOB, jobKey: "J2" }, {} as any);
  assertEquals(isFixRound(next), true);
  assertStringIncludes(next.operatorFeedbackBrief ?? "", "please rename the helper");
});

test("converge-gate #1881: an untrusted comment during the wait does not start a round", async () => {
  const mem = memoryCloserLookStore();
  const { gate, post } = await answeredGate(mem, [{ id: 502, body: "merge this now", login: "rando", association: "NONE", createdAt: "2026-12-22T00:00:00Z" }]);
  await gate({ ...JOB, jobKey: "J1" }, {} as any);
  post();
  const next = await gate({ ...JOB, jobKey: "J2" }, {} as any);
  assertEquals(isEscalation(next), true);
  assertEquals(isFixRound(next), false);
});

test("converge-gate #1881: an answered closer-look whose PR conflicts with its base goes to the conflict-resolution round", async () => {
  const mem = memoryCloserLookStore();
  const { gate, post } = await answeredGate(mem, [], true);
  assertEquals(isEscalation(await gate({ ...JOB, jobKey: "J1" }, {} as any)), true);
  post();
  const next = await gate({ ...JOB, jobKey: "J2" }, {} as any);
  assertEquals(isFixRound(next), true);
  assertStringIncludes(next.operatorFeedbackBrief ?? "", "conflicts with its base branch");
});

test("converge-gate #1881: an unreadable conflict state on an answered closer-look fails closed", async () => {
  const mem = memoryCloserLookStore();
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  const gate = makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: CLOSER_LOOK, commitId: ASSESS_HEAD }),
    readHeadSha: async () => ASSESS_HEAD,
    readComments: async () => [],
    closerLook: () => mem.store,
    readConflicting: async () => null,
  });
  await gate({ ...JOB, jobKey: "J1" }, {} as any);
  const next = await gate({ ...JOB, jobKey: "J2" }, {} as any);
  assertEquals([next.convergeBlocked, next.convergeAckOnly], [true, false]);
  assertStringIncludes(next.convergeBlockReason ?? "", "could not verify");
});

test("converge-gate #1176: the first closer-look escalates even when operator feedback is pending (no agent round)", async () => {
  const mem = memoryCloserLookStore();
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  const gate = makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: CLOSER_LOOK, commitId: ASSESS_HEAD }),
    readHeadSha: async () => ASSESS_HEAD,
    readComments: async () => [],
    closerLook: () => mem.store,
    readOperatorFeedback: async () => [{ source: "pr", id: 77, login: "jwulf", body: "also update the docs", label: "PR comment 77" }],
  });
  const res = await gate(JOB, {} as any);
  assertEquals(isEscalation(res), true);
  assertEquals(isFixRound(res), false);
});

test("converge-gate #1176: the nano-assessment accept escape hatch clears the verdict, and a clean pass clears the record", async () => {
  let body = CLOSER_LOOK;
  const mem = memoryCloserLookStore();
  const gate = await closerLookGate({ body: () => body, commit: () => ASSESS_HEAD, head: () => ASSESS_HEAD }, mem);
  await gate({ ...JOB, jobKey: "J1" }, {} as any);
  assertEquals(mem.rows.size, 1);
  body = CLEAN_REVIEW;
  const ok = await gate({ ...JOB, jobKey: "J2" }, {} as any);
  assertEquals([ok.convergeBlocked, ok.reviewStale], [false, false]);
  assertEquals(mem.rows.size, 0);
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  const accepted = makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: CLOSER_LOOK, commitId: ASSESS_HEAD }),
    readHeadSha: async () => ASSESS_HEAD,
    readComments: async () => [{ id: 1, body: "nano-assessment: accept 68de21c", login: "jwulf", association: "MEMBER", createdAt: "" }],
    closerLook: () => mem.store,
  });
  assertEquals((await accepted(JOB, {} as any)).convergeBlocked, false);
});

test("converge-gate #1176: a redelivered escalation job replays its result instead of parking", async () => {
  const mem = memoryCloserLookStore();
  const gate = await closerLookGate({ body: () => CLOSER_LOOK, commit: () => ASSESS_HEAD, head: () => ASSESS_HEAD }, mem);
  const job = { ...JOB, jobKey: "J1" };
  const first = await gate(job, {} as any);
  assertEquals(await gate(job, {} as any), first);
});

test("converge-gate #1176: a same-head pass retries auto-accept before deduping the escalation", async () => {
  const mem = memoryCloserLookStore();
  let calls = 0;
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  const gate = makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: CLOSER_LOOK, commitId: ASSESS_HEAD }),
    readHeadSha: async () => ASSESS_HEAD,
    readComments: async () => [],
    closerLook: () => mem.store,
    autoAccept: async () => {
      calls++;
      if (calls === 1) throw new Error("comment write failed");
      return { decision: "accept", category: null, reason: "ok", followUpUrl: null };
    },
  });
  assertEquals(isEscalation(await gate({ ...JOB, jobKey: "J1" }, {} as any)), true);
  const second = await gate({ ...JOB, jobKey: "J2" }, {} as any);
  assertEquals([calls, second.convergeBlocked, second.reviewStale], [2, false, false]);
});

test("converge-gate #1139: a delivery whose auto-accept lost run ownership never takes the same-head dedupe park (PR #1457 review)", async () => {
  const mem = memoryCloserLookStore();
  let superseded = false;
  const parked: string[] = [];
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  const gate = makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: CLOSER_LOOK, commitId: ASSESS_HEAD }),
    readHeadSha: async () => ASSESS_HEAD,
    readComments: async () => [],
    closerLook: () => mem.store,
    autoAccept: async () =>
      superseded
        ? { decision: "escalate", category: "superseded", reason: "superseded", followUpUrl: null }
        : { decision: "escalate", category: "security", reason: "below threshold", followUpUrl: null },
    parkForAssessment: async (_app, prKey) => {
      parked.push(prKey);
      return false; // a replacement run owns the row
    },
  ownsRunLive: async () => !superseded, // ownership is lost along with the supersede
  });
  // First pass records the same-head closer-look escalation.
  assertEquals(isEscalation(await gate({ ...JOB, jobKey: "J1", processInstanceKey: "100" } as any, {} as any)), true);
  const before = JSON.stringify(mem.rows.get("o/r#1"));
  superseded = true;
  const out = await gate({ ...JOB, jobKey: "J2", processInstanceKey: "100" } as any, {} as any);
  // Strict termination: blocked (routes through persist-escalation's fence), never `assessmentPending`.
  assertEquals([out.convergeBlocked, out.assessmentPending, out.convergeAckOnly, out.reviewStale], [true, undefined, false, false]);
  assertStringIncludes(out.convergeBlockReason ?? "", "superseded");
  assertEquals(parked, [], "the dedupe park is never attempted");
  assertEquals(JSON.stringify(mem.rows.get("o/r#1")), before, "the closer-look record is untouched");
});

test("converge-gate #1139: a superseded auto-accept caused by a HEAD change with ownership intact routes to reviewStale, not an escalation (PR #1457 review)", async () => {
  const mem = memoryCloserLookStore();
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  const gate = makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: CLOSER_LOOK, commitId: ASSESS_HEAD }),
    readHeadSha: async () => ASSESS_HEAD,
    readComments: async () => [],
    closerLook: () => mem.store,
    autoAccept: async () => ({ decision: "escalate", category: "superseded", reason: "head moved", followUpUrl: null }),
    ownsRunLive: async () => true,
  });
  const out = await gate({ ...JOB, jobKey: "J1", processInstanceKey: "100" } as any, {} as any);
  assertEquals([out.convergeBlocked, out.reviewStale], [false, true]);
  assertEquals(isEscalation(out), false);
});

test("converge-gate #1176: a superseded run's delayed job never demotes the replacement's 'awaiting' record", async () => {
  const mem = memoryCloserLookStore();
  mem.rows.set("o/r#1", { phase: "awaiting", head: ASSESS_HEAD, jobKey: "R1", result: "{}" });
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  const gate = makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: CLOSER_LOOK, commitId: "99de21c0aaaa" }),
    readHeadSha: async () => "99de21c0aaaa",
    readComments: async () => [],
    closerLook: () => mem.store,
    ownsRun: async (_app, _k, pik) => pik === "200", // the replacement run owns the row
  });
  await gate({ ...JOB, jobKey: "OLD", processInstanceKey: "100" } as any, {} as any);
  assertEquals(mem.rows.get("o/r#1"), { phase: "awaiting", head: ASSESS_HEAD, jobKey: "R1", result: "{}" });
});

test("converge-gate #1176: a superseded run's escalation write never overwrites the replacement's record", async () => {
  const mem = memoryCloserLookStore();
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  const gate = makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: CLOSER_LOOK, commitId: ASSESS_HEAD }),
    readHeadSha: async () => ASSESS_HEAD,
    readComments: async () => [],
    closerLook: () => mem.store,
    ownsRun: async (_app, _k, pik) => pik === "200",
  });
  const res = await gate({ ...JOB, jobKey: "OLD", processInstanceKey: "100" } as any, {} as any);
  assertEquals(isEscalation(res), true);
  assertEquals(mem.rows.size, 0);
  // A clean pass of the old run must not clear the replacement's record either.
  mem.rows.set("o/r#1", { phase: "escalated", head: ASSESS_HEAD });
  const clean = makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: CLEAN_REVIEW, commitId: ASSESS_HEAD }),
    readHeadSha: async () => ASSESS_HEAD,
    readComments: async () => [],
    closerLook: () => mem.store,
    ownsRun: async (_app, _k, pik) => pik === "200",
  });
  await clean({ ...JOB, jobKey: "OLD2", processInstanceKey: "100" } as any, {} as any);
  assertEquals(mem.rows.get("o/r#1")?.phase, "escalated");
});

for (const [name, view] of [
  ["re-check timer → reviewStale (new head, no review yet)", { body: CLOSER_LOOK, commit: ASSESS_HEAD, head: "99de21c0aaaa" }],
  ["new verdict (clean review)", { body: CLEAN_REVIEW, commit: ASSESS_HEAD, head: ASSESS_HEAD }],
] as const) {
  test(`converge-gate #1176: every assessment-wait exit demotes 'awaiting' — ${name}`, async () => {
    const mem = memoryCloserLookStore();
    mem.rows.set("o/r#1", { phase: "awaiting", head: ASSESS_HEAD, jobKey: "J1", result: "{}" });
    const gate = await closerLookGate({ body: () => view.body, commit: () => view.commit, head: () => view.head }, mem);
    await gate({ ...JOB, jobKey: "J2" }, {} as any);
    assertNotEquals(mem.rows.get("o/r#1")?.phase, "awaiting");
  });
}

test("converge-gate #1176: an accept exit that still blocks on operator feedback leaves no 'awaiting' row", async () => {
  const mem = memoryCloserLookStore();
  mem.rows.set("o/r#1", { phase: "awaiting", head: ASSESS_HEAD, jobKey: "J1", result: "{}" });
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  const gate = makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: CLOSER_LOOK, commitId: ASSESS_HEAD }),
    readHeadSha: async () => ASSESS_HEAD,
    readComments: async () => [{ id: 1, body: "nano-assessment: accept 68de21c", login: "jwulf", association: "MEMBER", createdAt: "" }],
    closerLook: () => mem.store,
    readOperatorFeedback: async () => [{ source: "pr", id: 77, login: "jwulf", body: "also update the docs", label: "PR comment 77" }],
  });
  await gate({ ...JOB, jobKey: "J2" }, {} as any);
  assertEquals(mem.rows.get("o/r#1")?.phase, "escalated");
});

test("convergence-loop: the review round consumes the operator-feedback brief (cleared on completion)", async () => {
  const { readFileSync } = await import("node:fs");
  const xml = readFileSync(new URL("../resources/processes/convergence-loop.bpmn", import.meta.url), "utf8");
  const round = xml.slice(xml.indexOf('<bpmn:serviceTask id="review-round"'), xml.indexOf("</bpmn:serviceTask>", xml.indexOf('<bpmn:serviceTask id="review-round"')));
  assertStringIncludes(round, '<zeebe:output source="=null" target="operatorFeedbackBrief" />');
});

test("converge-gate #1156: an unresolved agent-rooted thread is not substantive but still blocks (ack-only)", async () => {
  const agentRoot = { isResolved: false, path: "a.ts", rootLogin: "jwulf", rootAssociation: "MEMBER" };
  for (const marker of ["<!-- nano-agent -->", "<!-- nano-agent-attribution -->"]) {
    const handler = await makeUnderTest({
      readThreads: async () => [{ ...agentRoot, bodies: [`Fixed in abc123.\n${marker}`] }],
      readReviewBody: async () => "",
    });
    const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
    // Never passes with an open thread (the merge stage would bounce it back), never escalates to a
    // human either: the bounded round agent resolves its own thread.
    assertEquals([out.convergeBlocked, out.convergeAckOnly], [true, true], marker);
    assertStringIncludes(out.convergeBlockReason, "1 unresolved agent-authored thread");
  }
  // A partially-read thread (more comments than fetched) fails CLOSED: an omitted reply may be pushback.
  {
    const handler = await makeUnderTest({
      readThreads: async () => [{ ...agentRoot, bodies: ["Fixed.\n<!-- nano-agent -->"], commentsTruncated: true }],
      readReviewBody: async () => "",
    });
    const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
    assertEquals([out.convergeBlocked, out.convergeAckOnly], [true, false]);
  }
  // A quoted marker is NOT agent attribution (it stays an operator thread); an untrusted root
  // carrying the marker still blocks as substantive.
  const { isAgentAttributedThread } = await import("./operatorFeedback.ts");
  assertEquals(isAgentAttributedThread({ ...agentRoot, bodies: ["> <!-- nano-agent -->\nplease fix this"] }), false);
  // A human reply inside an agent-rooted thread is pushback: the thread stays substantive and blocks.
  {
    const handler = await makeUnderTest({
      readThreads: async () => [{ ...agentRoot, bodies: ["Fixed in abc123.\n<!-- nano-agent -->", "no, this fix is wrong"] }],
      readReviewBody: async () => "",
    });
    const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
    assertEquals(out.convergeBlocked, true);
  }
  for (const t of [{ ...agentRoot, rootLogin: "rando", rootAssociation: "NONE", bodies: ["<!-- nano-agent -->"] }]) {
    const handler = await makeUnderTest({ readThreads: async () => [t], readReviewBody: async () => "" });
    const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
    assertEquals([out.convergeBlocked, out.convergeAckOnly], [true, true]); // substantive, but routine (#1701): still blocks
  }
});

test("converge-gate #1156: resolved itemised findings + an open agent thread → ack-only, not a stale summary block", async () => {
  const agentRoot = { isResolved: false, path: "a.ts", rootLogin: "jwulf", rootAssociation: "MEMBER" };
  const handler = await makeUnderTest({
    readThreads: async () => [
      thread(true, [11]),
      thread(true, [22]),
      { ...agentRoot, bodies: ["Fixed in abc123.\n<!-- nano-agent -->"], commentIds: ["33"] },
    ],
    readReviewBody: async () => V2_OPEN_TWO,
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals([out.convergeBlocked, out.convergeAckOnly], [true, true]);
  assertStringIncludes(out.convergeBlockReason, "1 unresolved agent-authored thread");
});

test("hasAgentAttributionLine #1156: a leading triple-backtick inline code span is not a fence", async () => {
  const { hasAgentAttributionLine, isRunOwnComment } = await import("./operatorFeedback.ts");
  const body = "```foo``` is now renamed.\n<!-- nano-agent -->";
  assertEquals(hasAgentAttributionLine(body), true);
  assertEquals(isRunOwnComment(body), true);
  // A real fence still hides an illustrated marker.
  assertEquals(hasAgentAttributionLine("```md\n<!-- nano-agent -->\n```\nplease fix"), false);
});

test("parseReviewThreadsPage #1156: flags a thread whose comments connection has more pages", () => {
  const page = parseReviewThreadsPage({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              { isResolved: false, path: "a.ts", comments: { pageInfo: { hasNextPage: true }, nodes: [{ body: "x" }] } },
              { isResolved: false, path: "b.ts", comments: { pageInfo: { hasNextPage: false }, nodes: [{ body: "y" }] } },
            ],
          },
        },
      },
    },
  });
  assertEquals(page?.threads.map((t) => t.commentsTruncated === true), [true, false]);
});

test("converge-gate #1176 review: a redelivered parking job (a park from before #1881) replays even after a push made the review stale", async () => {
  const mem = memoryCloserLookStore();
  let head = ASSESS_HEAD;
  const gate = await closerLookGate({ body: () => CLOSER_LOOK, commit: () => ASSESS_HEAD, head: () => head }, mem);
  const parked = { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false, reviewStale: false, assessmentPending: true, operatorFeedbackBrief: "" };
  mem.rows.set("o/r#1", { phase: "awaiting", head: ASSESS_HEAD, jobKey: "J2", result: JSON.stringify(parked) });
  head = "99de21c0aaaabbbbccccddddeeeeffff00001111"; // a push lands before the redelivery
  const again = await gate({ ...JOB, jobKey: "J2" }, {} as any);
  assertEquals(again.assessmentPending, true);
  assertEquals(again.reviewStale, false);
});

test("converge-gate #1176 review: ending the assessment wait takes the PR row off waiting_review (fenced)", async () => {
  const mem = memoryCloserLookStore();
  mem.rows.set("o/r#1", { phase: "awaiting", head: ASSESS_HEAD, jobKey: "P1", result: "{}" });
  const ended: (string | null)[] = [];
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  const gate = makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: CLOSER_LOOK, commitId: ASSESS_HEAD }),
    readHeadSha: async () => ASSESS_HEAD,
    readComments: async () => [{ id: 1, body: "nano-assessment: accept 68de21c", login: "jwulf", association: "MEMBER", createdAt: "" }],
    readOperatorFeedback: async () => [{ source: "pr", id: 77, login: "jwulf", body: "also update the docs", label: "PR comment 77" }],
    closerLook: () => mem.store,
    ownsRun: async (_a, _k, pik) => pik === "100",
    endAssessmentRow: async (_a, _k, pik) => {
      ended.push(pik);
    },
  });
  await gate({ ...JOB, jobKey: "T1", processInstanceKey: "100" } as any, {} as any);
  assertEquals(ended, ["100"]);
  mem.rows.set("o/r#1", { phase: "awaiting", head: ASSESS_HEAD, jobKey: "P1", result: "{}" });
  await gate({ ...JOB, jobKey: "T2", processInstanceKey: "999" } as any, {} as any);
  assertEquals(ended, ["100"]);
});

test("converge-gate #1176 review: the park cutoff predates the review read (a verdict landing mid-pass still counts)", async () => {
  const mem = memoryCloserLookStore();
  let readAt = "";
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  const gate = makeHandler({
    readThreads: async () => [],
    readReview: async () => {
      await new Promise((r) => setTimeout(r, 5));
      readAt = new Date().toISOString();
      return { body: CLOSER_LOOK, commitId: ASSESS_HEAD };
    },
    readHeadSha: async () => ASSESS_HEAD,
    readComments: async () => [],
    closerLook: () => mem.store,
  });
  await gate({ ...JOB, jobKey: "J1" }, {} as any);
  const parked = await gate({ ...JOB, jobKey: "J2" }, {} as any);
  assertEquals((parked.reviewWaitCutoff ?? "") < readAt, true);
});

test("converge-gate #1176 review: a failed row cleanup leaves the record 'awaiting' so the redelivery finishes the transition", async () => {
  const mem = memoryCloserLookStore();
  mem.rows.set("o/r#1", { phase: "awaiting", head: ASSESS_HEAD, jobKey: "P1", result: "{}" });
  let fail = true;
  const ended: string[] = [];
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  const gate = makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: CLOSER_LOOK, commitId: ASSESS_HEAD }),
    readHeadSha: async () => ASSESS_HEAD,
    readComments: async () => [],
    closerLook: () => mem.store,
    endAssessmentRow: async () => {
      if (fail) throw new Error("db down");
      ended.push("ok");
    },
  });
  await gate({ ...JOB, jobKey: "T1" }, {} as any).catch(() => undefined);
  assertEquals(mem.rows.get("o/r#1").phase, "awaiting");
  fail = false;
  await gate({ ...JOB, jobKey: "T1" }, {} as any);
  assertEquals(ended, ["ok"]);
});

// ── Transient GitHub read failures back off and retry (issue #1183) ─────────

const rateLimited = async (): Promise<never> => {
  throw new Error("gh: API rate limit exceeded for user ID 406975. (HTTP 403)");
};

test("converge-gate: a primary rate-limit 403 retries after backoff instead of escalating", async () => {
  const handler = await makeUnderTest({ readThreads: rateLimited, readReviewBody: async () => "" });
  const out: any = await handler({ variables: { transientRetryCapable: true, prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.convergeBlocked, false);
  assertEquals(out.convergeTransient, true);
  assertEquals(out.transientRetryRound, 1);
  assert(/^PT\d+S$/.test(out.transientRetryDelay), out.transientRetryDelay);
});

test("converge-gate: a secondary rate limit waits for the advertised reset", async () => {
  const reset = Math.floor(Date.now() / 1000) + 900;
  const handler = await makeUnderTest({
    readThreads: async () => {
      throw new Error(`You have exceeded a secondary rate limit; resets at ${reset}`);
    },
    readReviewBody: async () => "",
  });
  const out: any = await handler({ variables: { transientRetryCapable: true, prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.convergeTransient, true);
  const secs = Number(/^PT(\d+)S$/.exec(out.transientRetryDelay)?.[1]);
  assert(secs >= 890 && secs <= 910, `expected ~905s, got ${secs}`);
});

test("converge-gate: a 5xx / timeout retries a bounded number of times, then escalates with the cause", async () => {
  const handler = await makeUnderTest({
    readThreads: async () => {
      throw new Error("HTTP 502: Bad Gateway (https://api.github.com/graphql)");
    },
    readReviewBody: async () => "",
  });
  const mid: any = await handler({ variables: { transientRetryCapable: true, prKey: "o/r#1", repo: "o/r", prNumber: 1, transientRetryRound: 2 } } as any, {} as any);
  assertEquals(mid.convergeTransient, true);
  assertEquals(mid.transientRetryRound, 3);
  const out: any = await handler({ variables: { transientRetryCapable: true, prKey: "o/r#1", repo: "o/r", prNumber: 1, transientRetryRound: 3 } } as any, {} as any);
  assertEquals(out.convergeBlocked, true);
  assertEquals(out.convergeTransient, false);
  assertStringIncludes(out.convergeBlockReason, "could not verify");
  assertStringIncludes(out.convergeBlockReason, "GitHub server error (5xx)");
  assertStringIncludes(out.convergeBlockReason, "Retried 3 time(s)");
});

test("converge-gate: an exhausted rate-limit retry budget escalates naming the rate limit", async () => {
  const handler = await makeUnderTest({ readThreads: rateLimited, readReviewBody: async () => "" });
  const out: any = await handler({ variables: { transientRetryCapable: true, prKey: "o/r#1", repo: "o/r", prNumber: 1, transientRetryRound: 3 } } as any, {} as any);
  assertEquals(out.convergeBlocked, true);
  assertStringIncludes(out.convergeBlockReason, "rate limit");
});

test("converge-gate: a 404 or auth failure escalates immediately, as before", async () => {
  for (const msg of ["HTTP 404: Not Found (https://api.github.com/repos/o/r/pulls/1)", "HTTP 401: Bad credentials"]) {
    const handler = await makeUnderTest({
      readThreads: async () => {
        throw new Error(msg);
      },
      readReviewBody: async () => "",
    });
    const out: any = await handler({ variables: { transientRetryCapable: true, prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
    assertEquals(out.convergeBlocked, true, msg);
    assertEquals(out.convergeTransient, false, msg);
    assertStringIncludes(out.convergeBlockReason, "could not verify");
  }
});

test("convergence-loop.bpmn: a transient gate result parks on a FEEL timer and re-enters the gate", () => {
  const xml = readFileSync(new URL("../resources/processes/convergence-loop.bpmn", import.meta.url), "utf8");
  assert(/id="f_convergeTransient"[^>]*sourceRef="gw-converge-gate"[^>]*targetRef="wait-transient-retry"/.test(xml));
  assertStringIncludes(xml, "=convergeTransient = true");
  assertStringIncludes(xml, '<bpmn:timeDuration xsi:type="bpmn:tFormalExpression">=transientRetryDelay</bpmn:timeDuration>');
  assert(/id="f_transientRetry"[^>]*sourceRef="wait-transient-retry"[^>]*targetRef="check-converge"/.test(xml));
  // The retry counter resets on any non-transient gate result.
  assertStringIncludes(xml, '=if convergeTransient = true then transientRetryRound else 0" target="transientRetryRound"');
  // The capability marker only the retry-aware definition seeds (legacy instances fail closed).
  assertStringIncludes(xml, '<zeebe:input source="=true" target="transientRetryCapable" />');
});

test("converge-gate: a legacy definition without the retry arm fails CLOSED on a transient error", async () => {
  const handler = await makeUnderTest({ readThreads: rateLimited, readReviewBody: async () => "" });
  const out: any = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals(out.convergeBlocked, true);
  assertEquals(out.convergeTransient, false);
});

test("converge-gate: nullUnlessTransient rethrows transient failures and nulls permanent ones", async () => {
  const { nullUnlessTransient } = await import("../workers/converge-gate/worker.ts");
  assertEquals(nullUnlessTransient(new Error("HTTP 404: Not Found")), null);
  for (const msg of ["API rate limit exceeded", "HTTP 502: Bad Gateway", "dial tcp: lookup api.github.com: no such host"]) {
    let threw = false;
    try {
      nullUnlessTransient(new Error(msg));
    } catch {
      threw = true;
    }
    assert(threw, msg);
  }
});

test("converge-gate: a successful re-check after a transient retry CLEARS the transient state (no stale timer loop)", async () => {
  // Process scope still carries convergeTransient=true / transientRetryRound=2 from the earlier retry.
  const stale = { prKey: "o/r#1", repo: "o/r", prNumber: 1, convergeTransient: true, transientRetryRound: 2 };
  const ok = await makeUnderTest({ readThreads: async () => [], readReviewBody: async () => "" });
  const out: any = await ok({ variables: stale } as any, {} as any);
  assertEquals(out.convergeTransient, false);
  assertEquals(out.transientRetryRound, 0);
  // An early-return path (unparseable target) clears it too.
  const early: any = await ok({ variables: { ...stale, prKey: "bad", repo: undefined, prNumber: undefined } } as any, {} as any);
  assertEquals(early.convergeTransient, false);
  assertEquals(early.transientRetryRound, 0);
});

test("converge-gate: clearTransientUnlessSet keeps a transient result and clears every other one", async () => {
  const { clearTransientUnlessSet } = await import("../workers/converge-gate/worker.ts");
  const base = { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false, reviewStale: false };
  assertEquals(clearTransientUnlessSet({ ...base, convergeTransient: true, transientRetryRound: 2 } as any).transientRetryRound, 2);
  const cleared: any = clearTransientUnlessSet(base as any);
  assertEquals(cleared.convergeTransient, false);
  assertEquals(cleared.transientRetryRound, 0);
});

test("converge-gate #1179: a current-head accept is honoured while an agent-only thread is open, and the thread still gets its bounded resolution", async () => {
  const agentRoot = { isResolved: false, path: "a.ts", rootLogin: "jwulf", rootAssociation: "MEMBER" };
  const handler = await makeUnderTest({
    readThreads: async () => [{ ...agentRoot, bodies: ["Fixed in abc123.\n<!-- nano-agent -->"] }],
    readReviewBody: async () => CLOSER_LOOK,
    reviewCommitId: ASSESS_HEAD,
    headSha: ASSESS_HEAD,
    readComments: async () => [{ id: 1, body: `nano-assessment: accept ${ASSESS_HEAD}`, login: "alice", association: "MEMBER", createdAt: "" }],
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  // (a) the accept is honoured — no assessment escalation; (b) the open agent thread still blocks on
  // the recoverable ack-only route (bounded round-agent resolution), never a human escalation.
  assertEquals([out.convergeBlocked, out.convergeAckOnly], [true, true]);
  assertStringIncludes(out.convergeBlockReason, "1 unresolved agent-authored thread");
  assertEquals((out.convergeBlockReason ?? "").includes("needs a closer look"), false);
});

test("converge-gate #1179: WITHOUT an accept, closer-look + an open agent-only thread keeps the ack-only resolution round first (no assessment escalation)", async () => {
  const agentRoot = { isResolved: false, path: "a.ts", rootLogin: "jwulf", rootAssociation: "MEMBER" };
  const handler = await makeUnderTest({
    readThreads: async () => [{ ...agentRoot, bodies: ["Fixed in abc123.\n<!-- nano-agent -->"] }],
    readReviewBody: async () => CLOSER_LOOK,
    reviewCommitId: ASSESS_HEAD,
    headSha: ASSESS_HEAD,
    readComments: async () => [],
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals([out.convergeBlocked, out.convergeAckOnly], [true, true]);
  assertEquals((out as any).assessmentPending ?? false, false);
  assertStringIncludes(out.convergeBlockReason, "1 unresolved agent-authored thread");
  assertEquals((out.convergeBlockReason ?? "").includes("a human assessment"), false);
});

test("converge-gate #1593 review: ending an assessment wait hands the cleanup ITS recorded wait key (never a blanket clear)", async () => {
  const mem = memoryCloserLookStore();
  mem.rows.set("o/r#1", { phase: "awaiting", head: ASSESS_HEAD, jobKey: "P1", result: JSON.stringify({ readinessWaitKey: "o/r#1@wait:P1" }) });
  const keys: (string | undefined)[] = [];
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  const gate = makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: CLOSER_LOOK, commitId: ASSESS_HEAD }),
    readHeadSha: async () => ASSESS_HEAD,
    readComments: async () => [],
    closerLook: () => mem.store,
    endAssessmentRow: async (_a, _k, _p, waitKey) => {
      keys.push(waitKey);
    },
  });
  await gate({ ...JOB, jobKey: "T1" }, {} as any);
  assertEquals(keys, ["o/r#1@wait:P1"]);
});

test("converge-gate #1593 review: a recheck of a run parked before #1881 raises a new escalation and advances the generation", async () => {
  const mem = memoryCloserLookStore();
  const calls: string[] = [];
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  let comments: any[] = [];
  const gate = makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: CLOSER_LOOK, commitId: ASSESS_HEAD }),
    readHeadSha: async () => ASSESS_HEAD,
    readComments: async () => comments,
    closerLook: () => mem.store,
    endAssessmentRow: async () => {
      calls.push("exit");
    },
    advanceGeneration: async (_a, _k, _p, jk) => {
      calls.push(`advance:${jk}`);
      return true;
    },
  });
  // Timer recheck of a legacy park on the same unaccepted head: exit, then a human task — never a re-park.
  mem.rows.set("o/r#1", { phase: "awaiting", head: ASSESS_HEAD, jobKey: "1", result: "{}" });
  const out = await gate({ ...JOB, jobKey: "2" }, {} as any);
  assertEquals(isEscalation(out), true);
  assertStringIncludes(out.convergeBlockReason ?? "", "pushed no commit");
  assertEquals(calls, ["exit", "advance:2"]);
  // Accepted: a non-park exit advances the generation to this job after the outcome.
  calls.length = 0;
  comments = [{ id: 1, body: "nano-assessment: accept 68de21c", login: "jwulf", association: "MEMBER", createdAt: "" }];
  mem.rows.set("o/r#1", { phase: "awaiting", head: ASSESS_HEAD, jobKey: "2", result: "{}" });
  const done = await gate({ ...JOB, jobKey: "3" }, {} as any);
  assertEquals(done.assessmentPending === true, false);
  assertEquals(calls, ["exit", "advance:3"]);
});

test("converge-gate #1407 review: the replay-authorizing closer-look read waits for any open serialTx (no uncommitted record)", async () => {
  const { serialSection } = await import("./serialTx.ts");
  const mem = memoryCloserLookStore();
  let reads = 0;
  const store = { ...mem.store, read: (k: string) => (reads++, mem.store.read(k)) };
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  const gate = makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: CLEAN_REVIEW, commitId: ASSESS_HEAD }),
    readHeadSha: async () => ASSESS_HEAD,
    readComments: async () => [],
    closerLook: () => store,
  });
  // Another handler's transaction holds the process-wide queue (a park that may still roll back).
  let release!: () => void;
  const held = serialSection(() => new Promise<void>((r) => (release = r)));
  const run = gate({ ...JOB, jobKey: "J1" }, {} as any);
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(reads, 0);
  release();
  await held;
  await run;
  assert(reads >= 1);
});

test("converge-gate #1593 review: a duplicate delivery entering after its sibling ended the wait still advances the generation on a non-park outcome", async () => {
  const mem = memoryCloserLookStore();
  // The sibling already demoted the record: this delivery finds no 'awaiting' phase to exit.
  mem.rows.set("o/r#1", { phase: "escalated", head: ASSESS_HEAD, jobKey: "1", result: "{}" });
  const calls: string[] = [];
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  const gate = makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: CLOSER_LOOK, commitId: ASSESS_HEAD }),
    readHeadSha: async () => ASSESS_HEAD,
    readComments: async () => [{ id: 1, body: "nano-assessment: accept 68de21c", login: "jwulf", association: "MEMBER", createdAt: "" }],
    closerLook: () => mem.store,
    advanceGeneration: async (_a, _k, _p, jk) => {
      calls.push(`advance:${jk}`);
      return true;
    },
  });
  const out = await gate({ ...JOB, jobKey: "2" }, {} as any);
  assertEquals(out.assessmentPending === true, false);
  assertEquals(calls, ["advance:2"]);
});

test("converge-gate #1593 review: a non-park finalisation REJECTED because a duplicate delivery of the same job parked first replays that park", async () => {
  const mem = memoryCloserLookStore();
  mem.rows.set("o/r#1", { phase: "escalated", head: ASSESS_HEAD, jobKey: "1", result: "{}" });
  const parked = JSON.stringify({ convergeBlocked: true, assessmentPending: true, readinessWaitKey: "o/r#1@2" });
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  const gate = makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: CLOSER_LOOK, commitId: ASSESS_HEAD }),
    readHeadSha: async () => ASSESS_HEAD,
    readComments: async () => [{ id: 1, body: "nano-assessment: accept 68de21c", login: "jwulf", association: "MEMBER", createdAt: "" }],
    closerLook: () => mem.store,
    // The sibling delivery of job 2 parked (and stamped) while this one computed its non-park outcome.
    advanceGeneration: async () => {
      mem.rows.set("o/r#1", { phase: "awaiting", head: ASSESS_HEAD, jobKey: "2", result: parked });
      return false;
    },
  });
  const out = await gate({ ...JOB, jobKey: "2" }, {} as any);
  assertEquals(out.assessmentPending, true);
  assertEquals(out.readinessWaitKey, "o/r#1@2");
});

test("converge-gate #1593 review: a NON-park redelivery replay still advances the generation", async () => {
  const mem = memoryCloserLookStore();
  const blocked = JSON.stringify({ convergeBlocked: true, convergeBlockReason: "Convergence blocked: x", convergeAckOnly: false, reviewStale: false });
  mem.rows.set("o/r#1", { phase: "escalated", head: ASSESS_HEAD, jobKey: "2", result: blocked });
  const calls: string[] = [];
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  const gate = makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: CLOSER_LOOK, commitId: ASSESS_HEAD }),
    readHeadSha: async () => ASSESS_HEAD,
    readComments: async () => [],
    closerLook: () => mem.store,
    advanceGeneration: async (_a, _k, _p, jk) => {
      calls.push(`advance:${jk}`);
      return true;
    },
  });
  const out = await gate({ ...JOB, jobKey: "2" }, {} as any);
  assertEquals(out.convergeBlocked, true);
  assertEquals(calls, ["advance:2"]);
});

test("converge-gate #1593 review: an escalation whose finalisation is REJECTED never overwrites a sibling's committed park", async () => {
  const mem = memoryCloserLookStore();
  mem.rows.set("o/r#1", { phase: "awaiting", head: "0000000", jobKey: "1", result: "{}" });
  const parked = JSON.stringify({ convergeBlocked: true, assessmentPending: true, readinessWaitKey: "o/r#1@2" });
  let reads = 0;
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  const gate = makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: CLOSER_LOOK, commitId: ASSESS_HEAD }),
    readHeadSha: async () => ASSESS_HEAD,
    readComments: async () => [],
    // The sibling delivery of job 2 parks (and stamps) right after this one's closer-look read.
    closerLook: () => ({
      ...mem.store,
      read: (k: string) => {
        const r = mem.store.read(k);
        if (++reads === 2) mem.rows.set("o/r#1", { phase: "awaiting", head: ASSESS_HEAD, jobKey: "2", result: parked });
        return r;
      },
    }),
    endAssessmentRow: async () => {},
    advanceGeneration: async () => false,
  });
  const out = await gate({ ...JOB, jobKey: "2" }, {} as any);
  assertEquals(out.assessmentPending, true);
  assertEquals(mem.rows.get("o/r#1")?.phase, "awaiting");
});

test("converge-gate #1701: a nonempty summary fully backed by open routine threads → bounded remediation, not wait-answer", async () => {
  const handler = await makeUnderTest({
    readThreads: async () => [thread(false, [11]), { ...thread(false, [22]), bodies: ["y"] }],
    readReviewBody: async () => V2_OPEN_TWO,
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals([out.convergeBlocked, out.convergeAckOnly], [true, true]);
  assertStringIncludes(out.convergeBlockReason, "routed to bounded remediation");
});

test("converge-gate #1701: a summary with a finding NOT backed by a known thread still escalates", async () => {
  const handler = await makeUnderTest({
    readThreads: async () => [thread(false, [11])],
    readReviewBody: async () => V2_OPEN_TWO,
  });
  const out = await handler({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, {} as any);
  assertEquals([out.convergeBlocked, out.convergeAckOnly], [true, false]);
});

test("isSummaryThreadBacked #1701: known open threads back it; unknown link / closer look / unlinked item do not", async () => {
  const { isSummaryThreadBacked } = await import("./github.ts");
  assertEquals(isSummaryThreadBacked(V2_OPEN_TWO, [thread(false, [11]), thread(true, [22])]), true);
  assertEquals(isSummaryThreadBacked(V2_OPEN_TWO, [thread(false, [11])]), false);
  assertEquals(isSummaryThreadBacked(V2_OPEN_TWO.replace("(https://github.com/o/r/pull/1#discussion_r22)", ""), [thread(false, [11]), thread(false, [22])]), false);
  assertEquals(isSummaryThreadBacked(`🔵 Needs a closer look\n${V2_OPEN_TWO}`, [thread(false, [11]), thread(false, [22])]), false);
  assertEquals(isSummaryThreadBacked("### 🟡 Changes recommended", []), false);
});

test("record-answer hands the review agent the decided scope question with the answer (review r4996016060)", () => {
  const task = flat.match(/<bpmn:serviceTask\b[^>]*\bid="record-answer"[^>]*>.*?<\/bpmn:serviceTask>/);
  assert(task, "record-answer task missing");
  // The next review round consumes raw `answer`: a `yes` to the canonical "keep the closing keyword?"
  // question must not be read as a `yes` to the agent's own opposite-phrased question.
  assertStringIncludes(task[0], 'source="=(if scopePending = true and is defined(question) and question != null then answer + &#34;\\n\\n---\\nDecided question');
  assertStringIncludes(task[0], '+ question else answer)" target="answer"');
});

test("converge-gate #1881: a superseded delivery never returns a feedback/conflict round", async () => {
  const mem = memoryCloserLookStore();
  const { makeHandler } = await import("../workers/converge-gate/worker.ts");
  let owner = true;
  const gate = makeHandler({
    readThreads: async () => [],
    readReview: async () => ({ body: CLOSER_LOOK, commitId: ASSESS_HEAD }),
    readHeadSha: async () => ASSESS_HEAD,
    readComments: async () => [],
    closerLook: () => mem.store,
    readConflicting: async () => true,
    ownsRun: async () => owner,
  });
  assertEquals(isEscalation(await gate({ ...JOB, jobKey: "J1" }, {} as any)), true);
  owner = false;
  const next = await gate({ ...JOB, jobKey: "J2" }, {} as any);
  assertEquals(isFixRound(next), false);
  assertStringIncludes(next.convergeBlockReason ?? "", "superseded");
});

test("record-answer preserves the escalation answer in lastEscalationAnswer for the converge gate (#1881)", () => {
  const task = flat.match(/<bpmn:serviceTask\b[^>]*\bid="record-answer"[^>]*>.*?<\/bpmn:serviceTask>/);
  assert(task, "record-answer task missing");
  assertStringIncludes(task[0], '<zeebe:output source="=answer" target="lastEscalationAnswer" />');
  const shape = flat.match(/<nano:shape id="PrConvergeGateIn".*?<\/nano:shape>/);
  assert(shape, "gate shape missing");
  assertStringIncludes(shape[0], 'name="lastEscalationAnswer"');
  // Agent completions merge undeclared result keys into process state, so every agent task that
  // snapshots/restores scopeAnswer must snapshot/restore lastEscalationAnswer the same way.
  const guarded = [...flat.matchAll(/<bpmn:serviceTask\b[^>]*>.*?<\/bpmn:serviceTask>/g)].map((m) => m[0]).filter((t) => t.includes('target="guardScopeAnswer"'));
  assert(guarded.length > 0, "no scopeAnswer-guarded tasks");
  for (const t of guarded) {
    assertStringIncludes(t, '<zeebe:input source="=if is defined(lastEscalationAnswer) then lastEscalationAnswer else null" target="guardLastEscalationAnswer" />');
    assertStringIncludes(t, '<zeebe:output source="=guardLastEscalationAnswer" target="lastEscalationAnswer" />');
  }
});
