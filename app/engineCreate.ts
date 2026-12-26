// Engine `createInstance` failure classification and create-tag recovery (issue #1963).
//
// A create recorded as an intent BEFORE the engine call (e.g. the merge loop's `rollback_pending_key`)
// must resolve without an operator. This module is the ONE place that decides what a failed create
// means and how a tagged create is found again:
//
// - `refused-backpressure` — the engine explicitly refused for load or disk pressure
//   (`RESOURCE_EXHAUSTED`). Nothing was created: clear the intent and retry later WITHOUT spending a
//   job retry (the thrown {@link EngineBackpressureError} carries `backoffMs`, Urban's structural
//   retry-later shape).
// - `refused` — any other definite 4xx refusal: nothing was created.
// - `ambiguous` — a transport error, a timeout or an unexplained 5xx: the engine may have committed
//   the instance before the answer was lost. The caller keeps its intent and resolves it by searching
//   for the instance's unique create tag ({@link findTaggedInstances}).

import type { EngineClient } from "@nanobpm/urban";

export type CreateFailureKind = "refused-backpressure" | "refused" | "ambiguous";

/** Back-off before re-trying a create the engine refused for backpressure / disk pressure. */
export const ENGINE_BACKPRESSURE_BACKOFF_MS = 60_000;

/** How long a tagged create must be absent from the (eventually consistent) read model before the
 *  absence is trusted as "never created". A search earlier than this may simply lag the commit. */
export const CREATE_TAG_SETTLE_MS = 2 * 60_000;

/** How far the instance search reaches before a create intent's timestamp, and past its upper bound
 *  (clock skew between the app host and the engine, plus the time between stamping the intent and the engine's commit). */
export const CREATE_TAG_START_SLACK_MS = 5 * 60_000;

/** Page size of the bounded instance walk, and the most pages it reads before giving up. A walk that
 *  hits the page bound cannot prove absence: it reports "cannot tell". */
const INSTANCE_PAGE_SIZE = 100;
const INSTANCE_PAGE_MAX = 50;

function fieldsOf(err: unknown): { status?: number; title?: string; detail?: string; message?: string } {
  if (err == null || typeof err !== "object") return {};
  const rec: Record<string, unknown> = { ...err };
  const response = typeof rec.response === "object" && rec.response !== null ? { ...rec.response } : {};
  const responseData = "data" in response && typeof response.data === "object" && response.data !== null ? { ...response.data } : {};
  const pick = (...vals: unknown[]) => vals.find((v) => typeof v === "string");
  const rawStatus = [rec.status, rec.statusCode, "status" in response ? response.status : undefined].find((v) => typeof v === "number");
  const title = pick(rec.title, "title" in responseData ? responseData.title : undefined);
  const detail = pick(rec.detail, "detail" in responseData ? responseData.detail : undefined);
  const message = err instanceof Error ? err.message : pick(rec.message);
  return {
    status: typeof rawStatus === "number" ? rawStatus : undefined,
    title: typeof title === "string" ? title : undefined,
    detail: typeof detail === "string" ? detail : undefined,
    message: typeof message === "string" ? message : undefined,
  };
}

/** The error and its `cause` chain (bounded), outermost first. */
function chain(err: unknown): unknown[] {
  const out: unknown[] = [];
  let cur: unknown = err;
  while (cur != null && out.length < 5) {
    out.push(cur);
    cur = typeof cur === "object" && "cause" in cur ? cur.cause : undefined;
  }
  return out;
}

const EXHAUSTED = /RESOURCE_EXHAUSTED/;

/** Classify one failed `createInstance` (see the module doc). The engine's backpressure signals mirror
 *  the SDK's own: 429; 503 titled `RESOURCE_EXHAUSTED`; a 500 whose title/detail names
 *  `RESOURCE_EXHAUSTED` (the disk-pressure refusal). Any other 4xx except 408/409 is a definite refusal;
 *  everything else is ambiguous (fail closed). */
export function classifyCreateFailure(err: unknown): CreateFailureKind {
  for (const e of chain(err)) {
    const { status, title, detail } = fieldsOf(e);
    if (status === undefined) continue;
    if (status === 429) return "refused-backpressure";
    if ((status === 503 || status === 500) && (EXHAUSTED.test(title ?? "") || EXHAUSTED.test(detail ?? ""))) return "refused-backpressure";
    if (status >= 400 && status < 500 && status !== 408 && status !== 409) return "refused";
    return "ambiguous";
  }
  return "ambiguous";
}

