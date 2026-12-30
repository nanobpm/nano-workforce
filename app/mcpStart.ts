// nano-workforce — the MCP process-tool start admission (issue #976).
//
// The engine's process MCP (`/mcp/processes`) exposes each entry process's message start event as a
// tool (nano-bpm#1499), deriving its `inputSchema` from the start message's data envelope
// (nano-bpm#1738). A tool CALL correlates the start message with a fresh instance whose variables
// are the call's arguments — it does NOT pass through the app's API doors (`operations/start*.ts`),
// so none of their validation, read-model registration, idempotency, or variable seeding has run.
//
// This module is the ONE canonical admission the message-start worker tasks (`pr.start-feature-mcp`,
// `pr.start-plan-mcp`, `pr.start-convergence-mcp` — the first step after each message start) run to
// close that gap: it re-enters the SAME code the API door calls (`admitPlan` + `startFeature` /
// `startPlan` / `submitPr`), so a message-started run is registered, seeded, and deduplicated
// EXACTLY as an API-started one (AGENTS.md "Derivation over duplication"). The canonical starters
// create the real run's instance themselves (on the none start event); the MCP-starter instance
// then terminates (its only job was admission). Idempotency is the starters' own key gate
// (`feature_key` / `plan_key` / `pr_key`), so a duplicate tool call behaves like an `alreadyRunning`
// API re-POST — no second run. (The engine's reserved `businessId` tool argument additionally fences
// a duplicate at the message-start level while the first instance is active.)
//
// Every input arrives UNVALIDATED (the engine validates the call against the envelope-derived
// schema, but a direct `publishMessage` bypasses even that), so each admission validates defensively
// and THROWS on invalid input — the worker task fails into an engine incident, never a silent
// blank-variable run.
import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { parseAgentSlaOverride, resolveRunAgentSla } from "./agentSla.ts";
import { admitWithAutoAcceptPolicyHeld, autoAcceptPolicyLockKey, parseAutoAcceptAfterRounds, withKeyLock } from "./autoAccept.ts";
import { type StartFeatureResult, startFeature } from "./feature.ts";
import { resolveFeatureFlags } from "./featureFlags.ts";
import { blockedOnWithIssueDependencies, type FeatureReadiness, parseFeatureReadiness } from "./featureReadiness.ts";
import { clearFollowUpPolicy } from "./followUps.ts";
import { fetchIssueLabels } from "./github.ts";
import { admitPlan, parseIssue, startPlan } from "./plan.ts";
import { once, parsePriority, resolvePriority } from "./priority.ts";
import { parsePr } from "./prParse.ts";
import { submitPr } from "./prSubmit.ts";
import { clampRounds } from "./rounds.ts";
import { MAX_ROUNDS } from "./serviceConfig.ts";

/** Read a required non-blank string field, throwing (→ incident) when absent/mistyped. */
function requireString(vars: Record<string, unknown>, field: string, tool: string): string {
  const v = vars[field];
  if (typeof v !== "string" || v.trim() === "") {
    throw new Error(`${tool}: "${field}" is required and must be a non-blank string`);
  }
  return v.trim();
}

/** Read an optional boolean field; a PRESENT-but-non-boolean value is invalid (→ incident), never
 *  silently coerced (mirrors the API doors' `autoMerge` guard, issue #916). */
function optionalBool(vars: Record<string, unknown>, field: string, tool: string): boolean | undefined {
  const v = vars[field];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") throw new Error(`${tool}: "${field}" must be a boolean (true or false)`);
  return v;
}

/** Read an optional string field; a present-but-non-string value is invalid. */
function optionalString(vars: Record<string, unknown>, field: string, tool: string): string | null {
  const v = vars[field];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw new Error(`${tool}: "${field}" must be a string`);
  return v;
}

/** Read an optional string-list field; a present-but-non-list (or non-string-member) value is
 *  invalid. */
function optionalStringList(vars: Record<string, unknown>, field: string, tool: string): string[] | undefined {
  const v = vars[field];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw new Error(`${tool}: "${field}" must be an array of strings`);
  }
  return v;
}

/** Admit a message-started SINGLE-issue feature run (`start_feature` tool) through the canonical
 *  `startFeature` path — the same registration, seeding, and idempotency the `startFeature` API
 *  operation performs. Throws on invalid input (→ incident). */
