// nano-workforce — single-issue feature run (issue #172).
//
// The "missing middle" dispatch surface, between Epics (plan-fanout: one issue →
// many PRs) and PR convergence (an already-open PR → review → merge): hand ONE
// issue to a single implementation agent (`senior:feature`), which raises exactly
// ONE PR, then OPTIONALLY hand that PR to the convergence loop (and, with
// auto-merge, the merge-loop).
//
// This module is the seam the `startFeature` action and the `feature.bpmn` record
// workers call: it owns the `feature_runs` row shape, the per-run task derivation,
// and starting the process. It deliberately REUSES the epic primitives rather than
// forking them — `parseIssue`/`renderBaseBranchBrief`/`normalizeBaseBranch` and the
// `ESCALATION_SLA_TIMEOUT` come from app/plan.ts, and the downstream PR lifecycle is
// the existing convergence loop (`submitPr`), keyed on `pr_key` → `pull_requests`.
// Data access goes through the record gateway (`data.table`), never hand-written
// SQL — matching app/plan.ts and app/service.ts.

import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { TRANSCRIPT_URL_BASE_VAR, transcriptUrlBaseFor } from "./agentic/transcript-url.ts";
import { agentSlaForJobType, resolveAgentSla } from "./agentSla.ts";
import {
  type AutoResolveEscalationsSource,
  adoptsAutoResolveEscalations,
  inheritExplicitAutoResolveEscalations,
  readAutoResolveEscalationsSource,
  recordAutoResolveEscalationsSource,
  resolveAutoResolveEscalations,
} from "./autoResolveEscalations.ts";
import { blockedOnOf, deriveEffectiveSettings, type EffectiveSettings } from "./effectiveSettings.ts";
import { resetFeatureLaunchLocksForRestart, withFeatureLaunchLock } from "./featureLaunchLock.ts";
import { freezeFollowUpPolicyOntoPr, recordPriorRunPr } from "./followUpPolicy.ts";
import { coalesceTitle, fetchIssueLabels, fetchIssueTitle } from "./github.ts";
import { bindSubmitterProcess, DEFAULT_ESCALATION_GROUP, type EscalationOwnership, persistSubmitterBeforeLaunch } from "./identity.ts";
import { activeStatusesFor, derivedTrackingTable } from "./instanceTracking.ts";
import { CLAIM_WAIT_TIMEOUT } from "./issueClaim.ts";
import { parseIssue } from "./issueParse.ts";
import { issueReadCommand } from "./operatorFeedback.ts";
import { ESCALATION_SLA_TIMEOUT, normalizeBaseBranch, type ParsedIssue, renderBaseBranchBrief } from "./plan.ts";
import { NORMAL_PRIORITY, recordRunPriority, resolvePriority, withRunStart } from "./priority.ts";
import { ISSUE_CONDITIONS, PR_CONDITIONS, parsePrTarget, type ReadinessProbe } from "./readiness.ts";
import { requireRepoEnvelopeVars, sliceBranchCreate } from "./repoEnvelope.ts";
import { LOCK_DRAIN_TIMEOUT } from "./repoLock.ts";
import { admitRepoLock, releaseRepoLocksOf, releaseSettledChildPrCover, wakeLockWaiter, withRepoLock } from "./repoLockStore.ts";
import { recordRunAgentSla } from "./runAgentSla.ts";
import { type StartTimings, timePhase } from "./startTimings.ts";

/** Optional intake-time readiness gate for a feature run (issue #295): the `capability`/`command`/…
 * probes the run must ALL satisfy before its implementation agent is dispatched (parked, durably, at
 * the leading readiness preflight in feature.bpmn), plus the single ISO-8601 bound the preflight's
 * escalation timers fire off. Both are DERIVED once from the submitted `readiness`/`blockedOn` intake
 * by {@link parseFeatureReadiness} (app/featureReadiness.ts). Empty/absent ⇒ the gate is skipped and
 * the run proceeds straight to implementation, exactly as today's submissions do. */
export interface FeatureReadinessOptions {
  readonly probes?: ReadinessProbe[];
  readonly probeTimeout?: string | null;
  readonly probePollEvery?: string | null;
}

/** The BPMN process this module drives (resources/processes/feature.bpmn). */
export const FEATURE_PROCESS_ID = "feature";

const now = () => new Date().toISOString();

/** One row per issue handed to a single implementation agent. Keyed on `feature_key`
 * (`<owner>/<repo>#<issue-number>`, the same string `parseIssue` returns as `planKey`).
 * The downstream PR lifecycle (review/merge) is NOT duplicated here — once `converge`
 * hands the opened PR to `submitPr`, its live state lives on the `pull_requests` row
 * keyed by `pr_key`. */
export interface FeatureRun {
  feature_key: string;
  repo: string;
  issue_number: number;
  issue_url: string;
  /** Human-readable identity (the GitHub issue title) for the feature grids (issue #248). Fetched
   * best-effort at `startFeature` and coalesced to the `owner/repo#N` key at write time, so it is
   * ALWAYS non-blank — the grid's `{{title}}` template needs no fallback and a failed/absent title
   * fetch still shows a usable identity (the key) rather than an empty cell. */
  title: string | null;
  base_branch: string;
  status: FeatureRunStatus;
  process_key: string | null;
  pr_key: string | null;
  converge: number;
  auto_merge: number;
  /** 1 ⇒ a human must approve the converged PR before the merge-loop runs (issue #826). Only
   * meaningful with `auto_merge = 1`; the `startFeature` operation pins it to 0 otherwise. */
  human_approval: number;
  /** 1 ⇒ this run OPTED IN to the escalation steward (issue #889): its open escalations are eligible
   * for the steward to auto-resolve (recorded reviewably). Default 0 — escalations stay human-only. */
  auto_resolve_escalations: number;
  /** The operator's trimmed custom-instructions TEXT (137_feature_runs_custom_instructions.sql,
   * issue #956 review), persisted BEFORE the instance/handoff exists so the convergence enrollment
   * paths that have no job variables — `pollFeatureDelivery`'s re-enroll edge and the
   * `pr.converge-feature` worker — read the SAME durable source and never start an unsteered loop.
   * NULL when the run carries no steering. */
  custom_instructions?: string | null;
  outcome: string | null;
  /** Human rollup detail. Projected by `pollFeatureDelivery` (fix: Feature history stuck at
   * `converging`) and also written by `pr.record-blocked-ack` with the operator's disposition
   * note when a blocked run is acknowledged. NULL until there is a signal. The reconciled TERMINAL
   * outcome is written to `status` itself; this carries the sub-state / note (e.g. "merged",
   * "waiting_review", or "operator: <note>"). */
  delivery_label: string | null;
  /** The worker leasing the implement-cell `senior:feature` job (171, issue #1071) — projected by
   * `pollFeatureJobActivationImpl`; NULL while queued or once the run stops implementing. */
  active_worker?: string | null;
  /** The lock deadline of that leased job (171, issue #1071). */
  lease_until?: string | null;
  /** CONFIRMED "PR opened" link (issue #907, app/issuePrLink.ts): the `owner/repo#N` PR key whose
   * comment is known to be on the claimed issue (set only after a successful POST or marker match). */
  pr_linked_pr_key?: string | null;
  /** The PR key the claimed issue is OWED a "PR opened" link for (set by pr.record-feature for a
   * claimed single-issue run only). Outstanding while it differs from `pr_linked_pr_key`; the
   * poller's `pollIssuePrLinks` pass retries it until confirmed. */
  pr_link_want_pr_key?: string | null;
  /** In-flight link lease (ISO time) — a CAS-claimed, EXPIRING claim before any GitHub write. */
  pr_link_lease_at?: string | null;
  /** Timestamp an operator dismissed a TERMINAL run (§5, `acknowledge-done`); NULL until then. When
   * set on a terminal row, `list_bucket` flips from 'active' to 'history'. Projection surface. */
  acknowledged_at: string | null;
  /** Persisted ENGINE-COMPLETION marker (issue #810 §B, migration 171): stamped by the poller once this
   * incarnation's engine instance is observed settled. An `opened` row is dismissable-terminal ONLY when
   * set, so a still-live run (the `record-feature`→gateway→End window) is never offered Dismiss. Cleared
   * on re-seed. */
  engine_completed_at?: string | null;
  /** When the run was last (re-)seeded by `startFeature` (migration 212); never touched by a dismissal. */
  launched_at?: string | null;
  /** RETIRED as a write-time projection (issue #439): the pipeline `stage` is now DERIVED by the
   * `feature_read_model` VIEW (073) from `status`/`pr_key`/`converge`/`auto_merge`, mirroring
   * `deriveStage` (app/stage.ts). The Feature page binds the VIEW's `stage`, never this base column,
   * so a raw-datasource `status` write (the `instanceTracking` reconciler) can no longer leave it
   * stale. The base column survives (expand/contract — a later migration drops it) but is no longer
   * written or read; NULL on rows written after the projection was removed. */
  stage: string | null;
  /** RETIRED as a write-time projection (issue #439): `stage_state` is DERIVED by `feature_read_model`
   * (073). See `stage`. The page binds the VIEW's `stateField`; this base column is vestigial. */
  stage_state: string | null;
  /** RETIRED as a write-time projection (issue #439): `stage_skipped` is DERIVED by `feature_read_model`
   * (073). See `stage`. The page binds the VIEW's `notInPathField`; this base column is vestigial. */
  stage_skipped: string | null;
  /** RETIRED as a write-time projection (issue #439): `attention` is DERIVED by `feature_read_model`
   * (073). See `stage`. The page binds the VIEW's `badgeField`; this base column is vestigial. */
  attention: string | null;
  /** RETIRED as a write-time projection (issue #439): the Active/History `list_bucket` ('active'|
   * 'history', 'history' iff a terminal row is acknowledged) is DERIVED by `feature_read_model` (073)
   * from `status`/`acknowledged_at`, mirroring `deriveListBucket`. The page's tabs filter the VIEW's
   * `list_bucket`; this base column is vestigial. */
  list_bucket: string | null;
  created_at: string;
  updated_at: string;
}

/** Display-safe shapes for a capability probe's `capabilityRef` / `package`: an issue reference
 *  (`owner/repo#N`, `repo#N` or `#N`) or an npm package name (`name` / `@scope/name`). An ALLOWLIST of exact
 *  shapes, not a character class: anything else (a URL, a `user:token@host` credential, free text) is
 *  dropped rather than echoed into the persisted operator question (fail closed). */
const SAFE_ISSUE_REF = /^(?:(?:[A-Za-z0-9][A-Za-z0-9-]{0,38}\/)?[A-Za-z0-9._-]{1,100})?#\d{1,10}$/;
const SAFE_NPM_PACKAGE = /^(?:@[a-z0-9-~][a-z0-9-._~]{0,100}\/)?[a-z0-9-~][a-z0-9-._~]{0,100}$/;
export function displaySafeCapabilityToken(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return SAFE_ISSUE_REF.test(t) || SAFE_NPM_PACKAGE.test(t) ? t : null;
}

