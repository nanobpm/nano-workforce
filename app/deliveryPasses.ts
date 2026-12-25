// nano-workforce — Feature / epic / plan / delivery-graph phase passes.
//
// Extracted from app/service.ts (issue #1473): one canonical home per poller pass/area, so
// unrelated changes no longer overlap on a single file. `app/service.ts` keeps only `pollOnce`.

import type { DataLayer, EngineClient } from "@nanobpm/urban";
import type { IncidentPrFinisher } from "./activationPasses.ts";
import { deriveDelivery, EPIC_LIVE_STATUSES, TERMINAL_STATUSES } from "./delivery.ts";
import { DELIVERY_GRAPH_PROCESS_ID } from "./deliveryGraphCompiler.ts";
import { sweepExpiredProposals } from "./deliveryGraphProposals.ts";
import { activeElementIdsOf, DELIVERY_GRAPH_TERMINAL_STATUSES, type DeliveryGraphRun, deliveryGraphRuns, deriveDeliveryPhase, parseHumanLabels, reconcileOriginalInstanceBeforeRelaunch, reconcileStaleLaunchClaim, reopenMisclassifiedTerminalRun } from "./deliveryGraphRun.ts";
import { deliveryHumanCellParks } from "./deliveryHuman.ts";
import { type EngineRest, engineHeaderSource } from "./engineAuth.ts";
import { deriveEpicPhaseLive, deriveTerminalEpicPhase } from "./epicPhase.ts";
import { gatherHierarchyElementInstances } from "./escalationPasses.ts";
import { deriveFeatureCompletion, deriveFeatureDelivery, FEATURE_RUN_STATUSES, FEATURE_TERMINAL_STATUSES, type FeatureRunStatus, failUnauthorizedFeatureEnrollment, featureRuns, featureRunsTracking, foldCompletedFeatureRun, stampFeatureEngineCompleted, withFeatureLaunchLock } from "./feature.ts";
import { MISSING_PR_STATUS } from "./gatePasses.ts";
import { EnrollmentUnauthorizedError, enrollmentRepoRefusal, recordedOwnership } from "./identity.ts";
import { activeStatusesFor } from "./instanceTracking.ts";
import { missingPrNotFound, missingPrUnverified } from "./missingPr.ts";
import { type Plan, plans, plansTracking, planTasks } from "./plan.ts";
import { parsePr } from "./prParse.ts";
import { PR_TRACKING_VIEW, prsTracking, submitPr, type TrackedPullRequest } from "./prSubmit.ts";
import { ENGINE_TERMINAL_STATES, ORPHANED_STATUS, RECONCILE_VANISHED_REASON } from "./reconcile.ts";
import { releaseGraphRunLocksConfirmed, sweepStrandedGraphLocks } from "./repoLockStore.ts";
import { serialSection } from "./serialTx.ts";
import { now, PERSISTED_MAX_ROUNDS } from "./serviceConfig.ts";


/** Recompute an epic's derived `delivery` signal at READ TIME (epic #412) from the SAME pure
 * `deriveDelivery` the `plan_delivery` VIEW encodes — by joining each slice `plan_tasks.pr_key` →
 * `pull_requests.status` (a dangling `pr_key` counts as in-flight, never false-`landed`). The
 * `plans.delivery` column was RETIRED, so the pollers that still need the signal derive it here
 * rather than reading a denormalised column. Non-`done` plans short-circuit to `null` (the view's
 * behaviour) without the per-plan task join. `statusByPrKey` is an optional once-per-pass PR-status
 * map (the pollers preload it to avoid an N+1); when omitted (a one-off caller like the
 * acknowledge-epic op) it loads only THIS plan's slice PRs on demand — never the whole table. */
export async function derivePlanDelivery(
  data: DataLayer,
  plan: Plan,
  statusByPrKey?: Map<string, string>,
): Promise<string | null> {
  if (plan.status !== "done") return null;
  const tasks = await planTasks(data).find({ plan_key: plan.plan_key });
  const prStatuses: string[] = [];
  for (const t of tasks) {
    if (!t.pr_key) continue;
    let status = statusByPrKey?.get(t.pr_key);
    if (status === undefined && !statusByPrKey) {
      // On-demand caller: fetch just this slice's PR row rather than loading the whole table.
      // Read the ADR-0065 derived edge so an out-of-band-terminated slice reads `abandoned`.
      status = (await prsTracking(data).get(t.pr_key))?.derived_status;
    }
    prStatuses.push(status ?? MISSING_PR_STATUS);
  }
  // Issue #1409 review: follow-up runs that JOINED this epic are part of its delivery too — otherwise
  // an epic reads `landed` (and promotes) while a joined follow-up is still running. A joined run with a
  // PR contributes that PR's status; a still-live run without a PR yet counts as in-flight; a terminal
  // run that never opened a PR delivered nothing and is not counted.
  for (const m of await epicMemberRunsOf(data, plan.plan_key)) {
    if (m.pr_key) {
      let status = statusByPrKey?.get(m.pr_key);
      if (status === undefined && !statusByPrKey) status = (await prsTracking(data).get(m.pr_key))?.derived_status;
      prStatuses.push(status ?? MISSING_PR_STATUS);
    } else if (!FEATURE_TERMINAL_STATUSES.some((t) => t === m.derived_status)) {
      prStatuses.push(MISSING_PR_STATUS);
    }
  }
  return deriveDelivery(plan.status, prStatuses).delivery;
}

/** The feature runs that joined an epic (issue #1409), with their PR and terminal-folded status. */
async function epicMemberRunsOf(data: DataLayer, epicKey: string): Promise<{ pr_key: string | null; derived_status: string }[]> {
  const members = await data.table<{ feature_key: string; epic_key: string }>("epic_member_runs", "feature_key").find({ epic_key: epicKey });
  const out: { pr_key: string | null; derived_status: string }[] = [];
  for (const m of members) {
    const run = await featureRunsTracking(data).get(m.feature_key);
    if (run) out.push({ pr_key: run.pr_key ?? null, derived_status: run.derived_status });
  }
  return out;
}

/** The ONE PR-snapshot-guarded feature-delivery write (issue #1222 review), shared by edge (1)'s
 * `converging` reconcile and the `opened` handoff. The verdict was derived from a PR row PRELOADED at the
 * top of the pass, so write only while the run is still the status/incarnation we read AND the PR row is
 * still that snapshot (base status, loop `process_key`, derived status — or still absent), and a
 * terminal `merged` only while the PR is still recorded landed. A concurrent false-merge repair or
 * `submitPr` reopen therefore makes a stale verdict a no-op the next pass re-derives. */
export async function writeFeatureDeliveryGuarded(
  data: DataLayer,
  run: { feature_key: string; status: string; pr_key: string | null; process_key?: string | null },
  status: string,
  label: string,
  trackedPr: { pr_key: string; status: string | null; process_key?: string | null; derived_status: string | null } | null,
): Promise<boolean> {
  const res = await data.open().exec(
    `UPDATE "feature_runs" SET "status" = ?, "delivery_label" = ?, "updated_at" = ? WHERE "feature_key" = ? AND "status" = ?
       AND "pr_key" IS ? AND "process_key" IS ?
       AND (? <> 'merged' OR EXISTS (SELECT 1 FROM "pull_requests" p WHERE p."pr_key" = ? AND (p."status" = 'merged' OR p."merged_at" IS NOT NULL))
            OR EXISTS (SELECT 1 FROM "merges" m WHERE m."pr_key" = ? AND m."outcome" = 'merged'))
       AND ((? IS NULL AND NOT EXISTS (SELECT 1 FROM "pull_requests" p WHERE p."pr_key" = ?))
            OR EXISTS (SELECT 1 FROM "pull_requests" p WHERE p."pr_key" = ? AND p."status" IS ? AND p."process_key" IS ?
              AND EXISTS (SELECT 1 FROM "${PR_TRACKING_VIEW}" v WHERE v."pr_key" = p."pr_key" AND v."derived_status" IS ?)))`,
    // PR-loop pin (issue #1222 review): the verdict was derived from the PREloaded PR row, so write
    // only while that row is still the same snapshot (base status + loop `process_key`, or still
    // absent). A concurrent `submitPr` reopen/re-enroll swaps the row, making a stale verdict
    // (e.g. `abandoned`) a no-op that the next pass re-derives from the live loop.
    [
      status,
      label,
      now(),
      run.feature_key,
      run.status,
      run.pr_key,
      run.process_key ?? null,
      status,
      run.pr_key,
      run.pr_key,
      trackedPr ? trackedPr.pr_key : null,
      run.pr_key,
      run.pr_key,
      trackedPr ? trackedPr.status : null,
      trackedPr ? (trackedPr.process_key ?? null) : null,
      // Derived-verdict pin: a concurrent confirmed `pr.merge` audit can flip the VIEW's
      // `derived_status` (e.g. `abandoned` → `merged`) without touching base status/process_key.
      trackedPr ? trackedPr.derived_status : null,
    ],
  );
  return res.changed > 0;
}

