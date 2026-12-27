// Issue #1418: the closer-look assessor (#1401) validated end to end against its two neighbours —
// #1370's acceptance reader (`acceptanceFor` + host-recorded steward grants) and #1380's
// deferred-follow-up contract (`parseDeferredSource` → `releaseGateItems` → release notes). Each
// module has its own unit tests; this file pins the COMBINED behaviour so a drift in any one seam
// (comment marker, grant row, follow-up body backlink) fails here.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { assert, assertEquals, assertStringIncludes } from "#test-assert";
import type { DataLayer } from "@nanobpm/urban";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { type AssessorGithub, applyAssessment, type normaliseAssessment } from "./closerLookAssessor.ts";
import { loadStewardGrants } from "./closerLookSteward.ts";
import { DEFERRED_LABEL, type DeferredIssue, knownLimitationsSection, parseDeferredSource, releaseGateItems } from "./deferredFollowUp.ts";
import { type AssessmentCarryReader, acceptanceFor } from "./humanAssessment.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const PR = "o/r#7";
const PR_URL = "https://github.com/o/r/pull/7";
const HEAD = "abcdef0123456789abcdef0123456789abcdef01";
const MERGE_HEAD = "1234567890abcdef1234567890abcdef12345678";
const VERDICT = "### 🔵 Needs a closer look\n\nThe retry loop may double-write on redelivery.";

