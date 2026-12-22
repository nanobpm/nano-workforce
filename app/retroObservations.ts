// Retro feed-forward (issue #85): parse + persist the `senior:retro` agent's optional
// `processObservations[]` — typed within-epic process HYPOTHESES for the ProcessOS domain-signal
// plane. Emitted in the plane's generic vocabulary (closed `Role` enum + generic `Scope`), never an
// app `kind`, and every observation is stamped `origin: "agent-retro"` so the plane treats it as an
// unmeasured prior, never measured evidence. Additive and absent-safe: absent / malformed input
// yields no observations and the retro records exactly as before.
//
// Registered as the `ProcessObservation` type contract in app/contracts.ts (issue #1485): reuse this
// shape and `PROCESS_ROLES` rather than declaring a synonym.
import type { DataLayer } from "@nanobpm/urban";
import { isUniqueViolation } from "./blackboard.ts";

/** ProcessOS D1's closed `Role` vocabulary. */
export const PROCESS_ROLES = ["knowledge", "claim", "constraint", "defect", "handoff", "decision", "note"] as const;
export type ProcessRole = (typeof PROCESS_ROLES)[number];

/** The load-bearing provenance marker: an agent-nominated hypothesis, not measured evidence. */
export const RETRO_OBSERVATION_ORIGIN = "agent-retro";

export type ScopeValue = string | number | boolean;

export interface ProcessObservation {
  observation: string;
  role: ProcessRole;
  classHint: string | null;
  scope: Record<string, ScopeValue>;
  evidence: string[];
  candidateAction: string | null;
  confidence: number | null;
  origin: typeof RETRO_OBSERVATION_ORIGIN;
}

/** Bound the feed so a runaway agent result can't flood the plane. */
export const MAX_OBSERVATIONS = 50;

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isRole(v: string): v is ProcessRole {
  return PROCESS_ROLES.some((r) => r === v);
}

/** Map a free role/class hint onto the closed Role enum. Unknown → `note` (the generic catch-all),
 * so a loosely-shaped observation is still preserved rather than dropped. */
export function mapRole(role: unknown, classHint?: string | null): ProcessRole {
  const r = str(role)?.toLowerCase();
  if (r && isRole(r)) return r;
  const hint = `${r ?? ""} ${classHint ?? ""}`.toLowerCase();
  if (/defect|bug|regression|failure/.test(hint)) return "defect";
  if (/constraint|contention|conflict|collision/.test(hint)) return "constraint";
  if (/handoff|hand-off/.test(hint)) return "handoff";
  if (/decision|decompos|plan/.test(hint)) return "decision";
  if (/knowledge|learning|gotcha/.test(hint)) return "knowledge";
  return "note";
}

function scopeOf(v: unknown): Record<string, ScopeValue> {
  if (!isRecord(v)) return {};
  const out: Record<string, ScopeValue> = {};
  for (const [k, val] of Object.entries(v)) {
    if (typeof val === "string" || typeof val === "boolean" || (typeof val === "number" && Number.isFinite(val))) {
      out[k] = val;
    }
  }
  return out;
}

function evidenceOf(v: unknown): string[] {
  if (typeof v === "string") return str(v) ? [v.trim()] : [];
  if (!Array.isArray(v)) return [];
  return v.flatMap((e) => {
    if (typeof e === "string") return str(e) ? [e.trim()] : [];
    if (isRecord(e)) return [JSON.stringify(e)];
    return [];
  });
}

function confidenceOf(v: unknown): number | null {
  const n = typeof v === "string" ? (v.trim() === "" ? null : Number(v)) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) return null;
  return Math.min(1, Math.max(0, n));
}

/** Parse the agent's `processObservations` result value. Accepts an array or a JSON string of one;
 * anything else (absent, malformed) yields `[]`. Items without an `observation` text are dropped. */
export function parseProcessObservations(raw: unknown): ProcessObservation[] {
  let v: unknown = raw;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(v)) return [];
  const out: ProcessObservation[] = [];
  for (const item of v) {
    if (!isRecord(item)) continue;
    const observation = str(item.observation);
    if (!observation) continue;
    const classHint = str(item.classHint);
    out.push({
      observation,
      role: mapRole(item.role, classHint),
      classHint,
      scope: scopeOf(item.scope),
      evidence: evidenceOf(item.evidence),
      candidateAction: str(item.candidateAction),
      confidence: confidenceOf(item.confidence),
      // Always stamped by us — an agent cannot claim another origin (e.g. "measured").
      origin: RETRO_OBSERVATION_ORIGIN,
    });
    if (out.length >= MAX_OBSERVATIONS) break;
  }
  return out;
}

const obsTbl = (data: DataLayer) =>
  data.table<{ observation_key: string } & Record<string, unknown>>("plan_retro_observations", "observation_key");

/** Persist a plan's observations idempotently (keyed `<planKey>#<idx>`; a job retry overwrites in
 * place and drops stale higher-index rows). No observations → no writes beyond clearing stale rows. */
export async function recordRetroObservations(
  data: DataLayer,
  planKey: string,
  observations: readonly ProcessObservation[],
): Promise<void> {
  const ts = new Date().toISOString();
  const existing = await obsTbl(data).find({ plan_key: planKey });
  for (const [idx, o] of observations.entries()) {
    const key = `${planKey}#${idx}`;
    const fields = {
      plan_key: planKey,
      idx,
      observation: o.observation,
      role: o.role,
      class_hint: o.classHint,
      scope_json: JSON.stringify(o.scope),
      evidence_json: JSON.stringify(o.evidence),
      candidate_action: o.candidateAction,
      confidence: o.confidence,
      origin: o.origin,
    };
    // Insert-first, falling back to update only on a verified UNIQUE/PK violation (mirrors
    // `recordRetro`): a find-then-insert races when two deliveries for one plan overlap (both see
    // no row; one insert wins, the other must update, not fail). Any other failure propagates.
    try {
      await obsTbl(data).insert({ observation_key: key, created_at: ts, ...fields });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      await obsTbl(data).update(key, fields);
    }
  }
  for (const r of existing) {
    if (typeof r.idx === "number" && r.idx >= observations.length) await obsTbl(data).delete(r.observation_key);
  }
}
