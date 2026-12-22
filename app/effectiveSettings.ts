// The run's EFFECTIVE settings, echoed by every start door (issue #1059).
//
// To check that a start took the settings it asked for, a caller used to run an engine variable
// search and parse JSON-encoded values — and merge intent was split across `autoMerge` and
// `convergeOnly` depending on the run kind. Every start door now returns `effective` (+ `warnings[]`)
// instead.
//
// ONE canonical derivation, and it reads the SEEDED VARIABLE MAP itself — the exact object handed to
// `engine.createInstance` — so the echo cannot drift from what the instance actually carries
// (AGENTS.md "derivation over duplication"). A setting the run kind does not seed is `null`, never a
// guessed default.

import { redactProbeTargetForDisplay } from "./deliveryGraphCompiler.ts";
import { handleOfIssueStateCommand } from "./featureReadiness.ts";
import type { AdoptionReport, AdoptionSnapshot } from "./prSubmit.ts";

/** The effective settings of a started run, as seeded on its engine instance. */
export interface EffectiveSettings {
  /** Whether the run converges its PR (feature runs). `null` when the run kind does not seed it. */
  converge: boolean | null;
  /** The canonical positive merge intent. `null` when the run kind does not seed it. */
  autoMerge: boolean | null;
  /** The legacy inverse of `autoMerge` (convergence loops). `null` when not seeded. */
  convergeOnly: boolean | null;
  /** The convergence round budget (convergence loops). `null` when not seeded. */
  maxRounds: number | null;
  /** Adoption only (issue #1125): where `maxRounds` came from — explicit row value, a legacy run's
   *  seeded engine variable, or the default budget for a legacy run with neither. */
  maxRoundsSource?: "explicit" | "legacy-engine" | "legacy-default" | "unknown";
  /** Adoption only: why the budget is unknown (the failed engine read), when `maxRoundsSource` is `"unknown"`. */
  maxRoundsError?: string;
  /** The readiness-gate targets the run parks on before implementing; `null` when ungated. Each target is
   * REDACTED for display by the canonical {@link redactProbeTargetForDisplay} policy (a `command` probe
   * shows `<redacted>`, an `http` URL has its credentials stripped) — the raw target lives only in the
   * execution seed, never in this public echo. */
  blockedOn: string[] | null;
  /** The readiness gate's timing (issue #1375): the seeded `probeTimeout` bound before the gate escalates
   * and the `probePollEvery` re-probe cadence. `null` when the run is ungated. */
  readiness: { timeout: string; pollEvery: string | null } | null;
  /** Steward auto-resolution opt-in. */
  autoResolveEscalations: boolean;
  /** Where the opt-in came from (issue #1357): `explicit` (the start passed it) or `default`
   * (`NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT`). `null` when the run kind does not seed it. */
  autoResolveEscalationsSource: "explicit" | "default" | null;
  /** Whether operator custom instructions were seeded, and their (trimmed) length — not the text. */
  customInstructions: { present: boolean; length: number };
  /** The base branch the run targets. `null` when not seeded. */
  baseBranch: string | null;
  /** The run's agent SLA (issue #1160) and where it came from (`explicit` | `label:<name>` | `default`).
   * `null` when the run kind does not seed one. */
  agentSla: { timeout: string; source: string } | null;
  /** The implement (`senior:feature`) job's own SLA (issue #1336), seeded as `implementAgentSlaTimeout`
   * beside the global `agentSla` (which still bounds convergence/merge). `null` when not seeded. */
  implementAgentSla: { timeout: string; source: string } | null;
}

const slaOf = (timeout: unknown, source: unknown): { timeout: string; source: string } | null =>
  typeof timeout === "string" && timeout !== ""
    ? { timeout, source: typeof source === "string" ? source : "default" }
    : null;

const boolOrNull = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);

/** The ONE display rule for readiness probes: each target redacted via `redactProbeTargetForDisplay`;
 *  no other probe field passes through. Shared by the start door and `GET /run`. */
