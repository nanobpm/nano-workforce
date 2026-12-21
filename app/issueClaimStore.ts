// nano-workforce — durable side of the cross-instance issue claim (issue #1349, PR #1669 review).
//
// `issue_claims` (migration 240) records, per run, the assignment THIS run added — written before the
// GitHub write, so ownership survives a lost job completion. The poller pass {@link pollIssueClaims} is
// the ONE terminal reconciliation for claims: it releases the claim of every run that ended without
// closing its issue (cancelled through any door, superseded, abandoned, failed) and retries a release
// whose GitHub call failed, until removal is confirmed. A completed run whose issue closed keeps its
// assignment as the record (`retained`).
import type { DataLayer } from "@nanobpm/urban";
import { effectiveDeliveryRunStatus } from "./deliveryGraphRun.ts";
import { activeStatusesFor, trackingTargetFor } from "./instanceTracking.ts";
import { type ClaimIo, type ClaimLedger, type ClaimLedgerState, releaseIssueClaim, withClaimLock } from "./issueClaim.ts";
import type { RunLiveness } from "./repoLockReconciler.ts";
import { graphRunKeyOfLock } from "./repoLockStore.ts";

/** States in which a run still owns (or may own) an assignment it added. */
const OWNING: readonly ClaimLedgerState[] = ["claiming", "held", "release_pending"];
const CLAIM_STATES: readonly ClaimLedgerState[] = [...OWNING, "released", "retained"];

export interface IssueClaimRow {
  repo: string;
  issue_number: number;
  run_key: string;
  state: string;
  /** The acquiring process instance at snapshot time; re-validated under the claim lock. */
  instance_key?: string | null;
}

/** The production {@link ClaimLedger} over the app DB. */
export function dbClaimLedger(data: DataLayer): ClaimLedger {
  return {
    async owns(runKey, repo, issueNumber) {
      const rows = await data
        .open()
        .query<{ state: string }>(`SELECT "state" FROM "issue_claims" WHERE "repo" = ? COLLATE NOCASE AND "issue_number" = ? AND "run_key" = ?`, [
          repo,
          issueNumber,
          runKey,
        ]);
      return rows.some((r) => OWNING.some((s) => s === r.state));
    },
    async state(runKey, repo, issueNumber) {
      const rows = await data
        .open()
        .query<{ state: string }>(`SELECT "state" FROM "issue_claims" WHERE "repo" = ? COLLATE NOCASE AND "issue_number" = ? AND "run_key" = ?`, [
          repo,
          issueNumber,
          runKey,
        ]);
      const st = rows[0]?.state;
      return CLAIM_STATES.find((s) => s === st) ?? null;
    },
    async mark(runKey, repo, issueNumber, state, instance, priorHolders, login) {
      await data
        .open()
        .exec(
          `INSERT INTO "issue_claims" ("repo","issue_number","run_key","state","updated_at","instance_key","prior_holders","claim_login") VALUES (?,?,?,?,?,?,?,?)
             ON CONFLICT ("repo","issue_number","run_key") DO UPDATE SET "state" = excluded."state", "updated_at" = excluded."updated_at",
               "instance_key" = COALESCE(excluded."instance_key", "issue_claims"."instance_key"),
               "prior_holders" = COALESCE(excluded."prior_holders", "issue_claims"."prior_holders"),
               "claim_login" = COALESCE(excluded."claim_login", "issue_claims"."claim_login")`,
          [repo, issueNumber, runKey, state, new Date().toISOString(), instance ?? null, priorHolders ? JSON.stringify(priorHolders) : null, login ?? null],
        );
    },
    async priorHolders(runKey, repo, issueNumber) {
      const rows = await data
        .open()
        .query<{ prior_holders: string | null }>(
          `SELECT "prior_holders" FROM "issue_claims" WHERE "repo" = ? COLLATE NOCASE AND "issue_number" = ? AND "run_key" = ?`,
          [repo, issueNumber, runKey],
        );
      const raw = rows[0]?.prior_holders;
      if (!raw) return null;
      try {
        const parsed: unknown = JSON.parse(raw);
        return Array.isArray(parsed) && parsed.every((x) => typeof x === "string") ? parsed : null;
      } catch {
        return null;
      }
    },
    async claimLogin(runKey, repo, issueNumber) {
      const rows = await data
        .open()
        .query<{ claim_login: string | null }>(`SELECT "claim_login" FROM "issue_claims" WHERE "repo" = ? COLLATE NOCASE AND "issue_number" = ? AND "run_key" = ?`, [
          repo,
          issueNumber,
          runKey,
        ]);
      return rows[0]?.claim_login ?? null;
    },
    async instance(runKey, repo, issueNumber) {
      const rows = await data
        .open()
        .query<{ instance_key: string | null }>(
          `SELECT "instance_key" FROM "issue_claims" WHERE "repo" = ? COLLATE NOCASE AND "issue_number" = ? AND "run_key" = ?`,
          [repo, issueNumber, runKey],
        );
      return rows[0]?.instance_key ?? null;
    },
    async currentInstance(runKey) {
      const rows = await data.open().query<{ process_key: string | null }>(`SELECT "process_key" FROM "feature_runs" WHERE "feature_key" = ?`, [runKey]);
      if (rows[0]) return rows[0].process_key ?? null;
      return (await currentPrRun(data, runKey))?.instance ?? (await currentGateCallerRun(data, runKey))?.instance ?? null;
    },
    async currentRun(runKey) {
      const rows = await data
        .open()
        .query<{ launched_at: string | null; process_key: string | null }>(`SELECT "launched_at","process_key" FROM "feature_runs" WHERE "feature_key" = ?`, [runKey]);
      const row = rows[0];
      if (row) return { launch: row.launched_at ?? null, instance: row.process_key ?? null };
      // A PR-target claim (issue #1667) is keyed by the convergence loop's `prKey`: fence it on the PR
      // run's bound instance so a delayed job from a cancelled/replaced loop never re-assigns the PR.
      return (await currentPrRun(data, runKey)) ?? (await currentGateCallerRun(data, runKey));
    },
    async currentLaunch(runKey) {
      const rows = await data.open().query<{ launched_at: string | null }>(`SELECT "launched_at" FROM "feature_runs" WHERE "feature_key" = ?`, [runKey]);
      return rows[0]?.launched_at ?? null;
    },
  };
}

