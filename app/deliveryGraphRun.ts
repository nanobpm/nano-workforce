// app/deliveryGraphRun.ts — the delivery-graph run AGGREGATE (ADR 0005 Decision 7).
//
// The cockpit dispatch action (`app/deliveryGraphDispatch.ts`, invoked from `dispatchDeliveryGraph`)
// turns a staged, agent-authored `DeliveryGraph` into a RUNNING engine-native process (via the S4
// runner). Because these graphs merge PRs and publish packages, dispatch must be idempotent and
// at-most-once. This module is the durable aggregate that makes that true and gives the cockpit a row
// to show WHERE a run is:
//
//   • the idempotency fence — a run is keyed by `run_key` (a caller `idempotencyKey`, else the graph's
//     content digest). A re-dispatch collapses onto the same row, so an in-flight run short-circuits
//     instead of double-launching (mirrors `plans`' `alreadyRunning`).
//   • the content digest — `digest` is the content-address of the compiled definition, persisted so
//     the cockpit and reconcilers can relate a run to the proposal it came from.
//   • the derived parked-node phase — `phase`/`phase_node_id` is the display-only "where is it parked"
//     projection `pollDeliveryGraphPhase` recomputes from engine truth (the running instance's open
//     user tasks), generalising the `epic_phase` derived-phase machinery to a DYNAMIC compiled process.
//
// The pure helpers here (`computeRunKey`, `buildHumanLabels`, `deriveDeliveryPhase`) are engine/DB-free
// so they unit-test in isolation; the dispatch action and the poller supply the I/O.
//
// NOTE (issue #460): the `awaiting-approval` status remains a RESERVED member of the lifecycle union
// (like `abandoned`) but is no longer produced — dispatch is now an operator action in the cockpit, so
// there is no agent-facing approval gate to park a run at. The old replayable `approvalToken` and the
// approval-park write were removed with the agent `start` door.

import type { DataLayer, EngineClient, ProcessInstanceState } from "@nanobpm/urban";
import type { CompileDeliveryGraphResult } from "../nano-generated/api-io.d.ts";
import { isUniqueConstraintFence } from "./dbFence.ts";
import { redactFreeText } from "./deliveryGraphCompiler.ts";
import { DELIVERY_HUMAN_ELEMENT, isDeliveryHumanElement, stripDeliveryEscalationTwinSuffix } from "./deliveryHuman.ts";
import { derivedTrackingTable } from "./instanceTracking.ts";
import { releaseGraphRunLocksConfirmed } from "./repoLockStore.ts";
import { RUN_TERMINAL_STATUS } from "./runTerminal.ts";
import { serialTx } from "./serialTx.ts";

const now = () => new Date().toISOString();

/** One delivery-graph run — the durable row. `side_effecting` is a SQLite boolean (0/1). */
export interface DeliveryGraphRun {
  run_key: string;
  process_key: string | null;
  process_definition_id: string | null;
  digest: string;
  status: DeliveryGraphRunStatus;
  side_effecting: number;
  node_count: number;
  human_node_count: number;
  side_effect_count: number;
  title: string | null;
  phase: string | null;
  phase_node_id: string | null;
  human_labels: string | null;
  created_at: string;
  updated_at: string;
  /** The operator-dismissal stamp (issue #641). Set by `acknowledgeDeliveryGraph` on a TERMINAL run so
   *  the `delivery_graph_read_model` VIEW folds its `list_bucket` to 'history'; NULL while the run is
   *  live or terminal-but-undismissed (it stays in Active until an operator ticks it off). */
  acknowledged_at: string | null;
  /** Opt-in escalation steward (120_escalation_auto_resolutions.sql, issue #889): 1 ⇒ this run's
   * escalations are eligible for steward auto-resolution. Default 0. */
  auto_resolve_escalations: number;
  /** Technical-incident mirror (127_delivery_graph_run_incidents.sql, issue #931), written by the
   *  poller's `pollIncidents` pass — the delivery-side twin of the PR incident columns (017/126).
   *  All NULL when the run's instance has no active incident; `/status` derives the `incident`
   *  overlay from these columns (see `activeDeliveries` in app/service.ts). */
  incident_key: string | null;
  incident_type: string | null;
  incident_message: string | null;
  incident_since: string | null;
  /** Issue #1494: non-NULL while the engine reports the instance COMPLETED/TERMINATED yet still lists
   *  ACTIVE element instances — the detail of that state/element mismatch (`<STATE>: <element ids>`).
   *  The ONE flag every effective-status reader folds over `derived_status` (see
   *  {@link effectiveDeliveryRunStatus} and the read model's twin): a mismatched run reads `running`
   *  even though the tracking VIEW's terminal edge says `abandoned`. NULL otherwise. */
  engine_mismatch: string | null;
}

/** The run lifecycle. `awaiting-approval` is RESERVED but no longer produced (issue #460 moved dispatch
 * to an operator action, so runs are only ever created at launch) — kept in the union to preserve the
 * durable enum. `running` = dispatched to the engine; `done`/`failed`/`abandoned` = terminal. */
export const DELIVERY_GRAPH_RUN_STATUSES = [
  "awaiting-approval",
  "running",
  "held", // after a restore, until an operator resumes or cancels it (app/restoreHolds.ts)
  "done",
  "failed",
  "abandoned",
] as const;
export type DeliveryGraphRunStatus = typeof DELIVERY_GRAPH_RUN_STATUSES[number];

/** The ACTIVE statuses — a run in one of these is still in flight and shows in the cockpit's active
 * grid (`pages/overview.page.json`'s "Active Delivery Graphs" filter). Note this is the DISPLAY set,
 * broader than the instanceTracking binding: only `running` is backed by a live engine instance
 * (non-null `process_key`), as is a run `held` after a restore, so only those two are instance-tracked (nano.app.json). A parked
 * `awaiting-approval` run has no instance (`process_key` NULL) — it is shown here but not reconciled
 * by the `process_key`-keyed reconciler. */
export const DELIVERY_GRAPH_ACTIVE_STATUSES: readonly DeliveryGraphRunStatus[] = [
  "awaiting-approval",
  "running",
  "held",
];

