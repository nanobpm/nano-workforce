// Opt-in activation guidance (issue #1562, part of #1551): a default-off experiment that appends a
// bounded, trusted, repository-specific cost note to an agent node's activation prompt.
//
// Rules (all enforced here, the ONE canonical implementation):
// - OFF by default (`NANO_COMPUTE_GUIDANCE`). Disabled, unavailable, stale or otherwise suppressed
//   guidance FAILS OPEN: the activation prompt is byte-for-byte unchanged.
// - Cohort assignment is stable per DELIVERY: derived from the run key alone (a hash), so a retry, a
//   re-dispatch or a relaunch of the same run always lands in the same control/treatment arm.
// - The text is one fixed template filled ONLY with allowlisted classifier labels and finite numbers
//   (measured median CPU and sample counts) re-validated here — never a stored string, raw command,
//   transcript or tool output. It is bounded in comparisons and characters.
// - It encourages targeted checks during development ONLY and explicitly retains every required
//   acceptance check. It imposes no command limit and changes no tool, toolchain, admission, required
//   check or merge criterion.
// - It is computed once per delivery at dispatch from the local projection (no network call, and
//   nothing per command).

import { createHash } from "node:crypto";
import type { SqliteDb } from "@nanobpm/urban";
import { COMMAND_FAMILIES, COMMAND_KINDS, COMMAND_SCOPES } from "./commandClassifier.ts";
import { type ComputeGuidance, computeGuidance, GUIDANCE_CAVEAT, PROFILE_VERSION } from "./computeGuidance.ts";
import { readEnv } from "./contracts.ts";

/** The guidance template version recorded with every exposure (bump on any template change). */
export const ACTIVATION_GUIDANCE_VERSION = `activation.v1+profile.v${PROFILE_VERSION}`;
/** Hard bounds on the appended text. */
export const MAX_GUIDANCE_COMPARISONS = 3;
export const MAX_GUIDANCE_CHARS = 1500;

export type GuidanceCohort = "control" | "treatment";
/** Why guidance was NOT shown (null when it was). */
export type GuidanceReason =
  | "control"
  | "no-repository"
  | "unavailable"
  | "no-comparisons"
  | "over-bound"
  | "collection-never-ran"
  | "collection-incomplete"
  | "collection-lagging"
  | "stale"
  | "no-observations"
  | "sparse"
  | "incomparable";

export interface ActivationGuidanceDecision {
  cohort: GuidanceCohort;
  version: string;
  seeded: boolean;
  reason: GuidanceReason | null;
  /** The text to append ("" unless seeded). */
  text: string;
}

/** `NANO_COMPUTE_GUIDANCE=on` (or `true`/`1`) enables the experiment; anything else leaves it OFF. */
export function activationGuidanceEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = readEnv("NANO_COMPUTE_GUIDANCE", env)?.toLowerCase();
  return v === "on" || v === "true" || v === "1";
}

/** Stable delivery-level cohort: a pure function of the run key. */
export function guidanceCohort(runKey: string): GuidanceCohort {
  const first = createHash("sha256").update(`compute-guidance:${runKey}`).digest()[0] ?? 0;
  return first % 2 === 0 ? "control" : "treatment";
}

const FAMILIES: ReadonlySet<string> = new Set(COMMAND_FAMILIES);
const KINDS: ReadonlySet<string> = new Set(COMMAND_KINDS);
const SCOPES: ReadonlySet<string> = new Set(COMMAND_SCOPES);
const num = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const fmt = (n: number) => n.toFixed(n < 10 ? 2 : 1);

/** Render the bounded template from a profile, or null when nothing trustworthy can be said. Every
 * interpolated value is re-validated against the classifier allowlists or as a finite number; a
 * comparison carrying anything else is dropped. The profile's own `text` field is never used. */
export function renderActivationGuidance(profile: ComputeGuidance): string | null {
  const samples = new Map(profile.groups.map((g) => [`${g.family}\u0000${g.kind}\u0000${g.scope}`, g.measured]));
  const lines: string[] = [];
  for (const c of profile.comparisons) {
    if (lines.length >= MAX_GUIDANCE_COMPARISONS) break;
    if (!FAMILIES.has(c.family) || !KINDS.has(c.kind) || !SCOPES.has(c.cheaperScope) || !SCOPES.has(c.costlierScope)) continue;
    const nCheap = samples.get(`${c.family}\u0000${c.kind}\u0000${c.cheaperScope}`);
    const nDear = samples.get(`${c.family}\u0000${c.kind}\u0000${c.costlierScope}`);
    if (!num(c.cheaperMedianCpuSeconds) || !num(c.costlierMedianCpuSeconds) || !num(nCheap) || !num(nDear)) continue;
    lines.push(
      `- ${c.family} ${c.kind}: ${c.costlierScope} scope median ${fmt(c.costlierMedianCpuSeconds)} CPU s/command (n=${nDear}) vs ${c.cheaperScope} scope ${fmt(c.cheaperMedianCpuSeconds)} CPU s (n=${nCheap}).`,
    );
  }
  if (lines.length === 0) return null;
  return [
    "",
    "---",
    "",
    "## Measured command cost in this repository (advisory)",
    "",
    `Recent measured cost of foreground commands here (last ${profile.window.days} days):`,
    ...lines,
    "",
    "While iterating, prefer a targeted check over a broader one where it covers your change.",
    "This changes NO requirement: before you complete, you MUST still run every required acceptance check (CI gates and the repository's documented checks) exactly as instructed. It imposes no command limit and changes no tool.",
    GUIDANCE_CAVEAT,
    "",
  ].join("\n");
}