/** The convergence run currently bound to a PR key (`pull_requests.process_key`), or `null` when the
 *  key names no PR run. A PR run has no launch generation, so `launch` is always `null`. */
async function currentPrRun(data: DataLayer, prKey: string): Promise<{ launch: string | null; instance: string | null } | null> {
  const rows = await data.open().query<{ process_key: string | number | null }>(`SELECT "process_key" FROM "pull_requests" WHERE "pr_key" = ?`, [prKey]);
  const row = rows[0];
  return row ? { launch: null, instance: row.process_key == null ? null : String(row.process_key) } : null;
}

/** The run currently bound to a claim-gate caller's run key (issue #1668, PR #1792 review): a plan-fanout
 *  epic (`plan:<planKey>` → `plans.process_key`) or a delivery-graph agent step (its node-qualified lock
 *  key → the graph run's `delivery_graph_runs.process_key`). Both keys are reused by a relaunch, so the
 *  gate's claim is bound to the CALLER's instance and fenced against this one. Neither run has a launch
 *  generation (`launch` is `null`); `null` when the key names neither. */
export async function currentGateCallerRun(data: DataLayer, runKey: string): Promise<{ launch: string | null; instance: string | null } | null> {
  const asKey = (v: string | number | null | undefined): string | null => (v == null ? null : String(v));
  if (runKey.startsWith(PLAN_CLAIM_RUN_KEY_PREFIX)) {
    const rows = await data.open().query<{ process_key: string | number | null }>(`SELECT "process_key" FROM "plans" WHERE "plan_key" = ?`, [runKey.slice(PLAN_CLAIM_RUN_KEY_PREFIX.length)]);
    // Only a real plan row answers here: a graph step key such as `plan:deploy:n0:lock` (graph run key
    // `plan:deploy`) also carries the prefix, and must fall through to the graph lookup (PR #1792 review).
    if (rows[0]) return { launch: null, instance: asKey(rows[0].process_key) };
  }
  const graph = graphRunKeyOfLock(runKey);
  if (graph === null) return null;
  const rows = await data.open().query<{ process_key: string | number | null }>(`SELECT "process_key" FROM "delivery_graph_runs" WHERE "run_key" = ?`, [graph]);
  return rows[0] ? { launch: null, instance: asKey(rows[0].process_key) } : null;
}

