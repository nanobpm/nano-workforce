// The ONE resolver for a run's escalation-steward opt-in (issue #889) and its project-level default
// (issue #1357).
//
// A start door that receives `autoResolveEscalations` explicitly (true OR false) uses that value; a door
// that does not falls back to the env default `NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT` (false unless set
// to `true`). An explicit `false` therefore still opts out when the default is on. The resolved value
// and its `source` (`explicit` | `default`) are seeded on the instance (`autoResolveEscalations` +
// `autoResolveEscalationsSource`) so the effective-settings echo derives both from the seed, like
// `agentSla.source`.

import type { DataLayer } from "@nanobpm/urban";
import { readEnvOr } from "./contracts.ts";

/** Where a run's effective `autoResolveEscalations` came from. */
export type AutoResolveEscalationsSource = "explicit" | "default";

export interface ResolvedAutoResolveEscalations {
  value: boolean;
  source: AutoResolveEscalationsSource;
}

/** The project-level default (`NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT`): true only for `true`/`1`/`yes`/`on`
 * (case-insensitive); anything else — unset, blank, malformed — is false (fail closed: opt-in stays opt-in). */
export function autoResolveEscalationsDefault(env: Record<string, string | undefined> = process.env): boolean {
  const raw = readEnvOr("NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT", "false", env).toLowerCase();
  return raw === "true" || raw === "1" || raw === "yes" || raw === "on";
}

/** Parse the repository-scoped defaults (`NANO_AUTO_RESOLVE_ESCALATIONS_REPOS`, issue #1703): a comma /
 * whitespace separated list of `owner/repo` (on) or `owner/repo=<bool>` entries, keyed lower-case. A
 * malformed entry is ignored; a malformed value reads as false (fail closed). Empty ⇒ no repository default. */
export function repositoryAutoResolveDefaults(env: Record<string, string | undefined> = process.env): Map<string, boolean> {
  const out = new Map<string, boolean>();
  const raw = readEnvOr("NANO_AUTO_RESOLVE_ESCALATIONS_REPOS", "", env);
  for (const entry of raw.split(/[\s,]+/)) {
    if (entry === "") continue;
    const eq = entry.indexOf("=");
    const repo = (eq < 0 ? entry : entry.slice(0, eq)).trim().toLowerCase();
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) continue;
    const v = eq < 0 ? "true" : entry.slice(eq + 1).trim().toLowerCase();
    out.set(repo, v === "true" || v === "1" || v === "yes" || v === "on");
  }
  return out;
}