/** Reconcile each in-flight FEATURE run against ENGINE truth (fix: Feature history stuck at
 * `converging`; issue #808: raise-only runs wedge in Active). Two idempotent, best-effort edges over
 * the canonical feature reconciliation — no parallel reconciler:
 *
 * 1. CONVERGING → terminal (from its handed-off PR). A feature run ends its own process with
 *    `status = converging` and its PR's live outcome (merged / converged / abandoned) thereafter lives
 *    only on the `pull_requests` row keyed by `pr_key` — so the Feature history grid, which reads
 *    `feature_runs`, showed `converging` forever. The `feature_runs` twin of `pollDelivery`: for each
 *    run currently `converging` with a `pr_key`, project the PR's status onto `feature_runs.status`
 *    (advancing it to the matching terminal outcome once the PR settles) + a human `delivery_label`.
 *
 * 2. COMPLETED → terminal (from the engine instance; issue #808). A raise-only / normally-completing
 *    run ends its process with the non-terminal base `status = running` and is NEVER handed to a PR
 *    loop, so neither edge (1) nor `instanceTracking`'s TERMINATED → `abandoned` edge folds it — it
 *    would wedge in Active forever ("poller owns liveness; never leave a run on a status no pass
 *    scans"). This owns the COMPLETED → terminal fold for such runs, mirroring the taskless-plan pass
 *    ({@link pollTasklessPlanTermination}, #624) and {@link pollDeliveryGraphPhase}. Scoped to
 *    `running` — the only non-terminal, non-parked status that can reach COMPLETED (`escalated` /
 *    `awaiting_operator` keep the instance ALIVE at a user task, owned by their own edges) — so a
 *    `converging` run is untouched by this fold. Liveness is read off the ADR-0065 derived tracking
 *    VIEW (`derived_status`), so a run TERMINATED out of band (folding `derived_status` → `abandoned`)
 *    is left to the `onTerminated` edge and never re-queried every pass. Writes only on a real
 *    COMPLETED read (idempotent — a pass over a still-active or already-terminal run is a no-op).
 *
 * 3. MID-HANDOFF `opened` → terminal (PR #809 review / escalation 162). `record-feature` writes base
 *    `status = opened` for a converge-REQUESTED run too, BEFORE `gw-converge` hands it to
 *    `converge-feature` (which flips it to `converging` and enrolls the PR via `submitPr`). That
 *    transient `opened` + `converge=1` + `pr_key` window is NOT dismissable (`featureReadModel` excludes
 *    it so a premature ack can't drag a still-converging run to History), yet `opened` is no
 *    `instanceTracking` activeStatus and neither edge (1) nor (2) scans it — so a row stranded there has
 *    no owner. This owns that liveness, deciding PR-FIRST (never off the FEATURE instance state alone —
 *    that was the drift surface): the `pull_requests` row keyed by `pr_key` is the single source of truth
 *    for whether `submitPr` enrollment happened. If a PR row EXISTS, enrollment succeeded and the PR is a
 *    live/settled SEPARATE process whose outcome edge (1) owns — fold `opened` → `converging`/terminal via
 *    the same `deriveFeatureDelivery`, NEVER `abandoned` (it is structurally impossible for this edge to
 *    abandon an enrolled PR). ONLY when NO PR row exists (enrollment never happened) is the engine probed:
 *    a mid-handoff row can then only be stranded if its instance died before `submitPr`, so a KNOWN
 *    terminal (or genuinely absent) instance means the handoff was interrupted — fold to the terminal
 *    `abandoned` (mirroring `onTerminated`). That probe applies the reconcile-probe tri-state
 *    (app/reconcile.ts): ACTIVE is left for `converge-feature`, and an instance whose snapshot carries an
 *    empty/unknown state is SPARED (never folded off a wire shape we misread). A key edge (2) folded THIS
 *    pass is skipped (it is already terminalized, not stranded). Read off the derived tracking VIEW so an
 *    out-of-band fold is not re-queried; scoped to `converge=1 AND pr_key` (a raise-only or keyless
 *    `opened` is genuinely terminal, owned by its own dismissable edge). */