/** The terminal statuses — a run in one of these is done and drops out of the active grid. Mirrors
 * `PLAN_TERMINAL_STATUSES`; the idempotency short-circuit only fires for a NON-terminal run. */
export const DELIVERY_GRAPH_TERMINAL_STATUSES: readonly DeliveryGraphRunStatus[] = [
  "done",
  "failed",
  "abandoned",
];

/** The display phases for a run's derived projection. `Parked on human node: <label>` is built at
 * derivation time from the parked user task's label, so it is not a member here. */
export const DELIVERY_PHASE = {
  AWAITING_APPROVAL: "Awaiting approval",
  RUNNING: "Running",
  COMPLETED: "Completed",
  FAILED: "Failed",
  /** Terminated in the engine — neutral, never a failure (issue #994; cancel reads `cancelled`). */
  TERMINATED: "Terminated",
  /** The engine reports the instance ended but still lists ACTIVE element instances (issue #1494):
   *  the run is held `running` and this phase flags the mismatch instead of showing it done. */
  ENGINE_STATE_MISMATCH: "Engine state mismatch",
} as const;

/** The `delivery_graph_runs` aggregate accessor — the durable run store keyed by `run_key`. */
export const deliveryGraphRuns = (data: DataLayer) =>
  data.table<DeliveryGraphRun>("delivery_graph_runs", "run_key");

/** A `delivery_graph_runs` row as seen through its derived tracking VIEW
 *  (`delivery_graph_runs__tracking`): the base columns plus urban's ADR-0065 `derived_status`, which
 *  folds the reconciler's terminal edge (out-of-band terminate → `failed`) over the worker-owned
 *  transient. */
export type TrackedDeliveryGraphRun = DeliveryGraphRun & { derived_status: string };
/** Read-only accessor over the delivery-run derived tracking VIEW. Use this — and read
 *  `derived_status`, not `status` — for any terminal-edge classification (e.g. the `/status` active
 *  list), so an out-of-band-terminated run (whose base row is still `running`) is correctly seen as
 *  `failed`. Mirrors `prsTracking` / `featureRunsTracking`. Writes stay on `deliveryGraphRuns`. */
export const deliveryGraphRunsTracking = (data: DataLayer) =>
  derivedTrackingTable<TrackedDeliveryGraphRun>(data, "delivery_graph_runs", "run_key");

/** The effective run status every TS reader classifies on (issue #1494): the tracking VIEW's
 *  terminal-folded `derived_status`, EXCEPT a run flagged with an engine state/element mismatch, which
 *  stays `running` (its gates are still live) while its base row is `running`. The TS twin of the read model's `effectiveStatus` expr
 *  (app/deliveryGraphReadModel.ts) — keep them on this one rule. */
export function effectiveDeliveryRunStatus(run: { status: string; derived_status: string; engine_mismatch?: string | null }): string {
  // Gated on the base row still being `running`: a stale flag on a row some other writer moved to a
  // terminal status never resurrects it.
  return run.status === "running" && run.engine_mismatch ? "running" : run.derived_status;
}

/** One row of the `delivery_graph_run_identity` SIDE table (migration 113) — the run's LOSSLESS
 * content-identity fingerprint, kept OFF the heavily-projected `delivery_graph_runs` base row so no
 * drift-guarded read-model/compat view has to carry it. Keyed by `run_key`. */
export interface DeliveryGraphRunIdentity {
  run_key: string;
  /** `sha256(digest \0 canonicalJson(digestInvisibleRawValues(graph)))`, captured at launch — the same
   *  lossless identity `stableProposalRunKey` folds into the keyless run key. An explicit-`idempotencyKey`
   *  short-circuit compares this to prove the running run is THIS exact graph (a same-payload retry) vs. a
   *  credential-different graph re-staged under the same key. */
  graph_fingerprint: string;
  created_at: string;
}

/** The `delivery_graph_run_identity` side-table accessor — the run's lossless identity fingerprint,
 * keyed by `run_key` (issue #778 review — thread dispatchDeliveryGraph.ts:332). */
export const deliveryGraphRunIdentities = (data: DataLayer) =>
  data.table<DeliveryGraphRunIdentity>("delivery_graph_run_identity", "run_key");

/** One row of the `delivery_graph_run_branch_scope` SIDE table (migration 164, issue #1175) — the
 * generated-branch scope the run's latest launch used, so a failed/stale re-run of a relaunch keeps ITS
 * branches instead of falling back to the run key. Kept off `delivery_graph_runs` like the identity. */
export interface DeliveryGraphRunBranchScope {
  run_key: string;
  branch_scope: string;
  updated_at: string;
}

/** The `delivery_graph_run_branch_scope` side-table accessor, keyed by `run_key`. */
export const deliveryGraphRunBranchScopes = (data: DataLayer) =>
  data.table<DeliveryGraphRunBranchScope>("delivery_graph_run_branch_scope", "run_key");

/** How long a launch claim (`running` with no `process_key` yet) may stay unlaunched before it is
 * presumed dead (issue #852). A dispatch claims the row BEFORE the CPU-bound layout + deploy; a large
 * graph legitimately spends minutes there (54 nodes ≈ 105 s on the engine host), but a process that dies
 * mid-launch never runs `markClaimFailed`, stranding a phantom `running` row that short-circuited every
 * re-dispatch onto a run that does not exist. Past this TTL the claim is re-claimable by a dispatch and
 * reconciled to `failed` by the poller (`pollDeliveryGraphPhase`). Generous on purpose: re-claiming a
 * launch that is in fact still in flight would double-launch. */
export const LAUNCH_CLAIM_TTL_MS = 15 * 60_000;

/** True when `run` is a launch claim that never got an instance key within {@link LAUNCH_CLAIM_TTL_MS}
 * (issue #852). A launched run (process key set) or a non-`running` row is never stale. */
