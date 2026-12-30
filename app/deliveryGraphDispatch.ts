// app/deliveryGraphDispatch.ts — the delivery-graph DISPATCH core (ADR 0005 Decision 7, issue #460).
// This is the retained run-launch logic (compile → content-address → idempotent at-most-once claim →
// deploy+start the S4 runner → stamp the instance) extracted out of the removed agent `start` door so
// it is invoked ONLY from the cockpit dispatch action — never an agent-callable operation.
//
// The old `start` door gated dispatch on a REPLAYABLE `approvalToken` (the content digest handed back
// to the same caller), which let any holder of the API credential self-approve. Under issue #460 the
// human clicking Dispatch in the cockpit IS the approval — so there is NO approval gate here; the
// authorization lives in the fact that only the cockpit dispatch seam reaches this code, not the agent
// surface. What IS retained is the durable at-most-once launch fence (`claimRunForLaunch`) and the
// idempotency short-circuit, so a double-click or a re-dispatch never double-launches a graph's side
// effects.

import { createHash } from "node:crypto";
import type { AppApi } from "@nanobpm/urban";
import type { DeliveryGraph } from "../nano-generated/api-io.d.ts";
import { resolveAutoResolveEscalations } from "./autoResolveEscalations.ts";
import { activationGuidanceEnabled, activationGuidanceSource, type GuidanceExposure, recordGuidanceAssignment, recordGuidanceExposures } from "./computeActivationGuidance.ts";
import { canonicalJson, validateDeliveryGraph } from "./deliveryGraph.ts";
import { compileDeliveryGraphSemantic, DELIVERY_GRAPH_PROCESS_ID, digestInvisibleRawValues, graphCarriesRedactedSecrets } from "./deliveryGraphCompiler.ts";
import {
  buildDeliveryGraphRunRow,
  buildHumanLabels,
  claimRunForLaunch,
  computeRunKey,
  DELIVERY_PHASE,
  type DeliveryGraphRunBranchScope,
  type DeliveryGraphRunIdentity,
  deliveryGraphRunBranchScopes,
  deliveryGraphRunIdentities,
  deliveryGraphRuns,
  isStaleLaunchClaim,
  reconcileOriginalInstanceBeforeRelaunch,
  releaseLostLaunchClaim,
  reopenMisclassifiedTerminalRun,
  settleEndedRunningRun,
} from "./deliveryGraphRun.ts";
import type { DeliveryRunTimeouts } from "./deliveryRunner.ts";
import { deliveryGraphDigest, freshBranchScope, runDeliveryGraph } from "./deliveryRunner.ts";
import type { EffectiveSettings } from "./effectiveSettings.ts";
import { inheritedPriority, NORMAL_PRIORITY, type RunPriority, recordRunPriority, resolvePriority, withRunStart } from "./priority.ts";
import { releaseGraphRunLocksConfirmed } from "./repoLockStore.ts";

export { freshBranchScope };

/** The outcome of a dispatch attempt — mirrors the retained run lifecycle. `ok:false` carries the
 * path-qualified compile/validation errors (a staged graph should always recompile, but a corrupt
 * stored graph is refused cleanly rather than throwing). */
export type DispatchDeliveryGraphResult =
  | {
      ok: true;
      status: "running";
      runKey: string;
      digest: string;
      sideEffecting: boolean;
      alreadyRunning: boolean;
      /** Whether the returned run is PROVABLY this exact graph. Always true for a fresh launch. For an
       *  `alreadyRunning` short-circuit it is true iff the running row's persisted lossless
       *  {@link deliveryGraphIdentityFingerprint} matches the incoming graph's — i.e. a same-payload
       *  retry, not a credential-different graph re-staged under the same explicit `idempotencyKey` (and
       *  false for a pre-migration-113 row whose fingerprint is NULL, an unprovable identity). The
       *  dispatch door refuses a secret-bearing short-circuit only when this is false (issue #778 review
       *  — thread dispatchDeliveryGraph.ts:332). */
      identityConfirmed: boolean;
      processInstanceKey?: string;
      processDefinitionId?: string;
      /** The settings seeded on the instance this dispatch started (issue #1059); absent on a short-circuit. */
      effective?: EffectiveSettings;
    }
  | { ok: false; errors: { path: string; message: string }[]; fenced?: true };

/** An approval-scoped launch fence (issue #1111 review — thread deliveryGraphDispatch.ts:199). The
 * run-row claim serialises launches per `runKey`, but once a run ENDS its row is relaunchable, so two
 * overlapping requests holding the SAME approval (e.g. one staged proposal revision) could each launch
 * it. `acquire` atomically consumes that approval and is invoked only AFTER this dispatch wins the run
 * claim and BEFORE any side effect; a `false` aborts the launch (`fenced: true`) and restores the run
 * row. `release` returns the approval if the launch then fails, so it can be retried. */