/** Pure: the "waiting on …" clause naming the real blockers a readiness-gated (`blockedOn`/`readiness`)
 *  preflight parks on (issue #1350), so the readiness escalation question names them instead of a generic
 *  fallback. STATE-NEUTRAL: it is derived from the configured probes, not from an observation, so it never
 *  claims a blocker is still open. A capability probe (`blockedOn` + `consumerPackage`) also names the
 *  awaited capability ref and package, so two blockers in one repository stay distinguishable.
 *  `null` for an ungated run. */
export function readinessWaitLabel(
  probes: readonly unknown[] | null | undefined,
  /** `"configured"` when the probes are the run's whole configured list rather than the one probe that
   *  timed out: the clause then names them as configured prerequisites, not as current blockers. */
  mode: "blocker" | "configured" = "blocker",
  /** The single probe's 1-based position in the run's configured list, when the caller knows it. With
   *  more than one probe, each probe's own list position is used instead. Unknown → no `probe #N`. */
  position?: number | null,
): string | null {
  if (!Array.isArray(probes) || probes.length === 0) return null;
  const knownPosition = typeof position === "number" && Number.isInteger(position) && position > 0 ? position : null;
  const shownOf = probes.map((p) => {
    const [raw] = blockedOnOf([p]) ?? [];
    if (raw === undefined) return null;
    const http = httpTargetForDisplay(p);
    const shown = http ?? displaySafeProbeTarget(p, raw);
    const detail = capabilityDetail(p) + checkNameDetail(p) + npmVersionDetail(p) + prConditionDetail(p) + issueConditionDetail(p);
    return { http, shown, detail };
  });
  // Probes collide when their WHOLE rendered clause (target + details) is identical.
  const counts = new Map<string, number>();
  for (const v of shownOf) if (v) counts.set(v.shown + v.detail, (counts.get(v.shown + v.detail) ?? 0) + 1);
  const parts: string[] = [];
  for (const [i, p] of probes.entries()) {
    const v = shownOf[i];
    if (!v) continue;
    const { http, shown, detail } = v;
    // An http target shows only its origin and a redacted target shows nothing, and different probe kinds
    // can share one display (an issue and an epic probe on `o/r#7`), so such probes would read identically:
    // name the probe by its 1-based position in the configured list (when known) and, for http, its
    // expected status. A lone blocker whose position the caller resolved is always numbered, since a
    // sibling task may show the same label. A lone probe of unknown position omits the number.
    const pos = probes.length > 1 ? i + 1 : knownPosition;
    const needsTags = http !== null || shown === "<redacted>" || (counts.get(shown + detail) ?? 0) > 1 || (probes.length === 1 && knownPosition !== null);
    const tags = needsTags ? [pos === null ? "" : `probe #${pos}`, httpStatusDetail(p)].filter((t) => t !== "") : [];
    const base = tags.length === 0 ? shown : `${shown} (${tags.join(", ")})`;
    parts.push(base + detail);
  }
  if (parts.length === 0) return null;
  return mode === "configured" ? `configured prerequisites: ${parts.join(", ")}` : `waiting on ${parts.join(", ")}`;
}

/** A non-http probe target's display form: an ALLOWLIST of validated shapes, never a sanitised URL (a
 *  URL path or query can carry a credential). A `pr`/`issue`/`epic` reference (or GitHub URL) is shown as
 *  its canonical `owner/repo#N`; otherwise only a plain token — an npm spec (`@scope/name@tag`), an
 *  `owner/repo[@ref]` handle, an issue ref, or `github-releases:owner/repo` — passes. Anything else
 *  (any `//`, other `:` schemes, spaces) is `<redacted>` (fail closed). */
const SAFE_PROBE_TOKEN = /^(?:github-releases:)?[A-Za-z0-9@._~#+-][A-Za-z0-9@._~#+/-]{0,199}$/;
const SAFE_CANONICAL_REF = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}#\d{1,10}$/;
function displaySafeProbeTarget(p: unknown, shown: string): string {
  if (shown === "<redacted>") return shown;
  const kind = typeof p === "object" && p !== null ? String(Reflect.get(p, "kind") ?? "").trim() : "";
  if (kind === "pr" || kind === "issue" || kind === "epic") {
    // An issue probe accepts `/issues/N` URLs (parseIssue); pr/epic use the PR-target grammar. Either way
    // the canonical ref is re-validated against the display allowlist: the parsers check structure, not
    // the owner/repo characters, so a malformed ref fails closed rather than reaching the question.
    const parsed = kind === "issue" ? parseIssue(shown) : parsePrTarget(shown);
    if (parsed) {
      const canonical = `${parsed.repo}#${parsed.number}`;
      return SAFE_CANONICAL_REF.test(canonical) ? canonical : "<redacted>";
    }
  }
  return SAFE_PROBE_TOKEN.test(shown) && !shown.includes("//") ? shown : "<redacted>";
}

/** An `http` probe's target, PARSED as an http(s) URL and reduced to its origin `scheme://host[:port]` (userinfo,
 *  path, query and fragment dropped — a path segment can carry a credential). A target that does not parse as an http(s) URL is `<redacted>` (fail
 *  closed), so a noncanonical credential-bearing target never reaches the persisted question. `null` for
 *  any other kind (the canonical {@link blockedOnOf} rendering applies). */