export function isStaleLaunchClaim(
  run: Pick<DeliveryGraphRun, "status" | "process_key" | "updated_at">,
  nowMs: number = Date.now(),
): boolean {
  if (run.status !== "running" || run.process_key) return false;
  const at = Date.parse(run.updated_at);
  return Number.isFinite(at) && nowMs - at > LAUNCH_CLAIM_TTL_MS;
}

/** Atomically claim a run for LAUNCH — the at-most-once dispatch fence. Returns `true` iff THIS caller
 * won the claim and must proceed to `runDeliveryGraph`; `false` iff a concurrent submit already claimed
 * it (the caller must short-circuit as `alreadyRunning` instead of double-launching). Two fences, one
 * per starting state, so dispatch is at-most-once from EITHER — the `run_key` PK guards a first launch
 * and a compare-and-swap on `status` guards a relaunch off a persisted row:
 *   • no row yet (`existing` null) → INSERT the claim, fenced by the `run_key` PRIMARY KEY: a racing
 *     loser hits `UNIQUE constraint failed` and returns `false`.
 *   • a persisted NON-running row (a parked `awaiting-approval` row now being approved, or a terminal
 *     row being re-run) → a single guarded UPDATE (`SET status='running' … WHERE status <> 'running'`).
 *     It is ONE statement, so the check-and-flip is atomic even across the delegate's `await` points:
 *     of two concurrent approved re-submits that both read the same parked row, exactly one flips it
 *     (`changed === 1`) and the other matches zero rows (`changed === 0`). This closes the double-launch
 *     hole the PK fence alone left open — an `update`-on-existing path has no unique collision to lose,
 *     so without this guard both racers would `update` then both launch. The winner writes the run's
 *     full metadata afterwards (safe: it is now the sole caller past the fence).
 *
 * The CAS also CLEARS the instance-bound columns (`process_key`, `process_definition_id`, `phase`,
 * `phase_node_id`) to the fresh claim's values IN THE SAME statement. A re-run off a terminal row (or
 * any persisted row) still carries the PRIOR run's `process_key`; flipping `status` alone would make
 * the row briefly visible as `running` while still pointing at the OLD instance key, so the
 * `process_key`-keyed instance-tracking reconciler / poller could act on (and mis-reconcile against)
 * the stale instance before the winner's follow-up metadata write lands. Clearing them atomically with
 * the flip means a claimed `running` row can never be observed with a stale instance key. A winning
 * relaunch also DELETES the run's prior `delivery_graph_run_identity` side-row in the same transaction,
 * for the same reason — see the inline note (issue #778 review). */
export async function claimRunForLaunch(
  data: DataLayer,
  existing: boolean,
  claim: DeliveryGraphRun,
  branchScope?: string,
  observed?: Pick<DeliveryGraphRun, "status" | "process_key" | "updated_at">,
): Promise<boolean> {
  if (!existing) {
    try {
      await deliveryGraphRuns(data).insert(claim);
    } catch (err) {
      if (!isUniqueConstraintFence(err)) throw err;
      return false;
    }
    // A fresh run has no prior execution: its scope is the run key, which is also what a retry derives
    // when no scope side-row exists, so no write is needed inside this fence.
    return true;
  }
  // Snapshot guard (issue #1175 review): the caller derived `branchScope` (and its rollback snapshot) from
  // the row it READ. If a concurrent dispatch relaunched and finished the run since (`done/PI-1` →
  // `done/PI-2`), the row still passes the status predicate, so an unguarded flip would persist the
  // stale `rk:PI-1` scope and reuse PI-2's completed branches. Requiring the row to still be exactly
  // the observed one makes a moved row lose the claim instead.
  const snapshotGuard = observed ? ` AND "status" = ? AND "process_key" IS ? AND "updated_at" = ?` : "";
  const snapshotArgs = observed ? [observed.status, observed.process_key, observed.updated_at] : [];
  const res = await serialTx(data.open(), async (t) => {
    const flip = await t.exec(
      `UPDATE "delivery_graph_runs" SET "status" = ?, "process_key" = ?, "process_definition_id" = ?, "phase" = ?, "phase_node_id" = ?, "engine_mismatch" = NULL, "updated_at" = ? WHERE "run_key" = ? AND ("status" <> 'running' OR ("process_key" IS NULL AND "updated_at" < ?))${snapshotGuard}`,
      [
        claim.status,
        claim.process_key,
        claim.process_definition_id,
        claim.phase,
        claim.phase_node_id,
        claim.updated_at,
        claim.run_key,
        // #852: a stale launch claim (running, never got an instance key) is re-claimable.
        new Date(Date.now() - LAUNCH_CLAIM_TTL_MS).toISOString(),
        ...snapshotArgs,
      ],
    );
    if (flip.changed !== 1) return false;
    // Invalidate the PRIOR run's lossless identity fingerprint IN THE SAME transaction as the flip, so a
    // claimed `running` row can never be observed alongside the previous run's stale `graph_fingerprint`.
    // dispatch's `identityConfirmed` short-circuit reads this side-row to prove an already-running run is
    // THIS exact graph (a same-payload retry) vs. a credential-different graph re-staged under the same
    // key; between this flip and the winner's post-launch re-stamp (`upsertRunIdentity`) the prior row
    // would otherwise still match a relaunch that shares only the digest, WRONGLY confirming identity for
    // a different-credential run. Deleting it here makes the fingerprint UNPROVABLE (missing →
    // identityConfirmed:false, the safe pre-existing 409) throughout that window, atomically with the
    // status flip — the same "no stale side-state observable on a claimed row" invariant the instance-key
    // clear above enforces (issue #778 review — thread deliveryGraphDispatch.ts:180).
    await t.exec(`DELETE FROM "delivery_graph_run_identity" WHERE "run_key" = ?`, [claim.run_key]);
    // Persist the relaunch's branch scope IN THE SAME transaction as the flip (issue #1175 review): the
    // flip clears the finished instance's `process_key`, which is what the scope derives from, so a
    // separate later write would leave a crash window where a retry reuses the completed execution's
    // branches.
    if (branchScope != null) {
      await t.exec(
        `INSERT INTO "delivery_graph_run_branch_scope" ("run_key", "branch_scope", "updated_at") VALUES (?, ?, ?) ON CONFLICT("run_key") DO UPDATE SET "branch_scope" = excluded."branch_scope", "updated_at" = excluded."updated_at"`,
        [claim.run_key, branchScope, claim.updated_at],
      );
    }
    return true;
  });
  return res;
}

