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
import { completeUserTaskAttributed, isEscalationTaskCanceled, isEscalationTaskCompleted, recompleteFromLedger, taskCompletions, validateEscalationVariables } from "./agentCompletion.ts";
import { claimEscalations, escalationAutoResolutions, recordResolution } from "./escalationSteward.ts";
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
  /** Does this task's run re-check its own probe while escalated (issue #1431)? When it does, the
   *  steward stays out of it: the process cancels the task itself on green, so a steward re-probe would
   *  duplicate the external request and could acknowledge before the auto-cancellation. A throw counts as
   *  "yes" (skip this tick; a later tick re-asks). Omitted = no run self-rechecks (pre-#1431 behaviour). */
  selfRechecks?: (row: UserTaskRow) => Promise<boolean>;
  log?: (msg: string) => void;
}

/** The subprocess wrapping `readiness-escalation-pf` on `feature` definitions that re-check the probe
 *  while escalated (issue #1431). Older pinned definitions have no such element. */
export const READINESS_ESCALATION_WAIT_ELEMENT = "readiness-escalation-wait";

/** Is the escalation's run on a definition with the #1431 self-recheck loop? True when the run has an
 *  ACTIVE {@link READINESS_ESCALATION_WAIT_ELEMENT} — the subprocess that hosts the open task there. */
export async function hasSelfRecheckLoop(
  engine: Pick<EngineClient, "searchElementInstances">,
  row: Pick<UserTaskRow, "process_key">,
): Promise<boolean> {
  const processInstanceKey = row.process_key?.trim() ?? "";
  if (!processInstanceKey) return false;
  const active = await engine.searchElementInstances({ processInstanceKey, elementId: READINESS_ESCALATION_WAIT_ELEMENT, state: "ACTIVE" });
  return active.length > 0;
}

export interface ReadinessAutoAckOutcome {
  userTaskKey: string;
  outcome: "acknowledged" | "still-blocked" | "unreadable" | "fenced" | "self-rechecking";
  detail: string;
}

const AUTO_ACK_RATIONALE =
  "The readiness probe this task escalated on now passes, so the blocker has cleared; acknowledged to resume the run.";
const AUTO_ACK_WORKER = "escalation-steward-collect";

