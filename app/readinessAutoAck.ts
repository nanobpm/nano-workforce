// Readiness auto-acknowledge (issue #1637) — the escalation steward's CODE path for a parked feature
// preflight `readiness-escalation-pf` task whose blocker has since cleared.
//
// A readiness probe that times out escalates to a human; the escalation then sits until someone
// clicks Acknowledge, even after the upstream issue/PR closed days ago. Acknowledging only sends the
// token back into the probe loop, which re-probes and proceeds — so when the probe ALREADY passes, the
// acknowledge is a safe, mechanical answer. The steward therefore, on each tick and for opted-in work:
//
//   1. re-runs the task's own escalated probe (the one that timed out);
//   2. if it now matches, claims the task (the same claim fence the agent path uses), completes it with
//      `{resolution: "acknowledge"}` through the ONE attributed door, and records a `resolved`
//      auto-resolution so an operator can review it;
//   3. if it still fails (or cannot be read/run), leaves the task open and records nothing, so a later
//      tick re-checks it.
//
// `abandon` is never chosen: this path only ever submits `acknowledge`, and the element stays in
// `STEWARD_NEVER_RESOLVE_ELEMENTS`, so the steward AGENT can never answer it at all.

import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { completeUserTaskAttributed, validateEscalationVariables } from "./agentCompletion.ts";
import { claimEscalations, recordResolution } from "./escalationSteward.ts";
import { STEWARD_AGENT_ID_PREFIX } from "./humanAssessment.ts";
import type { ProbeResult } from "./readiness.ts";
import { READINESS_ESCALATION_PF_ELEMENT, type UserTaskRow } from "./userTasks.ts";

/** The one resolution the auto-acknowledge ever submits. */
export const READINESS_AUTO_ACK_RESOLUTION = "acknowledge";

/** Is this open task a readiness preflight escalation the auto-acknowledge may consider? */
export function isReadinessAutoAckCandidate(row: Pick<UserTaskRow, "element_id">): boolean {
  return row.element_id === READINESS_ESCALATION_PF_ELEMENT;
}

/** Pure: may the steward re-probe this readiness task now? The same opt-in, minimum-age and claim
 *  rules as {@link isEligibleEscalation}; the element-kind gate is replaced by the candidate check. */
export function isReadinessAutoAckEligible(
  row: Pick<UserTaskRow, "user_task_key" | "element_id" | "created_at">,
  opts: { optedIn: boolean; minAgeMs: number; claimedUserTaskKeys: ReadonlySet<string>; at: number },
): boolean {
  if (!opts.optedIn || !isReadinessAutoAckCandidate(row)) return false;
  if (opts.claimedUserTaskKeys.has(row.user_task_key)) return false;
  const openedAt = Date.parse(row.created_at);
  return !Number.isNaN(openedAt) && opts.at - openedAt >= opts.minAgeMs;
}

export interface ReadinessAutoAckDeps {
  data: DataLayer;
  engine: EngineClient;
  /** Read the raw probe the task escalated on (`escalatedProbe` in its scope); `undefined` when unreadable. */
  readProbe: (row: UserTaskRow) => Promise<unknown>;
  /** Run the probe once. A throw counts as "not ready". */
  runProbe: (rawProbe: unknown) => Promise<ProbeResult>;
  log?: (msg: string) => void;
}

export interface ReadinessAutoAckOutcome {
  userTaskKey: string;
  outcome: "acknowledged" | "still-blocked" | "unreadable" | "fenced";
  detail: string;
}

/** Re-probe each candidate and acknowledge the ones whose probe now passes. The caller passes only
 *  rows that are already eligible on opt-in, age and claim grounds. */
