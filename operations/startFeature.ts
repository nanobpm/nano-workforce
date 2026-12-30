// POST /app/api/actions/start/feature → operationId `startFeature` (ADR 0058/0059, base /app/api).
// The ONE door for starting a SINGLE-issue feature run — the "missing middle" between Epics
// (startPlanFanout) and PR convergence (startConvergenceLoop): hand one issue to a single
// implementation agent that raises exactly one PR, then OPTIONALLY converge + merge (issue #172).
//
// The request body is FLAT (`{ issue | url, baseBranch, converge?, autoMerge? }`), not wrapped in a
// `variables` envelope — a purpose-built operation, not a generic engine "start process" call. The
// body is a `oneOf` — EXACTLY ONE of `issue` or `url` — so an empty or ambiguous target is a 400 at
// the edge; this delegate narrows the validated variant and keeps the issue-FORMAT parse guard.
//
// Base-branch handling is IDENTICAL to the epic path: it reuses `admitPlan` (ADR 0003) verbatim, so
// a feature run's PR is admitted through the same required+explicit / create-if-missing /
// confirm-default / shared-base rules, with the same typed-error → HTTP mapping.

import { InvalidAgentSlaOverrideError, parseAgentSlaOverride } from "../app/agentSla.ts";
import { withProcessInstanceKey } from "../app/apiShape.ts";
import { admitWithAutoAcceptPolicyHeld, autoAcceptPolicyLockKey, parseAutoAcceptAfterRounds, withKeyLock } from "../app/autoAccept.ts";
import { explicitAutoResolveEscalations } from "../app/autoResolveEscalations.ts";
import { declaredAgentOf } from "../app/declaredAgent.ts";
import {
  ADOPTED_FEATURE_AUTO_RESOLVE_WARNING,
  ALREADY_RUNNING_WARNING,
  customInstructionsWarnings,
} from "../app/effectiveSettings.ts";
import { FeatureStartRefusedError, precheckFeatureRefusal, type StartFeatureResult, startFeature } from "../app/feature.ts";
import { ContradictoryFeatureFlagsError, type FeatureFlags, resolveFeatureFlags } from "../app/featureFlags.ts";
import { blockedOnWithIssueDependencies, type FeatureReadiness, InvalidProbeTimeoutError, parseFeatureReadiness } from "../app/featureReadiness.ts";
import { clearFollowUpPolicy, parseFollowUpPolicy, setFollowUpPolicy } from "../app/followUps.ts";
import { BaseBranchMustExistError, fetchDefaultBranch, fetchIssueMeta } from "../app/github.ts";
import { admitSubmitter, callerFingerprint, withDeclaredAgent } from "../app/identity.ts";
import { coalesceInFlight, requestFingerprint } from "../app/inFlightCoalesce.ts";
import {
  admitPlan,
  DefaultBaseNotConfirmedError,
  InvalidBaseBranchError,
  MissingBaseBranchError,
  parseIssue,
  SharedBaseError,
} from "../app/plan.ts";
import { parsePriority } from "../app/priority.ts";
import { newStartTimings, startTimingFields, timePhase } from "../app/startTimings.ts";
import { defineOperation } from "../nano-generated/operations.ts";

type StartFeatureHandler = Parameters<typeof defineOperation<"startFeature">>[1];
type StartFeatureInput = Parameters<StartFeatureHandler>[0];
type StartFeatureApp = Parameters<StartFeatureHandler>[1];
type StartFeatureOutcome = Awaited<ReturnType<StartFeatureHandler>>;

/** In-flight identical start requests (issue #1731), keyed by the canonical body fingerprint and
 *  SCOPED to the app's data layer: two independent app instances in one process never join each
 *  other's start (each must start in its own engine). */