async function withData(fn: (data: DataLayer) => Promise<void>): Promise<void> {
  const dir = testTmpDir("nwf-closer-look-integration-");
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    await app.db.table("pull_requests", "pr_key").insert({ pr_key: PR, repo: "o/r", number: 7, url: PR_URL, status: "waiting_merge", merge_requested: 1, created_at: "t", updated_at: "t" });
    await fn(app.db);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

function fakeGithub() {
  const issues: Array<{ repo: string; title: string; body: string; labels: string[] }> = [];
  const comments: Array<{ repo: string; number: number; body: string }> = [];
  const gh: AssessorGithub = {
    ensureLabel: async () => {},
    labelFollowUp: async () => {},
    createIssue: async (repo, issue) => {
      issues.push({ repo, ...issue });
      return { number: 100 + issues.length, url: `https://github.com/${repo}/issues/${100 + issues.length}` };
    },
    comment: async (repo, number, body) => {
      comments.push({ repo, number, body });
    },
    findIssueByMarker: async (repo, marker) => {
      const i = issues.findIndex((x) => x.repo === repo && x.body.includes(marker));
      return i < 0 ? null : { number: 101 + i, url: `https://github.com/${repo}/issues/${101 + i}` };
    },
    hasCommentWithMarker: async (repo, number, marker) => comments.some((c) => c.repo === repo && c.number === number && c.body.includes(marker)),
  };
  return { gh, issues, comments };
}

const ctx = (raw: Parameters<typeof normaliseAssessment>[0]) => ({ prKey: PR, repo: "o/r", prNumber: 7, head: HEAD, verdict: VERDICT, raw });
const ACCEPT = { decision: "accept", category: "performance", reason: "Bounded cost; an optimisation.", followUpTitle: "perf: cache lookup", followUpBody: "Cache it later." } as const;

/** The posted PR comments as the converge-gate reads them (posted under the operator's account). */
const asOperator = (bodies: string[]) => bodies.map((body, i) => ({ id: i + 1, login: "op", association: "OWNER", body, createdAt: "2026-01-01T00:00:00Z" }));

/** A carry reader where MERGE_HEAD is a clean merge from base on top of HEAD (identical PR-side diff). */
const cleanMerge: AssessmentCarryReader = {
  prSideDiff: async () => new Map([["app/x.ts", "@@ -1 +1 @@\n-a\n+b"]]),
  mergeOnly: async () => true,
};

test("accept → #1370's acceptance reader grants the exact head, and carries it across a clean merge from base", async () => {
  await withData(async (data) => {
    const { gh, comments } = fakeGithub();
    const out = await applyAssessment(data, gh, ctx(ACCEPT));
    assertEquals(out.assessorDecision, "accept");
    const posted = asOperator(comments.map((c) => c.body));
    const grants = await loadStewardGrants(data, PR, { reviewBody: VERDICT });
    assertEquals(await acceptanceFor(posted, HEAD, null, grants), { kind: "exact", acceptor: "op", method: "closer-look-assessor" });
    const carried = await acceptanceFor(posted, MERGE_HEAD, cleanMerge, grants);
    assertEquals(carried.kind, "carried");
    if (carried.kind === "carried") assertEquals(carried.from, HEAD.slice(0, 7));
    // A different review on the merge head was never assessed: the identical diff does not cover it (#2045).
    const other = await loadStewardGrants(data, PR, { reviewBody: "another review" });
    assertEquals(await acceptanceFor(posted, MERGE_HEAD, cleanMerge, other), { kind: "none" });
    // Without the host-recorded grant, the agent-attributed comment grants nothing (exact or carried).
    assertEquals(await acceptanceFor(posted, HEAD, null), { kind: "none" });
    assertEquals(await acceptanceFor(posted, MERGE_HEAD, cleanMerge), { kind: "none" });
  });
});

test("accept → a new PR commit on top of the accepted head is not carried", async () => {
  await withData(async (data) => {
    const { gh, comments } = fakeGithub();
    await applyAssessment(data, gh, ctx(ACCEPT));
    const grants = await loadStewardGrants(data, PR, { reviewBody: VERDICT });
    const newCommit: AssessmentCarryReader = { prSideDiff: cleanMerge.prSideDiff, mergeOnly: async () => false };
    assertEquals(await acceptanceFor(asOperator(comments.map((c) => c.body)), MERGE_HEAD, newCommit, grants), { kind: "none" });
  });
});

test("accept → the filed follow-up satisfies #1380's deferred contract and gates the next release", async () => {
  await withData(async (data) => {
    const { gh, issues } = fakeGithub();
    const out = await applyAssessment(data, gh, ctx(ACCEPT));
    assertEquals(issues.length, 1);
    assertEquals(issues[0].labels, [DEFERRED_LABEL]);
    // The backlink the release gate attributes the follow-up by.
    assertEquals(parseDeferredSource(issues[0].body), { prUrl: PR_URL, repo: "o/r", number: 7, sha7: HEAD.slice(0, 7) });
    const listed: DeferredIssue[] = [{ number: 101, url: String(out.followUpUrl), title: issues[0].title, body: issues[0].body, createdAt: "2026-01-02T00:00:00Z" }];
    // Source PR merged after the last release → one gate item, surfaced in the release notes.
    const lookups: Array<{ repo: string; number: number }> = [];
    const items = releaseGateItems(listed, (src) => {
      lookups.push({ repo: src.repo, number: src.number });
      return { mergedAt: "2026-01-03T00:00:00Z", inLastRelease: false };
    });
    assertEquals(lookups, [{ repo: "o/r", number: 7 }]);
    assertEquals(items.length, 1);
    assertEquals(items[0].sourcePr, PR_URL);
    assertEquals(items[0].url, "https://github.com/o/r/issues/101");
    assertStringIncludes(knownLimitationsSection(items), `- perf: cache lookup (https://github.com/o/r/issues/101, deferred from ${PR_URL} at ${HEAD.slice(0, 7)})`);
    // Already shipped in the last release, or not merged → does not block.
    assertEquals(releaseGateItems(listed, () => ({ mergedAt: "x", inLastRelease: true })), []);
    assertEquals(releaseGateItems(listed, () => null), []);
    // The read model the Deferred page/badge reads agrees with the gate's attribution.
    const rows = data.source().db.all<Record<string, unknown>>("SELECT issue_url, source_pr_url, source_sha7 FROM deferred_followups_open", []);
    assertEquals(rows.map((r) => ({ ...r })), [{ issue_url: "https://github.com/o/r/issues/101", source_pr_url: PR_URL, source_sha7: HEAD.slice(0, 7) }]);
  });
});

test("send-back and security escalation: no acceptance for the reader, no deferred follow-up for the gate", async () => {
  for (const raw of [
    { decision: "send-back", category: "correctness", reason: "Real bug.", instruction: "Guard the redelivery." },
    { decision: "accept", category: "security", reason: "Token leak, but fine." },
  ] as const) {
    await withData(async (data) => {
      const { gh, issues, comments } = fakeGithub();
      const out = await applyAssessment(data, gh, ctx(raw));
      assert(out.convergeBlocked);
      assertEquals(issues.length, 0);
      assertEquals(comments.length, 0);
      assertEquals(await acceptanceFor(asOperator([]), HEAD, cleanMerge, await loadStewardGrants(data, PR, { reviewBody: VERDICT })), { kind: "none" });
      assertEquals(data.source().db.all("SELECT 1 FROM deferred_followups_open", []).length, 0);
    });
  }
});