export async function admitFeatureTool(
  data: DataLayer,
  engine: EngineClient,
  variables: Record<string, unknown>,
): Promise<void> {
  const tool = "start_feature";
  const parsed = parseIssue(requireString(variables, "issue", tool));
  if (!parsed) {
    throw new Error(`${tool}: could not parse issue (use owner/repo#123 or an issue URL)`);
  }
  const baseBranch = requireString(variables, "baseBranch", tool);
  // Issue #1041: one shared resolver — a `true` flag implies its prerequisites; an explicit
  // contradiction throws (→ incident). Never silently pins a requested flag off.
  const { converge, autoMerge, humanApproval } = resolveFeatureFlags({
    converge: optionalBool(variables, "converge", tool),
    autoMerge: optionalBool(variables, "autoMerge", tool),
    humanApproval: optionalBool(variables, "humanApproval", tool),
  });
  const autoResolveEscalations = optionalBool(variables, "autoResolveEscalations", tool);
  const exclusive = optionalBool(variables, "exclusive", tool) === true;
  const customInstructions = optionalString(variables, "customInstructions", tool);
  // Per-run agent SLA (issue #1160): validated by the ONE parser; an invalid/over-cap value throws (→ incident).
  const agentSlaTimeout = parseAgentSlaOverride(variables.agentSlaTimeout);
  const priority = optionalPriority(variables, tool);
  const allowSharedBase = optionalBool(variables, "allowSharedBase", tool) === true;
  const confirmDefaultBase = optionalBool(variables, "confirmDefaultBase", tool) === true;
  // The intake readiness gate desugars `blockedOn` (+ `consumerPackage`) exactly as the API door
  // does; a malformed gate throws here (→ incident) rather than wedging the preflight at runtime.
  // Issue #1147: the issue's own `Depends on #N` lines join the gate through the SAME shared admission
  // step the HTTP door uses, so an MCP start parks on them too.
  const token = process.env.GITHUB_TOKEN ?? "";
  const readiness: FeatureReadiness = parseFeatureReadiness({
    blockedOn: await blockedOnWithIssueDependencies(optionalStringList(variables, "blockedOn", tool), parsed, token),
    consumerPackage: variables.consumerPackage,
    // Issue #1375: the same run-level probe bound as the HTTP door (an invalid duration throws → incident).
    probeTimeout: variables.probeTimeout,
  });
  const normalizedBase = await admitPlan(data, parsed.repo, baseBranch, token, {
    allowSharedBase,
    confirmDefaultBase,
  });
  // The ONE auto-accept policy resolver every entry point admits through (issue #1139), under the same
  // per-subject lock as the HTTP door; a NEW run gets the repository defaults for every other override.
  const autoAccept = parseAutoAcceptAfterRounds(variables.autoAcceptAfterRounds);
  if ("error" in autoAccept) throw new Error(`${tool}: ${autoAccept.error}`);
  const result = await withKeyLock(autoAcceptPolicyLockKey(parsed.planKey), async () => {
  const { result: r } = await admitWithAutoAcceptPolicyHeld(
    data,
    parsed.planKey,
    autoAccept.value,
    () =>
      startFeature(
        data,
        engine,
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
        { priority },
      ),
    (r) => r.outcome === "started",
  );
  if (r.outcome === "started") await clearFollowUpPolicy(data, parsed.planKey);
  return r;
  });
  assertFeatureDispatched(result);
}

/** Fail closed when the canonical `startFeature` dispatched NO engine instance (`noop-terminal`,
 *  issue #704): the API door maps it to a 502, so the MCP admission must THROW (→ worker retry /
 *  incident) rather than let the starter instance terminate as if a run had been started.
 *  `started` / `already-active` are both legitimate admissions. */
export function assertFeatureDispatched(result: Pick<StartFeatureResult, "outcome" | "featureKey">): void {
  if (result.outcome === "noop-terminal") {
    throw new Error(
      `start_feature: feature run for ${result.featureKey} started no engine instance — the engine ` +
        `returned no instance key, so nothing was dispatched`,
    );
  }
}

/** Admit a message-started epic (`start_plan_fanout` tool) through the canonical `startPlan`
 *  path. Throws on invalid input (→ incident). */