const inFlightStartsByApp = new WeakMap<object, Map<string, Promise<StartFeatureOutcome>>>();
const unscopedInFlight = new Map<string, Promise<StartFeatureOutcome>>();
function inFlightFor(app: StartFeatureApp): Map<string, Promise<StartFeatureOutcome>> {
  const scope: unknown = app.data;
  if (!scope || typeof scope !== "object") return unscopedInFlight;
  let m = inFlightStartsByApp.get(scope);
  if (!m) {
    m = new Map();
    inFlightStartsByApp.set(scope, m);
  }
  return m;
}

// Issue #1731: one `d8ctl nwf start feature` was seen logging SIX intake lines — a client/proxy
// replaying the same request while the first was still running. A byte-identical body that arrives
// while an earlier one is still in flight JOINS it (same response, ONE intake line, ONE start) instead
// of re-running admission. This is the server-side guard; it holds for every client (CLI, MCP, page,
// batch). A replay that arrives after the first finished is already idempotent (`already-active`).
export default defineOperation("startFeature", async (input, app) => {
  const { value, joined } = await coalesceInFlight(inFlightFor(app), requestFingerprint({ body: input.body, caller: callerFingerprint(input.caller) }), () =>
    startFeatureOnce(input, app),
  );
  if (joined) app.log.info("feature run intake replay coalesced", { featureKey: startFeatureKey(input.body) });
  return value;
});

