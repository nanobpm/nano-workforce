// pr.record-wave — the current wave's parallel `implement` fan-out has finished (issue #20).
//
// The MI activity aggregated one result per dispatched task into `waveResults`, index-aligned
// with the `waveTasks` `select-wave` emitted (the engine writes each child's output at its loop
// index, regardless of completion order). This worker:
//   • records each slice's outcome (`opened` / `blocked`) on its `plan_tasks` row,
//   • records each opened PR's key on `pr_key` — the key a later wave's slice converge step
//     (`pr.converge-slice`, issue #1007) reads to declare its dependency PRs as `dependsOn`, so the
//     merge-ordering DAG (`pr_dependencies`) matches the task DAG,
//   • advances `currentWave` and emits `hasMoreWaves` so the loop either runs the next wave
//     (`select-wave`) or falls through to `record-results`; if `select-wave` left a task pending
//     behind a non-fatal wait (e.g. `waiting-for-lane`), the loop parks and retries this wave.
//
// Enrollment itself lives in the wave body's converge-cell call (issue #1007), not here.
import type { AppJobHandler } from "@nanobpm/urban";
import { appendEntry } from "../../app/blackboard.ts";
import { REPLAN_STATUS, serializeAfter } from "../../app/featurePrerequisite.ts";
import { fetchPrFiles, fetchPrHead, fetchPrState, headHasRedRequiredChecks, type PrState } from "../../app/github.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { deriveExclusions, recordExclusions } from "../../app/mergeExclusion.ts";
import { DEFAULT_MERGE_PROTOCOL, loadMergeProtocol, loadMergeProtocolChecked, type MergeProtocol, withGithubRequiredChecks } from "../../app/mergeProtocol.ts";
import { DEFAULT_OVERLAP_POLICY } from "../../app/overlapPolicy.ts";
import {
  type PlanTask,
  type PlanTaskStatus,
  plans,
  planTaskDeps,
  planTasks,
} from "../../app/plan.ts";
import { significantFiles } from "../../app/prOverlap.ts";
import { parsePr } from "../../app/prParse.ts";
import { releasePrSlot } from "../../app/prSlots.ts";
import { lockRunKeyOf } from "../../app/repoLockStore.ts";
import { parseTaskDelta, readTaskDeltas, recordTaskDelta } from "../../app/taskDelta.ts";
import { partitionTrialHeads, shouldRunTrialMerge, type TrialMergeHead } from "../../app/trialMerge.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

// Input typed off the model data envelope (`RecordWaveIn` in plan-fanout.bpmn) — ADR 0040. The
// `waveTasks[]` / `waveResults[]` array fields are `nano:reference`s to the `RecordWaveTaskRef` /
// `RecordWaveResult` shapes (`list="true"`), so they resolve to `<Shape>[]` with no hand-written
// interface.
type In = WorkerInputs["pr.record-wave"];
/** One opened slice PR the wave enrolls into convergence (issue #1007 review, F3): the wave body
 *  hands these to the `converge-cell-call` MI AFTER `record-wave` has recorded every `pr_key` and
 *  computed the trial-merge decision — so no slice auto-merges before its wave's associations and
 *  trial-merge gate are settled. */
export interface OpenedPr {
  taskId: string;
  prKey: string;
}
interface Out extends Record<string, unknown> {
  currentWave: number;
  waveCount: number;
  hasMoreWaves: boolean;
  waveOpenHeads: TrialMergeHead[];
  runTrialMerge: boolean;
  trialMergeWave: number;
  trialMergeSkipReason?: string;
  /** Heads kept out of the D3 trial because a required check is red (issue #1997): each is fixed by
   *  its own convergence loop's `senior:fix-ci` round, so the trial only sees individually-green heads. */
  trialMergeRedHeads: TrialMergeHead[];
  openedPrs: OpenedPr[];
}

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;

// The implementation agent reports one of these (see resources/prompts/feature.md). Anything else —
// including a missing status — is treated as `blocked`: we must not assume a PR was opened,
// and we only hand off / persist a PR when the status is `opened`.
type WaveResultStatus = Extract<PlanTaskStatus, "opened" | "blocked" | "skipped">;
const isWaveResultStatus = (s: string): s is WaveResultStatus =>
  s === "opened" || s === "blocked" || s === "skipped";