export async function admitPlanTool(
  data: DataLayer,
  engine: EngineClient,
  variables: Record<string, unknown>,
): Promise<void> {
  const tool = "start_plan_fanout";
  const priority = optionalPriority(variables, tool);
  const parsed = parseIssue(requireString(variables, "issue", tool));
  if (!parsed) {
    throw new Error(`${tool}: could not parse issue (use owner/repo#123 or an issue URL)`);
  }
  const baseBranch = requireString(variables, "baseBranch", tool);
  const allowSharedBase = optionalBool(variables, "allowSharedBase", tool) === true;
  const confirmDefaultBase = optionalBool(variables, "confirmDefaultBase", tool) === true;
  const autoResolveEscalations = optionalBool(variables, "autoResolveEscalations", tool);
  const token = process.env.GITHUB_TOKEN ?? "";
  const normalizedBase = await admitPlan(data, parsed.repo, baseBranch, token, {
    allowSharedBase,
    confirmDefaultBase,
    selfPlanKey: parsed.planKey,
  });
  await startPlan(data, engine, parsed, normalizedBase, { autoResolveEscalations, priority });
}

/** Admit a message-started convergence loop (`start_convergence_loop` tool) through the canonical
 *  `submitPr` path. Throws on invalid input (→ incident). */
export async function admitConvergenceTool(
  data: DataLayer,
  engine: EngineClient,
  variables: Record<string, unknown>,
): Promise<void> {
  const tool = "start_convergence_loop";
  const parsed = parsePr(requireString(variables, "pr", tool));
  if (!parsed) {
    throw new Error(`${tool}: could not parse PR (use owner/repo#123 or a PR URL)`);
  }
  const dependsOn = optionalStringList(variables, "dependsOn", tool) ?? [];
  const maxRounds = clampRounds(requireOptionalPositiveInt(variables, "maxRounds", tool), MAX_ROUNDS);
  const autoMerge = optionalBool(variables, "autoMerge", tool);
  const autoResolveEscalations = optionalBool(variables, "autoResolveEscalations", tool);
  const customInstructions = optionalString(variables, "customInstructions", tool);
  // Same explicit > size-label resolution as the HTTP door (issue #1160); invalid → throws (incident).
  const priority = optionalPriority(variables, tool);
  const readLabels = once(() => fetchIssueLabels(parsed.repo, parsed.number, process.env.GITHUB_TOKEN ?? ""));
  const agentSla = await resolveRunAgentSla(variables.agentSlaTimeout, readLabels);
  const runPriority = resolvePriority(priority, priority === undefined ? await readLabels() : null);
  // The ONE auto-accept policy resolver every entry point admits through (issue #1139): a NEW loop
  // without `autoAcceptAfterRounds` (incl. converge-only) never inherits a stale per-run threshold.
  const autoAccept = parseAutoAcceptAfterRounds(variables.autoAcceptAfterRounds);
  if ("error" in autoAccept) throw new Error(`${tool}: ${autoAccept.error}`);
  await withKeyLock(autoAcceptPolicyLockKey(parsed.prKey), async () => {
  const { result: r } = await admitWithAutoAcceptPolicyHeld(
    data,
    parsed.prKey,
    autoAccept.value,
    () =>
    submitPr(
      data,
      engine,
      parsed,
      dependsOn,
      maxRounds,
      false,
      null,
      false,
      autoResolveEscalations,
      autoMerge,
      null,
      null,
      customInstructions,
      agentSla,
      true, // operator door: an explicit autoMerge=true releases a merge hold
      true,
      null,
      runPriority,
    ),
    (r) => !("alreadyRunning" in r && r.alreadyRunning === true),
  );
  if (!("alreadyRunning" in r && r.alreadyRunning === true)) await clearFollowUpPolicy(data, parsed.prKey);
  });
}

/** Issue #2053: the optional `priority` argument; anything but a known level throws (→ incident). */
function optionalPriority(variables: Record<string, unknown>, tool: string): number | undefined {
  const parsed = parsePriority(variables.priority);
  if (!parsed.ok) throw new Error(`${tool}: ${parsed.error}`);
  return parsed.priority;
}

/** An optional tool argument that, when supplied, must be a positive integer (openapi.yaml
 *  `minimum: 1`). Zero, negative, fractional, non-finite, or non-number values throw (→ incident)
 *  rather than silently falling back to a default or being truncated. */
export function requireOptionalPositiveInt(
  variables: Record<string, unknown>,
  name: string,
  tool: string,
): number | undefined {
  const raw = variables[name];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw new Error(`${tool}: "${name}" must be a positive integer`);
  }
  return raw;
}
