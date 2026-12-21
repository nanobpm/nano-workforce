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
  engine: Pick<EngineClient, "createInstance">;
  /** Durable dedupe of raised operator tasks (keyed on the decision fingerprint). `reserve` is a
   *  write-ahead claim made BEFORE the engine instance is created, so a crash or failed write after
   *  creation can never let a later pass raise a duplicate task; `record` then attaches the created
   *  instance's inbox row. A reservation whose creation failed is re-armed by the next SLA window. */
  store: {
    has(fingerprint: string): Promise<boolean>;
    reserve(fingerprint: string): Promise<void>;
    record(processInstanceKey: string, question: string, fingerprint?: string): Promise<void>;
    /** Coalesce into the LIVE task raised under `fingerprint` (a window key): when its question changed
     *  (e.g. the lost follow-up set grew within the SLA), append the new question to that task's inbox
     *  row instead of raising a second task (#1781). Returns whether a refresh was written (false for an
     *  unchanged question), or `null` when the window key has no recorded instance link. */
    refresh?(fingerprint: string, question: string): Promise<boolean | null>;
  };
  /** SLA for the raised human task. */
  slaTimeout: string;
  now?: () => number;
  checked?: Map<string, number>;
  log?: (m: string) => void;
}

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
        const live = (await deps.store.has(keys.current)) ? keys.current : (await deps.store.has(keys.previous)) ? keys.previous : null;
        if (live !== null) {
          // Coalesce: a live task for the same parent/reason gets the updated question (e.g. a second
          // follow-up lost within the SLA) rather than a duplicate task (#1781).
          const refreshed = deps.store.refresh ? await deps.store.refresh(live, d.question) : false;
          if (refreshed === true) log(`split parents: refreshed the live task for ${run.feature_key}`);
          else if (refreshed === null) log(`split parents: live task for ${run.feature_key} (${live}) has no instance link; its question cannot be refreshed`);
          continue;
        }
        // Write-ahead: claim the fingerprint durably FIRST (fail closed — a failed claim raises nothing).
        await deps.store.reserve(keys.current);
        // Re-check the incarnation after the (async) reservation: never raise a task for a superseded run.
        if (!deps.stillCurrent(run)) continue;
        const created = await deps.engine.createInstance({
          processDefinitionId: SPLIT_PARENT_PROCESS_ID,
          variables: { question: d.question, escalationAssignee: null, escalationSlaTimeout: deps.slaTimeout, resolution: null, answer: null },
        });
        out.raised.push(run.feature_key);
        await deps.store.record(String(created.processInstanceKey), d.question, keys.current).catch((e) => log(`split parents: inbox row for ${run.feature_key} failed: ${String(e)}`));
      }
    } catch (err) {
      log(`split parents: ${run.feature_key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out;
}

/** The `feature_escalations.feature_key` under which raised fingerprints are recorded (as `job_key`). */
export const SPLIT_PARENT_LEDGER_KEY = "split-parent-settle";

/** Ledger key linking a raised window key to its instance. */
export const SPLIT_PARENT_LINK_KEY = "split-parent-instance";

/** The instance's own question rows, keyed `<instance>#<n>`, form a UNIQUE-keyed chain of the questions
 *  published on an instance; the highest version is the CURRENT question. Bounded scan. */
const QUESTION_VERSION_CAP = 1000;
function versionKey(instanceKey: string, n: number): string {
  return `${instanceKey}#${n}`;
}

/** The canonical durable store over the append-only `feature_escalations` log (same shape as the
 *  orphan-PR sweep's): a question row keyed on the instance (the Tasks inbox enrichment), plus a
 *  ledger row whose UNIQUE(feature_key, job_key) dedupes the fingerprint. */
export function splitParentStore(table: { findOne(where: Record<string, unknown>): Promise<unknown>; insert(row: Record<string, unknown>): Promise<unknown> }): SplitParentDeps["store"] {
  return {
    has: async (fp) => Boolean(await table.findOne({ feature_key: SPLIT_PARENT_LEDGER_KEY, job_key: fp })),
    reserve: async (fp) => {
      await table.insert({ feature_key: SPLIT_PARENT_LEDGER_KEY, question: "", created_at: new Date().toISOString(), job_key: fp });
    },
    record: async (instanceKey, question, fp) => {
      // Link the window key to its instance FIRST (#1781) so a later pass can coalesce into the live
      // task — and so a failed version-1 insert below self-heals: refresh() publishes version 1 when
      // the chain is empty. A failed link insert must not suppress the initial publication, so it is
      // held and re-thrown after the question row is attempted (the caller logs it).
      let linkError: unknown;
      if (fp !== undefined) {
        try {
          await table.insert({ feature_key: SPLIT_PARENT_LINK_KEY, question: instanceKey, created_at: new Date().toISOString(), job_key: fp });
        } catch (e) {
          linkError = e;
        }
      }
      // The published row IS version 1 of the instance's question chain (one atomic insert).
      await table.insert({ feature_key: instanceKey, question, created_at: new Date().toISOString(), job_key: fp === undefined ? null : versionKey(instanceKey, 1) });
      if (linkError !== undefined) throw linkError;
    },
    refresh: async (fp, question) => {
      const link = await table.findOne({ feature_key: SPLIT_PARENT_LINK_KEY, job_key: fp });
      const instanceKey = link && typeof link === "object" ? Reflect.get(link, "question") : undefined;
      if (typeof instanceKey !== "string" || instanceKey === "") return null;
      // Compare against the CURRENT (latest) question, not every one ever shown: A → B → A must
      // republish A, while an unchanged pass is a no-op.
      let n = 0;
      let latest: unknown = null;
      while (n < QUESTION_VERSION_CAP) {
        const row = await table.findOne({ feature_key: instanceKey, job_key: versionKey(instanceKey, n + 1) });
        if (!row) break;
        latest = row && typeof row === "object" ? Reflect.get(row, "question") : null;
        n++;
      }
      if (n >= QUESTION_VERSION_CAP || latest === question) return false;
      // The published question row IS its version (one atomic insert): the chain can never disagree
      // with what the inbox shows. A failed insert commits nothing and the next pass retries; the
      // UNIQUE version key dedupes a concurrent pass.
      await table.insert({ feature_key: instanceKey, question, created_at: new Date().toISOString(), job_key: versionKey(instanceKey, n + 1) });
      return true;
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

/** Is the run still the SAME merged incarnation (same feature, `merged`, same PR)? */
export function isSplitRunCurrent(db: { all<T>(sql: string, params?: unknown[]): T[] }, run: SplitParentRun): boolean {
  return (
    db.all("SELECT 1 FROM feature_runs WHERE feature_key = ? AND status = 'merged' AND pr_key = ? COLLATE NOCASE LIMIT 1", [run.feature_key, run.pr_key])
      .length > 0 && db.all("SELECT 1 FROM feature_runs WHERE lower(feature_key) = lower(?) LIMIT 2", [run.feature_key]).length === 1
  );
}
