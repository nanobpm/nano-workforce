// POST /app/api/actions/incident/retry → operationId `retryIncident` (issue #931).
//
// The app-owned, RECORD-AWARE incident-retry door. A convergence/merge/delivery instance parked on
// an engine incident used to need a hand-run engine-REST remedy — `PATCH /v2/jobs/<k>
// {changeset:{retries:1}}` to give the failed job a retry, then `POST /v2/incidents/<k>/resolution`
// — which is exactly what the two production incidents (nano-bpm#1452 loop 576515, nano-workforce#930
// loop 594789) sat waiting on for hours. This delegate wraps that two-call remedy in ONE operator
// action the UI's per-row "Retry incident" button and an operator/agent can call:
//
//   1. Resolve the tracked record owning `processInstanceKey` (the SAME `resolveTrackedInstance`
//      the cancel door uses, issue #705) — a key no tracked record owns is a clean 404 no-op; we
//      never retry an instance we don't track. A process CALLED by a feature or epic run counts as
//      that run's (issue #2085): its key retries the incident below it, the run's own key the run's
//      oldest incident wherever in its tree it sits.
//   2. Read the instance's OLDEST ACTIVE incident off the engine (`fetchActiveIncident`, the SAME
//      reader the poller's `pollIncidents` pass mirrors from, so the door and the mirror can never
//      disagree about WHICH incident is being retried). No active incident → 409 (nothing to
//      retry — it may already be resolved).
//   3. Bump the failed job's retries (a `JOB_NO_RETRIES` incident parks until the job can be
//      retried) and resolve the incident. A failed bump aborts BEFORE the resolution — resolving
//      without retries would re-incident instantly, a half-applied remedy.
//   4. Clear the mirrored `incident_*` columns off the record row immediately, so the `/status`
//      row leaves `incident` on the action's return rather than waiting out a poll tick (the next
//      `pollIncidents` pass re-mirrors if the engine still reports an active incident — the row
//      can never lie for more than a tick). A feature or epic run with another active incident left
//      shows that one instead.
//
// The runtime validates the body against openapi.yaml (`processInstanceKey` required).
//
// This door is INTENTIONALLY UNGUARDED by the optional NANO_PR_WEBHOOK_SECRET / x-hook-secret
// header (PR #938 review). Its primary caller is the declarative per-row "Retry incident" page
// action (home / overview / delivery-graphs), and the `@nanobpm/urban` page runtime structurally
// cannot attach a custom header — a guard here would 401 every button press on a secured
// deployment, making the one-click remedy dead exactly where it is needed (the same reasoning as
// `saveToLibrary`). The posture matches the runtime's built-in `/app/actions/cancel` page action the
// same rows already expose, which is a strictly MORE destructive, equally unguarded UI mutation.
// The blast radius is bounded by construction: only an instance a tracked record owns (404
// otherwise) with an ACTIVE engine incident (409 otherwise) is touched, and the only effect is the
// retry the incident is already waiting for. The door remains operator-only: it is excluded from
// the projected MCP tool surface (`x-mcp`, see app/mcpExclusions.test.ts).

import type { DataLayer } from "@nanobpm/urban";
import { fetchActiveDeliveryIncident, fetchActiveIncident, type IncidentSearchItem, incidentReadStart, mirrorRunIncident, noteIncidentResolved, oldestActiveIncident } from "../app/activationPasses.ts";
import { declaredAgentOf } from "../app/declaredAgent.ts";
import { engineHeaders } from "../app/engineAuth.ts";
import { resolveEngineAddress } from "../app/enginePreflight.ts";
import { operatorSubjectOf, recordOperatorAction, requireOperator } from "../app/identity.ts";
import { resolveTrackedInstance } from "../app/instanceTracking.ts";
import { type IncidentRunKind, incidentsByRun, locateActiveIncidents } from "../app/runIncidents.ts";
import { queuedSection } from "../app/serialTx.ts";
import { defineOperation } from "../nano-generated/operations.ts";

// The engine REST base + auth the remedy calls run against, resolved ONCE at module load exactly as
// main.ts wires the poller (`resolveEngineAddress` — CAMUNDA_REST_ADDRESS wins, else
// NANOBPMN_BASE_URL + /v2). Auth headers come from the ONE engine auth provider (issue #1122),
// resolved per request so an OAuth token refresh is honoured.
const ENGINE_BASE = resolveEngineAddress().restAddress.replace(/\/+$/, "");
const engineRequestHeaders = (): Promise<Record<string, string>> =>
  engineHeaders({ "content-type": "application/json" });

/** The mirrored incident columns cleared off the record row after a confirmed resolution — the
 *  same all-four null write `pollIncidents`' clearing path makes, so the two can never drift. */
const INCIDENT_CLEARED = {
  incident_key: null,
  incident_type: null,
  incident_message: null,
  incident_since: null,
} as const;

