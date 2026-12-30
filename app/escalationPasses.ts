import { DEFERRED_LABEL } from "./deferredFollowUp.ts";
import { RELEASE_APPROVAL_ELEMENT, releaseApprovalQuestion, releaseGatesTracking } from "./releaseGate.ts";
// nano-workforce — User tasks, escalations, steward and friction-sweep passes.
//
// Extracted from app/service.ts (issue #1473): one canonical home per poller pass/area, so
// unrelated changes no longer overlap on a single file. `app/service.ts` keeps only `pollOnce`.

import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { matchAdjudication, prAdjudications } from "./adjudications.ts";
import { completeEscalationAsHuman, completeEscalationAutoApplied, escalationFormId } from "./agentCompletion.ts";
import { AGENT_SLA_TIMEOUT } from "./agentSla.ts";
import { publicBaseUrl } from "./blackboard.ts";
import { activeConformanceReviews, CONFORMANCE_ESCALATION_ELEMENT, conformanceEscalationQuestion } from "./conformance.ts";
import { readEnvOr } from "./contracts.ts";
import { deliveredIssueEscalationRef, type GateTarget, gateTargetLive, gateTargetOwner, gateTargetsFromProbeTargetVar, gateTargetsFromProbeVar, ISSUE_OPEN_AFTER_DELIVERY_ELEMENT, issueOpenAfterDeliveryQuestion, issueSettleSubjects, readinessTargetNote, settleEscalationQuestion, withReadinessTargetNotes } from "./deliveredIssue.ts";
import { deliveryGraphRuns, parseHumanLabels } from "./deliveryGraphRun.ts";
import { DELIVERY_HUMAN_ELEMENT, DELIVERY_WAIT_ESCALATION_TWIN_SUFFIX, type DeliveryHumanTaskResolution, decodeLivePrompt, deliveryHumanContextQuestion, deliveryHumanContextUrl, isDeliveryHumanElement, needsLiveDeliveryPrompt, resolveDeliveryHumanTask, UNRESOLVED_DELIVERY_HUMAN_QUESTION } from "./deliveryHuman.ts";
import { caseInsensitiveOwnerReaders, deliveryOwnerReaders } from "./deliveryOwnerReaders.ts";
import { FEATURE_ACTIVE_STATUSES, type OpenUserTask, PLAN_ACTIVE_STATUSES, PR_ACTIVE_STATUSES, PROBE_POSITION_LOOKUP_DEADLINE_MS, type UserTaskSearchItem } from "./deliveryPasses.ts";
import { type EngineHeaderSource, type EngineRest, engineHeaderSource, resolveEngineHeaders } from "./engineAuth.ts";
import { resolveEngineAddress } from "./enginePreflight.ts";
import { fetchFullVariableValue } from "./engineVariable.ts";
import { ESCALATION_STEWARD_PROCESS_ID } from "./escalationSteward.ts";
import { blockedFeatureQuestion, FEATURE_BLOCKED_ELEMENT, FEATURE_ESCALATION_ELEMENT, featureEscalations, featureRuns, readinessWaitLabel } from "./feature.ts";
import { FOLLOWUP_REVIEW_ELEMENT, followUpReviewSubjects, openFollowUpReviewKeys } from "./followUps.ts";
import { FRICTION_PROCESS_ID, FRICTION_SUMMARY_ELEMENT, frictionAppBaseUrl, frictionIntervalMs, frictionRepo, frictionSummaryMayBeOpen, frictionSweepSummary, frictionSweeps, leaseLive, nextSweepDelayMs, readWatermark } from "./friction.ts";
import { assessmentAcceptor, assessmentAcceptVariables, assessmentHeadFromQuestion, ESCALATION_CONTEXT_UNAVAILABLE_QUESTION, STEWARD_ACCEPTOR } from "./humanAssessment.ts";
import { escalatedForInstance, ISSUE_LABELLING_REVIEW_ELEMENT, issueLabellingDecisions, labellingReviewQuestion } from "./issueLabelling.ts";
import { type IssueComment, listIssueComments } from "./issuePrLink.ts";
import { planReviews, plans } from "./plan.ts";
import { parsePr } from "./prParse.ts";
import { escs, prs, prsTracking } from "./prSubmit.ts";
import { isoDurationToMs } from "./reviewWait.ts";
import { serialTx } from "./serialTx.ts";
import { FEATURE_ESCALATION_HEAL_GRACE_MS, now, PR_ESCALATION_HEAL_GRACE_MS } from "./serviceConfig.ts";
import { TRIAGE_REVIEW_ELEMENT, triageReviewQuestion, triageRuns } from "./triage.ts";
import { trialMergeAudits } from "./trialMerge.ts";
import { buildUserTaskRow, HUMAN_ESCALATION_ELEMENT, ISSUE_CLAIM_ESCALATION_ELEMENT, issueClaimEscalationQuestion, LOCK_DRAIN_ESCALATION_ELEMENT, latestFeatureEscalationQuestion, latestOpenEscalationQuestion, latestPlanReviewFindings, latestTrialMergeQuestion, lockDrainEscalationQuestion, PLAN_REVIEW_ELEMENT, PR_ESCALATION_PRODUCER_ELEMENTS, PR_MERGE_APPROVAL_ELEMENT, PR_RECORD_ANSWER_ELEMENT, PR_RECORD_MERGE_ANSWER_ELEMENT, PR_WAIT_ANSWER_ELEMENT, PR_WAIT_MERGE_ANSWER_ELEMENT, prEscalations, READINESS_ESCALATION_ELEMENT, READINESS_ESCALATION_PF_ELEMENT, readinessEscalationQuestion, reconcileUserTasks, TRIAL_MERGE_ELEMENT, type UserTaskContext, type UserTaskRow, userTaskKindLabel, userTasks } from "./userTasks.ts";


/** Engine-first sweep (issue #358): read EVERY open (`CREATED`) native user task from the engine over
 * the raw Camunda-8 `/v2/user-tasks/search` surface (the same raw-REST search surface
 * `pollIncidents`/`pollJobActivation`/`pollWaveGates` use) and keep those whose `elementId` is a
 * surfaced escalation kind (`USER_TASK_KIND_LABELS`). This is the authoritative "what is open" set —
 * a task is discovered IFF the ENGINE reports it open, regardless of whether any tracked subject row
 * references its instance — so an escalation on an untracked/orphaned instance (the reported 19153
 * case) is surfaced too. Pages defensively so a large open set is never silently truncated to the
 * first page; best-effort transport (a failed page projects what was gathered and retries next pass).
 * Deduped by `userTaskKey` so a page overlap can't double-project one task. */
async function sweepOpenEscalationTasks(
  base: string,
  headers: EngineHeaderSource,
  signal?: AbortSignal,
): Promise<{ tasks: OpenUserTask[]; complete: boolean }> {
  const out: OpenUserTask[] = [];
  let complete = false;
  const seen = new Set<string>();
  const limit = 100;
  let from = 0;
  for (let guard = 0; guard < 1000; guard++) {
    if (signal?.aborted) break; // caller's deadline elapsed → INCOMPLETE
    let items: UserTaskSearchItem[];
    try {
      const res = await fetch(`${base}/user-tasks/search`, {
        signal,
        method: "POST",
        headers: await resolveEngineHeaders(headers),
        body: JSON.stringify({ filter: { state: "CREATED" }, page: { from, limit } }),
      });
      if (!res.ok) break; // engine unhappy (e.g. 401) → INCOMPLETE; → project what we have, retry next pass
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      const body = (await res.json()) as { items?: UserTaskSearchItem[] };
      items = body.items ?? [];
    } catch (err) {
      console.error(`[poller] user-task sweep: ${err}`);
      break;
    }
    for (const it of items) {
      // Re-filter state defensively in case the wire filter is ignored — only OPEN (`CREATED`) tasks are
      // answerable, so a lagging COMPLETED/CANCELED read must never surface a dead affordance (#294).
      if (typeof it.state === "string" && it.state.toUpperCase() !== "CREATED") continue;
      const elementId = typeof it.elementId === "string" ? it.elementId : undefined;
      if (!elementId || userTaskKindLabel(elementId) === undefined) continue;
      const userTaskKey = it.userTaskKey == null ? "" : String(it.userTaskKey);
      if (!userTaskKey || seen.has(userTaskKey)) continue;
      seen.add(userTaskKey);
      out.push({ userTaskKey, elementId, processInstanceKey: it.processInstanceKey == null ? "" : String(it.processInstanceKey), rootProcessInstanceKey: it.rootProcessInstanceKey == null ? "" : String(it.rootProcessInstanceKey), formKey: it.formKey == null ? "" : String(it.formKey), elementInstanceKey: it.elementInstanceKey == null ? "" : String(it.elementInstanceKey) });
    }
    // Only an EMPTY page proves the end (issue #940): an engine that clamps `page.limit` below the
    // requested size returns a full-but-short page, and treating that as the last page silently
    // truncated the open set while still reporting it COMPLETE — an open escalation past the clamp
    // never reached `user_tasks`, and the complete-set delete gate even retired its row.
    if (items.length === 0) {
      complete = true; // reached the end: the open set is authoritative
      break;
    }
    from += items.length;
  }
  return { tasks: out, complete };
}

/** Read-time freshness for `listEscalations` (issue #1207): the engine's CURRENT open escalation
 * `userTaskKey` set, from the SAME canonical sweep the poller uses ({@link sweepOpenEscalationTasks}) —
 * no second sweep. Answers `null` when the sweep was partial/failed, so the caller keeps the persisted
 * rows unfiltered (the poller's #1122 delete gate: absence is decided only on a COMPLETE open set). */
export const ENGINE_OPEN_ESCALATION_TIMEOUT_MS = 4000;
export async function engineOpenEscalationKeys(
  engineRest?: EngineRest,
  opts: { timeoutMs?: number } = {},
): Promise<Set<string> | null> {
  const tasks = await engineOpenEscalationTasks(engineRest, opts);
  return tasks ? new Set(tasks.map((t) => t.userTaskKey)) : null;
}

/** The engine's CURRENT open escalation tasks (key + owning instance), from the SAME canonical paged
 * sweep as {@link engineOpenEscalationKeys}; `null` when the sweep was partial/failed/timed out. */
