// Settle split parents (issue #1765) — the ownership invariant of #1243 extended to MERGED runs.
//
// A feature run whose agent SPLITS its issue lands a non-closing `Part of #N` / `Refs #N` PR and ends
// `merged`, leaving issue #N open. Every terminal run must leave its issue closed, owned by a live
// delivery unit (a run, or a dispatched/open follow-up), or escalated. This pass (one more idempotent
// poller pass, riding the follow-up stage — no second path) settles the merged-but-open parent:
//
//   - zero follow-ups were collected from its PR → raise ONE operator task (dispatch the remainder, or
//     close the parent);
//   - every follow-up closed as completed → close the parent with a comment linking the PR and the
//     follow-ups;
//   - any follow-up closed as NOT planned (or as a duplicate) → raise ONE operator task: the remainder
//     it carried lost its owner;
//   - otherwise (a follow-up is still open) the follow-ups own the parent → nothing to do.
//
// Only runs whose PR's follow-up harvest has COMPLETED are considered, so "zero follow-ups" is a fact,
// never a harvest still in flight.

import type { EngineClient } from "@nanobpm/urban";
import { settleEscalationJobKey } from "./deliveredIssue.ts";
import { parseIssue } from "./issueParse.ts";
import { orphanWindowKeys } from "./orphanPrSweep.ts";
import { isoDurationToMs } from "./reviewWait.ts";

/** A follow-up (or parent) issue's GitHub state with its close reason; `null` = unreadable. */
export type IssueClosure = { state: "open" } | { state: "pull_request" } | { state: "closed"; reason: "completed" | "not_planned" | "duplicate" | null; closedAt?: number } | null;

export interface SplitParentRun {
  feature_key: string;
  repo: string;
  issue_number: number;
  pr_key: string;
  /** The branch the run's PR targets: a merge elsewhere (another branch, a fork) delivered nothing. */
  base_branch?: string;
  /** Follow-up issue refs collected from this run's PR AND every prior PR incarnation of the parent
   *  (`followup_prior_runs`), excluding confirmed PR references and the parent itself. */
  followUps: string[];
  /** Prior PR incarnations with NO harvest yet: settlement waits while any of them proves merged (its
   *  follow-ups are not yet known), and proceeds for one that never merged. */
  pendingPriorPrs?: string[];
}

export type SplitParentDecision =
  | { kind: "none" }
  | { kind: "close"; comment: string }
  | { kind: "escalate"; reason: "no-followups" | "remainder-lost"; question: string; fingerprint: string };

/** Pure: what to do with one merged run's still-open (or closed) parent. */
export function decideSplitParent(run: SplitParentRun, parent: IssueClosure, followUps: ReadonlyMap<string, IssueClosure>): SplitParentDecision {
  const key = `${run.repo}#${run.issue_number}`;
  if (parent === null || parent.state !== "open") return { kind: "none" };
  // A ref confirmed as a PR (possibly unreadable at harvest time, so stored without the PR reason) is
  // not a follow-up: exclude it and decide on the remaining issue set.
  const issueRefs = run.followUps.filter((ref) => followUps.get(ref)?.state !== "pull_request");
  if (issueRefs.length === 0) {
    return {
      kind: "escalate",
      reason: "no-followups",
      fingerprint: `${key}:no-followups:${run.pr_key}`,
      question:
        `PR ${run.pr_key} merged without closing ${key}, and no follow-up issue was collected from it, so nothing owns ` +
        `the rest of ${key}. Dispatch the remainder (file a follow-up, or re-run ${key}), or close ${key} if its scope is ` +
        "delivered, then acknowledge this task.",
    };
  }
  const states = issueRefs.map((ref) => ({ ref, c: followUps.get(ref) ?? null }));
  // Fail closed on an unreadable follow-up: decide nothing on a guess, retry next pass.
  if (states.some((s) => s.c === null)) return { kind: "none" };
  const lost = states.filter((s) => s.c?.state === "closed" && (s.c.reason === "not_planned" || s.c.reason === "duplicate"));
  if (lost.length > 0) {
    const refs = lost.map((s) => s.ref).sort();
    return {
      kind: "escalate",
      reason: "remainder-lost",
      // Stable per parent/PR incarnation: a SECOND follow-up later closed as not planned must not mint a
      // new fingerprint and a second live task for the same parent (#1768 review). The changing ref set
      // lives only in the question.
      fingerprint: `${key}:remainder-lost:${run.pr_key}`,
      question:
        `${key} is still open after PR ${run.pr_key} merged as a partial delivery, and its follow-up(s) ${refs.join(", ")} ` +
        "were closed as not planned (or as a duplicate), so the remainder they carried has no owner. Dispatch the " +
        `remainder again, or close ${key} if it is no longer wanted, then acknowledge this task.`,
    };
  }
  // Close only when EVERY follow-up is positively closed as completed: an unknown close reason (null)
  // fails closed — never claim scope delivered on a guess.
  if (states.every((s) => s.c?.state === "closed" && s.c.reason === "completed")) {
    const list = states.map((s) => `- ${s.ref}`).join("\n");
    return {
      kind: "close",
      comment:
        `Closing: this issue was delivered in parts — PR ${run.pr_key} and its follow-ups, all now completed:\n\n${list}\n\n${splitParentCloseMarker(run.feature_key, run.pr_key)}\n<!-- nano-agent -->`,
    };
  }
  return { kind: "none" };
}

