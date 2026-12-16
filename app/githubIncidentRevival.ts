// Poller backstop for GitHub-transient incidents (issue #1252).
//
// A GitHub quota window lasts up to an hour, but a job's immediate-retry budget burns in seconds. Any
// worker that still THROWS on a transient GitHub read (a surface not yet migrated to a modelled retry
// timer, or an instance started on an older definition) therefore parks its instance on a
// `JOB_NO_RETRIES` incident that nothing ever clears — on 2026-12-15 twenty convergence loops sat
// parked on `capture-head` long after the token had recovered.
//
// This idempotent poll pass finds ACTIVE job-backed incidents whose error message classifies (through
// the ONE classifier, `classifyGithubError`) as a transient GitHub failure and, once the advertised
// reset / observed exhausted pool has passed and a bounded backoff has elapsed, restores one retry and
// resolves the incident. It is bounded per incident (`MAX_REVIVALS`) so a persistently failing job is
// not revived forever: after the budget it stays parked for a human, exactly as before.
import type { EngineClient } from "@nanobpm/urban";

type IncidentSummary = Awaited<ReturnType<EngineClient["searchIncidents"]>>[number];

import { classifyGithubError, observedExhaustedReset, transientRetryDelaySeconds } from "./githubTransient.ts";

/** How many times one incident (by job) is revived before it is left for a human. */
export const MAX_REVIVALS = 5;

/** Only incidents that plausibly came from a GitHub read are candidates — the classifier's
 * network/timeout causes are not GitHub-specific on their own. */
const GITHUB_RE = /github|graphql|api\.github\.com|\bgh\b|rate limit/i;

interface RevivalState {
  attempts: number;
  /** When the incident was first seen / last revived — the backoff counts from here. */
  lastAt: number;
  /** The incident whose recovery deadline is pinned below (a re-failure raises a new incident key). */
  incidentKey: string;
  /** The recovery deadline inferred ONCE, when this incident was first seen. Re-classifying the
   * stored message on later ticks would let the window fallback attach a healthy pool's NEXT reset
   * to the old failure and postpone revival forever; only a genuinely exhausted pool may extend it. */
  deadline: number | null;
}

/** Per-job revival ledger (keyed by jobKey: a revived job that fails again raises a NEW incident key
 * for the same job, and the budget must span them). Process-local; a restart re-grants the budget,
 * which stays bounded per process lifetime. */
const ledger = new Map<string, RevivalState>();

/** Test hook. */
export function resetIncidentRevivalForTests(): void {
  ledger.clear();
}

export type RevivalDecision = { revive: true; attempt: number } | { revive: false; reason: "not-github" | "permanent" | "waiting" | "exhausted" };

/** Pure decision for one incident at `now`. Records first sight in the ledger. */
export function decideRevival(inc: IncidentSummary, now: Date = new Date(), rand: () => number = () => 0.5): RevivalDecision {
  const msg = inc.errorMessage ?? "";
  if (!inc.jobKey || msg === "" || !GITHUB_RE.test(msg)) return { revive: false, reason: "not-github" };
  const failure = classifyGithubError(new Error(msg));
  if (!failure.transient) return { revive: false, reason: "permanent" };
  const key = inc.jobKey;
  let st = ledger.get(key);
  if (!st) {
    st = { attempts: 0, lastAt: now.getTime(), incidentKey: inc.incidentKey, deadline: failure.retryAt?.getTime() ?? null };
    ledger.set(key, st);
  } else if (st.incidentKey !== inc.incidentKey) {
    // A revived job failed again: a NEW failure, so infer its deadline afresh (once).
    st.incidentKey = inc.incidentKey;
    st.deadline = failure.retryAt?.getTime() ?? null;
  }
  if (st.attempts >= MAX_REVIVALS) return { revive: false, reason: "exhausted" };
  // Never revive before the deadline pinned at first sight, nor while a pool is CURRENTLY exhausted.
  const exhausted = observedExhaustedReset(now)?.getTime() ?? null;
  const until = Math.max(st.deadline ?? 0, exhausted ?? 0);
  if (until > now.getTime()) return { revive: false, reason: "waiting" };
  // Bounded backoff since first sight / the last revival (no reset known → exponential, ≥30s).
  const backoffMs = transientRetryDelaySeconds({ ...failure, retryAt: null }, st.attempts, now, rand) * 1000;
  if (now.getTime() - st.lastAt < backoffMs) return { revive: false, reason: "waiting" };
  return { revive: true, attempt: st.attempts + 1 };
}

/** The engine's `searchIncidents` returns ONE server page of at most this many rows (no cursor). */
export const INCIDENT_PAGE_SIZE = 100;

/** Collect ACTIVE incidents. The unfiltered read is a single capped page with no cursor, so when it
 * comes back full (unrelated / permanent / exhausted incidents could fill it and starve the rest),
 * filter by the OWNED process-instance keys instead: each tracked instance AND every native
 * call-activity descendant of it (by root and immediate parent — issue #1260; a child's incident is
 * keyed by the child's own instance key, so querying only the tracked roots would miss it). A
 * per-instance read cannot be crowded out by other instances. */
async function activeIncidents(engine: Pick<EngineClient, "searchIncidents" | "searchProcessInstances">, tracked: ReadonlySet<string>): Promise<IncidentSummary[]> {
  const page = await engine.searchIncidents({ state: "ACTIVE" });
  if (page.length < INCIDENT_PAGE_SIZE) return page;
  const byKey = new Map(page.map((i) => [i.incidentKey, i]));
  const ownedKeys = await ownedDescendants(engine, tracked);
  for (const pik of ownedKeys) {
    for (const i of await engine.searchIncidents({ state: "ACTIVE", processInstanceKey: pik })) byKey.set(i.incidentKey, i);
  }
  return [...byKey.values()];
}

