// Issue #2053: one priority per run. It orders the run's agent jobs (the engine activates the highest
// job priority first) and the starts a repo's `prLimit` holds. This module owns the levels, the
// validation at every door, the aging rule and the per-run store.
import type { DataLayer } from "@nanobpm/urban";
import { priorityLabelRank } from "./batchSchedule.ts";
import { holdsSerialQueue, serialSection } from "./serialTx.ts";

export const MIN_PRIORITY = -1;
export const MAX_PRIORITY = 2;
export const DEFAULT_PRIORITY = 0;

/** Every process model's default job priority. A run started before #2053 has no `priority` variable;
 * a non-integer result would raise an incident, so absent and null both read as the default. */
export const JOB_PRIORITY_EXPRESSION = "=if is defined(priority) and priority != null then priority else 0";

export const PRIORITY_ERROR = `priority must be an integer from ${MIN_PRIORITY} to ${MAX_PRIORITY} (2 = p0/critical, 1 = p1/high, 0 = p2/medium, -1 = p3/low)`;

export type PrioritySource = "explicit" | "label" | "default" | "inherited" | "operator";
export interface RunPriority {
  priority: number;
  source: PrioritySource;
}

export function isPriority(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= MIN_PRIORITY && v <= MAX_PRIORITY;
}

/** Read an optional `priority` request field. Absent and null mean "not given". */
export function parsePriority(v: unknown): { ok: true; priority: number | undefined } | { ok: false; error: string } {
  if (v === undefined || v === null) return { ok: true, priority: undefined };
  return isPriority(v) ? { ok: true, priority: v } : { ok: false, error: PRIORITY_ERROR };
}

/** The priority an issue's labels ask for: the batch scheduler's rank (0 = most urgent), turned round.
 * Null when no priority label applies, which differs from a label that asks for normal. */
export function priorityFromLabels(labels: readonly string[]): number | null {
  const rank = priorityLabelRank(labels);
  return rank === null ? null : Math.max(MIN_PRIORITY, Math.min(MAX_PRIORITY, MAX_PRIORITY - rank));
}

/** How long a waiting item takes to reach each next level. */
export const PRIORITY_AGE_STEP_MS = 12 * 60 * 60_000;

/** The priority after waiting: 12 h lifts any item to 0, 24 h to 1 and 36 h to 2, so nothing starves.
 * Derived from the wait alone, so applying it twice changes nothing. */
export function agedPriority(priority: number, waitingSinceMs: number, nowMs: number): number {
  const waited = nowMs - waitingSinceMs;
  if (!Number.isFinite(waited) || waited < 0) return priority;
  return Math.max(priority, Math.min(MAX_PRIORITY, Math.floor(waited / PRIORITY_AGE_STEP_MS) + MIN_PRIORITY));
}

/** The one resolution every start uses: the given value, else the labels', else null (inherit or default). */
export function resolvePriority(explicit: number | undefined, labels: readonly string[] | null): RunPriority | null {
  if (explicit !== undefined) return { priority: explicit, source: "explicit" };
  const priority = priorityFromLabels(labels ?? []);
  return priority === null ? null : { priority, source: "label" };
}
export const NORMAL_PRIORITY: RunPriority = { priority: DEFAULT_PRIORITY, source: "default" };

interface RunPriorityRow {
  subject_key: string;
  priority: number;
  source: string;
  updated_at: string;
}
const table = (data: DataLayer) => data.table<RunPriorityRow>("run_priorities", "subject_key");

const SOURCES: readonly PrioritySource[] = ["explicit", "label", "default", "inherited", "operator"];

/** Every access to the store holds the shared SQLite queue, so it never joins (and rolls back with) another
 * handler's open transaction. A caller that already holds the queue runs straight away. */
const queued = <T>(fn: () => Promise<T>): Promise<T> => (holdsSerialQueue() ? fn() : serialSection(fn));

export async function recordRunPriority(data: DataLayer, subjectKey: string, p: RunPriority): Promise<void> {
  const row = { priority: p.priority, source: p.source, updated_at: new Date().toISOString() };
  await queued(async () => {
    const t = table(data);
    if (await t.get(subjectKey)) await t.update(subjectKey, row);
    else await t.insert({ subject_key: subjectKey, ...row });
  });
}

export async function getRunPriority(data: DataLayer, subjectKey: string | null | undefined): Promise<RunPriority | null> {
  if (!subjectKey) return null;
  const row = await queued(() => table(data).get(subjectKey));
  return row ? { priority: row.priority, source: SOURCES.find((s) => s === row.source) ?? "explicit" } : null;
}

/** The priority a run takes from the run it came from, or null when it came from none. An originating run
 *  without a row (started before #2053) has the normal priority: the new run still inherits it, so a later
 *  change of that run reaches it. */
export async function inheritedPriority(data: DataLayer, from: string | null | undefined): Promise<RunPriority | null> {
  if (!from) return null;
  return { priority: (await getRunPriority(data, from))?.priority ?? DEFAULT_PRIORITY, source: "inherited" };
}

interface RunStart {
  keys: Set<string>;
  settled: Promise<void>;
}
const runStarts = new Set<RunStart>();
let runStartChanges = 0;

/** Every start of a run goes through here, from the read of its priority to the write of its instance key.
 *  Until that write no priority change can find the new instance, so a change waits for the start instead
 *  (`changeRunPriority`). `keys` are the run's own key and the run it inherits from; `alsoFrom` adds one
 *  found later, before its priority is read. A start never waits for a change, so the two can't deadlock. */
export async function withRunStart<T>(keys: readonly (string | null | undefined)[], fn: (alsoFrom: (key: string) => void) => Promise<T>): Promise<T> {
  let settle = () => {};
  const start: RunStart = { keys: new Set(keys.filter((k) => !!k).map(String)), settled: new Promise((r) => (settle = r)) };
  runStarts.add(start);
  runStartChanges++;
  try {
    return await fn((key) => {
      start.keys.add(key);
      runStartChanges++;
    });
  } finally {
    runStarts.delete(start);
    runStartChanges++;
    settle();
  }
}

/** The starts going on for any of `keys`. */
export function runStartsOf(keys: readonly string[]): Promise<void>[] {
  return [...runStarts].filter((s) => keys.some((k) => s.keys.has(k))).map((s) => s.settled);
}

/** Moves whenever a start begins, ends or gains a key: equal before and after a read means none did meanwhile. */
export function runStartsStamp(): number {
  return runStartChanges;
}

/** Every stored priority in one read, for the status list. */
export async function runPriorities(data: DataLayer | undefined): Promise<(subjectKey: string) => number> {
  const rows = data ? await queued(() => data.open().query<RunPriorityRow>("SELECT * FROM run_priorities")) : [];
  const byKey = new Map(rows.map((r) => [r.subject_key, r.priority]));
  return (key) => byKey.get(key) ?? DEFAULT_PRIORITY;
}

/** Run an async read at most once, however many callers need it. */
export function once<T>(read: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => (pending ??= read());
}