function parseOptions(raw: string | null): unknown[] | null {
  if (raw == null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** Is ledger row `id` still present, unreverted and the only live completion for the task? */
async function stillLive(data: DataLayer, key: string, id: number): Promise<boolean> {
  const rows = await taskCompletions(data).find({ user_task_key: key });
  return rows.some((c) => c.id === id && c.reverted !== 1) && !rows.some((c) => c.id !== id && c.reverted !== 1);
}

/** Has an operator reverted a steward completion of this task? */
async function hasRevertedStewardCompletion(data: DataLayer, key: string): Promise<boolean> {
  const rows = await taskCompletions(data).find({ user_task_key: key });
  return rows.some((c) => c.reverted === 1 && c.actor_kind === "agent" && c.actor_id.startsWith(STEWARD_AGENT_ID_PREFIX));
}

/** Reconcile readiness auto-ack claims a previous tick left `claimed` (the finalise write failed or the
 *  steward crashed after persisting its intent). Run BEFORE any new claim. The collect overlap guard
 *  means no other steward run is live. The inbox projection is NOT evidence either way (it can be stale
 *  in both directions), and a ledger row alone is not evidence of completion (the ledger is written
 *  BEFORE `engine.completeUserTask`). So, per claim (review r4990894317):
 *  - no unreverted ledger row attributed to the CLAIMING steward run → our completion never happened:
 *    release the claim (a later tick re-probes it, or someone else answered it);
 *  - that ledger row exists and the engine positively reports the task COMPLETED → finalise `resolved`
 *    from the persisted intent (options snapshot included);
 *  - the engine positively reports it CANCELED → release the claim (the run was torn down);
 *  - the engine positively lists the task OPEN (a crash between the ledger insert and the engine
 *    completion, review r4990971356) → re-drive the completion FROM that ledger row
 *    (`recompleteFromLedger`, as the record worker does) and finalise once it succeeds; a failed
 *    re-drive is inconclusive (it may already have landed) and keeps the claim for a later tick;
 *  - anything else (no state visible yet, or an engine read error) → INCONCLUSIVE: keep the
 *    claim and its intent for a later tick. */
export async function reconcileReadinessAutoAcks(
  data: DataLayer,
  engine: EngineClient,
  log?: (msg: string) => void,
): Promise<number> {
  const rows = await escalationAutoResolutions(data).find({ outcome: "claimed", element_id: READINESS_ESCALATION_PF_ELEMENT });
  let finalised = 0;
  const release = (id: number) => data.open().exec(`DELETE FROM "escalation_auto_resolutions" WHERE "id" = ? AND "outcome" = 'claimed'`, [id]);
  for (const r of rows) {
    if (r.submitted_variables == null) continue;
    const key = r.user_task_key;
    const claimant = r.claimed_by ?? r.steward_instance_key;
    const actorId = claimant ? `${STEWARD_AGENT_ID_PREFIX}${claimant}` : null;
    const completions = await taskCompletions(data).find({ user_task_key: key });
    const ours = actorId != null ? completions.find((c) => c.actor_kind === "agent" && c.actor_id === actorId && c.reverted !== 1) : undefined;
    if (!ours) {
      await release(r.id);
      continue;
    }
    let completed: boolean;
    let canceled: boolean;
    try {
      completed = await isEscalationTaskCompleted(engine, key, r.process_instance_key);
      canceled = !completed && (await isEscalationTaskCanceled(engine, key, r.process_instance_key));
    } catch (err) {
      log?.(`readiness auto-ack reconcile ${key}: engine read failed, keeping claim: ${err}`);
      continue;
    }
    if (canceled) {
      // A positive CANCEL proves our pending acknowledgement never completed: drop its unapplied ledger
      // row (as the record worker does on cancellation) so no false authoritative completion survives the
      // claim release (review r4991147741). An already-reverted row is left as the operator's audit trail.
      await data.open().exec(`DELETE FROM "task_completions" WHERE "id" = ? AND "reverted" != 1`, [ours.id]);
      await release(r.id);
      continue;
    }
    if (completed) {
      // Our row only proves the steward TRIED. A crash after the ledger insert can be followed by a
      // human answering (e.g. `abandon`): any other actor's live completion row means the steward's
      // acknowledge did not win — revert our stale row and release, never record it (review r4991017864).
      // Re-read the ledger AFTER confirming completion: the earlier snapshot predates the engine read, so a
      // human completion landing during it would be missed (review r4991061564).
      const fresh = await taskCompletions(data).find({ user_task_key: key });
      // An operator revert of our row during the engine read also wins: never record it (review r4991109090).
      if (!fresh.some((c) => c.id === ours.id && c.reverted !== 1)) {
        await release(r.id);
        log?.(`readiness auto-ack reconcile ${key}: the steward completion was reverted — not recorded`);
        continue;
      }
      const competing = fresh.some((c) => c.id !== ours.id && c.reverted !== 1 && !(c.actor_kind === "agent" && c.actor_id === actorId));
      if (competing) {
        // Guarded: an operator revert landing after the re-read is a veto the delete must keep (review r4991208087).
        await data.open().exec(`DELETE FROM "task_completions" WHERE "id" = ? AND "reverted" = 0`, [ours.id]);
        await release(r.id);
        log?.(`readiness auto-ack reconcile ${key}: another actor completed the task — steward attempt discarded`);
        continue;
      }
    } else {
      // Positively OPEN: our ledger row was written but the engine completion never landed (a crash in
      // between). Re-drive it from the row; any read/command failure stays inconclusive.
      let open = false;
      try {
        const pik = r.process_instance_key?.trim();
        const tasks = await engine.openUserTasks(pik ? { processInstanceKey: pik } : undefined);
        open = tasks.some((t) => t.userTaskKey === key && t.elementId === READINESS_ESCALATION_PF_ELEMENT);
      } catch (err) {
        log?.(`readiness auto-ack reconcile ${key}: open-task read failed, keeping claim: ${err}`);
        continue;
      }
      if (!open) continue; // inconclusive — keep the claim and its intent
      // `ours` predates the engine reads: an operator may have reverted it (or a human answered) since.
      // Revalidate the ledger immediately before replaying, so a revert is never overridden (review r4991109090).
      if (!(await stillLive(data, key, ours.id))) {
        await release(r.id);
        log?.(`readiness auto-ack reconcile ${key}: the steward completion was reverted before replay — not re-driven`);
        continue;
      }
      try {
        await recompleteFromLedger(engine, ours);
      } catch (err) {
        log?.(`readiness auto-ack reconcile ${key}: re-driving the completion failed, keeping claim: ${err}`);
        continue;
      }
      log?.(`readiness auto-ack reconcile ${key}: re-drove the interrupted completion from ledger row ${ours.id}`);
      // A revert racing the replay itself: do not record a resolution the operator has disowned.
      if (!(await stillLive(data, key, ours.id))) {
        await release(r.id);
        log?.(`readiness auto-ack reconcile ${key}: the steward completion was reverted during replay — not recorded`);
        continue;
      }
    }
    let submitted: Record<string, unknown> | null = null;
    try {
      const v: unknown = JSON.parse(r.submitted_variables);
      if (v !== null && typeof v === "object" && !Array.isArray(v)) submitted = Object.fromEntries(Object.entries(v));
    } catch {
      submitted = { resolution: READINESS_AUTO_ACK_RESOLUTION };
    }
    if (
      await recordResolution(data, key, {
        outcome: "resolved",
        submittedVariables: submitted,
        selectedOption: r.selected_option,
        rationale: r.rationale,
        evidence: r.evidence,
        options: parseOptions(r.options),
        worker: r.worker,
      })
    ) {
      finalised++;
    }
  }
  return finalised;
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
    if (deps.selfRechecks) {
      let self: boolean;
      try {
        self = await deps.selfRechecks(row);
      } catch (err) {
        self = true;
        deps.log?.(`readiness auto-ack ${key}: self-recheck lookup failed, skipping this tick: ${err}`);
      }
      if (self) {
        out.push({ userTaskKey: key, outcome: "self-rechecking", detail: "the run re-checks this probe itself (issue #1431)" });
        continue;
      }
    }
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
    // A fail-open "ready" (the dependency could not be read at all) proves nothing about the blocker:
    // never acknowledge on it (fail closed).
    if (result.ready !== true || result.failOpen === true) {
      out.push({ userTaskKey: key, outcome: "still-blocked", detail: result.detail });
      continue;
    }
    // An operator who reverted a steward acknowledgement of this task has disowned the auto-answer:
    // never re-acknowledge it, even when the same tick's reconcile just released that claim and the
    // probe passes again (review r4991147755). Read the ledger as late as possible, right before claiming.
    if (await hasRevertedStewardCompletion(deps.data, key)) {
      out.push({ userTaskKey: key, outcome: "fenced", detail: "a steward acknowledgement was reverted by an operator" });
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
    const options = parseOptions(claimed[0].options);
    // Persist the intended resolution on the claim row BEFORE completing, so a finalise that fails
    // after the completion landed can be reconciled by a later tick (see reconcileReadinessAutoAcks).
    await deps.data.open().exec(
      `UPDATE "escalation_auto_resolutions" SET "submitted_variables" = ?, "selected_option" = ?, "rationale" = ?, "evidence" = ?, "worker" = ?
        WHERE "id" = ? AND "outcome" = 'claimed'`,
      [JSON.stringify(variables), READINESS_AUTO_ACK_RESOLUTION, AUTO_ACK_RATIONALE, result.detail, AUTO_ACK_WORKER, claimed[0].id],
    );
    let completionId: number;
    try {
      ({ completionId } = await completeUserTaskAttributed(
        deps.data,
        deps.engine,
        { userTaskKey: key, processInstanceKey: row.process_key, elementId: row.element_id, variables },
        { kind: "agent", id: `${STEWARD_AGENT_ID_PREFIX}${stewardInstanceKey}` },
      ));
    } catch (err) {
      // The failure is AMBIGUOUS: the engine may have applied the completion and only the response was
      // lost (review r4991017893). `completeUserTaskAttributed` rolled its attribution row back, so
      // restore it and KEEP the claim + persisted intent: the next tick's reconcile reads the engine and
      // finalises (COMPLETED, no competing actor), re-drives (still OPEN) or releases (CANCELED).
      // Should restoring the row fail, reconcile finds no ledger row and releases the claim.
      // Reuse a row that survived a failed best-effort rollback, so an attempt never carries two
      // attribution rows (review r4991147770). A surviving REVERTED row (an operator reverted this
      // attempt and the rollback DELETE failed) is the operator's veto: never restore attribution over
      // it, so reconcile finds no live row and releases the claim (review r4991179055).
      const actorId = `${STEWARD_AGENT_ID_PREFIX}${stewardInstanceKey}`;
      try {
        const surviving = (await taskCompletions(deps.data).find({ user_task_key: key })).some(
          (c) => c.actor_kind === "agent" && c.actor_id === actorId,
        );
        if (!surviving) await taskCompletions(deps.data).insert({
          user_task_key: key, process_instance_key: row.process_key ?? null, element_id: row.element_id, actor_kind: "agent",
          actor_id: `${STEWARD_AGENT_ID_PREFIX}${stewardInstanceKey}`, variables_json: JSON.stringify(variables), reversible: 1,
          auto_applied: 0, source_adjudication_id: null, reverted: 0, reverted_by: null, reverted_note: null, reverted_at: null,
          created_at: new Date().toISOString(),
        });
      } catch (restoreErr) {
        deps.log?.(`readiness auto-ack ${key}: could not restore the attribution row: ${restoreErr}`);
      }
      deps.log?.(`readiness auto-ack ${key}: completion failed (outcome ambiguous, reconciled next tick): ${err}`);
      out.push({ userTaskKey: key, outcome: "fenced", detail: `completion failed: ${err}` });
      continue;
    }
    // An operator revert (or a competing completion) landing while the engine call was in flight wins
    // even when the call succeeded: never record a disowned acknowledgement — release the claim, as
    // reconcile does (review r4991262091).
    if (!(await stillLive(deps.data, key, completionId))) {
      await deps.data.open().exec(`DELETE FROM "escalation_auto_resolutions" WHERE "id" = ? AND "outcome" = 'claimed'`, [claimed[0].id]);
      deps.log?.(`readiness auto-ack ${key}: the steward completion was reverted or contested in flight — not recorded`);
      out.push({ userTaskKey: key, outcome: "fenced", detail: "the steward completion was reverted or contested in flight" });
      continue;
    }
    await recordResolution(
      deps.data,
      key,
      {
        outcome: "resolved",
        submittedVariables: variables,
        selectedOption: READINESS_AUTO_ACK_RESOLUTION,
        rationale: AUTO_ACK_RATIONALE,
        evidence: result.detail,
        options,
        worker: AUTO_ACK_WORKER,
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
