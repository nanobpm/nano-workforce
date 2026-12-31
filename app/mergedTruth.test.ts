// Issue #1222: a PR/feature was recorded `merged` while the PR was still OPEN on GitHub. `merged` may
// only ever be written from GitHub ground truth — these tests pin the class guard.
import { chmodSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertEquals } from "#test-assert";
import { memDataFor } from "../test/worldDb.ts";
import { recordMergedOnce } from "./mergeAudit.ts";
import { mergePr, type PrState } from "./github.ts";
import { healFalseMerges, isAmbiguousMergeSignal, isMergedOnGitHub, landedRevision, MERGE_RETRACTED_OUTCOME, retractFalseMerge } from "./mergedTruth.ts";

/** Put a fake `gh` on PATH whose `pr merge` exits 0 (as gh does when it only ENABLES auto-merge or
 * hands the PR to a merge queue / Mergify without saying so) and whose `pr view` reports `prState`. */
async function withFakeGh(prState: "OPEN" | "MERGED", run: () => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
  const merged = prState === "MERGED" ? '"2026-12-01T15:58:19Z"' : "null";
  const script = [
    "#!/bin/sh",
    'if [ "$1" = "--version" ]; then echo "gh version 2.60.0 (2026-01-01)"; exit 0; fi',
    'if [ "$1" = "pr" ] && [ "$2" = "merge" ]; then exit 0; fi',
    `if [ "$1" = "pr" ] && [ "$2" = "view" ]; then echo '{"state":"${prState}","mergedAt":${merged},"mergeStateStatus":"DIRTY","statusCheckRollup":[],"isDraft":false,"headRefOid":"abc","baseRefName":"main"}'; exit 0; fi`,
    "echo '{}'",
  ].join("\n");
  writeFileSync(join(dir, "gh"), script);
  chmodSync(join(dir, "gh"), 0o755);
  const prevPath = process.env.PATH;
  const prevMode = process.env.NANO_PR_GITHUB_TRANSPORT;
  process.env.PATH = `${dir}:${prevPath ?? ""}`;
  process.env.NANO_PR_GITHUB_TRANSPORT = "gh";
  try {
    await run();
  } finally {
    process.env.PATH = prevPath;
    if (prevMode === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = prevMode;
  }
}

test("#1222 red: a `gh pr merge` exit 0 while GitHub still reports the PR OPEN is NOT `merged`", async () => {
  await withFakeGh("OPEN", async () => {
    const res = await mergePr("acme/widgets", 1137, "", { method: "squash", admin: false });
    assertEquals(res?.outcome, "queued");
  });
});

test("#1222: a `gh pr merge` exit 0 that GitHub confirms MERGED is `merged`", async () => {
  await withFakeGh("MERGED", async () => {
    const res = await mergePr("acme/widgets", 1137, "", { method: "squash", admin: false });
    assertEquals(res?.outcome, "merged");
  });
});

// ── retract / reset-on-new-loop / self-heal (real migrated schema) ─────────────────────────────


/** A real-table DataLayer over the WHOLE shipping migration set. */
function freshData() {
  const files = readdirSync(fileURLToPath(new URL("../db/migrations", import.meta.url)))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const { data, db } = memDataFor(files);
  return { data, raw: db };
}

function seedFalselyMerged(raw: DatabaseSync, prKey: string, status = "merged") {

  const [repo, n] = prKey.split("#");
  const ts = "2026-12-01T15:58:19Z";
  raw
    .prepare(
      `INSERT INTO pull_requests (pr_key, repo, number, url, status, current_round, merged_at, acknowledged_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    )
    .run(prKey, repo, Number(n), `https://github.com/${repo}/pull/${n}`, status, ts, ts, ts, ts);
  raw
    .prepare(`INSERT INTO merges (pr_key, outcome, method, detail, at) VALUES (?, 'merged', 'squash', 'merged', ?)`)
    .run(prKey, ts);
  raw
    .prepare(
      `INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, pr_key, created_at, updated_at) VALUES (?, ?, 1134, 'u', 'main', 'merged', ?, ?, ?)`,
    )
    .run(`${prKey}-feature`, repo, prKey, ts, ts);
}

const row = (raw: DatabaseSync, sql: string, ...args: (string | number)[]) =>
  raw.prepare(sql).get(...args) as Record<string, unknown>;

// biome-ignore lint/plugin: partial PrState — the predicate reads only merged/state
const prState = (s: Partial<PrState>) => s as PrState;

test("isMergedOnGitHub: only a GitHub-reported merge counts", () => {
  assertEquals(isMergedOnGitHub(null), false);
  assertEquals(isMergedOnGitHub(prState({ merged: false, state: "open" })), false);
  assertEquals(isMergedOnGitHub(prState({ merged: true, state: "merged" })), true);
});

test("#1222: a new loop resets a falsely-merged terminal row (audit retracted, merged_at/ack cleared)", async () => {
  const { data, raw } = freshData();
  seedFalselyMerged(raw, "o/r#1137");
  assertEquals(await retractFalseMerge(data, "o/r#1137", "new loop", "converging"), true);
  const pr = row(raw, "SELECT status, merged_at, acknowledged_at FROM pull_requests WHERE pr_key = ?", "o/r#1137");
  assertEquals(pr.status, "converging");
  assertEquals(pr.merged_at, null);
  assertEquals(pr.acknowledged_at, null);
  assertEquals(row(raw, "SELECT COUNT(*) AS c FROM merges WHERE outcome = 'merged'").c, 0);
  assertEquals(row(raw, "SELECT COUNT(*) AS c FROM merges WHERE outcome = ?", MERGE_RETRACTED_OUTCOME).c, 1);
  assertEquals(row(raw, "SELECT status FROM feature_runs WHERE pr_key = ?", "o/r#1137").status, "converging");
  // Idempotent.
  assertEquals(await retractFalseMerge(data, "o/r#1137", "new loop", "converging"), false);
});

test("#1222: self-heal retracts a merged row GitHub reports OPEN, leaves a real merge alone", async () => {
  const { data, raw } = freshData();
  seedFalselyMerged(raw, "o/r#1137");
  seedFalselyMerged(raw, "o/r#9");
  const healed = await healFalseMerges(
    data,
    async (_repo, n) => (n === 1137 ? "open" : "merged"),
    { lastChecked: new Map() },
  );
  assertEquals(healed, ["o/r#1137"]);
  assertEquals(row(raw, "SELECT status FROM pull_requests WHERE pr_key = ?", "o/r#1137").status, "abandoned");
  assertEquals(row(raw, "SELECT status FROM pull_requests WHERE pr_key = ?", "o/r#9").status, "merged");
  assertEquals(row(raw, "SELECT COUNT(*) AS c FROM merges WHERE outcome = 'merged' AND pr_key = 'o/r#9'").c, 1);
});

test("#1222: self-heal never retracts on an unreadable GitHub state, and throttles re-checks", async () => {
  const { data, raw } = freshData();
  seedFalselyMerged(raw, "o/r#1137");
  const lastChecked = new Map<string, number>();
  let reads = 0;
  const unreadable = async () => {
    reads++;
    return null;
  };
  assertEquals(await healFalseMerges(data, unreadable, { lastChecked, nowMs: 1000 }), []);
  assertEquals(row(raw, "SELECT status FROM pull_requests WHERE pr_key = ?", "o/r#1137").status, "merged");
  assertEquals(await healFalseMerges(data, unreadable, { lastChecked, nowMs: 2000 }), []);
  assertEquals(reads, 1);
});

test("#1222: a GitHub-confirmed merge is persisted and never read again (even after a restart)", async () => {
  const { data, raw } = freshData();
  seedFalselyMerged(raw, "o/r#9");
  let reads = 0;
  const merged = async () => {
    reads++;
    return "merged" as const;
  };
  assertEquals(await healFalseMerges(data, merged, { lastChecked: new Map(), nowMs: 1000 }), []);
  assertEquals(reads, 1);
  assertEquals(row(raw, "SELECT COUNT(*) AS c FROM pr_merge_verifications WHERE pr_key = ?", "o/r#9").c, 1);
  // A fresh throttle map (a restart) well past the recheck window still does not re-read it.
  assertEquals(await healFalseMerges(data, merged, { lastChecked: new Map(), nowMs: 1000 + 365 * 864e5 }), []);
  assertEquals(reads, 1);
});

test("#1222 review: retraction never overwrites a feature run re-seeded by startFeature", async () => {
  const { data, raw } = freshData();
  seedFalselyMerged(raw, "o/r#1137");
  // startFeature re-seeded the run (no longer `merged`) between the healer's lookup and its write.
  raw.prepare("UPDATE feature_runs SET status = 'running' WHERE pr_key = ?").run("o/r#1137");
  assertEquals(await retractFalseMerge(data, "o/r#1137", "heal", "abandoned"), true);
  assertEquals(row(raw, "SELECT status FROM feature_runs WHERE pr_key = ?", "o/r#1137").status, "running");
});

test("#1222 review: a failed repair rolls back atomically so the next heal pass re-selects the PR", async () => {
  const { data, raw } = freshData();
  seedFalselyMerged(raw, "o/r#1137");
  raw.exec(`CREATE TRIGGER fail_feature BEFORE UPDATE ON feature_runs BEGIN SELECT RAISE(ABORT, 'boom'); END`);
  let threw = false;
  await retractFalseMerge(data, "o/r#1137", "heal", "abandoned").catch(() => {
    threw = true;
  });
  assertEquals(threw, true);
  assertEquals(row(raw, "SELECT COUNT(*) AS c FROM merges WHERE outcome = 'merged'").c, 1);
  assertEquals(row(raw, "SELECT status FROM pull_requests WHERE pr_key = ?", "o/r#1137").status, "merged");
});

test("#1222 review: throttled keys do not consume the per-pass cap (no starvation)", async () => {
  const { data, raw } = freshData();
  seedFalselyMerged(raw, "o/r#1");
  seedFalselyMerged(raw, "o/r#2");
  const lastChecked = new Map<string, number>([["o/r#1", 1000]]);
  const seen: number[] = [];
  await healFalseMerges(data, async (_r, n) => (seen.push(n), null), { lastChecked, nowMs: 2000, maxPerPass: 1 });
  assertEquals(seen, [2]);
});

test("#2099 review: due-again unreadable PRs never starve a later one past the per-pass cap", async () => {
  const { data, raw } = freshData();
  for (const n of [1, 2, 3]) seedFalselyMerged(raw, `o/r#${n}`);
  const seen: number[] = [];
  const opts = { lastChecked: new Map<string, number>(), recheckMs: 5000, retryMs: 1000, maxPerPass: 2 };
  for (const nowMs of [10_000, 20_000, 30_000, 40_000]) await healFalseMerges(data, async (_r, n) => (seen.push(n), null), { ...opts, nowMs });
  // Least recently checked first; PRs last read in the same pass keep key order.
  assertEquals(seen, [1, 2, 3, 1, 2, 1, 3, 1]);
});

test("#1222: a real merge recorded concurrently with the GitHub read aborts the self-heal repair", async () => {
  const { data, raw } = freshData();
  seedFalselyMerged(raw, "o/r#1137", "converging");
  raw.prepare("UPDATE pull_requests SET merged_at = NULL WHERE pr_key = ?").run("o/r#1137");
  raw.prepare("UPDATE feature_runs SET status = 'converging' WHERE pr_key = ?").run("o/r#1137");
  const healed = await healFalseMerges(
    data,
    async () => {
      // Interleaving: GitHub said OPEN, then pr.mark-merged confirmed and recorded a real merge.
      raw
        .prepare("UPDATE pull_requests SET status = 'merged', merged_at = '2026-12-02T00:00:00Z', updated_at = '2026-12-02T00:00:00Z' WHERE pr_key = ?")
        .run("o/r#1137");
      raw.prepare("UPDATE merges SET detail = 'real', at = '2026-12-02T00:00:00Z' WHERE pr_key = ?").run("o/r#1137");
      return "open";
    },
    { lastChecked: new Map() },
  );
  assertEquals(healed, []);
  assertEquals(row(raw, "SELECT status FROM pull_requests WHERE pr_key = ?", "o/r#1137").status, "merged");
  assertEquals(row(raw, "SELECT COUNT(*) AS c FROM merges WHERE outcome = 'merged'").c, 1);
});

test("#1222: retractFalseMerge with a stale revision changes nothing; a fresh one repairs", async () => {
  const { data, raw } = freshData();
  seedFalselyMerged(raw, "o/r#1137");
  const stale = await landedRevision(data, "o/r#1137");
  raw.prepare("UPDATE merges SET detail = 'real', at = 'x' WHERE pr_key = ?").run("o/r#1137");
  assertEquals(await retractFalseMerge(data, "o/r#1137", "new loop", "converging", stale), false);
  assertEquals(row(raw, "SELECT COUNT(*) AS c FROM merges WHERE outcome = 'merged'").c, 1);
  const fresh = await landedRevision(data, "o/r#1137");
  assertEquals(await retractFalseMerge(data, "o/r#1137", "new loop", "converging", fresh), true);
});

test("#1222 review: the self-heal selects a feature-only false landing (no PR/audit merged signal)", async () => {
  const { data, raw } = freshData();
  seedFalselyMerged(raw, "o/r#1300", "converging");
  raw.prepare(`UPDATE pull_requests SET merged_at = NULL WHERE pr_key = 'o/r#1300'`).run();
  raw.prepare(`UPDATE merges SET outcome = 'merged-retracted' WHERE pr_key = 'o/r#1300'`).run();
  raw.prepare(`UPDATE pull_requests SET acknowledged_at = '2026-12-01T00:00:00Z', outcome = 'old' WHERE pr_key = 'o/r#1300'`).run();
  const healed = await healFalseMerges(data, async () => "open", { lastChecked: new Map(), nowMs: 1000 });
  assertEquals(healed, ["o/r#1300"]);
  assertEquals(row(raw, `SELECT status FROM feature_runs WHERE pr_key = ?`, "o/r#1300").status, "converging");
  const pr = row(raw, `SELECT status, outcome, acknowledged_at FROM pull_requests WHERE pr_key = ?`, "o/r#1300");
  assertEquals(pr.status, "converging");
  // #1823 review: the feature-only correction is visible on the PR row, not silent.
  assertEquals(pr.acknowledged_at, null);
  assertEquals(pr.outcome === "old", false);
});

test("#1222 review: a stale OPEN repair never retracts a merge the self-heal durably verified", async () => {
  const { data, raw } = freshData();
  seedFalselyMerged(raw, "o/r#9");
  const rev = await landedRevision(data, "o/r#9");
  // The self-heal confirms MERGED and records it WITHOUT moving the landed revision.
  assertEquals(await healFalseMerges(data, async () => "merged", { lastChecked: new Map() }), []);
  assertEquals(await landedRevision(data, "o/r#9"), rev);
  assertEquals(await retractFalseMerge(data, "o/r#9", "stale open", "converging", rev), false);
  assertEquals(row(raw, "SELECT status FROM pull_requests WHERE pr_key = ?", "o/r#9").status, "merged");
  assertEquals(row(raw, "SELECT COUNT(*) AS c FROM merges WHERE outcome = 'merged' AND pr_key = 'o/r#9'").c, 1);
});

test("#1222 review: a confirmed merge whose audit write is a no-op still fences a stale OPEN repair", async () => {
  const { data, raw } = freshData();
  seedFalselyMerged(raw, "o/r#11");
  const rev = await landedRevision(data, "o/r#11");
  // pr.merge confirms MERGED; a `merged` audit row already exists, so recordMergedOnce writes no row.
  assertEquals(await recordMergedOnce(data, { pr_key: "o/r#11", method: "squash", detail: "real", at: "2026-12-03T00:00:00Z" }), false);
  assertEquals(await landedRevision(data, "o/r#11"), rev);
  assertEquals(await retractFalseMerge(data, "o/r#11", "stale open", "abandoned", rev), false);
  assertEquals(row(raw, "SELECT COUNT(*) AS c FROM merges WHERE outcome = 'merged' AND pr_key = 'o/r#11'").c, 1);
  assertEquals(row(raw, "SELECT status FROM pull_requests WHERE pr_key = ?", "o/r#11").status, "merged");
});

for (const variant of ["audit-only", "merged_at-only"] as const) {
  test(`#1222 review: retracting a ${variant} landing on a live base status clears the acknowledgement`, async () => {
    const { data, raw } = freshData();
    seedFalselyMerged(raw, "o/r#12", "merging");
    raw.prepare("UPDATE pull_requests SET acknowledged_at = '2026-12-01T00:00:00Z' WHERE pr_key = 'o/r#12'").run();
    if (variant === "audit-only") raw.prepare("UPDATE pull_requests SET merged_at = NULL WHERE pr_key = 'o/r#12'").run();
    else raw.prepare("UPDATE merges SET outcome = 'merged-retracted' WHERE pr_key = 'o/r#12'").run();
    assertEquals(await retractFalseMerge(data, "o/r#12", "open", "abandoned"), true);
    const pr = row(raw, "SELECT status, acknowledged_at FROM pull_requests WHERE pr_key = ?", "o/r#12");
    assertEquals(pr.status, "merging");
    assertEquals(pr.acknowledged_at, null);
  });
}

test("#1222 review: isAmbiguousMergeSignal flags partial/contradictory merge reads only", () => {
  assertEquals(isAmbiguousMergeSignal({ state: "MERGED", mergedAt: null }), true);
  assertEquals(isAmbiguousMergeSignal({ state: "OPEN", mergedAt: "2026-12-01T00:00:00Z" }), true);
  assertEquals(isAmbiguousMergeSignal({ state: "CLOSED", mergedAt: "2026-12-01T00:00:00Z" }), true);
  assertEquals(isAmbiguousMergeSignal({ state: "MERGED", mergedAt: "2026-12-01T00:00:00Z" }), false);
  assertEquals(isAmbiguousMergeSignal({ state: "OPEN", mergedAt: null }), false);
  assertEquals(isAmbiguousMergeSignal({ state: "CLOSED", mergedAt: null }), false);
});

test("#1511 review: retracting a false landing restores the run's issue-settle eligibility", async () => {
  const { data, raw } = freshData();
  seedFalselyMerged(raw, "o/r#1511");
  raw.prepare("UPDATE feature_runs SET process_key = 'p1' WHERE pr_key = ?").run("o/r#1511");
  // A settle started on the false landing (its check then saw an unmerged PR and ended), plus an
  // unrelated pre-release sentinel that must survive.
  raw.prepare("INSERT INTO feature_issue_settles (feature_key, run_process_key, settle_key, created_at) VALUES (?, 'p1', 'k-settle', 't')").run("o/r#1511-feature");
  raw.prepare("INSERT INTO feature_issue_settles (feature_key, run_process_key, settle_key, created_at) VALUES ('o/r#1-feature', 'p0', 'pre-1511', 't')").run();
  assertEquals(await retractFalseMerge(data, "o/r#1511", "heal", "abandoned"), true);
  assertEquals(row(raw, "SELECT COUNT(*) AS n FROM feature_issue_settles WHERE feature_key = ?", "o/r#1511-feature").n, 0);
  assertEquals(row(raw, "SELECT COUNT(*) AS n FROM feature_issue_settles WHERE settle_key = 'pre-1511'").n, 1);
  // Review (#1527): the released instance is recorded as retired, so its delayed job ends quietly.
  assertEquals(row(raw, "SELECT COUNT(*) AS n FROM feature_issue_settle_retirements WHERE settle_key = 'k-settle'").n, 1);
  assertEquals(row(raw, "SELECT COUNT(*) AS n FROM feature_issue_settle_retirements WHERE settle_key = 'pre-1511'").n, 0);
});

test("#1527 review: retracting a false landing also releases THAT incarnation's pre-1511 sentinel", async () => {
  const { data, raw } = freshData();
  seedFalselyMerged(raw, "o/r#1511");
  raw.prepare("UPDATE feature_runs SET process_key = 'p1' WHERE pr_key = ?").run("o/r#1511");
  raw.prepare("INSERT INTO feature_issue_settles (feature_key, run_process_key, settle_key, created_at) VALUES (?, 'p1', 'pre-1511', 't')").run("o/r#1511-feature");
  assertEquals(await retractFalseMerge(data, "o/r#1511", "heal", "abandoned"), true);
  assertEquals(row(raw, "SELECT COUNT(*) AS n FROM feature_issue_settles WHERE feature_key = ?", "o/r#1511-feature").n, 0);
  assertEquals(row(raw, "SELECT COUNT(*) AS n FROM feature_issue_settle_retirements WHERE settle_key = 'pre-1511'").n, 0);
});

test("#1235 red: a failed ground-truth read is retried soon, not parked for the full recheck window", async () => {
  const { data, raw } = freshData();
  seedFalselyMerged(raw, "o/r#1137");
  const lastChecked = new Map<string, number>();
  let reads = 0;
  let answer: "open" | null = null;
  const read = async () => {
    reads++;
    return answer;
  };
  assertEquals(await healFalseMerges(data, read, { lastChecked, nowMs: 0 }), []);
  assertEquals(row(raw, "SELECT status FROM pull_requests WHERE pr_key = ?", "o/r#1137").status, "merged");
  // GitHub recovers: the PR is re-read after the short failure backoff, well inside the 6 h window.
  answer = "open";
  assertEquals(await healFalseMerges(data, read, { lastChecked, nowMs: 10 * 60 * 1000 }), ["o/r#1137"]);
  assertEquals(reads, 2);
  assertEquals(row(raw, "SELECT status FROM pull_requests WHERE pr_key = ?", "o/r#1137").status, "abandoned");
});

test("#1235 red: a merge recorded on a PR GitHub reports CLOSED unmerged is retracted and surfaced as closed", async () => {
  const { data, raw } = freshData();
  seedFalselyMerged(raw, "o/r#1137");
  assertEquals(await healFalseMerges(data, async () => "closed", { lastChecked: new Map() }), ["o/r#1137"]);
  const pr = row(raw, "SELECT status, merged_at, acknowledged_at FROM pull_requests WHERE pr_key = ?", "o/r#1137");
  assertEquals(pr.status, "closed");
  assertEquals(pr.merged_at, null);
  assertEquals(pr.acknowledged_at, null);
  assertEquals(row(raw, "SELECT COUNT(*) AS c FROM merges WHERE outcome = 'merged'").c, 0);
  assertEquals(row(raw, "SELECT status FROM feature_runs WHERE pr_key = ?", "o/r#1137").status, "converging");
});

test("#1235 red: a merge retracted after recording on a live loop surfaces the correction on the row", async () => {
  const { data, raw } = freshData();
  seedFalselyMerged(raw, "o/r#1137", "converging");
  assertEquals(await healFalseMerges(data, async () => "open", { lastChecked: new Map() }), ["o/r#1137"]);
  const pr = row(raw, "SELECT status, outcome, acknowledged_at, merged_at FROM pull_requests WHERE pr_key = ?", "o/r#1137");
  assertEquals(pr.status, "converging");
  assertEquals(pr.merged_at, null);
  assertEquals(pr.acknowledged_at, null);
  assertEquals(String(pr.outcome).includes("OPEN"), true);
});