/** Undo a won launch claim whose approval fence was lost (issue #1175 review): restore the pre-claim
 * run row (or drop a fresh claim) AND its branch-scope side-row in ONE transaction. Restoring them as two
 * separate writes lets a concurrent dispatch re-claim the just-restored terminal row between them, after
 * which the scope restore would clobber the winner's freshly persisted scope. The row write is a CAS on
 * the exact claim this caller wrote (`running`, NULL `process_key`, its `updated_at`); if anyone else has
 * since taken the row, nothing is touched and `false` is returned. */
export async function releaseLostLaunchClaim(
  data: DataLayer,
  claim: DeliveryGraphRun,
  preClaimRow: DeliveryGraphRun | null,
  preClaimScope: DeliveryGraphRunBranchScope | null,
): Promise<boolean> {
  const guard = `"run_key" = ? AND "status" = 'running' AND "process_key" IS NULL AND "updated_at" = ?`;
  return serialTx(data.open(), async (t) => {
    let changed: number;
    if (preClaimRow) {
      const cols = Object.keys(preClaimRow).filter((c) => c !== "run_key");
      const res = await t.exec(
        `UPDATE "delivery_graph_runs" SET ${cols.map((c) => `"${c}" = ?`).join(", ")} WHERE /*release-claim*/ ${guard}`,
        [...cols.map((c) => Reflect.get(preClaimRow, c)), claim.run_key, claim.updated_at],
      );
      changed = res.changed;
    } else {
      const res = await t.exec(`DELETE FROM "delivery_graph_runs" WHERE /*release-claim*/ ${guard}`, [claim.run_key, claim.updated_at]);
      changed = res.changed;
    }
    if (changed !== 1) return false;
    if (preClaimScope) {
      await t.exec(
        `INSERT INTO "delivery_graph_run_branch_scope" ("run_key", "branch_scope", "updated_at") VALUES (?, ?, ?) ON CONFLICT("run_key") DO UPDATE SET "branch_scope" = excluded."branch_scope", "updated_at" = excluded."updated_at"`,
        [preClaimScope.run_key, preClaimScope.branch_scope, preClaimScope.updated_at],
      );
    } else {
      await t.exec(`DELETE FROM "delivery_graph_run_branch_scope" WHERE "run_key" = ?`, [claim.run_key]);
    }
    return true;
  });
}

/** Atomically reconcile a STALE launch claim to `failed` — the poller's mirror of
 * {@link claimRunForLaunch}, and the single canonical writer of that transition (the poller calls ONLY
 * this; it does not run its own unconditional update). A stale claim (`running`, NULL `process_key`,
 * past {@link LAUNCH_CLAIM_TTL_MS}) died mid-launch and leaves a phantom in-flight row, so the poller
 * retires it to `failed`. But the poller observed the row on a PRIOR `find()` read, and between that
 * read and this write a concurrent dispatch may have atomically RE-CLAIMED the same stale row
 * (`claimRunForLaunch`), refreshing `updated_at` (and, once it stamps, `process_key`). An UNCONDITIONAL
 * `update(run_key, {status:'failed'})` would clobber that fresh, live claim — and a third dispatch
 * could then re-claim it mid-layout and double-launch. So the flip is a compare-and-swap GUARDED on the
 * exact snapshot the caller observed (`status='running'`, `process_key IS NULL`, the SAME `updated_at`):
 * a row a concurrent dispatch has touched no longer matches and is left untouched. Returns `true` iff
 * THIS caller flipped the row (issue #852 review — thread service.ts:3065).
 *
 * RECONCILIATION LEASE (`finalize`, issue #853 review — thread service.ts:3077): the poller must cancel
 * a still-running ORIGINAL engine instance BEFORE the row is retired, but that engine cancellation must
 * be FENCED by this same stale-row CAS — otherwise two races open up:
 *   • a FRESH `running`/NULL-key claim (still within its TTL) would otherwise enter the cancel branch
 *     and cancel a legitimate instance whose `createInstance` just succeeded but whose key stamp has not
 *     landed yet; and
 *   • a concurrent dispatch could RE-CLAIM the stale row and start its replacement BEFORE the cancel
 *     runs, so the poller would cancel the live replacement and only afterwards discover its CAS lost.
 * So the caller passes the engine cancellation as `finalize`, and it is run INSIDE the CAS transaction,
 * ONLY after the lease flip succeeds (`changed === 1`). The flip atomically acquires a reconciliation
 * lease on the observed snapshot: once it lands the row is `failed`, so a concurrent dispatch's
 * `claimRunForLaunch` guard (`status <> 'running'`) can no longer reclaim it — the lease is
 * non-reclaimable for the duration of the cancel. And because `finalize` runs only when THIS caller won
 * the flip, a concurrent dispatch that already reclaimed the row (refreshing `updated_at`) makes the CAS
 * match zero rows, so `finalize` never runs and the live replacement is never cancelled. The retire to
 * `failed` is thus finalized only for the lease owner. If `finalize` throws, the transaction rolls back
 * (the row stays stale-claim `running`) so the pass retries next tick rather than waving a re-dispatch
 * through into a possible double-launch. */
