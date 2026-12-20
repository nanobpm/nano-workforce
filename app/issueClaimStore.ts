// nano-workforce — durable side of the cross-instance issue claim (issue #1349, PR #1669 review).
//
// `issue_claims` (migration 240) records, per run, the assignment THIS run added — written before the
// GitHub write, so ownership survives a lost job completion. The poller pass {@link pollIssueClaims} is
// the ONE terminal reconciliation for claims: it releases the claim of every run that ended without
// closing its issue (cancelled through any door, superseded, abandoned, failed) and retries a release
// whose GitHub call failed, until removal is confirmed. A completed run whose issue closed keeps its
// assignment as the record (`retained`).
import type { DataLayer } from "@nanobpm/urban";
import { type ClaimIo, type ClaimLedger, type ClaimLedgerState, releaseIssueClaim, withClaimLock } from "./issueClaim.ts";
import type { RunLiveness } from "./repoLockReconciler.ts";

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
      return rows[0]?.process_key ?? null;
    },
    async currentRun(runKey) {
      const rows = await data
        .open()
        .query<{ launched_at: string | null; process_key: string | null }>(`SELECT "launched_at","process_key" FROM "feature_runs" WHERE "feature_key" = ?`, [runKey]);
      const row = rows[0];
      return row ? { launch: row.launched_at ?? null, instance: row.process_key ?? null } : null;
    },
    async currentLaunch(runKey) {
      const rows = await data.open().query<{ launched_at: string | null }>(`SELECT "launched_at" FROM "feature_runs" WHERE "feature_key" = ?`, [runKey]);
      return rows[0]?.launched_at ?? null;
    },
  };
}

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
  liveness(runKey: string): Promise<RunLiveness>;
  issueState(repo: string, issueNumber: number): Promise<"open" | "closed" | null>;
}

export interface IssueClaimReconcileResult {
  released: { repo: string; issueNumber: number; runKey: string }[];
  retained: { repo: string; issueNumber: number; runKey: string }[];
  pending: { repo: string; issueNumber: number; runKey: string }[];
}

/** One idempotent pass. A `release_pending` row is retried whatever its run's state (its release already
 *  ran); a `claiming`/`held` row is settled only once its run has ENDED (unknown is never ended): a closed
 *  issue retains the assignment, an open one is released. An unreadable issue state is left for the next
 *  pass — never a guessed release. */
export async function reconcileIssueClaims(deps: IssueClaimReconcileDeps): Promise<IssueClaimReconcileResult> {
  const out: IssueClaimReconcileResult = { released: [], retained: [], pending: [] };
  for (const row of await deps.claims()) {
    // A replacement run reuses the run key under a new instance (PR #1669 review): the row is still the
    // snapshotted one only if its acquiring instance is unchanged too.
    const sameInstance = async () => (await deps.ledger.instance(row.run_key, row.repo, Number(row.issue_number))) === (row.instance_key ?? null);
    const id = { repo: row.repo, issueNumber: Number(row.issue_number), runKey: row.run_key };
    if (row.state !== "release_pending") {
      if ((await deps.liveness(row.run_key)) !== "ended") continue;
      const st = await deps.issueState(id.repo, id.issueNumber);
      if (st === null) continue;
      if (st === "closed") {
        const kept = await withClaimLock(id.repo, id.issueNumber, async () => {
          if ((await deps.ledger.state(id.runKey, id.repo, id.issueNumber)) !== row.state) return false;
          if ((await deps.liveness(row.run_key)) !== "ended") return false;
          if (!(await sameInstance())) return false;
          await deps.ledger.mark(id.runKey, id.repo, id.issueNumber, "retained");
          return true;
        });
        if (kept) out.retained.push(id);
        continue;
      }
    }
    const ref = { ledger: deps.ledger, runKey: id.runKey };
    // Re-validate under the claim lock (PR #1669 review): while this pass awaited GitHub, the same run key
    // may have been restarted and re-acquired the row. Release only if the row is still in the snapshotted
    // state and (for a non-pending row) its run is still ended.
    let stale = false;
    const guard = async () => {
      const now = await deps.ledger.state(id.runKey, id.repo, id.issueNumber);
      stale = now !== row.state || !(await sameInstance()) || (row.state !== "release_pending" && (await deps.liveness(row.run_key)) !== "ended");
      return !stale;
    };
    if (await releaseIssueClaim(deps.io, id.repo, id.issueNumber, true, ref, guard)) out.released.push(id);
    else if (!stale) out.pending.push(id);
  }
  return out;
}

/** The poller pass: best-effort, logs and never throws. */
export async function pollIssueClaims(data: DataLayer, deps: Pick<IssueClaimReconcileDeps, "io" | "liveness" | "issueState">): Promise<void> {
  try {
    const r = await reconcileIssueClaims({ claims: () => owningIssueClaims(data), ledger: dbClaimLedger(data), ...deps });
    for (const x of r.released) console.log(`[poller] issue-claim ${x.repo}#${x.issueNumber} ${x.runKey}: run ended -> claim released (#1349)`);
    for (const x of r.pending) console.warn(`[poller] issue-claim ${x.repo}#${x.issueNumber} ${x.runKey}: release not confirmed, will retry (#1349)`);
  } catch (err) {
    console.error(`[poller] issue-claim reconcile: ${err instanceof Error ? err.message : String(err)}`);
  }
}
