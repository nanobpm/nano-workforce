// The incidents of feature and epic runs (issue #2085).
//
// Most of these runs' incidents sit on a CALLED process (`pr-slot-gate`, `implement-cell`, …), so reading
// a run's own instance misses them. One engine-wide sweep of the active incidents is resolved UPWARDS to
// the owning run instead of walking every run's tree: its cost follows the number of incidents, not the
// number of runs, and it also finds an incident on a run that recorded its outcome but has not ended.
import type { DataLayer } from "@nanobpm/urban";
import type { IncidentSearchItem } from "./activationPasses.ts";
import { type EngineHeaderSource, resolveEngineHeaders } from "./engineAuth.ts";
import { featureRunsTracking } from "./feature.ts";
import { repoOfKey } from "./listFilters.ts";
import { plansTracking } from "./plan.ts";
import { type StatusIncident, statusIncidentFor } from "./prSubmit.ts";
import { RUN_TERMINAL_STATUS } from "./runTerminal.ts";
import { type OpenEscalation, toOpenEscalation, userTasks } from "./userTasks.ts";

/** The runs mirrored in `run_incidents`, named as in `RunView.kind`. */
export type IncidentRunKind = "feature" | "epic";

export interface RunIncidentRow {
  process_key: string;
  kind: IncidentRunKind;
  incident_key: string;
  incident_type: string | null;
  incident_message: string | null;
  incident_since: string | null;
  updated_at: string;
}

export const runIncidents = (data: DataLayer) => data.table<RunIncidentRow>("run_incidents", "process_key");

/** An active incident with its instance chain: the instance it sits on first, then each caller up to the root. */
export interface LocatedIncident {
  incident: IncidentSearchItem;
  lineage: string[];
}

const PAGE = 100;
const MAX_PAGES = 100;
const MAX_DEPTH = 64;

async function search(base: string, headers: EngineHeaderSource, path: string, body: unknown): Promise<unknown[] | null> {
  try {
    const res = await fetch(`${base}/${path}/search`, { method: "POST", headers: await resolveEngineHeaders(headers), body: JSON.stringify(body) });
    if (!res.ok) return null;
    const parsed: unknown = await res.json();
    return parsed !== null && typeof parsed === "object" && "items" in parsed && Array.isArray(parsed.items) ? parsed.items : null;
  } catch (err) {
    console.error(`[poller] ${path} search: ${err}`);
    return null;
  }
}

const keyOf = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v) : "");

/** Every ACTIVE incident on the engine, each with its caller chain. `complete` is false when any read
 * failed or a guard was hit: a caller must not conclude from it that an incident is gone. */
export async function locateActiveIncidents(base: string, headers: EngineHeaderSource): Promise<{ located: LocatedIncident[]; complete: boolean }> {
  let complete = true;
  const incidents = new Map<string, { incident: IncidentSearchItem; instance: string }>();
  for (let page = 0; ; page++) {
    if (page === MAX_PAGES) {
      complete = false;
      break;
    }
    const items = await search(base, headers, "incidents", { filter: { state: "ACTIVE" }, page: { from: page * PAGE, limit: PAGE } });
    if (items === null) {
      complete = false;
      break;
    }
    for (const raw of items) {
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      const incident = raw as IncidentSearchItem;
      const instance = keyOf(incident.processInstanceKey);
      const key = keyOf(incident.incidentKey);
      if (key && instance && (incident.state ?? "ACTIVE") === "ACTIVE") incidents.set(key, { incident, instance });
    }
    if (items.length < PAGE) break;
  }

  // Resolve callers level by level, one batched read per level. An instance the engine answers without
  // ends its chain there; only a FAILED read makes the result incomplete.
  const parents = new Map<string, string>();
  const asked = new Set<string>();
  let level = [...new Set([...incidents.values()].map((i) => i.instance))];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth === MAX_DEPTH) {
      complete = false;
      break;
    }
    const next = new Set<string>();
    for (const k of level) asked.add(k);
    for (let i = 0; i < level.length; i += PAGE) {
      const keys = level.slice(i, i + PAGE);
      const items = await search(base, headers, "process-instances", { filter: { processInstanceKey: { $in: keys } }, page: { from: 0, limit: PAGE } });
      if (items === null) {
        complete = false;
        continue;
      }
      for (const raw of items) {
        if (raw === null || typeof raw !== "object") continue;
        const child = keyOf("processInstanceKey" in raw ? raw.processInstanceKey : undefined);
        const parent = keyOf("parentProcessInstanceKey" in raw ? raw.parentProcessInstanceKey : undefined);
        if (!asked.has(child) || !parent) continue;
        parents.set(child, parent);
        if (!asked.has(parent)) next.add(parent);
      }
    }
    level = [...next];
  }

  const located = [...incidents.values()].map(({ incident, instance }) => {
    const lineage: string[] = [];
    for (let k: string | undefined = instance; k !== undefined && !lineage.includes(k); k = parents.get(k)) lineage.push(k);
    return { incident, lineage };
  });
  return { located, complete };
}