export async function reconcileStaleLaunchClaim(
  data: DataLayer,
  run: Pick<DeliveryGraphRun, "run_key" | "status" | "process_key" | "updated_at">,
  finalize?: () => Promise<void>,
  nowMs: number = Date.now(),
): Promise<boolean> {
  // Non-stale rows (launched, terminal, or a claim still within its TTL) are never retired here — the
  // staleness decision is owned HERE, not re-derived by each caller, so the CAS guard below and this
  // predicate can never drift apart. This also fences the engine cancel: a fresh in-flight claim never
  // reaches the flip, so `finalize` (the cancellation) never runs against it.
  if (!isStaleLaunchClaim(run, nowMs)) return false;
  const res = await serialTx(data.open(), async (t) => {
    const flip = await t.exec(
      `UPDATE "delivery_graph_runs" SET "status" = 'failed', "phase" = ?, "phase_node_id" = NULL, "updated_at" = ? WHERE "run_key" = ? AND "status" = 'running' AND "process_key" IS NULL AND "updated_at" = ?`,
      [DELIVERY_PHASE.FAILED, new Date(nowMs).toISOString(), run.run_key, run.updated_at],
    );
    if (flip.changed !== 1) return false;
    // We hold the reconciliation lease (the row is now `failed`, non-reclaimable by a dispatch). Run the
    // fenced engine cancellation BEFORE committing, so a concurrent dispatch can neither be cancelled by
    // us nor reclaim the row out from under the cancel.
    await finalize?.();
    return true;
  });
  return res;
}

/** The engine seam {@link reconcileOriginalInstanceBeforeRelaunch} needs — instance search by
 * definition, per-instance variable read, and cancel. */
type ReconcileEngine = Pick<EngineClient, "searchProcessInstances" | "searchVariables" | "cancelInstance">;

/** An ACTIVE instance of this run's content-addressed definition carried no readable RUN-ROOT `runKey`
 * (absent or truncated), so {@link reconcileOriginalInstanceBeforeRelaunch} could neither cancel it as
 * ours nor rule it out as a different run. Thrown (only when no candidate positively matched) to fail
 * CLOSED: the callers leave the stale claim reconcile-pending and retry rather than relaunching a
 * possible duplicate past an unclassifiable (e.g. pre-upgrade legacy) original. */
export class ReconcileConflictError extends Error {
  readonly runKey: string;
  readonly unclassifiable: string[];
  constructor(runKey: string, unclassifiable: string[]) {
    super(`reconcile-before-relaunch: ${unclassifiable.length} ACTIVE instance(s) of run ${runKey}'s definition carry no readable run-root runKey (${unclassifiable.join(", ")}) — cannot prove they are not a live original; failing closed`);
    this.name = "ReconcileConflictError";
    this.runKey = runKey;
    this.unclassifiable = unclassifiable;
  }
}

/** Reconcile a still-running ORIGINAL instance of this run before a stale-claim relaunch starts a
 * second one — the at-most-once recovery the Copilot review on issue #852 asked for (thread
 * deliveryGraphRun.ts:180).
 *
 * A timeout-only reclaim cannot distinguish "the dispatch host died BEFORE `createInstance`" (safe to
 * reclaim) from "died AFTER `createInstance` succeeded but BEFORE the process key was stamped" (a live
 * instance is already executing the graph's side-effecting nodes — reclaiming and relaunching would run
 * them TWICE). Now that the engine seam exposes it (@nanobpm/urban 0.96), close that window: every
 * launched instance carries its `runKey` as a run-root process variable (`runDeliveryGraph`), so a
 * relaunch can FIND a live original of THIS run and cancel it before starting its replacement.
 *
 * Returns the process keys of any live original instances it cancelled (normally ≤1). A candidate is a
 * live duplicate iff it is an ACTIVE instance of this content-addressed `processDefinitionId` whose
 * seeded RUN-ROOT `runKey` variable equals ours (a child-scoped same-named variable is ignored — see
 * the match below). We never CANCEL an instance we cannot prove belongs to this run.
 *
 * Fail CLOSED on an UNCLASSIFIABLE candidate (thread deliveryGraphRun.ts:328): an ACTIVE instance of
 * this exact content-addressed definition whose RUN-ROOT `runKey` is absent or truncated (unreadable)
 * cannot be proven to be a DIFFERENT run — a PRE-UPGRADE (legacy) instance launched before this PR
 * started seeding the correlation variable has exactly this shape, and so does a run whose root value
 * came back truncated. Treating "unreadable" as "not ours" would fail OPEN: during the upgrade window a
 * stale claim whose live original is a legacy instance would be relaunched alongside it, double-running
 * the side-effecting nodes — the very duplicate this reconcile exists to prevent. So when NO candidate
 * positively matches our run key AND at least one is unclassifiable, we throw {@link
 * ReconcileConflictError} instead of returning a clean "nothing to cancel". Both callers (dispatch +
 * poller) treat that throw exactly like a reconcile read failure — the stale claim is left
 * reconcile-pending and retried — so recovery waits until the unclassifiable original terminates rather
 * than launching a duplicate past it. When we DID positively identify and cancel our own original, an
 * unclassifiable sibling is necessarily a DIFFERENT (legacy) run and never blocks our relaunch.
 *
 * Accepted limitation (nanobpm/nano-ide#588, PR #853 review): the candidate search below is a
 * definition+state query, and the `@nanobpm/urban` 0.96 seam returns only a single finite default page
 * for it — it paginates key-based searches, exposes no cursor, and offers no server-side
 * variable-correlation filter. So if MORE simultaneously-ACTIVE instances of one byte-identical
 * content-addressed graph exist than that page size, this run's live original can fall outside the page
 * and be missed, permitting a duplicate launch. That tail needs BOTH a dispatch crash mid-launch (a
 * stale claim) AND >page-size concurrent active runs of the exact same graph. Accepted rather than
 * fixed here because closing it requires extending the engine seam/adapter (cursor pagination or
 * correlation filtering) — tracked upstream at nanobpm/nano-ide#588. */
