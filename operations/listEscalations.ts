// GET /app/api/escalations → operationId `listEscalations` (epic #664, issue #666). Discovery for the
// escalation-answer path: list EVERY currently-open native user-task escalation — across every
// surfaced kind (PR review/merge loop, plan-review, empty-plan, trial-merge, conformance-review,
// delivery human-step, feature/blocked, agent-permission and the shared human-escalation cell) —
// with the completable `userTaskKey` an agent then answers via
// `completeUserTask` / `agentCompleteEscalation`. This closes the fallback where an agent had to curl
// the un-projected `/tasks/api/tasks` inbox to find keys before answering.
//
// Read-only projection over the ONE `user_tasks` read model the Tasks inbox and Convergence page
// consume (`userTasks` + the pure `toEscalationView` derivation in app/userTasks.ts) — NOT a second
// source of truth. A row exists iff its task is open, so the list reflects live pending work.
//
// Read-time freshness (issue #1207): the read model is reconciled only once per poll PASS, so a task
// completed outside nwf (straight on the engine, Tasklist, a timer, a cancelled instance) would stay
// listed for minutes. Each call therefore runs the poller's canonical engine open-set sweep
// (`engineOpenEscalationKeys`) and drops — and deletes — any persisted row the engine no longer reports
// open. Only on a COMPLETE sweep; a partial/failed sweep returns the rows unfiltered (no false empties).
//
// The optional shared-secret guard stays HERE (the runtime does not enforce OpenAPI `security`):
// when NANO_PR_WEBHOOK_SECRET is set, callers must present it via the x-hook-secret header. Unset →
// open (unchanged default), mirroring `listActivePrs`.
import { escalationExpectedFields } from "../app/agentCompletion.ts";
import { listEnvelope, withProcessInstanceKey } from "../app/apiShape.ts";
import { resolveEngineAddress } from "../app/enginePreflight.ts";
import { engineOpenEscalationKeys, reconcileEscalationInbox } from "../app/escalationPasses.ts";
import { applyEscalationFilter, parseEscalationFilter } from "../app/listFilters.ts";
import { toEscalationView, userTasks } from "../app/userTasks.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";
/** Upper bound on the read-time adoption wait (issue #1479 review), matching the engine-read deadline. */
const ADOPTION_WAIT_MS = 4000;

export default defineOperation("listEscalations", async ({ req, query }, app) => {
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("listEscalations rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  // Issue #1060: server-side filters (kind/repo/key), AND-combined; page.totalItems is the filtered count.
  const parsed = parseEscalationFilter({ ...query });
  if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
  let persisted = await userTasks(app.data).all();
  const open = await engineOpenEscalationKeys();
  // Issue #1479: the list must not silently drift BEHIND the engine either. When the engine reports an
  // open escalation the read model lacks (its ingestion stalled — e.g. a poll pass wedged on GitHub
  // timeouts), adopt it now through the ONE canonical reconcile (`reconcileEscalationInbox`, engine-only,
  // single-flighted with the poller) and re-read, so every engine-open escalation is listed.
  // The adoption wait is BOUNDED (the reconcile itself owns its sweep's cancellation and keeps running
  // for the next caller): on timeout the listing returns the rows it already has.
  // Only keys read BEFORE adoption are judged against this (older) `open` snapshot: a row adopted for a
  // task that opened after the snapshot is kept, not hidden/deleted (the next freshness check judges it).
  const snapshotKeys = new Set(persisted.map((row) => row.user_task_key));
  if (open && [...open].some((key) => !snapshotKeys.has(key))) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), ADOPTION_WAIT_MS);
    });
    try {
      const adopted = await Promise.race([
        reconcileEscalationInbox(app.data, app.engine, { restAddress: resolveEngineAddress().restAddress }).then(() => "done" as const),
        deadline,
      ]);
      if (adopted === "done") persisted = await userTasks(app.data).all();
      else app.log.warn("listEscalations: adopting engine-open escalations timed out; listing the rows already projected");
    } catch (err) {
      app.log.warn(`listEscalations: adopting engine-open escalations failed: ${err}`);
    } finally {
      clearTimeout(timer);
    }
  }
  const stale = (key: string) => open !== null && snapshotKeys.has(key) && !open.has(key);
  const rows = persisted.filter((row) => !stale(row.user_task_key));
  if (open) {
    for (const row of persisted) {
      if (!stale(row.user_task_key)) continue;
      try {
        await userTasks(app.data).delete(row.user_task_key);
      } catch (err) {
        app.log.warn(`listEscalations: could not delete stale user task ${row.user_task_key}: ${err}`);
      }
    }
  }
  const escalations = rows
    .sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0))
    .map((row) => ({
      ...withProcessInstanceKey(toEscalationView(row)),
      // Issue #989: the answer fields this escalation's `.form` expects (the SAME contract the
      // completer enforces), so a caller can build `escalations answer` variables from the listing.
      expectedFields: escalationExpectedFields(row.element_id, row.form_key),
    }));
  return { status: 200, body: listEnvelope(applyEscalationFilter(escalations, parsed.filter)) };
});