export function blockedOnOf(probes: unknown): string[] | null {
  if (!Array.isArray(probes) || probes.length === 0) return null;
  const targets: string[] = [];
  for (const p of probes) {
    if (typeof p !== "object" || p === null) continue;
    const kind: unknown = Reflect.get(p, "kind");
    const target: unknown = Reflect.get(p, "target");
    if (typeof target !== "string" || target === "") continue;
    // A desugared `blockedOn` handle (`issueStateCommand`) displays as the
    // handle it waits on — its shape is slug/number-constrained, so it carries no secret (issue #1147).
    const handle = typeof kind === "string" && kind.trim() === "command" ? handleOfIssueStateCommand(target) : null;
    if (handle) {
      targets.push(handle);
      continue;
    }
    // Fail closed: a probe without a string kind cannot be classified, so its target is redacted.
    targets.push(typeof kind === "string" ? redactProbeTargetForDisplay({ kind, target }) : "<redacted>");
  }
  return targets;
}

/** The ONE display rule for the readiness gate's timing (issue #1375), read off the seeded variables. */
export function readinessOf(seeded: Readonly<Record<string, unknown>>): EffectiveSettings["readiness"] {
  const timeout = seeded.probeTimeout;
  if (typeof timeout !== "string" || timeout.trim() === "") return null;
  const every = seeded.probePollEvery;
  return { timeout, pollEvery: typeof every === "string" && every.trim() !== "" ? every : null };
}

/** Derive the effective settings from the variable map seeded on the instance. */
export function deriveEffectiveSettings(seeded: Readonly<Record<string, unknown>>): EffectiveSettings {
  const ci = seeded.customInstructions;
  const text = typeof ci === "string" ? ci : "";
  const base = seeded.baseBranch;
  const maxRounds = seeded.maxRounds;
  return {
    converge: boolOrNull(seeded.converge),
    autoMerge: boolOrNull(seeded.autoMerge),
    convergeOnly: boolOrNull(seeded.convergeOnly),
    maxRounds: typeof maxRounds === "number" ? maxRounds : null,
    blockedOn: blockedOnOf(seeded.readinessProbes),
    readiness: readinessOf(seeded),
    autoResolveEscalations: seeded.autoResolveEscalations === true,
    autoResolveEscalationsSource:
      seeded.autoResolveEscalationsSource === "explicit" || seeded.autoResolveEscalationsSource === "default"
        ? seeded.autoResolveEscalationsSource
        : null,
    customInstructions: { present: text !== "", length: text.length },
    baseBranch: typeof base === "string" && base !== "" ? base : null,
    agentSla: slaOf(seeded.agentSlaTimeout, seeded.agentSlaSource),
    implementAgentSla: slaOf(seeded.implementAgentSlaTimeout, seeded.implementAgentSlaSource),
  };
}

/** The warning for a short-circuited start: the request's settings were NOT applied. */
export const ALREADY_RUNNING_WARNING =
  "a run is already active for this target — the request's settings were NOT applied; the live run keeps its own";

/** The warning for a live feature run that ADOPTED an explicit escalation-steward opt-in (issue #1357):
 * the flag was switched on for the live run, every other requested setting was NOT applied. */
export const ADOPTED_FEATURE_AUTO_RESOLVE_WARNING =
  "a run is already active for this target — autoResolveEscalations=true was adopted onto the live run; the request's other settings were NOT applied (the live run keeps its own)";

/** The warning for an ADOPTED convergence loop: the live run keeps its own budget/instructions, but a
 * resubmission still reconciles a narrower merge policy, an escalation-steward opt-in, and new
 * dependencies onto it (`submitPrCritical`, app/service.ts), so "NOT applied" would be false there.
 *
 * Issue #1140: the warning names ONLY what THIS request actually asked for — the old static text
 * claimed `autoResolveEscalations=true` was reconciled on every adoption, so an operator who never
 * asked for it read it as having been switched on. */
