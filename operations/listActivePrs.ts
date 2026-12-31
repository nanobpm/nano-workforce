// GET /app/api/status → operationId `listActivePrs` (ADR 0058 OpenAPI surface, mounted under base /app/api).
// List the PRs currently in flight (every tracked PR not converged/abandoned) so an operator or an
// external automation harness can see active work — and grab a `processKey` to cancel — without
// opening the DB or the UI. Read-only projection over the datasource.
//
// The runtime validates the (empty) request against openapi.yaml; the optional shared-secret guard
// stays HERE (the runtime does not enforce OpenAPI `security`): when NANO_PR_WEBHOOK_SECRET is set,
// callers must present it via the x-hook-secret header. Unset → open (unchanged default).

import type { AppApi } from "@nanobpm/urban";
import { listEnvelope, withProcessInstanceKey } from "../app/apiShape.ts";
import { footprintHitRate } from "../app/batchDispatch.ts";
import { type ParkedFeature, readParkedPrerequisites } from "../app/featurePrerequisite.ts";
import { frictionSweepLag } from "../app/friction.ts";
import { declaredSubmitterOf, submitterOf } from "../app/identity.ts";
import { applyStatusFilter, parseStatusFilter, repoOfKey, type StatusFilter } from "../app/listFilters.ts";
import { runPriorities } from "../app/priority.ts";
import { activeDeliveries, activePrs } from "../app/prProjection.ts";
import { heldPrSlots } from "../app/prSlots.ts";
import { type IncidentRun, incidentRuns } from "../app/runIncidents.ts";
import { buildVersionInfo, envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

// The optional shared-secret guard: when NANO_PR_WEBHOOK_SECRET is set, callers must present it via
// the x-hook-secret header. Captured once, at module load.
const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

export default defineOperation("listActivePrs", async ({ req, query }, app) => {
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("listActivePrs rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  // Issue #1060: server-side filters (kind/repo/key/status/hasEscalation/updatedSince), validated
  // BEFORE the read so a bad value is a cheap 400.
  const parsed = parseStatusFilter({ ...query });
  if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
  // Per-phase timing (issue #936, budget raised for #947): /status regressed to ~13 s (and
  // serialised concurrent callers into proxy 502s) on an unprofiled per-row engine fan-out, then
  // to ~30 s on the engine host when the batched fallback's page-cut probes still scaled with the fleet.
  // The merge-policy engine read is now served from the app's OWN projection (zero engine reads
  // for every projected row; the #937 batched read only for legacy rows), and these phase timings
  // make any future regression attributable from the logs instead of rediscovered by hand. Debug
  // level: /status is a hot polling endpoint, so this must not spam info.
  const t0 = Date.now();
  const [prs, deliveries, incidented] = await Promise.all([activePrs(app.data, app.engine), activeDeliveries(app.data), incidentRuns(app.data)]);
  const readMs = Date.now() - t0;
  // The running app's identity, derived from the SAME app/version.ts getter /version uses (never
  // re-read), so the endpoint everyone polls answers "is the fix live?" in one call (issue #925).
  const { version, gitSha } = buildVersionInfo();
  app.log.debug("listActivePrs served", {
    ms: readMs,
    prRows: prs.length,
    deliveryRows: deliveries.length,
  });
  if (readMs > STATUS_SLOW_MS) {
    app.log.warn("listActivePrs slow", { ms: readMs, prRows: prs.length, deliveryRows: deliveries.length });
  }
  // Issue #2053: one read for every row; a run without one has the normal priority.
  const priorityOf = await runPriorities(app.data);
  const attributed = prs.map((p) => {
    const ref = { kind: "pr" as const, subjectKey: p.prKey, processKey: p.processKey };
    return { ...p, priority: priorityOf(p.prKey), submittedBy: submitterOf(app.data, ref), declaredAgent: declaredSubmitterOf(app.data, ref) };
  });
  const body = activePrsBody(
    attributed,
    deliveries.map((d) => ({ ...d, priority: priorityOf(d.runKey) })),
    { version, gitSha },
    parsed.filter,
    readParkedPrerequisites(app.data).map((p) => ({ ...p, priority: priorityOf(p.subjectKey) })),
    incidented.map((r) => ({ ...r, priority: priorityOf(r.runKey) })),
  );
  // Issue #1291: how well batch dispatch predicted the files each issue touched.
  // Issue #1831: the friction sweep's lag (now − watermark), so a backlogged sweep is visible.
  return { status: 200, body: { ...body, friction: frictionSweepLag(app.data, new Date()), footprints: await footprintHitRate(app.data), heldStarts: await heldStarts(app.data) } };
});

/** Issue #2052: the starts held by a repo's `prLimit`, per repo in the order they will start. */
async function heldStarts(data: AppApi["data"]) {
  const rows = data ? await heldPrSlots(data) : [];
  return rows.map((r) => ({ repo: r.repo, runKey: r.run_key, reason: r.reason, since: r.requested_at, processInstanceKey: r.process_key, priority: r.priority, effectivePriority: r.effectivePriority }));
}

/** The wall-clock budget over which a /status serve is logged as slow (issue #947: raised from the
 *  #936 1 s to 5 s — the console-proxy timeout is the hard ceiling this must never approach; the
 *  acceptance target is 2 s at fleet scale, so 5 s leaves headroom that is still an unmistakable
 *  regression signal an operator can grep for). The endpoint targets well under 1 s for a handful
 *  of rows now that the merge policy is served from the app's own projection. */
const STATUS_SLOW_MS = 5_000;

/** The /status body: the Camunda `{ items, page }` list — ONE list over every kind, discriminated by
 *  `kind` (`pr` | `delivery` | `parked` | `feature` | `epic`; docs/api-conventions.md), each row keyed by `processInstanceKey`.
 *  Parked follow-ups (issue #1384) are `kind: parked` items, so filters and `page.totalItems` cover them.
 *  A feature or epic run is listed only while parked on an engine incident (issue #2085). */
type Filterable = { processKey: string | null; status: string; updatedAt: string; openEscalation: unknown };

export function activePrsBody<P extends Filterable, D extends Filterable, V>(
  prs: readonly P[],
  deliveries: readonly D[],
  version: V,
  filter?: StatusFilter,
  parked: readonly ParkedFeature[] = [],
  incidented: readonly IncidentRun[] = [],
) {
  const prRows = prs.map(withProcessInstanceKey);
  const deliveryRows = deliveries.map(withProcessInstanceKey);
  const items = [
    ...prRows.map((r) => ({ kind: "pr" as const, ...r })),
    ...deliveryRows.map((r) => ({ kind: "delivery" as const, ...r })),
    ...parked.map(parkedItem),
    ...incidented,
  ];
  // `page.totalItems` reflects the FILTERED count (issue #1060).
  return { ...listEnvelope(filter ? applyStatusFilter(items, filter) : items), version };
}

/** A parked follow-up as a `kind: parked` /status item. `repo` is the SUBJECT's repository (its
 *  prerequisite PR may live in another repo); null when underivable, so a repo filter excludes it
 *  (fail closed). `status` is always `parked` and `updatedAt` is when it parked. */
export function parkedItem(p: ParkedFeature) {
  return {
    kind: "parked" as const,
    ...p,
    repo: repoOfKey(p.subjectKey),
    status: "parked" as const,
    updatedAt: p.since,
    openEscalation: null,
  };
}