export async function autoAcknowledgeClearedReadiness(
  deps: ReadinessAutoAckDeps,
  rows: readonly UserTaskRow[],
  stewardInstanceKey: string,
): Promise<ReadinessAutoAckOutcome[]> {
  const out: ReadinessAutoAckOutcome[] = [];
  for (const row of rows) {
    if (!isReadinessAutoAckCandidate(row)) continue;
    const key = row.user_task_key;
    let raw: unknown;
    try {
      raw = await deps.readProbe(row);
    } catch (err) {
      raw = undefined;
      deps.log?.(`readiness auto-ack ${key}: probe read failed: ${err}`);
    }
    if (raw === undefined || raw === null) {
      out.push({ userTaskKey: key, outcome: "unreadable", detail: "escalated probe unavailable" });
      continue;
    }
    let result: ProbeResult;
    try {
      result = await deps.runProbe(raw);
    } catch (err) {
      result = { ready: false, detail: `probe failed: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (result.ready !== true) {
      out.push({ userTaskKey: key, outcome: "still-blocked", detail: result.detail });
      continue;
    }
    const variables = { resolution: READINESS_AUTO_ACK_RESOLUTION };
    const invalid = validateEscalationVariables(row.element_id, variables);
    if (invalid) throw new Error(`readiness auto-ack: ${invalid}`);
    const claimed = await claimEscalations(deps.data, [row], stewardInstanceKey);
    if (claimed.length === 0) {
      out.push({ userTaskKey: key, outcome: "fenced", detail: "already claimed" });
      continue;
    }
    try {
      await completeUserTaskAttributed(
        deps.data,
        deps.engine,
        { userTaskKey: key, processInstanceKey: row.process_key, elementId: row.element_id, variables },
        { kind: "agent", id: `${STEWARD_AGENT_ID_PREFIX}${stewardInstanceKey}` },
      );
    } catch (err) {
      // Release the claim so a later tick can retry; the task stays open.
      await deps.data.open().exec(`DELETE FROM "escalation_auto_resolutions" WHERE "user_task_key" = ? AND "outcome" = 'claimed'`, [key]);
      deps.log?.(`readiness auto-ack ${key}: completion failed: ${err}`);
      out.push({ userTaskKey: key, outcome: "fenced", detail: `completion failed: ${err}` });
      continue;
    }
    await recordResolution(
      deps.data,
      key,
      {
        outcome: "resolved",
        submittedVariables: variables,
        selectedOption: READINESS_AUTO_ACK_RESOLUTION,
        rationale: "The readiness probe this task escalated on now passes, so the blocker has cleared; acknowledged to resume the run.",
        evidence: result.detail,
        worker: "escalation-steward-collect",
      },
      stewardInstanceKey,
    );
    deps.log?.(`readiness auto-ack ${key}: acknowledged (${result.detail})`);
    out.push({ userTaskKey: key, outcome: "acknowledged", detail: result.detail });
  }
  return out;
}

/** Read the probe a readiness preflight task escalated on: its `escalatedProbe` input (issue #1350),
 *  else the multi-instance iteration's own `probe`, both resolved through the task's scope chain. A
 *  value the engine clipped is re-read in full via `fetchFull`. `undefined` when nothing is readable. */
export async function readEscalatedProbe(
  engine: Pick<EngineClient, "searchVariables">,
  row: Pick<UserTaskRow, "user_task_key" | "process_key">,
  fetchFull: (variableKey: string) => Promise<string | undefined>,
): Promise<unknown> {
  const processInstanceKey = row.process_key?.trim() ?? "";
  if (!processInstanceKey) return undefined;
  for (const name of ["escalatedProbe", "probe"]) {
    const rows = await engine.searchVariables({ processInstanceKey, userTaskKey: row.user_task_key, name });
    const hit = rows.find((r) => r.name === name && String(r.processInstanceKey) === processInstanceKey);
    if (!hit) continue;
    const text = hit.isTruncated ? await fetchFull(hit.variableKey) : hit.value;
    if (text === undefined) continue;
    try {
      const value: unknown = JSON.parse(text);
      if (value !== null) return value;
    } catch {
      // unreadable — try the next source
    }
  }
  return undefined;
}