export function adoptedConvergenceWarning(req: { autoMerge: boolean | undefined; autoResolveEscalations: boolean }): string {
  const applied: string[] = [];
  if (req.autoMerge === false) applied.push("autoMerge=false (merge intent withdrawn, including a loop already in its merge stage)");
  else if (req.autoMerge === true) applied.push("autoMerge=true (restores merge intent only on a loop already in its merge stage)");
  if (req.autoResolveEscalations) applied.push("autoResolveEscalations=true");
  applied.push("new dependsOn entries");
  return `a convergence loop is already active for this PR — it was adopted: ${applied.join(", ")} reconciled onto the live run; autoResolveEscalations is unchanged unless requested; maxRounds and customInstructions were NOT applied (the live run keeps its own)`;
}

/** What a caller asked an adoption to change — only the fields it actually SENT (issue #1125). */
export interface AdoptionRequest {
  autoMerge?: boolean;
  autoResolveEscalations?: boolean;
  maxRounds?: number;
  /** The raw `maxRounds` the caller sent, before clamping, when it differs from {@link maxRounds}
   *  (issue #1426): a clamped budget is reported, never silently folded into "unchanged". */
  maxRoundsRequested?: number;
  customInstructions?: string;
  dependsOn?: string[];
  /** The per-run auto-accept threshold the caller sent, with the live loop's value before it. */
  autoAcceptAfterRounds?: { from: number | null; to: number };
  /** The caller sent an explicit `agentSlaTimeout` — a live loop keeps its own SLA. */
  agentSlaTimeout?: string;
}

export interface ReconciledChange {
  field: string;
  from: unknown;
  to: unknown;
}
export interface IgnoredField {
  field: string;
  reason: string;
}
/** The structured adoption report: what took effect, what already matched, and what the live run
 *  refused. Derived from the row projection read back AFTER reconciliation — never a fixed string. */
export interface Reconciled {
  applied: ReconciledChange[];
  unchanged: string[];
  ignored: IgnoredField[];
}