export async function pollFeatureDelivery(
  data: DataLayer,
  // Full `EngineClient`: edge (1) re-enrolls a converging run whose PR row is still missing via
  // `submitPr` (which needs `createInstance`), not just the `searchProcessInstances` the fold edges use.
  engine: EngineClient,
  // `github: false` (issue #1183): the re-enroll edge calls `submitPr`, which reads GitHub metadata, so
  // it is withheld while quota pacing defers GitHub passes; the engine-only fold edges still run.
  opts: {
    missingPrNotFound?: Set<string>;
    missingPrUnverified?: Set<string>;
    github?: boolean;
    /** Edge (5) (issue #1748): GitHub's confirmed merge verdict for a PR key (`true` only on a confirmed
     *  merge; `false`/`null` leave the run alone). Absent → edge (5) is skipped. */
    isMerged?: (prKey: string) => Promise<boolean | null>;
    nowMs?: number;
  } = {},
) {
  const githubAllowed = opts.github !== false;
  const notFound = opts.missingPrNotFound ?? missingPrNotFound;
  const unverified = opts.missingPrUnverified ?? missingPrUnverified;
  // Preload every PR status once per pass (mirrors pollDelivery — avoids an N+1 `prs(data).get`).
  // Read the ADR-0065 derived edge (`derived_status`) so a terminated run reads `abandoned`.
  const statusByPrKey = new Map<string, string>();
  // Also index each tracked PR row so edge (1) can distinguish a NEVER-enrolled PR (no row) from a
  // PARTIALLY-enrolled one (row present, but `submitPr` crashed after the row insert and before
  // `createInstance` returned, so `process_key` is NULL and no instance exists — #704/#497 phantom).
  // Keep the whole row (not just the key) so the terminal-status classification below reads the
  // ADR-0065 `.derived_status`, satisfying the derive-only-reader class guard (#503/#704).
  const prRowByKey = new Map<string, TrackedPullRequest>();
  for (const pr of await prsTracking(data).all()) {
    statusByPrKey.set(pr.pr_key, pr.derived_status);
    prRowByKey.set(pr.pr_key, pr);
  }
  // Only `converging` runs are ever reconciled — query them via the `feature_runs(status)` index
  // (db/migrations/028) instead of scanning all history, so this pass stays O(in-flight), not
  // O(total runs), as the table grows.
  for (const run of await featureRuns(data).find({ status: "converging" })) {
    if (!run.pr_key) continue;
    try {
      const prStatus = statusByPrKey.get(run.pr_key) ?? null;
      let trackedPr = prRowByKey.get(run.pr_key) ?? null;
      // RE-ENROLL a converging run whose PR is not actually live, in EITHER of two shapes (PR #809
      // review):
      //   (a) NO `pull_requests` row (`prStatus === null`) — since `converge-feature` writes
      //       `converging` BEFORE `submitPr`, a terminate/crash in that gap (or an old submit failure /
      //       store desync) leaves a converging row whose PR was never enrolled; and
      //   (b) a PARTIALLY-enrolled row — present but with NO `process_key` and a non-terminal status:
      //       `submitPr` inserts the row before `createInstance`, so a create-instance failure/crash
      //       after the insert leaves a `converging` PR row with `process_key` NULL and no instance
      //       (#704/#497 phantom). `prStatus` is non-null there, so the (a) check alone would skip it and
      //       it would wedge `converging` forever with no PR process.
      // Both heal via the SAME idempotent `submitPr`: it is idempotent on the PR key (a redundant call
      // on an already-live PR early-returns `alreadyRunning`), and now treats a keyless non-terminal row
      // as resubmittable, so it re-creates the instance and installs `process_key`. `convergeOnly` and
      // `humanApproval` mirror `converge-feature` — derived from the run's `auto_merge`/`human_approval`.
      const partiallyEnrolled =
        trackedPr != null && trackedPr.process_key == null && !TERMINAL_STATUSES.includes(trackedPr.derived_status);
      // A key the missing-PR reconciler saw definitively absent on GitHub is NOT re-enrolled (issue
      // #1089): enrolling would insert a row for a nonexistent PR and hide it from the grace-expiry
      // failure verdict. The reconciler clears the verdict the moment GitHub reports it again.
      // Likewise a key whose last lookup was UNKNOWN: re-enrollment waits for a positive GitHub answer.
      const verifiedAbsent = prStatus === null && (notFound.has(run.pr_key) || unverified.has(run.pr_key));
      if (githubAllowed && ((prStatus === null && !verifiedAbsent) || partiallyEnrolled)) {
        const parsed = parsePr(run.pr_key);
        if (parsed) {
          // Issue #1940: the originating feature's repository scope binds EVERY enrollment it drives,
          // including a partial-PR repair (which keeps the PR row's own ownership below).
          const featureOwner = recordedOwnership(data, { kind: "feature", subjectKey: run.feature_key, processKey: run.process_key ?? null }, parsed.repo);
          const refusal = enrollmentRepoRefusal(featureOwner, parsed.prKey, parsed.repo);
          if (refusal !== null) throw new EnrollmentUnauthorizedError(refusal);
          await submitPr(
            data,
            engine,
            parsed,
            [],
            // A partially-enrolled row keeps its persisted round budget (issue #1088), resolved
            // under the submit lock so a concurrent stamp is never overwritten by this snapshot.
            PERSISTED_MAX_ROUNDS,
            false,
            run.feature_key,
            run.human_approval === 1,
            // Thread the run's escalation-steward opt-in (issue #889 review) so a re-enrolled PR
            // inherits the feature run's enrolment — and a partial-enrollment repair never overwrites
            // the PR row's previously persisted opt-in with the `false` default.
            run.auto_resolve_escalations === 1,
            // Merge intent (issue #916): the canonical positive `autoMerge`, derived from the run's
            // durable `auto_merge` flag (mirrors `converge-feature`).
            run.auto_merge === 1,
            // Operator steering (issue #956 review): the run's durable instruction text, so a
            // poller-driven (re-)enrollment — which has no job variables — recovers the same
            // steering the `converge-feature` worker would have forwarded.
            null,
            null,
            typeof run.custom_instructions === "string" ? run.custom_instructions : null,
            null,
            false,
            true,
            // Issue #1189: a poller-first FIRST enrollment is the feature's own PR, so it carries the
            // feature submitter (as `converge-feature` would); a partial-enrollment repair keeps the PR's.
            trackedPr == null ? recordedOwnership(data, { kind: "feature", subjectKey: run.feature_key }, parsed.repo) : null,
          );
          // This pass itself (re-)enrolled the PR loop: re-pin the CAS below to the loop it installed,
          // so only a CONCURRENT swap (not our own enrollment) voids the write.
          trackedPr = (await prsTracking(data).get(run.pr_key)) ?? null;
        }
      }
      const { status, label } = deriveFeatureDelivery(prStatus);
      if (run.status !== status || run.delivery_label !== label) {
        // Guarded compare-and-set (issue #1222 review): the PR status was preloaded at the top of the
        // pass, so a concurrent false-merge repair may have retracted it since. Write only while the run
        // is still the status we read, still the SAME incarnation (pr_key/process_key, null-safe — a
        // concurrent `startFeature` replacement must never inherit the old PR's verdict) AND, for a terminal `merged`, while the PR is still recorded landed.
        await writeFeatureDeliveryGuarded(data, run, status, label, trackedPr);
      }
    } catch (err) {
      // Issue #1940: a repository-authorization refusal is permanent; fold the run instead of retrying.
      if (err instanceof EnrollmentUnauthorizedError && run.pr_key) {
        await failUnauthorizedFeatureEnrollment(data, run.feature_key, run.process_key ?? null, run.pr_key, err.message);
        continue;
      }
      console.error(`[poller] feature delivery ${run.feature_key}: ${err}`);
    }
  }
  // Edge (2): COMPLETED → terminal for a normally-completing `running` run (issue #808). Read the
  // derived tracking VIEW so a base-`running` row whose instance TERMINATED out of band (derived
  // `abandoned`) is skipped here (the `onTerminated` edge owns it) and never re-queried the engine.
  // Feature keys this edge folds this pass are tracked in `foldedByCompletion` so edge (3) — which
  // re-reads the DB and would otherwise see a row edge (2) just moved to `opened` in the SAME pass —
  // leaves them alone (PR #809 review): edge (2) has already assigned such a row its terminal outcome.
  const foldedByCompletion = new Set<string>();
  for (const run of await featureRunsTracking(data).find({ status: "running" })) {
    if (!run.process_key) continue;
    if (run.derived_status !== "running") continue;
    const processKey = run.process_key;
    try {
      const snapshots = await engine.searchProcessInstances({ processInstanceKeys: [processKey] });
      const state = snapshots.find((s) => String(s.processInstanceKey) === processKey)?.state ?? null;
      if (state !== "COMPLETED") continue;
      const { status, label } = deriveFeatureCompletion(run);
      // Guarded CAS (not a blind update-by-key): a concurrent `startFeature` may have re-seeded this
      // same row to a fresh `running` incarnation (new `process_key`) in the window since the engine
      // read above — the guard makes such a lost race a no-op instead of clobbering the new run.
      if (await foldCompletedFeatureRun(data, run.feature_key, processKey, status, label)) {
        foldedByCompletion.add(run.feature_key);
        // The instance was just observed COMPLETED: persist the engine-completion marker so a folded
        // `opened` row is dismissable (issue #810 §B). A lost race here is healed by edge (4).
        if (status === "opened") await stampFeatureEngineCompleted(data, run.feature_key, processKey);
      }
    } catch (err) {
      console.error(`[poller] feature completion ${run.feature_key}: ${err}`);
    }
  }
  // Edge (3): mid-handoff `opened` → `abandoned` for a run whose instance died before convergence (PR
  // #809 review, issue #808 follow-up). `record-feature` writes base `status="opened"` for a
  // converge-REQUESTED run TOO, BEFORE `gw-converge` hands it to `converge-feature` (which flips it to
  // `converging`). That transient `opened` + `converge=1` + non-null `pr_key` window is deliberately
  // NOT dismissable (`featureReadModel` excludes it, so a premature ack can't drag a still-converging
  // run to History) — but `opened` is not an `instanceTracking` activeStatus (nano.app.json), and
  // neither the converging edge (1) nor the running edge (2) scans it, so an instance TERMINATED in
  // that window would strand the row in Active FOREVER with `ack_open=0` and no reconciler. This edge
  // owns that liveness: a mid-handoff row can only LEAVE `opened` by writing `converging` (a clean
  // handoff) — so if its instance is a KNOWN terminal (or genuinely absent) while the row still reads
  // `opened`, the handoff was interrupted (out-of-band terminate / crash) and the run is folded to the
  // terminal `abandoned` (the same edge `instanceTracking.onTerminated` applies to a tracked run's
  // out-of-band termination). The snapshot is read with the SAME tri-state as the reconcile probe
  // (app/reconcile.ts): a still-ACTIVE instance is left untouched (`converge-feature` will advance it),
  // and an instance present with an empty/unknown/newly-introduced state is SPARED, never folded off a
  // wire shape we misread. A row edge (2) folded to `opened` in THIS pass is skipped (`foldedByCompletion`)
  // — it is already terminalized, not a stranded handoff. Read the derived tracking VIEW so a row
  // already folded `abandoned` out of band is skipped and never re-queried. Guarded CAS on the OLD
  // `process_key` + `status='opened'`, so a concurrent `startFeature` re-seed is a no-op, never a
  // clobber. Scoped to `converge=1 AND pr_key` — a raise-only (`converge=0`) or keyless (`pr_key IS
  // NULL`) `opened` is genuinely terminal and owned by its own dismissable edge, so it is never queried here.
  for (const run of await featureRunsTracking(data).find({ status: "opened" })) {
    if (!run.process_key || !run.pr_key || run.converge !== 1) continue;
    if (run.derived_status !== "opened") continue;
    // Edge (2) may have folded a COMPLETED `running` run to `opened` in THIS pass (thread 1): that row
    // is already terminalized by its own derivation, not a stranded mid-handoff — never re-fold it here.
    if (foldedByCompletion.has(run.feature_key)) continue;
    const processKey = run.process_key;
    try {
      // PR-DERIVED liveness FIRST (PR #809 review / escalation 162 decision 2): a `pull_requests` row
      // keyed by `pr_key` is the single source of truth for "did `submitPr` enrollment actually happen".
      // If one EXISTS, `converge-feature` already enrolled the PR — it is a live/settled SEPARATE process
      // whose outcome edge (1) owns — so the handoff was NOT interrupted regardless of the FEATURE
      // instance's engine state. Project the PR's derived outcome onto the row (fold `opened` →
      // `converging`/terminal via the SAME `deriveFeatureDelivery` edge (1) uses) and NEVER abandon it.
      // This makes it structurally impossible for the handoff edge to abandon an enrolled PR — inferring
      // "interrupted" from the FEATURE instance state alone was the drift surface. The engine probe below
      // is reached ONLY when no PR row exists (enrollment never happened), the genuine interrupted handoff.
      const prStatus = statusByPrKey.get(run.pr_key) ?? null;
      if (prStatus !== null) {
        const { status, label } = deriveFeatureDelivery(prStatus);
        // Same PR-snapshot-guarded CAS as edge (1) (issue #1222 review): the verdict came from the
        // preloaded PR row, so a concurrent repair/reopen voids this write instead of going stale.
        await writeFeatureDeliveryGuarded(data, run, status, label, prRowByKey.get(run.pr_key) ?? null);
        continue;
      }
      // A key the missing-PR reconciler verified ABSENT on GitHub is owned by its grace-period verdict
      // (issue #1089): folding it `abandoned`/`handoff interrupted` here would bypass the grace window
      // and the intended `failed` outcome (with its missing-PR reason). Leave it to the reconciler.
      // Likewise an UNKNOWN lookup (unverified): the PR may yet be found merged, or fail past grace —
      // abandoning here would drop it from every later missing-PR pass and lose that outcome.
      if (notFound.has(run.pr_key) || unverified.has(run.pr_key)) continue;
      const snapshots = await engine.searchProcessInstances({ processInstanceKeys: [processKey] });
      const match = snapshots.find((s) => String(s.processInstanceKey) === processKey);
      // Interpret the snapshot with the SAME tri-state semantics as the reconcile engine-probe
      // (app/reconcile.ts): ACTIVE → still mid-handoff; a KNOWN terminal state or a genuinely-absent
      // instance → the handoff was interrupted (fold); an instance present with an empty/unknown/
      // newly-introduced state → a partial answer this app cannot interpret, so spare the row rather
      // than fold a possibly still-live run to `abandoned` off a wire shape we misread (thread 3).
      const state = match ? String(match.state ?? "").trim().toUpperCase() : null;
      if (state === "ACTIVE") continue; // still mid-handoff — converge-feature will advance it
      if (state !== null && !ENGINE_TERMINAL_STATES.has(state)) continue; // unknown/empty → spare
      // state === null (engine answered, instance absent) OR a known terminal → interrupted handoff.
      await foldCompletedFeatureRun(data, run.feature_key, processKey, "abandoned", "handoff interrupted", "opened");
    } catch (err) {
      console.error(`[poller] feature handoff ${run.feature_key}: ${err}`);
    }
  }
  // Edge (4): ENGINE-COMPLETION marker for a finished `opened` run (issue #810 §B). `record-feature`
  // writes `opened` BEFORE the instance runs `gw-blocked`/`gw-converge`/End, so the row reads `opened`
  // while its instance is still ACTIVE; the read model therefore gates an `opened` row's dismissability
  // on the persisted `engine_completed_at` marker, and THIS edge owns stamping it. Scoped to the rows
  // edge (3) does not own (a raise-only `converge=0` or keyless `pr_key IS NULL` run) — a mid-handoff
  // row leaves `opened` via `converging`, or is folded `abandoned` by edge (3). Same tri-state snapshot
  // read as edge (3): ACTIVE or an unknown/empty state is spared (stays non-dismissable, re-probed next
  // pass); a KNOWN terminal or a genuinely-absent instance is settled. A row with no `process_key` (a
  // crash after the engine accepted the start but before its key was saved) has no instance to probe,
  // so it can never be shown live — it is stamped, so it cannot wedge un-dismissable in Active forever.
  for (const run of await featureRunsTracking(data).find({ status: "opened" })) {
    if (run.engine_completed_at != null) continue;
    if (run.derived_status !== "opened") continue;
    if (run.pr_key && run.converge === 1 && run.process_key) continue; // edge (3)'s mid-handoff row
    try {
      if (run.process_key) {
        const processKey = run.process_key;
        const snapshots = await engine.searchProcessInstances({ processInstanceKeys: [processKey] });
        const match = snapshots.find((s) => String(s.processInstanceKey) === processKey);
        const state = match ? String(match.state ?? "").trim().toUpperCase() : null;
        if (state === "ACTIVE") continue;
        if (state !== null && !ENGINE_TERMINAL_STATES.has(state)) continue;
        await stampFeatureEngineCompleted(data, run.feature_key, processKey);
      } else {
        // A null `process_key` may be a launch still awaiting `createInstance` (PR #1329 review), not a
        // settled phantom: stamp it UNDER the same per-key launch lock, so it runs only after any in-flight
        // launch settled. The stamp's `process_key IS NULL` CAS is then a no-op once the key is installed,
        // and only a genuinely keyless phantom is stamped.
        await withFeatureLaunchLock(run.feature_key.toLowerCase(), () => stampFeatureEngineCompleted(data, run.feature_key, null));
      }
    } catch (err) {
      console.error(`[poller] feature engine-completion ${run.feature_key}: ${err}`);
    }
  }
  if (githubAllowed && opts.isMerged) await promoteLateMergedFeatureRuns(data, opts.isMerged, opts.nowMs ?? Date.now());
}

