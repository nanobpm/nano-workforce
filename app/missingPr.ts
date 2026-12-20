// nano-workforce — Reconciliation of tracked PR rows whose PR went missing.
//
// Extracted from app/service.ts (issue #1473): one canonical home per poller pass/area, so
// unrelated changes no longer overlap on a single file. `app/service.ts` keeps only `pollOnce`.

import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { ABANDONED_STATUS, mintAbandonToken } from "./abandon.ts";
import { deriveFeatureDelivery, type FeatureRunStatus, featureRuns, foldCompletedFeatureRun, foldKeylessFeatureRun } from "./feature.ts";
import { runGh, useGh } from "./github.ts";
import { githubFetch } from "./githubTransient.ts";
import { isAmbiguousMergeSignal, isConfirmedMerged } from "./mergedTruth.ts";
import { withPrSubmitLock } from "./overlapOrdering.ts";
import { plans, planTasks } from "./plan.ts";
import { type ParsedPr, parsePr } from "./prParse.ts";
import { canonicalPrUrl, prs, prsTracking } from "./prSubmit.ts";
import { maybeStartRetro } from "./retro.ts";
import { now } from "./serviceConfig.ts";


/** Grace period before a `pr_key` whose `pull_requests` row is missing AND whose PR cannot be found on
 * GitHub is declared failed (issue #1089). Measured from the referencing row's `updated_at`. */
export const MISSING_PR_GRACE_MS = 60 * 60 * 1000;

/** What GitHub says about a PR whose `pull_requests` row is missing: a settled terminal, still `open`,
 * definitively `not_found`, or `null` when the lookup could not answer (transport hiccup / no token) —
 * an unknown answer never advances the grace clock into a failure verdict on its own. */
export type MissingPrLookup = "merged" | "closed" | "open" | "not_found" | null;

/** Classify a failed PR lookup (issue #1089). Only a PR-LEVEL miss is a definitive `not_found`:
 * gh's GraphQL "Could not resolve to a PullRequest" (the repository resolved, the number did not). A
 * repo-level "Could not resolve to a Repository", auth/permission errors, rate limits, 5xx and transport
 * failures are all UNKNOWN (`null`) — a token without access to a private repo also sees those, and
 * failing a healthy run on them would be fail-open. A token-mode 404 is ambiguous on its own (GitHub
 * masks a denied PR read as 404) and is classified by the caller only after confirming the token can
 * read the repo's PULL REQUESTS — repo metadata visibility alone does not prove PR access. */
export function classifyMissingPrError(err: unknown): "not_found" | null {
  const msg = err instanceof Error ? err.message : String(err);
  return /could not resolve to a pullrequest/i.test(msg) ? "not_found" : null;
}

/** Pure: classify a state-only PR read through the ONE canonical merge predicate
 * ({@link isConfirmedMerged}) — shared by both `lookupMissingPr` transports (issue #1222). */
export function classifyPrLookup(view: { state?: string | null; mergedAt?: string | null }): MissingPrLookup {
  const state = String(view.state ?? "").toUpperCase();
  if (isConfirmedMerged(view)) return "merged";
  // Any partial/contradictory merge signal (MERGED without mergedAt, mergedAt on an OPEN/CLOSED PR) or
  // an unrecognised state is UNKNOWN — never "merged" (a false landing) nor "open" (a false retraction).
  if (isAmbiguousMergeSignal(view)) return null;
  if (state === "CLOSED") return "closed";
  if (state === "OPEN") return "open";
  return null;
}

/** Default GitHub lookup for {@link reconcileMissingPrRows}: a LIGHTWEIGHT state-only read (`state`,
 * `mergedAt`) — never the full `fetchPrState` (rollup enrichment + thread GraphQL), since this runs per
 * missing key per pass. A token-mode 404 counts as `not_found` only when the SAME token can read the
 * repo's pull-request API (`GET /repos/{repo}/pulls`) — repo metadata visibility is not enough, since a
 * fine-grained PAT / App token can read metadata while PR reads are denied with a masked 404; otherwise (and on any other failure) the answer is unknown (`null`). */