/** Build the applied/unchanged/ignored split for an adopted convergence loop (issue #1125). */
export function reconcileAdoption(req: AdoptionRequest, report: AdoptionReport): Reconciled {
  const out: Reconciled = { applied: [], unchanged: [], ignored: [] };
  const { before, after } = report;
  const scalar = (field: string, want: unknown, from: unknown, to: unknown, reason: string) => {
    if (to !== want) out.ignored.push({ field, reason });
    else if (from === to) out.unchanged.push(field);
    else out.applied.push({ field, from, to });
  };
  if (req.autoMerge !== undefined && after.autoMerge == null) {
    out.ignored.push({
      field: "autoMerge",
      reason: "the live loop's merge intent is unknown (legacy row) — cancel and resubmit to set it",
    });
  } else if (req.autoMerge !== undefined) {
    scalar(
      "autoMerge",
      req.autoMerge,
      before.autoMerge,
      after.autoMerge,
      req.autoMerge
        ? "merge intent is fixed once set: a live loop can only be narrowed to review-only — cancel and resubmit to enable auto-merge"
        : "the loop has already converged into its merge stage, so it can no longer be narrowed to review-only — cancel it to stop the merge",
    );
  }
  if (req.autoResolveEscalations !== undefined) {
    scalar(
      "autoResolveEscalations",
      req.autoResolveEscalations,
      before.autoResolveEscalations,
      after.autoResolveEscalations,
      "the escalation-steward opt-in is monotonic: a live loop cannot be opted out — cancel and resubmit",
    );
  }
  if (req.maxRounds !== undefined && after.maxRoundsSource === "unknown") {
    // A failed read is never the default: the requested budget cannot be compared, so it is not
    // classified unchanged — it fails clearly with the error.
    out.ignored.push({
      field: "maxRounds",
      reason: `the live run's round budget could not be read: ${after.maxRoundsError ?? "unknown error"} — retry the request`,
    });
  } else if (req.maxRounds !== undefined && req.maxRoundsRequested !== undefined && req.maxRoundsRequested !== req.maxRounds) {
    out.ignored.push({
      field: "maxRounds",
      reason: `requested ${req.maxRoundsRequested} was clamped to ${req.maxRounds}; live run keeps its own round budget (${after.maxRounds})`,
    });
  } else if (req.maxRounds !== undefined) {
    const origin =
      after.maxRoundsSource === "explicit"
        ? "explicitly set"
        : after.maxRoundsSource === "legacy-engine"
          ? "seeded on the legacy run"
          : "the legacy default";
    scalar(
      "maxRounds",
      req.maxRounds,
      before.maxRounds,
      after.maxRounds,
      `live run keeps its own round budget (${after.maxRounds}, ${origin}) — cancel and resubmit to change it`,
    );
  }
  if (req.customInstructions !== undefined && req.customInstructions.trim() !== "") {
    out.ignored.push({
      field: "customInstructions",
      reason: "live run keeps its own — cancel and resubmit, or steer through a PR comment",
    });
  }
  if (req.autoAcceptAfterRounds !== undefined) {
    const { from, to } = req.autoAcceptAfterRounds;
    if (from === to) out.unchanged.push("autoAcceptAfterRounds");
    else out.applied.push({ field: "autoAcceptAfterRounds", from, to });
  }
  if (req.agentSlaTimeout !== undefined) {
    out.ignored.push({ field: "agentSlaTimeout", reason: "live run keeps its own agent SLA — cancel and resubmit to change it" });
  }
  if (req.dependsOn !== undefined) {
    const prior = new Set(report.dependsOnBefore);
    const discarded = report.dependsOnDiscarded ?? [];
    const added = report.dependsOnAfter.some((k) => !prior.has(k));
    if (added) {
      out.applied.push({ field: "dependsOn", from: report.dependsOnBefore, to: report.dependsOnAfter });
    }
    // A discarded reference is reported as ignored WITH its reason, never folded into "unchanged"
    // (issue #1328): the caller asked for it and it did not take effect.
    if (discarded.length > 0) {
      out.ignored.push({
        field: "dependsOn",
        reason: `discarded ${discarded.map((d) => `"${d.ref}" (${d.reason})`).join(", ")}`,
      });
    } else if (!added) out.unchanged.push("dependsOn");
  }
  return out;
}

/** The live run's effective settings after an adoption, in the canonical {@link EffectiveSettings} shape. */
export function adoptedEffectiveSettings(
  s: AdoptionSnapshot,
  agentSla: { timeout: string; source: string } | null = null,
): EffectiveSettings {
  return {
    converge: null,
    autoMerge: s.autoMerge,
    convergeOnly: s.autoMerge == null ? null : !s.autoMerge,
    maxRounds: s.maxRounds,
    maxRoundsSource: s.maxRoundsSource,
    ...(s.maxRoundsError !== undefined ? { maxRoundsError: s.maxRoundsError } : {}),
    blockedOn: null,
    readiness: null,
    autoResolveEscalations: s.autoResolveEscalations,
    autoResolveEscalationsSource: s.autoResolveEscalationsSource ?? null,
    customInstructions: { present: s.hasCustomInstructions, length: s.customInstructionsLength },
    baseBranch: null,
    agentSla: agentSla ? { timeout: agentSla.timeout, source: agentSla.source } : null,
    implementAgentSla: null,
  };
}

/** Warn when supplied custom instructions were normalised away (blank) or trimmed. */
export function customInstructionsWarnings(requested: unknown): string[] {
  if (typeof requested !== "string") return [];
  if (requested.trim() === "") return ["customInstructions was blank and was ignored"];
  if (requested.trim() !== requested) return ["customInstructions was trimmed of surrounding whitespace"];
  return [];
}

/** The warning for a requested round budget that was clamped (issue #1426) — one wording for the
 *  fresh-start and adoption responses. */
export function maxRoundsClampWarnings(requested: unknown, effective: number): string[] {
  return typeof requested === "number" && requested !== effective ? [`maxRounds ${requested} was clamped to ${effective}`] : [];
}