function httpTargetForDisplay(p: unknown): string | null {
  if (typeof p !== "object" || p === null) return null;
  const kind: unknown = Reflect.get(p, "kind");
  if (typeof kind !== "string" || kind.trim() !== "http") return null;
  const target: unknown = Reflect.get(p, "target");
  if (typeof target !== "string") return "<redacted>";
  try {
    const u = new URL(target.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return "<redacted>";
    return u.origin;
  } catch {
    return "<redacted>";
  }
}

/** An `http` probe's configured `match.status` as `, status N` when it is an integer HTTP status code. */
function httpStatusDetail(p: unknown): string {
  if (typeof p !== "object" || p === null) return "";
  const match: unknown = Reflect.get(p, "match");
  if (typeof match !== "object" || match === null) return "";
  const status: unknown = Reflect.get(match, "status");
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? `status ${status}` : "";
}

/** A display-safe exact version (semver-ish: digits, dots, prerelease/build words), bounded length. */
const SAFE_VERSION = /^v?\d{1,9}(?:\.\d{1,9}){0,3}(?:-[0-9A-Za-z.-]{1,64})?(?:\+[0-9A-Za-z.-]{1,64})?$/;

/** An `npm` probe's expected `match.version`, so two probes on one tag requiring different exact versions
 *  stay distinguishable. Only a {@link SAFE_VERSION} value is echoed (fail closed). */
function npmVersionDetail(p: unknown): string {
  if (typeof p !== "object" || p === null) return "";
  const kind: unknown = Reflect.get(p, "kind");
  const match: unknown = Reflect.get(p, "match");
  if (typeof kind !== "string" || kind.trim() !== "npm" || typeof match !== "object" || match === null) return "";
  const want: unknown = Reflect.get(match, "version");
  const t = typeof want === "string" ? want.trim() : "";
  return SAFE_VERSION.test(t) ? ` (version ${t})` : "";
}

/** The GitHub check-run conclusions a `github-check` probe may await; only these are echoed. */
const CHECK_CONCLUSIONS = ["success", "failure", "neutral", "cancelled", "skipped", "timed_out", "action_required", "stale"] as const;

/** A `pr` probe's validated `match.prState` condition, phrased as what the gate awaits (never as the PR's
 *  observed state), so two probes on one PR waiting on different conditions stay distinguishable. Only a
 *  known {@link PR_CONDITIONS} value is echoed (fail closed). */
function prConditionDetail(p: unknown): string {
  if (typeof p !== "object" || p === null) return "";
  const kind: unknown = Reflect.get(p, "kind");
  const match: unknown = Reflect.get(p, "match");
  if (typeof kind !== "string" || kind.trim() !== "pr" || typeof match !== "object" || match === null) return "";
  const want: unknown = Reflect.get(match, "prState");
  const t = typeof want === "string" ? want.trim() : "";
  if (!PR_CONDITIONS.some((c) => c === t)) return "";
  // `released` is checked per `match.package`: name it (allowlisted npm name only) so two probes awaiting
  // different packages from one PR stay distinguishable.
  const pkg: unknown = Reflect.get(match, "package");
  const pkgName = t === "released" && typeof pkg === "string" && SAFE_NPM_PACKAGE.test(pkg.trim()) ? pkg.trim() : "";
  return pkgName === "" ? ` (awaiting ${t})` : ` (awaiting ${t} of ${pkgName})`;
}

/** An `issue` probe's validated `match.issueState` condition (what the gate awaits), so two probes on one
 *  issue waiting on different conditions stay distinguishable. Only a known {@link ISSUE_CONDITIONS} value
 *  is echoed (fail closed). */
function issueConditionDetail(p: unknown): string {
  if (typeof p !== "object" || p === null) return "";
  const kind: unknown = Reflect.get(p, "kind");
  const match: unknown = Reflect.get(p, "match");
  if (typeof kind !== "string" || kind.trim() !== "issue" || typeof match !== "object" || match === null) return "";
  const want: unknown = Reflect.get(match, "issueState");
  const t = typeof want === "string" ? want.trim() : "";
  return ISSUE_CONDITIONS.some((c) => c === t) ? ` (awaiting ${t})` : "";
}

/** Display-safe GitHub check name: printable words, spaces and common punctuation (incl. `+`) only, segments optionally joined by the
 *  spaced workflow separator ` / ` (e.g. `CI / build`), no `@`/`:` and no bare `/` (so no URL or
 *  `user:token@host` credential), bounded length. Anything else is dropped (fail closed). */
const SAFE_CHECK_NAME = /^(?=.{1,200}$)[A-Za-z0-9][A-Za-z0-9 ._+()[\]-]{0,99}(?: \/ [A-Za-z0-9][A-Za-z0-9 ._+()[\]-]{0,99})*$/;

/** A `github-check` probe's `match.checkName`, so two probes on one ref waiting on different checks stay
 *  distinguishable in the escalation question. */
function checkNameDetail(p: unknown): string {
  if (typeof p !== "object" || p === null) return "";
  const kind: unknown = Reflect.get(p, "kind");
  const match: unknown = Reflect.get(p, "match");
  if (typeof kind !== "string" || kind.trim() !== "github-check" || typeof match !== "object" || match === null) return "";
  const name: unknown = Reflect.get(match, "checkName");
  const t = typeof name === "string" ? name.trim() : "";
  const want: unknown = Reflect.get(match, "conclusion");
  const c = typeof want === "string" ? want.trim() : "";
  const concl = c !== "success" && CHECK_CONCLUSIONS.some((k) => k === c) ? ` (awaiting ${c})` : "";
  return (SAFE_CHECK_NAME.test(t) ? ` (check ${t})` : "") + concl;
}

function capabilityDetail(p: unknown): string {
  if (typeof p !== "object" || p === null) return "";
  const kind: unknown = Reflect.get(p, "kind");
  const match: unknown = Reflect.get(p, "match");
  if (typeof kind !== "string" || kind.trim() !== "capability" || typeof match !== "object" || match === null) return "";
  const ref: unknown = Reflect.get(match, "capabilityRef");
  const pkg: unknown = Reflect.get(match, "package");
  const r = displaySafeCapabilityToken(ref);
  const k = displaySafeCapabilityToken(pkg);
  if (!r && !k) return "";
  return ` (${[r ? `capability ${r}` : null, k ? `in ${k}` : null].filter((x) => x !== null).join(" ")})`;
}

/** Snapshot a run's current epic membership onto its (about-to-be-replaced) PR (issue #1409), keyed on
 * the PR so follow-ups harvested from it keep resolving the epic. Idempotent: the first snapshot wins. */
export async function snapshotPriorEpicMembership(data: DataLayer, featureKey: string, priorPr: string | null | undefined, ts: string): Promise<void> {
  if (!priorPr || priorPr.toLowerCase() === featureKey.toLowerCase()) return;
  const membership = await data.table<{ feature_key: string; epic_key: string; joined_at: string }>("epic_member_runs", "feature_key").get(featureKey);
  if (!membership) return;
  const priorMembers = data.table<{ pr_key: string; feature_key: string; epic_key: string; recorded_at: string }>("epic_member_prior_runs", "pr_key");
  if (!(await priorMembers.get(priorPr))) await priorMembers.insert({ pr_key: priorPr, feature_key: featureKey, epic_key: membership.epic_key, recorded_at: ts });
}

export const FEATURE_RUN_STATUSES = [
  "running", // the agent is implementing
  "escalated", // NON-terminal: the run is parked at the `feature-escalation` operator user task,
  // waiting on a human answer (set by record-feature-escalation; surfaced on the Tasks inbox by pollUserTasks)
  "opened", // a PR was raised and the run ends here (converge was not requested)
  "converging", // the opened PR was handed to the convergence loop (live state via pr_key → pull_requests)
  "awaiting_operator", // NON-terminal: the run is blocked and parked at the feature-blocked operator user task
  "merged", // reconciled: the handed-off PR MERGED (pollFeatureDelivery, from pull_requests.status)
  "converged", // reconciled: the handed-off PR converged but did not merge (auto-merge off)
  "blocked", // the agent could not open a PR (gave up / escalation abandoned)
  "skipped", // nothing to do
  "failed", // an unexpected failure
  "abandoned", // reconciled: the handed-off PR was abandoned (pollFeatureDelivery), or the process
  // instance itself was cancelled (set by instanceTracking.onTerminated)
  "waiting_lock", // NON-terminal: parked on the per-repo lock before implementing (lock.acquire, issue #1315)
] as const;
export type FeatureRunStatus = typeof FEATURE_RUN_STATUSES[number];

/** A feature run is finished once it leaves `running`. Mirrors PLAN_TERMINAL_STATUSES: a
 * re-dispatch of the same issue restarts only when the prior run has settled. `converging` stays
 * terminal-for-redispatch even though `pollFeatureDelivery` may later advance it to
 * `merged`/`converged`/`abandoned` — those are equally terminal, so redispatch gating is unaffected.
 * `awaiting_operator` is deliberately EXCLUDED (non-terminal): while a blocked run is parked at the
 * feature-blocked operator user task its instance is still alive, so a re-dispatch of the same issue
 * must short-circuit (no orphaned parallel instance) until the operator acknowledges it. `escalated`
 * is EXCLUDED for the same reason: a run parked at the `feature-escalation` user task is still alive,
 * so a re-dispatch must short-circuit until the human answers (or the SLA fires). */
export const FEATURE_TERMINAL_STATUSES: readonly FeatureRunStatus[] = [
  "opened",
  "converging",
  "merged",
  "converged",
  "blocked",
  "skipped",
  "failed",
  "abandoned",
];

/** Reconciled delivery outcome for a single feature run, derived from its handed-off PR's
 * `pull_requests.status`. Pure and read-only — the source of truth for the denormalised
 * `feature_runs.status` transition + `feature_runs.delivery_label` that `pollFeatureDelivery`
 * projects. Only meaningful for a run currently `converging` with a `pr_key`. */
export interface FeatureDeliveryRollup {
  /** The reconciled `feature_runs.status`. Stays `converging` while the PR is still in flight
   * (or its row is missing); advances to the matching terminal outcome once the PR settles. */
  status: FeatureRunStatus;
  /** Human rollup detail for the row (`delivery_label`). */
  label: string;
}

/** Map a handed-off PR's `pull_requests.status` to the feature run's reconciled outcome.
 *
 * - `merged` → `merged` (the win). `converged` → `converged` (review done, not merged — auto-merge
 *   was off). `abandoned` → `abandoned`.
 * - in-flight PR statuses (`converging`/`waiting_review`/`escalated`) keep the run `converging`,
 *   surfacing the live sub-state as the label so the grid stops looking frozen.
 * - `null` (the `pull_requests` row is missing — DB desync) keeps the run `converging` and labels
 *   it so the desync is visible, never a false-positive terminal. */
export function deriveFeatureDelivery(prStatus: string | null): FeatureDeliveryRollup {
  switch (prStatus) {
    case "merged":
      return { status: "merged", label: "merged" };
    case "converged":
      return { status: "converged", label: "converged (not merged)" };
    case "abandoned":
      return { status: "abandoned", label: "PR abandoned" };
    // The remaining PR terminals (`PR_TERMINAL_STATUSES`): a PR closed unmerged or failed is a
    // finished, undelivered outcome — never `converging`, which would wedge the feature live forever.
    case "closed":
      return { status: "abandoned", label: "PR closed" };
    case "failed":
      return { status: "abandoned", label: "PR failed" };
    case null:
      return { status: "converging", label: "PR record missing" };
    default:
      return { status: "converging", label: prStatus };
  }
}

/** Reconciled TERMINAL outcome for a feature run whose ENGINE instance read COMPLETED while the base
 * `status` is still the non-terminal `running` (issue #808). A normally-completing raise-only (or
 * nothing-to-do) run has no PR loop to reconcile it — `pollFeatureDelivery`'s converging reconcile and
 * `instanceTracking`'s TERMINATED → `abandoned` edge both skip it — so it would wedge in the Active
 * bucket forever (the "poller owns liveness; never leave a run on a status no pass scans" rule,
 * AGENTS.md). The terminal is derived from the run's own durable completion shape, ENGINE-truth-gated
 * by the caller (only ever applied on a real COMPLETED read): a run that raised a PR (its `pr_key`
 * survives on the row from `record-feature`) folds to `opened`; a run that raised none folds to
 * `skipped`. Pure and idempotent — the caller writes only when this differs from the current status. */
export interface FeatureCompletion {
  status: FeatureRunStatus;
  label: string;
}
export function deriveFeatureCompletion(run: Pick<FeatureRun, "pr_key">): FeatureCompletion {
  return run.pr_key ? { status: "opened", label: "PR raised" } : { status: "skipped", label: "nothing to do" };
}

/** The `feature-escalation` user-task element id (feature.bpmn) — the native operator wait a run
 * parks on when the agent escalates. `pollUserTasks` reads the engine's open task for this element to
 * project it onto the `user_tasks` Tasks inbox. */
export const FEATURE_ESCALATION_ELEMENT = "feature-escalation";

/** One append-only audit row per `feature-escalation` ENTRY (issue #305). Mirrors the surviving
 *  `plan_reviews` / `escalations` / `plan_trial_merges` audit logs: it is the canonical, poller-readable
 *  source for a parked run's escalation `question`, so the denormalised `feature_runs.escalation_question`
 *  column can be dropped in the later contract phase. `id` is an AUTOINCREMENT PK, so the newest row per
 *  `feature_key` is the live question (`latestFeatureEscalationQuestion`). Never updated or deleted. */
export interface FeatureEscalationRow {
  id: number;
  feature_key: string;
  question: string | null;
  created_at: string;
  /** The engine `jobKey` that wrote the row — an idempotency guard so a `record-feature-escalation`
   *  job retried after its insert (crash/timeout pre-completion) reuses its row instead of appending a
   *  duplicate (mirrors `plan_reviews.job_key`). NULL only for migration-048 backfill rows. */
  job_key: string | null;
}

/** Accessor for the append-only `feature_escalations` audit log (migration 048). Written by
 *  `record-feature-escalation` (one row per escalation entry), read by `pollUserTasks` to enrich the
 *  open `feature-escalation` task's question — the feature analogue of `plan_reviews` / `escalations`. */
export const featureEscalations = (data: DataLayer) =>
  data.table<FeatureEscalationRow>("feature_escalations", "id");

/** Append one `feature_escalations` audit row capturing the agent's escalation `question` while it is
 *  still in scope on the `record-feature-escalation` job. Append-only, so this is the canonical record
 *  of what was asked — `pollUserTasks` reads the newest row per feature as the live question. The
 *  `jobKey` is an idempotency guard: `record-feature-escalation` is at-least-once, so a retry after the
 *  insert (crash/timeout pre-completion) re-runs with the SAME `jobKey` and must reuse the existing row
 *  rather than append a duplicate (mirrors `record-plan-review` guarding `plan_reviews` by `job_key`). */
export async function recordFeatureEscalation(
  data: DataLayer,
  entry: { featureKey: string; question: string | null; jobKey: string },
): Promise<void> {
  const table = featureEscalations(data);
  // A prior attempt of THIS job already recorded its row — reuse it, don't append a duplicate.
  if (await table.findOne({ feature_key: entry.featureKey, job_key: entry.jobKey })) return;
  await table.insert({
    feature_key: entry.featureKey,
    question: entry.question,
    created_at: new Date().toISOString(),
    job_key: entry.jobKey,
  });
}

/** The static last-resort question a `feature-blocked` task renders when the run reported neither a
 *  question nor a summary (issue #1081) — a human-facing task must never render a blank question. */
export const BLOCKED_NO_REASON_QUESTION =
  "The implementation agent reported `blocked` without a reason (agent gave no reason). Inspect the run's transcript and branch, then acknowledge to close the run.";

/** The ONE canonical derivation of a `feature-blocked` task's question (issue #1081): the agent's
 *  reported `question` when present, else its `summary`, else a static fallback — never blank. */
export function blockedFeatureQuestion(input: { question?: unknown; summary?: unknown }): string {
  const s = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
  return s(input.question) ?? s(input.summary) ?? BLOCKED_NO_REASON_QUESTION;
}

/** The `feature-blocked` user-task element id (feature.bpmn) — the native operator wait a run parks on
 * when the agent reports a `blocked` outcome (it gave up / the escalation was abandoned or timed out).
 * `pollUserTasks` reads the engine's open task for this element to project it onto the `user_tasks`
 * Tasks inbox. */
export const FEATURE_BLOCKED_ELEMENT = "feature-blocked";

/** The feature_runs record gateway (keyed on `feature_key`) — a plain record table.
 *
 * The pipeline projection (`stage`/`stage_state`/`stage_skipped`/`attention`/`list_bucket`) is NO
 * LONGER a write-time projection here (issue #439): it is a DERIVED SQL VIEW, `feature_read_model`
 * (073), computed from each row's own `status`/`pr_key`/`converge`/`auto_merge`/`acknowledged_at`. The
 * Feature page binds the VIEW, never this table's stored derived columns. Removing the write-time
 * projection closes the drift the framework `instanceTracking` reconciler opened: it writes
 * `feature_runs.status` through the RAW datasource (`{status:"abandoned"}` on a terminated instance),
 * bypassing the old projecting gateway and leaving the display columns frozen — now there is no stored
 * derived column and no write-path for any writer to leave stale. `deriveStage`/`deriveListBucket`
 * (app/stage.ts) remain the canonical implementation the VIEW mirrors and the acknowledge operations
 * reuse; app/featureReadModel.test.ts pins the VIEW to them (including a raw-datasource `status` write
 * that reproduces the reconciler bypass). */
export const featureRuns = (data: DataLayer) => data.table<FeatureRun>("feature_runs", "feature_key");

/** Guarded CAS fold of a settled feature run to its terminal delivery `status` + `delivery_label`
 * (issue #808). This is NOT a blind `featureRuns(data).update(feature_key, …)`: the poller reads the
 * engine instance state (`searchProcessInstances`) BEFORE it writes, and in that window `startFeature`
 * can re-seed the SAME `feature_key` row to a FRESH `running` incarnation with a NEW `process_key`
 * (the old instance completed, a resubmit relaunched). A blind write keyed on `feature_key` alone
 * would clobber that newer incarnation to `opened`/`skipped` while its new instance is still active.
 * The single guarded UPDATE requires the row to still be the exact incarnation we read (same
 * `feature_key` + `process_key` + `status = expectStatus`, the transient the caller observed — the
 * normally-completing fold reads `running`; the mid-handoff reconcile — {@link pollFeatureDelivery}'s
 * handoff edge — reads `opened`), so a lost race matches zero rows and is a no-op. This is safe across
 * the FULL re-seed window because `startFeature` clears `process_key` to NULL atomically with its
 * `status = 'running'` reset (issue #808) and only reinstalls the new key after `createInstance`
 * returns — so throughout the interval the fresh incarnation carries no key that this guard's OLD
 * `process_key` predicate can match. Mirrors the `markProposalExpired`/`claimRunForLaunch` CAS pattern.
 * Returns whether the write flipped a row (`res.changed > 0`) — `false` means a concurrent re-seed won
 * the race, OR the observed transient had already advanced. */
export async function foldCompletedFeatureRun(
  data: DataLayer,
  featureKey: string,
  processKey: string,
  status: string,
  label: string,
  expectStatus: FeatureRunStatus = "running",
): Promise<boolean> {
  const res = await data
    .open()
    .exec(
      `UPDATE "feature_runs" SET "status" = ?, "delivery_label" = ?, "updated_at" = ? WHERE "feature_key" = ? AND "process_key" = ? AND "status" = ?`,
      [status, label, new Date().toISOString(), featureKey, processKey, expectStatus],
    );
  return res.changed > 0;
}

/** Issue #1940: the ONE terminal fold for a feature whose PR hand-off was refused by repository
 *  authorization ({@link EnrollmentUnauthorizedError}). The refusal is permanent, so a `converging` row
 *  left without a PR loop would be re-enrolled (and refused) by the poller forever; fold it to `failed`
 *  with the refusal as its label. Guarded on the same incarnation (`process_key`), `pr_key` + `converging`. */
export async function failUnauthorizedFeatureEnrollment(data: DataLayer, featureKey: string, processKey: string | null, prKey: string, reason: string): Promise<boolean> {
  // Guarded on the originating incarnation (null-safe `IS`), as {@link foldCompletedFeatureRun} is: a
  // delayed refusal for run A must never fail a replacement run B that reports the same PR.
  const res = await data
    .open()
    .exec(
      `UPDATE "feature_runs" SET "status" = 'failed', "delivery_label" = ?, "updated_at" = ? WHERE "feature_key" = ? AND "process_key" IS ? AND "pr_key" = ? AND "status" = 'converging'`,
      [reason, new Date().toISOString(), featureKey, processKey, prKey],
    );
  return res.changed > 0;
}

/** Atomic, incarnation-guarded adoption of the steward opt-in onto a LIVE run (issue #1357, PR #1371
 * review). Every precondition of the shared adoption rule ({@link adoptsAutoResolveEscalations}) is
 * re-checked INSIDE the single write, never decided from an earlier read, so concurrent HTTP/MCP
 * requests serialize on SQLite's statement atomicity:
 *   - `process_key` in the predicate: a replacement incarnation is never touched.
 *   - `auto_resolve_escalations <> 1`: the flag only ever widens 0→1.
 *   - a DEFAULT-derived adoption additionally requires the recorded source to still be `default` in
 *     the same statement, so an explicit opt-out recorded concurrently (which flips the source to
 *     `explicit` first) makes this CAS match nothing. Its source stays `default` — no second write.
 *   - an EXPLICIT adoption records `explicit` provenance FIRST (incarnation-guarded), then widens the
 *     flag, so no interleaving can leave an explicit choice labelled `default`.
 * Returns whether this call widened the flag. */
export async function adoptAutoResolveOnLiveFeatureRun(
  data: DataLayer,
  featureKey: string,
  processKey: string,
  source: AutoResolveEscalationsSource,
): Promise<boolean> {
  if (processKey === "") return false;
  if (source === "explicit" && !(await recordLiveFeatureAutoResolveSource(data, featureKey, processKey, "explicit"))) {
    return false;
  }
  const ts = new Date().toISOString();
  const res =
    source === "explicit"
      ? await data
          .open()
          .exec(
            `UPDATE "feature_runs" SET "auto_resolve_escalations" = 1, "updated_at" = ? WHERE "feature_key" = ? AND "process_key" = ? AND "auto_resolve_escalations" <> 1`,
            [ts, featureKey, processKey],
          )
      : await data
          .open()
          .exec(
            `UPDATE "feature_runs" SET "auto_resolve_escalations" = 1, "updated_at" = ? WHERE "feature_key" = ? AND "process_key" = ? AND "auto_resolve_escalations" <> 1 AND EXISTS (SELECT 1 FROM "auto_resolve_escalations_sources" WHERE "subject_key" = ? AND "source" = 'default')`,
            [ts, featureKey, processKey, `feature:${featureKey}`],
          );
  return res.changed > 0;
}

/** Upsert a live feature run's steward-opt-in provenance, guarded on the run incarnation
 * (`process_key`) in the same statement. Returns whether the incarnation still matched. */
export async function recordLiveFeatureAutoResolveSource(
  data: DataLayer,
  featureKey: string,
  processKey: string,
  source: AutoResolveEscalationsSource,
): Promise<boolean> {
  const ts = new Date().toISOString();
  // The source write carries the SAME incarnation guard in its own statement (PR #1371 review): a
  // replacement run installed between the two writes changes `process_key`, so this upsert matches
  // nothing and can never overwrite the replacement's explicit opt-out with `default`.
  const res = await data
    .open()
    .exec(
      `INSERT INTO "auto_resolve_escalations_sources" ("subject_key", "source", "updated_at")
       SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM "feature_runs" WHERE "feature_key" = ? AND "process_key" = ?)
       ON CONFLICT ("subject_key") DO UPDATE SET "source" = excluded."source", "updated_at" = excluded."updated_at"`,
      [`feature:${featureKey}`, source, ts, featureKey, processKey],
    );
  return res.changed > 0;
}

/** Atomic same-value explicit provenance promotion on a live run (PR #1371 review): flips a recorded
 * `default` source to `explicit` only while the incarnation still carries the flag value the caller
 * explicitly asked for — checked in the same statement, so a concurrent default adoption that already
 * widened the flag makes an explicit-false promotion a no-op instead of mislabelling a `1` row. */
export async function promoteLiveFeatureAutoResolveSource(
  data: DataLayer,
  featureKey: string,
  processKey: string,
  value: boolean,
): Promise<boolean> {
  if (processKey === "") return false;
  const res = await data
    .open()
    .exec(
      `UPDATE "auto_resolve_escalations_sources" SET "source" = 'explicit', "updated_at" = ? WHERE "subject_key" = ? AND "source" = 'default' AND EXISTS (SELECT 1 FROM "feature_runs" WHERE "feature_key" = ? AND "process_key" = ? AND "auto_resolve_escalations" = ?)`,
      [new Date().toISOString(), `feature:${featureKey}`, featureKey, processKey, value ? 1 : 0],
    );
  return res.changed > 0;
}

/** Stamp the persisted ENGINE-COMPLETION marker (issue #810 §B) on an `opened` run whose engine
 * instance the poller has OBSERVED settled. The `feature_read_model` gates an `opened` row's
 * dismissability on this marker, so it must only ever be written for the exact incarnation observed:
 * the guarded UPDATE pins `process_key` (null-safe via `IS`, so a keyless row is stamped only while
 * still keyless) + `status = 'opened'` + marker still NULL, so a concurrent `startFeature` re-seed
 * (which resets `status`, swaps `process_key` and clears the marker) matches zero rows. Returns whether
 * a row was stamped. */
export async function stampFeatureEngineCompleted(
  data: DataLayer,
  featureKey: string,
  processKey: string | null,
): Promise<boolean> {
  const res = await data
    .open()
    .exec(
      `UPDATE "feature_runs" SET "engine_completed_at" = ? WHERE "feature_key" = ? AND "process_key" IS ? AND "status" = 'opened' AND "engine_completed_at" IS NULL`,
      [new Date().toISOString(), featureKey, processKey],
    );
  return res.changed > 0;
}

/** Atomic incarnation-guarded settle of a run to `skipped` by the delivery precheck (#1254 review):
 * the `process_key` predicate lives IN the UPDATE, so a `startFeature` re-seed between any read and
 * this write (which NULLs then replaces `process_key`) matches zero rows. An empty `processKey` fails
 * closed without touching the store. Returns whether a row was settled. */
export async function settleSkippedFeatureRun(
  data: DataLayer,
  featureKey: string,
  processKey: string,
  outcome: string,
  label: string,
): Promise<boolean> {
  if (processKey === "") return false;
  const res = await data
    .open()
    .exec(
      `UPDATE "feature_runs" SET "status" = 'skipped', "outcome" = ?, "delivery_label" = ?, "updated_at" = ? WHERE "feature_key" = ? AND "process_key" = ?`,
      [outcome, label, new Date().toISOString(), featureKey, processKey],
    );
  return res.changed > 0;
}

/** Guarded lease projection (issue #1071 review): write the observed agent lease only if the row is
 * still the SAME incarnation we read (same `process_key` + `status`). The poller awaits engine calls
 * between reading and writing, during which `startFeature` may re-seed the row; an unguarded write
 * would publish the old instance's worker onto the replacement run. Returns whether a row changed. */
export async function projectFeatureLease(
  data: DataLayer,
  featureKey: string,
  processKey: string | null,
  status: string,
  worker: string | null,
  leaseUntil: string | null,
): Promise<boolean> {
  const res = await data
    .open()
    .exec(
      `UPDATE "feature_runs" SET "active_worker" = ?, "lease_until" = ?, "updated_at" = ? WHERE "feature_key" = ? AND "process_key" IS ? AND "status" = ?`,
      [worker, leaseUntil, new Date().toISOString(), featureKey, processKey, status],
    );
  return res.changed > 0;
}

/** Outcome of {@link settlePrecheckedFeatureRun}: `settled` (this incarnation's row was written),
 *  `pending-key` (the row exists but `startFeature` has not yet published its `process_key`, so the
 *  decision must NOT be dropped — the caller retries), or `stale` (another incarnation / no row). */
export type PrecheckSettlement = "settled" | "pending-key" | "stale";

/** Settle a precheck decision against THIS job's incarnation, distinguishing the launch-window race
 *  (key not yet published — retry, PR #1258 review) from a replacement incarnation (never clobbered). */
export async function settlePrecheckedFeatureRun(
  data: DataLayer,
  featureKey: string,
  processKey: string,
  outcome: string,
  label: string,
): Promise<PrecheckSettlement> {
  if (await settleSkippedFeatureRun(data, featureKey, processKey, outcome, label)) return "settled";
  if (processKey === "") return "stale";
  const rows = await data.open().query<{ process_key: string | null }>(`SELECT "process_key" FROM "feature_runs" WHERE "feature_key" = ?`, [featureKey]);
  const key = rows[0]?.process_key;
  return rows.length > 0 && (key === null || key === undefined || key === "") ? "pending-key" : "stale";
}

/** Guarded fold for a KEYLESS run (issue #1089): a crash after the engine accepted a start but before
 * its key was saved leaves `process_key` NULL, so {@link foldCompletedFeatureRun}'s key predicate cannot
 * guard it. The incarnation marker is instead the exact row we observed — `process_key IS NULL` plus the
 * same `pr_key`, `status` and `updated_at`. A re-seed (`startFeature` resets `status` and stamps a fresh
 * `updated_at`) therefore matches zero rows, so recovery can never overwrite a newly seeded run. */
export async function foldKeylessFeatureRun(
  data: DataLayer,
  featureKey: string,
  observed: { prKey: string; status: FeatureRunStatus; updatedAt: string },
  status: string,
  label: string,
): Promise<boolean> {
  const res = await data
    .open()
    .exec(
      `UPDATE "feature_runs" SET "status" = ?, "delivery_label" = ?, "updated_at" = ? WHERE "feature_key" = ? AND "process_key" IS NULL AND "pr_key" = ? AND "status" = ? AND "updated_at" = ?`,
      [status, label, new Date().toISOString(), featureKey, observed.prKey, observed.status, observed.updatedAt],
    );
  return res.changed > 0;
}

/** A `feature_runs` row as seen through its derived tracking VIEW (`feature_runs__tracking`): the base
 * columns plus urban's ADR-0065 `derived_status`, which FOLDS the reconciler's terminal edge
 * (out-of-band terminate / in-app cancel → `abandoned`) over the worker-owned transient. Since urban
 * 0.81.0 the `instanceTracking` reconciler is a SOURCE, not a writer: it no longer stamps the terminal
 * onto base `status` on cancel/terminate — the terminal is recomputed on read as `derived_status`. */
export type TrackedFeatureRun = FeatureRun & { derived_status: string };

/** Read-only accessor over the feature-run derived tracking VIEW (`feature_runs__tracking`). Use this —
 * and read `derived_status`, NOT the base `status` — for the intake/admission idempotency
 * classification (issue #704), so a run whose engine instance was terminated out-of-band (base row
 * frozen at its last transient `running`/`escalated`/`awaiting_operator`) is correctly seen as
 * `abandoned` and RESUBMITTABLE. The view name + `derived_status` column resolve through
 * `derivedTrackingTable` (app/instanceTracking.ts), never a hard-coded name — mirroring `prsTracking`
 * (app/service.ts) and `plansTracking` (app/plan.ts). Writes stay on `featureRuns`. */
export const featureRunsTracking = (data: DataLayer) =>
  derivedTrackingTable<TrackedFeatureRun>(data, "feature_runs", "feature_key");

/** The discriminated outcome of a feature-run intake (issue #704). It distinguishes a genuine dispatch
 * from a short-circuit and from a no-op, so a submit that started NOTHING can never render as a bare
 * green success:
 *  - `started` — a fresh engine instance was dispatched (`processKey` set).
 *  - `already-active` — a non-terminal prior run for the same issue is still live, so the start
 *    short-circuited; no new instance was created and `processKey` is the live run's.
 *  - `noop-terminal` — the intake attempted a start but the engine returned NO instance key, so
 *    nothing was dispatched. Surfaced by the operation as a distinct non-success (a submit that
 *    dispatches no instance is not "Done"). */
export type FeatureStartOutcome = "started" | "already-active" | "noop-terminal";

/** The result of {@link startFeature} — a discriminated intake outcome (issue #704). `alreadyRunning`
 * is retained as a back-compat flag for existing callers/telemetry (true iff `outcome` is
 * `already-active`). A `type` alias (not an `interface`) because an object-literal type alias — with a
 * fully-known, final set of properties — is assignable to the generated OpenAPI response shape's index
 * signature, whereas an `interface` (open to declaration-merging) is not; this mirrors the inferred
 * sibling results. */
export type StartFeatureResult = {
  featureKey: string;
  outcome: FeatureStartOutcome;
  /** The dispatched instance key (`started`), the live run's key (`already-active`), or null
   * (`noop-terminal`). */
  processKey: string | null;
  /** True iff a non-terminal prior run short-circuited the start (`outcome === "already-active"`). */
  alreadyRunning: boolean;
  /** The base branch the run ACTUALLY targets: the admitted request base for `started`/`noop-terminal`,
   *  but the LIVE run's persisted `base_branch` for `already-active` (the request did not change it). */
  baseBranch: string;
  /** The settings seeded on the instance this request started (issue #1059); absent on `already-active`. */
  effective?: EffectiveSettings;
  /** `already-active` only: true when this request's explicit `autoResolveEscalations: true` opt-in is
   *  in effect on the live run (adopted now, or already set) — issue #1357. */
  autoResolveEscalationsAdopted?: boolean;
};

/** The deterministic task id for a single-issue run — the implementation agent branches
 * `feat/<task.id>` (see resources/prompts/feature.md), so it MUST be derivable from the issue alone
 * and stable across a resume. The PR is opened on the target repo, so the issue number
 * alone is unambiguous within it. */
export function featureTaskId(issueNumber: number): string {
  return `issue-${issueNumber}`;
}

/** Register/refresh the feature-run aggregate (idempotent on `feature_key`) and start
 * `feature.bpmn`. Mirrors startPlan: an already-running run for the same issue
 * short-circuits; a settled prior run is restarted in place. `baseBranch` is admitted at
 * the operation edge (`admitPlan`, ADR 0003) exactly as the epic path — this seam only
 * normalizes it again defensively before seeding the brief. */
/** Per-feature-key launch serialization (issue #810 §A). The intake path writes the row to
 * `running`/`process_key=null` BEFORE awaiting `createInstance` (load-bearing for the #808 fold guard),
 * and the already-active guard is deliberately null-blind (a keyless row is a resubmittable phantom,
 * #704). Without serialization an interleaved concurrent `startFeature` for the SAME key — reachable
 * via the `startFeature` MCP tool — read that keyless row inside the window, bypassed the guard and
 * launched a DUPLICATE instance that overwrote and orphaned the first. Chaining every launch for a key
 * makes the whole read→classify→re-seed→createInstance→install-key sequence atomic with respect to
 * other launches of that key: the next caller only reads AFTER the prior launch installed its
 * `process_key`, so it classifies `already-active`. This is the intake twin of `withPrSubmitLock`
 * (app/service.ts), which closes the same TOCTOU shape on the convergence-enrollment path (§C). */
export { resetFeatureLaunchLocksForRestart, withFeatureLaunchLock };

/** Optional start inputs (issue #1723). `prefetched` carries the issue title/labels the caller already
 *  read OUTSIDE the per-repo lock, so the lock is held only for the critical section; `timings`
 *  collects per-phase latencies for the one per-start timing log line. */
export interface StartFeatureOptions {
  /** Issue #1189: who submitted the run and who owns its escalations (from the verified caller). */
  ownership?: EscalationOwnership;
  /** Issue #2053: the priority given at the door; absent = the issue's priority label. */
  priority?: number;
  prefetched?: { title: string | null; labels: string[] };
  timings?: StartTimings;
  /** Issue #1409: the epic this run joins (a follow-up dispatched from an epic's run). */
  epicKey?: string | null;
}

export function startFeature(
  data: DataLayer,
  engine: EngineClient,
  parsed: ParsedIssue,
  baseBranch: string,
  converge: boolean,
  autoMerge: boolean,
  customInstructions: string | null = null,
  readiness: FeatureReadinessOptions = {},
  humanApproval = false,
  autoResolveEscalations: boolean | undefined = undefined,
  agentSlaOverride: string | null = null,
  exclusive = false,
  opts: StartFeatureOptions = {},
): Promise<StartFeatureResult> {
  // Per-repo admission mutex (PR #1331), inside the per-feature launch lock: the liveness check,
  // restart/re-seed and instance creation are one admission the lock reconciler never interleaves a grant into.
  // Lock-free pre-check (issue #1666): a start that would be REFUSED (already active, its PR run still in
  // flight or being handed off) creates nothing, so it need not queue behind every other holder of the
  // per-repo lock. Only refusals short-circuit here; anything that might create an instance still goes
  // through the locks, where `startFeatureSerialized` re-runs the same checks race-safely.
  // The GitHub reads (issue title, size labels) are unbounded I/O, so they run BEFORE the repo mutex
  // (issue #1366): held across them, a slow read would stall every other admission of the repo (e.g.
  // the poller's `submitPr` enrollment) behind this start. A caller that already prefetched them
  // (issue #1723) is reused as-is.
  return precheckFeatureRefusal(data, parsed, autoResolveEscalations).then((refused) => {
    if (refused) return refused;
    return withFeatureLaunchLock(parsed.planKey.toLowerCase(), async () => {
      const token = process.env.GITHUB_TOKEN ?? "";
      const prefetched =
        opts.prefetched ??
        (await timePhase(opts.timings, "githubReads", async () => {
          const [title, labels] = await Promise.all([
            fetchIssueTitle(parsed.repo, parsed.number, token),
            agentSlaOverride && opts.priority !== undefined ? Promise.resolve<string[]>([]) : fetchIssueLabels(parsed.repo, parsed.number, token),
          ]);
          return { title, labels };
        }));
      // Started AFTER the async precheck and reads so their latency is not reported as lock contention.
      const lockQueuedAt = Date.now();
      return withRepoLock(
        parsed.repo,
        () => {
          if (opts.timings) opts.timings.phases.lockWait = (opts.timings.phases.lockWait ?? 0) + (Date.now() - lockQueuedAt);
          return timePhase(opts.timings, "admission", () =>
            withRunStart([parsed.planKey], () => startFeatureSerialized(data, engine, parsed, baseBranch, converge, autoMerge, customInstructions, readiness, humanApproval, autoResolveEscalations, agentSlaOverride, exclusive, { ...opts, prefetched })),
          );
        },
        "start-feature",
      );
    });
  });
}

/** A start refused because the feature (or its PR run) is still in flight — nothing was created. The
 *  start operation maps it to HTTP 409 Conflict (issue #1666), not a 500. */
export class FeatureStartRefusedError extends Error {
  override readonly name = "FeatureStartRefusedError";
}


/** The ONE live-run predicate for admission: a dispatched run whose derived edge is non-terminal, or an
 *  `opened` incarnation the engine has not yet completed (issue #810 §B). */
function isLiveFeatureRun(t: TrackedFeatureRun | undefined | null): t is TrackedFeatureRun & { process_key: string } {
  return (
    !!t &&
    t.process_key != null &&
    (!FEATURE_TERMINAL_STATUSES.some((s) => s === t.derived_status) || (t.derived_status === "opened" && t.engine_completed_at == null))
  );
}

/** The ONE PR-run refusal classification (handoff pending / PR run in flight), shared by the lock-free
 *  pre-check and the under-lock re-check. Returns the refusal error, or null to proceed. Read-only. */
async function prRunRefusal(data: DataLayer, planKey: string, t: TrackedFeatureRun | undefined | null): Promise<FeatureStartRefusedError | null> {
  if (!t?.pr_key) return null;
  const childPr = await derivedTrackingTable<{ derived_status: string }>(data, "pull_requests", "pr_key").get(t.pr_key);
  // A MISSING PR row is not evidence of settledness (issue #1364 review): `pr.converge-feature` writes
  // `converging` + `pr_key` BEFORE it enrolls the PR, so a redispatch in that window would clear the
  // association and release the parent's cover while the original handoff is still running.
  if (!childPr && t.derived_status === "converging") {
    return new FeatureStartRefusedError(
      `startFeature(${planKey}): its PR run ${t.pr_key} is still being handed off (no PR run recorded yet) — ` +
        "wait for the handoff to enroll it, then retry.",
    );
  }
  if (childPr && activeStatusesFor("pull_requests").some((s) => s === childPr.derived_status)) {
    return new FeatureStartRefusedError(
      `startFeature(${planKey}): its PR run ${t.pr_key} is still in flight — ` +
        "wait for that PR to merge or be abandoned (or cancel it) before re-dispatching this issue.",
    );
  }
  return null;
}

/** Lock-free, read-only refusal pre-check (issue #1666). Throws a refusal, resolves an `already-active`
 *  result ONLY when the under-lock path would write nothing (no auto-resolve opt-in adoption or
 *  provenance write), else resolves null so the caller takes the locked path. */
export async function precheckFeatureRefusal(
  data: DataLayer,
  parsed: ParsedIssue,
  autoResolveEscalationsArg: boolean | undefined,
): Promise<StartFeatureResult | null> {
  const t = await featureRunsTracking(data).get(parsed.planKey);
  if (isLiveFeatureRun(t)) {
    const incoming = resolveAutoResolveEscalations(autoResolveEscalationsArg, process.env, parsed.repo);
    if (incoming.source === "explicit") return null;
    const current = { flag: t.auto_resolve_escalations, source: await readAutoResolveEscalationsSource(data, `feature:${parsed.planKey}`) };
    if (adoptsAutoResolveEscalations(incoming, current)) return null;
    return { featureKey: parsed.planKey, outcome: "already-active", processKey: t.process_key, alreadyRunning: true, baseBranch: t.base_branch };
  }
  const refusal = await prRunRefusal(data, parsed.planKey, t);
  if (refusal) throw refusal;
  // An unresolved convergence handoff with no PR key yet: the under-lock path defers it read-only
  // (no cover release, no write) via the SAME canonical liveness predicate, so answer it here too.
  if (t && t.process_key != null && !t.pr_key) {
    const { featureRunLiveness } = await import("./repoLockReconciler.ts");
    if (featureRunLiveness(t, undefined) === "unknown") {
      return { featureKey: parsed.planKey, outcome: "already-active", processKey: t.process_key, alreadyRunning: true, baseBranch: t.base_branch };
    }
  }
  return null;
}

/** Issue #1413: find the engine instance a crashed launch created for a keyless `running` row, and
 *  install its key. The launch seeds `featureKey` + `launchedAt` (the row's `launched_at`, written
 *  BEFORE `createInstance`), so an ACTIVE instance carrying both is exactly that launch. Returns the
 *  adopted key; `"pending"` when no instance is found yet but the launch is younger than
 *  {@link FEATURE_LAUNCH_RECONCILE_GRACE_MS} (the variable read model is eventually consistent, so a
 *  just-landed launch may not be searchable — re-launching then would duplicate it); or null when the
 *  row is not keyless-running or the grace has passed with no such instance (a launch that never landed
 *  is safely re-launched; the #704 no-instance path clears `launched_at`, so it never waits). */
export async function recoverLostLaunch(
  data: DataLayer,
  engine: Pick<EngineClient, "searchVariables" | "searchProcessInstances">,
  featureKey: string,
  row: { status?: string | null; process_key?: string | null; launched_at?: string | null } | null | undefined,
  nowMs: number = Date.now(),
): Promise<string | "pending" | null> {
  if (!row || row.process_key != null || row.status !== "running" || !row.launched_at) return null;
  const launches = await engine.searchVariables({ name: "launchedAt", value: JSON.stringify(row.launched_at) });
  const candidates = [...new Set(launches.filter((v) => v.scopeKey === undefined || String(v.scopeKey) === String(v.processInstanceKey)).map((v) => String(v.processInstanceKey)))];
  for (const key of candidates) {
    const owner = await engine.searchVariables({ processInstanceKey: key, name: "featureKey" });
    if (!owner.some((v) => v.value === JSON.stringify(featureKey))) continue;
    const live = await engine.searchProcessInstances({ processInstanceKeys: [key] });
    if (!live.some((i) => String(i.processInstanceKey) === key && i.state === "ACTIVE")) continue;
    // CAS on the still-keyless generation, so a concurrent re-seed is never overwritten.
    data
      .source()
      .db.run("UPDATE feature_runs SET process_key = ? WHERE feature_key = ? AND process_key IS NULL AND launched_at = ?", [key, featureKey, row.launched_at]);
    const now = await featureRuns(data).get(featureKey);
    return now?.process_key === key ? key : null;
  }
  const age = nowMs - Date.parse(row.launched_at);
  return Number.isFinite(age) && age < FEATURE_LAUNCH_RECONCILE_GRACE_MS ? "pending" : null;
}

/** Issue #1413 review: how long a keyless launch must age before an engine search that finds NO
 *  instance for it is trusted as "the launch never landed" (mirrors the follow-up review-claim grace). */
export const FEATURE_LAUNCH_RECONCILE_GRACE_MS = 5 * 60_000;

async function startFeatureSerialized(
  data: DataLayer,
  engine: EngineClient,
  parsed: ParsedIssue,
  baseBranch: string,
  converge: boolean,
  autoMerge: boolean,
  customInstructions: string | null = null,
  readiness: FeatureReadinessOptions = {},
  humanApproval = false,
  autoResolveEscalationsArg: boolean | undefined = undefined,
  agentSlaOverride: string | null = null,
  exclusive = false,
  opts: StartFeatureOptions = {},
): Promise<StartFeatureResult> {
  // Intake-time readiness gate (issue #295): the probes the run must satisfy before it implements,
  // and the bound its preflight escalation timers fire off. Both are load-bearing together —
  // `pr.readiness-probe` rejects a blank `probeTimeout` and the preflight timers read `=probeTimeout`
  // — so a non-empty probe set seeded without a bound would incident at runtime. Fail fast at the
  // start door instead (mirroring `startPlan`); `parseFeatureReadiness` always derives the two
  // together, so this only fires for a mis-seeded direct caller.
  const readinessProbes = readiness.probes && readiness.probes.length > 0 ? readiness.probes : null;
  if (readinessProbes && (readiness.probeTimeout ?? "").trim() === "") {
    throw new Error(
      `startFeature(${parsed.planKey}): ${readinessProbes.length} readiness probe(s) seeded without a ` +
        "probeTimeout — the preflight escalation timers (=probeTimeout) and pr.readiness-probe both require " +
        "a non-blank bound. Derive it via parseFeatureReadiness before starting a gated feature.",
    );
  }
  if (readinessProbes && (readiness.probePollEvery ?? "").trim() === "") {
    throw new Error(
      `startFeature(${parsed.planKey}): ${readinessProbes.length} readiness probe(s) seeded without a ` +
        "probePollEvery — the preflight retry timers (=probePollEvery) require a non-blank cadence. " +
        "Derive it via parseFeatureReadiness before starting a gated feature.",
    );
  }
  // Operator free-text steering for the implementation agent (issue #172 follow-on): blank/absent →
  // null so the implement task's `appendPrompt` FEEL (`customInstructions = null`) skips the block
  // rather than appending an empty "Operator custom instructions" heading.
  const instructions = typeof customInstructions === "string" && customInstructions.trim() !== ""
    ? customInstructions.trim()
    : null;
  const table = featureRuns(data);
  // ADR-0065: classify "already running" on the DERIVED terminal edge, not the base transient. A
  // feature run whose engine instance was terminated out-of-band (or by an ordinary in-app cancel —
  // derive-only under urban 0.81.0) has a base row frozen at its last worker transient
  // (`running`/`escalated`/`awaiting_operator`) but a `feature_runs__tracking.derived_status` of
  // `abandoned`. Reading the base `status` here wedged a terminated run `alreadyRunning` forever —
  // returning a green success while dispatching NO instance (issue #704, the feature-side twin of the
  // `submitPr` / epic re-admission wedges #503 fixed; this intake reader was the one #503 omitted).
  // Route the idempotency gate through the derived view so a terminated run is correctly seen terminal
  // and RESUBMITTABLE; a non-terminal derived edge still short-circuits (a genuinely-live run cannot
  // be double-started). ONE read through the tracking VIEW serves both this classification and the
  // insert-vs-update decision below: it re-exports every base column (so it doubles as the "exists?"
  // check and the `process_key` source) plus `derived_status`, so a second base-table round trip is
  // redundant.
  let trackedExisting = await featureRunsTracking(data).get(parsed.planKey);
  // Issue #1413: a keyless `running` row whose launch may have LANDED on the engine before the host
  // died (the `createInstance` response was lost, so `process_key` was never installed). Recover the
  // instance by its launch generation instead of launching a duplicate, then continue through the
  // canonical live-run branch below (opt-in adoption, provenance) exactly like any live run.
  const recovered = await recoverLostLaunch(data, engine, parsed.planKey, trackedExisting);
  if (recovered === "pending") {
    throw new FeatureStartRefusedError(
      `startFeature(${parsed.planKey}): its previous launch (${trackedExisting?.launched_at}) is not yet visible on the engine — ` +
        "retry shortly; a launch still unseen after the reconcile grace is re-launched.",
    );
  }
  if (recovered) trackedExisting = await featureRunsTracking(data).get(parsed.planKey);
  // A row with a null `process_key` never had an engine instance dispatched, so it is NEVER a live
  // run — treat it as non-active for admission. This is load-bearing for the `noop-terminal` path
  // (issue #704): a start the engine accepted without returning an instance key leaves a base row at
  // `running`/`process_key: null` whose `derived_status` folds to the non-terminal base `running`
  // (there is no terminated instance to fold to `abandoned`). Without this guard that phantom row
  // would short-circuit every retry as `already-active`, wedging resubmission forever even though
  // nothing was ever dispatched.
  if (isLiveFeatureRun(trackedExisting)) {
    // Live opt-in (issue #1357): an EXPLICIT `autoResolveEscalations: true` adopted onto a live run sets
    // the durable subject-row flag the steward's eligibility reads — the feature twin of `nwf converge`
    // adopting the opt-in onto a live PR loop (`submitPrCritical`). Monotonic: never cleared here. Resolves
    // exactly like a fresh submit via the ONE shared rule, so the project default is inherited too.
    const incoming = resolveAutoResolveEscalations(autoResolveEscalationsArg, process.env, parsed.repo);
    const liveCurrent = {
      flag: trackedExisting.auto_resolve_escalations,
      source: await readAutoResolveEscalationsSource(data, `feature:${parsed.planKey}`),
    };
    // The read above only PREDICTS the transition; each write below re-checks its own preconditions
    // atomically (PR #1371 review), so a concurrent HTTP/MCP request that changed the flag/source in
    // between makes the stale write a no-op instead of enabling the steward over an explicit opt-out.
    let adopt = false;
    if (adoptsAutoResolveEscalations(incoming, liveCurrent)) {
      adopt = await adoptAutoResolveOnLiveFeatureRun(data, parsed.planKey, trackedExisting.process_key, incoming.source);
      const now = await featureRuns(data).get(parsed.planKey);
      if (!adopt && now?.process_key !== trackedExisting.process_key) {
        // Incarnation-guarded CAS: a cancel + re-admission replaced the row in between (MCP admissions
        // bypass the HTTP lock) — never switch the steward on for a replacement run.
        throw new Error(
          `startFeature(${parsed.planKey}): the live run ${trackedExisting.process_key} was replaced concurrently ` +
            "before autoResolveEscalations could be adopted — nothing was changed; retry the request.",
        );
      }
    } else if (incoming.source === "explicit") {
      // Same-value explicit request (or explicit true on an already-on run): persist `explicit`
      // provenance, guarded on the incarnation AND the flag value, so a later omitted-field retry
      // inherits it instead of re-defaulting.
      if (incoming.value) await recordLiveFeatureAutoResolveSource(data, parsed.planKey, trackedExisting.process_key, "explicit");
      else await promoteLiveFeatureAutoResolveSource(data, parsed.planKey, trackedExisting.process_key, false);
    }
    return {
      featureKey: parsed.planKey,
      outcome: "already-active",
      processKey: trackedExisting.process_key,
      alreadyRunning: true,
      baseBranch: trackedExisting.base_branch,
      ...(adopt || autoResolveEscalationsArg === true ? { autoResolveEscalationsAdopted: true } : {}),
    };
  }
  // A settled feature run whose handed-off PR run is still in flight must not be re-dispatched (issue
  // #1316 review): re-seeding clears `pr_key`, the association the PR's terminal release uses to free the
  // hold the feature run retains for it — stranding an exclusive lock or stripping its protection.
  // ONE classification shared with the lock-free pre-check (issue #1666) — re-run here under the locks.
  const prRefusal = await prRunRefusal(data, parsed.planKey, trackedExisting);
  if (prRefusal) throw prRefusal;
  // The PR settled, but its terminal cleanup (which frees the hold this feature retained for it) runs
  // AFTER the terminal status write and can fail (issue #1364 review). Release that retained cover now and
  // confirm it is gone BEFORE re-seeding clears `pr_key` — otherwise the hold is orphaned for good.
  if (trackedExisting?.pr_key && !(await releaseSettledChildPrCover(data, engine, parsed.planKey, trackedExisting.pr_key))) {
    throw new Error(
      `startFeature(${parsed.planKey}): the repository hold retained for its settled PR run ${trackedExisting.pr_key} ` +
        "could not be released — nothing was changed; retry the request.",
    );
  }
  // An unresolved convergence handoff (e.g. `converging` before the worker enrolled its PR) is still in
  // flight: the old worker may yet enroll and merge that PR. Restarting now would drop its exclusive
  // lock with no terminal evidence, so defer — the SAME liveness predicate the lock reconciler uses.
  if (trackedExisting && trackedExisting.process_key != null) {
    const ownPr = trackedExisting.pr_key ? await data.table("pull_requests", "pr_key").get(trackedExisting.pr_key) : undefined;
    // Lazy import: repoLockReconciler imports this module, so a static import would be an init-order cycle.
    const { featureRunLiveness } = await import("./repoLockReconciler.ts");
    if (!ownPr && featureRunLiveness(trackedExisting, undefined) === "unknown") {
      return {
        featureKey: parsed.planKey,
        outcome: "already-active",
        processKey: trackedExisting.process_key,
        alreadyRunning: true,
        baseBranch: trackedExisting.base_branch,
      };
    }
  }
  const base = normalizeBaseBranch(baseBranch);
  // Escalation-steward opt-in (issue #889) resolved against the project default (issue #1357).
  // A retry/re-seed of a tracked run inherits its RECORDED explicit choice when this request omits the
  // field (PR #1371 review): the project default never re-defaults an operator's explicit opt-out.
  const autoResolve = inheritExplicitAutoResolveEscalations(
    resolveAutoResolveEscalations(autoResolveEscalationsArg, process.env, parsed.repo),
    trackedExisting
      ? { flag: trackedExisting.auto_resolve_escalations, source: await readAutoResolveEscalationsSource(data, `feature:${parsed.planKey}`) }
      : null,
  );
  const autoResolveEscalations = autoResolve.value;
  // Per-run agent SLA (issue #1160): explicit > issue size label > global default, resolved through the
  // ONE resolver. Validated BEFORE any write so an invalid/over-cap request never leaves a half-started
  // row. The label read is best-effort (no labels ⇒ the default), like the title fetch below.
  const labels =
    agentSlaOverride && opts.priority !== undefined
      ? []
      : opts.prefetched
        ? opts.prefetched.labels
        : await timePhase(opts.timings, "githubReads", () => fetchIssueLabels(parsed.repo, parsed.number, process.env.GITHUB_TOKEN ?? ""));
  const agentSla = resolveAgentSla({ explicit: agentSlaOverride, labels });
  const priority = resolvePriority(opts.priority, labels) ?? NORMAL_PRIORITY;
  const implementSla = agentSlaForJobType(agentSla, "senior:feature");
  const ts = now();
  // Human-readable identity for the feature grids (issue #248): fetch the issue title best-effort
  // and coalesce to the `owner/repo#N` key so `feature_runs.title` is ALWAYS non-blank (see the
  // interface note); a blank/whitespace fetch counts as missing. A fetch failure never blocks the
  // start (`fetchIssueTitle` returns null on any error).
  const title = coalesceTitle(
    opts.prefetched
      ? opts.prefetched.title
      : await timePhase(opts.timings, "githubReads", () => fetchIssueTitle(parsed.repo, parsed.number, process.env.GITHUB_TOKEN ?? "")),
    parsed.planKey,
  );
  if (trackedExisting) {
    // Issue #1319: the prior (terminal) incarnation's lock rows may be keyed by the process key this
    // re-seed NULLs; once it moves on the reconciler could never resolve them again, so release them.
    const priorIds = [trackedExisting.process_key ?? "", parsed.planKey];
    // Any handed-off PR has settled and its retained cover was released above (issue #1364), so the
    // prior incarnation's rows are tombstoned outright.
    await releaseRepoLocksOf(data, priorIds);
    // The re-seed below nulls `pr_key`: first freeze the previous run's follow-up policy onto its
    // not-yet-harvested PR, so this run's override can never re-policy that PR (issue #1259 review).
    await freezeFollowUpPolicyOntoPr(data, parsed.planKey, trackedExisting.pr_key);
    // …and keep that PR discoverable with its parent settings (a raise-only PR has no other record).
    await recordPriorRunPr(data, { ...trackedExisting, feature_key: parsed.planKey });
    // Snapshot the replaced incarnation's epic membership onto its PR BEFORE the update below clears
    // `pr_key`, so an interruption between the two writes never strands follow-ups of that prior PR
    // without the epic they were produced in (the retry re-reads the still-present `pr_key`).
    await snapshotPriorEpicMembership(data, parsed.planKey, trackedExisting.pr_key, ts);
    await table.update(parsed.planKey, {
      status: "running",
      base_branch: base,
      issue_url: parsed.url,
      title,
      // Clear the OLD process key ATOMICALLY with the status reset (issue #808). The re-seed flips the
      // row back to `running` but does not install the new process key until AFTER `createInstance`
      // returns below; leaving the stale `process_key` in place across that await opens a TOCTOU window
      // where the poller's guarded fold (`foldCompletedFeatureRun`, keyed on the OLD process_key +
      // `status='running'`) would still match this fresh incarnation and terminalize it to
      // `opened`/`skipped`. Nulling it here — exactly as the insert branch below does — makes that
      // guard match zero rows during the window, so the race collapses to a no-op. The new key is
      // written back once the instance is created.
      //
      // The OTHER window this opens — a concurrent `startFeature` for the same key reading the keyless row
      // and launching a duplicate — is closed by `withFeatureLaunchLock` (issue #810 §A).
      process_key: null,
      pr_key: null,
      // Issue #1071 review: drop the prior incarnation's projected agent lease atomically with the
      // process-key reset, so the new run's lookup never shows the old agent.
      active_worker: null,
      lease_until: null,
      converge: converge ? 1 : 0,
      auto_merge: autoMerge ? 1 : 0,
      human_approval: humanApproval ? 1 : 0,
      auto_resolve_escalations: autoResolveEscalations ? 1 : 0,
      // Operator steering (issue #956 review): persist the trimmed text BEFORE the instance/handoff
      // exists, so a poller-driven convergence (re-)enrollment recovers it with no job variables.
      custom_instructions: instructions,
      outcome: null,
      delivery_label: null,
      // Clear the operator tick-off so a re-dispatched run is NOT silently dropped into History when
      // it next settles: a stale `acknowledged_at` from the prior terminal run would make
      // `deriveListBucket` flip the row to 'history' the moment it completes again, skipping the
      // intended operator dismissal. A fresh run must re-earn its tick-off.
      acknowledged_at: null,
      // A fresh incarnation re-earns its engine-completion marker (issue #810 §B).
      engine_completed_at: null,
      launched_at: ts,
      updated_at: ts,
    });
  } else {
    await table.insert({
      feature_key: parsed.planKey,
      repo: parsed.repo,
      issue_number: parsed.number,
      issue_url: parsed.url,
      title,
      base_branch: base,
      status: "running",
      process_key: null,
      pr_key: null,
      converge: converge ? 1 : 0,
      auto_merge: autoMerge ? 1 : 0,
      human_approval: humanApproval ? 1 : 0,
      auto_resolve_escalations: autoResolveEscalations ? 1 : 0,
      // Operator steering (issue #956 review): durable from the start so the convergence handoff
      // survives a worker/poller enrollment race or an interrupted handoff.
      custom_instructions: instructions,
      outcome: null,
      delivery_label: null,
      created_at: ts,
      launched_at: ts,
      updated_at: ts,
    });
  }
  // Issue #1409: record the run's epic membership (a follow-up dispatched from an epic's run). A fresh
  // incarnation's membership is its own — a re-seed with no epic drops the prior run's.
  const members = data.table<{ feature_key: string; epic_key: string; joined_at: string }>("epic_member_runs", "feature_key");
  const membership = await members.get(parsed.planKey);
  if (opts.epicKey) {
    if (membership) await members.update(parsed.planKey, { epic_key: opts.epicKey, joined_at: ts });
    else await members.insert({ feature_key: parsed.planKey, epic_key: opts.epicKey, joined_at: ts });
  } else if (membership) {
    await members.delete(parsed.planKey);
  }
  // Persist the opt-in's origin (PR #1371 review) so a later live resubmission that omits the field can't
  // widen an explicit opt-out via the project default.
  await recordAutoResolveEscalationsSource(data, `feature:${parsed.planKey}`, autoResolve.source);
  // Mark the run lock-aware before its instance starts (issue #1315 review): its pre-acquire readiness
  // wait must never count as an implicit legacy holder of the repo lock.
  await admitRepoLock(data, { repo: parsed.repo, runKey: parsed.planKey, now: ts });
  const taskId = featureTaskId(parsed.number);
  // Pre-PR feature branch (issue #684): the deterministic `feat/<task.id>` the harness creates off the
  // base for the implementation agent (the agent-guide's `feat/*` convention), matching `task.id`.
  // Derived via the ONE canonical `sliceBranchCreate` (issue #945) so the whole-run feature seed and the
  // epic plan-fanout's per-slice emission can never drift into two branch-naming sources. A single-issue
  // task id is always `issue-<number>`, so the derivation is never null here.
  const prePrBranch = sliceBranchCreate(taskId) ?? `feat/${taskId}`;
  const seeded = {
    featureKey: parsed.planKey,
    // The start's key at the pr-slot-gate (issue #2052), its lock run key.
    prSlotKey: parsed.planKey,
    repo: parsed.repo,
    // The parent issue reference (`owner/repo#123`) the agent reads for context (`issueReadCommand`).
    issue: parsed.planKey,
    issueNumber: parsed.number,
    issueUrl: parsed.url,
    // The single slice the implementation agent builds. `task.prompt` is its primary instruction
    // (resources/prompts/feature.md); `task.id` fixes its deterministic branch `feat/<task.id>` across a
    // resume. Unlike an epic, there is no planner — the whole issue IS the slice.
    task: {
      id: taskId,
      title: parsed.planKey,
      prompt:
        `Implement the GitHub issue ${parsed.planKey} end to end. Read it in full first ` +
        `(\`${issueReadCommand(parsed.number, parsed.repo)}\` — body AND every comment; operator comments are scope), implement it completely, ` +
        `and open exactly one pull request that closes it.`,
    },
    // Follow-on knobs, read by the record/converge workers. `autoMerge` is the canonical
    // positive merge intent (issue #916), threaded to `submitPr` as-is: converge-only stops at
    // `converged`; auto-merge drives the merge-loop. `converge=false` ⇒ merge is moot.
    converge,
    autoMerge,
    // Park the converged PR at a human approval user task before the merge-loop (issue #826).
    humanApproval,
    // Opt-in escalation steward (issue #889): seeded as an engine-owned process variable so the
    // run's escalations carry the opt-in, AND persisted on the `feature_runs` row (above) — the
    // steward's eligibility derivation reads the ROW (the durable source), so an agent-completion
    // clobber of the variable can never silently opt a run in or out (#887/#888).
    autoResolveEscalations,
    autoResolveEscalationsSource: autoResolve.source,
    // Repo-lock mode (issue #1315): feature.bpmn `lock-acquire` requests a shared lock by default, an
    // exclusive one when the run was started with `exclusive: true` (`nwf start feature --exclusive=true`).
    lockMode: exclusive ? "exclusive" : "shared",
    // A single-issue feature run OWNS its issue (the whole issue is the slice), so the agent may
    // claim it with a "starting work" comment on a first run (resources/prompts/feature.md). Epic slices
    // (plan-fanout) deliberately DO NOT set this — their `issue` is the shared parent epic, which
    // must never be claimed per-slice.
    claimIssue: true,
    // The launch generation persisted on the row (`launched_at`) BEFORE this instance exists: the claim
    // worker fences a replaced launch's delayed job with it while `process_key` is unbound (PR #1669).
    launchedAt: ts,
    // Seed the agent-result variables so the escalation loop + record worker can reference them
    // before the first `senior:feature` job completes (the harness merges the real values in).
    answer: null,
    status: null,
    question: null,
    summary: null,
    pr: null,
    // Escalation SLA + optional assignee — identical to the epic path (plan-fanout), read by the
    // `feature-escalation` user task's interrupting timer boundary and assignment definition.
    escalationSlaTimeout: ESCALATION_SLA_TIMEOUT,
    // Bound on the repo-lock wait (issue #1318): the `lock-wait` subprocess's drain-timeout boundary.
    lockDrainTimeout: LOCK_DRAIN_TIMEOUT,
    // Bound on one "wait" answer to the issue-claim lock warning (issue #1349): the `claim-wait`
    // subprocess's timer boundary re-escalates once it runs out.
    claimWaitTimeout: CLAIM_WAIT_TIMEOUT,
    escalationAssignee: opts.ownership?.escalationAssignee ?? null,
    // Issue #1189: the submitter and the repo team that may answer this run's escalations.
    submittedBy: opts.ownership?.submittedBy ?? null,
    escalationCandidateGroup: opts.ownership?.escalationCandidateGroup ?? DEFAULT_ESCALATION_GROUP,
    // Agent-task liveness SLA (issue #849): bounds the implement-cell's external agent task
    // (`implement-task`) — its interrupting timer boundary evaluates `=agentSlaTimeout` at timer
    // creation, so a hung or looping implementation agent escalates instead of parking forever.
    // Per-run override (issue #1160): the resolved budget (explicit > size label > default); its source
    // is persisted on `run_agent_sla` (shown on the feature page, named in the SLA escalation).
    agentSlaTimeout: agentSla.timeout,
    // Issue #2053: every job of the run, and of the processes it calls, takes this as its job priority.
    priority: priority.priority,
    agentSlaSource: agentSla.source,
    // Issue #1336: the implement job (`senior:feature`) gets its own per-type budget (default PT6H)
    // unless the run's budget is explicit or label-driven. feature.bpmn maps it into the
    // implement-cell's `agentSlaTimeout`; every other boundary keeps reading `agentSlaTimeout`.
    implementAgentSlaTimeout: implementSla.timeout,
    implementAgentSlaSource: implementSla.source,
    // Base branch (ADR 0003): the branch the agent branches off and opens its PR against. The
    // brief rides `appendPrompt` in the implement task, exactly like the epic implementer.
    baseBranch: base,
    baseBranchBrief: renderBaseBranchBrief(base),
    // Optional operator steering, appended to the implement agent's prompt via the implement
    // task's `appendPrompt` FEEL (feature.bpmn). Null when none was supplied; persists on the
    // instance so it also rides the answer-loop redispatch back into the same implement task.
    customInstructions: instructions,
    // Intake-time readiness gate (issue #295): the leading preflight the feature run parks on until
    // every declared probe goes green (feature.bpmn `gw-readiness` → `readiness-preflight`). A
    // submission with NO readiness carries `null` here, so the gateway routes straight to
    // `ensure-base-branch` and the run implements immediately — behaviour unchanged for today's
    // features. `probeTimeout` bounds the preflight's escalation timers (derived once from the same
    // probes); `gateKey` is the non-blank correlation key the probe worker publishes
    // `readiness-ready` on (required even in the preflight, which reads the probe's synchronous
    // result); `resolvedArtifacts` is filled by the preflight on green — the exact `pkg@version`s
    // first carrying each awaited capability — and rides the implement task's `appendPrompt` so the
    // agent bumps the consumer dependency to exactly the bound version. Seeded `null` so a
    // gate-less run still resolves the variable in that FEEL instead of raising an incident.
    readinessProbes,
    probeTimeout: readinessProbes ? (readiness.probeTimeout ?? null) : null,
    probePollEvery: readinessProbes ? (readiness.probePollEvery ?? null) : null,
    gateKey: readinessProbes ? `feature-readiness:${parsed.planKey}` : null,
    resolvedArtifacts: null,
    // Stage 0 transcript correlation (#543): the transcript-endpoint base the `implement-task` agent
    // worker appends its jobKey-scoped stream to, to emit a `transcriptUrl` output variable that
    // links this feature run to its agent transcript in Nano Explorer (feature.bpmn `implement-task`
    // ioMapping). Read down into the job via `=transcriptUrlBase`.
    [TRANSCRIPT_URL_BASE_VAR]: transcriptUrlBaseFor(),
    // Host-git provisioning (c8ctl, issue #684): deliver the repository envelope so the
    // `senior:feature` implementation agent gets an ISOLATED throwaway clone instead of inheriting
    // the worker's launch dir (which, with several copilot workers on one host, means concurrent
    // implementation jobs share — and clobber — one checkout, violating the durable-resume design).
    // A feature run is PRE-PR: there is no head branch yet, so the harness checks out the BASE
    // branch (`ref = base`) and creates the deterministic `feat/<task.id>` feature branch itself
    // (`branchCreate`), matching the agent-guide's `feat/*` convention. This is a fan-out seed, so it
    // is REQUIRED (issue #729): `parsed.repo` is regex-bound (`parseIssue`) and `base` is
    // `normalizeBaseBranch`-validated non-blank, so the `requireRepoEnvelopeVars` guard never trips
    // here — but it turns an unresolved repo/base into a HARD launch failure rather than a silent `{}`
    // that would degrade the agent to the shared launch dir.
    ...requireRepoEnvelopeVars(parsed.repo, base, null, null, prePrBranch),
  };
  await recordRunAgentSla(data, parsed.planKey, agentSla, implementSla);
  await recordRunPriority(data, parsed.planKey, priority);
  // Issue #1940: attribution is persisted (or cleared) BEFORE the instance exists, then bound to it.
  await persistSubmitterBeforeLaunch(data, { kind: "feature", subjectKey: parsed.planKey }, opts.ownership, parsed.repo);
  const { processInstanceKey } = await timePhase(opts.timings, "engineCreate", () =>
    engine.createInstance({ processDefinitionId: FEATURE_PROCESS_ID, variables: seeded }),
  );
  const processKey = processInstanceKey == null ? null : String(processInstanceKey);
  if (processKey != null) {
    await table.update(parsed.planKey, { process_key: processKey, updated_at: now() });
    await bindSubmitterProcess(data, { kind: "feature", subjectKey: parsed.planKey }, processKey);
    // The instance may already have hit `lock-acquire` before its key was bound and been refused by
    // the incarnation fence; wake it so it re-acquires now rather than after its re-check timer.
    await wakeLockWaiter(engine, parsed.planKey);
    return { featureKey: parsed.planKey, outcome: "started", processKey, alreadyRunning: false, baseBranch: base, effective: deriveEffectiveSettings(seeded) };
  }
  // The engine accepted the start but returned NO instance key — nothing was actually dispatched.
  // Clear the launch generation so a retry is not held by the lost-launch reconcile grace (#1413).
  await table.update(parsed.planKey, { launched_at: null, updated_at: now() });
  // Report a discriminated no-op (issue #704) so the caller can surface it as a distinct non-success
  // instead of a bare green "Done": a submit that dispatches no instance is not "started".
  return { featureKey: parsed.planKey, outcome: "noop-terminal", processKey: null, alreadyRunning: false, baseBranch: base };
}