export default defineOperation("retryIncident", async ({ body, caller, req }, app) => {
  // Issue #1189: an operator-only command (no-op with auth disabled — the single operator).
  const operator = requireOperator(caller);
  if (!operator.ok) return { status: operator.status, body: operator.body };

  if (!app.data) {
    app.log.warn("retryIncident: no data source configured — cannot resolve the record");
    return { status: 503, body: { error: "no data source configured" } };
  }

  // Require a STRING key (mirrors cancelInstance): engine keys are 64-bit and a numeric JSON value
  // would already have lost precision before it reached us — reject rather than coerce.
  const raw = body && typeof body === "object" ? body.processInstanceKey : undefined;
  const processInstanceKey = typeof raw === "string" ? raw.trim() : "";
  if (!processInstanceKey) {
    return { status: 400, body: { error: "processInstanceKey is required and must be a string" } };
  }

  // Resolve which tracked aggregate (PR / delivery run / …) this key belongs to BEFORE touching the
  // engine. A key that maps to NO tracked record, and is no process a feature/epic run called, is a
  // clean 404 no-op — we never retry an instance we don't track (mirrors cancelInstance, issue #705).
  // A called process can be tracked in its own right (`prerequisite-wait` in `feature_prerequisites`), so
  // every key is resolved to its run except a PR's or delivery run's, which mirror on their own row.
  // Every read that decides ownership holds the write queue, so it never sees another handler's open transaction.
  const data = app.data;
  const trackedAt = (key: string) => queuedSection(() => resolveTrackedInstance(data, key));
  let record = await trackedAt(processInstanceKey);
  // The key of the tracked instance: the request's own, or the run's when the request names a child.
  let ownerKey = processInstanceKey;
  let inRun: RunIncidentRead | undefined;
  if (!record || incidentMirrorPrimaryKeyFor(record.table) === null) {
    const read = await readRunIncident(app.data, processInstanceKey);
    if (read.active === undefined) {
      return { status: 502, body: { ok: false, processInstanceKey, error: "engine incident search unavailable" } };
    }
    // No owning run: a tracked instance of its own (a triage run, …) is read directly below.
    if (read.ownerKey !== undefined) {
      inRun = read;
      if (read.ownerKey !== processInstanceKey) {
        ownerKey = read.ownerKey;
        record = await trackedAt(ownerKey);
      }
    }
  }
  if (!record) {
    app.log.warn("retryIncident: no tracked record for processInstanceKey — no-op", { processInstanceKey });
    return {
      status: 404,
      body: { ok: false, processInstanceKey, error: "no tracked record for processInstanceKey" },
    };
  }

  // Read the instance's OLDEST ACTIVE incident off the engine — the SAME reader the poller mirrors
  // from, so the door retries exactly the incident the row shows. `undefined` = transport unhappy →
  // 502 (unknown, retry the action); `null` = no active incident → 409 (nothing to retry).
  let active: IncidentSearchItem | null | undefined;
  try {
    // PR #1839 review: a delivery run's wait-probe incidents live on its child instances — read them too.
    const read = record.table === "delivery_graph_runs" ? fetchActiveDeliveryIncident : fetchActiveIncident;
    active = inRun ? inRun.active : await read(ENGINE_BASE, await engineRequestHeaders(), processInstanceKey);
  } catch (err) {
    app.log.warn("retryIncident: incident search failed", { processInstanceKey, error: String(err) });
    return { status: 502, body: { ok: false, processInstanceKey, error: `incident search failed: ${String(err)}` } };
  }
  if (active === undefined) {
    return { status: 502, body: { ok: false, processInstanceKey, error: "engine incident search unavailable" } };
  }
  if (!active?.incidentKey) {
    return { status: 409, body: { ok: false, processInstanceKey, error: "no active incident on this instance" } };
  }
  const incidentKey = active.incidentKey;
  const jobKey = active.jobKey ?? null;

  // The remedy, in order: give the failed job a retry, THEN resolve the incident. A failed bump
  // aborts before the resolution — resolving a JOB_NO_RETRIES incident without retries would
  // re-incident instantly, a half-applied remedy that reads as success.
  if (jobKey) {
    const patch = await fetch(`${ENGINE_BASE}/jobs/${jobKey}`, {
      method: "PATCH",
      headers: await engineRequestHeaders(),
      body: JSON.stringify({ changeset: { retries: 1 } }),
    });
    if (!patch.ok) {
      app.log.warn("retryIncident: job retries bump failed", { processInstanceKey, jobKey, status: patch.status });
      return {
        status: 502,
        body: {
          ok: false,
          processInstanceKey,
          incidentKey,
          jobKey,
          error: `job retries bump failed (engine ${patch.status}) — incident left ACTIVE`,
        },
      };
    }
  }
  const resolution = await fetch(`${ENGINE_BASE}/incidents/${incidentKey}/resolution`, {
    method: "POST",
    headers: await engineRequestHeaders(),
  });
  if (!resolution.ok) {
    app.log.warn("retryIncident: incident resolution failed", { processInstanceKey, incidentKey, status: resolution.status });
    return {
      status: 502,
      body: {
        ok: false,
        processInstanceKey,
        incidentKey,
        jobKey,
        error: `incident resolution failed (engine ${resolution.status}) — the mirror stays until the engine confirms`,
      },
    };
  }

  // Before any mirror write, so neither a concurrent retry nor a poll that read the incident while it was
  // still active can show it again.
  noteIncidentResolved(incidentKey);

  // The engine confirmed the resolution: clear the mirrored columns off the record row NOW so the
  // `/status` row leaves `incident` on this action's return. The next pollIncidents pass re-mirrors
  // if the engine still reports an active incident, so this can never paper over a real one. The
  // record row is the one `resolveTrackedInstance` matched on the tracking VIEW — re-read it off
  // the base table by the SAME instance key, then update by the table's primary key.
  // A run's OTHER incidents are still active: its mirror moves on to the oldest of those, if any.
  const cleared = inRun?.run
    ? await mirrorRunIncident(app.data, ownerKey, inRun.run.kind, inRun.run.incidents, inRun.readStart).then(() => true)
    : await clearMirroredIncident(app.data, record.table, ownerKey);
  if (!cleared) {
    app.log.warn("retryIncident: resolved but the mirrored row could not be cleared (the next poll reconciles)", {
      processInstanceKey,
      table: record.table,
    });
  }

  app.log.info("retryIncident: incident resolved and job retried", { processInstanceKey, incidentKey, jobKey });
  // Issue #2024: who retried, and the agent the request declared.
  await recordOperatorAction(app.data, { command: "incident-retry", subject: operatorSubjectOf(record.table, record.row, ownerKey), caller, declaredAgent: declaredAgentOf(req, app.log) });
  return { status: 200, body: { ok: true, processInstanceKey, incidentKey, jobKey } };
});