export async function engineOpenEscalationTasks(
  engineRest?: EngineRest,
  opts: { timeoutMs?: number } = {},
): Promise<{ userTaskKey: string; elementId: string; processInstanceKey: string }[] | null> {
  const rest = engineRest ?? { restAddress: resolveEngineAddress().restAddress };
  const base = rest.restAddress.replace(/\/+$/, "");
  const headers = engineHeaderSource({ "content-type": "application/json" }, rest.auth);
  // This runs on the user-facing GET /escalations path, so it is BOUNDED: a hung/slow engine must not
  // hang the listing. The signal aborts in-flight fetches; the race also covers a hang outside fetch
  // (e.g. header/token resolution). On timeout → null → persisted rows unfiltered.
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, opts.timeoutMs ?? ENGINE_OPEN_ESCALATION_TIMEOUT_MS);
  });
  const sweep = sweepOpenEscalationTasks(base, headers, controller.signal)
    .then((s) => (s.complete && !controller.signal.aborted ? s.tasks : null))
    .catch(() => null);
  try {
    return await Promise.race([sweep, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Answer fallback (issue #1479): the owning process instance of an open escalation task the
 * `user_tasks` read model has NOT projected, located through the canonical PAGED engine sweep. A
 * bare-key completion of an unprojected task otherwise falls back to an unscoped `openUserTasks()`,
 * which reads only the engine's first page and 404s on a busy engine. Returns `undefined` when the
 * task is projected (the completer scopes through the read model itself), or when the engine does not
 * report it open / the sweep is unavailable (the completer's own resolution then decides). */
export async function unprojectedEscalationInstance(
  data: DataLayer,
  userTaskKey: string,
  engineRest?: EngineRest,
): Promise<string | undefined> {
  const key = userTaskKey.trim();
  if (!key) return undefined;
  try {
    if (await userTasks(data).get(key)) return undefined;
  } catch {
    // read model unavailable → still try the engine
  }
  const open = await engineOpenEscalationTasks(engineRest);
  const pik = open?.find((t) => t.userTaskKey === key)?.processInstanceKey.trim();
  return pik || undefined;
}

/** Reconcile the unified Tasks-inbox read-model (`user_tasks`) against the engine's currently-open
 * native user-task escalations (issues #236, #358). The Tasks page lists EVERY open escalation awaiting
 * a human decision — the feature kinds (`feature-escalation` / `feature-blocked`), the epic/PR kinds
 * (`plan-review-decision`, `trial-merge-decision`, `wait-answer` / `wait-merge-answer`), and the
 * conformance ack (`conformance-escalation`) — that otherwise had no app-side pointer, so the pages
 * could not drive their completion.
 *
 * The source of truth for WHICH escalations are open is the ENGINE, not the tracked subject set (#358):
 *   • When the raw-REST surface is available (`engineRest`, always supplied in production), an
 *     engine-first sweep (`sweepOpenEscalationTasks`) lists every open escalation the engine reports —
 *     tracked OR orphaned — so a task on an untracked/orphaned instance (the reported 19153 case) is
 *     surfaced and answerable, not stranded invisible.
 *   • Subject rows only ENRICH (they never gate): `subjectByInstance` maps the task's
 *     `processInstanceKey` to its feature/plan/PR/conformance subject for `subject_title` / `subject_url`
 *     / `question`. A task whose instance no subject row references falls back to a stable non-blank
 *     subject (the instance key) and a null question, so it still renders.
 *
 * Without `engineRest` (unit tests / a degraded no-REST host) it falls back to the typed-seam
 * per-active-subject scan: the `openUserTasks` seam carries no `processInstanceKey`, so a task can only
 * be reached THROUGH a tracked subject whose instance key we already hold — hence that path is
 * tracked-only. Both paths feed the SAME `project`/`contextFor` enrichment derivation, so a tracked task
 * projects identically however it was discovered; only DISCOVERY differs by capability (no duplicate
 * enrichment). `reconcileUserTasks` then diffs the desired open set against the persisted rows so a
 * completed task's row is deleted (answered here, via the task inbox, or out-of-band) and `showCount`
 * reflects live pending work. Best-effort + idempotent — per-instance failures are isolated so one bad
 * instance never stalls the pass. */
/** The subset of a Camunda-8 `/v2/process-instances/search` result item this app reads to walk a
 * callActivity instance hierarchy (issue #633). `processInstanceKey` is the instance; the engine's
 * read-model parent/root keys (Magikcraft/nano-bpm#977) let a caller relate a child instance to its
 * ancestors — this pass only needs `processInstanceKey` (it filters BY `parentProcessInstanceKey`, so
 * every returned row is by construction a child of the queried parent). Keys are stringified
 * defensively (the wire may send a JSON number or string). */
interface ProcessInstanceSearchItem {
  processInstanceKey?: string | number;
}

/** Enumerate every DESCENDANT process instance of `rootKey` in its callActivity hierarchy (issue #633)
 * over the raw Camunda-8 `/v2/process-instances/search` surface, walking `parentProcessInstanceKey`
 * breadth-first. Returns the descendant instance keys (NOT including `rootKey` itself). The engine
 * exposes a `parentProcessInstanceKey` filter but no `rootProcessInstanceKey` one, so the hierarchy is
 * walked level by level (parent → children → grandchildren): the fine-grained cells nest two deep
 * (`plan-fanout` → `implement-cell` → `human-escalation`), and a deeper future graph is covered by the
 * BFS. Bounded by a total-instance guard so a pathological/looping hierarchy can neither explode nor
 * spin; best-effort transport — a failed page/level returns what was gathered so far. Deduped so a
 * re-parented row can't be walked twice. */
export async function searchDescendantInstanceKeys(
  base: string,
  headers: EngineHeaderSource,
  rootKey: string,
  /** `enter` runs on every instance BEFORE its children are searched; false skips them. */
  options: { enter?: (key: string) => Promise<boolean>; signal?: AbortSignal } = {},
): Promise<{ keys: string[]; complete: boolean }> {
  const out: string[] = [];
  // `complete` is false when ANY page/level failed (401 during an auth outage, transport error, guard
  // hit): a caller deciding on ABSENCE (e.g. "no escalation task open anywhere in the tree") must not
  // act on a partial walk (issue #1122).
  let complete = true;
  const seen = new Set<string>([rootKey]);
  let frontier = [rootKey];
  const limit = 100;
  const MAX_INSTANCES = 1000; // hard cap so a pathological hierarchy can't unbounded-fan-out this pass
  for (let depth = 0; depth < 64 && frontier.length > 0 && out.length < MAX_INSTANCES; depth++) {
    const next: string[] = [];
    for (const parent of frontier) {
      if (options.enter && !(await options.enter(parent))) continue;
      let from = 0;
      for (let guard = 0; guard < 1000; guard++) {
        let items: ProcessInstanceSearchItem[];
        try {
          const res = await fetch(`${base}/process-instances/search`, {
            method: "POST",
            ...(options.signal ? { signal: options.signal } : {}),
            headers: await resolveEngineHeaders(headers),
            body: JSON.stringify({ filter: { parentProcessInstanceKey: parent }, page: { from, limit } }),
          });
          if (!res.ok) {
            complete = false; // engine unhappy → walk what we have (INCOMPLETE), retry next pass
            break;
          }
          // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
          const body = (await res.json()) as { items?: ProcessInstanceSearchItem[] };
          items = body.items ?? [];
        } catch (err) {
          console.error(`[poller] process-instance hierarchy walk (${parent}): ${err}`);
          complete = false;
          break;
        }
        for (const it of items) {
          const key = it.processInstanceKey == null ? "" : String(it.processInstanceKey);
          if (!key || seen.has(key)) continue;
          seen.add(key);
          out.push(key);
          next.push(key);
          if (out.length >= MAX_INSTANCES) break;
        }
        if (out.length >= MAX_INSTANCES) {
          complete = false; // capped: unvisited instances remain
          break;
        }
        if (items.length < limit) break; // last page
        from += items.length;
        if (guard === 999) complete = false; // page guard exhausted with more pages pending
      }
    }
    frontier = next;
  }
  if (frontier.length > 0) complete = false; // depth guard hit with unwalked children
  return { keys: out, complete };
}

/** Gather the element instances of an epic's plan-fanout instance AND every callActivity DESCENDANT of
 * it (issue #633) into ONE flat list the canonical `deriveEpicPhaseLive` reads — so once a wave/slice
 * runs as a child cell instance (ADR 0006 S4) the "furthest-reached live element" derivation still sees
 * the token position INSIDE the child, not just the parent spine. Extends the derivation's INPUT via the
 * engine's native parent/root traversal rather than adding a second phase deriver (derivation over
 * duplication). Without the raw-REST surface (`rest` null — unit tests / a degraded no-REST host) it
 * degrades to the parent instance alone (the pre-composition behaviour), since the typed seam cannot
 * enumerate children. */
export async function gatherHierarchyElementInstances(
  engine: Pick<EngineClient, "searchElementInstances">,
  rest: { base: string; headers: EngineHeaderSource } | null,
  rootKey: string,
): Promise<Awaited<ReturnType<EngineClient["searchElementInstances"]>>> {
  const instanceKeys = [rootKey];
  if (rest) {
    const descendants = await searchDescendantInstanceKeys(rest.base, rest.headers, rootKey);
    // An incomplete walk (auth outage, transport error, guard cap) may have missed the furthest-active
    // child, so a phase derived from it could regress the stored phase: fail so the caller keeps it.
    if (!descendants.complete) throw new Error("descendant-instance walk incomplete");
    instanceKeys.push(...descendants.keys);
  }
  const all: Awaited<ReturnType<EngineClient["searchElementInstances"]>> = [];
  for (const key of instanceKeys) {
    all.push(...(await engine.searchElementInstances({ processInstanceKey: key })));
  }
  return all;
}

/** The "waiting on …" clause for a parked feature-preflight `readiness-escalation-pf` task (issue #1350).
 *  Reads the probe that timed out from the task's own element-instance scope (`escalatedProbe`); when
 *  that can't be resolved, names the run's configured `readinessProbes` as configured prerequisites. A
 *  search row the engine clipped (`isTruncated`) is re-read in full via `fetchFull`. `null` when nothing
 *  is readable. */
export async function readinessPreflightLabel(
  engine: Pick<EngineClient, "searchVariables" | "searchElementInstanceWaitStates">,
  processInstanceKey: string,
  userTaskKey: string,
  fetchFull: (variableKey: string) => Promise<string | undefined>,
  opts: {
    /** The task's element instance when the discovery surface already reported it: skips the wait-state
     *  lookup entirely (some gateways reject its `USER_TASK` filter). */
    elementInstanceKey?: string;
    /** Per-poll memo of the instance's USER_TASK wait states, so sibling escalations share ONE lookup. */
    waitStates?: Map<string, Promise<readonly { waitStateType?: string; userTaskKey?: string | number | null; elementInstanceKey?: string | number | null }[]>>;
    /** Per-poll memo of the instance's configured-prerequisites label, so sibling tasks on a pre-#1350
     *  definition (no `escalatedProbe`) fetch and decode `readinessProbes` ONCE per instance per poll. */
    configuredLabels?: Map<string, Promise<string | null>>;
    /** Per-poll memo of the instance's decoded `readinessProbes` list and its probe→position index, so N
     *  parked tasks on one instance read and scan the list ONCE per poll. */
    configuredProbes?: Map<string, Promise<{ list: unknown[]; index: Map<string, number[]> } | null>>;
  } = {},
): Promise<string | null> {
  // A blank owning instance key would reach the variable search as an empty filter, which adapters drop:
  // the query would then match ANOTHER run's probes. Fail closed before any lookup.
  processInstanceKey = processInstanceKey.trim();
  if (!processInstanceKey) return null;
  const decodeRow = async (row: { value: string; isTruncated?: boolean; variableKey?: string } | undefined): Promise<unknown> => {
    if (!row) return undefined;
    let raw: string | undefined = row.value;
    if (row.isTruncated === true) raw = row.variableKey ? await fetchFull(row.variableKey) : undefined;
    if (raw === undefined) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  };
  // The timed-out probe's 1-based position in the configured list, so same-origin http probes stay
  // distinguishable. Only http probes need it (other kinds name their own target); it is read only then,
  // and only a UNIQUE structural match counts — an ambiguous or failed lookup omits the number.
  // The configured list is read and indexed ONCE per instance per poll (shared via `opts.configuredProbes`
  // across sibling tasks), and reused by the configured-prerequisites fallback below.
  const configuredProbes = (): Promise<{ list: unknown[]; index: Map<string, number[]> } | null> => {
    let pending = opts.configuredProbes?.get(processInstanceKey);
    if (!pending) {
      pending = (async () => {
        const rows = await engine.searchVariables({ processInstanceKey, scopeKey: processInstanceKey, name: "readinessProbes" });
        const list = await decodeRow(rows.find((r) => r.name === "readinessProbes"));
        if (!Array.isArray(list)) return null;
        const index = new Map<string, number[]>();
        for (const [i, p] of list.entries()) {
          const k = JSON.stringify(p);
          index.set(k, [...(index.get(k) ?? []), i + 1]);
        }
        return { list, index };
      })();
      opts.configuredProbes?.set(processInstanceKey, pending);
    }
    return pending;
  };
  const positionOf = async (probe: unknown): Promise<number | null> => {
    // Every kind needs it: http shows only its origin, a redacted target nothing, and an issue and an epic
    // probe on one issue share a label — while Acknowledge affects only this task's probe.
    // Bounded well inside the task's budget: a slow lookup omits the number rather than delaying the
    // known blocker past the task deadline (the question must still name it).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), PROBE_POSITION_LOOKUP_DEADLINE_MS);
    });
    try {
      const configured = await Promise.race([configuredProbes(), timeout]);
      const hits = configured?.index.get(JSON.stringify(probe)) ?? [];
      return hits.length === 1 ? (hits[0] ?? null) : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    let scopeKey = opts.elementInstanceKey?.trim() ?? "";
    if (!scopeKey) {
      let pending = opts.waitStates?.get(processInstanceKey);
      if (!pending) {
        pending = engine.searchElementInstanceWaitStates({ processInstanceKey, waitStateType: "USER_TASK" });
        opts.waitStates?.set(processInstanceKey, pending);
      }
      const parks = await pending;
      const park = parks.find((p) => p.waitStateType === "USER_TASK" && String(p.userTaskKey ?? "") === userTaskKey);
      scopeKey = park?.elementInstanceKey == null ? "" : String(park.elementInstanceKey);
    }
    if (scopeKey) {
      const rows = await engine.searchVariables({ processInstanceKey, scopeKey, name: "escalatedProbe" });
      const probe = await decodeRow(rows.find((r) => r.name === "escalatedProbe"));
      const label = probe === undefined || probe === null ? null : readinessWaitLabel([probe], "blocker", await positionOf(probe));
      if (label) return label;
    }
  } catch (err) {
    console.error(`[poller] readiness preflight escalated probe (${processInstanceKey}): ${err}`);
  }
  try {
    // A pre-#1350 run has no `escalatedProbe`, but each multi-instance iteration still carries its own
    // `probe`: read it through the task's effective scope chain before falling back to the root list.
    const rows = await engine.searchVariables({ processInstanceKey, userTaskKey, name: "probe" });
    const probe = await decodeRow(rows.find((r) => r.name === "probe" && (r.processInstanceKey === undefined || String(r.processInstanceKey) === processInstanceKey)));
    const label = probe === undefined || probe === null ? null : readinessWaitLabel([probe], "blocker", await positionOf(probe));
    if (label) return label;
  } catch (err) {
    console.error(`[poller] readiness preflight task probe (${processInstanceKey}): ${err}`);
  }
  const readConfigured = async (): Promise<string | null> => {
    const configured = await configuredProbes();
    return configured ? readinessWaitLabel(configured.list, "configured") : null;
  };
  let configured = opts.configuredLabels?.get(processInstanceKey);
  if (!configured) {
    configured = readConfigured();
    opts.configuredLabels?.set(processInstanceKey, configured);
  }
  return await configured;
}

/** The full-value variable reader bound to a poll's raw-REST context, so a clipped variable is re-read
 *  from the SAME engine (address + auth) the poll searched, not the process-wide defaults. */
export function fullVariableReader(
  engineRest?: EngineRest,
  fetchImpl?: typeof fetch,
): (variableKey: string) => Promise<string | undefined> {
  return (k) => fetchFullVariableValue(k, { restAddress: engineRest?.restAddress, auth: engineRest?.auth, fetchImpl });
}

/** Options for the escalation-inbox reconcile ({@link reconcileEscalationInbox} / {@link pollUserTasks}). */
export interface UserTaskReconcileOpts {
  /** PR conversation-comment reader for the human-assessment marker resume (issue #1037). Defaults
   *  to the GitHub reader when `githubToken` is set; absent both, no marker resume is attempted. */
  readAssessmentComments?: (repo: string, prNumber: number) => Promise<IssueComment[] | null>;
  githubToken?: string;
  /** Full-value read for a variable the engine search clipped (`isTruncated`); defaults to the
   *  engine REST `GET /variables/{key}` with the canonical engine auth. A test seam. */
  fetchFullVariable?: (variableKey: string) => Promise<string | undefined>;
}

/** The outcome of one escalation-inbox reconcile: the desired (engine-open, enriched) rows, and whether
 *  the engine open set was COMPLETE (deletes are applied only then). */
export interface EscalationInboxReconcile {
  desired: UserTaskRow[];
  complete: boolean;
  /** PR answer tasks parked on a human assessment, whose GitHub marker read is deferred to the caller. */
  assessmentCandidates: AssessmentCandidate[];
}

/** A parked PR answer task awaiting a `nano-assessment: accept <head>` marker (issue #1037). */
export interface AssessmentCandidate {
  userTaskKey: string;
  elementId: string;
  processInstanceKey: string;
  repo: string;
  prNumber: number;
  head: string;
  subjectKey: string;
}

/** Upper bound on the shared reconcile's engine sweep (issue #1479 review). */
export const ESCALATION_RECONCILE_SWEEP_TIMEOUT_MS = 60_000;

/** Upper bound on ONE task's enrichment inside the shared reconcile (issue #1479 review). Mutable only so
 * tests can shorten it; a timed-out enrichment is treated exactly like a failed one. */
export const escalationEnrichmentTimeout = { ms: 15_000 };

/** Shared per-pass time budget for the feature-preflight blocker lookups (issue #1520): `pollUserTasks`
 * would otherwise await each parked preflight task's lookup in turn, and a clipped row's full-value read
 * can take seconds each. Once spent, the remaining tasks use the subject's fallback label without a
 * lookup. Mutable only so tests can shorten it. */
export const readinessPreflightPassBudget = { ms: 10_000 };

let escalationInboxInflight: Promise<EscalationInboxReconcile> | null = null;

/** Reconcile the `user_tasks` escalation read model against the ENGINE's open user tasks (issue #1479).
 *
 * The ONE canonical ingestion path for the escalation inbox / `escalations list`. It is engine-only and
 * GitHub-independent (the assessment-marker read is deferred to `pollUserTasks`), so it is run from THREE places:
 * the main poll pass (`pollUserTasks`), a dedicated engine-only loop in `main.ts` that is NOT queued
 * behind the GitHub-consuming stages (on 2026-12-18 a pass stalled on GitHub timeouts and the inbox
 * stopped ingesting for an hour while the engine held 38 open escalations), and `listEscalations` when
 * the engine reports an open task the read model lacks (read-time adoption).
 *
 * Single-flight: a call while another is running joins it rather than starting a second, concurrent
 * insert/delete plan over the same rows. */
export function reconcileEscalationInbox(
  data: DataLayer,
  engine: EngineClient,
  engineRest?: EngineRest,
  fetchFullVariable?: (variableKey: string) => Promise<string | undefined>,
): Promise<EscalationInboxReconcile> {
  if (escalationInboxInflight) return escalationInboxInflight;
  const run = reconcileEscalationInboxPass(data, engine, engineRest, fetchFullVariable).finally(() => {
    escalationInboxInflight = null;
  });
  escalationInboxInflight = run;
  return run;
}

async function reconcileEscalationInboxPass(
  data: DataLayer,
  engine: EngineClient,
  engineRest: EngineRest | undefined,
  fetchFullVariable: ((variableKey: string) => Promise<string | undefined>) | undefined,
): Promise<EscalationInboxReconcile> {
  const at = now();
  // Raw-REST context (present in production; the reduced-capability seam host passes no `engineRest`) —
  // used by the engine-first sweep AND the escalation self-heal's callActivity-hierarchy confirmation.
  const rest = engineRest
    ? {
        base: engineRest.restAddress.replace(/\/+$/, ""),
        headers: engineHeaderSource({ "content-type": "application/json" }, engineRest.auth),
      }
    : null;

  // ── Enrichment: subject descriptors keyed by the ENGINE process-instance the task parks on ────────
  // Built from EVERY subject row (regardless of status), so a task on a subject whose row already went
  // terminal is still enriched from it. `activeConformanceReviews` carries the retro instance + audit
  // summary for the `conformance-escalation` ack (its instance is tracked on `plan_conformance`, not a
  // delivery aggregate).
  interface Subject {
    type: "feature" | "plan" | "pr" | "delivery" | "friction" | "triage" | "release";
    key: string;
    title?: string | null;
    url?: string | null;
    deliveryLabel?: string | null;
    conformanceSummary?: string | null;
    /** The parked human-node instruction labels for a delivery run, keyed by user-task element id
     *  (`delivery-human-task__<node>`) — the run row's stamped `human_labels`, denormalised so the
     *  Tasks-inbox "Decision context" can explain a parked delivery-graph `human` node (issue #772). */
    humanLabels?: Record<string, string>;
    /** The subject's at-a-glance "waiting on <capability> · …" rollup, denormalised for the readiness
     *  escalation question (issue #674): the wait-gate projection on `plans.wait_gate_label`, or the
     *  feature run's `delivery_label` for the inline preflight. */
    waitGateLabel?: string | null;
    /** A friction sweep's operator summary (issue #1073). */
    frictionSummary?: string | null;
    /** An issue-triage run's before-video review context (issue #1157). */
    triageReview?: string | null;
    /** A merged PR's follow-up review question (issue #1259). */
    followUpQuestion?: string | null;
    /** A release gate\'s deferred follow-up listing (issue #1359). */
    releaseApproval?: string | null;
  }
  const subjectByInstance = new Map<string, Subject>();
  // Issue #1511: a run's post-merge `issue-delivery-settle` instance escalates ON the run.
  const settleKeysByFeature = new Map<string, string[]>();
  for (const [settleKey, featureKey] of await issueSettleSubjects(data)) settleKeysByFeature.set(featureKey, [...(settleKeysByFeature.get(featureKey) ?? []), settleKey]);
  for (const run of await featureRuns(data).all()) {
    if (run.process_key) {
      subjectByInstance.set(run.process_key, { type: "feature", key: run.feature_key, title: run.title, url: run.issue_url, deliveryLabel: run.delivery_label, waitGateLabel: run.delivery_label });
    }
    for (const settleKey of settleKeysByFeature.get(run.feature_key) ?? []) {
      subjectByInstance.set(settleKey, { type: "feature", key: run.feature_key, title: run.title, url: run.issue_url, deliveryLabel: run.delivery_label });
    }
  }
  for (const plan of await plans(data).all()) {
    if (plan.process_key) subjectByInstance.set(plan.process_key, { type: "plan", key: plan.plan_key, title: plan.title, url: plan.issue_url, waitGateLabel: plan.wait_gate_label });
  }
  for (const pr of await prs(data).all()) {
    if (pr.process_key) subjectByInstance.set(pr.process_key, { type: "pr", key: pr.pr_key, title: pr.title, url: pr.url });
  }
  for (const review of await activeConformanceReviews(data)) {
    if (!review.process_key) continue;
    const plan = await plans(data).get(review.plan_key);
    subjectByInstance.set(review.process_key, { type: "plan", key: review.plan_key, title: plan?.title ?? null, url: plan?.issue_url ?? null, conformanceSummary: review.summary });
  }
  // A delivery-graph `human` node parks on its run's engine instance; enrich from the run row so the
  // Tasks inbox shows the graph's title (its `run_key` as the stable subject key), mirroring the
  // feature/plan/pr enrichment. The row's inlined `delivery-human-task__<node>` id is recognised by
  // the shared `userTaskKindLabel` predicate, and buckets as `delivery` (below).
  for (const run of await deliveryGraphRuns(data).all()) {
    if (run.process_key) subjectByInstance.set(run.process_key, { type: "delivery", key: run.run_key, title: run.title, url: null, humanLabels: parseHumanLabels(run.human_labels) });
  }

  // A friction-sweep summary (issue #1073) parks on the sweep's own instance — the sweep row is keyed by
  // it. Its "Decision context" is the same summary (with every opened/updated issue link) the form renders.
  for (const sweep of await frictionSweeps(data).all()) {
    subjectByInstance.set(sweep.sweep_key, {
      type: "friction",
      key: sweep.sweep_key,
      title: `Friction sweep ${sweep.window_start} → ${sweep.window_end}`,
      url: `${frictionAppBaseUrl()}/app/pages/friction`,
      frictionSummary: frictionSweepSummary(sweep, frictionAppBaseUrl()),
    });
  }

  // An issue-triage run's before-video review (issue #1157) parks on the run's own instance.
  for (const run of await triageRuns(data).all()) {
    if (run.process_key) {
      subjectByInstance.set(run.process_key, { type: "triage", key: run.triage_key, title: run.title, url: run.issue_url, triageReview: triageReviewQuestion(run) });
    }
  }
  // A release gate's approval task (issue #1359) parks on the gate's own instance.
  for (const gate of await releaseGatesTracking(data).find({ derived_status: "awaiting_approval" })) {
    if (gate.process_key) {
      subjectByInstance.set(gate.process_key, {
        type: "release",
        key: gate.gate_key,
        title: `Release of ${gate.repo}`,
        url: `https://github.com/${gate.repo}/issues?q=is%3Aopen+label%3A${DEFERRED_LABEL}`,
        releaseApproval: releaseApprovalQuestion(gate),
      });
    }
  }

  // A merged PR's follow-up review (issue #1259) parks on its own `followup-review` instance; its subject
  // is the merged PR and its "Decision context" lists the deferred follow-ups.
  for (const r of await followUpReviewSubjects(data)) {
    const pr = parsePr(r.prKey);
    subjectByInstance.set(r.processKey, { type: "pr", key: r.prKey, title: `Follow-ups of ${r.prKey}`, url: pr ? `https://github.com/${pr.repo}/pull/${pr.number}` : null, followUpQuestion: r.question });
  }

  // Per-element subject type for an ORPHANED task (no subject row) — the kind implies its aggregate even
  // when tracking is lost, so the fallback row still buckets correctly on the page.
  const DEFAULT_SUBJECT_TYPE: Readonly<Record<string, "feature" | "plan" | "pr" | "friction" | "triage" | "release">> = {
    [RELEASE_APPROVAL_ELEMENT]: "release",
    [FRICTION_SUMMARY_ELEMENT]: "friction",
    [TRIAGE_REVIEW_ELEMENT]: "triage",
    [FEATURE_ESCALATION_ELEMENT]: "feature",
    [HUMAN_ESCALATION_ELEMENT]: "feature",
    [FEATURE_BLOCKED_ELEMENT]: "feature",
    [ISSUE_OPEN_AFTER_DELIVERY_ELEMENT]: "feature",
    [PLAN_REVIEW_ELEMENT]: "plan",
    [TRIAL_MERGE_ELEMENT]: "plan",
    [CONFORMANCE_ESCALATION_ELEMENT]: "plan",
    [READINESS_ESCALATION_PF_ELEMENT]: "feature",
    [READINESS_ESCALATION_ELEMENT]: "plan",
    [LOCK_DRAIN_ESCALATION_ELEMENT]: "feature",
    [ISSUE_CLAIM_ESCALATION_ELEMENT]: "feature",
    [PR_WAIT_ANSWER_ELEMENT]: "pr",
    [PR_WAIT_MERGE_ANSWER_ELEMENT]: "pr",
    [PR_MERGE_APPROVAL_ELEMENT]: "pr",
    // The batched issue-labelling review (issue #896) has no subject row: its subject is the triage
    // instance itself (`subjectKey` falls back to the process instance key).
    [ISSUE_LABELLING_REVIEW_ELEMENT]: "triage",
    [FOLLOWUP_REVIEW_ELEMENT]: "pr",
  };

  // PR subject recovery for an instance NO row tracks (issue #940): a PR's `process_key` names only ONE
  // loop instance at a time, but a merge-loop can still be parked on `wait-merge-answer` after the row was
  // re-pointed (a reconverge hand-back, a re-submit, a repeated `startMerge`). Keyed by the instance, that
  // task fell back to `subject_key = processInstanceKey`, so it was missing from `/app/api/escalations`
  // and from `/status` `openEscalation` while the row read `escalated`. Every review/merge-loop instance
  // is seeded with its `prKey`, so recover the subject from that variable — the PR's ONE canonical key.
  const prSubjectByPrKey = new Map<string, Subject>();
  for (const pr of await prs(data).all()) {
    prSubjectByPrKey.set(pr.pr_key, { type: "pr", key: pr.pr_key, title: pr.title, url: pr.url });
  }
  // Recovery is keyed on the OWNING instance, never on the PR alone: a PR can carry several open
  // escalations from different (replaced) loop instances, so an old parked task must read ITS OWN
  // escalation (the instance's seeded `escalationId`), never the PR's newest one — otherwise it could
  // surface (and, via an accepted assessment marker, auto-complete on) a replacement instance's question.
  const recoveredByInstance = new Map<string, { prKey: string | null; escalationId: number | null }>();
  const recoveredEscalationIdByInstance = new Map<string, number | null>();
  const prSubjectFromInstanceVars = async (elementId: string, processInstanceKey: string): Promise<Subject | undefined> => {
    if (DEFAULT_SUBJECT_TYPE[elementId] !== "pr" || !processInstanceKey) return undefined;
    if (typeof engine.searchVariables !== "function") return undefined;
    let rec = recoveredByInstance.get(processInstanceKey);
    if (rec === undefined) {
      rec = { prKey: null, escalationId: null };
      try {
        for (const name of ["prKey", "escalationId"]) {
          const rows = await engine.searchVariables({ processInstanceKey, scopeKey: processInstanceKey, name });
          for (const row of rows) {
            if (row.name !== name || String(row.scopeKey) !== processInstanceKey) continue;
            const v: unknown = JSON.parse(row.value);
            if (name === "prKey" && typeof v === "string" && v.trim() !== "") rec.prKey = v.trim();
            if (name === "escalationId" && typeof v === "number" && Number.isInteger(v)) rec.escalationId = v;
          }
        }
      } catch (err) {
        console.error(`[poller] PR subject recovery (${processInstanceKey}): ${err}`);
      }
      recoveredByInstance.set(processInstanceKey, rec);
    }
    if (rec.prKey === null) return undefined;
    recoveredEscalationIdByInstance.set(processInstanceKey, rec.escalationId);
    return prSubjectByPrKey.get(rec.prKey) ?? { type: "pr", key: rec.prKey, title: null, url: null };
  };

  // The SINGLE enrichment derivation both discovery paths feed: resolve one open escalation task (by
  // element + the instance it parks on) into its desired-row context, enriching from its subject row
  // when the instance is tracked or a per-kind fallback when it is orphaned. Returns `null` for a
  // non-escalation element (the leak guard) so an arbitrary internal user task can never reach the inbox.
  //
  // Parent/root correlation (#603/#633): a task parked inside a callActivity CHILD instance (the shared
  // `human-escalation`/`implement-cell` cells, ADR 0006 S4) has a `processInstanceKey` no subject row
  // tracks — its owning feature/plan run is the PARENT run, tracked under the `rootProcessInstanceKey`
  // the engine reports (Magikcraft/nano-bpm#977). So the subject resolves off the DIRECT instance first
  // and falls back to the ROOT (top-level ancestor) instance, correlating the child-instance escalation
  // back to the parent run rather than stranding it as an orphan.
  // One wait-state lookup per instance per poll, shared by sibling readiness escalations (#1350 review).
  const waitStatesByInstance = new Map<string, Promise<readonly { waitStateType?: string; userTaskKey?: string | number | null; elementInstanceKey?: string | number | null }[]>>();
  const configuredLabelsByInstance = new Map<string, Promise<string | null>>();
  const configuredProbesByInstance = new Map<string, Promise<{ list: unknown[]; index: Map<string, number[]> } | null>>();
  // Issue #1511: what the app knows about a readiness/delivery gate's target issue — is a run still live
  // for it, and does its run carry an open "issue still open after delivery" escalation? Read through the
  // tracking views (the same owner predicate the unowned-skip pass uses); an UNKNOWN liveness reads as
  // live, so a gate is never called unsatisfiable on a guess.
  const openDeliveredIssueTasks = new Map<string, string>();
  // GitHub owner/repo names are case-insensitive: key by the lowercased handle so a probe on
  // `owner/repo#7` finds an escalation or run stored as `Owner/Repo#7`.
  for (const t of await userTasks(data).find({ element_id: ISSUE_OPEN_AFTER_DELIVERY_ELEMENT })) openDeliveredIssueTasks.set(t.subject_key.toLowerCase(), t.user_task_key);
  const ownerReaders = caseInsensitiveOwnerReaders(data, deliveryOwnerReaders(data));
  const targetNoteCache = new Map<string, string | null>();
  const withGateTargetNotes = async (base: string, targets: readonly GateTarget[]): Promise<string> => {
    const notes: (string | null)[] = [];
    for (const target of targets) {
      const { handle } = target;
      const id = `${target.confirmedIssue ? "issue" : "ref"}:${handle.toLowerCase()}`;
      if (!targetNoteCache.has(id)) {
        const escKey = openDeliveredIssueTasks.get(handle.toLowerCase());
        // A merged run whose post-merge settle instance is still deciding (it may close the issue) is live;
        // an unknown or failed ownership lookup also reads as live (never a guessed "unsatisfiable").
        const liveRun = await gateTargetLive(handle, settleKeysByFeature.keys(), () => gateTargetOwner(target, ownerReaders), (err) =>
          console.error(`[poller] gate target ${handle}: ${err}`),
        );
        targetNoteCache.set(id, readinessTargetNote({ handle, liveRun, openEscalation: escKey ? deliveredIssueEscalationRef(escKey, publicBaseUrl()) : null }));
      }
      notes.push(targetNoteCache.get(id) ?? null);
    }
    return withReadinessTargetNotes(base, notes);
  };
  // The parked task's OWN scoped variable (its effective-variable chain: the MI child's `probe`, or a
  // standalone gate's root `probe`) — never the run's whole probe list, which would also name siblings
  // that are already satisfied.
  const taskScopedTargets = async (userTaskKey: string, name: string, parse: (row: { value: string; isTruncated?: boolean } | undefined) => GateTarget[]): Promise<GateTarget[]> => {
    try {
      // Optional enrichment: bound it well below the whole enrichment deadline so a stalled read drops
      // only the target notes, never the gate's already-derived question and subject.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const bound = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("gate target variables timed out")), Math.floor(escalationEnrichmentTimeout.ms / 3));
      });
      bound.catch(() => {});
      const rows = await Promise.race([Promise.resolve().then(() => engine.searchVariables({ userTaskKey, name })), bound]).finally(() => clearTimeout(timer));
      return parse(rows.find((r) => r.name === name));
    } catch (err) {
      console.error(`[poller] gate targets (${userTaskKey}/${name}): ${err}`);
      return [];
    }
  };
  // Issue #1520: ONE time budget shared by every preflight blocker lookup in this pass. It starts at the
  // FIRST lookup (not pass start), so slow discovery/enrichment never pre-spends it.
  let preflightDeadline: number | null = null;
  let preflightBudgetSpent = false;
  const contextFor = async (elementId: string, userTaskKey: string, processInstanceKey: string, rootProcessInstanceKey: string, formKey: string, elementInstanceKey = ""): Promise<UserTaskContext | null> => {
    if (userTaskKindLabel(elementId) === undefined) return null;
    const root = rootProcessInstanceKey.trim();
    // Issue #1916: a delivery-graph `human` node parks on the bare `delivery-human-task` in its OWN shared
    // cell child, so resolve which graph node (and which CALLING instance) it belongs to through the ONE
    // lookup. The subject, labels and form come from that node; an unresolvable one is still shown, with
    // a fallback question, and its completion is refused by the completion door.
    let humanTask: DeliveryHumanTaskResolution | null = null;
    if (elementId === DELIVERY_HUMAN_ELEMENT) {
      try {
        humanTask = await resolveDeliveryHumanTask(engine, { elementId, processInstanceKey });
      } catch (err) {
        humanTask = { ok: false, reason: String(err) };
      }
    }
    const nodeTaskId = humanTask?.ok ? humanTask.nodeTaskId : elementId;
    const subj =
      (humanTask?.ok ? subjectByInstance.get(humanTask.callerInstanceKey) : undefined) ??
      subjectByInstance.get(processInstanceKey) ??
      (root && root !== processInstanceKey ? subjectByInstance.get(root) : undefined) ??
      (await prSubjectFromInstanceVars(elementId, processInstanceKey));
    // Orphaned-task fallback: the kind implies its aggregate even when no subject row references the
    // instance. A delivery-human node's id is inlined (`delivery-human-task__<node>`), so its bucket is
    // derived from the predicate rather than the static per-element table.
    const subjectType = subj?.type ?? DEFAULT_SUBJECT_TYPE[elementId] ?? (isDeliveryHumanElement(elementId) ? "delivery" : "plan");
    const subjectKey = subj?.key ?? processInstanceKey;
    // Denormalise the engine `formKey` so the collapsed Tasks grid renders the deployed `.form` per row
    // (issue #461). Prefer the engine-resolved key the search reported; fall back to the fixed-form kind's
    // static `.form` linkage (`escalationFormId`) when the search omitted it — the delivery-graph `human`
    // node has no static form (varies per node), so it relies wholly on the engine-reported key.
    const resolvedFormKey = (humanTask?.ok ? humanTask.formKey : null) || formKey.trim() || escalationFormId(elementId) || null;
    let question: string | null = null;
    switch (elementId) {
      case FEATURE_ESCALATION_ELEMENT:
      case HUMAN_ESCALATION_ELEMENT:
        // The escalate arm writes the synthesised question to `feature_escalations` keyed by the subject
        // (a standalone slice's `feature_key`, or the epic's `plan_key` for a plan-embedded slice, which
        // has no standalone `feature_runs` row) — the same key `subjectKey` resolves to for either subject.
        // The shared `human-escalation` cell (`escalation`) is the same feature-escalation task relocated
        // into a callActivity child, so it reads the SAME `feature_escalations` log via the correlated
        // (parent/root) subject.
        question = latestFeatureEscalationQuestion(await featureEscalations(data).find({ feature_key: subjectKey }));
        break;
      case FEATURE_BLOCKED_ELEMENT:
        // Issue #1081: record-feature appends the run's reported question/summary (never blank) as the
        // newest `feature_escalations` row on a `blocked` outcome; fall back to the delivery label, then
        // the canonical static reason, so the operator never sees a blank question.
        question =
          latestFeatureEscalationQuestion(await featureEscalations(data).find({ feature_key: subjectKey })) ??
          subj?.deliveryLabel ??
          blockedFeatureQuestion({});
        break;
      case ISSUE_OPEN_AFTER_DELIVERY_ELEMENT:
        // Issue #1511: `delivered-issue-settle` appends the question (naming the merged PRs) before parking.
        // Read by THIS settle instance: a redispatched successor's newer feature escalation must not
        // replace this delivery decision's question.
        question = settleEscalationQuestion(await featureEscalations(data).find({ feature_key: subjectKey }), processInstanceKey) ?? issueOpenAfterDeliveryQuestion(subjectKey, []);
        break;
      case PLAN_REVIEW_ELEMENT:
        question = latestPlanReviewFindings(await planReviews(data).find({ plan_key: subjectKey }));
        break;
      case TRIAL_MERGE_ELEMENT:
        question = latestTrialMergeQuestion(await trialMergeAudits(data, subjectKey));
        break;
      case PR_WAIT_ANSWER_ELEMENT:
      case PR_WAIT_MERGE_ANSWER_ELEMENT:
        if (recoveredEscalationIdByInstance.has(processInstanceKey)) {
          // A recovered (untracked) instance reads ONLY its own escalation; on a missing/mismatched id the
          // question is the explicit unavailable marker, so no steward/automated completer can take it.
          const ownId = recoveredEscalationIdByInstance.get(processInstanceKey);
          const own = ownId == null ? [] : (await prEscalations(data).find({ pr_key: subjectKey, status: "open" })).filter((r) => r.id === ownId);
          // An unidentifiable owner is EXPLICITLY unavailable (not null): it keeps the task human-only.
          question = latestOpenEscalationQuestion(own) ?? ESCALATION_CONTEXT_UNAVAILABLE_QUESTION;
        } else {
          question = latestOpenEscalationQuestion(await prEscalations(data).find({ pr_key: subjectKey, status: "open" }));
        }
        break;
      case FRICTION_SUMMARY_ELEMENT:
        question = subj?.frictionSummary ?? null;
        break;
      case TRIAGE_REVIEW_ELEMENT:
        question = subj?.triageReview ?? null;
        break;
      case FOLLOWUP_REVIEW_ELEMENT:
        question = subj?.followUpQuestion ?? null;
        break;
      case RELEASE_APPROVAL_ELEMENT:
        question = subj?.releaseApproval ?? null;
        break;
      case CONFORMANCE_ESCALATION_ELEMENT:
        question = conformanceEscalationQuestion(subj ? { summary: subj.conformanceSummary } : undefined);
        break;
      case READINESS_ESCALATION_PF_ELEMENT:
      case READINESS_ESCALATION_ELEMENT:
        // The leading readiness/capability gate stalled: surface WHAT it is waiting on. The wait-gate
        // projection already rendered that clause on the subject row (`plans.wait_gate_label`, or the
        // feature preflight's `delivery_label`), with a static readiness-stalled fallback (#674).
        if (elementId === READINESS_ESCALATION_PF_ELEMENT) {
          // Issue #1350 review: derive the feature preflight's blocker clause from the instance's OWN probes
          // at the moment it is parked, never a persisted `delivery_label` (stale once the preflight exits).
          // Prefer the ONE probe whose timeout opened THIS task (`escalatedProbe`, local to the user task's
          // element instance); fall back to the root `readinessProbes` list, labelled as configured
          // prerequisites (not current blockers). Fail-open to the subject's label.
          let pfLabel: string | null = null;
          preflightDeadline ??= Date.now() + readinessPreflightPassBudget.ms;
          const remaining = preflightDeadline - Date.now();
          // A timer may fire a hair before Date.now() reaches the deadline, so a fired budget marks the
          // pass's budget spent explicitly rather than trusting the clock arithmetic alone (#1520).
          if (remaining > 0 && !preflightBudgetSpent) {
            try {
              let budgetTimer: ReturnType<typeof setTimeout> | undefined;
              const budget = new Promise<null>((resolve) => {
                budgetTimer = setTimeout(() => {
                  preflightBudgetSpent = true;
                  resolve(null);
                }, remaining);
              });
              pfLabel = await Promise.race([budget, readinessPreflightLabel(engine, processInstanceKey, userTaskKey, fetchFullVariable ?? (engineRest ? fullVariableReader(engineRest) : async () => undefined), {
                elementInstanceKey,
                waitStates: waitStatesByInstance,
                configuredLabels: configuredLabelsByInstance,
                configuredProbes: configuredProbesByInstance,
              })]).finally(() => clearTimeout(budgetTimer));
            } catch (err) {
              console.error(`[poller] readiness preflight probes (${processInstanceKey}): ${err}`);
            }
          }
          question = readinessEscalationQuestion(pfLabel ?? subj?.waitGateLabel ?? null, "feature-preflight");
        } else {
          question = readinessEscalationQuestion(subj?.waitGateLabel ?? null, "readiness-gate");
        }
        // Issue #1511: say when a target issue has no live run (unsatisfiable until someone acts), and
        // link the target run's open "issue still open after delivery" escalation.
        question = await withGateTargetNotes(question, await taskScopedTargets(userTaskKey, "probe", gateTargetsFromProbeVar));
        break;
      case LOCK_DRAIN_ESCALATION_ELEMENT:
        // A delivery-graph step's drain escalation parks in the callable lock-drain-gate (issue #1362),
        // whose subject resolves to the graph's RUN key: prefer the gate's own `repo` input.
        question = lockDrainEscalationQuestion((await readInstanceString(engine, processInstanceKey, "repo")) ?? subj?.key?.match(/^([^/#\s]+\/[^/#\s]+)#/)?.[1] ?? null, (await readInstanceString(engine, processInstanceKey, "nodeId")) ?? (await readInstanceString(engine, processInstanceKey, "nodeElement")));
        break;
      case ISSUE_CLAIM_ESCALATION_ELEMENT:
        // A plan-fanout / delivery-graph claim parks in the callable issue-claim-gate instance (issue #1668),
        // whose subject resolves to the graph's RUN key: prefer the gate's own `issue` input, falling back to the
        // subject key for the feature/PR claim paths that carry no `issue` (PR #1792 review).
        question = issueClaimEscalationQuestion((await readInstanceString(engine, processInstanceKey, "issue")) ?? subj?.key ?? null, await readInstanceString(engine, processInstanceKey, "claimHolders"), processInstanceKey, await readInstanceString(engine, processInstanceKey, "claimBlocker"));
        break;
      case ISSUE_LABELLING_REVIEW_ELEMENT:
        // The low-confidence proposals this triage instance parked, read from the decision ledger.
        question = labellingReviewQuestion(await escalatedForInstance(data, processInstanceKey));
        break;
    }
    // A delivery-graph `human` node's user-task id is inlined per node (`delivery-human-task__<node>`
    // and its `…__esc` twin), so it can't be a static `case` above (issue #772). Fill its "Decision
    // context" from the run's stamped `human_labels` — otherwise the panel is blank and, because this
    // surface seeds no form variables, the operator has no idea what the run is waiting on. A URL the
    // author embedded in the node instruction is lifted onto `subject_url` so the row's "Link" column /
    // detail link is clickable (issue #813); a delivery run carries no other subject URL (`subj.url` is
    // null), so this is the only link a delivery human task can offer.
    let deliverySubjectUrl: string | null = null;
    if (question === null && humanTask !== null && !humanTask.ok) {
      question = UNRESOLVED_DELIVERY_HUMAN_QUESTION;
    } else if (question === null && isDeliveryHumanElement(elementId)) {
      let livePrompt: string | null = null;
      if (needsLiveDeliveryPrompt(subj?.humanLabels, nodeTaskId)) {
        // An agent/wait/connector escalation twin: read the task's OWN compiler-rendered `prompt`, local
        // to the user task's element instance (fail-open to the static fallback on any read error).
        try {
          const [ei] = await engine.searchElementInstances({ processInstanceKey, elementId, state: "ACTIVE" });
          if (ei) {
            const [row] = await engine.searchVariables({ scopeKey: String(ei.elementInstanceKey), name: "prompt" });
            livePrompt = decodeLivePrompt(row);
          }
        } catch (err) {
          console.error(`[poller] delivery escalation prompt (${processInstanceKey}/${elementId}): ${err}`);
        }
      }
      question = deliveryHumanContextQuestion(subj?.humanLabels, nodeTaskId, livePrompt);
      if (elementId.endsWith(DELIVERY_WAIT_ESCALATION_TWIN_SUFFIX) && question) {
        // The structured `probeTarget` the compiler seeds on the escalation task — not the prompt prose,
        // which carries only diagnostics (no target) for an ordinary issue wait.
        question = await withGateTargetNotes(question, await taskScopedTargets(userTaskKey, "probeTarget", gateTargetsFromProbeTargetVar));
      }
      deliverySubjectUrl = deliveryHumanContextUrl(subj?.humanLabels, nodeTaskId);
    }
    return { userTaskKey, elementId, subjectType, subjectKey, subjectTitle: subj?.title ?? null, subjectUrl: subj?.url ?? deliverySubjectUrl, question, processKey: processInstanceKey, formKey: resolvedFormKey };
  };

  // Desired set, deduped by completable key (a task is open at most once; guard a page overlap / a
  // subject seen under two statuses mid-pass).
  const desiredByKey = new Map<string, UserTaskRow>();
  // Keys auto-resumed from a durable adjudication this pass (issue #806). The reduced-capability scan
  // visits each instance twice (direct + callActivity hierarchy), and both queries snapshot the task
  // BEFORE the resume removes it, so the second visit would otherwise re-attempt a now-gone completion
  // and fall through to projecting the very row we just retired. Recording the key keeps the resume
  // one-shot and out of the inbox.
  const resumedByKey = new Set<string>();
  const assessmentCandidates: AssessmentCandidate[] = [];
  // `live()` turns false once the per-task enrichment bound fires: a timed-out enrichment that later
  // resumes must not apply late mutations (project a row, record a resume, queue an assessment, or
  // auto-complete a task) on top of the fallback decision already taken for it.
  const project = async (elementId: string | undefined, userTaskKey: string, processInstanceKey: string, rootProcessInstanceKey: string, formKey: string, live: () => boolean, elementInstanceKey = "") => {
    if (!elementId) return;
    const rowKey = userTaskKey.trim();
    if (!rowKey || desiredByKey.has(rowKey) || resumedByKey.has(rowKey)) return;
    const ctx = await contextFor(elementId, userTaskKey, processInstanceKey, rootProcessInstanceKey, formKey, elementInstanceKey);
    if (!ctx || !live()) return;
    // Durable adjudication auto-resume (issue #806): before surfacing a NEW convergence `wait-answer`
    // to a human, check whether THIS PR already has a settled adjudication for the SAME question
    // (canonical `questionFingerprint`). If it does, resume the loop with the recorded answer through
    // the canonical `completeUserTaskAttributed` door — attributed to the prior adjudicator and marked
    // `auto_applied` (a machine replay, reversible so a human can still override) so it is never
    // laundered into a first-hand irreversible human authority (Copilot review of #806) — instead of
    // re-parking a human on an already-answered question (PR #800 / proc 46310: the same design
    // question escalated at round 2 and again at round 13). Scoped to the review loop's `wait-answer`
    // on a real PR key; on any resolution failure the task still projects, so an un-resumable question
    // always reaches a human (fail-open to the human).
    // HUMAN-ASSESSMENT RESUME (issue #1037): a PR escalation parked on a human assessment of a
    // "Needs a closer look" verdict for head H resumes as soon as a trusted human posts the
    // `nano-assessment: accept <H>` PR comment — the canonical poller observes the marker and completes
    // the parked task through the ONE attributed human door, attributed to the marker's author, so the
    // resumed `pr.merge` sees a first-hand human acceptance of THIS park. On the convergence loop's
    // `wait-answer` the completion carries `assessmentResume`, routing the token straight back to the
    // converge-gate (which re-checks the marker for the current head) instead of dispatching another
    // review round whose push would invalidate the accepted head. Such a task is human-only, so the
    // adjudication auto-resume below never replays onto it. Any read/complete failure fails open to the
    // inbox (the task still projects).
    const assessedHead = assessmentHeadFromQuestion(ctx.question);
    if (assessedHead !== null) {
      const pr = ctx.subjectType === "pr" ? parsePr(ctx.subjectKey) : null;
      // The GitHub marker read is DEFERRED out of this shared, single-flighted reconcile (issue #1479
      // review): a stalled GitHub read here would block every joiner (the engine-only timer and
      // read-time adoption). The task projects now; `pollUserTasks` reads the marker afterwards.
      if (pr && (elementId === PR_WAIT_ANSWER_ELEMENT || elementId === PR_WAIT_MERGE_ANSWER_ELEMENT)) {
        assessmentCandidates.push({ userTaskKey: rowKey, elementId, processInstanceKey, repo: pr.repo, prNumber: pr.number, head: assessedHead, subjectKey: ctx.subjectKey });
      }
    }
    if (assessedHead === null && elementId === PR_WAIT_ANSWER_ELEMENT && ctx.subjectType === "pr" && ctx.question && parsePr(ctx.subjectKey)) {
      try {
        // The adjudication LOOKUP lives inside this fail-open `try` (not just the resume) so a transient
        // `pr_adjudications.find` error never rejects `project` and aborts `pollUserTasks` mid-pass — the
        // task still projects and the question always reaches a human (SPEC: adjudication-resolution
        // failures fail open to the human).
        const adjudication = matchAdjudication(await prAdjudications(data).find({ pr_key: ctx.subjectKey }), ctx.question);
        // Only auto-resume when the prior adjudicator's provenance is KNOWN. A settled row with a blank
        // `adjudicated_by` (completed out of band, so `latestAdjudicator` returned no actor) must NOT be
        // manufactured into a synthetic `human` actor — that would audit an unknown-provenance replay as
        // a first-hand human decision. Fail open to a fresh human task instead (Copilot review of #806).
        const adjudicatedBy = adjudication?.adjudicated_by?.trim();
        if (!live()) return;
        if (adjudication && adjudicatedBy) {
          const resumed = await completeEscalationAutoApplied(data, engine, {
            userTaskKey: rowKey,
            // The sweep already discovered this task's owning instance — hand it to the resolve so the
            // auto-apply scans that ONE instance, not every open user task engine-wide (issue #806
            // Copilot review: an unfiltered per-task scan makes a single poll pass O(N²) across N
            // already-adjudicated PRs). `contextFor`/the sweep report the task's direct instance, so the
            // filtered scan finds exactly this task; a miss still fails open to the human.
            processInstanceKey,
            question: ctx.question ?? null,
            variables: { answer: adjudication.answer },
            actor: {
              kind: adjudication.adjudicated_kind === "agent" ? "agent" : "human",
              id: adjudicatedBy,
            },
            // Link the auto-apply back to the replayed adjudication (issue #806) so a human revert of the
            // resulting completion invalidates this exact decision instead of it being silently re-applied.
            adjudicationId: adjudication.id,
            // Fence the side effects themselves (issue #1479 review): a completion lookup that stalls
            // past the enrichment deadline must not write the ledger or complete the task late.
            live,
          });
          if (resumed.ok && live()) {
            resumedByKey.add(rowKey);
            return;
          }
        }
      } catch (err) {
        console.error(`[poller] adjudication auto-resume (${ctx.subjectKey}): ${err}`);
      }
    }
    if (!live()) return;
    const row = buildUserTaskRow(ctx, at);
    if (row) desiredByKey.set(rowKey, row);
  };

  let sweepComplete = true;
  const persistedBefore = await userTasks(data).all();
  // Fault isolation (issue #1479): one task's enrichment failing (a read-model error, a hung/failed
  // GitHub assessment read, an auto-resume throw) must never abort the reconcile and leave EVERY other
  // open escalation un-ingested. Fall back to the bare engine-derived row (kind + instance) so the task
  // is still listed and answerable, and treat the pass as incomplete so no delete is decided on it.
  const projectIsolated = async (elementId: string | undefined, userTaskKey: string, processInstanceKey: string, rootProcessInstanceKey: string, formKey: string, elementInstanceKey = "") => {
    // Bounded per task (issue #1479 review): a stalled enrichment read (engine variable/element search,
    // read-model query) must not hold the shared single flight and starve every later healthy task.
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        alive = false;
        reject(new Error(`enrichment timed out after ${escalationEnrichmentTimeout.ms}ms`));
      }, escalationEnrichmentTimeout.ms);
    });
    try {
      await Promise.race([project(elementId, userTaskKey, processInstanceKey, rootProcessInstanceKey, formKey, () => alive, elementInstanceKey), bound]);
    } catch (err) {
      alive = false;
      console.error(`[poller] user task ${userTaskKey}: enrichment failed, projecting the bare engine row: ${err}`);
      sweepComplete = false;
      if (!elementId || desiredByKey.has(userTaskKey) || resumedByKey.has(userTaskKey)) return;
      // Preserve the previously enriched row (its question carries the human-only assessment marker
      // that `refuseAutomatedAssessment` relies on) rather than overwriting it with a bare one.
      const previous = persistedBefore.find((r) => r.user_task_key === userTaskKey);
      if (previous) {
        desiredByKey.set(userTaskKey, previous);
        return;
      }
      // Fail CLOSED for the PR loop's answer tasks: a bare row (question null) would read as an ordinary,
      // agent-answerable question, but the task may be a human-only assessment. Leave it unprojected —
      // the agent completer then refuses it as "not yet projected" — until enrichment succeeds.
      if (elementId === PR_WAIT_ANSWER_ELEMENT || elementId === PR_WAIT_MERGE_ANSWER_ELEMENT) return;
      const subjectType = DEFAULT_SUBJECT_TYPE[elementId] ?? (isDeliveryHumanElement(elementId) ? "delivery" : "plan");
      const row = buildUserTaskRow({ userTaskKey, elementId, subjectType, subjectKey: processInstanceKey, processKey: processInstanceKey || null, formKey: formKey.trim() || escalationFormId(elementId) || null }, at);
      if (row) desiredByKey.set(userTaskKey, row);
    } finally {
      clearTimeout(timer);
    }
  };
  if (rest) {
    // Bounded (issue #1479 review): the shared reconcile owns the sweep's cancellation, so a stalled
    // engine read can never hold the single flight (and every joiner) indefinitely.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ESCALATION_RECONCILE_SWEEP_TIMEOUT_MS);
    const sweep = await sweepOpenEscalationTasks(rest.base, rest.headers, controller.signal).finally(() => clearTimeout(timer));
    if (!sweep.complete || controller.signal.aborted) sweepComplete = false;
    for (const t of sweep.tasks) {
      await projectIsolated(t.elementId, t.userTaskKey, t.processInstanceKey, t.rootProcessInstanceKey, t.formKey, t.elementInstanceKey);
    }
  } else {
    // Reduced-capability fallback (no raw-REST surface): typed-seam per-active-subject scan. The typed
    // seam now carries the parent/root keys (`@nanobpm/urban` ≥ 0.90 / `@nanobpm/engine-wasm` ≥ 0.8.6,
    // Magikcraft/nano-bpm#977), so — unlike the pre-#646 tracked-only path — a task parked inside a
    // callActivity CHILD instance (the shared `human-escalation`/`implement-cell` cells, ADR 0006 S4)
    // correlates back to this tracked subject too: each subject instance is scanned BOTH directly (its
    // own top-level escalations) AND across its whole callActivity hierarchy via the `rootProcessInstanceKey`
    // filter (its native-child cell escalations), so an `implement-cell` → `human-escalation` grandchild
    // escalation surfaces on this path exactly as it does on the raw-REST sweep (issue #633/#646). Deduped
    // by `userTaskKey` in `project`, so the direct + hierarchy passes never double-project a shared task.
    const seen = new Set<string>();
    const scanInstance = async (processKey: string | null | undefined) => {
      if (!processKey || seen.has(processKey)) return;
      seen.add(processKey);
      let direct: { userTaskKey: string; elementId?: string; formKey?: string }[];
      let hierarchy: { userTaskKey: string; elementId?: string; processInstanceKey?: string; rootProcessInstanceKey?: string; formKey?: string }[];
      try {
        [direct, hierarchy] = await Promise.all([
          engine.openUserTasks({ processInstanceKey: processKey }),
          engine.openUserTasks({ rootProcessInstanceKey: processKey }),
        ]);
      } catch (err) {
        console.error(`[poller] user tasks (${processKey}): ${err}`);
        sweepComplete = false;
        return;
      }
      // Direct tasks park on the subject's OWN instance, so their process/root instance IS `processKey`.
      for (const t of direct) await projectIsolated(t.elementId, t.userTaskKey, processKey, processKey, t.formKey ?? "");
      // Hierarchy tasks carry their own (child) `processInstanceKey` and the shared `rootProcessInstanceKey`
      // (= this subject) the engine reports, so `contextFor` correlates the child-instance task to the
      // tracked subject via the root rather than stranding it as an orphan.
      for (const t of hierarchy) await projectIsolated(t.elementId, t.userTaskKey, t.processInstanceKey ?? processKey, t.rootProcessInstanceKey ?? processKey, t.formKey ?? "");
    };
    for (const status of FEATURE_ACTIVE_STATUSES) for (const run of await featureRuns(data).find({ status })) await scanInstance(run.process_key);
    for (const status of PLAN_ACTIVE_STATUSES) for (const plan of await plans(data).find({ status })) await scanInstance(plan.process_key);
    for (const status of PR_ACTIVE_STATUSES) for (const pr of await prs(data).find({ status })) await scanInstance(pr.process_key);
    for (const review of await activeConformanceReviews(data)) await scanInstance(review.process_key);
    // Issue #1511: a merged run's post-merge settle is its OWN top-level instance (the run row is already
    // `merged`, so the active-run scan above never reaches it) — scan every recorded settle instance.
    for (const settleKey of (await issueSettleSubjects(data)).keys()) await scanInstance(settleKey);
    // A delivery-graph `human` node parks on its RUNNING run's engine instance (an awaiting-approval run
    // has no instance yet — mirrors `pollDeliveryGraphPhase`). Scan it too so the inlined
    // `delivery-human-task__<node>` gate surfaces on this reduced-capability path exactly as it does on
    // the engine-first sweep — otherwise the typed-seam host silently drops every delivery human gate.
    for (const run of await deliveryGraphRuns(data).find({ status: "running" })) await scanInstance(run.process_key);
    // A friction sweep's summary task (issue #1073) parks on the sweep's own instance (`sweep_key`) and
    // auto-closes after 24h, so only a recently filed sweep can still hold one — bound the scan to those.
    // A triage run's `triage-review` task parks on the run's own instance (issue #1157).
    for (const run of await triageRuns(data).find({ status: "awaiting_review" })) await scanInstance(run.process_key);
    for (const gate of await releaseGatesTracking(data).find({ derived_status: "awaiting_approval" })) await scanInstance(gate.process_key);
    for (const sweep of await frictionSweeps(data).find({ status: "filed" })) {
      if (frictionSummaryMayBeOpen(sweep, at)) await scanInstance(sweep.sweep_key);
    }
    // An issue-labelling instance parked on its batched review task (issue #896) is tracked only by its
    // `escalated` ledger rows.
    for (const row of await issueLabellingDecisions(data).find({ status: "escalated" })) await scanInstance(row.process_key);
    // A merged PR's follow-up review (issue #1259) until its decisions are recorded.
    for (const key of await openFollowUpReviewKeys(data)) await scanInstance(key);
  }

  const desired = [...desiredByKey.values()];
  const persisted = await userTasks(data).all();
  const { inserts, updates, deletes } = reconcileUserTasks(persisted, desired);
  for (const row of inserts) await userTasks(data).insert(row);
  for (const row of updates) {
    const { user_task_key, created_at, ...patch } = row;
    await userTasks(data).update(user_task_key, { ...patch, updated_at: at });
  }
  // Deletion is decided on ABSENCE, so it needs a COMPLETE open set: a truncated/failed sweep (a 401
  // from an unavailable auth provider, a transport error, a failed per-instance scan) would otherwise
  // delete still-open tasks from the inbox. Skip deletes this pass; the next complete pass reconciles.
  if (sweepComplete) for (const key of deletes) await userTasks(data).delete(key);
  else if (deletes.length > 0) console.error(`[poller] user-task sweep incomplete: kept ${deletes.length} row(s) pending a complete pass`);
  return { desired, complete: sweepComplete, assessmentCandidates };
}

/** Resume parked PR answer tasks whose human-assessment marker (`nano-assessment: accept <H>`, issue
 *  #1037) a trusted human posted. Runs OUTSIDE the shared reconcile flight (issue #1479 review) so a
 *  stalled GitHub read never blocks engine-only ingestion. Any read/complete failure fails open: the
 *  task stays in the inbox. Returns the resumed keys. */
async function resumeAssessedEscalations(
  data: DataLayer,
  engine: EngineClient,
  candidates: AssessmentCandidate[],
  readAssessmentComments: (repo: string, prNumber: number) => Promise<IssueComment[] | null>,
): Promise<Set<string>> {
  const resumed = new Set<string>();
  for (const c of candidates) {
    try {
      const comments = await readAssessmentComments(c.repo, c.prNumber);
      const acceptor = comments ? assessmentAcceptor(comments, c.head) : null;
      // A steward acceptance (issue #1358) is never resumed as a HUMAN decision: the steward's
      // record step completes the task itself, with agent attribution.
      if (!acceptor || acceptor === STEWARD_ACCEPTOR) continue;
      const done = await completeEscalationAsHuman(data, engine, {
        userTaskKey: c.userTaskKey,
        operatorId: acceptor,
        processInstanceKey: c.processInstanceKey,
        variables: assessmentAcceptVariables(c.elementId, { head: c.head, prKey: `${c.repo}#${c.prNumber}` }),
      });
      if (!done.ok) continue;
      resumed.add(c.userTaskKey);
      await userTasks(data).delete(c.userTaskKey);
    } catch (err) {
      console.error(`[poller] assessment marker resume (${c.subjectKey}): ${err}`);
    }
  }
  return resumed;
}

export async function pollUserTasks(
  data: DataLayer,
  engine: EngineClient,
  engineRest?: EngineRest,
  opts: UserTaskReconcileOpts = {},
) {
  const at = now();
  const rest = engineRest
    ? {
        base: engineRest.restAddress.replace(/\/+$/, ""),
        headers: engineHeaderSource({ "content-type": "application/json" }, engineRest.auth),
      }
    : null;
  const reconciled = await reconcileEscalationInbox(data, engine, engineRest, opts.fetchFullVariable);
  const readAssessmentComments =
    opts.readAssessmentComments ??
    (opts.githubToken !== undefined ? (repo: string, n: number) => listIssueComments(repo, n, opts.githubToken ?? "") : undefined);
  const resumed = readAssessmentComments
    ? await resumeAssessedEscalations(data, engine, reconciled.assessmentCandidates, readAssessmentComments)
    : new Set<string>();
  const desired = reconciled.desired.filter((row) => !resumed.has(row.user_task_key));

  // ── Self-heal: `escalated` holds ONLY while parked (issue #642) ──────────────────────────────────
  // `record-feature-escalation` is the sole writer of `status="escalated"`, but the answer loop-back
  // now stamps `running` (via `record-feature-implementing`). This read-side sweep heals any row that
  // is ALREADY stranded at `escalated` — e.g. runs that escalated before the write-side twin shipped
  // (#632), or any future missed transition — by reconciling against the ENGINE's authoritative
  // open-escalation set. But it must NOT decide on absence from THIS pass's `desired` set:
  // `sweepOpenEscalationTasks` is best-effort and breaks early on a paging/transport error, so a
  // truncated `desired` would wrongly flip a genuinely-parked run whose task lived on an unreached page.
  // Confirm each escalated run POSITIVELY, per-instance, against `openUserTasks` (which pins
  // `state:"CREATED"`), and skip healing when that query errors — durable state is mutated only on
  // positive evidence that no `feature-escalation` task is open for the instance (parity with the PR
  // `status="escalated"` contract). Confined to rows with a known `process_key` so an untracked instance
  // is never guessed at.
  //
  // Presence in THIS pass's `desired` set is itself POSITIVE evidence of parking (truncation only ever
  // DROPS tasks, never invents one), so a run whose escalation task was already swept is genuinely
  // parked — skip its per-instance `openUserTasks` RPC entirely (an avoidable N+1 on every tick). Only a
  // run NOT confirmed parked by the sweep falls through to the per-instance check below.
  //
  // A run's escalation may park on its OWN inline `feature-escalation` (same instance as `process_key`)
  // OR — once its implement step runs as a callActivity child cell (ADR 0006 S4, #603/#633) — on the
  // shared `human-escalation` cell's `escalation` element inside a CHILD instance, correlated back to
  // the run via the parent/root key (so the desired row's `subject_key` is the run's `feature_key`, not
  // the child instance). So the swept set is keyed by BOTH the task's own `process_key` AND its
  // correlated `subject_key`, and a run counts as parked when either matches (`process_key` for the
  // inline case, `feature_key` for the child-cell case).
  const sweptParkedEscalations = new Set<string>();
  for (const r of desired) {
    if (r.element_id !== FEATURE_ESCALATION_ELEMENT && r.element_id !== HUMAN_ESCALATION_ELEMENT) continue;
    if (r.subject_type !== "feature") continue;
    if (r.process_key) sweptParkedEscalations.add(r.process_key);
    if (r.subject_key) sweptParkedEscalations.add(r.subject_key);
  }
  for (const run of await featureRuns(data).find({ status: "escalated" })) {
    if (!run.process_key) continue;
    if (sweptParkedEscalations.has(run.process_key) || sweptParkedEscalations.has(run.feature_key)) continue; // already seen parked this pass — no RPC, no heal
    // A just-written escalation may not have its `feature-escalation` user task yet: the sole writer,
    // `record-feature-escalation`, stamps `updated_at` immediately BEFORE the engine creates the task.
    // Skip healing inside the grace window so this pass never races that transition and steals a fresh
    // escalation; a genuinely-stranded (old, or timestamp-less) row is past the window and still healed.
    const escalatedAt = Date.parse(run.updated_at ?? "");
    if (Number.isFinite(escalatedAt) && Date.now() - escalatedAt < FEATURE_ESCALATION_HEAL_GRACE_MS) continue;
    // Confirm across the run's WHOLE callActivity hierarchy, not just its parent instance: a child-cell
    // escalation (ADR 0006 S4, #603/#633) parks on the shared `human-escalation` cell's `escalation`
    // element inside a DESCENDANT instance that the parent's `openUserTasks` never reports. Confirming
    // the parent alone would read "no escalation open" and wrongly flip a genuinely-parked child-cell run
    // back to `running` whenever THIS pass's sweep missed it (truncated/unavailable, so it is absent from
    // `desired`). The typed seam now carries the parent/root keys (`@nanobpm/urban` ≥ 0.90, #646), so BOTH
    // surfaces walk the hierarchy: the raw-REST surface enumerates descendant instances, and the
    // reduced-capability seam (no `rest`) confirms via the `rootProcessInstanceKey` filter — a
    // root-scoped `openUserTasks` reports every open task across the run's whole tree in one query. Any
    // query error is negative evidence, not proof the run is unparked — skip the heal and leave the row
    // for a later pass (parity with before).
    let stillParked = false;
    let queryErrored = false;
    try {
      if (rest) {
        const walk = await searchDescendantInstanceKeys(rest.base, rest.headers, run.process_key);
        // An INCOMPLETE walk (e.g. a 401 mid-page during an auth outage) cannot prove "no escalation
        // open anywhere in the tree" — treat it as a query error so the heal never acts on partial data.
        if (!walk.complete) throw new Error("descendant-instance walk incomplete");
        const confirmInstances = [run.process_key, ...walk.keys];
        for (const instanceKey of confirmInstances) {
          const openTasks = await engine.openUserTasks({ processInstanceKey: instanceKey });
          if (openTasks.some((t) => t.elementId === FEATURE_ESCALATION_ELEMENT || t.elementId === HUMAN_ESCALATION_ELEMENT)) {
            stillParked = true;
            break;
          }
        }
      } else {
        // Reduced path: one root-scoped query covers the parent AND every callActivity descendant.
        const openTasks = await engine.openUserTasks({ rootProcessInstanceKey: run.process_key });
        stillParked = openTasks.some((t) => t.elementId === FEATURE_ESCALATION_ELEMENT || t.elementId === HUMAN_ESCALATION_ELEMENT);
      }
    } catch (err) {
      console.error(`[poller] escalated-run self-heal (${run.feature_key} @ ${run.process_key}): ${err}`);
      queryErrored = true;
    }
    if (queryErrored || stillParked) continue;
    await featureRuns(data).update(run.feature_key, { status: "running", updated_at: at });
  }

  // ── Self-heal: a convergence PR row holds `escalated` ONLY while parked (issue #828) ─────────────
  // The convergence-path twin of the feature self-heal above (issue #642). `pr.persist-escalation` is
  // the sole writer of a PR's `status="escalated"`, and the sole writer that moves it back off is the
  // `pr.answer-escalation` worker (the guarded `UPDATE … SET status='converging'` on user-task
  // completion). When that write is lost — e.g. the app restarts while a `wait-answer` completion /
  // `answer-escalation` job is in flight — the engine resumes the loop (token back on `review-round`,
  // no open user task) but the PR row stays `escalated` forever, since NOTHING on the PR path repairs
  // it (unlike the feature path). `/status` then shows `status="escalated"` with a null derived
  // `openEscalation` indefinitely, inviting a human to answer an already-answered question.
  //
  // Heal it engine-first, on the SAME positive-evidence contract as the feature sweep: a PR at
  // `status="escalated"` is reconciled back to `converging` only when the engine confirms NO open PR
  // escalation task (`wait-answer` / `wait-merge-answer`) for its instance. As above, presence in THIS
  // pass's `desired` set is itself positive evidence of parking (truncation only ever DROPS tasks), so a
  // PR whose escalation task was already swept is genuinely parked — skip its per-instance RPC. Only a
  // PR not confirmed parked by the sweep falls through to the per-instance `openUserTasks` check, and a
  // query error is negative evidence (skip the heal), so durable state flips only on positive proof.
  //
  // Candidate set: read through the ADR-0065 derived tracking VIEW and require `derived_status="escalated"`
  // (Copilot review of #829). A PR TERMINATED while its base status was `escalated` keeps that frozen base
  // status forever — the reconciler never rewrites it (app/instanceTracking.ts) — so a raw `prs.find({
  // status:"escalated" })` scan would reselect every such HISTORICAL row on every poll and burn up to three
  // sequential engine RPCs on each, indefinitely. The VIEW folds the terminal edge to `derived_status`
  // (out-of-band terminate → `abandoned`), so filtering on `derived_status="escalated"` bounds the pass to
  // LIVE/UNKNOWN candidates and leaves terminal rows to tracking as intended; the ACTIVE-instance gate below
  // is the correctness backstop for a candidate the VIEW hasn't yet reconciled. Writes still target `prs`.
  const sweptParkedPrEscalations = new Set<string>();
  for (const r of desired) {
    if (r.element_id !== PR_WAIT_ANSWER_ELEMENT && r.element_id !== PR_WAIT_MERGE_ANSWER_ELEMENT) continue;
    if (r.subject_type !== "pr") continue;
    if (r.process_key) sweptParkedPrEscalations.add(r.process_key);
    if (r.subject_key) sweptParkedPrEscalations.add(r.subject_key);
  }
  for (const pr of await prsTracking(data).find({ derived_status: "escalated" })) {
    if (!pr.process_key) continue;
    if (sweptParkedPrEscalations.has(pr.process_key) || sweptParkedPrEscalations.has(pr.pr_key)) continue; // parked this pass — no RPC, no heal
    // Don't race a just-raised escalation: `pr.persist-escalation` stamps `updated_at` immediately
    // before the engine creates the user task, so heal only rows past the grace window.
    const escalatedAt = Date.parse(pr.updated_at ?? "");
    if (Number.isFinite(escalatedAt) && Date.now() - escalatedAt < PR_ESCALATION_HEAL_GRACE_MS) continue;
    // Snapshot the PR generation (`process_key` + `updated_at`) and the `open` escalation rows we observe
    // NOW — BEFORE the remote engine reads below. The repair writes are fenced on this snapshot, so a
    // FRESH escalation the SAME instance opens in the read→write window is neither clobbered nor retired.
    // The convergence loop REUSES one process instance across rounds, so a re-escalation keeps the same
    // `process_key`; the discriminator is `updated_at`, which `pr.persist-escalation` re-stamps every time
    // it writes `status="escalated"`. Capturing the open-escalation ids here (not re-reading `status=open`
    // after the write) means a fresh escalation row — a NEW id inserted after this point — is never retired
    // to `stale` even though it is `open`, since it was not part of the snapshot we healed (issue #829).
    const snapshotProcessKey = pr.process_key;
    const snapshotUpdatedAt = pr.updated_at ?? null;
    const snapshotOpenEscalationIds = (await escs(data).find({ pr_key: pr.pr_key, status: "open" })).map((e) => e.id);
    let stillParked = false;
    let escalationInFlight = false;
    let instanceActive = false;
    let queryErrored = false;
    try {
      const openTasks = await engine.openUserTasks({ processInstanceKey: pr.process_key });
      stillParked = openTasks.some((t) => t.elementId === PR_WAIT_ANSWER_ELEMENT || t.elementId === PR_WAIT_MERGE_ANSWER_ELEMENT);
      // An empty open-task set is NOT yet proof the escalation is dead. Two distinct DB/engine boundaries
      // each leave the row `escalated` with NO open user task while an escalation is genuinely live:
      //
      //   1. The ANSWER side. `pr.answer-escalation` (`record-answer` / `record-merge-answer`) is the sole
      //      writer that moves a PR OFF `escalated`, and both BPMN models flow the completed `wait-answer` /
      //      `wait-merge-answer` user task DIRECTLY to that service task. So a normal answer has a window
      //      where the user task is already gone (this query returns none) while the answer-recording job is
      //      still queued or running.
      //   2. The PRODUCER side. `pr.persist-escalation` (the `PR_ESCALATION_PRODUCER_ELEMENTS`) COMMITS the
      //      `open` row and `status="escalated"` IMMEDIATELY BEFORE the engine creates the `wait-answer` /
      //      `wait-merge-answer` user task. The raise-time grace window covers the normal case, but if that
      //      producer service task stays ACTIVE past the grace (e.g. an app restart / lease delay between
      //      the DB commit and the job completing) the row is old enough to heal yet no user task exists.
      //   3. The PRODUCER→USER-TASK TOCTOU BETWEEN THE TWO READS. `openUserTasks` (read 1) can return empty
      //      while a persist producer is still ACTIVE; that producer then COMPLETES and the engine creates
      //      the `wait-answer` / `wait-merge-answer` user task BEFORE `searchElementInstances` (read 2). Read 2
      //      then sees an ACTIVE WAIT element — not the producer. Because user-task creation does NOT re-stamp
      //      the PR row's `updated_at` (only `pr.persist-escalation` does, before the task exists), the row is
      //      past the grace, so neither the grace nor the producer/answer-recorder check covers it. Treat an
      //      ACTIVE wait element as positive evidence here too, or the CAS wins and stales a live escalation.
      //
      // In EITHER window the escalation is arbitrarily old (past the raise-time grace), so the grace above
      // does not cover it. Healing here flips the row to `converging` and retires the still-`open`
      // escalation to `stale`, and the live escalation is lost — the answer-recorder finds no target and
      // silently drops the operator's answer, or the just-raised question never surfaces (issue #829). An
      // ACTIVE answer-recording, persist-escalation, OR wait-answer/wait-merge-answer element instance is
      // positive evidence an escalation is in flight, so treat it exactly like an open task and skip the
      // heal. But even a PR with NEITHER an open task NOR any ACTIVE escalation element is NOT yet
      // heal-eligible — it must ALSO be a confirmed-ACTIVE instance (the positive-liveness gate below);
      // a terminal/absent instance matches this negative shape too but never resumed (the #828 tear).
      if (!stillParked) {
        const elements = await engine.searchElementInstances({ processInstanceKey: pr.process_key });
        escalationInFlight = elements.some(
          (el) =>
            el.state === "ACTIVE" &&
            (el.elementId === PR_RECORD_ANSWER_ELEMENT ||
              el.elementId === PR_RECORD_MERGE_ANSWER_ELEMENT ||
              el.elementId === PR_WAIT_ANSWER_ELEMENT ||
              el.elementId === PR_WAIT_MERGE_ANSWER_ELEMENT ||
              (el.elementId != null && PR_ESCALATION_PRODUCER_ELEMENTS.includes(el.elementId))),
        );
      }
      // "No open task and no in-flight escalation element" is necessary but NOT sufficient to heal
      // (Copilot review of #829). A TERMINAL or ABSENT process instance — one cancelled, completed, or
      // dropped from the read model — ALSO reports no open task and no ACTIVE escalation element, yet its
      // loop never resumed: flipping such a frozen `escalated` row to `converging` and retiring its audit
      // rows fabricates a live loop the engine will never advance. Terminal/absent PRs are owned by the
      // ADR-0065 derived tracking + reconciliation (they read `abandoned`/settled on `derived_status`), so
      // leave them be. Require POSITIVE engine-truth that the instance is `ACTIVE` before healing — the
      // same tri-state contract as the feature-handoff probe (search ~L2562) and `makeEngineActiveProbe`
      // (app/reconcile.ts): ONLY a confirmed `ACTIVE` state heals; a known-terminal or genuinely-absent
      // instance is left to tracking; a missing/empty/unknown `state` (or a query error) is spared, never
      // healed off a wire shape we misread. So a healed row is provably the #828 lost-write tear: an
      // ACTIVE loop that resumed but whose `status="converging"` flip was lost.
      const snapshots = await engine.searchProcessInstances({ processInstanceKeys: [pr.process_key] });
      const match = snapshots.find((s) => String(s.processInstanceKey) === pr.process_key);
      instanceActive = match != null && String(match.state ?? "").trim().toUpperCase() === "ACTIVE";
    } catch (err) {
      console.error(`[poller] escalated-pr self-heal (${pr.pr_key} @ ${pr.process_key}): ${err}`);
      queryErrored = true;
    }
    if (queryErrored || stillParked || escalationInFlight || !instanceActive) continue;
    // Repair conditionally and atomically (Copilot review of #829). The read→write window between the
    // engine reads above and here is wide (two remote RPCs), so the PR may have re-escalated on the same
    // instance meanwhile; a blind `update` would then overwrite that fresh `escalated` status and retire
    // its new `open` escalation. The PR flip is therefore a SINGLE guarded UPDATE fenced on the inspected
    // snapshot — still `escalated`, same `process_key`, same `updated_at` — an atomic compare-and-swap
    // (SQLite serialises it against the worker's guarded writes in the other process). Only when that CAS
    // WON (`changed === 1`) do we retire the snapshot's own orphan escalation rows, in the SAME
    // transaction: a crash can never leave a healed PR with a dangling `open` row, nor an un-healed PR
    // with retired rows — a rolled-back heal is simply retried by a later pass. Retiring by the captured
    // snapshot ids (never a fresh `status=open` re-read) means a just-opened escalation is left untouched.
    const db = data.open();
    await serialTx(db, async (t) => {
      const flipped = await t.exec(
        `UPDATE "pull_requests" SET "status" = 'converging', "updated_at" = ? WHERE "pr_key" = ? AND "status" = 'escalated' AND "process_key" IS ? AND "updated_at" IS ?`,
        [at, pr.pr_key, snapshotProcessKey, snapshotUpdatedAt],
      );
      if (flipped.changed !== 1) return; // snapshot moved (a fresh escalation re-stamped the row) — leave it for a later pass
      // Retire the orphaned `open` escalation rows so the audit trail matches the healed PR row — the
      // `answer-escalation` write that would have answered/retired them was the very write we lost. We
      // mark them `stale` (not `answered`) because no operator answer was recorded for them.
      for (const escId of snapshotOpenEscalationIds) {
        await t.exec(`UPDATE "escalations" SET "status" = 'stale' WHERE "id" = ? AND "status" = 'open'`, [escId]);
      }
    });
  }
}

/** Escalation-steward tick (issue #889): start ONE `escalation-steward` instance per interval when the
 * loop is enabled (`NANO_ESCALATION_STEWARD` not off) and the previous tick's instance has finished.
 * The collect step's own overlap guard is the authoritative no-op for a still-active prior run; this
 * pass adds the interval pacing + the master switch. Self-scheduled via `pollOnce`; the interval is
 * `NANO_ESCALATION_STEWARD_INTERVAL` (default `R/PT30M` — the poll reads its `PT…` duration part).
 * Best-effort + idempotent — a failed start is logged and retried next pass, never wedges the loop. */
let lastStewardTick = 0;
export async function pollEscalationSteward(engine: EngineClient) {
  const disabled = /^(0|off|false|no)$/i.test(readEnvOr("NANO_ESCALATION_STEWARD", "1"));
  if (disabled) return;
  // Parse the interval through the ONE canonical ISO-8601 duration parser (`isoDurationToMs`,
  // app/reviewWait.ts) so the pacing can never drift from the grammar every other timer in the app
  // uses. The env may carry a bare duration (`PT30M`) or a repeat interval (`R/PT30M`); strip an
  // optional `R…/` prefix and parse the `P…` period. A malformed value falls back to 30 min; a
  // zero/negative interval is clamped to that fallback so a steward never starts every poll.
  const DEFAULT_INTERVAL_MS = 30 * 60 * 1000;
  const cycle = readEnvOr("NANO_ESCALATION_STEWARD_INTERVAL", "PT30M");
  const period = cycle.includes("/") ? cycle.slice(cycle.lastIndexOf("/") + 1) : cycle;
  const parsedMs = isoDurationToMs(period, "PT30M");
  const intervalMs = parsedMs > 0 ? parsedMs : DEFAULT_INTERVAL_MS;
  const nowMs = Date.now();
  if (nowMs - lastStewardTick < intervalMs) return;
  // Overlap guard (cheap, pre-start): don't start a new tick while a prior one is still ACTIVE.
  const active = await engine.searchProcessInstances({ processDefinitionId: ESCALATION_STEWARD_PROCESS_ID, state: "ACTIVE" });
  if (active.length > 0) return;
  const minAgeMs = Number(readEnvOr("NANO_ESCALATION_STEWARD_MIN_AGE_MS", "300000"));
  // Advance the tick ONLY after a successful start: if `createInstance` throws, leaving
  // `lastStewardTick` untouched lets the next pass retry immediately rather than suppressing retries
  // for the whole interval (the "retried next pass" contract).
  // Seed the canonical agent-task SLA (`agentSlaTimeout`, issue #849) so the steward-agent's
  // interrupting timer boundary (`be_steward_sla`) bounds a hung agent run — without it a wedged
  // agent parks the instance ACTIVE forever and the overlap guard above suppresses every later tick
  // (issue #889 review).
  await engine.createInstance({
    processDefinitionId: ESCALATION_STEWARD_PROCESS_ID,
    variables: { minAgeMs, agentSlaTimeout: AGENT_SLA_TIMEOUT },
  });
  lastStewardTick = nowMs;
}

/** Friction-sweep tick (issue #1100) — the same scheduled-agent-loop pattern as
 * {@link pollEscalationSteward}: start ONE `friction-sweep` instance per `NANO_FRICTION_INTERVAL`
 * (default 12h) ONLY when the sweep is opted in (`NANO_FRICTION_REPO` set — unset means OFF). It
 * deliberately does NOT gate on ACTIVE instances: an instance wedged on an incident (or an analyst
 * that never completes) stays ACTIVE forever and would block every later sweep. Overlap is owned by
 * the singleton lease + watermark inside the process — an overlapping start records itself as
 * `skipped`, and a crashed holder's lease lapses after NANO_FRICTION_LEASE_TTL_MS. Best-effort: a
 * failed start leaves the tick un-advanced so the next pass retries. */
let lastFrictionTick = 0;
export async function pollFrictionSweep(data: DataLayer, engine: EngineClient) {
  if (frictionRepo() === null) return;
  const nowMs = Date.now();
  // Issue #1835: the in-memory tick resets to 0 on every restart, so a deploy used to start a sweep
  // regardless of the interval. Derive the last tick from DURABLE state too — the newest
  // `friction_sweeps` row (any status) — and pace off whichever is later. Only a never-swept install
  // starts immediately.
  const lastTick = Math.max(lastFrictionTick, await lastDurableFrictionSweepMs(data));
  // Issue #2030: while the watermark is still backlogged, re-sweep shortly after the running sweep
  // releases its lease instead of waiting a whole interval.
  const delay = nextSweepDelayMs(readWatermark(data), new Date(nowMs));
  if (lastTick !== 0 && nowMs - lastTick < delay) return;
  // A prompt re-sweep waits for the running sweep's lease; a full interval never does (a wedged
  // holder must not block every later sweep), and an expired lease never blocks it.
  if (lastTick !== 0 && nowMs - lastTick < frictionIntervalMs() && leaseLive(data, new Date(nowMs))) return;
  await engine.createInstance({ processDefinitionId: FRICTION_PROCESS_ID, variables: {} });
  lastFrictionTick = nowMs;
}

/** Epoch ms of the newest recorded friction sweep (`MAX(created_at)` over `friction_sweeps`, any
 *  status), or 0 when none has ever run / the value is unparseable. */
export async function lastDurableFrictionSweepMs(data: DataLayer): Promise<number> {
  const rows = await data.open().query<{ last: string | null }>(`SELECT MAX("created_at") AS "last" FROM "friction_sweeps"`, []);
  const ms = rows[0]?.last ? Date.parse(rows[0].last) : Number.NaN;
  return Number.isFinite(ms) ? ms : 0;
}

/** Best-effort read of one root-scope string variable of a live instance (`null` when absent, blank or
 *  unreadable). Used for display-only context, e.g. the issue-claim holders (issue #1349). */
async function readInstanceString(engine: Partial<Pick<EngineClient, "searchVariables">> | undefined, processKey: string | null | undefined, name: string): Promise<string | null> {
  if (!engine || typeof engine.searchVariables !== "function" || !processKey) return null;
  try {
    for (const row of await engine.searchVariables({ processInstanceKey: processKey, scopeKey: processKey, name })) {
      if (row.name !== name || String(row.scopeKey) !== processKey) continue;
      const v: unknown = JSON.parse(row.value);
      if (typeof v === "string" && v.trim() !== "") return v.trim();
    }
  } catch {
    return null;
  }
  return null;
}
