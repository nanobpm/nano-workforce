// POST /app/api/actions/cancel → operationId `cancelInstance` (issue #667, epic #664).
//
// The app-owned, RECORD-CONSISTENT unstick for a wedged run. agent-guide §7 documents
// `POST /actions/cancel { processInstanceKey }` as the CORRECT way to abort a run — "go through the
// app so its record state stays consistent" — but until now the only cancel projected over MCP was
// the engine-level `urban_debug_cancel_instance`, which §7 warns against because it terminates the
// instance out from under the app and leaves the PR/plan row inconsistent. This delegate closes that
// doc/impl drift by exposing the app door as a projected MCP tool.
//
// Derivation over duplication (AGENTS.md): it does NOT re-implement the cancel-then-transition
// dance. It routes through the EXACT same primitive the UI's per-row Cancel button uses —
// urban's `cancelInstanceReconciling` (the handler wired to the built-in `/app/actions/cancel`
// page action) — so there is ONE source of truth for terminating the instance and recording the
// terminal source into the canonical instance-state projection. The PR's tracking status then
// derives to `abandoned` (ADR 0065) and the row drops out of `listActivePrs`. The `instanceTracking`
// bindings come from the app's single accessor (`engineBackedBindings`), so the set can never drift
// from the reconciler's registry.
//
// Record-type routing + a TRUTHFUL result (issue #705). #667 shipped this door reconciling the
// pull_requests / plans aggregates, but a `processInstanceKey` belonging to a FEATURE RUN reported
// `reconciled:0` and left the `feature_runs` row inconsistent — the run stayed wedged and resubmit
// returned a green "Done". The reconcile itself is binding-agnostic (the shared primitive records the
// terminal fact into `urban_instance_state`, and EVERY binding's derived view — feature_runs included
// — folds it), so the gap was in what the door RESOLVED and REPORTED:
//   - It resolves the record type from the key across ALL engine-backed bindings
//     (`resolveTrackedInstance`) and requires a hit: a key that maps to NO tracked record is a clean
//     404 no-op, not a silent `reconciled:0` success (and we never terminate an instance we don't
//     track).
//   - `reconciled` reflects the REAL record transition — whether the resolved record's ADR-0065
//     `derived_status` has left its `activeStatuses` (become terminal) — NOT the primitive's
//     projection-write delta, which reports 0 for an ALREADY-terminated instance whose record is in
//     fact (now) terminal. So the `reconciled:0`-on-already-TERMINATED case returns a flipped record.
//   - Terminating a run whose record could NOT be reconciled is not an unqualified `ok:true`.
//
// The runtime validates the body against openapi.yaml (`processInstanceKey` required); the optional
// shared-secret guard stays HERE (the runtime does not enforce OpenAPI `security`): as a MUTATING
// door, when NANO_PR_WEBHOOK_SECRET is set callers must present it via the x-hook-secret header —
// mirroring `reconcileEngineState`/`agentCompleteEscalation`.

import type { AppApi } from "@nanobpm/urban";
import { cancelInstanceReconciling } from "@nanobpm/urban";
import type { Caller } from "@nanobpm/urban/runtime";
import { isConvergeTarget } from "../app/convergeTargets.ts";
import { declaredAgentOf } from "../app/declaredAgent.ts";
import { recordOperatorAction, repoAccess, requireOperator } from "../app/identity.ts";
import { engineBackedBindings, resolveTrackedInstance } from "../app/instanceTracking.ts";
import { parseIssue } from "../app/issueParse.ts";
import { parsePr } from "../app/prParse.ts";
import { closeCancelledRunEscalations, recordOperatorCancelProvenance } from "../app/prTermination.ts";
import { releaseRepoLocksConfirmed } from "../app/repoLockStore.ts";
import {
  cancelKeyLocks,
  commitRunCancellation,
  recordRunCancellation,
  removeRunCancellation,
  resetCancelKeyLocks,
  withCancelKeyLock,
} from "../app/runTerminal.ts";
import { envVar } from "../app/version.ts";
import type { CancelInstanceResponse } from "../nano-generated/api-io.d.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

// The per-run cancel mutex lives in app/runTerminal.ts (issue #1366 review) so `pr.finalize` serialises
// its merge handoff with the same lock; re-exported for the race regression tests.
export { cancelKeyLocks, resetCancelKeyLocks };