export async function lookupMissingPr(
  repo: string,
  number: number,
  token: string,
  timeoutMs: number = MISSING_PR_LOOKUP_TIMEOUT_MS,
): Promise<MissingPrLookup> {
  try {
    if (await useGh()) {
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      const j = JSON.parse(await runGh(["pr", "view", String(number), "--repo", repo, "--json", "state,mergedAt"], { site: "service.lookup-missing-pr",
          timeoutMs,
        })) as {
        state?: string;
        mergedAt?: string | null;
      };
      return classifyPrLookup({ state: j.state, mergedAt: j.mergedAt });
    }
    if (!token) return null;
    const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" };
    // ONE deadline bounds the whole token-mode lookup (both requests and the body read).
    const signal = AbortSignal.timeout(timeoutMs);
    const r = await githubFetch(`https://api.github.com/repos/${repo}/pulls/${number}`, { site: "service.lookup-missing-pr", headers, signal });
    if (r.status === 404) {
      const probe = await githubFetch(`https://api.github.com/repos/${repo}/pulls?state=all&per_page=1`, { site: "service.lookup-missing-pr", headers, signal });
      return probe.ok ? "not_found" : null;
    }
    if (!r.ok) return null;
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const j = (await r.json()) as { merged?: boolean; merged_at?: string | null; state?: string };
    // REST: `merged` true ⇒ normalise to gh's MERGED; `merged` contradicting `state`/`merged_at` → unknown.
    if (j.merged === true && (j.state ?? "").toLowerCase() !== "closed") return null;
    return classifyPrLookup({ state: j.merged === true ? "MERGED" : j.state, mergedAt: j.merged_at ?? null });
  } catch (err) {
    return classifyMissingPrError(err);
  }
}

/** Minimum interval between GitHub lookups for the SAME missing key (issue #1089): an `open`/unknown key
 * is otherwise re-queried every poll pass forever. */
export const MISSING_PR_RECHECK_MS = 5 * 60 * 1000;
/** Hard deadline for ONE missing-PR lookup, across both transports (issue #1089): the lookup is awaited
 * by the self-scheduling poll loop, so an unbounded `gh`/HTTP call would stall every later pass. A
 * timeout is an UNKNOWN answer (`null`). */
export const MISSING_PR_LOOKUP_TIMEOUT_MS = 15 * 1000;
const missingPrLastChecked = new Map<string, number>();
/** PR keys the reconciler last saw DEFINITIVELY `not_found` on GitHub (issue #1089). `pollFeatureDelivery`
 * edge (1) must NOT re-enroll such a key: `submitPr` would insert a `converging` row for a PR that does not
 * exist, the key would then read as "known", and the grace-expiry verdict could never fail the run. Any
 * other answer (or a terminal write) clears the key. */
export const missingPrNotFound = new Set<string>();
/** PR keys whose LAST missing-PR lookup was UNKNOWN (`null`: outage, no token, timeout). Edge (1) must not
 * re-enroll these either: enrolling during an outage inserts a `converging` row whose key then reads as
 * "known", so a PR that turns out not to exist could never reach the grace-expiry verdict. Re-enrollment
 * waits for GitHub to POSITIVELY answer (issue #1089). */
export const missingPrUnverified = new Set<string>();

/** Insert a TERMINAL `pull_requests` row for a PR the app lost track of, so every reader (epic delivery,
 * feature rollup, run waiters) sees a settled state. `merged` lands; anything else is `abandoned` (the
 * resolved-not-landed terminal shared by both the delivery and PR terminal sets) with the reason on
 * `outcome`. Lost a race with a concurrent writer → the row exists, which is the goal. */