// Coerce a wave index/count to a non-negative integer, falling back to 0. A NaN here would make
// `nextWave < waveCount` mis-evaluate and end the loop early, leaving tasks `pending`.
const toWave = (v: unknown): number => {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) && n >= 0 ? n : 0;
};

/** Injectable GitHub read for the red-required-check gate (tests stub it). */
export interface RecordWaveDeps {
  fetchHeadState: (repo: string, prNumber: number | string, token: string) => Promise<PrState | null>;
}

export const makeHandler = (deps: RecordWaveDeps): AppJobHandler<In, Out> => async (job, app) => {
  const planKey = job.variables.planKey;
  const currentWave = toWave(job.variables.currentWave);
  let waveCount = toWave(job.variables.waveCount);
  const waveTasks = Array.isArray(job.variables.waveTasks) ? job.variables.waveTasks : [];
  const results = Array.isArray(job.variables.waveResults) ? job.variables.waveResults : [];
  const ts = new Date().toISOString();

  const taskTable = planTasks(app.data);
  const rows = await taskTable.find({ plan_key: planKey });
  const byTaskId = new Map<string, PlanTask>();
  for (const r of rows) byTaskId.set(r.task_id, r);

  // The tasks with a concurrently-open PR in THIS wave — the set the D2 conflict-scan runs over
  // (cross-wave pairs are moot: the wave barrier merges earlier waves before later ones start).
  // This includes both `opened` PRs (also handed off below) AND any RETAINED work-preserving DRAFT
  // PR — an `escalated` task's draft (feature.md) and the no-result path's retained draft (#360). A
  // draft's changed files can still overlap a sibling's, so omitting it would silently
  // under-approximate the merge-exclusion graph (the scan is a deliberate over-approximation).
  // Retained drafts are scanned but NEVER handed off (not ready for review).
  const openedThisWave: { taskId: string; repo: string; number: number | string }[] = [];
  const readyHeadsThisWave: { repo: string; number: number | string }[] = [];
  // The wave's opened, handoff-ready slice PRs (taskId + key) — the set the wave body's
  // `converge-cell-call` MI enrolls into convergence AFTER this worker has recorded every `pr_key`
  // and computed the trial-merge decision (issue #1007 review, F3).
  const openedPrs: OpenedPr[] = [];

  // Issue #1419 — slices whose prerequisite PR is owned by a same-wave sibling. They go back to
  // replanning: a `dependsOn` edge on the sibling, re-levelled into a later wave (below).
  const replans = new Map<string, string>();
  for (let i = 0; i < waveTasks.length; i++) {
    const taskId = str(waveTasks[i]?.id);
    const res = results[i] ?? {};
    const after = str(res.replanAfterTask);
    if (taskId && str(res.status) === REPLAN_STATUS && after && after !== taskId && byTaskId.has(after)) {
      replans.set(taskId, after);
    }
  }
  const replanned = await serializeReplans(app, planKey, replans, byTaskId, ts);
  if (replanned.length > 0) {
    waveCount = Math.max(waveCount, ...(await taskTable.find({ plan_key: planKey })).map((t) => (t.wave ?? 0) + 1));
  }

  for (let i = 0; i < waveTasks.length; i++) {
    const taskId = str(waveTasks[i]?.id);
    if (!taskId) continue;
    // A replanned slice stays pending (serializeReplans already set its status/summary/wave), but any
    // draft `pr`/`delta` it carried still goes through the common draft-retention, delta-recording and
    // conflict-scan paths below — it is just never handed off (review #1753).
    const isReplanned = replanned.includes(taskId);
    const res = results[i] ?? {};
    const rawStatus = str(res.status);
    const status: WaveResultStatus = rawStatus && isWaveResultStatus(rawStatus)
      ? rawStatus
      : "blocked";
    const summary = str(res.summary);
    const prRef = str(res.pr);
    // Only trust a PR ref as HANDOFF-ready when the agent reports it actually opened one.
    const parsed = !isReplanned && status === "opened" && prRef ? parsePr(prRef) : null;
    // A keyless "opened" is effectively blocked: downstream waves gate on `opened` meaning
    // "this dependency has an opened PR", so an "opened" with no usable PR key must NOT satisfy
    // a dependant (it would let dependents run with a phantom, un-mergeable dependency).
    const effectiveStatus = status === "opened" && !parsed ? "blocked" : status;
    // Issue #360 — a result that isn't a clean, machine-readable terminal (`opened`/`blocked`/
    // `skipped`): a missing status, or an `escalated` that fell through the answer loop to abandon.
    // This is the fail-closed path, and it must stop LOSING information:
    //   (2) never discard a PR the agent demonstrably opened — persist its key on the row even for a
    //       non-`opened` status so the work is recoverable from the UI, not just SQLite. It is NOT
    //       handed off (only `parsed`/`opened` is, below) — a non-`opened` PR is not review-ready, so
    //       it is retained on `draft_pr_key` (the escalation work-preserving column, surfaced as
    //       "Draft PR" on the epic-detail page) and DELIBERATELY kept OUT of `pr_key`: `pollDelivery`
    //       and the promotion rollup join every non-null `plan_tasks.pr_key` as a handed-off slice PR,
    //       so an un-enrolled key there reads as MISSING → in-flight, wedging an otherwise-done epic
    //       permanently "converging"/Active and blocking promotion (Copilot review, #360).
    //   (3) synthesise a reason so a blocked slice is never blank on the epic-detail Summary, the way
    //       record-trial-merge does for its own no-machine-readable-result case.
    const unreadable = !rawStatus || !isWaveResultStatus(rawStatus);
    const retainedPr = parsed ?? (prRef ? parsePr(prRef) : null);
    // Distinguish a slice that reported NO status at all from one that reported a status which simply
    // isn't a clean terminal (e.g. `escalated` that fell through the answer loop to operator Abandon /
    // SLA auto-abandon — the subprocess ends without rewriting `status`). The latter DID return a
    // machine-readable result, so the generic "no result" reason would misreport it.
    const noResultSummary = !rawStatus
      ? "The implementation agent returned no machine-readable result"
      : `The implementation agent did not return a clean terminal result (reported status "${rawStatus}"), so the slice was treated as blocked`;
    const effectiveSummary = summary ?? (unreadable ? noResultSummary : undefined);

    const row = byTaskId.get(taskId);
    if (row) {
      const patch: Partial<PlanTask> = { updated_at: ts };
      if (!isReplanned) {
        patch.status = effectiveStatus;
        if (effectiveSummary !== undefined) patch.summary = effectiveSummary;
      }
      if (parsed?.prKey) {
        // Handed-off/opened PR — the delivery-bearing key `pollDelivery`/promotion join on.
        patch.pr_key = parsed.prKey;
        // Keep the in-memory row current so a same-wave dependant (rare) sees the PR key.
        row.pr_key = parsed.prKey;
      } else if (retainedPr?.prKey) {
        // A PR the agent demonstrably opened but that was NOT handed off (blocked / escalated /
        // keyless-"opened"): preserve it as a draft ref so the work stays recoverable from the UI,
        // but keep it out of `pr_key` so it never wedges the delivery rollup (see comment above).
        patch.draft_pr_key = retainedPr.prKey;
        row.draft_pr_key = retainedPr.prKey;
      }
      await taskTable.update(row.id, patch);
    }

    // D5 (issue #55): capture the agent's structured scope/impl-change delta, then broadcast the
    // file/constraint facts onto the D4 coordination blackboard so later waves + the operator see
    // them (and D2 conflict-scan can consume them). Both are best-effort and idempotent — a failed
    // or retried delta write must never fail the wave. `recordTaskDelta` upserts per (plan, task);
    // the blackboard posts are dedupe-keyed, so a worker retry is a no-op.
    const delta = parseTaskDelta(res.delta);
    if (delta) {
      try {
        await recordTaskDelta(app.data, planKey, taskId, delta, { wave: currentWave });
        if (delta.newlyTouches.length > 0) {
          const why = delta.contractChange ?? delta.constraint ??
            `${taskId} now also edits ${delta.newlyTouches.join(", ")}`;
          await appendEntry(app.data, planKey, {
            author_task: taskId,
            kind: "file-claim",
            files: delta.newlyTouches,
            body: why,
            wave: currentWave,
            dedupe_key: `delta:${taskId}:touch`,
          });
        }
        const constraintBody = [delta.contractChange, delta.constraint].filter(Boolean).join(" — ");
        if (constraintBody) {
          await appendEntry(app.data, planKey, {
            author_task: taskId,
            kind: "constraint-change",
            body: delta.affectsTasks.length
              ? `${constraintBody} (affects: ${delta.affectsTasks.join(", ")})`
              : constraintBody,
            wave: currentWave,
            dedupe_key: `delta:${taskId}:constraint`,
          });
        }
      } catch (err) {
        app.log.error(`record-wave: recording delta for ${taskId} failed`, {
          err: String(err),
        });
      }
    }

    // Include this task's PR in the D2 conflict-scan set when it is concurrently open in the wave:
    // an `opened` PR (also handed off below), OR ANY retained work-preserving DRAFT PR — an
    // `escalated` task's draft (feature.md — `status: "escalated"` may carry the draft `pr` it
    // opened) AND the no-result path's retained draft (#360, `retainedPr` → `draft_pr_key`). Any
    // such draft's changed files can overlap a sibling's, so scanning every retained PR (not just
    // `opened`/`escalated`) keeps the merge-exclusion graph a conservative over-approximation
    // instead of silently missing those overlaps.
    const scanPr = retainedPr;
    if (scanPr) {
      openedThisWave.push({ taskId, repo: scanPr.repo, number: scanPr.number });
    }
    if (parsed) readyHeadsThisWave.push({ repo: parsed.repo, number: parsed.number });
    // Handoff (issue #1007): enrollment no longer happens here. Each opened slice PR is converged
    // INSIDE the epic by the wave body's `converge-cell-call` (`pr.converge-slice`, app/sliceConverge.ts).
    // F3 (review): that call now runs AFTER this worker (it reads `openedPrs`), so every `pr_key` and
    // the trial-merge decision are settled before any slice's loop can auto-merge.
    if (parsed) openedPrs.push({ taskId, prKey: parsed.prKey });
  }

  // D3 trial-merge gate (issue #69): expose the concurrently-open READY PR heads for the BPMN
  // agent step, and decide whether to dispatch it at all. Single-head waves are just ordinary PR
  // CI, and Mergify queue repos already perform their own batch trial merge, so both skip.
  let waveOpenHeads: TrialMergeHead[] = readyHeadsThisWave.map((h) => ({ repo: h.repo, prNumber: h.number }));
  const stillPendingCurrentWave = (await taskTable.find({ plan_key: planKey }))
    .some((t) => (t.wave ?? 0) === currentWave && t.status === "pending");
  let runTrialMerge = false;
  let trialMergeRedHeads: TrialMergeHead[] = [];
  let trialMergeSkipReason: string | undefined;
  if (stillPendingCurrentWave) {
    trialMergeSkipReason = "wave-still-pending";
  } else if (waveOpenHeads.length < 2) {
    trialMergeSkipReason = "fewer-than-two-open-heads";
  } else {
    waveOpenHeads = await Promise.all(waveOpenHeads.map(async (head) => {
      try {
        const meta = await fetchPrHead(head.repo, head.prNumber, process.env.GITHUB_TOKEN ?? "");
        if (meta?.headRef) head.headRef = meta.headRef;
        if (meta?.headSha) head.headSha = meta.headSha;
      } catch (err) {
        app.log.error(`record-wave: pr head fetch failed for ${head.repo}#${head.prNumber}`, { err: String(err) });
      }
      return head;
    }));
    const repo = waveOpenHeads[0]?.repo ?? planKey.split("#")[0];
    const token = process.env.GITHUB_TOKEN ?? "";
    const protocol = await loadMergeProtocol(repo, token);
    if (!shouldRunTrialMerge(waveOpenHeads.length, protocol)) {
      trialMergeSkipReason = "mergify-queue";
    } else {
      // Issue #1997 (shift-left): a head with a red required check never enters the trial — the
      // trial would only re-discover that per-PR defect. It still converges below (`openedPrs`),
      // where its own loop routes it to `senior:fix-ci`, exactly as `classifyMergeability` gates it.
      // Each head is judged by its OWN repo's requirements (issue #2064): one repo's policy proves
      // nothing about another's checks.
      const gates = new Map<string, Promise<MergeProtocol>>();
      const gateFor = (r: string): Promise<MergeProtocol> => {
        const known = gates.get(r);
        if (known) return known;
        const read = (async () => (await withGithubRequiredChecks(await loadMergeProtocolChecked(r, token).catch(() => null), r, token)) ?? DEFAULT_MERGE_PROTOCOL)();
        gates.set(r, read);
        return read;
      };
      const { trial, red } = await partitionTrialHeads(waveOpenHeads, async (head) => {
        const state = await deps.fetchHeadState(head.repo, head.prNumber, token);
        return state ? headHasRedRequiredChecks(state, await gateFor(head.repo)) : null;
      });
      if (red.length > 0) {
        app.log.info(`record-wave: kept ${red.length} red-required-check head(s) out of the trial merge`, {
          planKey,
          red: red.map((h) => `${h.repo}#${h.prNumber}`),
        });
      }
      trialMergeRedHeads = red;
      waveOpenHeads = trial;
      runTrialMerge = shouldRunTrialMerge(trial.length, protocol);
      if (!runTrialMerge) trialMergeSkipReason = "red-required-checks";
    }
  }

  // D2 conflict-scan (issue #58): derive the merge-exclusion graph (D1/#57) for this wave's
  // concurrently-open PRs from FILE-OVERLAP — any two that touch the same path can't land
  // independently. Each task's file set = its reported `newlyTouches` (D5, zero I/O) ∪ its PR's
  // actual changed files (best-effort via gh/token). Whole block is best-effort + idempotent
  // (upsert per pair): a transport failure or a retry must never fail the wave.
  if (openedThisWave.length >= 2) {
    try {
      const deltas = await readTaskDeltas(app.data, planKey);
      const touchesByTask = new Map<string, Set<string>>();
      const openedIds = new Set(openedThisWave.map((o) => o.taskId));
      for (const d of deltas) {
        if (!openedIds.has(d.taskId) || d.newlyTouches.length === 0) continue;
        touchesByTask.set(d.taskId, new Set(d.newlyTouches));
      }
      const token = process.env.GITHUB_TOKEN ?? "";
      for (const o of openedThisWave) {
        try {
          const files = await fetchPrFiles(o.repo, o.number, token);
          if (!files || files.length === 0) continue;
          const set = touchesByTask.get(o.taskId) ?? new Set<string>();
          for (const f of files) set.add(f);
          touchesByTask.set(o.taskId, set);
        } catch (err) {
          app.log.error(`record-wave: pr files fetch failed for ${o.repo}#${o.number}`, {
            err: String(err),
          });
        }
      }
      // Map each task's files through the repo's overlap policy (#1293) — the ONE unit mapping
      // every overlap consumer uses: edit-anywhere files create no edge, files in one area share an
      // `area:<name>` unit (so different files in one area DO exclude each other).
      const scanRepo = openedThisWave[0]?.repo ?? planKey.split("#")[0];
      const policy = (await loadMergeProtocol(scanRepo, token)).overlap ?? DEFAULT_OVERLAP_POLICY;
      const unitsByTask = new Map<string, Set<string>>();
      for (const [task, files] of touchesByTask) {
        // The same ignore-then-map filter PR overlap detection uses (significantFiles).
        unitsByTask.set(task, new Set(significantFiles(files, policy.ignore, policy)));
      }
      const edges = deriveExclusions(unitsByTask);
      if (edges.length > 0) {
        const { inserted, updated } = await recordExclusions(app.data, planKey, edges);
        app.log.info(`record-wave: merge-exclusion scan wave ${currentWave}`, {
          planKey,
          edges: edges.length,
          inserted,
          updated,
        });
      }
    } catch (err) {
      app.log.error(`record-wave: merge-exclusion scan failed for ${planKey}`, {
        err: String(err),
      });
    }
  }

  // Issue #2052: the slices' PRs count by themselves now, so the wave gives its PR slots back.
  try {
    const slotKey = lockRunKeyOf({ planKey });
    if (slotKey) await releasePrSlot(app.data, slotKey, String(job.processInstanceKey));
  } catch (err) {
    app.log.error(`record-wave: releasing the PR slots failed for ${planKey}`, { err: String(err) });
  }

  const nextWave = stillPendingCurrentWave ? currentWave : currentWave + 1;
  const hasMoreWaves = stillPendingCurrentWave || nextWave < waveCount;

  // The epic's domain phase is no longer stamped here (S8, #542) — it is a pure read-model derivation
  // off the live element-instance model (`pollEpicPhase` → `deriveEpicPhaseLive`, app/epicPhase.ts),
  // which reads the live token position (a running `implement` fan-out, `trial-merge`, or the
  // finalizer) directly rather than this worker projecting the phase it is ABOUT to enter. This write
  // now only arms the durable wave-merge barrier marker.

  // Wave-merge barrier: when another wave follows, park the plan-fanout instance at the
  // `wait-wave-merged` catch event until THIS wave's opened PRs have MERGED (not merely opened).
  // `gate_wave` is that durable marker; the level-triggered poller (`pollWaveGatesImpl`) publishes
  // `wave-merged` once the wave has landed AND it observes an OPEN subscription, but NEVER clears
  // `gate_wave` — record-wave owns the marker's lifecycle. Re-arm it to the next wave here, or
  // clear it on the final wave so a re-planned issue can't inherit a stale gate. Best-effort: a
  // failed marker write must not fail the wave (the poller
  // reconciles from `plan_tasks`/`pull_requests`), but the loop still relies on it to know which
  // wave to watch, so we log a failure loudly.
  try {
    await plans(app.data).update(planKey, {
      gate_wave: hasMoreWaves ? currentWave : null,
      updated_at: ts,
    });
  } catch (err) {
    app.log.error(`record-wave: arming wave gate failed for ${planKey}`, { err: String(err) });
  }

  return {
    currentWave: nextWave,
    waveCount,
    hasMoreWaves,
    waveOpenHeads,
    runTrialMerge,
    trialMergeWave: currentWave,
    trialMergeSkipReason,
    trialMergeRedHeads,
    openedPrs,
  };
};