export interface LaunchFence {
  acquire: () => Promise<boolean>;
  release: () => Promise<void>;
}

/** The LOSSLESS content-identity fingerprint of a graph — `sha256(digest \0
 * canonicalJson(digestInvisibleRawValues(graph)))`. The `digest` is content-addressed over the REDACTED
 * `semanticBpmn`, so it alone collapses secret-differing graphs onto one identity; folding in
 * {@link digestInvisibleRawValues} (the exact raw content the digest CANNOT see) restores a FULL identity
 * that distinguishes them — the SAME `(digest, invisible-values)` pair `stableProposalRunKey` keys the
 * keyless run key on. Persisted on the run row so an explicit-`idempotencyKey` short-circuit can prove
 * the running run is THIS exact graph (issue #778 review — thread dispatchDeliveryGraph.ts:332). */
export function deliveryGraphIdentityFingerprint(graph: DeliveryGraph, digest: string): string {
  const invisible = canonicalJson(digestInvisibleRawValues(graph));
  return createHash("sha256").update(`${digest}\u0000${invisible}`).digest("hex");
}

/** Persist a run's lossless identity fingerprint (upsert on `run_key`). A relaunch off a persisted row
 * under an explicit `idempotencyKey` may carry a DIFFERENT graph, so a PRIMARY-KEY fence collision folds
 * into an UPDATE that overwrites the stored fingerprint rather than surfacing — the same intended
 * outcome as the insert branch (mirrors `DurableResumeRegistry.recordEnrolment`). */
async function upsertRunIdentity(
  identities: ReturnType<typeof deliveryGraphRunIdentities>,
  row: DeliveryGraphRunIdentity,
): Promise<void> {
  try {
    await identities.insert(row);
  } catch (err) {
    if (!(err instanceof Error) || !/UNIQUE constraint failed/i.test(err.message)) throw err;
    await identities.update(row.run_key, { graph_fingerprint: row.graph_fingerprint });
  }
}

async function upsertBranchScope(
  scopes: ReturnType<typeof deliveryGraphRunBranchScopes>,
  row: DeliveryGraphRunBranchScope,
): Promise<void> {
  if ((await scopes.get(row.run_key)) == null) await scopes.insert(row);
  else await scopes.update(row.run_key, { branch_scope: row.branch_scope, updated_at: row.updated_at });
}

/** A pre-launch hook: called with the claimed run key after the claim and approval fence are won and
 *  before the engine instance starts. It may return the escalation ownership to launch with, and the batch
 *  whose priority the run takes (issue #2053). */
export type BeforeLaunch = (runKey: string) => Promise<{ escalationAssignee: string | null; escalationCandidateGroup: string | null; batchRunId?: string | null } | undefined>;

/** Dispatch a delivery graph as a running engine-native process — the operator action. Re-validates
 * and re-compiles the (already-staged) graph to derive its content digest + run-row shape, then
 * launches it through the durable at-most-once fence. Idempotent: a re-dispatch of an already-running
 * run short-circuits with `alreadyRunning` instead of double-launching. */