/** The feature or epic run whose CURRENT instance is `processKey`, or null. */
async function runAt(data: DataLayer, processKey: string) {
  const feature = await featureRunsTracking(data).findOne({ process_key: processKey });
  if (feature) return { kind: "feature" as const, runKey: feature.feature_key, title: feature.title ?? null, derivedStatus: feature.derived_status };
  const plan = await plansTracking(data).findOne({ process_key: processKey });
  if (plan) return { kind: "epic" as const, runKey: plan.plan_key, title: plan.title ?? null, derivedStatus: plan.derived_status };
  return null;
}

/** Group located incidents by the feature/epic run they park (the nearest one up the caller chain). */
export async function incidentsByRun(
  data: DataLayer,
  located: readonly LocatedIncident[],
): Promise<Map<string, { kind: IncidentRunKind; incidents: IncidentSearchItem[] }>> {
  const out = new Map<string, { kind: IncidentRunKind; incidents: IncidentSearchItem[] }>();
  const seen = new Map<string, Awaited<ReturnType<typeof runAt>>>();
  for (const { incident, lineage } of located) {
    for (const key of lineage) {
      let run = seen.get(key);
      if (run === undefined) {
        run = await runAt(data, key);
        seen.set(key, run);
      }
      if (!run) continue;
      const entry = out.get(key) ?? { kind: run.kind, incidents: [] };
      entry.incidents.push(incident);
      out.set(key, entry);
      break;
    }
  }
  return out;
}

/** A terminated instance can hold no incident; its mirror row only waits for the next poll to go. */
const ended = (derivedStatus: string): boolean => derivedStatus === RUN_TERMINAL_STATUS.outOfBandTerminate;

/** Whether any feature or epic run has an instance that could hold an incident; if none has, the engine
 * need not be asked. A run that recorded its outcome still counts, because its instance may not have ended. */
export async function anyRunCanHoldIncident(data: DataLayer): Promise<boolean> {
  const can = (r: { process_key?: string | null; derived_status: string }) => !!r.process_key && !ended(r.derived_status);
  return (await featureRunsTracking(data).all()).some(can) || (await plansTracking(data).all()).some(can);
}

/** The mirrored incident of one run, for the single-run lookup. */
export async function runIncidentFor(data: DataLayer, run: { process_key?: string | null; derived_status: string }): Promise<StatusIncident | null> {
  if (!run.process_key || ended(run.derived_status)) return null;
  const row = await runIncidents(data).get(run.process_key);
  return row ? statusIncidentFor(row) : null;
}

/** A feature or epic run parked on an incident, as `/status` lists it. */
export interface IncidentRun {
  kind: IncidentRunKind;
  runKey: string;
  repo: string | null;
  title: string | null;
  status: "incident";
  processInstanceKey: string;
  openEscalation: OpenEscalation | null;
  updatedAt: string;
  incident: StatusIncident;
}

/** Every feature and epic run parked on a mirrored incident. */
export async function incidentRuns(data: DataLayer): Promise<IncidentRun[]> {
  const out: IncidentRun[] = [];
  for (const row of await runIncidents(data).all()) {
    const run = await runAt(data, row.process_key);
    const incident = statusIncidentFor(row);
    if (!run || !incident || ended(run.derivedStatus)) continue;
    const tasks = await userTasks(data).find({ subject_type: run.kind === "epic" ? "plan" : "feature", subject_key: run.runKey });
    const newest = tasks.sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
    out.push({
      kind: run.kind,
      runKey: run.runKey,
      repo: repoOfKey(run.runKey),
      title: run.title,
      status: "incident",
      processInstanceKey: row.process_key,
      openEscalation: newest ? toOpenEscalation(newest) : null,
      updatedAt: row.updated_at,
      incident,
    });
  }
  return out;
}