async function writeTerminalPrRow(
  data: DataLayer,
  prKey: string,
  status: "merged" | "abandoned",
  reason: string,
  rootRequestKey: string | null,
) {
  const parsed = parsePr(prKey);
  if (!parsed) return;
  // Serialize with `submitPr` on the SAME per-PR lock: a concurrent enrollment (e.g. converge-feature
  // calling submitPr mid-handoff) read "no row" and is awaiting metadata before its insert; without the
  // lock this terminal insert lands in that window and the submit's insert fails on the primary key.
  // Under the lock, whichever writer runs second re-reads the row and sees it.
  await withPrSubmitLock(prKey, () =>
    writeTerminalPrRowLocked(data, prKey, parsed, status, reason, rootRequestKey ?? prKey),
  );
}

async function writeTerminalPrRowLocked(
  data: DataLayer,
  prKey: string,
  parsed: ParsedPr,
  status: "merged" | "abandoned",
  reason: string,
  rootRequestKey: string,
) {
  const table = prs(data);
  if (await table.get(prKey)) return;
  const ts = now();
  try {
    await table.insert({
      pr_key: prKey,
      repo: parsed.repo,
      number: parsed.number,
      url: canonicalPrUrl(parsed.repo, parsed.number),
      status,
      outcome: reason,
      current_round: 0,
      abandon_token: mintAbandonToken(),
      merged_at: status === "merged" ? ts : null,
      // Same origin root `submitPr` / migration 037 persist (feature, else epic, else self-rooted), so
      // a recovered PR still appears in its lineage thread's drill-down.
      root_request_key: rootRequestKey,
      created_at: ts,
      updated_at: ts,
    });
  } catch (err) {
    if (await table.get(prKey)) return;
    throw err;
  }
}

/** Liveness reconcile for a MISSING `pull_requests` row (issue #1089). A `pr_key` referenced by a `done`
 * epic's slice or by a converging / mid-handoff feature run with no PR row would otherwise keep that run
 * non-terminal FOREVER (the `MISSING_PR_STATUS` in-flight sentinel; the feature's `PR record missing`),
 * hanging every run waiter. For each such key, ask GitHub:
 *   • merged → write a `merged` row; closed → write an `abandoned` row (reason `closed on GitHub`);
 *   • open / unknown → leave it (in flight is the truth; feature edge (1) re-enrolls it);
 *   • not found past {@link MISSING_PR_GRACE_MS} (since the referencing row's `updated_at`) → the slice
 *     gets an `abandoned` row with a reason, and the feature run is marked `failed` with that reason.
 * Idempotent and best-effort per key; never throws. */