export async function dispatchDeliveryGraphRun(
  app: Pick<AppApi, "data" | "engine" | "log">,
  graph: unknown,
  options: { runKey?: string | null; title?: string | null; repository?: string | null; baseBranch?: string | null; repoless?: boolean; expectedDigest?: string | null; launchFence?: LaunchFence; beforeLaunch?: BeforeLaunch; priority?: number } & DeliveryRunTimeouts = {},
): Promise<DispatchDeliveryGraphResult> {
  const validationErrors = validateDeliveryGraph(graph);
  if (validationErrors.length > 0) {
    return { ok: false, errors: validationErrors };
  }
  // The graph passed the semantic validator above, so it is safe to narrow to the typed contract.
  // biome-ignore lint/plugin: validated external body narrowed to its contract after validateDeliveryGraph
  const typedGraph = graph as DeliveryGraph;
  // Semantic compile only (#852): this needs the digest / resolved model / side effects / human stops,
  // not the laid-out BPMN — `runDeliveryGraph` below runs the CPU-bound layout exactly once.
  // Escalation-steward opt-in resolved against the project default (issue #1357).
  const autoResolve = resolveAutoResolveEscalations(options.autoResolveEscalations, process.env, options.repository);
  const compiled = await compileDeliveryGraphSemantic(typedGraph);
  if (!compiled.ok) {
    return { ok: false, errors: compiled.errors };
  }

  const digest = deliveryGraphDigest(compiled.semanticBpmn);
  // ADDRESS-BEFORE-LAUNCH (issue #778 review — thread deliveryGraphCompiler.ts:1605): a staged proposal
  // is keyed by the digest computed AT STAGE TIME. The labels/`<bpmn:documentation>` this PR adds are
  // covered by that content digest, so after this compiler ships every proposal staged by the PREVIOUS
  // compiler RECOMPILES to a different digest. The caller (the dispatch door) hands us that stage-time
  // digest as `expectedDigest`; if the fresh recompile no longer matches it, the stored graph pre-dates
  // this compiler and its content address has drifted. REFUSE here — BEFORE the durable launch claim —
  // so we never launch the run and THEN report a post-launch 409 mismatch, which stranded a live run
  // against a proposal left `staged`. A clean refusal leaves nothing running; the operator recompiles to
  // re-stage under the current compiler. (A normal, same-compiler dispatch recompiles deterministically
  // to the same digest, so this is a no-op there.)
  const expectedDigest = typeof options.expectedDigest === "string" && options.expectedDigest.trim() !== "" ? options.expectedDigest.trim() : "";
  if (expectedDigest !== "" && digest !== expectedDigest) {
    app.log.warn("dispatch-delivery-graph refused: recompiled digest drifted from the staged address", { expectedDigest, digest });
    return {
      ok: false,
      errors: [
        {
          path: "digest",
          message:
            `this staged proposal was compiled under a different compiler version — it now recompiles to digest ${digest}, ` +
            `not the staged ${expectedDigest} its content address was pinned to, so it was NOT launched; recompile the graph to ` +
            "re-stage it under the current compiler before dispatching (issue #778)",
        },
      ],
    };
  }
  const explicitKey = typeof options.runKey === "string" && options.runKey.trim() !== "";
  // Option C (issue #778): the graph's identity is content-addressed over the REDACTED `semanticBpmn`
  // (issue #716), so two graphs differing ONLY in a redacted-away credential (a URL secret/`?query`/
  // `#fragment`, a `command` target, a `verifyCommand`/`bodyIncludes`/`stdoutIncludes` match secret, or
  // a free-form connector `payload`) share one digest — and a KEYLESS dispatch defaults `runKey` to that
  // digest, silently collapsing the second onto the first's still-running instance and reusing its
  // config. We accept the collision as by-design but REQUIRE an explicit `idempotencyKey` to
  // disambiguate such a secret-bearing graph, rather than launch it under an ambiguous identity.
  if (!explicitKey && graphCarriesRedactedSecrets(typedGraph)) {
    app.log.warn("dispatch-delivery-graph refused: secret-bearing graph needs an explicit idempotencyKey", { digest });
    return {
      ok: false,
      errors: [
        {
          path: "idempotencyKey",
          message:
            "this graph carries runtime values that redaction/normalisation strips from its content-addressed " +
            "digest — a URL credential/`?query`/`#fragment`, a `command` target, a `verifyCommand`/`bodyIncludes`/" +
            "`stdoutIncludes` match secret, a free-form connector `payload`, an untrimmed-whitespace difference in " +
            "an agent/human `prompt`, or a value that loses characters to XML sanitisation — so its digest cannot " +
            "distinguish it from another graph differing only in those values; supply an explicit `idempotencyKey` " +
            "to dispatch it (issue #778)",
        },
      ],
    };
  }
  const runKey = computeRunKey(options.runKey, digest);
  const sideEffecting = compiled.sideEffects.length > 0;
  const explicitTitle = typeof options.title === "string" && options.title.trim() !== "" ? options.title.trim() : "";
  const graphName = typeof typedGraph.name === "string" && typedGraph.name.trim() !== "" ? typedGraph.name.trim() : "";
  const title = explicitTitle || graphName || runKey;
  const runs = deliveryGraphRuns(app.data);
  const identities = deliveryGraphRunIdentities(app.data);
  // The lossless identity of THIS graph — persisted at launch in the `delivery_graph_run_identity` side
  // table, compared on a short-circuit so the door can distinguish a same-payload retry from a
  // credential-different graph re-staged under the same explicit key (issue #778 review — thread
  // dispatchDeliveryGraph.ts:332).
  const graphFingerprint = deliveryGraphIdentityFingerprint(typedGraph, digest);
  // Whether the run at `runKey` is PROVABLY this exact graph: a stored identity row that MATCHES ours. A
  // MISSING row (a run launched before this table existed, or a not-yet-stamped concurrent claim) is
  // unprovable → false, so the door refuses a secret-bearing short-circuit (the safe pre-existing 409).
  const identityConfirmed = async (): Promise<boolean> => {
    const identity = await identities.get(runKey);
    // `table.get()` resolves to `null` (NOT `undefined`) for a MISSING row — a run launched before this
    // side table existed, or a not-yet-stamped concurrent claim. A bare `!== undefined` admits that
    // `null` and then throws on `.graph_fingerprint`; `!= null` treats both absences as unprovable →
    // false, so the door reaches the safe pre-existing 409 instead of an incident (issue #778 review —
    // thread deliveryGraphDispatch.ts:175).
    return identity != null && identity.graph_fingerprint === graphFingerprint;
  };

  // Idempotency short-circuit — a re-dispatch onto a still-running run does NOT double-launch.
  let existing = await runs.get(runKey);
  // Never TRUST a terminal row either (issue #1494): a `done`/`abandoned` row whose instance still has
  // ACTIVE elements (gates still polling) is reopened to `running` first, so the short-circuit below
  // fires instead of launching a replacement next to the live original. A read failure fails CLOSED —
  // refuse the relaunch rather than risk a duplicate.
  if (existing && (existing.status === "done" || existing.status === "abandoned") && existing.process_key) {
    try {
      if (await reopenMisclassifiedTerminalRun(app.data, app.engine, existing)) {
        app.log.info("dispatch-delivery-graph reopened a terminal row whose instance still has active elements", { runKey, processInstanceKey: existing.process_key });
      }
      existing = await runs.get(runKey);
    } catch (err) {
      app.log.warn("dispatch-delivery-graph could not check the terminal row against the engine", { runKey, error: String(err) });
      return {
        ok: false,
        errors: [{ path: "runKey", message: "could not confirm the previous run's instance has no active elements; retry the dispatch" }],
      };
    }
  }
  // Never TRUST a `running` row (issue #1111): if its launched instance has already ended in the engine
  // (the poller's COMPLETED→done pass lagging or wedged), close it through the poller's own projection —
  // `done`/`abandoned`, process key kept — so this dispatch relaunches instead of short-circuiting
  // `alreadyRunning` onto a finished run. A read failure falls through to the conservative short-circuit.
  if (existing && existing.status === "running") {
    try {
      const settled = await settleEndedRunningRun(app.data, app.engine, existing);
      if (settled !== null) {
        app.log.info("dispatch-delivery-graph closed a running row whose instance had ended", { runKey, status: settled, processInstanceKey: existing.process_key });
      }
      // Re-read UNCONDITIONALLY after a successful engine check: a `null` can also mean the settlement
      // CAS lost to a concurrent poller pass that already flipped the row to `done`, so the pre-check
      // snapshot may be stale and must never drive the claim/short-circuit decision below.
      existing = await runs.get(runKey);
    } catch (err) {
      app.log.warn("dispatch-delivery-graph could not check the running row against the engine", { runKey, error: String(err) });
    }
  }
  // Capture staleness NOW, off the pre-claim snapshot, and reuse that ONE decision below: the claim
  // CAS below rewrites `updated_at`, so a staleness check after it would read the fresh claim and
  // never fire. Only a STALE re-claim needs reconcile-before-relaunch (a fresh claim or a terminal-row
  // re-run has no possibly-live original). Re-deriving staleness a second time here would race the TTL
  // boundary: `isStaleLaunchClaim` reads `Date.now()` afresh, so the row can cross the TTL between this
  // capture and a second check — the short-circuit would then stop firing while `reclaimingStaleClaim`
  // stays false, the CAS below would still reclaim the (now-stale) row, and the reconcile block would
  // be skipped, relaunching WITHOUT cancelling a possibly-live original. One captured decision keeps
  // the short-circuit and the reconcile in lock-step (issue #853 review — thread
  // deliveryGraphDispatch.ts:193).
  const reclaimingStaleClaim = existing != null && isStaleLaunchClaim(existing);
  // Capture the stale claim's original `updated_at` NOW, before the CAS below rewrites it: a
  // reconcile-read failure must restore the row to exactly this past-the-TTL timestamp so it stays a
  // RECLAIMABLE stale claim (see `revertToStaleClaim`). Captured as a value (not read back off
  // `existing` after the CAS) because the CAS refreshes `updated_at` in place.
  const staleClaimUpdatedAt = existing?.updated_at;
  // Branch scope (issue #1175 review — thread deliveryRunner.ts:194): a relaunch of a run that already
  // FINISHED (`done`/`abandoned`) is a new execution whose earlier branches may be merged/left on the
  // remote, so scope its generated branches by the finished instance too (its process key is unique per
  // execution, hence deterministic per relaunch). A fresh run, a stale re-claim, or a `failed` re-run is
  // unfinished work and keeps the scope PERSISTED on the row (`branch_scope`, else the run key) so WIP
  // branches are restored — never the bare run key of an earlier, already-merged execution.
  const branchScopes = deliveryGraphRunBranchScopes(app.data);
  const branchScope = deliveryBranchScope(runKey, existing, (await branchScopes.get(runKey))?.branch_scope);
  if (existing && existing.status === "running" && !reclaimingStaleClaim) {
    app.log.info("dispatch-delivery-graph short-circuit: already running", { runKey });
    return {
      ok: true,
      status: "running",
      runKey,
      digest: existing.digest,
      sideEffecting: existing.side_effecting === 1,
      alreadyRunning: true,
      identityConfirmed: await identityConfirmed(),
      processInstanceKey: existing.process_key ?? undefined,
      processDefinitionId: existing.process_definition_id ?? undefined,
    };
  }

  const rowBase = {
    runKey,
    digest,
    sideEffecting,
    nodeCount: compiled.resolved.nodes.length,
    humanNodeCount: compiled.humanNodes.length,
    sideEffectCount: compiled.sideEffects.length,
    title,
    humanLabels: buildHumanLabels(compiled),
    createdAt: existing?.created_at,
    // Opt-in escalation steward (issue #889): persist the run's opt-in so the steward's eligibility
    // derivation reads it off the durable row.
    autoResolveEscalations: autoResolve.value,
  };

  // Claim the run durably BEFORE the side effect (the at-most-once dispatch fence). A losing racer
  // never reaches `runDeliveryGraph` — it re-reads the winner's row and short-circuits.
  const claim = buildDeliveryGraphRunRow({ ...rowBase, status: "running", phase: DELIVERY_PHASE.RUNNING, processKey: null });
  // A value snapshot of the pre-claim row (the claim may refresh a cached row object in place), so a lost
  // approval fence can restore it exactly.
  const preClaimRow = existing ? { ...existing } : null;
  const preClaimScope = await branchScopes.get(runKey);
  const preClaimScopeRow = preClaimScope ? { ...preClaimScope } : null;
  const wonClaim = await claimRunForLaunch(app.data, Boolean(existing), claim, branchScope, preClaimRow ?? undefined);
  if (!wonClaim) {
    const won = await runs.get(runKey);
    // Only a concurrent RUNNING claim is "already running". A lost snapshot guard against a row that is
    // NOT running (e.g. a dismissed `done` run whose `updated_at` moved) launched nothing, so reporting
    // success would let the caller consume a staged proposal without a launch. Reject instead, so the
    // caller keeps the proposal and can retry from fresh state (issue #1175 review).
    if (won?.status !== "running") {
      app.log.warn("dispatch-delivery-graph refused: the run row changed concurrently and no launch is running", { runKey, status: won?.status });
      return {
        ok: false,
        errors: [{ path: "runKey", message: "the run changed concurrently while launching and nothing was launched; retry the dispatch" }],
      };
    }
    app.log.info("dispatch-delivery-graph short-circuit: launch claim raced a concurrent dispatch", { runKey });
    return {
      ok: true,
      status: "running",
      runKey,
      digest: won?.digest ?? digest,
      sideEffecting: won ? won.side_effecting === 1 : sideEffecting,
      alreadyRunning: true,
      identityConfirmed: await identityConfirmed(),
      processInstanceKey: won?.process_key ?? undefined,
      processDefinitionId: won?.process_definition_id ?? undefined,
    };
  }
  // Approval fence (issue #1111 review): consume the caller's approval atomically now that the run claim
  // is ours and nothing has launched. Losing it means a concurrent dispatch already launched off this
  // approval, so restore the pre-claim row exactly (or drop a fresh claim) and refuse — never relaunch.
  if (options.launchFence) {
    let acquired: boolean;
    try {
      acquired = await options.launchFence.acquire();
    } catch (err) {
      acquired = false;
      app.log.error("dispatch-delivery-graph launch fence threw", { runKey, error: String(err) });
    }
    if (!acquired) {
      // Restore the pre-claim row AND branch scope in ONE guarded transaction, so a concurrent dispatch
      // can never re-claim the restored row between the two writes and have its scope clobbered.
      await releaseLostLaunchClaim(app.data, claim, preClaimRow, preClaimScopeRow);
      app.log.warn("dispatch-delivery-graph refused: approval already consumed by a concurrent dispatch", { runKey });
      return {
        ok: false,
        fenced: true,
        errors: [{ path: "digest", message: "this approval was already consumed by a concurrent dispatch, so it was NOT launched again; re-stage the graph to run it again" }],
      };
    }
  }
  // Pre-launch hook (issue #1189 review): runs once the claim AND the approval fence are ours but before
  // the engine starts, so per-launch state (the submitter) is durable before any node of the instance can
  // read it; its escalation ownership is the snapshot the instance launches with.
  let ownership: Pick<DeliveryRunTimeouts, "escalationAssignee" | "escalationCandidateGroup"> = {
    escalationAssignee: options.escalationAssignee,
    escalationCandidateGroup: options.escalationCandidateGroup,
  };
  let launchSucceeded = false;
  // Runs only AFTER a stale re-claim's possibly-live original is reconciled (cancelled) and BEFORE the
  // replacement starts: a failed reconcile reverts to the stale claim with the original's attribution
  // untouched, so a still-live original is never re-attributed to this caller.
  let batchRunId: string | null = null;
  const runBeforeLaunch = async () => {
    if (!options.beforeLaunch) return;
    // Mandatory (issue #1940): the hook persists the run's authorization scope, so a failure must not
    // launch the run without it. The caller routes the throw through claim-failure recovery.
    const o = await options.beforeLaunch(runKey);
    if (!o) return;
    ownership = { escalationAssignee: o.escalationAssignee, escalationCandidateGroup: o.escalationCandidateGroup };
    batchRunId = o.batchRunId ?? null;
  };
  try {
    return await withRunStart([runKey], launchClaimed);
  } finally {
    if (options.launchFence && !launchSucceeded) await options.launchFence.release();
  }

  async function launchClaimed(alsoFrom: (key: string) => void): Promise<DispatchDeliveryGraphResult> {
  // On ANY post-claim failure — the identity/patch persistence just below OR the launch further down —
  // flip the claimed row to `failed` so no null-process_key `running` row is ever stranded and later
  // dispatches never short-circuit onto a phantom run.
  const markClaimFailed = async () => {
    const failed = buildDeliveryGraphRunRow({ ...rowBase, status: "failed", phase: DELIVERY_PHASE.FAILED, processKey: null });
    const { run_key, created_at, ...patch } = failed;
    await runs.update(runKey, patch);
  };
  // Reconcile-FAILURE recovery (issue #853 review — thread deliveryGraphDispatch.ts:280): a reconcile
  // READ/CANCEL failure must NOT retire the row to `failed`. A `failed` row is terminal, so
  // `isStaleLaunchClaim` rejects it and the NEXT dispatch re-runs it as a plain terminal-row relaunch —
  // WITHOUT re-entering reconcile-before-relaunch — double-launching the side-effecting nodes if the
  // original instance is in fact still live (the read failed only transiently). Instead revert the row
  // to the pre-claim STALE launch-claim snapshot so the reconcile is RETRIED before any relaunch: the
  // next dispatch sees a stale claim again (`reclaimingStaleClaim` → reconcile) and the poller sees one
  // too (`reconcileStaleLaunchClaim` cancels the original via `finalize`). This mirrors the poller's own
  // reconcile-failure behaviour, whose `finalize` throw rolls the CAS back to the same stale-claim
  // `running` state rather than failing it — one canonical "a failed reconcile leaves the row
  // reconcile-pending, never terminal" rule across both the dispatch and poller paths.
  const revertToStaleClaim = async () => {
    await runs.update(runKey, { status: "running", phase: DELIVERY_PHASE.RUNNING, process_key: null, process_definition_id: null, updated_at: staleClaimUpdatedAt });
  };
  // Reconcile-before-relaunch (issue #852 review — thread deliveryGraphRun.ts:180): if we just RE-CLAIMED
  // a STALE launch claim (a `running`/NULL-key row past its TTL), the original dispatch may have died
  // AFTER `createInstance` succeeded but BEFORE stamping the process key — leaving a LIVE instance
  // executing this graph's side-effecting nodes. A timeout alone cannot tell that from "died before
  // create". Now that the engine seam exposes it, close the window: cancel any still-ACTIVE instance of
  // this run (matched by its seeded `runKey` variable) BEFORE we launch a replacement, so the relaunch
  // stays at-most-once. Only a STALE re-claim needs this — a fresh claim or a terminal-row re-run has no
  // possibly-live original. The content-addressed definition id is derived from the STALE ROW's own
  // `digest` (`existing.digest`), NOT the freshly-compiled `digest` of THIS dispatch: under an explicit
  // idempotency key the re-dispatched graph can differ (digest drift), and the original was deployed
  // under `delivery-graph-<existing.digest>`. Searching under the new digest would miss the original and
  // strand it live — the exact double-launch this reconcile exists to prevent. Mirrors the poller, which
  // uses the stored `run.digest` (service.ts). `existing` is non-null whenever `reclaimingStaleClaim`.
  if (reclaimingStaleClaim) {
    const originalDigest = existing?.digest ?? digest;
    try {
      const cancelled = await reconcileOriginalInstanceBeforeRelaunch(app.engine, {
        runKey,
        processDefinitionId: `${DELIVERY_GRAPH_PROCESS_ID}-${originalDigest}`,
      });
      if (cancelled.length > 0) {
        app.log.warn("dispatch-delivery-graph cancelled a still-running original instance before relaunch", { runKey, cancelled });
      }
      // The cancelled original never reaches its steps' lock release (PR #1363 review): free and confirm
      // its repo locks before the relaunch, failing like a reconcile error (retried) when unconfirmed.
      // Keyed by the run, not the rediscovered `cancelled` list, so a release left unconfirmed by an
      // earlier attempt (whose instance is no longer ACTIVE) is still retried here.
      const lock = await releaseGraphRunLocksConfirmed(app.data, app.engine, runKey);
      if (!lock.confirmed) throw new Error(`could not release the repo locks of graph run ${runKey}: ${lock.error ?? "unknown"}`);
    } catch (err) {
      // A reconciliation read/cancel failure — OR a fail-closed `ReconcileConflictError` (an ACTIVE
      // same-definition instance with no readable run-root `runKey`, e.g. a pre-upgrade legacy original)
      // — must not strand the claim OR waive a blind relaunch through: revert to the pre-claim STALE
      // launch-claim so the reconcile is retried (by the next dispatch or the poller) BEFORE any
      // replacement launches, rather than retiring to `failed` (which a later dispatch would
      // short-circuit past into a possible double-launch).
      await revertToStaleClaim();
      app.log.error("dispatch-delivery-graph reconcile-before-relaunch threw", { runKey });
      throw err;
    }
  }
  try {
    await runBeforeLaunch();
    if (batchRunId) alsoFrom(batchRunId);
  } catch (err) {
    // Fail the claim (never strand a `running` null-key row); the finally releases the approval fence.
    await markClaimFailed();
    app.log.error("dispatch-delivery-graph beforeLaunch hook threw", { runKey, error: String(err) });
    throw err;
  }
  // Issue #2053: the priority given at dispatch, else that of the batch that staged this revision.
  let priority: RunPriority = NORMAL_PRIORITY;
  // The claim is ours — persist THIS run's lossless identity so a later same-key short-circuit can prove
  // the running run is this exact graph. Upsert: a relaunch off a persisted (e.g. failed) row under an
  // explicit key may carry a different graph, so overwrite the stored fingerprint. This runs AFTER the
  // durable `running` claim but is a SEPARATE write, so a transient failure here would otherwise strand
  // the claimed row as `running` with a null process key — later same-key dispatches would then
  // short-circuit onto that phantom run. Route the failure through the same claim-failure cleanup before
  // rethrowing so the phantom self-heals (issue #778 review — thread deliveryGraphDispatch.ts:229).
  try {
    priority = resolvePriority(options.priority, null) ?? (await inheritedPriority(app.data, batchRunId)) ?? NORMAL_PRIORITY;
    await upsertRunIdentity(identities, { run_key: runKey, graph_fingerprint: graphFingerprint, created_at: claim.created_at });
    // A relaunch's branch scope was persisted atomically with the launch claim (`claimRunForLaunch`); a
    // fresh run's scope is its run key (the same value a retry derives with no side-row), recorded here.
    if (!existing) await upsertBranchScope(branchScopes, { run_key: runKey, branch_scope: branchScope, updated_at: claim.updated_at });
    if (existing) {
      const { run_key, created_at, ...patch } = claim;
      await runs.update(runKey, patch);
    }
    // Issue #2053: recorded before the launch, so the PRs the run opens inherit it.
    await recordRunPriority(app.data, runKey, priority);
  } catch (err) {
    await markClaimFailed();
    app.log.error("dispatch-delivery-graph identity persistence threw", { runKey });
    throw err;
  }

  // Launch — deploy + start the compiled definition.
  let launched: Awaited<ReturnType<typeof runDeliveryGraph>>;
  // Opt-in activation guidance (issue #1562): null while `NANO_COMPUTE_GUIDANCE` is off (the default),
  // which leaves every prompt unchanged and records nothing. Any failure fails open.
  const guidanceExposures: GuidanceExposure[] = [];
  let guidanceSource: ReturnType<typeof activationGuidanceSource> = null;
  // Assignment evidence first, independent of launch success and exposure recording: the evaluation
  // report counts a run without exposure rows as baseline only when this recorded guidance as disabled.
  try {
    recordGuidanceAssignment(app.data.source().db, runKey, activationGuidanceEnabled(process.env), Date.now());
  } catch {
    app.log.warn("compute guidance assignment record failed", { runKey });
  }
  try {
    guidanceSource = activationGuidanceSource(app.data.source().db, runKey, Date.now());
  } catch {
    guidanceSource = null;
  }
  const source = guidanceSource;
  try {
    // Thread the operator-supplied run-level timeouts (#505) so a submission override reaches every
    // node's seeded `nodeInputs` (absent → the runner's PT1H/PT30M/P1D defaults).
    launched = await runDeliveryGraph(app.engine, typedGraph, {
      runKey,
      branchScope,
      nodeTimeout: options.nodeTimeout,
      probeTimeout: options.probeTimeout,
      escalationSlaTimeout: options.escalationSlaTimeout,
      probePollEvery: options.probePollEvery,
      lockDrainTimeout: options.lockDrainTimeout,
      escalationAssignee: ownership.escalationAssignee,
      escalationCandidateGroup: ownership.escalationCandidateGroup,
      // Host-git provisioning (#684/#686/#729): forward the run-level repo/base so the runner seeds the
      // `io.nanobpm.agentTask.repository` isolation envelope onto every agent cell's job. The envelope is
      // REQUIRED unless the run is EXPLICITLY `repoless` — an unresolved repo/base on a non-`repoless`
      // run is a hard launch failure (marked `failed` below via the catch), never a silent no-envelope
      // fallback to the shared launch dir. The dispatch door enforces the same contract at submit (400).
      repository: options.repository,
      baseBranch: options.baseBranch,
      repoless: options.repoless,
      // Opt-in escalation steward (issue #889): seeded as a run-root variable so every node's
      // escalation inherits it (and the delivery-connector propagates it to any enrolled PR).
      autoResolveEscalations: autoResolve.value,
      autoResolveEscalationsSource: autoResolve.source,
      priority: priority.priority,
      ...(source
        ? {
            activationGuidance: (nodeId: string, repo: string | null, element: string) => {
              const e = { ...source(nodeId, repo), element };
              guidanceExposures.push(e);
              return e;
            },
          }
        : {}),
    });
  } catch (err) {
    await markClaimFailed();
    app.log.error("dispatch-delivery-graph launch threw", { runKey });
    throw err;
  }
  if (!launched.ok) {
    await markClaimFailed();
    app.log.error("dispatch-delivery-graph launch failed", { runKey, count: launched.errors.length });
    return { ok: false, errors: launched.errors };
  }

  launchSucceeded = true;
  if (guidanceExposures.length > 0) {
    try {
      recordGuidanceExposures(app.data.source().db, runKey, String(launched.handle.processInstanceKey), guidanceExposures, Date.now());
    } catch {
      app.log.warn("compute guidance exposure record failed", { runKey });
    }
  }
  // Stamp the started instance key onto the claimed row.
  {
    const running = buildDeliveryGraphRunRow({
      ...rowBase,
      status: "running",
      phase: DELIVERY_PHASE.RUNNING,
      processKey: launched.handle.processInstanceKey,
      processDefinitionId: launched.handle.processDefinitionId,
    });
    const { run_key, created_at, ...patch } = running;
    await runs.update(runKey, patch);
  }
  // Layout never refuses a launch (issue #1005): a degraded diagram is recorded on the run's log instead.
  const { layout } = launched.handle;
  if (layout.mode !== "expanded") {
    app.log.warn("delivery graph dispatched with degraded layout", { runKey, mode: layout.mode, reason: layout.reason });
  }
  app.log.info("delivery graph dispatched", {
    runKey,
    processInstanceKey: launched.handle.processInstanceKey,
    layout: layout.mode,
  });
  return {
    ok: true,
    status: "running",
    runKey,
    digest,
    sideEffecting,
    alreadyRunning: false,
    identityConfirmed: true,
    processInstanceKey: launched.handle.processInstanceKey,
    processDefinitionId: launched.handle.processDefinitionId,
    effective: launched.handle.effective,
  };
  }
}