/** Hidden per-closure marker on the close evidence comment: a retry after a failed close finds it and
 *  never posts the comment twice. Keyed on the run AND its PR incarnation: `feature_key` is reused
 *  across redispatches, so a later closure (after a reopen, delivered by a new PR) must post its own
 *  evidence rather than match the previous closure's comment. */
export function splitParentCloseMarker(featureKey: string, prKey: string): string {
  return `<!-- nwf-split-parent-close:${featureKey}@${prKey} -->`;
}

/** Re-check cadence per run, and per-pass cap (each row costs GitHub reads). */
export const SPLIT_PARENT_RECHECK_MS = 60 * 60 * 1000;
export const SPLIT_PARENT_MAX_PER_PASS = 10;
const lastChecked = new Map<string, number>();

/** One parent claim (#1784): `instanceKey` is null until the raised instance is linked. */
export interface ParentClaim {
  claimId: string;
  at: number;
  instanceKey: string | null;
}

export interface SplitParentDeps {
  /** Merged feature runs whose PR's follow-up harvest completed, with their collected follow-ups.
   *  `select` filters/orders/caps the candidate feature keys BEFORE any per-run history is loaded, so a
   *  pass where nothing is due costs one indexed candidate query, not a history load per run. */
  listRuns: (select: (featureKeys: string[]) => string[]) => Promise<SplitParentRun[]>;
  /** Does a LIVE delivery unit own the parent (`parentLiveOwner`: a run/plan on it or a sub-issue)?
   *  `null` = unreadable. Settlement acts only on a confirmed `false`: a remainder dispatched as a new
   *  plan/run owns the parent, so it must be neither closed nor reported unowned. */
  liveOwner: (repo: string, n: number, excludeSubs?: readonly string[]) => Promise<boolean | null>;
  issueClosure: (repo: string, n: number) => Promise<IssueClosure>;
  /** The parent's currently OPEN sub-issue keys (`null` = unreadable). An open sub-issue carries
   *  unfinished scope even with no dispatched plan/run (e.g. added after the harvest), so automatic
   *  closure is refused while any exists (#1768 review). */
  openSubIssues: (repo: string, n: number) => Promise<readonly string[] | null>;
  /** The parent's latest reopen (ms, `0` = never); `null` = unreadable (decide nothing). */
  reopenedAt: (repo: string, n: number) => Promise<number | null>;
  /** Confirmed merge time; `null` ONLY when confirmed unmerged — or, given `dest`, merged somewhere other
   *  than `dest.repo` (and `dest.base` when set): a fork/other-branch merge delivered nothing to the
   *  parent (`deliveredInto`). Must THROW when unreadable (the pass skips). */
  prMergedAt: (prKey: string, dest?: { repo: string; base?: string }) => Promise<number | null>;
  /** Re-read (synchronously, from the store) that the SAME incarnation — this feature still `merged`
   *  on this PR — is current, immediately before acting: a redispatch during the awaited GitHub reads
   *  must never be settled with the old run's evidence. */
  stillCurrent: (run: SplitParentRun) => boolean;
  closeIssue: (repo: string, n: number) => Promise<void>;
  commentIssue: (repo: string, n: number, body: string) => Promise<void>;
  /** Does any existing comment on the issue contain `marker`? `null` = unreadable (decide nothing). */
  hasComment: (repo: string, n: number, marker: string) => Promise<boolean | null>;
  /** `openUserTasks` decides whether a linked task is still answerable (#1784 review): an answered or
   *  expired task is never reused. Absent = linked tasks are assumed live (fail closed: no duplicate). */
  engine: Pick<EngineClient, "createInstance"> & Partial<Pick<EngineClient, "openUserTasks">>;
  /** Durable dedupe of raised operator tasks (keyed on the decision fingerprint). `reserve` is a
   *  write-ahead claim made BEFORE the engine instance is created, so a crash or failed write after
   *  creation can never let a later pass raise a duplicate task; `record` then attaches the created
   *  instance's inbox row. A reservation whose creation failed is re-armed by the next SLA window. */
  store: {
    has(fingerprint: string): Promise<boolean>;
    reserve(fingerprint: string): Promise<void>;
    record(processInstanceKey: string, question: string): Promise<void>;
    /** Parent-keyed dedupe (#1784): every claim this pass made for the parent, each with the instance
     *  it raised once linked (`null` = claimed but never linked — a creation may have happened without
     *  its link, so it fails closed until it ages out). Optional: a store without it dedupes on the
     *  fingerprint only. */
    parentClaims?(parentKey: string): Promise<ParentClaim[]>;
    /** Write-ahead parent claim, made BEFORE the engine instance is created. */
    claimParent?(parentKey: string, claimId: string): Promise<void>;
    /** Link a raised instance to its claim (written after creation). */
    linkTask?(parentKey: string, claimId: string, processInstanceKey: string): Promise<void>;
    /** Times (ms) of fingerprint reservations recorded for the parent — the pre-#1784 tasks, which
     *  carry no parent claim, are discovered through these. */
    parentReservations?(parentKey: string): Promise<number[]>;
  };
  /** Issue #1889: the run incarnation's `issue-delivery-settle` state (one parent-level owner, one task
   *  lifecycle). `pending` = a settle is claimed/running (or not yet started) for this merged incarnation:
   *  it may still close the issue or hold its own operator task, so this pass takes NO action. `settled` =
   *  it finished: it already owned the "open after delivery, nothing follows" question, so a
   *  `no-followups` escalation is never raised again (the remainder-lost and close paths proceed). `none`
   *  = no settle covers this incarnation (merged before #1511). `null` = unreadable (decide nothing).
   *  Absent = no settle integration (legacy behaviour). */
  deliverySettle?: (run: SplitParentRun) => Promise<DeliverySettleState | null> | DeliverySettleState | null;
  /** SLA for the raised human task. */
  slaTimeout: string;
  now?: () => number;
  checked?: Map<string, number>;
  log?: (m: string) => void;
}