/** The claim run-key prefix of a plan-fanout epic (`plan:<planKey>`, set by `issue-claim-call`). */
export const PLAN_CLAIM_RUN_KEY_PREFIX = "plan:";

/** The claims a pass must look at: every row still owning an assignment. */
export async function owningIssueClaims(data: DataLayer): Promise<IssueClaimRow[]> {
  return await data
    .open()
    .query<IssueClaimRow>(`SELECT "repo","issue_number","run_key","state","instance_key" FROM "issue_claims" WHERE "state" IN ('claiming','held','release_pending')`);
}

export interface IssueClaimReconcileDeps {
  claims(): Promise<IssueClaimRow[]>;
  ledger: ClaimLedger;
  io: ClaimIo;
  /** `instanceKey` is the claim row's acquiring instance (PR #1792 review): a liveness source that knows
   *  its run's current instance reports a claim acquired by a SUPERSEDED instance as `ended`. */
  liveness(runKey: string, instanceKey?: string | null): Promise<RunLiveness>;
  issueState(repo: string, issueNumber: number): Promise<"open" | "closed" | null>;
  /** Bounds a pass's GitHub work (issue #1696); defaults to {@link DEFAULT_CLAIM_PASS_LIMITS}. */
  limits?: Partial<ClaimPassLimits>;
  /** Per-row backoff after a failed issue read/release; shared across passes (issue #1696). */
  backoff?: ClaimBackoff;
  /** Scan cursor shared across passes: each pass starts where the last one was cut off, so a budget-
   *  consuming prefix cannot starve later rows (e.g. `release_pending`) forever (issue #1696). */
  cursor?: ClaimScanCursor;
  now?: () => number;
}

/** Per-pass bounds so a GitHub outage cannot stretch the self-scheduling poll pass (issue #1696). */
export interface ClaimPassLimits {
  /** Max rows that may touch GitHub in one pass; the rest wait for the next pass. */
  maxRows: number;
  /** Wall-clock budget for one pass; rows past it wait for the next pass. */
  budgetMs: number;
  /** Consecutive GitHub failures after which the pass stops early (likely outage). */
  outageAfter: number;
  /** First backoff after a failure; doubles per consecutive failure up to `maxBackoffMs`. */
  baseBackoffMs: number;
  maxBackoffMs: number;
}

export const DEFAULT_CLAIM_PASS_LIMITS: ClaimPassLimits = {
  maxRows: 20,
  budgetMs: 60_000,
  outageAfter: 3,
  baseBackoffMs: 60_000,
  maxBackoffMs: 30 * 60_000,
};

/** Row key → backoff state. In-memory: a restart only forgets backoff, never a release decision. */
export type ClaimBackoff = Map<string, { failures: number; until: number }>;

/** Rotating scan start, keyed by row so inserts/deletes between passes don't skip rows. */
export interface ClaimScanCursor {
  nextKey: string | null;
}

export interface IssueClaimReconcileResult {
  released: { repo: string; issueNumber: number; runKey: string }[];
  retained: { repo: string; issueNumber: number; runKey: string }[];
  pending: { repo: string; issueNumber: number; runKey: string }[];
  /** Rows left for a later pass: backing off, over the row/time budget, or after an early outage stop. */
  deferred: number;
}

/** One idempotent pass. A `release_pending` row is retried whatever its run's state (its release already
 *  ran); a `claiming`/`held` row is settled only once its run has ENDED (unknown is never ended): a closed
 *  issue retains the assignment, an open one is released. An unreadable issue state is left for the next
 *  pass — never a guessed release. */
