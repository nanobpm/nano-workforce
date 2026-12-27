// Agent-task liveness SLA policy — kept as a pure module (the only I/O is the single canonical
// env read for the constant, through the ONE typed env schema) so it is trivially testable,
// mirroring app/escalationSla.ts. Every
// process start that hosts an external agent task seeds the validated `agentSlaTimeout` process
// variable (issue #849): `app/service.ts` for the convergence- and merge-loops, `app/feature.ts`
// for a single-issue feature run, `app/plan.ts` for the epic plan-fanout, `app/retro.ts` for the
// retrospective, and `app/deliveryRunner.ts` for a compiled delivery graph. Only a SUBSET of those
// tasks is currently bounded — the implement-cell, the merge-cell's trial-merge, the merge-loop's
// rebase / fix-ci, and retro's conformance / synthesize each carry an interrupting timer boundary
// whose `<bpmn:timeDuration>=agentSlaTimeout` evaluates the seeded variable at timer creation
// (FEEL-expression timer durations, engine-native). The convergence-loop and plan-fanout agent
// tasks are only PRE-SEEDED here — their boundaries are intentionally deferred to #868 (a
// bpmn-auto-layout back-edge routing limitation, #867). That deferred set is the convergence-loop's
// review-round / adversarial-review / classify-scope and plan-fanout's plan / review-plan, PLUS
// plan-fanout's inline wave `trial-merge` (`plan-fanout.bpmn:524-542`) — a separate external agent
// task from the standalone `merge-cell` (which has no callActivity caller) that sits on a rerun
// back-edge with no boundary yet. Seeding them now is preparation, not a claim of effective
// coverage.
//
// This closes the agent-task liveness gap: unlike an escalation *user* task (whose SLA the
// escalationSla policy already bounds), an AGENT service task has no human in the loop — if no
// worker holds its capability, or the agent hangs/crashes without failing the job, the token parks
// on the task forever (no incident, no escalation). The boundary timer makes that impossible: when
// the SLA elapses the boundary fires, cancels the stuck job, and routes the token to the existing
// escalation path so a human is pulled in. It is a durable, in-process backstop — no external
// watchdog required.

import { readEnv } from "./contracts.ts";
import { isoDuration, isoDurationToMs } from "./reviewWait.ts";

/** Default agent-task SLA (ISO-8601 duration): how long an external agent service task may sit
 * without completing before its interrupting timer boundary fires and the process escalates for
 * human attention. Deliberately much shorter than the human-decision escalation SLA (PT24H): an
 * agent that has not even started (unstaffed capability) or is stuck should surface to a human
 * quickly, while still being generous enough not to interrupt a legitimately long task (e.g. an
 * implementation slice). */
export const DEFAULT_AGENT_SLA_TIMEOUT = "PT2H";

/** Validate the operator-supplied agent SLA (env `NANO_PR_AGENT_SLA_TIMEOUT`, ISO-8601 duration),
 * falling back to {@link DEFAULT_AGENT_SLA_TIMEOUT} when absent, blank, or malformed — a bad env
 * value must never deploy an uninterpretable timer expression. Derives its validation from the
 * single canonical {@link isoDuration}. */
export function agentSlaTimeout(
  raw: string | undefined,
  def: string = DEFAULT_AGENT_SLA_TIMEOUT,
): string {
  return isoDuration(raw, def);
}

/** The one canonical, validated agent-task SLA every process start seeds as `agentSlaTimeout`
 * (issue #849). Lives in this leaf module (not `app/service.ts`) so every seeder — service,
 * feature, plan, retro, deliveryRunner — imports it without an import cycle. Seeding is universal,
 * but only the bounded subset (implement-cell, merge-cell, merge-loop, retro) evaluates it via a
 * boundary timer today; convergence-loop / plan-fanout are pre-seeded for #868. The env key is read
 * through the ONE typed env schema (`readEnv` over the `NANO_PR_AGENT_SLA_TIMEOUT` registry entry,
 * AGENTS.md issue #227) — never `process.env` directly — so a synonym/typo is a compile-time error,
 * not a silent runtime fallback. */
export const AGENT_SLA_TIMEOUT = agentSlaTimeout(readEnv("NANO_PR_AGENT_SLA_TIMEOUT"));

// ---------------------------------------------------------------------------------------------------
// Per-job-type agent SLA defaults (issue #1336). Implement (`senior:feature`) jobs legitimately run
// for about 2h, so they get a longer default budget; every other agent job type keeps the global
// AGENT_SLA_TIMEOUT as its hang detector. Precedence: explicit > size label > per-type > global.

/** Default ceiling for `senior:feature` (implement-cell) jobs. Since issue #891 the SLA is only the
 * absolute backstop (hangs and loops are caught by the progress budget, `app/agentBudgets.ts`), so it
 * leaves room for a healthy long run. */
export const DEFAULT_FEATURE_AGENT_SLA_TIMEOUT = "PT6H";

/** The validated `senior:feature` default (env `NANO_PR_AGENT_SLA_TIMEOUT_FEATURE`). A malformed,
 * zero, or above-cap value falls back to {@link DEFAULT_FEATURE_AGENT_SLA_TIMEOUT}. */