/** See {@link SplitParentDeps.deliverySettle}. */
export type DeliverySettleState = "none" | "pending" | "settled";

/** The shared human cell the pass raises (resources/processes/human-escalation.bpmn). */
export const SPLIT_PARENT_PROCESS_ID = "human-escalation";

/** Poller pass: settle every merged run's still-open split parent. Throttled per run, capped per pass,
 *  idempotent (a raised task is deduped durably; a closed parent is never re-read as open). */
export async function pollSplitParents(deps: SplitParentDeps): Promise<{ closed: string[]; raised: string[] }> {
  const now = (deps.now ?? Date.now)();
  const checked = deps.checked ?? lastChecked;
  const log = deps.log ?? ((m: string) => console.warn(m));
  const out: { closed: string[]; raised: string[] } = { closed: [], raised: [] };
  let budget = SPLIT_PARENT_MAX_PER_PASS;
  const due = (k: string) => {
    const at = checked.get(k);
    return at === undefined || now - at >= SPLIT_PARENT_RECHECK_MS;
  };
  const select = (keys: string[]) =>
    keys
      .filter(due)
      .sort((a, b) => (checked.get(a) ?? -Infinity) - (checked.get(b) ?? -Infinity))
      .slice(0, SPLIT_PARENT_MAX_PER_PASS);
  // Re-apply the selection to the returned rows: a reader that ignores `select` still gets throttled.
  // Every key the cap admitted is stamped in the throttle even when the reader then excludes it (a
  // skipped prior harvest, a case-variant duplicate): otherwise the same excluded keys would fill the
  // cap every pass and starve later eligible runs (#1765 review).
  const admitted = new Set<string>();
  const rows = await deps.listRuns((keys) => {
    const chosen = select(keys);
    for (const k of chosen) admitted.add(k);
    return chosen;
  });
  const keep = new Set(select(rows.map((r) => r.feature_key)));
  for (const k of keep) admitted.add(k);
  for (const k of admitted) if (!rows.some((r) => r.feature_key === k)) checked.set(k, now);
  rows.sort((a, b) => (checked.get(a.feature_key) ?? -Infinity) - (checked.get(b.feature_key) ?? -Infinity));
  for (const run of rows) {
    if (budget <= 0) break;
    if (!keep.has(run.feature_key) || !run.repo || !run.issue_number) continue;
    const at = checked.get(run.feature_key);
    if (at !== undefined && now - at < SPLIT_PARENT_RECHECK_MS) continue;
    budget--;
    checked.set(run.feature_key, now);
    try {
      const parent = await deps.issueClosure(run.repo, run.issue_number);
      if (parent === null || parent.state === "closed") continue;
      // Evidence predating the parent's latest reopen is stale: a human reopened it for more work, so
      // the old merge and its follow-ups must not settle it again (deliveryPrecheck's reopen rule).
      const reopened = await deps.reopenedAt(run.repo, run.issue_number);
      const merged = await deps.prMergedAt(run.pr_key, { repo: run.repo, base: run.base_branch || undefined });
      if (reopened === null || merged === null || (reopened > 0 && merged <= reopened)) continue;
      // A merged prior incarnation whose harvest has not completed hides its follow-ups: wait for it.
      let priorPending = false;
      for (const pk of run.pendingPriorPrs ?? []) if ((await deps.prMergedAt(pk)) !== null) priorPending = true;
      if (priorPending) continue;
      const fu = new Map<string, IssueClosure>();
      for (const ref of run.followUps) {
        const p = parseIssue(ref);
        const c = p ? await deps.issueClosure(p.repo, p.number) : null;
        // A follow-up confirmed closed at/before the parent's latest reopen is evidence from the previous
        // epoch: it must not settle the reopened parent. A closure at an UNKNOWN time cannot be placed in
        // either epoch, so it is kept as undecided (unreadable) evidence that blocks settlement this pass —
        // never dropped, or a fresh sibling alone could close the parent (#1768 review). Unfinished (open)
        // and unreadable prior follow-ups are kept — they still own (or fail closed on) the remainder.
        if (reopened > 0 && c !== null && c.state === "closed") {
          if (c.closedAt === undefined) {
            fu.set(ref, null);
            continue;
          }
          if (c.closedAt <= reopened) continue;
        }
        fu.set(ref, c);
      }
      const d = decideSplitParent({ ...run, followUps: run.followUps.filter((ref) => fu.has(ref)) }, parent, fu);
      if (d.kind === "none") continue;
      // Issue #1889: the delivered-issue settle owns the merged incarnation's open issue while it runs, and
      // owns the no-followups question outright: never raise a second operator task beside it.
      if (deps.deliverySettle) {
        const settle = await deps.deliverySettle(run);
        if (settle === null || settle === "pending") continue;
        if (settle === "settled" && d.kind === "escalate" && d.reason === "no-followups") continue;
        // The settle may have finished (and closed the issue) while this pass was reading GitHub: the
        // open-parent snapshot above is stale, so re-read it before any close or escalation. Unreadable
        // fails closed.
        const fresh = await deps.issueClosure(run.repo, run.issue_number);
        if (fresh === null || fresh.state === "closed") continue;
      }
      // A live owner (e.g. the remainder dispatched as a new plan/run) owns the parent: never close it
      // or report it unowned. Unreadable ownership fails closed (retry next pass).
      // For a lost remainder, a live sibling FOLLOW-UP owns only its own scope, not the abandoned one: it
      // must not suppress the escalation (#1768 review). Only the parent itself or a NEW sub-issue can.
      const exclude = d.kind === "escalate" && d.reason === "remainder-lost" ? run.followUps : undefined;
      if ((await deps.liveOwner(run.repo, run.issue_number, exclude)) !== false) continue;
      if (!deps.stillCurrent(run)) continue;
      if (d.kind === "close") {
        // Any open sub-issue (harvested or not, dispatched or not) still carries scope: never close
        // over it. Unreadable fails closed.
        const subs = await deps.openSubIssues(run.repo, run.issue_number);
        if (subs === null || subs.length > 0) continue;
        if (!deps.stillCurrent(run)) continue;
        // Evidence comment FIRST: a failed comment throws and skips the close, so the parent stays open
        // and the next pass retries. The per-run marker keeps a retry after a failed close from posting
        // the comment twice; an unreadable comment list decides nothing.
        const posted = await deps.hasComment(run.repo, run.issue_number, splitParentCloseMarker(run.feature_key, run.pr_key));
        if (posted === null) continue;
        if (!posted) await deps.commentIssue(run.repo, run.issue_number, d.comment);
        // A redispatch during the scan/post must not let the old run's evidence close the replacement's
        // issue: re-check the incarnation immediately before the irreversible close.
        if (!deps.stillCurrent(run)) continue;
        await deps.closeIssue(run.repo, run.issue_number);
        out.closed.push(run.feature_key);
      } else if (d.kind === "escalate") {
        // Window-keyed dedupe (the orphan-PR sweep's pattern): a live task (raised this or the previous
        // SLA window) is not duplicated, but one whose SLA expired unanswered is re-armed.
        const keys = orphanWindowKeys(d.fingerprint, now, isoDurationToMs(deps.slaTimeout, "PT24H"));
        if ((await deps.store.has(keys.current)) || (await deps.store.has(keys.previous))) continue;
        // Parent-keyed dedupe (#1784): a task still OPEN for this PARENT (raised under a different
        // fingerprint) is updated with the new question, never duplicated. The horizon matches the
        // fingerprint's (current + previous SLA window).
        const slaMs = isoDurationToMs(deps.slaTimeout, "PT24H");
        const parentKey = splitParentTaskKey(run.repo, run.issue_number);
        const recent = (at: number) => now - at < 2 * slaMs;
        let claimed = false;
        let firstClaimAt = Number.POSITIVE_INFINITY;
        if (deps.store.parentClaims) {
          const all = await deps.store.parentClaims(parentKey);
          // The legacy fallback below only covers reservations OLDER than the parent's first claim: once a
          // parent has any claim (aged out or not), its later reservations — including linked-task updates
          // — are claim-era and must not be mistaken for a pre-#1784 task (#1784 review).
          for (const c of all) firstClaimAt = Math.min(firstClaimAt, c.at);
          const claims = all.filter((c) => recent(c.at)).sort((a, b) => b.at - a.at);
          // A claim with no link: the instance may exist without its link (crash/failed write) — fail
          // closed until the claim ages out rather than risk an overlapping second task.
          if (claims.some((c) => c.instanceKey === null)) {
            log(`split parents: ${run.feature_key}: an unlinked parent claim is pending — not raising another task`);
            continue;
          }
          let live: string | null = null;
          for (const c of claims) {
            if (c.instanceKey !== null && (await taskOpen(deps.engine, c.instanceKey))) {
              live = c.instanceKey;
              break;
            }
          }
          if (live !== null) {
            if (!deps.stillCurrent(run)) continue;
            // Record the question FIRST: reserving the fingerprint before a failed write would freeze the
            // stale question for the whole window (appending inbox text is safe to retry).
            await deps.store.record(live, d.question);
            await deps.store.reserve(keys.current);
            log(`split parents: ${run.feature_key}: updated open escalation ${live} (fingerprint changed)`);
            continue;
          }
          claimed = claims.length > 0;
        }
        // A task raised before parent claims existed has no claim: its fingerprint reservation is the
        // only trace, so a recent one fails closed until it ages out (no overlapping task).
        if (!claimed && deps.store.parentReservations && (await deps.store.parentReservations(parentKey)).some((at) => at < firstClaimAt && recent(at))) {
          log(`split parents: ${run.feature_key}: a pre-#1784 task may still be open for the parent — not raising another`);
          continue;
        }
        // Write-ahead: claim the parent and the fingerprint durably FIRST (fail closed — a failed claim
        // raises nothing).
        const claimId = `${now}-${Math.random().toString(36).slice(2, 10)}`;
        await deps.store.reserve(keys.current);
        // Re-check the incarnation after the (async) reservation: never raise a task for a superseded run.
        if (!deps.stillCurrent(run)) {
          // Mark the orphaned reservation as claim-era with a LINKED (never-open) claim: an unlinked claim
          // would fail closed, and a bare reservation would read as a pre-#1784 task — either blocks the
          // replacement incarnation's escalation for up to two SLA windows.
          if (deps.store.claimParent && deps.store.linkTask) {
            await deps.store.claimParent(parentKey, claimId);
            await deps.store.linkTask(parentKey, claimId, SUPERSEDED_CLAIM);
          }
          continue;
        }
        // Claim only once the run is known current, so a superseded pass never leaves an unlinked claim.
        if (deps.store.claimParent) {
          await deps.store.claimParent(parentKey, claimId);
          // Re-check after the (async) claim write too: a redispatch landing during it must not raise a
          // task for the superseded run; link the claim as superseded so it never blocks the replacement.
          if (!deps.stillCurrent(run)) {
            if (deps.store.linkTask) await deps.store.linkTask(parentKey, claimId, SUPERSEDED_CLAIM);
            continue;
          }
        }
        const created = await deps.engine.createInstance({
          processDefinitionId: SPLIT_PARENT_PROCESS_ID,
          variables: { question: d.question, escalationAssignee: null, escalationSlaTimeout: deps.slaTimeout, resolution: null, answer: null },
        });
        out.raised.push(run.feature_key);
        const instanceKey = String(created.processInstanceKey);
        await deps.store.record(instanceKey, d.question).catch((e) => log(`split parents: inbox row for ${run.feature_key} failed: ${String(e)}`));
        if (deps.store.linkTask) {
          await deps.store.linkTask(parentKey, claimId, instanceKey).catch((e) => log(`split parents: parent link for ${run.feature_key} failed: ${String(e)}`));
        }
      }
    } catch (err) {
      log(`split parents: ${run.feature_key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out;
}

/** Is the instance's human task still answerable? Unreadable throws (the pass skips the run). */
async function taskOpen(engine: SplitParentDeps["engine"], processInstanceKey: string): Promise<boolean> {
  if (processInstanceKey === SUPERSEDED_CLAIM) return false;
  if (!engine.openUserTasks) return true;
  return (await engine.openUserTasks({ processInstanceKey })).length > 0;
}

/** Link target for a claim whose pass was superseded before creating a task (no instance exists). */
export const SUPERSEDED_CLAIM = "superseded";

/** The parent-scoped dedupe key (#1784): one live operator task per parent, whatever the fingerprint. */
export function splitParentTaskKey(repo: string, issueNumber: number): string {
  return `${repo}#${issueNumber}:task`.toLowerCase();
}

/** The `feature_escalations.feature_key` under which raised fingerprints are recorded (as `job_key`). */
export const SPLIT_PARENT_LEDGER_KEY = "split-parent-settle";
/** The `feature_escalations.feature_key` of the parent→task link rows (#1784). */
export const SPLIT_PARENT_TASK_LEDGER_KEY = "split-parent-task";

/** The canonical durable store over the append-only `feature_escalations` log (same shape as the
 *  orphan-PR sweep's): a question row keyed on the instance (the Tasks inbox enrichment), plus a
 *  ledger row whose UNIQUE(feature_key, job_key) dedupes the fingerprint. */
export function splitParentStore(table: {
  findOne(where: Record<string, unknown>): Promise<unknown>;
  find(where: Record<string, unknown>): Promise<unknown[]>;
  insert(row: Record<string, unknown>): Promise<unknown>;
}): SplitParentDeps["store"] {
  const str = (row: unknown, k: string): string | null => {
    if (row === null || typeof row !== "object" || !(k in row)) return null;
    const v: unknown = Reflect.get(row, k);
    return typeof v === "string" ? v : null;
  };
  const insert = (feature_key: string, job_key: string, question: string) => table.insert({ feature_key, question, created_at: new Date().toISOString(), job_key });
  return {
    has: async (fp) => Boolean(await table.findOne({ feature_key: SPLIT_PARENT_LEDGER_KEY, job_key: fp })),
    reserve: async (fp) => {
      await insert(SPLIT_PARENT_LEDGER_KEY, fp, "");
    },
    record: async (instanceKey, question) => {
      await table.insert({ feature_key: instanceKey, question, created_at: new Date().toISOString(), job_key: null });
    },
    // Parent rows: `<parent>|claim|<id>` (write-ahead) and `<parent>|link|<id>` carrying the instance key
    // in `question`. Few rows exist under this ledger key, so the scan is cheap.
    parentClaims: async (parentKey) => {
      const rows = await table.find({ feature_key: SPLIT_PARENT_TASK_LEDGER_KEY });
      const claims = new Map<string, ParentClaim>();
      const links = new Map<string, string>();
      for (const r of rows) {
        const jk = str(r, "job_key") ?? "";
        if (jk.startsWith(`${parentKey}|claim|`)) {
          const claimId = jk.slice(`${parentKey}|claim|`.length);
          claims.set(claimId, { claimId, at: Date.parse(str(r, "created_at") ?? "") || 0, instanceKey: null });
        } else if (jk.startsWith(`${parentKey}|link|`)) {
          const q = str(r, "question");
          if (q) links.set(jk.slice(`${parentKey}|link|`.length), q);
        }
      }
      return [...claims.values()].map((c) => ({ ...c, instanceKey: links.get(c.claimId) ?? null }));
    },
    claimParent: async (parentKey, claimId) => {
      await insert(SPLIT_PARENT_TASK_LEDGER_KEY, `${parentKey}|claim|${claimId}`, "");
    },
    linkTask: async (parentKey, claimId, instanceKey) => {
      await insert(SPLIT_PARENT_TASK_LEDGER_KEY, `${parentKey}|link|${claimId}`, instanceKey);
    },
    // Fingerprints are `<repo>#<n>:<reason>:<pr>@<bucket>`; match the parent case-insensitively.
    parentReservations: async (parentKey) => {
      const prefix = `${parentKey.replace(/:task$/, "")}:`;
      const rows = await table.find({ feature_key: SPLIT_PARENT_LEDGER_KEY });
      return rows.filter((r) => (str(r, "job_key") ?? "").toLowerCase().startsWith(prefix)).map((r) => Date.parse(str(r, "created_at") ?? "") || 0);
    },
  };
}

/** Read the candidate runs: terminal `merged` single-issue runs whose PR's harvest completed. Every key
 *  comparison is case-insensitive (`lower()` on both sides). Follow-ups are unioned across the current
 *  PR, every recorded prior incarnation, and any harvested follow-up whose `parent_ref` names this
 *  parent (a prior PR harvested before its restart is never recorded in `followup_prior_runs`). A run
 *  with a prior incarnation whose harvest was SKIPPED (merged but unparsed) is excluded: its follow-ups
 *  are unknowable, so it must never settle. */
export function listMergedSplitRuns(
  db: { all<T>(sql: string, params?: unknown[]): T[] },
  select: (featureKeys: string[]) => string[] = (k) => k,
): SplitParentRun[] {
  const candidates = db.all<{ feature_key: string; repo: string; issue_number: number; pr_key: string; base_branch: string }>(
    "SELECT f.feature_key, f.repo, f.issue_number, f.pr_key, f.base_branch FROM feature_runs f JOIN followup_harvests h ON lower(h.pr_key) = lower(f.pr_key) AND h.skipped IS NULL " +
      "WHERE f.status = 'merged' AND f.pr_key IS NOT NULL AND f.pr_key <> '' AND f.issue_number IS NOT NULL",
  );
  // Filter/cap BEFORE loading any per-run history (the per-run queries below are the expensive part).
  const chosen = new Set(select(candidates.map((r) => r.feature_key)));
  const runs = candidates.filter((r) => chosen.has(r.feature_key));
  const out: SplitParentRun[] = [];
  for (const r of runs) {
    const parent = `${r.repo}#${r.issue_number}`.toLowerCase();
    // More than one case-insensitive incarnation of this issue (e.g. `o/r#1` merged + `O/R#1` running)
    // is ambiguous ownership: never settle from either row (#1765 review).
    if (db.all("SELECT 1 FROM feature_runs WHERE lower(feature_key) = lower(?) LIMIT 2", [r.feature_key]).length !== 1) continue;
    const priors = db.all<{ pr_key: string; harvested: number | null; skipped: number | null }>(
      "SELECT p.pr_key, (SELECT 1 FROM followup_harvests h WHERE lower(h.pr_key) = lower(p.pr_key) LIMIT 1) AS harvested, " +
        "(SELECT 1 FROM followup_harvests h WHERE lower(h.pr_key) = lower(p.pr_key) AND h.skipped IS NOT NULL LIMIT 1) AS skipped " +
        "FROM followup_prior_runs p WHERE lower(p.feature_key) = lower(?) AND lower(p.pr_key) <> lower(?)",
      [r.feature_key, r.pr_key],
    );
    if (priors.some((p) => p.skipped)) continue;
    // A parent restarted before the #1765 upgrade has unverifiable prior history (an empty legacy
    // harvest may never have been associated with it): never settle it (fail closed).
    if (db.all("SELECT 1 FROM split_parent_unverified WHERE lower(feature_key) = lower(?) LIMIT 1", [r.feature_key]).length > 0) continue;
    const refs = db
      .all<{ issue_ref: string; reason: string | null }>(
        "SELECT issue_ref, reason FROM followups WHERE lower(pr_key) = lower(?) " +
          "OR lower(pr_key) IN (SELECT lower(pr_key) FROM followup_prior_runs WHERE lower(feature_key) = lower(?)) " +
          "OR lower(parent_ref) = ? ORDER BY issue_ref",
        [r.pr_key, r.feature_key, parent],
      )
      .filter((f) => !(f.reason ?? "").startsWith("reference is a pull request") && f.issue_ref.toLowerCase() !== parent)
      .map((f) => f.issue_ref);
    const unique = new Map<string, string>();
    for (const ref of refs) if (!unique.has(ref.toLowerCase())) unique.set(ref.toLowerCase(), ref);
    const { base_branch, ...row } = r;
    out.push({ ...row, ...(base_branch ? { base_branch } : {}), followUps: [...unique.values()], pendingPriorPrs: priors.filter((p) => !p.harvested).map((p) => p.pr_key) });
  }
  return out;
}

/** Issue #1889: the `issue-delivery-settle` state of the run's CURRENT merged incarnation (see
 *  {@link SplitParentDeps.deliverySettle}). No ledger row yet = the settle pass has not started it: pending.
 *  The `pre-1511` sentinel = no settle covers the incarnation. A merged row with no `process_key` (e.g. a
 *  recovered PR row) is never claimed by a settle (`listUnsettledMergedRuns` requires one), so it is `none`
 *  — never `null`, which would skip the run forever. A FINISHED settle only counts as `settled` when it
 *  actually raised its own operator question (a `settle:<key>:` escalation row): a settle that finished
 *  without one (nothing to settle, or it bowed out to a live owner) handled nothing, so it is `none` and
 *  this pass's own live-owner check decides — once that owner is gone, the escalation is still raised. */
export function deliverySettleState(db: { all<T>(sql: string, params?: unknown[]): T[] }, run: SplitParentRun): DeliverySettleState | null {
  const runs = db.all<{ process_key: string | null }>("SELECT process_key FROM feature_runs WHERE feature_key = ? AND status = 'merged' LIMIT 1", [run.feature_key]);
  if (runs.length === 0) return null;
  const pk = runs[0]?.process_key;
  if (!pk) return "none";
  const rows = db.all<{ settle_key: string; settled_at: string | null }>(
    "SELECT settle_key, settled_at FROM feature_issue_settles WHERE feature_key = ? AND run_process_key = ? LIMIT 1",
    [run.feature_key, pk],
  );
  const row = rows[0];
  if (!row) return "pending";
  if (row.settle_key === "pre-1511") return "none";
  if (!row.settled_at) return "pending";
  const prefix = settleEscalationJobKey(row.settle_key, "");
  const asked = db.all<{ n: number }>("SELECT COUNT(*) AS n FROM feature_escalations WHERE feature_key = ? AND substr(job_key, 1, length(?)) = ?", [run.feature_key, prefix, prefix]);
  return Number(asked[0]?.n ?? 0) > 0 ? "settled" : "none";
}

/** Is the run still the SAME merged incarnation (same feature, `merged`, same PR)? */
export function isSplitRunCurrent(db: { all<T>(sql: string, params?: unknown[]): T[] }, run: SplitParentRun): boolean {
  return (
    db.all("SELECT 1 FROM feature_runs WHERE feature_key = ? AND status = 'merged' AND pr_key = ? COLLATE NOCASE LIMIT 1", [run.feature_key, run.pr_key])
      .length > 0 && db.all("SELECT 1 FROM feature_runs WHERE lower(feature_key) = lower(?) LIMIT 2", [run.feature_key]).length === 1
  );
}