async function startFeatureOnce({ body, caller, req }: StartFeatureInput, app: StartFeatureApp): Promise<StartFeatureOutcome> {
  // The runtime validates a well-formed body against openapi.yaml, but a directly-invoked delegate
  // (or a missing body) leaves `body` undefined — guard so that becomes a 400, not a 500 from `in`.
  if (!body || typeof body !== "object") {
    app.log.warn("start-feature rejected: missing request body");
    return { status: 400, body: { error: "request body is required (owner/repo#123 or an issue URL)" } };
  }
  // The `oneOf` variant is normally narrowed by OpenAPI validation, but a directly-invoked delegate
  // can pass a missing/mistyped `issue`/`url` — guard so that stays a 400, not a 500 from `.trim()`.
  const target = "issue" in body ? body.issue : "url" in body ? body.url : undefined;
  if (typeof target !== "string") {
    app.log.warn("start-feature rejected: issue/url must be a string");
    return { status: 400, body: { error: "issue or url must be a string (owner/repo#123 or an issue URL)" } };
  }
  const raw = target.trim();
  const parsed = parseIssue(raw);
  if (!parsed) {
    app.log.warn("start-feature rejected: unparseable issue reference", { raw });
    return { status: 400, body: { error: "could not parse issue (use owner/repo#123 or an issue URL)" } };
  }
  // Issue #1189: the caller must have write access to the repo on GitHub (auth off → unchanged).
  const admitted = await admitSubmitter(caller, parsed.repo);
  if (!admitted.ok) {
    app.log.warn("start-feature rejected: repo access", { repo: parsed.repo, status: admitted.status });
    return { status: admitted.status, body: admitted.body };
  }
  // Base branch (ADR 0003): admit the launch through the same fail-fast `admitPlan` gate the epic
  // path uses BEFORE starting the run. A feature run also raises a PR against a base, so it honors
  // the identical admission policy and error → HTTP mapping.
  const allowSharedBase = "allowSharedBase" in body && body.allowSharedBase === true;
  const token = process.env.GITHUB_TOKEN ?? "";
  // Issue #989: an OMITTED `baseBranch` resolves to the repository default branch in ONE call.
  // Omitting the base IS the operator's default-branch choice, so the confirm-default guard is
  // satisfied implicitly; explicitly NAMING the default still needs `confirmDefaultBase` (one call).
  const explicitBase = "baseBranch" in body && typeof body.baseBranch === "string" ? body.baseBranch : null;
  const omittedBase = explicitBase === null || explicitBase.trim() === "";
  // `fetchDefaultBranch` THROWS on any GitHub error (a non-ok fetch for an unknown/private repo, a
  // GitHub outage, or a gh/JSON.parse failure on the gh path). Catch → null so the failure degrades
  // into admitPlan's MissingBaseBranchError → the 400 below, instead of escaping as an unhandled 500.
  // Issue #1723: every read-only GitHub read of the start runs HERE, before any lock, in parallel —
  // the default-branch lookup and ONE issue read (title + body + labels) that replaces the three
  // separate reads (body for declared dependencies, labels + title under the per-repo lock).
  const timings = newStartTimings();
  // Issue #1736: the issue read starts NOW (in parallel with the default-branch lookup and the
  // admission check) but is only AWAITED once admission succeeds, so an invalid base branch fails
  // fast instead of waiting up to the issue read's timeout. `fetchIssueMeta` never rejects (any
  // failure → null), so leaving it un-awaited on the error path cannot raise an unhandled rejection.
  const issueMetaRead = fetchIssueMeta(parsed.repo, parsed.number, token);
  const resolvedDefault = await timePhase(timings, "githubReads", () =>
    omittedBase
      ? fetchDefaultBranch(parsed.repo, token).catch((err: unknown) => {
          app.log.warn("start-feature: default branch lookup failed — treating as unresolvable", {
            repo: parsed.repo,
            message: err instanceof Error ? err.message : String(err),
          });
          return null;
        })
      : Promise.resolve(null),
  );
  const rawBase = omittedBase ? resolvedDefault : explicitBase;
  const confirmDefaultBase = omittedBase || ("confirmDefaultBase" in body && body.confirmDefaultBase === true);
  let normalizedBase: string;
  try {
    // No `selfPlanKey`: a feature run creates a `feature_runs` row, NOT a `plans` row, so there is no
    // own plan to exclude from the shared-base guard (rule 4). Passing `parsed.planKey` here would
    // exclude an ACTIVE EPIC sharing the same `owner/repo#N` key, silently bypassing shared-base
    // protection. Feature-run idempotency is enforced separately by `startFeature` on `feature_runs`.
    // admitPlan's canonical branch reads (base-branch head, cold default-branch lookup) are GitHub
    // reads too — attribute them so a slow base check is not hidden in totalMs (issue #1723 review).
    normalizedBase = await timePhase(timings, "githubReads", () =>
      admitPlan(app.data, parsed.repo, rawBase, token, {
        allowSharedBase,
        confirmDefaultBase,
      }),
    );
  } catch (err) {
    if (err instanceof MissingBaseBranchError) {
      app.log.warn("start-feature rejected: missing base branch");
      return {
        status: 400,
        body: {
          error:
            "baseBranch was omitted and the repository default branch could not be resolved — name the " +
            "branch the PR targets (e.g. main or epic/agent-protocol)",
        },
      };
    }
    if (err instanceof InvalidBaseBranchError) {
      app.log.warn("start-feature rejected: invalid base branch", { baseBranch: err.value });
      return {
        status: 400,
        body: { error: "invalid baseBranch (must be a plausible git branch name, e.g. main)" },
      };
    }
    if (err instanceof BaseBranchMustExistError) {
      app.log.warn("start-feature rejected: base branch does not exist", { baseBranch: err.branch });
      return {
        status: 400,
        body: {
          error:
            `baseBranch "${err.branch}" does not exist and is not an epic/* branch, so it is not ` +
            `auto-created — create it first, or use the epic/* convention`,
        },
      };
    }
    if (err instanceof DefaultBaseNotConfirmedError) {
      app.log.warn("start-feature rejected: default base not confirmed", { baseBranch: err.branch });
      return {
        status: 400,
        body: {
          error:
            `baseBranch "${err.branch}" is the repository default branch — the PR would target it ` +
            `directly. Re-submit with confirmDefaultBase: true to proceed`,
        },
      };
    }
    if (err instanceof SharedBaseError) {
      app.log.warn("start-feature rejected: shared base branch", { baseBranch: err.branch });
      return {
        status: 409,
        body: {
          error:
            `baseBranch "${err.branch}" is already in use by another active epic. Re-submit with ` +
            `allowSharedBase: true to stack on it, or name a distinct branch`,
        },
      };
    }
    throw err;
  }
  const issueMeta = await timePhase(timings, "githubReads", () => issueMetaRead);
  // A PRESENT-but-non-boolean flag (e.g. the string "true") is a 400 (issue #916): it used to read
  // as silently false (`=== true`), so a mistyped merge request ran review-only with no signal.
  // An explicitly present `null`/`undefined` is rejected too (the request schema is non-nullable).
  for (const flag of ["converge", "autoMerge", "humanApproval"] as const) {
    if (flag in body) {
      const v: unknown = Reflect.get(body, flag);
      if (typeof v !== "boolean") {
        app.log.warn(`start-feature rejected: ${flag} must be a boolean`, { [flag]: v });
        return { status: 400, body: { error: `${flag} must be a boolean (true or false)` } };
      }
    }
  }
  // Issue #1041: the merge-intent flags resolve through the ONE shared resolver — a `true` flag
  // implies its prerequisites (humanApproval ⇒ autoMerge ⇒ converge); an explicit contradiction is
  // a 400. A flag the caller set to true is never silently pinned off.
  const flagOf = (k: "converge" | "autoMerge" | "humanApproval"): boolean | undefined => {
    const v: unknown = k in body ? Reflect.get(body, k) : undefined;
    return typeof v === "boolean" ? v : undefined;
  };
  let flags: FeatureFlags;
  try {
    flags = resolveFeatureFlags({
      converge: flagOf("converge"),
      autoMerge: flagOf("autoMerge"),
      humanApproval: flagOf("humanApproval"),
    });
  } catch (err) {
    if (err instanceof ContradictoryFeatureFlagsError) {
      app.log.warn("start-feature rejected: contradictory flags", { message: err.message });
      return { status: 400, body: { error: err.message } };
    }
    throw err;
  }
  const { converge, autoMerge, humanApproval } = flags;
  // Opt-in escalation steward (issue #889): only when explicitly requested does this run's
  // escalations become eligible for steward auto-resolution. Default off.
  // Absent ⇒ the project default NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT (issue #1357); explicit false opts out.
  const autoResolveEscalations = explicitAutoResolveEscalations(body);
  // Repo-lock mode (issue #1315): `exclusive: true` waits for every other run in the repo to finish and
  // holds the repo alone; the default (absent/false) is a shared lock. A non-boolean is a 400.
  const exclusive = parseExclusive(body);
  if (exclusive === null) {
    return { status: 400, body: { error: "exclusive must be a boolean" } };
  }
  // Optional operator steering threaded to the implementation agent's prompt. Empty/whitespace is
  // normalized to null downstream (startFeature) so it never appends an empty instruction block.
  const customInstructions = "customInstructions" in body && typeof body.customInstructions === "string"
    ? body.customInstructions
    : null;
  // Intake-time readiness gate (issue #295): desugar the optional `readiness` descriptors and/or the
  // `blockedOn` shorthand (resolved against `consumerPackage`) into the probes + bound the run parks
  // on before implementing. A malformed gate (bad descriptor, unparseable handle, blank package) is a
  // 400 at the edge — it must never wait forever at runtime.
  // Type the local as the parser's OWN return type (not a hand-written subset): `parseFeatureReadiness`
  // derives `probes`, `probeTimeout` AND `probePollEvery` together, and all three must be threaded to
  // the run. A narrower local silently drops a field the parser produced (issue #579: `probePollEvery`
  // was dropped, so every gated start 500'd on startFeature's invariant) without TypeScript flagging it,
  // because the narrower shape is structurally assignable from the wider return.
  // Issue #1147: prerequisites the ISSUE itself declares (`Depends on #N` / `Blocked by #N` lines) join
  // the `blockedOn` gate, so the run PARKS until they close/merge instead of dispatching an agent that
  // finds them missing from the base branch and escalates. Best-effort read: a fetch failure gates on
  // the explicit intake only (never blocks the start).
  const blockedOn = await blockedOnWithIssueDependencies(
    "blockedOn" in body ? body.blockedOn : undefined,
    parsed,
    token,
    async () => issueMeta?.body ?? null,
  );
  let readiness: FeatureReadiness;
  try {
    readiness = parseFeatureReadiness({
      readiness: "readiness" in body ? body.readiness : undefined,
      blockedOn,
      consumerPackage: "consumerPackage" in body ? body.consumerPackage : undefined,
      probeTimeout: "probeTimeout" in body ? body.probeTimeout : undefined,
    });
  } catch (err) {
    if (err instanceof InvalidProbeTimeoutError) {
      app.log.warn("start-feature rejected: invalid probeTimeout", { message: err.message });
      return { status: 400, body: { error: err.message, field: err.field } };
    }
    const message = err instanceof Error ? err.message : "invalid readiness gate";
    app.log.warn("start-feature rejected: invalid readiness gate", { message });
    return { status: 400, body: { error: message } };
  }
  // Validate the gate's timing bounds at the EDGE, before dispatch: a non-empty probe set is
  // load-bearing together with a non-blank `probeTimeout` (preflight escalation timers + pr.readiness-probe)
  // and `probePollEvery` (preflight retry cadence). `parseFeatureReadiness` always derives all three
  // together, so this only fires for a mis-derived/hand-seeded gate — but validating here turns that
  // into a caller-meaningful 400 rather than a bare-Error 500 from startFeature's internal invariant.
  if (readiness.probes.length > 0) {
    const missingBounds: string[] = [];
    if ((readiness.probeTimeout ?? "").trim() === "") missingBounds.push("a timeout");
    if ((readiness.probePollEvery ?? "").trim() === "") missingBounds.push("a poll cadence");
    if (missingBounds.length > 0) {
      app.log.warn("start-feature rejected: readiness gate missing timing bound", {
        missing: missingBounds,
        probes: readiness.probes.length,
      });
      return {
        status: 400,
        body: {
          error:
            `readiness gate is malformed: ${readiness.probes.length} probe(s) but the request did not ` +
            `resolve to ${missingBounds.join(" and ")}. A gated start (readiness/blockedOn) must resolve ` +
            `to a non-blank timeout and poll cadence`,
        },
      };
    }
  }
  // Issue #2053: anything but an integer level would raise an engine incident, so it is refused here.
  const priority = parsePriority(Reflect.get(body, "priority"));
  if (!priority.ok) {
    app.log.warn("start-feature rejected: invalid priority");
    return { status: 400, body: { error: priority.error } };
  }
  // Per-run agent SLA (issue #1160): an explicit `agentSlaTimeout` is validated (ISO-8601, > 0, at most
  // MAX_AGENT_SLA_OVERRIDE) at the EDGE so a bad value is a 400, never a half-started run. Absent ⇒ the
  // issue's size label, else the global default (resolved in `startFeature`).
  let agentSlaTimeout: string | null;
  try {
    agentSlaTimeout = parseAgentSlaOverride(Reflect.get(body, "agentSlaTimeout"));
  } catch (err) {
    if (err instanceof InvalidAgentSlaOverrideError) {
      app.log.warn("start-feature rejected: invalid agentSlaTimeout", { message: err.message });
      return { status: 400, body: { error: err.message } };
    }
    throw err;
  }
  // Opt-in auto-accept of residual "Needs a closer look" findings after N rounds (issue #1133). A
  // present-but-invalid value is a 400; 0 = explicitly off (overrides a repo default).
  const autoAccept = parseAutoAcceptAfterRounds(Reflect.get(body, "autoAcceptAfterRounds"));
  // Per-run merged-PR follow-up policy (issue #1259): task | dispatch | off; omitted = repo default.
  const rawFollowUps = Reflect.get(body, "followUps");
  const followUps = parseFollowUpPolicy(rawFollowUps);
  if (rawFollowUps !== undefined && rawFollowUps !== null && followUps === undefined) {
    app.log.warn("start-feature rejected: invalid followUps");
    return { status: 400, body: { error: "followUps must be one of task, dispatch, off" } };
  }
  if ("error" in autoAccept) {
    app.log.warn("start-feature rejected: invalid autoAcceptAfterRounds", { message: autoAccept.error });
    return { status: 400, body: { error: autoAccept.error } };
  }
  // Policy init/cleanup is serialized with admission per feature (issue #1133 review): a concurrent
  // omitted-field request's post-admission clear must not erase another request's explicit opt-out.
  // ONE policy resolver for every entry point (issue #1139): crash-safe init, cleared for a new run,
  // kept for an adopted live run.
  // A refused start (its PR run still in flight / being handed off) created nothing: 409 Conflict, not a
  // 500 server failure (issue #1666).
  let result: StartFeatureResult;
  try {
  // A request that changes no policy (no autoAcceptAfterRounds / followUps) can be refused or answered
  // `already-active` by the shared read-only pre-check BEFORE the per-feature policy lock, so it never
  // queues behind a policy-writing sibling that is itself waiting on the repo lock (issue #1666 review).
  const lockFree =
    autoAccept.value === undefined && followUps === undefined
      ? await precheckFeatureRefusal(app.data, parsed, autoResolveEscalations)
      : null;
  const policyQueuedAt = Date.now();
  result = lockFree ?? await withKeyLock(autoAcceptPolicyLockKey(parsed.planKey), async () => {
  // The policy lock's queue-to-acquisition time is lock contention too (issue #1723 review).
  timings.phases.lockWait = (timings.phases.lockWait ?? 0) + (Date.now() - policyQueuedAt);
  const { result: r } = await admitWithAutoAcceptPolicyHeld(
    app.data,
    parsed.planKey,
    autoAccept.value,
    () =>
      startFeature(
    app.data,
    app.engine,
    parsed,
    normalizedBase,
    converge,
    autoMerge,
    customInstructions,
    { probes: readiness.probes, probeTimeout: readiness.probeTimeout, probePollEvery: readiness.probePollEvery },
    humanApproval,
    autoResolveEscalations,
    agentSlaTimeout,
    exclusive,
    // A failed/timed-out metadata read still passes an EMPTY prefetch (title/SLA defaults) so the
    // in-lock path never re-reads GitHub while holding the repo mutex (issue #1723 review).
    { prefetched: issueMeta ? { title: issueMeta.title, labels: issueMeta.labels } : { title: null, labels: [] }, priority: priority.priority, timings, ownership: withDeclaredAgent(admitted.ownership, declaredAgentOf(req, app.log)) },
  ),
    (r) => r.outcome === "started",
  );
  // Follow-up override: written only after validation, inside serialized admission, and AFTER the
  // re-seed froze the previous run's policy onto its unharvested PR (issue #1259 review).
  if (followUps !== undefined) setFollowUpPolicy(app.data, parsed.planKey, followUps);
  if (followUps === undefined && r.outcome === "started") await clearFollowUpPolicy(app.data, parsed.planKey);
  return r;
  });
  } catch (err) {
    if (err instanceof FeatureStartRefusedError) {
      app.log.warn("start-feature refused", { featureKey: parsed.planKey, message: err.message });
      return { status: 409, body: { error: err.message } };
    }
    throw err;
  }
  app.log.info("feature run intake", {
    featureKey: parsed.planKey,
    requestedBaseBranch: normalizedBase,
    converge,
    autoMerge,
    humanApproval,
    autoResolveEscalations,
    exclusive,
    hasCustomInstructions: typeof customInstructions === "string" && customInstructions.trim() !== "",
    readinessProbes: readiness.probes.length,
    blockedOn: Array.isArray(blockedOn) ? blockedOn : null,
    outcome: result.outcome,
    alreadyRunning: result.alreadyRunning,
    // Per-phase start latency (issue #1723): ONE line per start carries every phase timing.
    ...startTimingFields(timings),
  });
  // Discriminated intake outcome (issue #704): a `noop-terminal` means the engine accepted the start
  // but returned no instance key, so NOTHING was dispatched. That is not a success — surface it as a
  // 502 so the feature page renders "nothing started" distinctly (a red error banner), never a bare
  // green success for a submit that started no instance. `started` / `already-active` are both
  // legitimate 202s (the latter short-circuited a genuinely-live run).
  if (result.outcome === "noop-terminal") {
    app.log.error("feature run intake dispatched no engine instance", { featureKey: parsed.planKey });
    return {
      status: 502,
      body: {
        error:
          `feature run for ${parsed.planKey} started no engine instance — the engine returned no ` +
          `instance key, so nothing was dispatched. Retry, or check the engine.`,
      },
    };
  }
  // Echo the EFFECTIVE flags (issue #1041) so a caller sees whether a merge loop will run — but ONLY
  // for a run this request actually started. On `already-active` the request's flags were NOT applied
  // (the live run keeps its own), so echoing them would misreport e.g. autoMerge:true on a review-only
  // run — the very silent drop #1041 fixes. Omit them there.
  // The one exception is an explicit autoResolveEscalations opt-in, which IS adopted onto the live run
  // (issue #1357): report it as applied rather than claiming nothing was.
  if (result.outcome === "already-active") {
    const { autoResolveEscalationsAdopted, ...rest } = result;
    if (autoResolveEscalationsAdopted === true) {
      return {
        status: 202,
        body: { ...withProcessInstanceKey(rest), autoResolveEscalations: true, warnings: [ADOPTED_FEATURE_AUTO_RESOLVE_WARNING] },
      };
    }
    return { status: 202, body: { ...withProcessInstanceKey(rest), warnings: [ALREADY_RUNNING_WARNING] } };
  }
  return {
    status: 202,
    body: { ...withProcessInstanceKey(result), converge, autoMerge, humanApproval, warnings: featureWarnings(body, flags, omittedBase, normalizedBase) },
  };
}