/** How long after its last write a `converged` / raise-only `opened` run is still watched for a late merge. */
export const LATE_MERGE_WATCH_MS = 30 * 24 * 60 * 60 * 1000;
/** Minimum spacing between GitHub merge reads of one PR by edge (5). */
export const LATE_MERGE_RECHECK_MS = 10 * 60 * 1000;
/** Max GitHub merge reads edge (5) spends per poller pass (throttled rows don't consume it). */
export const LATE_MERGE_MAX_PER_PASS = 10;
const lateMergeCheckedAt = new Map<string, number>();

/** Edge (5) of {@link pollFeatureDelivery} (issue #1748): a run whose PR merged AFTER the run settled on a
 *  non-merged terminal — `converged` (auto-merge off; a human merged it later) or a raise-only `opened`
 *  (`converge != 1`, no PR loop at all) — was never revisited by edges (1)–(4), so it never reached
 *  `merged` and the post-merge issue settlement (`listUnsettledMergedRuns`, status `merged` only) never
 *  started. This promotes such a run to `merged` on a CONFIRMED GitHub merge, so the ONE settlement pass
 *  then settles its issue exactly once per incarnation. Bounded to recently-written runs and throttled per
 *  PR so historical rows cost nothing. Guarded CAS on status + incarnation (`pr_key`/`process_key`). A
 *  raise-only `opened` row is only considered once its instance finished (`engine_completed_at`). */