export async function reconcileMissingPrRows(
  data: DataLayer,
  token: string,
  opts: {
    lookup?: (repo: string, number: number, token: string) => Promise<MissingPrLookup>;
    nowMs?: number;
    lastChecked?: Map<string, number>;
    notFound?: Set<string>;
    unverified?: Set<string>;
    /** When supplied, a recovered `merged` row runs the SAME idempotent merged-completion hook
     * (`maybeStartRetro`) as `retireTerminalReviewWait`, so a recovered last slice still starts its
     * epic's automatic retrospective. */
    engine?: EngineClient;
  } = {},
): Promise<void> {
  const lookup = opts.lookup ?? lookupMissingPr;
  const nowMs = opts.nowMs ?? Date.now();
  const lastChecked = opts.lastChecked ?? missingPrLastChecked;
  const notFound = opts.notFound ?? missingPrNotFound;
  const unverified = opts.unverified ?? missingPrUnverified;
  const known = new Set((await prs(data).all()).map((r) => r.pr_key));
  // pr_key → the newest referencing timestamp, plus the feature runs referencing it.
  // Each feature carries the incarnation we OBSERVED (process_key + status) for the guarded CAS fold.
  type FeatureRef = {
    featureKey: string;
    processKey: string | null;
    status: FeatureRunStatus;
    updatedAt: string;
  };
  // `featureRoot`/`planRoot`: the origin keys for the recovered row's `root_request_key` (feature first,
  // then epic, else self-rooted — the migration-037 precedence).
  const refs = new Map<
    string,
    { since: number; features: FeatureRef[]; featureRoot: string | null; planRoot: string | null }
  >();
  const note = (prKey: string, at: string | null | undefined, feature?: FeatureRef, planKey?: string) => {
    if (known.has(prKey)) return;
    const t = Date.parse(at ?? "");
    const e = refs.get(prKey) ?? {
      since: Number.isFinite(t) ? t : nowMs,
      features: [],
      featureRoot: null,
      planRoot: null,
    };
    if (Number.isFinite(t)) e.since = Math.max(e.since, t);
    if (feature) {
      e.features.push(feature);
      e.featureRoot ??= feature.featureKey;
    }
    if (planKey) e.planRoot ??= planKey;
    refs.set(prKey, e);
  };
  // One task read per pass (not one per done epic — that grows with settled history), filtered to
  // done epics' slices. Skip the read entirely when no epic is done.
  const donePlanKeys = new Set((await plans(data).find({ status: "done" })).map((p) => p.plan_key));
  if (donePlanKeys.size > 0) {
    for (const t of await planTasks(data).all()) {
      if (t.pr_key && donePlanKeys.has(t.plan_key)) note(t.pr_key, t.updated_at ?? t.created_at, undefined, t.plan_key);
    }
  }
  for (const status of ["converging", "opened"] as const) {
    for (const run of await featureRuns(data).find({ status })) {
      if (!run.pr_key) continue;
      if (status === "opened" && run.converge !== 1) continue;
      note(run.pr_key, run.updated_at ?? run.created_at, {
        featureKey: run.feature_key,
        processKey: run.process_key,
        status,
        updatedAt: run.updated_at,
      });
    }
  }
  // Drop stale verdicts for keys that are now tracked (or no longer referenced). Only after EVERY
  // reference (done-epic slices AND feature runs) is noted, or a throttled pass wipes live verdicts.
  for (const k of notFound) if (!refs.has(k)) notFound.delete(k);
  for (const k of unverified) if (!refs.has(k)) unverified.delete(k);
  for (const [prKey, ref] of refs) {
    try {
      const parsed = parsePr(prKey);
      if (!parsed) continue;
      const last = lastChecked.get(prKey);
      if (last !== undefined && nowMs - last < MISSING_PR_RECHECK_MS) continue;
      lastChecked.set(prKey, nowMs);
      const found = await lookup(parsed.repo, parsed.number, token);
      if (found === "not_found") notFound.add(prKey);
      else if (found !== null) notFound.delete(prKey);
      if (found === null) unverified.add(prKey);
      else unverified.delete(prKey);
      const root = ref.featureRoot ?? ref.planRoot;
      if (found === "merged" || found === "closed") lastChecked.delete(prKey);
      if (found === "merged") {
        await writeTerminalPrRow(data, prKey, "merged", RECOVERED_MERGED_OUTCOME, root);
      } else if (found === "closed") {
        await writeTerminalPrRow(data, prKey, "abandoned", "closed on GitHub (PR row was missing)", root);
      } else if (found === "not_found" && nowMs - ref.since >= MISSING_PR_GRACE_MS) {
        const reason = `PR ${prKey} not found on GitHub after ${MISSING_PR_GRACE_MS / 60000}m grace`;
        await writeTerminalPrRow(data, prKey, "abandoned", reason, root);
        // Referencing feature runs (keyed AND keyless) are folded `failed` by the idempotent sweep below,
        // which re-derives the fold from this PERSISTED row — so a crash after this write is recovered.
        lastChecked.delete(prKey);
        notFound.delete(prKey);
        unverified.delete(prKey);
        console.warn(`[poller] missing PR row: ${reason}`);
      }
    } catch (err) {
      console.error(`[poller] missing PR row ${prKey}: ${err}`);
    }
  }
  await sweepRecoveredPrRows(data, opts.engine);
}