/** What the feature door adjusted or ignored from the request (issue #1059). */
function featureWarnings(body: object, flags: FeatureFlags, omittedBase: boolean, base: string): string[] {
  const warnings: string[] = [];
  for (const k of ["converge", "autoMerge"] as const) {
    if (!(k in body) && flags[k]) warnings.push(`${k} was not requested but is implied true by another flag`);
  }
  if (omittedBase) warnings.push(`baseBranch was omitted — resolved to the repository default branch "${base}"`);
  if ("customInstructions" in body) warnings.push(...customInstructionsWarnings(Reflect.get(body, "customInstructions")));
  return warnings;
}

/** Admit the optional `exclusive` lock-mode flag (issue #1315; CLI `--exclusive=true`): a boolean, like
 *  every other start flag. Absent/null ⇒ `false` (shared); a non-boolean ⇒ `null` (a 400 at the edge). */
export function parseExclusive(body: object): boolean | null {
  if (!("exclusive" in body)) return false;
  const raw: unknown = body.exclusive;
  if (raw === undefined || raw === null) return false;
  return typeof raw === "boolean" ? raw : null;
}

/** The `issue`/`url` a start body names (for logs and batch outcomes); null when absent. */
/** The CANONICAL feature key (`owner/repo#N`) a start body targets, or null when unparseable — what
 *  logs and batch results carry, never the raw URL (its query/fragment is not part of the key). */
export function startFeatureKey(body: unknown): string | null {
  const t = startTarget(body);
  return t === null ? null : (parseIssue(t.trim())?.planKey ?? null);
}

export function startTarget(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const t: unknown = Reflect.get(body, "issue") ?? Reflect.get(body, "url");
  return typeof t === "string" ? t : null;
}
