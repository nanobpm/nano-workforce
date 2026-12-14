// nano-workforce — `merged` comes ONLY from GitHub ground truth (issue #1222).
//
// THE DEFECT. A feature run and its PR row were recorded `merged` while the PR was still OPEN (and
// CONFLICTING) on GitHub (https://github.com/nanobpm/nano-workforce/pull/1137). The merge worker's gh
// transport classified ANY `gh pr merge` exit 0 that didn't mention a merge queue as `merged` — but
// gh also exits 0 when it merely hands the PR to auto-merge / a queue — so the loop wrote the terminal
// `merges.outcome='merged'` audit row and routed to `pr.mark-merged`, which stamped the row with no
// check of its own. The `merged` audit row then pinned `derived_status = merged` even after a fresh
// convergence loop reopened the PR.
//
// THE CLASS GUARD. One predicate ({@link isMergedOnGitHub}) decides "has this PR merged", read from a
// live GitHub `PrState` (`merged` ⇐ `state = MERGED` / `merged_at` set). Every `merged` writer routes
// through it: `classifyPrLiveness` (the liveness-gated writers), `mergePr` (verifies a gh/REST success
// against a fresh read), and `pr.mark-merged` (re-verifies before stamping). Never infer `merged` from
// "accepted", "queued", "converged" or a process path. {@link retractFalseMerge} is the ONE repair for
// a row that was recorded `merged` while GitHub says the PR is still open — used by the reopen of a
// fresh loop (submitPr) and the poller's self-heal pass ({@link healFalseMerges}).
import type { DataLayer } from "@nanobpm/urban";
import type { PrState } from "./github.ts";
import { parsePr } from "./prParse.ts";

/** THE predicate: GitHub reports this PR as merged. `null` (unreadable) is never merged. */
export function isMergedOnGitHub(st: Pick<PrState, "merged"> | null | undefined): boolean {
  return st?.merged === true;
}

/** The audit outcome a retracted (falsely recorded) `merged` audit row is rewritten to. Kept in the
 * trail (never deleted) so the false landing stays visible to an operator. */
export const MERGE_RETRACTED_OUTCOME = "merged-retracted";

/** Retract every `merged` signal for a PR that GitHub reports OPEN: rewrite its `merges.outcome =
 * 'merged'` audit row(s) to {@link MERGE_RETRACTED_OUTCOME} and clear the row's `merged_at`, so the
 * merge-aware `derived_status` stops reading `merged`. When the base `status` is itself `merged`, it
 * is reset to `statusAfter` (the live status of a reopened loop, or `abandoned` for a row with no live
 * loop) and the operator acknowledgement is cleared. Idempotent. Returns true when anything changed. */
export async function retractFalseMerge(
  data: DataLayer,
  prKey: string,
  reason: string,
  statusAfter: string,
): Promise<boolean> {
  const ts = new Date().toISOString();
  let changed = false;
  const merges = data.table("merges", "id");
  for (const row of await merges.find({ pr_key: prKey, outcome: "merged" })) {
    await merges.update(row.id, {
      outcome: MERGE_RETRACTED_OUTCOME,
      detail: `${String(row.detail ?? "")} — retracted: ${reason}`.slice(0, 1000),
    });
    changed = true;
  }
  const prs = data.table("pull_requests", "pr_key");
  const pr = await prs.get(prKey);
  if (pr) {
    const patch: Record<string, unknown> = {};
    if (pr.merged_at != null) patch.merged_at = null;
    if (pr.status === "merged") {
      patch.status = statusAfter;
      patch.outcome = reason;
      patch.acknowledged_at = null;
    }
    if (Object.keys(patch).length > 0) {
      await prs.update(prKey, { ...patch, updated_at: ts });
      changed = true;
    }
  }
  // A feature run's `merged` is a projection of its PR's status (`deriveFeatureDelivery`); put it back
  // on the `converging` reconcile path so `pollFeatureDelivery` re-derives it from the corrected row.
  const runs = data.table("feature_runs", "feature_key");
  for (const run of await runs.find({ pr_key: prKey, status: "merged" })) {
    await runs.update(run.feature_key, {
      status: "converging",
      delivery_label: "merge retracted (PR still open on GitHub)",
      acknowledged_at: null,
      updated_at: ts,
    });
    changed = true;
  }
  return changed;
}

/** Self-heal pass (the poller's class guard): every PR recorded landed — base `status = 'merged'`,
 * `merged_at` set, or a `merges` `merged` audit row — that GitHub reports OPEN is retracted. Throttled
 * per PR (`recheckMs`, default 6 h) and capped per pass so a large history never floods GitHub. A
 * GitHub-confirmed merge is immutable, so it is recorded durably (`pr_merge_verifications`)
 * and that PR is never read again — the GitHub read load is bounded by the UNVERIFIED rows, not the
 * whole merged history, and a restart does not re-sweep. An unreadable read leaves the row alone
 * (never retract on doubt). Returns the retracted keys. */
export async function healFalseMerges(
  data: DataLayer,
  readState: (repo: string, number: number) => Promise<PrState | null>,
  opts: { lastChecked?: Map<string, number>; nowMs?: number; recheckMs?: number; maxPerPass?: number } = {},
): Promise<string[]> {
  const lastChecked = opts.lastChecked ?? healLastChecked;
  const nowMs = opts.nowMs ?? Date.now();
  const recheckMs = opts.recheckMs ?? 6 * 60 * 60 * 1000;
  const maxPerPass = opts.maxPerPass ?? 10;
  const keys = new Set<string>();
  const verifications = data.table("pr_merge_verifications", "pr_key");
  const verified = new Set((await verifications.find({})).map((r) => String(r.pr_key)));
  const prs = data.table("pull_requests", "pr_key");
  for (const r of await prs.find({ status: "merged" })) keys.add(String(r.pr_key));
  for (const r of await prs.find({})) if (r.merged_at != null) keys.add(String(r.pr_key));
  for (const r of await data.table("merges", "id").find({ outcome: "merged" })) keys.add(String(r.pr_key));
  for (const key of verified) keys.delete(key);
  const healed: string[] = [];
  let checked = 0;
  for (const key of keys) {
    if (checked >= maxPerPass) break;
    const last = lastChecked.get(key);
    if (last !== undefined && nowMs - last < recheckMs) continue;
    const parsed = parsePr(key);
    if (!parsed) continue;
    checked++;
    lastChecked.set(key, nowMs);
    const st = await readState(parsed.repo, parsed.number).catch(() => null);
    if (st === null) continue;
    if (isMergedOnGitHub(st)) {
      // Immutable ground truth: persist it so this PR is never re-read (survives a restart).
      await verifications.insert({ pr_key: key, verified_at: new Date(nowMs).toISOString() });
      lastChecked.delete(key);
      continue;
    }
    if (st.state !== "open") continue;
    // A live loop owns a non-`merged` base status (left untouched); a base status that IS the false
    // `merged` has no loop behind it, so it settles `abandoned` (operator can re-run the PR).
    const reason = "recorded merged but GitHub reports the PR OPEN (self-heal, issue #1222)";
    if (await retractFalseMerge(data, key, reason, "abandoned")) {
      healed.push(key);
    }
  }
  return healed;
}

/** Per-process throttle for {@link healFalseMerges}. */
const healLastChecked = new Map<string, number>();