/** Decide one node's activation guidance. Total and side-effect free; `profile` is a thunk so the
 * control arm never reads the projection, and any read failure fails open as `unavailable`. */
export function decideActivationGuidance(input: { runKey: string; repo: string | null; profile: (repo: string) => ComputeGuidance }): ActivationGuidanceDecision {
  const cohort = guidanceCohort(input.runKey);
  const none = (reason: GuidanceReason): ActivationGuidanceDecision => ({ cohort, version: ACTIVATION_GUIDANCE_VERSION, seeded: false, reason, text: "" });
  if (cohort === "control") return none("control");
  if (!input.repo) return none("no-repository");
  let profile: ComputeGuidance;
  try {
    profile = input.profile(input.repo);
  } catch {
    return none("unavailable");
  }
  if (profile.suppressed !== null) return none(profile.suppressed);
  const text = renderActivationGuidance(profile);
  if (text === null) return none("no-comparisons");
  if (text.length > MAX_GUIDANCE_CHARS) return none("over-bound");
  return { cohort, version: ACTIVATION_GUIDANCE_VERSION, seeded: true, reason: null, text };
}

export interface GuidanceExposure extends ActivationGuidanceDecision {
  nodeId: string;
  repo: string | null;
  /** The compiled BPMN element (`n0`) whose job type is `<type>@<element>_task`; absent when unknown. */
  element?: string;
}

/** Record the launched instance's exposures — one row per (process instance, agent node). A same-key
 * relaunch starts a new instance, so it adds its own rows and never overwrites an earlier launch's
 * seed decision; re-recording the same instance is idempotent. */
export function recordGuidanceExposures(db: SqliteDb, runKey: string, processInstanceKey: string, exposures: readonly GuidanceExposure[], nowMs: number): void {
  const at = new Date(nowMs).toISOString();
  for (const e of exposures) {
    db.run(
      `INSERT INTO compute_guidance_exposures (run_key, process_instance_key, node_id, element_id, repo, cohort, guidance_version, seeded, reason, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (process_instance_key, node_id) DO UPDATE SET element_id = excluded.element_id, repo = excluded.repo, cohort = excluded.cohort,
         guidance_version = excluded.guidance_version, seeded = excluded.seeded, reason = excluded.reason, recorded_at = excluded.recorded_at`,
      [runKey, processInstanceKey, e.nodeId, e.element ?? null, e.repo, e.cohort, e.version, e.seeded ? 1 : 0, e.reason, at],
    );
  }
}

/** Record a run's guidance ASSIGNMENT evidence (PR #1685 review), written before launch and
 * independently of launch success and exposure recording. `guidanceEnabled = false` is the only
 * evidence that lets a run with no exposure rows count as baseline in the evaluation report. A
 * same-key relaunch whose flag DIFFERS from the recorded one marks the run mixed (`guidance_enabled = 2`)
 * permanently, so attempts spanning enabled and disabled dispatches are never classified as one arm. */
export function recordGuidanceAssignment(db: SqliteDb, runKey: string, guidanceEnabled: boolean, nowMs: number): void {
  db.run(
    `INSERT INTO compute_guidance_assignments (run_key, guidance_enabled, recorded_at) VALUES (?, ?, ?)
     ON CONFLICT (run_key) DO UPDATE SET guidance_enabled = CASE WHEN compute_guidance_assignments.guidance_enabled = excluded.guidance_enabled THEN excluded.guidance_enabled ELSE 2 END, recorded_at = excluded.recorded_at`,
    [runKey, guidanceEnabled ? 1 : 0, new Date(nowMs).toISOString()],
  );
}

/** The dispatcher's per-node guidance source: null when disabled (activation unchanged, nothing
 * recorded). Profiles are read at most once per repository per delivery. */
export function activationGuidanceSource(db: SqliteDb, runKey: string, nowMs: number, env: Record<string, string | undefined> = process.env): ((nodeId: string, repo: string | null) => GuidanceExposure) | null {
  if (!activationGuidanceEnabled(env)) return null;
  // Cache failures too: a projection that throws once is not re-queried for every later node of the
  // same repository, so the once-per-repository bound holds when the profile is unavailable.
  const cache = new Map<string, { ok: true; value: ComputeGuidance } | { ok: false; error: unknown }>();
  const profile = (repo: string): ComputeGuidance => {
    const key = repo.toLowerCase();
    let hit = cache.get(key);
    if (!hit) {
      try {
        hit = { ok: true, value: computeGuidance(db, { repo, nowMs }) };
      } catch (error) {
        hit = { ok: false, error };
      }
      cache.set(key, hit);
    }
    if (!hit.ok) throw hit.error;
    return hit.value;
  };
  return (nodeId, repo) => ({ nodeId, repo, ...decideActivationGuidance({ runKey, repo, profile }) });
}
