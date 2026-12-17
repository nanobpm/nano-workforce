// Issue #1359: deferred-from-review follow-ups — the canonical body/label, the backlink parser, the
// per-repo release-gate mode, and the gate's "merged since the last release" filter.
import assert from "node:assert/strict";
import { test } from "node:test";
import { followUpIssue } from "./autoAccept.ts";
import {
  DEFERRED_LABEL,
  type DeferredIssue,
  deferredFollowUpBody,
  fileDeferredFollowUp,
  isLabelAlreadyExists,
  knownLimitationsSection,
  parseDeferredSource,
  releaseGateItems,
  releaseGateListing,
  releaseGateMode,
} from "./deferredFollowUp.ts";

const HEAD = "68de21cabcdef0123456789abcdef0123456789a";

test("#1359 body starts with the backlink, then the finding summary and why it was deferred", () => {
  const body = deferredFollowUpBody({ prUrl: "https://github.com/o/r/pull/7", head: HEAD, summary: "naming nit", reason: "round cap", extra: "<!-- m -->" });
  assert.ok(body.startsWith("Deferred from https://github.com/o/r/pull/7 at 68de21c\n"));
  assert.ok(body.indexOf("naming nit") < body.indexOf("round cap"));
  assert.ok(body.includes("<!-- m -->"));
  assert.deepEqual(parseDeferredSource(body), { prUrl: "https://github.com/o/r/pull/7", repo: "o/r", number: 7, sha7: "68de21c" });
  assert.equal(parseDeferredSource("no backlink here"), null);
});

test("#1359 the round-cap follow-up uses the one canonical body (backlink first, marker kept)", () => {
  const issue = followUpIssue({ prKey: "o/r#7", prUrl: "https://github.com/o/r/pull/7", head: HEAD, round: 3, findings: "a\nb" });
  assert.ok(issue.body.startsWith("Deferred from https://github.com/o/r/pull/7 at 68de21c"));
  assert.ok(issue.body.includes("nwf:auto-accept-followup o/r#7@"));
  assert.ok(issue.body.includes("> a\n> b"));
});

test("#1359 fileDeferredFollowUp ensures the label on demand, then files the labelled issue", async () => {
  const calls: string[] = [];
  const made = await fileDeferredFollowUp(
    {
      async ensureLabel(repo, label) {
        calls.push(`label ${repo} ${label.name}`);
      },
      async createIssue(repo, issue) {
        calls.push(`issue ${repo} ${issue.labels.join(",")} ${issue.body.split("\n")[0]}`);
        return { number: 9, url: "" };
      },
    },
    "o/r",
    { title: "t", prUrl: "https://github.com/o/r/pull/7", head: HEAD, summary: "s", reason: "why" },
  );
  assert.deepEqual(calls, [`label o/r ${DEFERRED_LABEL}`, `issue o/r ${DEFERRED_LABEL} Deferred from https://github.com/o/r/pull/7 at 68de21c`]);
  assert.equal(made.url, "https://github.com/o/r/issues/9");
  assert.ok(isLabelAlreadyExists(new Error("GitHub POST repos/o/r/labels → 422 already_exists")));
  assert.ok(!isLabelAlreadyExists(new Error("→ 500")));
});

test("#1359 release-gate mode is per repo and defaults to approval", () => {
  assert.equal(releaseGateMode("o/r", undefined), "approval");
  assert.equal(releaseGateMode("O/R", "x/y=approval, o/r=notes"), "notes");
  assert.equal(releaseGateMode("o/r", "o/r=bogus"), "approval");
});

test("#1359 gate items: only follow-ups whose source PR merged since the last release", () => {
  const issue = (n: number, pr: number): DeferredIssue => ({
    number: n,
    url: `https://github.com/o/r/issues/${n}`,
    title: `f${n}`,
    body: deferredFollowUpBody({ prUrl: `https://github.com/o/r/pull/${pr}`, head: HEAD, summary: "s", reason: "r" }),
    createdAt: "2026-12-01T00:00:00Z",
  });
  const merged: Record<number, string | null> = { 1: "2026-12-10T00:00:00Z", 2: "2026-11-01T00:00:00Z", 3: null };
  const issues = [issue(12, 3), issue(11, 2), issue(10, 1), { ...issue(13, 1), body: "hand-filed, no backlink" }];
  const items = releaseGateItems(issues, (s) => merged[s.number] ?? null, "2026-12-01T00:00:00Z");
  assert.deepEqual(items.map((i) => i.number), [10]);
  // No release yet: every merged source counts.
  assert.deepEqual(releaseGateItems(issues, (s) => merged[s.number] ?? null, null).map((i) => i.number), [10, 11]);
  assert.ok(knownLimitationsSection(items).startsWith("## Known limitations\n\n- f10 (https://github.com/o/r/issues/10"));
  assert.equal(knownLimitationsSection([]), "");
  assert.ok(releaseGateListing(items).startsWith("#10 f10"));
});