export async function reconcileOriginalInstanceBeforeRelaunch(
  engine: ReconcileEngine,
  run: { runKey: string; processDefinitionId: string },
): Promise<string[]> {
  const candidates = await engine.searchProcessInstances({
    processDefinitionId: run.processDefinitionId,
    state: "ACTIVE",
  });
  const cancelled: string[] = [];
  const unclassifiable: string[] = [];
  for (const candidate of candidates) {
    const processInstanceKey = String(candidate.processInstanceKey);
    // Match the seeded `runKey` variable, not just the definition: two DISTINCT runs of the same graph
    // (different explicit idempotencyKeys) share one content-addressed `processDefinitionId`, so the
    // definition filter alone would cancel a DIFFERENT run's live instance. The variable read is the
    // per-instance proof that this candidate is THIS run.
    const vars = await engine.searchVariables({ processInstanceKey, name: "runKey" });
    // Only the RUN-ROOT scope's `runKey` proves ownership. `searchVariables` returns same-named
    // variables from EVERY scope inside the instance — a delivery graph may legally emit a fact named
    // `runKey`, and an agent may surface a top-level `runKey` field in its job scope — so a CHILD scope
    // whose value coincidentally equals this run key would otherwise mark an unrelated live run as ours
    // and cancel it (thread deliveryGraphRun.ts:318). The run-root variable (seeded by
    // `runDeliveryGraph`) is the one whose `scopeKey` IS the process instance key; restrict the match
    // to it so a child-scoped coincidence can never trigger a cancel.
    const rootVar = vars.find((v) => String(v.scopeKey) === processInstanceKey);
    // Unreadable run-root `runKey`: absent (a pre-upgrade legacy instance, or a non-run-root candidate)
    // or TRUNCATED (the engine capped the returned value, so a byte compare would spuriously differ).
    // Either way we cannot prove this ACTIVE same-definition candidate is a DIFFERENT run, so record it
    // as unclassifiable and fail closed below rather than fail OPEN by treating it as "not ours" (thread
    // deliveryGraphRun.ts:328).
    if (rootVar === undefined || rootVar.isTruncated) {
      unclassifiable.push(processInstanceKey);
      continue;
    }
    let match: boolean;
    try {
      match = JSON.parse(rootVar.value) === run.runKey;
    } catch {
      match = rootVar.value === run.runKey;
    }
    if (!match) continue;
    await engine.cancelInstance({ processInstanceKey });
    cancelled.push(processInstanceKey);
  }
  // Fail closed ONLY when we did not positively identify our own original: an unclassifiable candidate
  // could BE our (legacy) live original, so refuse the blind relaunch. If we cancelled a positive match
  // we KNOW which instance is ours, so an unclassifiable sibling is a different run and must not block.
  if (cancelled.length === 0 && unclassifiable.length > 0) {
    throw new ReconcileConflictError(run.runKey, unclassifiable);
  }
  return cancelled;
}

/** The idempotency key for a submitted graph: a caller-supplied `idempotencyKey` (trimmed) when
 * present and non-blank, else the graph's content `digest`. So two dispatches of the SAME graph (no
 * explicit key) collapse onto one run, and a caller can force a fresh run with an explicit key. */
export function computeRunKey(idempotencyKey: string | undefined | null, digest: string): string {
  const trimmed = typeof idempotencyKey === "string" ? idempotencyKey.trim() : "";
  return trimmed || digest;
}

/** The compiled human-task element id for a node's compiled BPMN element (`delivery-human-task__n3`) —
 * the exact id the S4 compiler inlines and the engine reports as a user task's `elementId`. */
export function humanTaskElementId(element: string): string {
  return `${DELIVERY_HUMAN_ELEMENT}__${element}`;
}

/** The first non-blank line of a multi-line instruction, clamped, for a compact parked-node label. */
function firstLine(text: string | undefined | null): string {
  if (typeof text !== "string") return "";
  const line = text.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  return line.length > 80 ? `${line.slice(0, 77)}…` : line;
}

/** Map each human node's compiled user-task element id → its FULL instruction, from the S1 compile
 * result. Stamped on the run row at dispatch so the poller can (a) render the parked-node phase label
 * — clamped at display by {@link deriveDeliveryPhase} — and (b) surface the WHOLE instruction as the
 * Tasks-inbox "Decision context" (issue #813). Storing the full prompt (not a clamped first line) is
 * what lets the operator read the entire instruction, and lets a URL embedded in the prompt reach the
 * task's clickable link. Falls back to the node id when a human node declares no prompt. */
export function buildHumanLabels(compiled: Pick<CompileDeliveryGraphResult, "resolved" | "humanNodes">): Record<string, string> {
  const elementByNodeId = new Map(compiled.resolved.nodes.map((n) => [n.id, n.element]));
  const labels: Record<string, string> = {};
  for (const stop of compiled.humanNodes) {
    const element = elementByNodeId.get(stop.nodeId);
    if (element === undefined) continue;
    // Redact the prompt with the SAME display-safe helper `nodeDisplay` uses BEFORE stamping it: this
    // label is denormalised into the run row's `human_labels` and surfaced to the operator as the parked
    // task's Decision context in the Tasks inbox, so a URL credential in a human prompt (`//user:pass@…`)
    // must be stripped here too — else it is persisted and shown unredacted even though the BPMN display
    // path redacts it. The RAW prompt still reaches the runtime user task unmodified (issue #778 review).
    // The FULL redacted prompt is stored (not a clamped first line) so the Tasks "Decision context" can
    // show the whole instruction and surface an embedded link; the phase pill clamps it at display via
    // `firstLine` in `deriveDeliveryPhase` below (issue #813).
    const safePrompt = typeof stop.prompt === "string" ? redactFreeText(stop.prompt).trim() : "";
    labels[humanTaskElementId(element)] = safePrompt || stop.nodeId;
  }
  return labels;
}

/** Parse a run row's stored `human_labels` JSON back into a map, tolerating a null/blank/corrupt
 * value (→ empty map) so a bad column can never crash the poller. */