/** A finished run's relaunch scope (issue #1175). Encoded as `JSON.stringify([runKey, processKey])` — an
 * injective encoding: a JSON array literal is unambiguous for ANY pair of strings (control characters such
 * as NUL included), and a plain run-key scope would have to be that exact JSON text to collide. Unlike a
 * bare separator, no explicit run key (e.g. `rk:1` or `rk\u00001`) can forge the relaunch of `rk` from
 * instance `1`, so their generated branches can never collide. */
export function relaunchBranchScope(runKey: string, processKey: string): string {
  return JSON.stringify([runKey, processKey]);
}

/** The generated-branch scope for a launch of `runKey` given its pre-claim row (issue #1175). Exported for
 * tests. A finished (`done`/`abandoned`) row with a recorded instance yields
 * {@link relaunchBranchScope}`(runKey, processKey)`, so each relaunch of a completed run gets branches no
 * earlier execution used; an unfinished (failed/stale) row reuses its persisted `branch_scope` (so a retried
 * relaunch keeps ITS branches), else {@link freshBranchScope}`(runKey)`. */
export function deliveryBranchScope(
  runKey: string,
  existing: { status: string; process_key?: string | null } | null | undefined,
  storedScope?: string | null,
): string {
  const finished = existing != null && (existing.status === "done" || existing.status === "abandoned");
  const prior = typeof existing?.process_key === "string" ? existing.process_key.trim() : "";
  if (finished && prior !== "") return relaunchBranchScope(runKey, prior);
  const stored = existing != null && typeof storedScope === "string" ? storedScope.trim() : "";
  return stored !== "" ? stored : freshBranchScope(runKey);
}