/** Issue #1419 — serialize each replanned slice behind its same-wave sibling: record the `dependsOn`
 *  edge, keep the slice `pending`, and re-level it (and its transitive dependents) into later waves.
 *  A replan that would close a cycle (two siblings each waiting on the other) is NOT serialized — the
 *  slice falls through to the ordinary (blocked) recording below. Idempotent: a retried job finds the
 *  edge already present and the waves already moved. Returns the task ids it serialized. */
async function serializeReplans(
  app: Parameters<AppJobHandler<In, Out>>[1],
  planKey: string,
  replans: ReadonlyMap<string, string>,
  byTaskId: Map<string, PlanTask>,
  ts: string,
): Promise<string[]> {
  if (replans.size === 0) return [];
  const depTable = planTaskDeps(app.data);
  const deps = await depTable.find({ plan_key: planKey });
  const waves = new Map<string, number>();
  for (const [id, r] of byTaskId) waves.set(id, r.wave ?? 0);
  const done: string[] = [];
  for (const [taskId, after] of replans) {
    const has = deps.some((d) => d.task_id === taskId && d.depends_on_task_id === after);
    const moved = serializeAfter(waves, has ? deps : [...deps, { plan_key: planKey, task_id: taskId, depends_on_task_id: after }], taskId, after);
    if (moved === null) {
      app.log.warn("record-wave: replan would close a dependency cycle — not serializing", { planKey, taskId, after });
      continue;
    }
    if (!has) {
      const edge = { plan_key: planKey, task_id: taskId, depends_on_task_id: after };
      await depTable.insert(edge);
      deps.push(edge);
    }
    for (const [id, wave] of moved) {
      waves.set(id, wave);
      const row = byTaskId.get(id);
      if (!row) continue;
      const patch: Partial<PlanTask> = { wave, updated_at: ts };
      if (id === taskId) {
        patch.status = "pending";
        patch.summary = `Serialized after same-wave sibling ${after} (its PR is this slice's prerequisite): re-runs in a later wave once that sibling lands.`;
      }
      await planTasks(app.data).update(row.id, patch);
      row.wave = wave;
    }
    done.push(taskId);
  }
  return done;
}

const handler = makeHandler({ fetchHeadState: (repo, n, token) => fetchPrState(repo, n, token, { fresh: true }) });

export default retryingGithubWorker(handler);