export async function reconcileIssueClaims(deps: IssueClaimReconcileDeps): Promise<IssueClaimReconcileResult> {
  const out: IssueClaimReconcileResult = { released: [], retained: [], pending: [], deferred: 0 };
  const lim = { ...DEFAULT_CLAIM_PASS_LIMITS, ...deps.limits };
  const now = deps.now ?? Date.now;
  const backoff = deps.backoff ?? new Map();
  const start = now();
  let touched = 0;
  let consecutiveFailures = 0;
  let stop = false;
  const fail = (key: string) => {
    const prev = backoff.get(key)?.failures ?? 0;
    const delay = Math.min(lim.maxBackoffMs, lim.baseBackoffMs * 2 ** prev);
    backoff.set(key, { failures: prev + 1, until: now() + delay });
    consecutiveFailures += 1;
    if (consecutiveFailures >= lim.outageAfter) stop = true;
  };
  const ok = (key: string) => {
    backoff.delete(key);
    consecutiveFailures = 0;
  };
  const keyOf = (row: IssueClaimRow) => `${row.run_key}|${row.repo}|${Number(row.issue_number)}`;
  const all = await deps.claims();
  // Prune backoff for rows no longer owned (settled elsewhere) so the shared map stays bounded.
  const live = new Set(all.map(keyOf));
  for (const k of [...backoff.keys()]) if (!live.has(k)) backoff.delete(k);
  const cursor = deps.cursor ?? { nextKey: null };
  const at = cursor.nextKey === null ? -1 : all.findIndex((r) => keyOf(r) === cursor.nextKey);
  const rows = at > 0 ? [...all.slice(at), ...all.slice(0, at)] : all;
  let cutAt: string | null = null;
  for (const row of rows) {
    const key = keyOf(row);
    if (stop || touched >= lim.maxRows || now() - start >= lim.budgetMs) {
      if (cutAt === null) cutAt = key;
      out.deferred += 1;
      continue;
    }
    if ((backoff.get(key)?.until ?? 0) > now()) {
      out.deferred += 1;
      continue;
    }
    // A replacement run reuses the run key under a new instance (PR #1669 review): the row is still the
    // snapshotted one only if its acquiring instance is unchanged too.
    const sameInstance = async () => (await deps.ledger.instance(row.run_key, row.repo, Number(row.issue_number))) === (row.instance_key ?? null);
    const id = { repo: row.repo, issueNumber: Number(row.issue_number), runKey: row.run_key };
    if (row.state !== "release_pending") {
      if ((await deps.liveness(row.run_key, row.instance_key ?? null)) !== "ended") continue;
      touched += 1;
      const st = await deps.issueState(id.repo, id.issueNumber);
      if (st === null) {
        fail(key);
        continue;
      }
      if (st === "closed") {
        ok(key);
        const kept = await withClaimLock(id.repo, id.issueNumber, async () => {
          if ((await deps.ledger.state(id.runKey, id.repo, id.issueNumber)) !== row.state) return false;
          if ((await deps.liveness(row.run_key, row.instance_key ?? null)) !== "ended") return false;
          if (!(await sameInstance())) return false;
          await deps.ledger.mark(id.runKey, id.repo, id.issueNumber, "retained");
          return true;
        });
        if (kept) out.retained.push(id);
        continue;
      }
    } else touched += 1;
    const ref = { ledger: deps.ledger, runKey: id.runKey };
    // Re-validate under the claim lock (PR #1669 review): while this pass awaited GitHub, the same run key
    // may have been restarted and re-acquired the row. Release only if the row is still in the snapshotted
    // state and (for a non-pending row) its run is still ended.
    let stale = false;
    const guard = async () => {
      const now = await deps.ledger.state(id.runKey, id.repo, id.issueNumber);
      stale = now !== row.state || !(await sameInstance()) || (row.state !== "release_pending" && (await deps.liveness(row.run_key, row.instance_key ?? null)) !== "ended");
      return !stale;
    };
    if (await releaseIssueClaim(deps.io, id.repo, id.issueNumber, true, ref, guard)) {
      ok(key);
      out.released.push(id);
    } else if (!stale) {
      fail(key);
      out.pending.push(id);
    }
  }
  cursor.nextKey = cutAt;
  return out;
}