export function featureAgentSlaTimeout(raw: string | undefined): string {
  try {
    return parseAgentSlaOverride(raw ?? null) ?? DEFAULT_FEATURE_AGENT_SLA_TIMEOUT;
  } catch {
    return DEFAULT_FEATURE_AGENT_SLA_TIMEOUT;
  }
}

/** Parse `NANO_PR_AGENT_CEILINGS` (issue #891): comma/space separated `<job type>=<ISO-8601 duration>`
 * entries, each capped like any other override. A malformed entry is ignored (that type keeps its
 * default), so a typo can never remove a ceiling. */
export function parseAgentCeilings(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const entry of (raw ?? "").split(/[\s,]+/)) {
    const eq = entry.lastIndexOf("=");
    if (eq <= 0) continue;
    try {
      const timeout = parseAgentSlaOverride(entry.slice(eq + 1));
      if (timeout !== null) out[entry.slice(0, eq)] = timeout;
    } catch {
      // Ignored: see above.
    }
  }
  return out;
}

/** Per-job-type default agent ceilings, keyed by job type. Absent ⇒ the global default. The specific
 * `NANO_PR_AGENT_SLA_TIMEOUT_FEATURE` key is the default of the `senior:feature` entry, which
 * `NANO_PR_AGENT_CEILINGS` may override like any other type. */
export function agentSlaTypeDefaults(): Readonly<Record<string, string>> {
  return Object.freeze({
    "senior:feature": featureAgentSlaTimeout(readEnv("NANO_PR_AGENT_SLA_TIMEOUT_FEATURE")),
    ...parseAgentCeilings(readEnv("NANO_PR_AGENT_CEILINGS")),
  });
}

// ---------------------------------------------------------------------------------------------------
// Per-run agent SLA override (issue #1160). The global AGENT_SLA_TIMEOUT stays the hang detector for
// every run; a run KNOWN to be large may ask for a longer budget — explicitly (the start doors'
// `agentSlaTimeout`) or via an issue/PR size label. Precedence: explicit > label > global default.
// This is the ONE resolver every start door (feature, convergence loop, MCP) routes through.

/** The longest per-run agent SLA a caller may request. A bigger budget would turn the SLA boundary
 * from a hang detector into no detector at all, so an explicit value above it is REJECTED (never
 * clamped — a silent clamp would hide the operator's mistake). */
export const MAX_AGENT_SLA_OVERRIDE = "PT8H";

/** Issue/PR labels that request a longer agent SLA when no explicit value is given. A label above the
 * cap would be a configuration bug, guarded by tests. */
export const SIZE_LABEL_AGENT_SLA: Readonly<Record<string, string>> = Object.freeze({ "size:large": "PT4H" });

/** Where a run's effective agent SLA came from: an explicit request, a size label (`label:<name>`),
 * or the global default. Shown on the run and named in the SLA escalation text. */
export type AgentSlaSource = "explicit" | `label:${string}` | `type:${string}` | "default";

export interface ResolvedAgentSla {
  readonly timeout: string;
  readonly source: AgentSlaSource;
}

/** A requested per-run SLA that is not a well-formed ISO-8601 duration, is zero, or exceeds the cap. */
export class InvalidAgentSlaOverrideError extends Error {}

/** Validate an explicit per-run SLA request. Absent (`undefined`/`null`) or blank ⇒ `null` (no
 * override). A present value must be a string ISO-8601 duration accepted by the canonical
 * {@link agentSlaTimeout} parser, non-zero, and at most {@link MAX_AGENT_SLA_OVERRIDE}; otherwise
 * {@link InvalidAgentSlaOverrideError} (a 400 at the doors). Returns the normalised duration. */
export function parseAgentSlaOverride(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new InvalidAgentSlaOverrideError("agentSlaTimeout must be an ISO-8601 duration string (e.g. PT4H)");
  }
  if (raw.trim() === "") return null;
  const parsed = agentSlaTimeout(raw, "");
  if (parsed === "") {
    throw new InvalidAgentSlaOverrideError(
      `agentSlaTimeout "${raw}" is not a valid ISO-8601 duration (e.g. PT4H, PT90M)`,
    );
  }
  const ms = isoDurationToMs(parsed, "PT0S");
  if (ms <= 0) throw new InvalidAgentSlaOverrideError(`agentSlaTimeout "${raw}" must be longer than zero`);
  if (ms > isoDurationToMs(MAX_AGENT_SLA_OVERRIDE, MAX_AGENT_SLA_OVERRIDE)) {
    throw new InvalidAgentSlaOverrideError(
      `agentSlaTimeout "${raw}" exceeds the maximum per-run agent SLA ${MAX_AGENT_SLA_OVERRIDE}`,
    );
  }
  return parsed;
}

/** The job type's own default ceiling, or `null` when it has none. */
function typeCeiling(jobType: string | undefined, typeDefaults?: Readonly<Record<string, string>>): ResolvedAgentSla | null {
  if (jobType === undefined) return null;
  const defaults = typeDefaults ?? agentSlaTypeDefaults();
  const timeout = Object.hasOwn(defaults, jobType) ? defaults[jobType] : undefined;
  return typeof timeout === "string" ? { timeout, source: `type:${jobType}` } : null;
}