/** `outcome` of a `merged` row this reconciler recovered (its retro hook is re-driven by the sweep). */
const RECOVERED_MERGED_OUTCOME = "merged on GitHub (PR row was missing)";

/** Idempotent follow-up to {@link reconcileMissingPrRows} (issue #1089): the terminal PR row is written
 * BEFORE the referencing keyless feature run is folded, and once the row exists the key is "known" and
 * never re-scanned. A failure or restart between the two writes would strand the run forever, so every
 * pass re-derives the fold from the PERSISTED row rather than from the in-pass lookup:
 *   • a KEYLESS converging / opened+converge run whose PR row is `merged`/`abandoned` is folded
 *     (`merged` → merged; a grace-expiry `abandoned` → failed with that reason; else → closed);
 *   • a KEYED run on a grace-expiry `abandoned` row is folded `failed` with that reason (guarded CAS);
 *   • a recovered `merged` slice of a done epic whose retro is unclaimed re-runs the fire-once `maybeStartRetro`, so a retro start
 *     that failed on the recovery pass is retried. Best-effort per row; never throws. */
async function sweepRecoveredPrRows(data: DataLayer, engine: EngineClient | undefined): Promise<void> {
  try {
    const rows = new Map((await prsTracking(data).all()).map((r) => [r.pr_key, r]));
    for (const status of ["converging", "opened"] as const) {
      for (const run of await featureRuns(data).find({ status })) {
        if (!run.pr_key) continue;
        if (status === "opened" && run.converge !== 1) continue;
        const row = rows.get(run.pr_key);
        const st = row?.derived_status;
        if (!row || (st !== "merged" && st !== ABANDONED_STATUS)) continue;
        try {
          const outcome = row.outcome ?? "";
          const missing = st === ABANDONED_STATUS && /^PR .* not found on GitHub/.test(outcome);
          if (run.process_key) {
            // A KEYED run is otherwise settled by delivery polling, which cannot know the PR went
            // missing — so only the grace-expiry `failed` verdict is replayed here (guarded CAS, #808).
            if (missing) await foldCompletedFeatureRun(data, run.feature_key, run.process_key, "failed", outcome, status);
            continue;
          }
          const { status: to, label } = missing
            ? { status: "failed", label: outcome }
            : deriveFeatureDelivery(st === "merged" ? "merged" : "closed");
          await foldKeylessFeatureRun(
            data,
            run.feature_key,
            { prKey: run.pr_key, status, updatedAt: run.updated_at },
            to,
            label,
          );
        } catch (err) {
          console.error(`[poller] keyless feature ${run.feature_key} fold: ${err}`);
        }
      }
    }
    if (!engine) return;
    const recovered = [...rows.values()].filter((r) => r.derived_status === "merged" && r.outcome === RECOVERED_MERGED_OUTCOME);
    if (recovered.length === 0) return;
    // Only done epics whose retro is still unclaimed: a started retro drops out, so this work is bounded
    // by pending retros, not by settled history. One hook call per plan (not per recovered slice).
    const pendingPlanKeys = new Set(
      (await plans(data).find({ status: "done" })).filter((p) => !p.retro_started_at).map((p) => p.plan_key),
    );
    if (pendingPlanKeys.size === 0) return;
    const recoveredKeys = new Set(recovered.map((r) => r.pr_key));
    const slicePerPlan = new Map<string, string>();
    for (const t of await planTasks(data).all()) {
      if (t.pr_key && pendingPlanKeys.has(t.plan_key) && recoveredKeys.has(t.pr_key) && !slicePerPlan.has(t.plan_key)) {
        slicePerPlan.set(t.plan_key, t.pr_key);
      }
    }
    // Fire-once (plan.retro_started_at guard) and never throws — mirrors retireTerminalReviewWait.
    for (const prKey of slicePerPlan.values()) await maybeStartRetro(data, engine, prKey);
  } catch (err) {
    console.error(`[poller] recovered PR row sweep: ${err}`);
  }
}