export async function promoteLateMergedFeatureRuns(
  data: DataLayer,
  isMerged: (prKey: string) => Promise<boolean | null>,
  nowMs: number,
  maxPerPass: number = LATE_MERGE_MAX_PER_PASS,
): Promise<string[]> {
  const db = data.open();
  const cutoff = new Date(nowMs - LATE_MERGE_WATCH_MS).toISOString();
  // Query and update each run in their own `serialSection` (the GitHub read stays outside both), so
  // neither joins another handler's suspended SQLite transaction (lost write on rollback / dirty read).
  const rows = await serialSection(() => db.query<{ feature_key: string; status: string; pr_key: string; process_key: string | null }>(
    `SELECT "feature_key", "status", "pr_key", "process_key" FROM "feature_runs"
       WHERE "pr_key" IS NOT NULL AND "updated_at" >= ?
         AND ("status" = 'converged' OR ("status" = 'opened' AND "converge" IS NOT 1 AND "engine_completed_at" IS NOT NULL))
         ORDER BY "updated_at" DESC, "feature_key"`,
    [cutoff],
  ));
  const promoted: string[] = [];
  let probed = 0;
  // One verdict per PR per pass: `pr_key` is non-unique, so runs sharing a PR reuse one probe.
  const verdicts = new Map<string, Promise<boolean | null>>();
  // Fair budget: drop throttled rows, then probe never-checked PRs first and the least-recently-checked
  // next (stable on the newest-first query order), so a burst of newer PRs cannot starve an older one.
  const due = rows
    .map((run, idx) => ({ run, idx, last: lateMergeCheckedAt.get(run.pr_key) }))
    .filter((c) => c.last === undefined || nowMs - c.last >= LATE_MERGE_RECHECK_MS)
    .sort((a, b) => (a.last ?? -1) - (b.last ?? -1) || a.idx - b.idx);
  for (const { run } of due) {
    let verdict = verdicts.get(run.pr_key);
    if (verdict === undefined) {
      if (probed >= maxPerPass) continue;
      probed++;
      lateMergeCheckedAt.set(run.pr_key, nowMs);
      verdict = isMerged(run.pr_key);
      verdicts.set(run.pr_key, verdict);
    }
    try {
      if ((await verdict) !== true) continue;
      const res = await serialSection(() =>
        db.exec(
          `UPDATE "feature_runs" SET "status" = 'merged', "delivery_label" = 'merged', "updated_at" = ? WHERE "feature_key" = ? AND "status" = ? AND "pr_key" IS ? AND "process_key" IS ?`,
          [new Date(nowMs).toISOString(), run.feature_key, run.status, run.pr_key, run.process_key],
        ),
      );
      if (res.changed > 0) promoted.push(run.feature_key);
    } catch (err) {
      console.error(`[poller] feature late merge ${run.feature_key}: ${err}`);
    }
  }
  return promoted;
}

/** Test seam: forget edge (5)'s per-PR throttle. */
export function resetLateMergeThrottle(): void {
  lateMergeCheckedAt.clear();
}

/** The `pull_requests` statuses a PR instance can be parked-and-active on, DERIVED from the single
 * source of truth (`instanceTracking.pull_requests.activeStatuses` in nano.app.json) so the app-side
 * scan can never drift from the reconciler's notion of "in-flight". `pollUserTasks` scans only these
 * for an open `wait-answer` escalation, so the pass stays O(in-flight PRs), not O(all PRs). */
export const PR_ACTIVE_STATUSES: readonly string[] = activeStatusesFor("pull_requests");

/** The `plans` statuses a plan instance can be parked-and-active on, DERIVED from the same single
 * source of truth (`instanceTracking.plans.activeStatuses`) so `pollUserTasks`' plan scan can never
 * drift from the reconciler — mirroring `PR_ACTIVE_STATUSES` rather than hard-coding a second list. */
export const PLAN_ACTIVE_STATUSES: readonly string[] = activeStatusesFor("plans");

/** The `feature_runs` statuses a feature instance can be parked-and-active on, DERIVED from the same
 * single source of truth (`instanceTracking.feature_runs.activeStatuses`) so `pollUserTasks`' feature
 * scan can never drift from the reconciler — mirroring `PR_ACTIVE_STATUSES`/`PLAN_ACTIVE_STATUSES`
 * rather than hard-coding a second list. Notably includes the non-terminal `awaiting_operator`, so a
 * run that terminates while parked at `feature-blocked` still gets the `onTerminated` reconciliation
 * (rather than stranding at `awaiting_operator` and blocking re-dispatch). Narrowed to the typed
 * `FeatureRunStatus` union (throwing on any manifest status the code doesn't know) so the derived
 * list can feed `featureRuns(data).find({ status })` directly. */
function toFeatureRunStatus(status: string): FeatureRunStatus {
  for (const known of FEATURE_RUN_STATUSES) if (known === status) return known;
  throw new Error(`nano.app.json: feature_runs.activeStatuses has unknown status "${status}"`);
}
export const FEATURE_ACTIVE_STATUSES: readonly FeatureRunStatus[] =
  activeStatusesFor("feature_runs").map(toFeatureRunStatus);

/** The subset of a Camunda-8 `/v2/user-tasks/search` result item this app reads for the engine-first
 * sweep. `userTaskKey` is the completable key; `elementId` is the BPMN element (the escalation kind);
 * `processInstanceKey` is the instance the task parks on (the raw REST surface carries it — the typed
 * `EngineClient.openUserTasks` seam deliberately omits it from `UserTaskSummary`); `state` is the task
 * lifecycle (`CREATED` while open/answerable). Keys are stringified defensively (the wire may send
 * either a JSON number or string). */
export interface UserTaskSearchItem {
  userTaskKey?: string | number;
  elementId?: string;
  processInstanceKey?: string | number;
  /** The top-level ancestor process instance in this task's callActivity hierarchy — present for
   *  hierarchies created on an engine carrying the read-model parent/root keys (Magikcraft/nano-bpm#977,
   *  engine-wasm ≥ 0.8.4). Equals `processInstanceKey` for a top-level task; for a task parked inside a
   *  callActivity CHILD instance (the shared `human-escalation`/`implement-cell` cells, ADR 0006 S4) it
   *  is the PARENT run's instance, so the poller can correlate the child-instance task back to the
   *  tracked feature/plan subject (issue #633). Absent (`null`) on a pre-#977 engine or a top-level
   *  task. The wire may send a JSON number or string. */
  rootProcessInstanceKey?: string | number | null;
  /** The element instance the task parks on (the scope its task-local variables live in). The wire may
   *  send a JSON number or string; absent on surfaces that omit it. */
  elementInstanceKey?: string | number | null;
  state?: string;
  /** The engine's resolution of the task's `.form` linkage (its `formId="X"`) to the deployed form's
   *  key, attached to the open task. Denormalised onto the row so the collapsed Tasks grid can render
   *  the deployed form per row (issue #461). The wire may send a JSON number or string. */
  formKey?: string | number;
}

/** One discovered open escalation user task, normalised for projection. */
export interface OpenUserTask {
  userTaskKey: string;
  elementId: string;
  processInstanceKey: string;
  /** The top-level ancestor instance key (`""` when the engine did not report one — a pre-#977 engine
   *  or a top-level task), used to correlate a callActivity child-instance task back to its parent run
   *  (issue #633). */
  rootProcessInstanceKey: string;
  /** The engine-reported `formKey`, or "" when the search omitted it (the poller then falls back to the
   *  kind's static `.form` linkage). */
  formKey: string;
  /** The element instance the task parks on, or "" when the search omitted it. */
  elementInstanceKey: string;
}

/** Poll pass (S8, #542 / ADR 0006 §4b): reconcile each LIVE epic's `plans.epic_phase` from the engine
 * element-instance model — the PURE read-model derivation that RETIRES the write-time stamp the spine
 * workers used to write. For each plan still live (`EPIC_LIVE_STATUSES`) with a running instance, read
 * its element instances (`searchElementInstances`, nano-ide#473) — the plan-fanout instance AND, once
 * the raw-REST surface is available, every callActivity CHILD cell instance (ADR 0006 S4, #603/#633),
 * gathered via the engine's native parent/root traversal (`gatherHierarchyElementInstances`) so the
 * furthest-reached element INSIDE a child cell is seen — and project the furthest-reached active spine
 * element onto its domain phase (`deriveEpicPhaseLive`, app/epicPhase.ts — the SAME `ELEMENT_PHASE`
 * structural map the stamp used). The wave label rides the `plan_wave_progress` rollup VIEW (the single
 * wave-frontier source, 060/082), so the Implementing band reads `wave n/t` without a second wave
 * derivation. Writes only on a real change (a steady-state pass is a no-op) and leaves the last phase
 * untouched when nothing active marks one (`null`), so a plan parked on non-spine plumbing never
 * clobbers to blank. The terminal `Dispatched` phase is a COMPLETION marker (no ACTIVE token to read
 * once the instance ends), so a second pass derives it from the durable terminal status
 * (`deriveTerminalEpicPhase` over `done` epics) rather than the fleeting ACTIVE `record-results` token
 * a coarse poll would miss. Best-effort + idempotent — a per-plan failure is isolated. */