/** Resolve a run's effective agent SLA: explicit > size label > `fallback` (the global default).
 * `explicit` is validated through {@link parseAgentSlaOverride} (throws on an invalid value). Label
 * matching is case-insensitive; when several size labels match, the longest budget wins. */
export function resolveAgentSla(input: {
  explicit?: unknown;
  labels?: readonly string[] | null;
  fallback?: string;
  /** The agent job type this budget bounds (issue #1336): its per-type default beats the global one. */
  jobType?: string;
  typeDefaults?: Readonly<Record<string, string>>;
}): ResolvedAgentSla {
  const explicit = parseAgentSlaOverride(input.explicit);
  if (explicit !== null) return { timeout: explicit, source: "explicit" };
  let best: ResolvedAgentSla | null = null;
  for (const raw of input.labels ?? []) {
    const name = raw.trim().toLowerCase();
    // Own-property lookup only (PR #1163 review): a label like `constructor`/`__proto__` must not
    // resolve through the prototype chain to a non-string "budget".
    if (!Object.hasOwn(SIZE_LABEL_AGENT_SLA, name)) continue;
    const timeout = SIZE_LABEL_AGENT_SLA[name];
    if (typeof timeout !== "string") continue;
    if (best === null || isoDurationToMs(timeout, "PT0S") > isoDurationToMs(best.timeout, "PT0S")) {
      best = { timeout, source: `label:${name}` };
    }
  }
  const typed = typeCeiling(input.jobType, input.typeDefaults);
  // A size label asks for MORE room, so it never shortens the job type's own ceiling (issue #891).
  if (best !== null && typed !== null) {
    return isoDurationToMs(best.timeout, "PT0S") > isoDurationToMs(typed.timeout, "PT0S") ? best : typed;
  }
  if (best !== null) return best;
  if (typed !== null) return typed;
  return { timeout: input.fallback ?? AGENT_SLA_TIMEOUT, source: "default" };
}

/** Derive a job type's effective SLA from a run's resolved SLA (issue #1336): an explicit or label
 * budget wins; a run on the global default gets the job type's per-type default when it has one. */
export function agentSlaForJobType(
  run: ResolvedAgentSla,
  jobType: string,
  typeDefaults: Readonly<Record<string, string>> = agentSlaTypeDefaults(),
): ResolvedAgentSla {
  if (run.source.startsWith("label:")) {
    const typed = typeCeiling(jobType, typeDefaults);
    return typed && isoDurationToMs(typed.timeout, "PT0S") >= isoDurationToMs(run.timeout, "PT0S") ? typed : run;
  }
  if (run.source !== "default") return run;
  return resolveAgentSla({ jobType, typeDefaults, fallback: run.timeout });
}

/** Issue #891: the ceiling in force NOW for a job whose limit was frozen at process start. A run on a
 * default (`default` or `type:…`) gets the job type's configured ceiling when it has one, since the frozen generic run value is no
 * entitlement of that job type. A frozen per-type (`type:…`) or untyped default is re-resolved, so a
 * raised default also reaches runs already in flight, and is never lowered under a running job. An explicit or label
 * budget stands. */
export function currentCeiling(
  frozen: string,
  source: string | null,
  jobType: string,
  typeDefaults: Readonly<Record<string, string>> = agentSlaTypeDefaults(),
): string {
  if (source !== "default" && !source?.startsWith("type:")) return frozen;
  const live = typeCeiling(jobType, typeDefaults)?.timeout;
  // A frozen generic default is no entitlement of a typed job: its configured ceiling applies as is.
  if (live !== undefined && !source?.startsWith("type:")) return live;
  const now = live ?? AGENT_SLA_TIMEOUT;
  return isoDurationToMs(now, "PT0S") > isoDurationToMs(frozen, "PT0S") ? now : frozen;
}

/** Human phrase for a source, used in the SLA escalation text and on the run. */
export function describeAgentSlaSource(source: string): string {
  if (source === "explicit") return "set explicitly for this run";
  if (source.startsWith("label:")) return `from the ${source.slice("label:".length)} label`;
  if (source.startsWith("type:")) return `the ${source.slice("type:".length)} job-type default (${source})`;
  return "the global default";
}

/** The ONE run-start resolution shared by every convergence-loop door (HTTP operation and MCP
 * tool, issue #1160): explicit > the PR's size label > `null` (let submitPr inherit/default). An
 * invalid explicit value throws {@link InvalidAgentSlaOverrideError}; labels are only fetched when
 * no explicit override is supplied. */
export async function resolveRunAgentSla(
  rawExplicit: unknown,
  fetchLabels: () => Promise<readonly string[] | null>,
): Promise<ResolvedAgentSla | null> {
  const explicit = parseAgentSlaOverride(rawExplicit);
  const resolved = resolveAgentSla({ explicit, labels: explicit ? [] : await fetchLabels() });
  return resolved.source === "default" ? null : resolved;
}