/** Engine truth for "is this instance still running": true = ACTIVE, false = positively not running
 * (TERMINATED / COMPLETED / gone), null = the probe failed (caller falls back to its record snapshot). */
async function readEngineLiveness(app: AppApi, processInstanceKey: string): Promise<boolean | null> {
  try {
    const [snapshot] = await app.engine.searchProcessInstances({ processInstanceKeys: [processInstanceKey] });
    return snapshot ? snapshot.state === "ACTIVE" : false;
  } catch (err) {
    app.log.warn("cancelInstance: could not probe engine liveness before cancel", { processInstanceKey, error: String(err) });
    return null;
  }
}

export default defineOperation("cancelInstance", async ({ req, body, caller }, app) => {
  // Issue #1189: an operator-only command (no-op with auth disabled — the single operator).
  const operator = requireOperator(caller);
  if (!operator.ok) return { status: operator.status, body: operator.body };

  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("cancelInstance rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  return cancelTrackedRun(app, body, "/actions/cancel", caller, declaredAgentOf(req, app.log));
});

const REPO_RE = /^[^/\s]+\/[^/\s]+$/;

function repoOrNull(v: unknown): string | null {
  return typeof v === "string" && REPO_RE.test(v.trim()) ? v.trim() : null;
}

/** Every repository a delivery-graph run's steps work on, from its seeded `nodeInputs` (each step's
 *  repo lock and claim repo — the SAME resolution the runner uses to provision clones). `[]` only for a
 *  genuinely repository-free (`repoless`) run; `undefined` when the variable cannot be read. */
async function deliveryRunRepos(app: AppApi, processInstanceKey: string): Promise<string[] | undefined> {
  try {
    const rows = await app.engine.searchVariables({ processInstanceKey, name: "nodeInputs" });
    if (rows.length === 0) return undefined;
    const repos = new Set<string>();
    for (const r of rows) {
      const v: unknown = JSON.parse(r.value);
      if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
      for (const input of Object.values(v)) {
        if (!input || typeof input !== "object") continue;
        const lock: unknown = Reflect.get(input, "lock");
        const lockRepo = lock && typeof lock === "object" ? repoOrNull(Reflect.get(lock, "repo")) : null;
        if (lockRepo) repos.add(lockRepo);
        // Issue #1940: an implicit `agent.converge`/`agent.merge` enrollment enrolls the PR the agent opens
        // in its checkout (the step's lock repository). With no checkout repository its target cannot be
        // established, so the lookup fails closed rather than skipping it.
        const enrollment: unknown = Reflect.get(input, "enrollment");
        if (enrollment && typeof enrollment === "object" && !lockRepo) return undefined;
        // The runner seeds the claim as `claim.repo` + `claim.targets[*].repo` (app/deliveryRunner.ts
        // agentStepClaim) — read that nested shape, so every claimed repository is access-checked.
        // A connector-only graph targeting an existing PR carries no lock or claim: its repository is
        // the connector's `payload.pr` (app/deliveryRunner.ts buildNodeInput) — access-check it too.
        // A converge connector's repository is its literal PR's, else the `targetRepo` the runner seeded
        // from the ONE `convergeConnectorRepo` rule (the producer's checkout repository). Any connector
        // whose own target stays unresolved fails the lookup — another step's repository never covers it.
        const target: unknown = Reflect.get(input, "target");
        if (typeof target === "string" && isConvergeTarget(target.trim())) {
          const payload: unknown = Reflect.get(input, "payload");
          const pr: unknown = payload && typeof payload === "object" ? Reflect.get(payload, "pr") : undefined;
          const prRepo = (typeof pr === "string" ? (parsePr(pr.trim())?.repo ?? null) : null) ?? repoOrNull(Reflect.get(input, "targetRepo"));
          if (prRepo) repos.add(prRepo);
          else return undefined;
        }
        const claim: unknown = Reflect.get(input, "claim");
        if (claim && typeof claim === "object") {
          const claimRepo = repoOrNull(Reflect.get(claim, "repo"));
          if (claimRepo) repos.add(claimRepo);
          const targets: unknown = Reflect.get(claim, "targets");
          if (Array.isArray(targets)) {
            for (const t of targets) {
              const tr = t && typeof t === "object" ? repoOrNull(Reflect.get(t, "repo")) : null;
              if (tr) repos.add(tr);
            }
          }
        }
      }
    }
    return [...repos];
  } catch {
    return undefined;
  }
}

/** The repositories a run works on, for the write-access check (issue #1189). Resolved from the
 *  tracked run's metadata: the instance's `repo` variable, else the tracked row's `repo` / PR / issue
 *  key, else (a delivery-graph run) its steps' repos. `[]` means the run is genuinely repository-free;
 *  `undefined` means the lookup FAILED — the caller then fails closed rather than skipping the check. */
export async function runRepos(app: AppApi, processInstanceKey: string, record: { table: string; row: Record<string, unknown> } | null): Promise<string[] | undefined> {
  // A delivery-graph run spans many repositories, and its compiled lock subprocesses seed node-local
  // `repo` variables an instance-wide search can return — so a scalar `repo` hit would check only ONE
  // of them. Resolve a delivery run's repositories from its graph first (issue #1189 review).
  if (record?.table === "delivery_graph_runs") {
    // `undefined` (graph unreadable) fails closed rather than falling back to a partial scalar check.
    return deliveryRunRepos(app, processInstanceKey);
  }
  let variable: string | null = null;
  try {
    const rows = await app.engine.searchVariables({ processInstanceKey, name: "repo" });
    for (const r of rows) {
      const v = repoOrNull(JSON.parse(r.value));
      if (v) variable = v;
      else return undefined; // a present but malformed `repo` is a failed lookup, never "no repo"
    }
  } catch {
    return undefined;
  }
  if (variable) return [variable];
  if (record) {
    const fromRow =
      repoOrNull(record.row.repo) ??
      (typeof record.row.pr_key === "string" ? (parsePr(record.row.pr_key)?.repo ?? null) : null) ??
      (typeof record.row.plan_key === "string" ? (parseIssue(record.row.plan_key)?.repo ?? null) : null) ??
      (typeof record.row.feature_key === "string" ? (parseIssue(record.row.feature_key)?.repo ?? null) : null) ??
      (typeof record.row.subject_key === "string" ? (parseIssue(record.row.subject_key)?.repo ?? null) : null);
    if (fromRow) return [fromRow];
    if (record.table === "delivery_graph_runs") return deliveryRunRepos(app, processInstanceKey);
  }
  // No repository anywhere in the tracked metadata of a non-delivery run: we cannot tell a repo-free
  // run from a lost one, so fail closed.
  return undefined;
}

/** The ONE record-consistent cancel implementation shared by every cancel door (this guarded API/MCP
 * door and the unguarded page door `/actions/cancel-pr`, operations/cancelPrRun.ts), so both stamp
 * termination provenance (issue #943, PR #944 review) and neither can drift. Auth stays per door. */
export async function cancelTrackedRun(
  app: AppApi,
  body: unknown,
  door: string,
  caller?: Caller,
  /** Issue #2024: the agent id the request declared — recorded with the command, never trusted. */
  declaredAgent: string | null = null,
): Promise<{ status: number; body: CancelInstanceResponse }> {
  if (!app.data) {
    app.log.warn("cancelInstance: no data source configured — cannot reconcile the record");
    return { status: 503, body: { error: "no data source configured" } };
  }

  // Require a STRING key. Engine instance keys are 64-bit and can exceed JS's safe-integer range,
  // so a numeric JSON value would already have lost precision before it reached us — accepting it
  // (and coercing it back to a string) would silently cancel the wrong instance and also contradicts
  // the OpenAPI `string` contract. Reject a non-string with a 400 rather than coerce.
  const raw = body && typeof body === "object" && "processInstanceKey" in body ? body.processInstanceKey : undefined;
  const processInstanceKey = typeof raw === "string" ? raw.trim() : "";
  if (!processInstanceKey) {
    return { status: 400, body: { error: "processInstanceKey is required and must be a string" } };
  }

  // Resolve which tracked aggregate (PR / plan / feature run / …) this key belongs to BEFORE we touch
  // the engine (issue #705). A key that maps to NO tracked record is a clean 404 no-op — we neither
  // cancel an instance we don't track nor report a silent `reconciled:0` success. Only meaningful with
  // a readable default source; without one (e.g. a `mount.data:false` deployment) there is no derived
  // view to resolve against, so fall through to the primitive-only path below (behaviour unchanged).
  const canResolveRecord = app.data.hasDefaultSource();
  let resolvedTable: string | null = null;
  // Whether the resolved record was still ACTIVE (non-terminal) when this request looked — the
  // signal that distinguishes a FRESH termination (this cancel ended a live run → commit its
  // provenance) from a retry over an already-terminal run (never re-attribute; PR #996 review).
  let resolvedRecordActive = false;
  let resolvedRecord: { table: string; row: Record<string, unknown> } | null = null;
  if (canResolveRecord) {
    const record = await resolveTrackedInstance(app.data, processInstanceKey);
    if (!record) {
      app.log.warn("cancelInstance: no tracked record for processInstanceKey — no-op", {
        processInstanceKey,
      });
      return {
        status: 404,
        body: {
          ok: false,
          processInstanceKey,
          // No tracked record owns this key, so from the door's aggregates the run is `gone`. Carry a
          // `state` so the body is a full CancelInstanceResult (uniform shape for clients/projection).
          state: "gone",
          reconciled: 0,
          error: "no tracked record for processInstanceKey",
        },
      };
    }
    resolvedTable = record.table;
    resolvedRecordActive = record.active;
    resolvedRecord = record;
  }

  // Issue #1189: a verified user must also have write access to EVERY repo the run works on (Camunda
  // has no "repo" resource), resolved from the tracked run's metadata. A failed lookup fails closed;
  // only a genuinely repository-free run skips the check. Auth off → skipped, unchanged.
  if (caller && caller.kind === "user") {
    const repos = await runRepos(app, processInstanceKey, resolvedRecord);
    if (repos === undefined) {
      return { status: 403, body: { error: "Insufficient permissions: could not establish the run's repository to verify write access" } };
    }
    for (const repo of repos) {
      const access = await repoAccess.check(caller, repo);
      if (!access.ok) return { status: access.status, body: access.body };
    }
  }

  // Operator-cancel provenance (issue #994): record WHO/WHEN/WHY BEFORE the engine cancel, so a crash
  // between the two still leaves it. The row is written UNCOMMITTED and only ever reads as `cancelled`
  // once (a) the instance is actually TERMINATED and (b) the row is COMMITTED (the read models fold a
  // committed row over the canonical terminated edge, app/runTerminal.ts) — so:
  //   - a cancel the engine REFUSES never mislabels a live run (its provisional row is deleted on the
  //     !ok path below, and would inert-read `abandoned` even if the delete failed);
  //   - a cancel over an ALREADY-terminated run (a retry) never attributes that earlier termination to
  //     the retrying caller: its row is only committed when the run was still LIVE when this request
  //     resolved it (PR #996 review).
  // Best-effort — provenance never blocks the cancel. The record is TRANSACTIONAL with the cancel it
  // names: `inserted` marks whether THIS call wrote the row, so the !ok path deletes exactly its own
  // provisional write.
  //
  // The whole record → engine-cancel → commit/rollback sequence runs under a per-key mutex
  // (withCancelKeyLock): without it, two overlapping requests interleave so that a refused request's
  // rollback can delete the row a concurrent request just committed (PR #996 review).
  return withCancelKeyLock(processInstanceKey, async () => {
    let cancellationRecorded = false;
    if (canResolveRecord) {
      try {
        cancellationRecorded = await recordRunCancellation(app.data, {
          processKey: processInstanceKey,
          runTable: resolvedTable,
          cancelledBy: optionalText(body, "actor") ?? "operator",
          reason: optionalText(body, "reason") ?? `operator cancel (${door})`,
        });
      } catch (err) {
        app.log.warn("cancelInstance: could not record the run cancellation", { processInstanceKey, error: String(err) });
      }
    }

    // Engine-truth liveness BEFORE the cancel (PR #996 review): the tracking snapshot can lag an
    // out-of-band terminate between polls, and the shared primitive reports a throw + TERMINATED
    // readback as idempotent success, so neither alone proves THIS call ended the run. Only an
    // instance the engine itself reports ACTIVE right before our cancel is a fresh termination.
    const engineLiveBefore = canResolveRecord ? await readEngineLiveness(app, processInstanceKey) : null;

    const result = await cancelInstanceReconciling(
      app,
      [...engineBackedBindings()],
      processInstanceKey,
    );

    // A !ok result means the engine did NOT stop the instance (the cancel was not committed); the run
    // may still be live, so surface 502 — the same non-committed-cancel signal the built-in page
    // action returns. Report it before we assert anything about the record (nothing was reconciled).
    // Delete THIS call's provisional provenance row first: left behind, it would linger as an
    // uncommitted attempt. Only a row THIS call inserted is removed — a refused retry must never
    // delete another request's record, committed or not (PR #996 review). Best-effort, exactly like
    // the write it undoes: a failed delete only leaves an inert uncommitted row, it never blocks the
    // truthful 502.
    if (!result.ok) {
      if (cancellationRecorded) {
        try {
          await removeRunCancellation(app.data, processInstanceKey);
        } catch (err) {
          app.log.warn("cancelInstance: could not delete the provisional run cancellation", {
            processInstanceKey,
            error: String(err),
          });
        }
      }
      app.log.warn("cancelInstance: engine did not confirm termination", {
        processInstanceKey,
        state: result.state,
        error: result.error,
      });
      return {
        status: 502,
        body: {
          ok: false,
          processInstanceKey: result.processInstanceKey,
          state: result.state,
          reconciled: 0,
          ...(result.error !== undefined ? { error: result.error } : {}),
        },
      };
    }

    // The engine confirmed termination. COMMIT the provenance row so the read models fold this run's
    // terminated edge to `cancelled` with this actor/time/reason — but ONLY when this cancel is a
    // FRESH termination. A cancel over an instance that was already TERMINATED (a retry over an
    // out-of-band terminate, or over an earlier committed cancel) must not re-attribute that earlier
    // ending to this caller: the shared primitive treats a throw + TERMINATED readback as idempotent
    // success, so `result.ok` alone cannot tell the two apart. The distinguishing signal the door owns
    // is the record state it resolved BEFORE the cancel: a run whose tracked record was ALREADY
    // terminal (its derived_status had left activeStatuses) was not ended by this call. Commit only
    // when the record was still ACTIVE at resolve time (or unresolvable — trust the engine's
    // committed 204 there); a retry over an already-terminal record leaves its row uncommitted and
    // the run keeps its truthful out-of-band `abandoned` status.
    // Fail CLOSED on both ownership and liveness (PR #996 review): commit only when THIS request owns
    // the provisional row (`cancellationRecorded` — a failed re-own leaves a stale caller's row that
    // must never be committed under this request) AND the engine POSITIVELY reported ACTIVE before the
    // cancel (an unreadable probe falls back to nothing: a lagging tracking snapshot alone cannot
    // distinguish a fresh termination from an out-of-band one).
    let provenanceUnfinalized = false;
    let lockReleaseError: string | null = null;
    if (canResolveRecord && cancellationRecorded && resolvedRecordActive && engineLiveBefore === true) {
      // The engine already terminated the run, so after this point no retry can prove freshness again:
      // finalisation must be recovered HERE, in the request that owns the row. Retry the commit a
      // bounded number of times (the row keeps this request's original actor/time/reason throughout);
      // if it still fails, surface a 502 rather than a silent 200 over a run that reads `abandoned`.
      provenanceUnfinalized = !(await commitWithRetry(app, processInstanceKey));
    }

    // The engine confirmed termination. Report a TRUTHFUL `reconciled` off the RECORD's derived terminal
    // edge, not the primitive's projection-write delta: an already-TERMINATED instance re-fed on this
    // pass writes nothing new (`result.reconciled === 0`) yet its record IS (now) terminal, so the
    // delta lies. Re-read the resolved record and count it reconciled only when its ADR-0065
    // `derived_status` has LEFT its `activeStatuses` (become terminal → resubmittable). When we cannot
    // read the record (no default source), trust the primitive's own count.
    // Termination provenance (issue #943): a deliberate operator cancel of a PR loop is NOT an orphan —
    // stamp the reason (as soon as the ENGINE confirms termination, before
    // the record re-read — a 502 on an unreconciled record must not lose it; PR #944 review) on the owning PR row so `/status` does not flag it `orphaned`. Best-effort.
    if (canResolveRecord) {
      try {
        await recordOperatorCancelProvenance(app.data, processInstanceKey, door);
      } catch (err) {
        app.log.warn("cancelInstance: could not record termination reason", { processInstanceKey, error: String(err) });
      }
      // A cancelled run can never consume an answer: retire its open escalations so they drop out of the
      // inbox / `escalations list` immediately instead of lingering until an `ack pr` (issue #988).
      try {
        await closeCancelledRunEscalations(app.data, processInstanceKey);
      } catch (err) {
        app.log.warn("cancelInstance: could not close the run's open escalations", { processInstanceKey, error: String(err) });
      }
      // A cancelled run never reaches its process's `lock-release`: free its repo lock here (issue #1315)
      // and grant the next waiter. NOT best-effort (PR #1330 review): the release is retried and then
      // CONFIRMED by re-reading repo_locks; a cancel that cannot confirm it is a 502, never a success.
      const lock = await releaseRepoLocksConfirmed(app.data, app.engine, processInstanceKey);
      if (!lock.confirmed) {
        app.log.warn("cancelInstance: could not release the run's repo lock", { processInstanceKey, error: lock.error });
        lockReleaseError = lock.error ?? "unknown";
      }
    }

    let reconciled = result.reconciled;
    let recordReconciled = true;
    if (canResolveRecord) {
      const after = await resolveTrackedInstance(app.data, processInstanceKey);
      recordReconciled = !!after && !after.active;
      reconciled = recordReconciled ? 1 : 0;
    }

    if (lockReleaseError !== null) {
      return {
        status: 502,
        body: {
          ok: false,
          processInstanceKey: result.processInstanceKey,
          state: result.state,
          reconciled,
          error: `instance terminated but its repo lock could not be released: ${lockReleaseError}`,
        },
      };
    }

    if (provenanceUnfinalized) {
      return {
        status: 502,
        body: {
          ok: false,
          processInstanceKey: result.processInstanceKey,
          state: result.state,
          reconciled,
          error: "instance terminated but cancellation provenance could not be finalized",
        },
      };
    }

    const responseBody = {
      ok: result.ok && recordReconciled,
      processInstanceKey: result.processInstanceKey,
      state: result.state,
      reconciled,
      ...(result.error !== undefined ? { error: result.error } : {}),
    };

    // The engine stopped the instance but the record did not settle to a terminal edge — terminating a
    // run whose record could not be reconciled is not an unqualified `ok:true` (issue #705). Surface it
    // as a 502 so the caller does not read a wedged record as "done".
    if (!recordReconciled) {
      app.log.warn("cancelInstance: instance terminated but record not reconciled", {
        processInstanceKey,
        state: result.state,
      });
      return {
        status: 502,
        body: {
          ...responseBody,
          error: responseBody.error ?? "instance terminated but tracked record was not reconciled",
        },
      };
    }

    app.log.info("cancelInstance: instance terminated", {
      processInstanceKey,
      state: result.state,
      reconciled,
    });
    await recordOperatorAction(app.data, {
      command: door === "/actions/cancel-pr" ? "cancel-pr" : "cancel",
      subjectKey: cancelledSubjectKey(resolvedRecord?.row, processInstanceKey),
      caller,
      declaredAgent,
    });
    return { status: 200, body: responseBody };
  });
}

/** The subject a cancel is recorded under (issue #2024): the run's own key (a PR, plan, feature or
 *  delivery run key) when the tracked record carries one, else the engine instance key. */
function cancelledSubjectKey(row: Record<string, unknown> | undefined, processInstanceKey: string): string {
  for (const col of ["pr_key", "plan_key", "feature_key", "run_key"]) {
    const v = row?.[col];
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return processInstanceKey;
}


/** Attempts made to finalize (commit) a confirmed cancellation's provenance before giving up. */
export const COMMIT_ATTEMPTS = 3;

/** Commit the provisional cancellation row, retrying transient failures. True once committed. */
async function commitWithRetry(app: AppApi, processInstanceKey: string): Promise<boolean> {
  for (let attempt = 1; attempt <= COMMIT_ATTEMPTS; attempt++) {
    try {
      await commitRunCancellation(app.data, processInstanceKey);
      return true;
    } catch (err) {
      app.log.warn("cancelInstance: could not commit the run cancellation", {
        processInstanceKey,
        attempt,
        error: String(err),
      });
    }
  }
  return false;
}

/** A trimmed, non-blank optional string field off the request body, else undefined. */
function optionalText(body: unknown, field: "actor" | "reason"): string | undefined {
  if (!body || typeof body !== "object" || !(field in body)) return undefined;
  const v: unknown = Reflect.get(body, field);
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}