export async function pollEpicPhase(
  data: DataLayer,
  engine: Pick<EngineClient, "searchElementInstances">,
  engineRest?: EngineRest,
) {
  const rest = engineRest
    ? {
        base: engineRest.restAddress.replace(/\/+$/, ""),
        headers: engineHeaderSource({ "content-type": "application/json" }, engineRest.auth),
      }
    : null;
  const waveByPlan = new Map<string, { current: number | null; total: number | null }>();
  for (const w of await data
    .table<{ plan_key: string; wave_count: number | null; current_wave: number | null }>(
      "plan_wave_progress",
      "plan_key",
    )
    .all()) {
    // Coerce SQL NULL to `null` so a missing `current_wave`/`wave_count` stays MISSING through the
    // wave label — a wave number that coerced to `0` would otherwise mislabel an unknown wave as
    // `wave 1/t` (the derivation guards this too, see `toWave`, which treats `null`/`undefined` alike).
    waveByPlan.set(w.plan_key, {
      current: w.current_wave ?? null,
      total: w.wave_count ?? null,
    });
  }
  for (const status of EPIC_LIVE_STATUSES) {
    for (const plan of await plans(data).find({ status })) {
      if (!plan.process_key) continue;
      try {
        const elements = await gatherHierarchyElementInstances(engine, rest, plan.process_key);
        const phase = deriveEpicPhaseLive(elements, waveByPlan.get(plan.plan_key) ?? undefined);
        if (phase !== null && phase !== plan.epic_phase) {
          await plans(data).update(plan.plan_key, { epic_phase: phase, updated_at: now() });
        }
      } catch (err) {
        console.error(`[poller] epic phase ${plan.plan_key}: ${err}`);
      }
    }
  }
  // Terminal "Fleet dispatched" phase: a COMPLETION marker, derived from the durable terminal status
  // rather than a fleeting ACTIVE `record-results` token a coarse poll would miss (#542 review). A
  // `done` epic that dispatched ≥1 slice freezes at Dispatched; a taskless `done` and any non-`done`
  // terminal are left untouched (`deriveTerminalEpicPhase` returns null). Idempotent — writes only on
  // a real change, so a steady-state pass over already-Dispatched rows is a no-op.
  for (const plan of await plans(data).find({ status: "done" })) {
    const phase = deriveTerminalEpicPhase(plan.status, plan.task_count);
    if (phase !== null && phase !== plan.epic_phase) {
      await plans(data).update(plan.plan_key, { epic_phase: phase, updated_at: now() });
    }
  }
}

/** Poll pass (issue #624): own the taskless plan's COMPLETED → `done` transition from ENGINE truth.
 *
 * A taskless plan (`task_count = 0`, the planner emitted no tasks) is NO LONGER collapsed to terminal
 * `done` by `record-plan` — "the planner produced nothing this pass" is an INTERMEDIATE state, not an
 * ended process (the plan-fanout instance is still live and may re-plan, escalate, or be cancelled).
 * So the plan stays non-terminal (`planning`) until its process instance ACTUALLY ends, and terminal
 * `plans.status` follows engine instance liveness rather than the empty-plan heuristic that rendered
 * the epic "Done" over a live (in fact looping) instance.
 *
 * This pass owns the COMPLETED → `done` edge for such plans, mirroring the delivery-graph
 * COMPLETED → `done` transition ({@link pollDeliveryGraphPhase}): `instanceTracking`'s `onTerminated`
 * edge reconciles only TERMINATED (→ `abandoned` on `derived_status`), never COMPLETED, so a taskless
 * plan whose instance ends GREEN would otherwise stay `planning` forever. A taskful plan reaches
 * `done` through its own `record-results` finalizer, so this pass is scoped to `task_count = 0` and to
 * the live rows only. Liveness is read off the ADR-0065 derived tracking VIEW (`plansTracking`'s
 * `derived_status`), NOT the base `plans.status`: a taskless plan whose instance TERMINATED out of
 * band keeps base `status = planning`/`dispatched` while `derived_status` folds to `abandoned`, so a
 * base-status scan would re-query the engine for that already-dead row every pass forever. Skipping
 * rows whose `derived_status` is no longer live confines the engine read to genuinely-live plans and
 * never races a worker-owned terminal. Best-effort +
 * idempotent: writes only on a real COMPLETED read, so a steady-state pass over a still-active
 * instance is a no-op (the acceptance guarantee — a taskless plan is never terminal while active). */
export async function pollTasklessPlanTermination(
  data: DataLayer,
  engine: Pick<EngineClient, "searchProcessInstances">,
) {
  for (const status of EPIC_LIVE_STATUSES) {
    for (const plan of await plansTracking(data).find({ status })) {
      if (plan.task_count !== 0 || !plan.process_key) continue;
      // Base `status` is live, but the instance may have TERMINATED out of band (folding
      // `derived_status` → `abandoned`); skip such derive-only-terminal rows so the pass only
      // queries the engine for genuinely-live plans (ADR-0065).
      if (!EPIC_LIVE_STATUSES.some((s) => s === plan.derived_status)) continue;
      const processKey = plan.process_key;
      try {
        const snapshots = await engine.searchProcessInstances({ processInstanceKeys: [processKey] });
        const state = snapshots.find((s) => String(s.processInstanceKey) === processKey)?.state ?? null;
        if (state === "COMPLETED") {
          // Guarded CAS, never a blind update: the engine read is async, so an operator decision (e.g.
          // the lock-drain abandon, `foldAbandonedPlan`) or a resubmitted incarnation can land between
          // the scan and this write. Fold only the EXACT incarnation observed, still taskless and live.
          await data
            .open()
            .exec(
              `UPDATE "plans" SET "status" = ?, "outcome" = COALESCE("outcome", ?), "updated_at" = ? WHERE "plan_key" = ? AND "process_key" = ? AND "task_count" = 0 AND "status" IN (${EPIC_LIVE_STATUSES.map(() => "?").join(", ")})`,
              ["done", "planner emitted no tasks", now(), plan.plan_key, processKey, ...EPIC_LIVE_STATUSES],
            );
        }
      } catch (err) {
        console.error(`[poller] taskless plan termination ${plan.plan_key}: ${err}`);
      }
    }
  }
}

/** Poll pass (ADR 0005 slice S5): reconcile each RUNNING delivery-graph run's derived phase from
 * engine truth, and complete it when its instance ends. A delivery graph is a DYNAMIC compiled
 * process with no happy-path host worker, so — unlike `plans`/`feature_runs`, whose spine workers
 * write their own terminal row — this pass owns both the parked-node projection AND the COMPLETED→done
 * transition (instanceTracking's `onTerminated` edge reconciles only TERMINATED, never COMPLETED, so
 * a graph that ends normally would otherwise stay `running` forever). Generalises the `epic_phase`
 * derived-phase machinery to a graph whose element ids aren't known ahead of time: the parked-node
 * label is derived from the run row's stamped `human_labels` + the instance's live USER_TASK parks.
 * The parked node is read from the unified element-instance wait-state channel
 * (`searchElementInstanceWaitStates({ waitStateType: "USER_TASK" })`, S8, #542/nano-ide#473) — the
 * Zeebe-parity source of truth now that the engine projects USER_TASK wait states (Magikcraft/nano-bpm#1042;
 * #596 reverts the #594 interim `searchUserTasks` fallback). `deriveDeliveryPhase` consumes only `elementId`.
 * Scoped to `running` rows (an `awaiting-approval` run has no instance yet), so it stays O(in-flight). */