/** The engine's status and problem detail of a failed create, for the log (issue #1963). */
export function describeCreateFailure(err: unknown): string {
  const parts: string[] = [];
  for (const e of chain(err)) {
    const { status, title, detail, message } = fieldsOf(e);
    const bits = [status !== undefined ? `status=${status}` : null, title ? `title=${title}` : null, detail ? `detail=${detail}` : null, message ? `message=${message}` : null].filter((b) => b !== null);
    if (bits.length > 0) parts.push(bits.join(" "));
  }
  return parts.length > 0 ? parts.join(" <- ") : String(err);
}

/** The engine refused a create for backpressure or disk pressure: nothing was created. Carries
 *  `backoffMs`, so a job handler that rethrows it is failed with back-off WITHOUT spending a retry. */
export class EngineBackpressureError extends Error {
  readonly backoffMs: number;
  constructor(what: string, options?: { cause?: unknown; backoffMs?: number }) {
    super(`${what}: the engine refused the create under backpressure/disk pressure; retrying later (${describeCreateFailure(options?.cause)})`, options);
    this.name = "EngineBackpressureError";
    this.backoffMs = options?.backoffMs ?? ENGINE_BACKPRESSURE_BACKOFF_MS;
  }
}

/** A fresh unique create tag, seeded as a process variable on the instance it names. */
export function newCreateTag(): string {
  return crypto.randomUUID();
}

/** Where to look for a create: the instances of one process definition, started on or after
 *  `startedAfterMs` — or, with no timestamp (a legacy intent), every ACTIVE one. `startedBeforeMs`, the
 *  latest the create can have committed, keeps later instances out of the bounded walk. */
export interface CreatedInstanceScope {
  readonly processDefinitionId: string;
  readonly startedAfterMs: number | null;
  readonly startedBeforeMs?: number;
}

/** The keys of every instance in `scope` seeded with `name = tag` (issue #1963). `undefined` = cannot
 *  tell (a truncated or non-advancing walk): never read it as absence. A failed engine read throws.
 *
 *  Bounded by design: a variable search filtered on `value` with no `processInstanceKey` scans the
 *  whole variable store on the engine and can stall reads for minutes. So this walks the candidate
 *  INSTANCES (by definition and start date / state), then reads the one variable per instance by
 *  `processInstanceKey` + `name` and compares the value here. */
export async function findTaggedInstances(
  engine: Pick<EngineClient, "searchProcessInstancesPage" | "searchVariables">,
  scope: CreatedInstanceScope,
  name: string,
  tag: string,
): Promise<string[] | undefined> {
  const before = scope.startedBeforeMs === undefined ? {} : { $lte: new Date(scope.startedBeforeMs + CREATE_TAG_START_SLACK_MS).toISOString() };
  const filter =
    scope.startedAfterMs === null
      ? { processDefinitionId: scope.processDefinitionId, state: "ACTIVE" as const }
      : { processDefinitionId: scope.processDefinitionId, startDate: { $gte: new Date(scope.startedAfterMs - CREATE_TAG_START_SLACK_MS).toISOString(), ...before } };
  const candidates: string[] = [];
  let after: string | undefined;
  let total = 0;
  for (let pageNo = 0; ; pageNo++) {
    if (pageNo >= INSTANCE_PAGE_MAX) return undefined;
    const res = await engine.searchProcessInstancesPage({ filter, page: after === undefined ? { limit: INSTANCE_PAGE_SIZE } : { limit: INSTANCE_PAGE_SIZE, after } });
    for (const s of res.items) if (s.processDefinitionId === undefined || s.processDefinitionId === scope.processDefinitionId) candidates.push(String(s.processInstanceKey));
    total = Math.max(total, res.page.totalItems);
    const next = res.page.endCursor ?? undefined;
    const more = res.page.hasMoreTotalItems || candidates.length < total;
    if (res.items.length === 0 || !more) break;
    if (next === undefined || next === after) return undefined; // cannot page on: truncated
    after = next;
  }
  if (candidates.length < total) return undefined;
  const value = JSON.stringify(tag);
  const found: string[] = [];
  for (const key of new Set(candidates)) {
    const rows = await engine.searchVariables({ processInstanceKey: key, scopeKey: key, name });
    const row = rows.find((r) => r.name === name && String(r.processInstanceKey) === key);
    if (row === undefined) continue;
    if (row.isTruncated) return undefined;
    if (row.value === value) found.push(key);
  }
  return found;
}