/** `owner/repo` (lower-case) from a slug or a GitHub repository URL (`https://github.com/o/r(.git)(/)`); null otherwise. */
export function normaliseRepo(repo: string | null | undefined): string | null {
  if (typeof repo !== "string") return null;
  const slug = repo.trim().replace(/^https:\/\/(www\.)?github\.com\//i, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  return /^[\w.-]+\/[\w.-]+$/.test(slug) ? slug.toLowerCase() : null;
}

/** The default that applies to `repo` (issue #1703): its repository-scoped entry when one is configured,
 * else the project default. Precedence: explicit run choice > repository default > project default. */
export function autoResolveEscalationsDefaultFor(
  repo: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const key = normaliseRepo(repo);
  const scoped = key !== null ? repositoryAutoResolveDefaults(env).get(key) : undefined;
  return scoped ?? autoResolveEscalationsDefault(env);
}

/** Resolve the effective opt-in: an explicit boolean wins; `undefined`/`null` takes the default for `repo`
 * (its repository-scoped default, else the project default — issue #1703). Either default is still
 * `source: "default"`, so a later explicit choice (and an explicit opt-out) keeps winning. */
export function resolveAutoResolveEscalations(
  explicit: boolean | null | undefined,
  env: Record<string, string | undefined> = process.env,
  repo?: string | null,
): ResolvedAutoResolveEscalations {
  if (typeof explicit === "boolean") return { value: explicit, source: "explicit" };
  return { value: autoResolveEscalationsDefaultFor(repo, env), source: "default" };
}

/** Retry/re-seed provenance rule (PR #1371 steward review): a re-dispatch onto a subject that already
 * carries a RECORDED explicit choice must never re-default it. When the incoming request omits the field
 * (`source: "default"`) and the subject's persisted provenance is `explicit`, the prior explicit value is
 * carried forward (still `explicit`), so an operator's opt-out survives any number of retries. An explicit
 * incoming value always wins; a subject with no prior row resolves as a fresh submit. */
export function inheritExplicitAutoResolveEscalations(
  incoming: ResolvedAutoResolveEscalations,
  prior: { flag: number | null | undefined; source: AutoResolveEscalationsSource } | null,
): ResolvedAutoResolveEscalations {
  if (incoming.source === "explicit" || prior === null || prior.source !== "explicit") return incoming;
  return { value: prior.flag === 1, source: "explicit" };
}

/** Read the tri-state `autoResolveEscalations` field off a start-door request body: the boolean when the
 * caller supplied one, else `undefined` (absent or non-boolean ⇒ "not passed", so the default applies). */
export function explicitAutoResolveEscalations(body: unknown): boolean | undefined {
  if (typeof body !== "object" || body === null || !("autoResolveEscalations" in body)) return undefined;
  const v: unknown = body.autoResolveEscalations;
  return typeof v === "boolean" ? v : undefined;
}

/** The ONE adoption rule (issue #1357), shared by every door that re-submits onto an existing subject (a live
 * PR loop, a live feature run, a staged epic): resolve the request exactly like a fresh submit (explicit wins,
 * absent ⇒ project default) and widen the existing flag 0→1 when that resolves on. Monotonic — never clears.
 * A DEFAULT-derived opt-in never overrides an existing EXPLICIT opt-out (`currentSource: "explicit"`), so an
 * operator's explicit `false` survives a resubmission that omits the field. */
export function adoptsAutoResolveEscalations(
  incoming: ResolvedAutoResolveEscalations,
  current: { flag: number | null | undefined; source?: AutoResolveEscalationsSource | null },
): boolean {
  if (!incoming.value || current.flag === 1) return false;
  if (incoming.source === "default" && current.source === "explicit") return false;
  return true;
}

/** Provenance promotion (PR #1371 review): an EXPLICIT request whose value EQUALS the subject's current
 * flag changes nothing about the flag (so {@link adoptsAutoResolveEscalations} is false) but must still
 * record `explicit` provenance over a `default` one — otherwise a staged/live `default` row stays
 * `default` after an explicit `false` (or explicit `true` on a default-on subject) and a later
 * omitted-field retry under a changed project default overrides the operator's choice. Independent of
 * flag widening; never applies to a value that differs (a narrowing is not performed, so its
 * provenance must not be claimed). */
export function promotesAutoResolveEscalationsSource(
  incoming: ResolvedAutoResolveEscalations,
  current: { flag: number | null | undefined; source?: AutoResolveEscalationsSource | null },
): boolean {
  return incoming.source === "explicit" && current.source === "default" && incoming.value === (current.flag === 1);
}

/** The subject a persisted source belongs to: a live PR loop (`pr:<prKey>`) or feature run
 * (`feature:<featureKey>`). Staged epics keep theirs on `admitted_epics` (migration 179). */
export type AutoResolveSubjectKey = `pr:${string}` | `feature:${string}`;

/** Persist where a live subject's `auto_resolve_escalations` came from (migration 180, PR #1371 review),
 * so a later resubmission that omits the field can tell an operator's explicit opt-out from a default-off
 * run. Written at every fresh submit/reopen and on adoption; upsert. */
interface AutoResolveEscalationsSourceRow {
  subject_key: string;
  source: string;
  updated_at: string;
}

const sourcesTable = (data: DataLayer) =>
  data.table<AutoResolveEscalationsSourceRow>("auto_resolve_escalations_sources", "subject_key");

export async function recordAutoResolveEscalationsSource(
  data: DataLayer,
  subject: AutoResolveSubjectKey,
  source: AutoResolveEscalationsSource,
): Promise<void> {
  const table = sourcesTable(data);
  const updated_at = new Date().toISOString();
  if (await table.get(subject)) await table.update(subject, { source, updated_at });
  else await table.insert({ subject_key: subject, source, updated_at });
}

/** The persisted source for a live subject. A subject with no recorded source (a run started before
 * migration 180) reads as `explicit` — fail closed: its origin is unknown, so a DEFAULT-derived
 * resubmission must never widen it over what may have been an operator's explicit opt-out. */
export async function readAutoResolveEscalationsSource(
  data: DataLayer,
  subject: AutoResolveSubjectKey,
): Promise<AutoResolveEscalationsSource> {
  const row = await sourcesTable(data).get(subject);
  return row?.source === "default" ? "default" : "explicit";
}