export async function pollDeliveryGraphPhase(
  data: DataLayer,
  engine: Pick<EngineClient, "searchProcessInstances" | "searchElementInstanceWaitStates" | "searchUserTasks" | "searchVariables" | "cancelInstance" | "publishMessage" | "searchElementInstances">,
) {
  // A cancelled graph instance never reaches its steps' lock release: free (and confirm) the repo locks
  // its steps hold or queue (PR #1363 review). Throws when unconfirmed so the caller keeps the cleanup
  // retryable on the next pass.
  // Keyed by the graph RUN (its lock run-key prefix), not a rediscovered instance: an unconfirmed release
  // from an earlier pass is retried even after the cancelled instance stopped being ACTIVE.
  const releaseGraphLocks = async (runKey: string, processKey?: string): Promise<void> => {
    const lock = await releaseGraphRunLocksConfirmed(data, engine, runKey, 3, processKey);
    if (!lock.confirmed) throw new Error(`could not release the repo locks of graph run ${runKey}: ${lock.error ?? "unknown"}`);
  };
  // Owners whose engine check failed this pass: the lock sweep retains their locks (fail closed).
  const inconclusive = new Set<string>();
  for (const run of await deliveryGraphRuns(data).find({ status: "running" })) {
    if (!run.process_key) {
      // #852: a launch claim that never got an instance key within the TTL died mid-launch (the dispatch
      // process went down before deploy, so its own `markClaimFailed` never ran). Reconcile it to
      // `failed` so the cockpit stops showing a phantom in-flight run; a re-dispatch re-claims it. The
      // flip is a CAS on the snapshot we read (via `reconcileStaleLaunchClaim`), so a claim a concurrent
      // dispatch has already re-claimed between our `find()` and here is left untouched, never clobbered.
      // Reconcile-before-retire (issue #852 review — thread deliveryGraphRun.ts:180): the crash may have
      // happened AFTER `createInstance` succeeded but BEFORE the key was stamped, leaving a LIVE instance
      // executing this graph's side-effecting nodes. Retiring the row to `failed` and letting a
      // re-dispatch relaunch would then double-run those nodes. Cancel any still-ACTIVE instance of THIS
      // run (matched by its seeded `runKey` variable) BEFORE retiring the claim, so the recovery stays
      // at-most-once. Best-effort: a reconcile read failure must not wedge the pass — log and skip the
      // retire this pass (the row stays stale-claim `running` and is retried next pass). The definition
      // id is derived from the row's `digest` (`delivery-graph-<digest>`), NOT the `process_definition_id`
      // column — that column is stamped only AFTER a successful launch, so it is NULL on exactly the
      // crashed-mid-launch claim this path exists to recover.
      //
      // Fence the engine cancellation with the stale-claim CAS lease (issue #853 review — thread
      // service.ts:3077): the cancel is passed to `reconcileStaleLaunchClaim` as `finalize`, run INSIDE
      // the CAS transaction ONLY after the lease flip lands. Two races close:
      //   • a FRESH `running`/NULL-key claim (still within its TTL) is non-stale, so
      //     `reconcileStaleLaunchClaim` returns before the flip and the cancel never runs — a legitimate
      //     just-launched instance (createInstance succeeded, key stamp pending) is never cancelled; and
      //   • a concurrent dispatch that RE-CLAIMS the row first (refreshing `updated_at`) makes the CAS
      //     match zero rows, so `finalize` never runs and the live replacement is never cancelled — the
      //     retire is finalized only for the lease owner, and the lease is non-reclaimable for the
      //     cancel's duration (the flipped `failed` row fails the dispatch's `status <> 'running'` guard).
      // Best-effort: a reconcile read failure must not wedge the pass — `finalize` throws, the
      // transaction rolls back (the row stays stale-claim `running`), we log and skip the retire this
      // pass, and the next pass retries. A fail-closed `ReconcileConflictError` (an ACTIVE
      // same-definition instance with no readable run-root `runKey`, e.g. a pre-upgrade legacy original)
      // takes this same path: the retire is deferred rather than relaunching a possible duplicate.
      const cancelOriginal = async () => {
        if (!run.digest) return;
        const cancelled = await reconcileOriginalInstanceBeforeRelaunch(engine, {
          runKey: run.run_key,
          processDefinitionId: `${DELIVERY_GRAPH_PROCESS_ID}-${run.digest}`,
        });
        if (cancelled.length > 0) {
          console.error(`[poller] delivery graph ${run.run_key}: cancelled a still-running original instance before retiring the stale claim: ${cancelled.join(", ")}`);
        }
      };
      try {
        // The locks are released AFTER the retire commits, never inside its transaction (PR #1981
        // review): one lock order — the repo mutex before the DB queue — so a release that waited for a
        // repo mutex while holding the queue cannot deadlock an acquire/park/handoff holding that mutex.
        // A failed release here is reclaimed by `sweepStrandedGraphLocks` (the run is no longer active).
        if (await reconcileStaleLaunchClaim(data, run, cancelOriginal)) await releaseGraphLocks(run.run_key);
      } catch (err) {
        console.error(`[poller] delivery graph ${run.run_key}: reconcile-before-retire failed, leaving the claim for next pass: ${err}`);
      }
      continue;
    }
    const processKey = run.process_key;
    try {
      const [snapshots, parks] = await Promise.all([
        engine.searchProcessInstances({ processInstanceKeys: [processKey] }),
        engine.searchElementInstanceWaitStates({ processInstanceKey: processKey, waitStateType: "USER_TASK" }),
      ]);
      const state = snapshots.find((s) => String(s.processInstanceKey) === processKey)?.state ?? null;
      // A null snapshot read is inconclusive too: the active-element check was skipped, so the sweep
      // must retain this owner's locks rather than trust a cached terminal edge (issue #1494 review).
      if (state === null) inconclusive.add(run.run_key);
      const activeElements = await activeElementIdsOf(engine, processKey, state);
      if (activeElements.length > 0) {
        console.error(`[poller] delivery graph ${run.run_key}: engine reports ${state} for ${processKey} but ${activeElements.length} element(s) are still ACTIVE (${activeElements.join(", ")}) — holding the run running`);
      }
      // Issue #1916: a human node parks in its OWN shared `delivery-human` child instance, so add those
      // parks (mapped to the node's canonical task id) to the graph instance's own.
      const cellParks = state === "ACTIVE" ? await deliveryHumanCellParks(engine, processKey) : [];
      const derived = deriveDeliveryPhase(state, [...parks, ...cellParks], parseHumanLabels(run.human_labels), activeElements);
      // An inconclusive instance read (no snapshot for this key) skips the active-element read, so it
      // cannot confirm the mismatch has cleared: preserve any stored flag rather than clearing it and
      // flipping the effective status back to the cached terminal edge (issue #1494 review).
      // Preserve the mismatch PHASE too — the UI shows `phase`, so replacing it would hide the warning.
      const projection =
        state === null && run.engine_mismatch ? { ...derived, phase: run.phase ?? derived.phase, phase_node_id: null, engine_mismatch: run.engine_mismatch } : derived;
      // Terminal reconciliation releases the steps' repo locks FIRST (a step that held to the end, or one
      // cut off by a terminate); an unconfirmed release leaves the row `running` so the next pass retries.
      if (DELIVERY_GRAPH_TERMINAL_STATUSES.includes(projection.status)) await releaseGraphLocks(run.run_key, processKey);
      if (
        run.status !== projection.status ||
        run.phase !== projection.phase ||
        run.phase_node_id !== projection.phase_node_id ||
        (run.engine_mismatch ?? null) !== projection.engine_mismatch
      ) {
        // CAS on the snapshot we projected from (issue #1111 review): a dispatch may have settled this row
        // and launched a REPLACEMENT instance between our `find()` and here. Matching only `run_key` would
        // write the OLD instance's COMPLETED projection over the live replacement (marking it `done` and
        // inviting a duplicate dispatch), so require the row still be `running` on the observed process key.
        await data
          .open()
          .exec(
            `UPDATE "delivery_graph_runs" SET "status" = ?, "phase" = ?, "phase_node_id" = ?, "engine_mismatch" = ?, "updated_at" = ? WHERE "run_key" = ? AND "status" = 'running' AND "process_key" = ?`,
            [projection.status, projection.phase, projection.phase_node_id, projection.engine_mismatch, now(), run.run_key, processKey],
          );
      }
    } catch (err) {
      inconclusive.add(run.run_key);
      console.error(`[poller] delivery graph ${run.run_key}: ${err}`);
    }
  }
  // Issue #1884: the instance reconciler folds a `running` row whose instance it cannot see to
  // `orphaned` — including a graph whose instance COMPLETED normally before this pass recorded it. That
  // row then never leaves the active list (phase still `Running`). Re-read engine truth for orphaned runs
  // and settle a COMPLETED instance (with no still-active elements) to `done`, like the pass above would.
  const orphanedRuns = await data
    .open()
    .query<DeliveryGraphRun>(`SELECT * FROM "delivery_graph_runs" WHERE "status" = ? AND "process_key" IS NOT NULL`, [ORPHANED_STATUS]);
  for (const run of orphanedRuns) {
    try {
      if (await settleCompletedOrphanedRun(data, engine, run)) {
        console.error(`[poller] delivery graph ${run.run_key}: settled an orphaned run whose instance ${run.process_key} COMPLETED to done`);
      }
    } catch (err) {
      inconclusive.add(run.run_key);
      console.error(`[poller] delivery graph ${run.run_key}: ${err}`);
    }
  }
  // Issue #1494: a run stored terminal (`done`/`abandoned`) while its instance still had ACTIVE elements
  // — misclassified before the mismatch guard existed — is reopened to `running` so the pass above follows
  // it from the next poll. Scoped to UNACKNOWLEDGED terminal rows (an operator-dismissed run is filed
  // history), so the scan stays bounded by the Active grid rather than all of history.
  // Filtered IN the database (PR #1500 review) so a poll never materialises dismissed history.
  const unacknowledgedTerminal = await data
    .open()
    .query<DeliveryGraphRun>(
      `SELECT * FROM "delivery_graph_runs" WHERE "status" IN ('done', 'abandoned') AND "acknowledged_at" IS NULL AND "process_key" IS NOT NULL`,
    );
  for (const run of unacknowledgedTerminal) {
    try {
      if (await reopenMisclassifiedTerminalRun(data, engine, run)) {
        console.error(`[poller] delivery graph ${run.run_key}: reopened a ${run.status} run whose instance ${run.process_key} still has ACTIVE elements`);
      }
    } catch (err) {
      inconclusive.add(run.run_key);
      console.error(`[poller] delivery graph ${run.run_key}: ${err}`);
    }
  }
  // Lock-row sweep (PR #1363 review): reclaims graph-step locks of runs that left `running` without this
  // pass (orphaned by the instance reconciler) or that a delayed acquire inserted after terminal cleanup.
  // Runs LAST (issue #1494 review): the passes above flag/reopen engine-state mismatches first, so the
  // sweep's mismatch-aware liveness never reclaims the locks of a run whose gates are still ACTIVE.
  try {
    await sweepStrandedGraphLocks(data, engine, inconclusive);
  } catch (err) {
    console.error(`[poller] delivery graph lock sweep: ${err}`);
  }
}