/** Issue #1668: a delivery-graph agent step claims under its node-qualified key
 *  (`<graphRunKey>:<element>:lock`), which no feature/PR/plan row tracks. Resolve it through its graph
 *  run's DERIVED status — so a cancelled, failed or finished graph releases the step's claim — and defer
 *  every other key to `base`. */
export function withGraphStepClaimLiveness(
  data: DataLayer,
  base: (runKey: string) => Promise<RunLiveness>,
): (runKey: string, instanceKey?: string | null) => Promise<RunLiveness> {
  return async (runKey, instanceKey) => {
    const owner = graphRunKeyOfLock(runKey);
    if (owner === null) {
      // A plan relaunch reuses `plan:<planKey>` under a new process instance too (PR #1792 review): a claim
      // the superseded instance acquired settles even while the replacement is live or waiting in preflight.
      if (instanceKey && runKey.startsWith(PLAN_CLAIM_RUN_KEY_PREFIX)) {
        const plans = await data
          .open()
          .query<{ process_key: string | number | null }>(`SELECT "process_key" FROM "plans" WHERE "plan_key" = ?`, [runKey.slice(PLAN_CLAIM_RUN_KEY_PREFIX.length)]);
        const current = plans[0]?.process_key;
        if (current != null && String(current) !== "" && String(current) !== String(instanceKey)) return "ended";
      }
      return await base(runKey);
    }
    const gv = trackingTargetFor("delivery_graph_runs");
    const rows = await data
      .open()
      .query<{ status: string; derived_status: string; engine_mismatch: string | null; process_key: string | null }>(
        `SELECT "status", "${gv.statusColumn}" AS "derived_status", "engine_mismatch", "process_key" FROM "${gv.view}" WHERE "run_key" = ?`,
        [owner],
      );
    const row = rows[0];
    if (!row) return await base(runKey);
    // A relaunch reuses the graph run key under a new process instance (PR #1792 review): a claim the
    // previous instance acquired is superseded, so it settles even while the replacement is live. A claim
    // the replacement re-acquired carries the new instance key and stays live; the reconciler's
    // under-lock `sameInstance` check keeps a re-owned row from being released mid-pass.
    if (instanceKey && row.process_key && String(row.process_key) !== String(instanceKey)) return "ended";
    return activeStatusesFor("delivery_graph_runs").includes(effectiveDeliveryRunStatus(row)) ? "live" : "ended";
  };
}

/** Backoff shared by every poller pass in this process (issue #1696). */
const pollerClaimBackoff: ClaimBackoff = new Map();
const pollerClaimCursor: ClaimScanCursor = { nextKey: null };

/** The poller pass: best-effort, logs and never throws. */
export async function pollIssueClaims(data: DataLayer, deps: Pick<IssueClaimReconcileDeps, "io" | "liveness" | "issueState">): Promise<void> {
  try {
    const r = await reconcileIssueClaims({ claims: () => owningIssueClaims(data), ledger: dbClaimLedger(data), backoff: pollerClaimBackoff, cursor: pollerClaimCursor, ...deps });
    for (const x of r.released) console.log(`[poller] issue-claim ${x.repo}#${x.issueNumber} ${x.runKey}: run ended -> claim released (#1349)`);
    for (const x of r.pending) console.warn(`[poller] issue-claim ${x.repo}#${x.issueNumber} ${x.runKey}: release not confirmed, will retry (#1349)`);
    if (r.deferred > 0) console.warn(`[poller] issue-claim reconcile: ${r.deferred} claim(s) deferred to a later pass (backoff/budget, #1696)`);
  } catch (err) {
    console.error(`[poller] issue-claim reconcile: ${err instanceof Error ? err.message : String(err)}`);
  }
}