export function parseHumanLabels(raw: string | null | undefined): Record<string, string> {
  if (typeof raw !== "string" || raw.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** The derived (status, phase, parked-node) projection for a RUNNING run, from engine truth. PURE —
 * the poller supplies the instance state + open user tasks, this maps them to the stored projection:
 *   • COMPLETED  → `done`   (instanceTracking does NOT reconcile COMPLETED — this poller owns it).
 *   • TERMINATED → `abandoned` (a safety net mirroring the canonical out-of-band-terminate edge,
 *     app/runTerminal.ts — a termination is NOT a failure; an operator cancel derives `cancelled`).
 *   • ACTIVE parked on a human node → `running`, phase `Parked on human node: <label>`.
 *   • ACTIVE otherwise (watching a wait/agent node) → `running`, phase `Running`. */
export interface DeliveryPhaseProjection {
  status: DeliveryGraphRunStatus;
  phase: string;
  phase_node_id: string | null;
  /** The state/element mismatch detail (issue #1494), or NULL — persisted to `engine_mismatch`. */
  engine_mismatch: string | null;
}

export function deriveDeliveryPhase(
  state: ProcessInstanceState | null | undefined,
  openUserTasks: readonly { elementId?: string }[],
  humanLabels: Record<string, string>,
  activeElementIds: readonly string[] = [],
): DeliveryPhaseProjection {
  // Issue #1494: a run follows the engine's LIVE element state. An instance reported COMPLETED/TERMINATED
  // that still has ACTIVE element instances (e.g. readiness-gate probe loops still polling) is never shown
  // done — hold it `running` and flag the state/element mismatch in the phase.
  if ((state === "COMPLETED" || state === "TERMINATED") && activeElementIds.length > 0) {
    const ids = [...new Set(activeElementIds)].sort();
    return {
      status: "running",
      phase: `${DELIVERY_PHASE.ENGINE_STATE_MISMATCH}: instance ${state} but ${activeElementIds.length} element(s) still active (${ids.join(", ")})`,
      phase_node_id: null,
      engine_mismatch: `${state}: ${ids.join(", ")}`,
    };
  }
  if (state === "COMPLETED") return { status: "done", phase: DELIVERY_PHASE.COMPLETED, phase_node_id: null, engine_mismatch: null };
  if (state === "TERMINATED") {
    return { status: RUN_TERMINAL_STATUS.outOfBandTerminate, phase: DELIVERY_PHASE.TERMINATED, phase_node_id: null, engine_mismatch: null };
  }
  const parkedOn = openUserTasks
    .map((t) => t.elementId)
    .filter((id): id is string => typeof id === "string" && isDeliveryHumanElement(id))
    .sort()[0];
  if (parkedOn !== undefined) {
    // Clamp the compact phase label to the instruction's first line (the full prompt is stored in
    // `human_labels` for the Tasks "Decision context" — issue #813 — but the phase pill wants a short
    // one-liner). Use the SAME exact-then-`__esc`-stripped lookup as `deliveryHumanContext*` so a
    // parked bounded-timeout twin (`…__esc`, whose exact id is never stamped) resolves to its base
    // node's label instead of showing the raw element id. A missing label falls back to the raw id.
    const stored = humanLabels[parkedOn] ?? humanLabels[stripDeliveryEscalationTwinSuffix(parkedOn)];
    const label = firstLine(stored) || parkedOn;
    return { status: "running", phase: `Parked on human node: ${label}`, phase_node_id: parkedOn, engine_mismatch: null };
  }
  return { status: "running", phase: DELIVERY_PHASE.RUNNING, phase_node_id: null, engine_mismatch: null };
}

/** Build the durable row for a run at a given lifecycle point — the SINGLE row-shape builder both the
 * approval-park and the dispatch write go through, so the two can't drift on which columns a run
 * carries. `createdAt` is preserved across an update (the door passes the existing row's value). */
export function buildDeliveryGraphRunRow(input: {
  runKey: string;
  digest: string;
  status: DeliveryGraphRunStatus;
  sideEffecting: boolean;
  nodeCount: number;
  humanNodeCount: number;
  sideEffectCount: number;
  title: string | null;
  phase: string;
  processKey?: string | null;
  processDefinitionId?: string | null;
  humanLabels?: Record<string, string>;
  createdAt?: string;
  autoResolveEscalations?: boolean;
}): DeliveryGraphRun {
  const at = now();
  return {
    run_key: input.runKey,
    process_key: input.processKey ?? null,
    process_definition_id: input.processDefinitionId ?? null,
    digest: input.digest,
    status: input.status,
    side_effecting: input.sideEffecting ? 1 : 0,
    node_count: input.nodeCount,
    human_node_count: input.humanNodeCount,
    side_effect_count: input.sideEffectCount,
    title: input.title,
    phase: input.phase,
    phase_node_id: null,
    human_labels: input.humanLabels ? JSON.stringify(input.humanLabels) : null,
    auto_resolve_escalations: input.autoResolveEscalations === true ? 1 : 0,
    created_at: input.createdAt ?? at,
    updated_at: at,
    acknowledged_at: null,
    incident_key: null,
    incident_type: null,
    incident_message: null,
    incident_since: null,
    engine_mismatch: null,
  };
}

/** The element ids still ACTIVE in a delivery-graph instance, read only when the instance reports a
 * terminal state (issue #1494) — the cross-check {@link deriveDeliveryPhase} uses so a run is never
 * projected done/abandoned while gates are still polling. A live instance skips the read (empty). */
export async function activeElementIdsOf(
  engine: Pick<EngineClient, "searchElementInstances">,
  processKey: string,
  state: ProcessInstanceState | null | undefined,
): Promise<string[]> {
  if (state !== "COMPLETED" && state !== "TERMINATED") return [];
  const active = await engine.searchElementInstances({ processInstanceKey: processKey, state: "ACTIVE" });
  return active.filter((e) => String(e.processInstanceKey) === processKey && e.state === "ACTIVE").map((e) => e.elementId);
}

/** Settle a `running` row whose LAUNCHED engine instance has already ended — the dispatch-side
 * reconcile (issue #1111). The poller's {@link deriveDeliveryPhase} pass normally flips a COMPLETED
 * instance's row to `done`, but if that pass is wedged or lagging the row stays `running` and every
 * re-dispatch of the digest short-circuits `alreadyRunning` onto a finished run — the dispatch dedupe
 * then disagrees with `/status` about what is active. So dispatch never TRUSTS a `running` row: it
 * reads the engine and, when the stamped instance is COMPLETED/TERMINATED, closes the row through the
 * SAME projection the poller uses (`done` / `abandoned`, the process key KEPT) before deciding.
 *
 * The flip is a compare-and-swap on the observed `(status='running', process_key)` snapshot: a launch
 * claim always CLEARS `process_key`, so a row a concurrent dispatch has re-claimed no longer matches
 * and is never clobbered. Returns the settled status, or `null` when the row is left untouched (not
 * running, no instance key yet — an in-flight launch claim, governed by {@link isStaleLaunchClaim} —,
 * the instance is still live, or the engine did not report it). An unknown state is NEVER treated as
 * ended: closing a live run would let the next dispatch double-launch it. */
export async function settleEndedRunningRun(
  data: DataLayer,
  engine: Pick<EngineClient, "searchProcessInstances" | "searchElementInstances" | "publishMessage">,
  run: Pick<DeliveryGraphRun, "run_key" | "status" | "process_key">,
): Promise<DeliveryGraphRunStatus | null> {
  if (run.status !== "running" || !run.process_key) return null;
  const processKey = run.process_key;
  const snapshots = await engine.searchProcessInstances({ processInstanceKeys: [processKey] });
  const state = snapshots.find((s) => String(s.processInstanceKey) === processKey)?.state ?? null;
  if (state !== "COMPLETED" && state !== "TERMINATED") return null;
  // Issue #1494: never settle a run whose instance still has active elements — and PERSIST the mismatch
  // projection (PR #1500 review) so a row with a cached terminal `derived_status` reads `running` to
  // lock readers and the cockpit at once, not only after the poller catches up. CAS on the observed
  // (`running`, process key) snapshot so a re-claimed row is never clobbered.
  const active = await activeElementIdsOf(engine, processKey, state);
  if (active.length > 0) {
    const mismatch = deriveDeliveryPhase(state, [], {}, active);
    const persisted = await data
      .open()
      .exec(
        `UPDATE "delivery_graph_runs" SET "status" = ?, "phase" = ?, "phase_node_id" = NULL, "engine_mismatch" = ?, "updated_at" = ? WHERE "run_key" = ? AND "status" = ? AND "process_key" = ?`,
        [mismatch.status, mismatch.phase, mismatch.engine_mismatch, now(), run.run_key, "running", processKey],
      );
    // The CAS lost (PR #1500 review): a concurrent writer (e.g. the poller) moved the row off the
    // observed snapshot — possibly to `done`/`abandoned` — AFTER dispatch's terminal-row check ran.
    // Returning `null` would let dispatch re-read that terminal row and launch a replacement next to the
    // still-active elements, so fail closed: throw, keeping dispatch on its conservative running
    // short-circuit (its catch never re-reads the row).
    if (persisted.changed !== 1) {
      throw new Error(`delivery-graph run ${run.run_key}: instance ${processKey} still has active elements (${active.join(", ")}) but the running row changed concurrently`);
    }
    return null;
  }
  // Release the ended run's repo locks BEFORE settling (PR #1363 review) — the same confirmed release the
  // poller's terminal reconciliation does. Once settled the row leaves the running-only scan, so a lock
  // still held then (a hold-to-end step) would be stranded. Unconfirmed → leave the row running.
  if (!(await releaseGraphRunLocksConfirmed(data, engine, run.run_key, 3, processKey)).confirmed) return null;
  const projection = deriveDeliveryPhase(state, [], {});
  const flip = await data
    .open()
    .exec(
      `UPDATE "delivery_graph_runs" SET "status" = ?, "phase" = ?, "phase_node_id" = NULL, "engine_mismatch" = NULL, "updated_at" = ? WHERE "run_key" = ? AND "status" = 'running' AND "process_key" = ?`,
      [projection.status, projection.phase, now(), run.run_key, processKey],
    );
  return flip.changed === 1 ? projection.status : null;
}

/** Reopen a run already stored TERMINAL (`done`/`abandoned`) whose instance still has ACTIVE element
 * instances (issue #1494) — the rows misclassified before the mismatch guard existed, and any row a
 * racing writer settled early. Reads the engine and, when the stamped instance reports
 * COMPLETED/TERMINATED yet lists active elements, flips the row back to `running` with the mismatch
 * projection so the poller keeps following it and dispatch short-circuits instead of launching a
 * replacement next to live gates. The flip is a CAS on the observed `(status, process_key)` snapshot,
 * so a concurrent relaunch (which clears/replaces `process_key`) is never clobbered. Returns whether
 * the row was reopened. Engine read failures propagate (callers treat them as inconclusive). */
export async function reopenMisclassifiedTerminalRun(
  data: DataLayer,
  engine: Pick<EngineClient, "searchProcessInstances" | "searchElementInstances">,
  run: Pick<DeliveryGraphRun, "run_key" | "status" | "process_key">,
): Promise<boolean> {
  if ((run.status !== "done" && run.status !== "abandoned") || !run.process_key) return false;
  const processKey = run.process_key;
  const snapshots = await engine.searchProcessInstances({ processInstanceKeys: [processKey] });
  const state = snapshots.find((s) => String(s.processInstanceKey) === processKey)?.state ?? null;
  // Fail CLOSED on a missing snapshot (issue #1494 review): no instance read means we cannot confirm
  // the original ended, so the caller must not treat the row as safely terminal (dispatch refuses).
  if (state === null) throw new Error(`no engine snapshot for instance ${processKey}; cannot confirm it is terminal`);
  // A LIVE (non-terminal) instance positively identifies a running original: reopen it as running.
  const live = state !== "COMPLETED" && state !== "TERMINATED";
  const active = live ? [] : await activeElementIdsOf(engine, processKey, state);
  if (!live && active.length === 0) return false;
  const projection = deriveDeliveryPhase(state, [], {}, active);
  const flip = await data
    .open()
    .exec(
      `UPDATE "delivery_graph_runs" SET "status" = ?, "phase" = ?, "phase_node_id" = NULL, "engine_mismatch" = ?, "updated_at" = ? WHERE "run_key" = ? AND "status" = ? AND "process_key" = ?`,
      [projection.status, projection.phase, projection.engine_mismatch, now(), run.run_key, run.status, processKey],
    );
  return flip.changed === 1;
}