/** Issue #1884: settle ONE `orphaned` delivery-graph run whose engine instance actually COMPLETED to
 * `done` (phase `Completed`), releasing its steps' repo locks first. Any other engine state (unknown,
 * TERMINATED, still ACTIVE, or COMPLETED with active elements) leaves the row untouched. CAS on the
 * observed `orphaned` status + process key. Returns whether the row was settled. */
export async function settleCompletedOrphanedRun(
  data: DataLayer,
  engine: Pick<EngineClient, "searchProcessInstances" | "searchElementInstances" | "searchVariables" | "publishMessage" | "cancelInstance">,
  run: DeliveryGraphRun,
): Promise<boolean> {
  const processKey = run.process_key;
  if (!processKey || String(run.status) !== ORPHANED_STATUS) return false;
  // PR #1885 review: an engine reset can re-mint this process key for an UNRELATED instance. Only an
  // orphan the instance reconciler folded because the instance VANISHED from view is a settle candidate —
  // a row orphaned by an engine-reset (epoch regression) or any other reason may point at a reused key.
  if (!(await orphanedOnlyByVanish(data, run.run_key, processKey))) return false;
  const snapshots = await engine.searchProcessInstances({ processInstanceKeys: [processKey] });
  const snapshot = snapshots.find((s) => String(s.processInstanceKey) === processKey);
  const state = snapshot?.state ?? null;
  if (state !== "COMPLETED") return false;
  // Ownership: the instance must run THIS graph's own (digest-keyed) process definition. Fail closed when
  // either side cannot name it — a reused key on another definition must never settle this run.
  const ownDefinition = run.process_definition_id;
  if (!ownDefinition || snapshot?.processDefinitionId !== ownDefinition) return false;
  if ((await activeElementIdsOf(engine, processKey, state)).length > 0) return false;
  const derived = deriveDeliveryPhase(state, [], {});
  const lock = await releaseGraphRunLocksConfirmed(data, engine, run.run_key, 3, processKey);
  if (!lock.confirmed) throw new Error(`could not release the repo locks of graph run ${run.run_key}: ${lock.error ?? "unknown"}`);
  const res = await data
    .open()
    .exec(
      `UPDATE "delivery_graph_runs" SET "status" = ?, "phase" = ?, "phase_node_id" = NULL, "engine_mismatch" = NULL, "updated_at" = ? WHERE "run_key" = ? AND "status" = ? AND "process_key" = ?`,
      [derived.status, derived.phase, now(), run.run_key, ORPHANED_STATUS, processKey],
    );
  return res.changed > 0;
}

/** Whether every `reconcile_provenance` record of this run's orphaning names the vanished-instance reason
 * for this exact process key (and at least one exists). An engine-reset orphaning — or provenance for a
 * different key — means the key may since have been re-minted for an unrelated instance. */
async function orphanedOnlyByVanish(data: DataLayer, runKey: string, processKey: string): Promise<boolean> {
  const rows = await data
    .open()
    .query<{ reason: string; key_value: string | null }>(
      `SELECT "reason", "key_value" FROM "reconcile_provenance" WHERE "source_table" = 'delivery_graph_runs' AND "pk_value" = ?`,
      [runKey],
    );
  return rows.length > 0 && rows.every((r) => r.reason === RECONCILE_VANISHED_REASON && r.key_value === processKey);
}

/** Poll pass (ADR 0005 Decision 7): age out staged delivery-graph proposals whose TTL has elapsed by
 * flipping them to `expired`, so they drop out of the cockpit's staged grid rather than lingering there
 * only to fail dispatch. The grid filters purely on `status = 'staged'` (its datasource cannot express an
 * `expires_at > now` comparison), so this reconciliation sweep is what realises the proposal TTL. It is
 * data-only and idempotent — a proposal already terminal is left untouched. */
export async function pollDeliveryProposals(data: DataLayer) {
  try {
    await sweepExpiredProposals(data);
  } catch (err) {
    console.error(`[poller] delivery graph proposals sweep: ${err}`);
  }
}

/** Budget for the optional probe-number lookup in {@link readinessPreflightLabel}: well under the 15 s task
 *  deadline, so a slow full-value read drops only the `probe #N` tag, never the known blocker. */
export const PROBE_POSITION_LOOKUP_DEADLINE_MS = 3_000;

/** Which GitHub-consuming parts of `pollOnce`'s engine-REST block run this pass (issue #1183).
 * The wave-gate barrier classifies each armed target via GitHub (`fetchPrState`), and the incident
 * pass's finisher retires/finalizes finished PRs via GitHub — so both are withheld while the quota
 * deadline defers GitHub passes; the incident MIRROR (engine-only) still runs on the base cadence. */
export function engineStagePlan(
  github: boolean,
  engine: EngineClient,
  token: string,
): { waveGates: boolean; incidentFinisher: IncidentPrFinisher | undefined } {
  return github ? { waveGates: true, incidentFinisher: { engine, token } } : { waveGates: false, incidentFinisher: undefined };
}
