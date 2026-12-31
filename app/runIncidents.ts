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

interface SearchPage {
  items: unknown[];
  endCursor: string | null;
}

async function search(base: string, headers: EngineHeaderSource, path: string, body: unknown): Promise<SearchPage | null> {
  try {
    const res = await fetch(`${base}/${path}/search`, { method: "POST", headers: await resolveEngineHeaders(headers), body: JSON.stringify(body) });
    if (!res.ok) return null;
    const parsed: unknown = await res.json();
    if (parsed === null || typeof parsed !== "object" || !("items" in parsed) || !Array.isArray(parsed.items)) return null;
    const page: unknown = "page" in parsed ? parsed.page : undefined;
    const cursor: unknown = page !== null && typeof page === "object" && "endCursor" in page ? page.endCursor : undefined;
    return { items: parsed.items, endCursor: typeof cursor === "string" && cursor !== "" ? cursor : null };
  } catch (err) {
    console.error(`[poller] ${path} search: ${err}`);
    return null;
  }
}

/** Every item of an engine search. `complete` is false when the list was not read to its end. Read by
 * cursor: an item that leaves the list between two pages would shift an offset past another one. */
export async function searchToEnd(base: string, headers: EngineHeaderSource, path: string, filter: unknown): Promise<{ items: unknown[]; complete: boolean }> {
  const items: unknown[] = [];
  let after: string | null = null;
  for (let n = 0; n < MAX_PAGES; n++) {
    const page = await search(base, headers, path, { filter, page: { ...(after === null ? {} : { after }), limit: PAGE } });
    if (page === null) return { items, complete: false };
    items.push(...page.items);
    if (page.items.length < PAGE) return { items, complete: true };
    // A full page that names no next one does not prove the list ended.
    if (page.endCursor === null || page.endCursor === after) break;
    after = page.endCursor;
  }
  console.error(`[poller] ${path} search: could not read the list to its end`);
  return { items, complete: false };
}

/** An engine key as a string, or `""` when it is missing or unreadable. */
export const keyOf = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v) : "");

/** The incident row with string keys, `"inactive"` when the engine names another state, or null when the
 * row is unreadable: it may be an active incident, so the read is incomplete. A row that names no instance
 * is on `askedInstance`, when only that one was asked for. */
function readIncident(raw: unknown, askedInstance: string): { incident: IncidentSearchItem & { incidentKey: string }; instance: string } | "inactive" | null {
  if (raw === null || typeof raw !== "object") return null;
  // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
  const row = raw as IncidentSearchItem;
  const state: unknown = row.state ?? "ACTIVE";
  if (typeof state !== "string") return null;
  if (state !== "ACTIVE") return "inactive";
  // What orders the incidents: without it the oldest is unknown. (None at all is readable, and sorts last.)
  const since: unknown = row.creationTime ?? "";
  if (typeof since !== "string") return null;
  const instance = keyOf(row.processInstanceKey ?? askedInstance);
  const incidentKey = keyOf(row.incidentKey);
  return instance && incidentKey ? { incident: { ...row, incidentKey }, instance } : null;
}

/** The caller an instance row names: `""` for a root (no parent, or the engine's `-1`), null when unreadable. */
function readParent(raw: object): string | null {
  const parent = "parentProcessInstanceKey" in raw ? (raw.parentProcessInstanceKey ?? "") : "";
  if (typeof parent !== "string" && typeof parent !== "number") return null;
  return String(parent) === "-1" ? "" : String(parent);
}

/** The one reader of active incidents, engine-wide or of one instance. `complete` is false when the list was
 * not read to its end or a row was unreadable: the oldest incident may be among what is missing. */
export async function readActiveIncidents(base: string, headers: EngineHeaderSource, processInstanceKey?: string) {
  const read = await searchToEnd(base, headers, "incidents", { ...(processInstanceKey === undefined ? {} : { processInstanceKey }), state: "ACTIVE" });
  let complete = read.complete;
  const incidents: { incident: IncidentSearchItem & { incidentKey: string }; instance: string }[] = [];
  for (const raw of read.items) {
    const row = readIncident(raw, processInstanceKey ?? "");
    if (row === null) {
      complete = false;
      console.error("[poller] incidents search: unreadable incident row; keeping the last-known incidents");
    } else if (row !== "inactive") incidents.push(row);
  }
  return { incidents, complete };
}

/** Every ACTIVE incident on the engine, each with its caller chain. `complete` is false when any read
 * failed, a row was unreadable, an instance was missing from its reply, or a guard was hit: a caller
 * must not conclude from it that an incident is gone, nor which incident of a run is the oldest. */
export async function locateActiveIncidents(base: string, headers: EngineHeaderSource): Promise<{ located: LocatedIncident[]; complete: boolean }> {
  const read = await readActiveIncidents(base, headers);
  let complete = read.complete;
  const incidents = new Map(read.incidents.map((row) => [row.incident.incidentKey, row]));

  // Resolve callers level by level, one batched read per level. Only an instance the engine reports as
  // a root ends its chain; one it leaves out has an unknown caller, so the result is incomplete.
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
      const page = await search(base, headers, "process-instances", { filter: { processInstanceKey: { $in: keys } }, page: { from: 0, limit: PAGE } });
      if (page === null) {
        complete = false;
        continue;
      }
      const unanswered = new Set(keys);
      for (const raw of page.items) {
        if (raw === null || typeof raw !== "object") continue;
        const child = keyOf("processInstanceKey" in raw ? raw.processInstanceKey : undefined);
        const parent = readParent(raw);
        if (parent === null || !unanswered.delete(child) || !parent) continue;
        parents.set(child, parent);
        if (!asked.has(parent)) next.add(parent);
      }
      if (unanswered.size > 0) {
        complete = false;
        console.error(`[poller] process-instances search: no readable row for ${[...unanswered].join(", ")}; keeping the last-known run incidents`);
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
  if (feature) return { kind: "feature" as const, runKey: feature.feature_key, title: feature.title ?? null, ended: ended(feature) };
  const plan = await plansTracking(data).findOne({ process_key: processKey });
  if (plan) return { kind: "epic" as const, runKey: plan.plan_key, title: plan.title ?? null, ended: ended(plan) };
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

/** Whether the run's instance is known to be terminated, so it can hold no incident; its mirror row only
 * waits for the next poll to go. `abandoned` proves that only when the tracking view derived it from the
 * engine: stored on the row it is an outcome (the run's PR was closed), and the instance may still be live. */
const ended = (run: { status: string; derived_status: string }): boolean =>
  run.derived_status === RUN_TERMINAL_STATUS.outOfBandTerminate && run.status !== RUN_TERMINAL_STATUS.outOfBandTerminate;

/** Whether any feature or epic run has an instance that could hold an incident; if none has, the engine
 * need not be asked. A run that recorded its outcome still counts, because its instance may not have ended. */
export async function anyRunCanHoldIncident(data: DataLayer): Promise<boolean> {
  const can = (r: { process_key?: string | null; status: string; derived_status: string }) => !!r.process_key && !ended(r);
  return (await featureRunsTracking(data).all()).some(can) || (await plansTracking(data).all()).some(can);
}

/** The mirrored incident of one run, for the single-run lookup. */
export async function runIncidentFor(data: DataLayer, run: { process_key?: string | null; status: string; derived_status: string }): Promise<StatusIncident | null> {
  if (!run.process_key || ended(run)) return null;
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
    if (!run || !incident || run.ended) continue;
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