/** The engine's `searchProcessInstances` filter reads are one capped server page too (the adapter
 * exposes no cursor for a parent/root filter). */
export const PROCESS_INSTANCE_PAGE_SIZE = 100;

/** Every ACTIVE native descendant of the tracked instances, plus the tracked instances themselves.
 * A single `rootProcessInstanceKey` read is capped at one page, so a tree with more than a page of
 * descendants would hide the rest. Walk the tree breadth-first by IMMEDIATE parent instead: each
 * instance's direct children are their own read, so a large tree cannot crowd one subtree out of
 * another. The only remaining cap is one instance with a full page of direct children; that is
 * logged rather than silently truncated (exhaustive paging needs a cursor in the adapter). */
async function ownedDescendants(engine: Pick<EngineClient, "searchProcessInstances">, tracked: ReadonlySet<string>): Promise<Set<string>> {
  const owned = new Set<string>(tracked);
  const queue = [...tracked];
  const visit = async (filter: { rootProcessInstanceKey: string } | { parentProcessInstanceKey: string }, label: string): Promise<void> => {
    const rows = await engine.searchProcessInstances({ ...filter, state: "ACTIVE" });
    if (rows.length >= PROCESS_INSTANCE_PAGE_SIZE) console.warn(`[poller] incident revival: ${label} returned a full page (${rows.length}); descendants past it are not walked`);
    for (const pi of rows) {
      if (owned.has(pi.processInstanceKey)) continue;
      owned.add(pi.processInstanceKey);
      queue.push(pi.processInstanceKey);
    }
  };
  // The root read is a cheap shortcut for small trees; the parent walk below makes it exhaustive per level.
  for (const pik of tracked) await visit({ rootProcessInstanceKey: pik }, `root ${pik}`);
  for (const pik of [...owned]) if (!queue.includes(pik)) queue.push(pik);
  const walked = new Set<string>();
  while (queue.length > 0) {
    const pik = queue.shift();
    if (pik === undefined || walked.has(pik)) continue;
    walked.add(pik);
    await visit({ parentProcessInstanceKey: pik }, `children of ${pik}`);
  }
  return owned;
}

/** Keep only incidents in a process instance Workforce verifiably OWNS: the instance itself, or its
 * parent / root (a native call-activity child), is a tracked instance. On a shared broker the
 * engine-wide incident search also returns OTHER applications' incidents, so ownership is fail-closed:
 * an instance the engine cannot describe, or one outside the tracked hierarchy, is never revived. */
async function ownedIncidents(
  engine: Pick<EngineClient, "searchProcessInstances">,
  incidents: IncidentSummary[],
  tracked: ReadonlySet<string>,
): Promise<IncidentSummary[]> {
  if (tracked.size === 0 || incidents.length === 0) return [];
  const unknown = [...new Set(incidents.map((i) => i.processInstanceKey).filter((k) => !tracked.has(k)))];
  const owned = new Set<string>(tracked);
  if (unknown.length > 0) {
    for (const pi of await engine.searchProcessInstances({ processInstanceKeys: unknown })) {
      const anc = [pi.parentProcessInstanceKey, pi.rootProcessInstanceKey];
      if (unknown.includes(pi.processInstanceKey) && anc.some((k) => k !== undefined && tracked.has(k))) owned.add(pi.processInstanceKey);
    }
  }
  return incidents.filter((i) => owned.has(i.processInstanceKey));
}

/** The poll pass: revive due GitHub-transient incidents. Returns the revived incident keys.
 * `trackedInstances` lists the process instances the app tracks — the ownership boundary: only
 * incidents in these instances (or their native children) are ever revived. */
export async function pollGithubTransientIncidents(
  engine: Pick<EngineClient, "searchIncidents" | "searchProcessInstances" | "updateJobRetries" | "resolveIncident">,
  now: Date,
  rand: () => number,
  trackedInstances: () => Iterable<string>,
): Promise<string[]> {
  const tracked = new Set(trackedInstances());
  const incidents = await ownedIncidents(engine, await activeIncidents(engine, tracked), tracked);
  const revived: string[] = [];
  const live = new Set<string>();
  for (const inc of incidents) {
    if (inc.jobKey) live.add(inc.jobKey);
    const d = decideRevival(inc, now, rand);
    if (!d.revive || !inc.jobKey) continue;
    const st = ledger.get(inc.jobKey);
    // The timestamp throttles every attempt (failed engine writes included); the BUDGET is consumed
    // only once both writes succeed, so a transient engine-side failure cannot exhaust it.
    if (st) st.lastAt = now.getTime();
    try {
      await engine.updateJobRetries({ jobKey: inc.jobKey, retries: 1 });
      await engine.resolveIncident({ incidentKey: inc.incidentKey });
      if (st) st.attempts = d.attempt;
      revived.push(inc.incidentKey);
    } catch (err) {
      console.error(`[poller] revive incident ${inc.incidentKey}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // Forget jobs that have no active incident any more and were never revived (resolved by a human,
  // instance cancelled). Revived jobs keep their count so a re-failure stays within the budget.
  // A revived job's entry is dropped once it has stayed incident-free for a day.
  for (const [k, st] of ledger) {
    if (live.has(k)) continue;
    if (st.attempts === 0 || now.getTime() - st.lastAt > 24 * 3600_000) ledger.delete(k);
  }
  return revived;
}
