// Issue #1565: the follow-up harvest's case-insensitive parent-history lookups
// (`feature_key = ? COLLATE NOCASE` on feature_runs / followup_prior_runs) must be
// index-backed, not a full-table scan per branch-only candidate.
import { test } from "node:test";
import { assert } from "#test-assert";
import { computeDb } from "../test/computeDb.ts";

function plan(sql: string, params: unknown[]): string {
  return computeDb()
    .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params)
    .map((r) => r.detail)
    .join("\n");
}

test("feature_runs parent lookup by feature_key COLLATE NOCASE uses an index", () => {
  const p = plan("SELECT restarts, pr_key FROM feature_runs WHERE feature_key = ? COLLATE NOCASE LIMIT 2", ["O/R#1"]);
  assert(p.includes("idx_feature_runs_feature_key_nocase"), p);
});

test("followup_prior_runs parent lookup by feature_key COLLATE NOCASE uses an index", () => {
  const p = plan("SELECT 1 FROM followup_prior_runs WHERE feature_key = ? COLLATE NOCASE AND pr_key <> ? COLLATE NOCASE LIMIT 1", ["O/R#1", "o/r#2"]);
  assert(p.includes("idx_followup_prior_runs_feature_key_nocase"), p);
});