interface RunIncidentRead {
  /** The feature/epic run instance the incident belongs to, when one was found. */
  ownerKey?: string;
  /** Taken before the engine was read (see `incidentReadStart`). */
  readStart: number;
  /** As in `fetchActiveIncident`: `null` when there is none, `undefined` when the engine could not say. */
  active: IncidentSearchItem | null | undefined;
  /** That run's active incidents, `active` included. Set whenever `active` is an incident. */
  run?: { kind: IncidentRunKind; incidents: IncidentSearchItem[] };
}

/** The OLDEST ACTIVE incident at or below `processInstanceKey` within a feature or epic run, from the
 *  same sweep the poller mirrors (issue #2085). An incomplete sweep could name a newer incident than the
 *  one shown, or miss the run's others, so nothing is retried from it. */
async function readRunIncident(data: DataLayer, processInstanceKey: string): Promise<RunIncidentRead> {
  const readStart = incidentReadStart();
  const { located, complete } = await locateActiveIncidents(ENGINE_BASE, engineRequestHeaders);
  if (!complete) return { readStart, active: undefined };
  const at = (key: string) => located.filter((l) => l.lineage.includes(key));
  // One queued section: both lookups see the same committed runs.
  return queuedSection(async () => {
    const below = await incidentsByRun(data, at(processInstanceKey));
    // The run's own key names that run; a child's key has exactly one nearest run.
    const ownerKey = below.has(processInstanceKey) ? processInstanceKey : [...below.keys()][0];
    if (ownerKey === undefined) return { readStart, active: null };
    const run = (await incidentsByRun(data, at(ownerKey))).get(ownerKey);
    return { readStart, ownerKey, active: oldestActiveIncident(below.get(ownerKey)?.incidents), run };
  });
}

/** Null the four mirrored incident columns of the tracked record owning `processInstanceKey`. (A
 *  feature or epic run mirrors in `run_incidents` instead, see `mirrorRunIncident`.)
 *  Only the incident-watched aggregates carry the columns (PRs since #94/#931, delivery-graph runs
 *  since #931); any other tracked table has no mirror to clear and is a no-op. Returns false when
 *  the row could not be found/updated (the next poll reconciles regardless). */
async function clearMirroredIncident(
  data: DataLayer,
  table: string,
  processInstanceKey: string,
): Promise<boolean> {
  const pkField = incidentMirrorPrimaryKeyFor(table);
  if (!pkField) return true; // not an incident-watched aggregate — nothing to clear
  // Hold the write queue, so the clear never joins (and is lost with) another handler's open transaction.
  return queuedSection(async () => {
    const rows = await data.table<Record<string, unknown>>(table, pkField).find({ process_key: processInstanceKey });
    const row = rows[0];
    if (!row) return false;
    const pk = row[pkField];
    if (typeof pk !== "string" && typeof pk !== "number") return false;
    await data.table(table, pkField).update(pk, { ...INCIDENT_CLEARED, updated_at: new Date().toISOString() });
    return true;
  });
}

/** The primary-key field of an incident-watched aggregate, or null for a tracked table that carries
 *  no incident columns (plan_conformance, delivery_units — nothing to clear
 *  there). Keyed off the SAME table name `resolveTrackedInstance` resolved, so the write can never
 *  drift from the tracked aggregate's identity column. */
function incidentMirrorPrimaryKeyFor(table: string): string | null {
  switch (table) {
    case "pull_requests":
      return "pr_key";
    case "delivery_graph_runs":
      return "run_key";
    default:
      return null;
  }
}
