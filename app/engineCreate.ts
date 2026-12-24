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

/** A page this full cannot prove absence (the value-narrowed search should never get near it). */
const SEARCH_PAGE_CAP = 100;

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

/** The keys of every instance seeded with `name = tag`. `undefined` = cannot tell (a full page). */
export async function findTaggedInstances(
  engine: Pick<EngineClient, "searchVariables">,
  name: string,
  tag: string,
): Promise<string[] | undefined> {
  const value = JSON.stringify(tag);
  const rows = await engine.searchVariables({ name, value });
  if (rows.length >= SEARCH_PAGE_CAP) return undefined;
  return [...new Set(rows.filter((r) => r.name === name && r.value === value).map((r) => String(r.processInstanceKey)))];
}
