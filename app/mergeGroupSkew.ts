// Merge-group skew detection (issue #1391).
//
// A PR can be `CLEAN` on its own head yet fail DETERMINISTICALLY on the merge queue's speculative
// `merge_group` commit — e.g. its migration prefix collides with one `main` gained after the PR's
// last CI run (`check-migrations` fails on the merged tree only). The queue evicts it, the merge
// loop re-arms, the mergeable gate sees `CLEAN` again and re-enqueues — forever (#1337 sat 11h).
//
// Each eviction is recorded in the canonical `merges` audit ledger as a
// {@link MERGE_GROUP_FAILED_OUTCOME} row carrying the failing merge-group checks, the PR head and a
// DECISION derived here (pure, no I/O):
//   • `innocent`  — the failure is attributed to a batch-mate (positive evidence only: its changed
//     files are named in the log and ours are not, or a trial merge of this PR alone with the base
//     passes — #1472): re-enqueue; it still spends the retry budget (issue #1465), so a
//     mis-attribution cannot re-queue a PR forever.
//   • `transient` — first failure on this head, or a different failure than last time: re-enqueue.
//   • `skew`      — the same check failed on two consecutive counted evictions of an unchanged,
//     green head: route to a fix round (merge main + fix) or, out of budget, escalate.
//   • `own-failure` — the failure is this PR's own (issue #1465): a failing merge-group check also
//     fails on the PR's head, or the logs name the PR's changed files: route to a fix round at once.
//   • `cap`       — the retry budget ({@link EVICTION_CYCLE_CAP} by default; the merge loop passes
//     `mergeRetryMax + 1`) of counted evictions without a fix round: route the same way, so the loop
//     never re-enqueues indefinitely.
//   • `manual`    — a person removed the PR from the queue (issue #1465): never re-queue behind them —
//     the waiting_merge pass escalates instead.
//   • `condition-wait` — the queue dropped the PR for a condition of its own that the mergeable gate also
//     watches (checks, draft; issue #2058): re-arm, so the gate waits for it, then re-enqueue.
//   • `unmet-condition` — the gate cannot see the condition, or this head was already dropped for one:
//     once nothing else holds the PR, escalate naming it.
// The waiting_merge pass routes a pending `skew`/`cap` decision (one not yet followed by a
// {@link MERGE_GROUP_ROUTED_OUTCOME} row) to the existing `blocked` → fix-ci arm.

import { serialSection } from "./serialTx.ts";
import type { TrialCheck, TrialMergeResult } from "./trialMerge.ts";

/** Audit outcome: a queued PR was evicted after its merge group failed. Detail is JSON {@link EvictionRecord}. */
export const MERGE_GROUP_FAILED_OUTCOME = "merge-group-failed";
/** Audit outcome: a skew/cap decision was routed to the fix arm (consumes the decision). */
export const MERGE_GROUP_ROUTED_OUTCOME = "merge-group-routed";
/** Audit outcome: a later-learned alias (`ref`) of an already-recorded removal (`group`). Not counted. */
export const MERGE_GROUP_ALIAS_OUTCOME = "merge-group-alias";
/** The `mergeState` the merge loop routes to a human escalation when a person removed the PR from
 *  the merge queue (issue #1465), or the queue dropped it for a condition the loop cannot meet (issue
 *  #2058; the brief says which) — matched by `gw-mergeable` in `merge-loop.bpmn`. */
export const MANUAL_DEQUEUE_STATE = "dequeued-manual";
/** Counted evict→re-enqueue cycles of ONE head after which the loop stops re-enqueueing. */
export const EVICTION_CYCLE_CAP = 3;
/** Innocent evictions of ONE unchanged head after which the decision becomes `cap` anyway (#1472):
 *  a mis-attribution must never park a PR indefinitely. */
// Since issue #1465 every innocent re-queue also spends the shared retry budget, which reaches this
// cap no later than the per-head innocent count would; kept as the documented #1472 bound.
export const INNOCENT_CYCLE_CAP = 3;

export type Attribution = "culprit" | "innocent" | "unattributed";
export type EvictionDecision = "innocent" | "transient" | "skew" | "cap" | "own-failure" | "manual" | "condition-wait" | "unmet-condition";

const DECISIONS: ReadonlySet<string> = new Set(["innocent", "transient", "skew", "cap", "own-failure", "manual", "condition-wait", "unmet-condition"]);
function isDecision(v: unknown): v is EvictionDecision {
  return typeof v === "string" && DECISIONS.has(v);
}

/** Decisions that must NOT re-enqueue: the waiting_merge pass routes them (fix round / escalation). */
const ROUTED_DECISIONS: ReadonlySet<EvictionDecision> = new Set<EvictionDecision>(["skew", "cap", "own-failure", "manual", "unmet-condition"]);

/** Pure: the `mergeState` a routed decision takes at `gw-mergeable`: a human escalation when only a
 *  person can act, else the fix round. */
export function routedMergeState(decision: EvictionDecision): typeof MANUAL_DEQUEUE_STATE | "blocked" {
  return decision === "manual" || decision === "unmet-condition" ? MANUAL_DEQUEUE_STATE : "blocked";
}

export interface MergeGroupFailure {
  /** Failing check / job name in the merge group run. */
  name: string;
  /** A short tail of its log (may be empty when the log was unreadable). */
  excerpt: string;
  /** The failed job's web URL (commented on the PR when the loop re-queues; issue #1465). */
  url?: string;
  /** The Actions workflow id of the failed merge-group run (issue #1474): trial-merge evidence must
   *  come from the SAME workflow's job, never a same-named job of an unrelated workflow. Absent when
   *  unknown — then no trial verdict can be drawn for it. */
  workflowId?: string;
}

export interface EvictionRecord {
  head: string;
  checks: string[];
  attribution: Attribution;
  decision: EvictionDecision;
  excerpt: string;
  /** The merge-group ref of the failed enqueue — the dedupe key across retried classifications. */
  group?: string;
  /** The merge-group ref, when the record's `group` is a removal-event identity (issue #1465 review):
   *  lets a later ref-only observation of the same removal dedupe against it. */
  ref?: string;
  /** The audit row id this record was read from (never serialised): binds a routing marker to the
   *  EXACT record version it consumed, so a later promotion of the same group cannot move the
   *  consumed boundary past a removal recorded in between (issue #1465 review). */
  auditId?: number;
}

/** Placeholder check name for a confirmed removal whose failed jobs were unreadable. It counts toward
 *  the retry cap but is never evidence of same-check skew. */
export const EVIDENCE_FREE_CHECK = "merge group";

interface AuditRow {
  id?: unknown;
  outcome?: unknown;
  detail?: unknown;
}

/** Pure: parse a {@link MERGE_GROUP_FAILED_OUTCOME} row's detail; null when malformed. */
export function parseEvictionRecord(detail: unknown): EvictionRecord | null {
  if (typeof detail !== "string") return null;
  try {
    const j: unknown = JSON.parse(detail);
    if (typeof j !== "object" || j === null) return null;
    const o = new Map(Object.entries(j));
    const head = o.get("head");
    const checks = o.get("checks");
    const attribution = o.get("attribution");
    const decision = o.get("decision");
    const excerpt = o.get("excerpt");
    const group = o.get("group");
    const ref = o.get("ref");
    if (typeof head !== "string" || !Array.isArray(checks)) return null;
    if (attribution !== "culprit" && attribution !== "innocent" && attribution !== "unattributed") return null;
    if (!isDecision(decision)) return null;
    return {
      head,
      checks: checks.filter((c): c is string => typeof c === "string"),
      attribution,
      decision,
      excerpt: typeof excerpt === "string" ? excerpt : "",
      ...(typeof group === "string" && group !== "" ? { group } : {}),
      ...(typeof ref === "string" && ref !== "" ? { ref } : {}),
    };
  } catch {
    return null;
  }
}

function byIdDesc(rows: readonly AuditRow[]): AuditRow[] {
  return [...rows].sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0));
}

const GROUP_TAG = /\[group ([^\]]+)\]/;
const RECORD_TAG = /\[record (\d+)\]/;

/** Pure: the id up to which routing markers have consumed eviction records. A marker tagged with the
 *  group of the decision it consumed consumes THAT record and everything older — never a record that
 *  landed between the decision being read and the marker being written (e.g. a person's removal,
 *  issue #1465 review). An untagged (legacy) or unmatched marker consumes everything before itself. */
function consumedBoundary(rows: readonly AuditRow[]): number {
  let boundary = Number.NEGATIVE_INFINITY;
  for (const r of rows) {
    if (r.outcome !== MERGE_GROUP_ROUTED_OUTCOME) continue;
    const markerId = Number(r.id ?? 0);
    const tag = typeof r.detail === "string" ? GROUP_TAG.exec(r.detail)?.[1] : undefined;
    let at = markerId;
    const recordTag = typeof r.detail === "string" ? RECORD_TAG.exec(r.detail)?.[1] : undefined;
    if (recordTag !== undefined) {
      // Bound to the exact record the marker consumed: never a newer promotion of the same group.
      at = Math.min(markerId, Number(recordTag));
    } else if (tag !== undefined) {
      // The NEWEST matching record preceding the marker: a promoted decision re-records the same
      // group, and the marker consumed the promoted one, not the original.
      const hit = byIdDesc(rows).find((x) => {
        if (x.outcome !== MERGE_GROUP_FAILED_OUTCOME || Number(x.id ?? 0) > markerId) return false;
        const rec = parseEvictionRecord(x.detail);
        return rec !== null && (rec.group === tag || rec.ref === tag);
      });
      if (hit !== undefined) at = Math.min(markerId, Number(hit.id ?? 0));
    }
    if (at > boundary) boundary = at;
  }
  return boundary;
}

/** Pure: the eviction records NOT yet consumed by a routing marker, newest first. */
function unconsumedRecords(rows: readonly AuditRow[]): EvictionRecord[] {
  const boundary = consumedBoundary(rows);
  const out: EvictionRecord[] = [];
  // One record per removal identity: a promoted decision re-records the SAME removal and must never
  // count it twice against the retry budget (issue #1465 review).
  const groups = new Set<string>();
  for (const r of byIdDesc(rows)) {
    if (r.outcome !== MERGE_GROUP_FAILED_OUTCOME || Number(r.id ?? 0) <= boundary) continue;
    const rec = parseEvictionRecord(r.detail);
    if (rec === null) continue;
    if (rec.group !== undefined && rec.group !== "") {
      if (groups.has(rec.group)) continue;
      groups.add(rec.group);
    }
    const auditId = Number(r.id);
    out.push(Number.isFinite(auditId) && r.id != null ? { ...rec, auditId } : rec);
  }
  return out;
}

/** Pure: does a log excerpt name one of `files` (by path, or by a distinctive basename)? */
export function namesAnyFile(excerpt: string, files: readonly string[]): boolean {
  if (excerpt === "") return false;
  for (const f of files) {
    if (f === "") continue;
    if (excerpt.includes(f)) return true;
    const base = f.slice(f.lastIndexOf("/") + 1);
    // A short/generic basename (`index.ts`, `README.md`) is too ambiguous to attribute on.
    if (base.length >= 12 && excerpt.includes(base)) return true;
  }
  return false;
}

/** Pure: who caused a merge-group failure, from the PR's own point of view.
 *  `culprit` when the logs name one of this PR's changed files; `innocent` only on POSITIVE evidence
 *  (EVERY failed job's logs name a batch-mate's files, and none name ours) — never inferred from the group's ref, which
 *  does not rule out PRs ahead of the named one; else `unattributed` (counted against this PR). */
export function attributeFailure(input: {
  failures: readonly MergeGroupFailure[];
  prFiles: readonly string[];
  otherPrFiles: readonly (readonly string[])[];
}): Attribution {
  const text = input.failures.map((f) => `${f.name}\n${f.excerpt}`).join("\n");
  if (namesAnyFile(text, input.prFiles)) return "culprit";
  // Innocent only when EVERY failed job is positively attributed to a batch-mate: one unattributed
  // failure beside a batch-mate's may still be ours, so the eviction stays counted.
  const each = (f: MergeGroupFailure): boolean =>
    input.otherPrFiles.some((files) => namesAnyFile(`${f.name}\n${f.excerpt}`, files));
  if (input.failures.length > 0 && input.failures.every(each)) return "innocent";
  // Batch-mates merely being PRESENT is absence of evidence, not innocence (#1472): a whole-repo guard
  // test or a truncated excerpt names nobody's files, so it stays `unattributed` (counted) unless a
  // trial merge of this PR alone with the base disambiguates it (see {@link disambiguateByTrialMerge}).
  return "unattributed";
}

/** Pure: refine an `unattributed` failure in a SHARED group by evidence (#1472): the failing checks
 *  re-run on this PR's head merged with the current base ALONE. `suite-failed` → `culprit` (ours, a
 *  skew); `clean` → `innocent` (a batch-mate's); a merge conflict or no result keeps it `unattributed`. */
export function disambiguateByTrialMerge(attribution: Attribution, trial: TrialMergeResult | null): Attribution {
  if (attribution !== "unattributed" || trial === null) return attribution;
  if (trial === "suite-failed") return "culprit";
  if (trial === "clean") return "innocent";
  return attribution;
}

/** Pure: the decision for a NEW eviction given the PR's prior audit rows (any order). */
export function decideEviction(
  rows: readonly AuditRow[],
  current: {
    head: string;
    headGreen: boolean;
    failures: readonly MergeGroupFailure[];
    attribution: Attribution;
    /** The PR head's own failing check names (issue #1465). */
    ownFailing?: readonly string[];
  },
  cap: number = EVICTION_CYCLE_CAP,
): EvictionDecision {
  if (current.failures.length === 0) return "transient"; // not a check failure (conflict, manual dequeue, …)
  // Issue #1465: the failure is the PR's OWN — a failing merge-group job also fails on its head, or the
  // logs name its files — so re-queueing cannot help: send it back to a fix round now. Evaluated
  // BEFORE the innocent short-circuit, so a batch-mate in flight can never mask an own-head failure.
  const own = new Set(current.ownFailing ?? []);
  if (current.attribution === "culprit" || current.failures.some((f) => own.has(f.name))) return "own-failure";
  // Prior evictions of this PR, newest first, ACROSS retries and head changes (so re-pushing cannot
  // reset the budget and bypass the cap); only a routing marker (a fix round) starts afresh. EVERY
  // re-queue — innocent ones included — spends the retry budget, so repeated unrelated failures can
  // never re-queue indefinitely; only `manual` and `unmet-condition` rows (never re-queued) are excluded.
  const prior = unconsumedRecords(rows).filter((rec) => rec.decision !== "manual" && rec.decision !== "unmet-condition");
  if (prior.length + 1 >= cap) return "cap";
  if (current.attribution === "innocent") return "innocent";
  // Skew compares against the last eviction charged to THIS PR (a batch-mate's failure is no evidence).
  const last = prior.find((p) => p.decision !== "innocent");
  if (current.headGreen && last !== undefined && last.head === current.head && current.failures.some((f) => f.name !== EVIDENCE_FREE_CHECK && last.checks.includes(f.name))) return "skew";
  return "transient";
}

/** Truncate a log excerpt for the audit row / agent prompt. */
export function clipExcerpt(s: string, max = 1500): string {
  return s.length <= max ? s : `…${s.slice(s.length - max)}`;
}

/** The audit row to insert for an eviction. */
export function evictionRecord(
  head: string,
  failures: readonly MergeGroupFailure[],
  attribution: Attribution,
  decision: EvictionDecision,
  group?: string,
): EvictionRecord {
  return {
    ...(group !== undefined && group !== "" ? { group } : {}),
    head,
    checks: failures.map((f) => f.name),
    attribution,
    decision,
    excerpt: clipExcerpt(failures.map((f) => (f.excerpt === "" ? "" : `[${f.name}]\n${f.excerpt}`)).filter((s) => s !== "").join("\n\n")),
  };
}

/** Pure: the newest skew/cap decision for `head` not yet consumed by a routing marker, or null. */
export function pendingSkewRoute(rows: readonly AuditRow[], head: string | null): EvictionRecord | null {
  if (head === null || head === "") return null;
  // A person's dequeue stays in force across head changes AND later check-failure records until a
  // routing marker consumes it (issue #1465): a push, or a stale classifier appending a `transient`
  // record after it, must never silently re-queue behind them. So scan the WHOLE unconsumed window
  // for a manual decision first; only then does the newest check-failure record decide.
  let newest: EvictionRecord | null = null;
  for (const rec of unconsumedRecords(rows)) {
    if (rec.decision === "innocent") continue;
    if (rec.decision === "manual") return rec;
    newest ??= rec;
  }
  if (newest === null || newest.head !== head) return null; // head changed since: the skew no longer applies
  return ROUTED_DECISIONS.has(newest.decision) ? newest : null;
}

/** Pure: has the eviction of merge group `group` already been recorded (a retried classification of
 *  the same queue drop must not append a second counted eviction)? */
export function evictionAlreadyRecorded(rows: readonly AuditRow[], group: string): EvictionRecord | null {
  if (group === "") return null;
  const ids = new Set([group]);
  for (const r of rows) {
    if (r.outcome !== MERGE_GROUP_ALIAS_OUTCOME) continue;
    const a = parseAlias(r.detail);
    if (a !== null && a.ref === group) ids.add(a.group);
  }
  // Newest first: a promoted decision (see recordMergeGroupEvictionLocked) supersedes the original.
  for (const r of byIdDesc(rows)) {
    if (r.outcome !== MERGE_GROUP_FAILED_OUTCOME) continue;
    const rec = parseEvictionRecord(r.detail);
    if (rec !== null && ((rec.group !== undefined && ids.has(rec.group)) || (rec.ref !== undefined && ids.has(rec.ref)))) return rec;
  }
  return null;
}

function parseAlias(detail: unknown): { group: string; ref: string } | null {
  if (typeof detail !== "string") return null;
  try {
    const j: unknown = JSON.parse(detail);
    if (typeof j !== "object" || j === null) return null;
    const o = new Map(Object.entries(j));
    const group = o.get("group");
    const ref = o.get("ref");
    return typeof group === "string" && group !== "" && typeof ref === "string" && ref !== "" ? { group, ref } : null;
  } catch {
    return null;
  }
}

/** The ONE audit-aware override shared by the poller and the mergeable-wait timer probe: a CLEAN
 *  head with a pending skew/cap decision is surfaced as `blocked` with the fix brief, never `ready`. */
export function skewRouteOverride(
  rows: readonly AuditRow[],
  head: string | null,
  base: string,
): { route: EvictionRecord; failingChecks: number; failingChecksList: string } | null {
  const route = pendingSkewRoute(rows, head);
  if (route === null) return null;
  return { route, failingChecks: Math.max(1, route.checks.length), failingChecksList: skewFixBrief(route, base) };
}

/** The routing-marker audit row that consumes a decision — insert only AFTER a confirmed handoff. */
export function routedRow(head: string | null, route: EvictionRecord, jobKey?: string): { outcome: string; method: string; detail: string } {
  const job = jobKey ? `${routedJobTag(jobKey)} ` : "";
  const consumed = route.group !== undefined && !route.group.includes("]") ? `[group ${route.group}] ` : "";
  const record = route.auditId !== undefined && Number.isInteger(route.auditId) ? `[record ${route.auditId}] ` : "";
  return { outcome: MERGE_GROUP_ROUTED_OUTCOME, method: "queue", detail: `${job}${consumed}${record}[head ${head}] ${route.decision}: ${route.checks.join(", ")}` };
}

function routedJobTag(jobKey: string): string {
  return `[job ${jobKey}]`;
}

/** Pure: the skew override for a job that may be a RETRY. A routing marker written by this same job
 *  (keyed by `jobKey`) consumed the decision before the engine confirmed completion; a retry must
 *  replay that decision (blocked → fix-ci), not see it consumed and return `ready` (re-enqueueing
 *  the unchanged head). `alreadyRouted` tells the caller not to write a second marker. */
export function replayableSkewRoute(
  rows: readonly AuditRow[],
  head: string | null,
  base: string,
  jobKey: string,
): (ReturnType<typeof skewRouteOverride> & { alreadyRouted: boolean }) | null {
  const jobTag = routedJobTag(jobKey);
  // The NEWEST marker this job wrote: a retry may have routed a later decision (e.g. a manual removal).
  const mine = byIdDesc(rows).find((r) => r.outcome === MERGE_GROUP_ROUTED_OUTCOME && typeof r.detail === "string" && r.detail.startsWith(`${jobTag} `));
  if (mine === undefined) {
    const o = skewRouteOverride(rows, head, base);
    return o === null ? null : { ...o, alreadyRouted: false };
  }
  // The marker consumed ONE decision (its `[group …]` tag). A decision still pending now that the
  // marker did NOT consume (e.g. a person's removal recorded before it) is new — not a replay.
  const tag = typeof mine.detail === "string" ? GROUP_TAG.exec(mine.detail)?.[1] : undefined;
  const now = skewRouteOverride(rows, head, base);
  const recordTag = typeof mine.detail === "string" ? RECORD_TAG.exec(mine.detail)?.[1] : undefined;
  // The EXACT record the marker consumed (when bound): a record appended between the job's read and
  // its marker write must never be mistaken for the decision this job routed.
  const consumedRow = recordTag === undefined ? undefined : rows.find((r) => r.outcome === MERGE_GROUP_FAILED_OUTCOME && Number(r.id) === Number(recordTag));
  const consumedRec = consumedRow === undefined ? null : parseEvictionRecord(consumedRow.detail);
  const replay = (() => {
    if (consumedRec !== null) {
      if (consumedRec.decision !== "manual" && consumedRec.head !== head) return null;
      const route: EvictionRecord = { ...consumedRec, auditId: Number(recordTag) };
      return { route, failingChecks: Math.max(1, route.checks.length), failingChecksList: skewFixBrief(route, base), alreadyRouted: true };
    }
    const before = rows.filter((r) => Number(r.id ?? 0) < Number(mine.id ?? 0));
    const o = skewRouteOverride(before, head, base);
    return o === null ? null : { ...o, alreadyRouted: true };
  })();
  let fresh = false;
  if (now !== null && recordTag !== undefined && now.route.auditId !== undefined) fresh = now.route.auditId !== Number(recordTag);
  else if (now !== null && tag !== undefined) fresh = now.route.group !== tag && now.route.ref !== tag;
  if (fresh && now !== null) {
    // A person's removal this job already routed stays in force on a retry: only ANOTHER manual
    // removal supersedes it, never a check-failure record a concurrent classifier appended.
    if (replay?.route.decision === "manual" && now.route.decision !== "manual") return replay;
    return { ...now, alreadyRouted: false };
  }
  return replay;
}

/** The `failingChecksList` handed to the fix-ci agent (and quoted by the escalation question). */
export function skewFixBrief(rec: EvictionRecord, base: string): string {
  if (rec.decision === "manual") {
    return `A person removed this PR from the merge queue${rec.excerpt !== "" ? ` (${rec.excerpt})` : ""}. The merge loop does not re-queue a PR a person dequeued. Re-queue it yourself, or reply to retry once it may land.`;
  }
  if (rec.decision === "unmet-condition") {
    return `The merge queue dropped this PR because a queue condition is not met: ${rec.checks.map((c) => `\`${c}\``).join(", ") || "(the queue did not name it)"}. Nobody removed it, and the merge loop cannot meet this condition itself. Meet the condition (or change the queue rule), then reply to retry.`;
  }
  const why =
    rec.decision === "skew"
      ? "failed on the merge queue's merge_group commit on two consecutive enqueues while this PR's own head is green — a skew against the base branch"
      : rec.decision === "own-failure"
        ? "failed on the merge queue's merge_group commit, and the failure is this PR's own (the check also fails on its head, or the log names its changed files)"
        : "evicted from the merge queue repeatedly without a fix round, exhausting the merge retry budget";
  const lines = [
    `${rec.checks.join(", ") || "merge group"} — ${why}.`,
    `Merge or rebase the latest \`${base}\` into this branch, reproduce the failure on the merged tree, and fix it (e.g. renumber a migration whose prefix \`${base}\` now also uses).`,
  ];
  if (rec.excerpt !== "") lines.push(`Merge-group log excerpt:\n${rec.excerpt}`);
  return lines.join("\n");
}

/** Pure: the /status wait reason for a queued / re-arming PR from its merge audit rows. */
export function mergeGroupWaitReason(rows: readonly AuditRow[], head: string | null = null): string | null {
  for (const rec of unconsumedRecords(rows)) {
    if (head !== null && rec.head !== head) return null;
    const checks = rec.checks.join(",") || "?";
    if (rec.decision === "skew") return `merge_group_skew(${checks})`;
    if (rec.decision === "cap") return `merge_group_evicted_cap(${checks})`;
    if (rec.decision === "innocent") return `merge_group_batchmate_failed(${checks})`;
    if (rec.decision === "own-failure") return `merge_group_own_failure(${checks})`;
    if (rec.decision === "manual") return "merge_queue_removed_manually";
    if (rec.decision === "condition-wait" || rec.decision === "unmet-condition") return `merge_queue_condition_unmet(${checks})`;
    return `merge_group_failed(${checks})`;
  }
  return null;
}

/** Ports for {@link recordMergeGroupEviction} (injected so the orchestration is unit-testable). */
export interface EvictionPorts {
  /** Serialisation key (one per PR): every classifier of this PR's evictions — the poller and the
   *  landed probe — runs its audit read → insert critical section under it, so two concurrent passes
   *  can never both classify one merge group from a pre-insert snapshot and double-count it. */
  lockKey: string;
  /** The PR's `merges` audit rows. */
  readRows(): Promise<AuditRow[]>;
  /** The failing merge-group checks since `since` (null: unreadable / none found). */
  /** `complete: false` = some run/job of the group is still active (absent = complete). */
  fetchFailures(since: string | null): Promise<{ failures: MergeGroupFailure[]; group: string; complete?: boolean } | null>;
  /** This PR's changed files (null: unreadable). */
  prFiles(): Promise<string[] | null>;
  /** The PR head's failing check names when the PR read could not enumerate them (token transport:
   *  `failingChecks < 0`). Null / absent / throwing: unknown — never treated as a green head. */
  headFailingChecks?(head: string): Promise<string[] | null>;
  /** Changed files of the other in-flight PRs of the repo (possible batch-mates). */
  otherPrFiles(): Promise<string[][]>;
  /** Optional (#1472): run `checks` on this PR's head merged with the current base ALONE (the
   *  trial-merge result vocabulary of `app/trialMerge.ts`); null when it could not be run. Consulted
   *  only for an `unattributed` failure in a group that had batch-mates. Each check carries the
   *  failing workflow (matching evidence must come from it); `head` is the head the eviction is
   *  recorded against — a runner seeing a different PR head must answer null (no verdict). */
  trialMergeAlone?(checks: readonly TrialCheck[], head: string): Promise<TrialMergeResult | null>;
  /** Issue #2006: the queue itself already ran the trial merge (Mergify re-tested this PR alone on the
   *  base and it failed), so its result is used as-is: the failure is ours, never a batch-mate's. */
  failedAlone?: boolean;
  /** Append an audit row. */
  insert(row: { outcome: string; method: string; detail: string }): Promise<void>;
}

/** Classify and record ONE merge-queue eviction of a non-conflicting PR. Returns the decision, or
 *  null when no merge-group failure could be read (nothing recorded: the eviction re-arms as before). */
export function recordMergeGroupEviction(
  ports: EvictionPorts,
  st: { headRefOid: string | null; failingCheckNames: readonly string[]; failingChecks?: number },
  since: string | null,
  cap: number = EVICTION_CYCLE_CAP,
  removalGroup: string | null = null,
): Promise<EvictionResult> {
  return withEvictionLock(ports.lockKey, () => recordMergeGroupEvictionLocked(ports, st, since, cap, removalGroup));
}

/** A classified eviction. `fresh` is false when the same queue drop was already recorded (a retried
 *  classification) — side effects such as a PR comment must only fire on a fresh one. */
export interface EvictionOutcome {
  decision: EvictionDecision;
  record: EvictionRecord;
  fresh: boolean;
  failures: readonly MergeGroupFailure[];
}

/** Record a PERSON's removal of the PR from the merge queue (issue #1465) as a `manual` decision, so
 *  the waiting_merge pass escalates instead of re-queueing. Idempotent per removal event. */
export function recordManualRemoval(
  ports: Pick<EvictionPorts, "lockKey" | "readRows" | "insert"> & {
    /** PR #1925 review: re-checked on the in-lock ledger read — true when the removal is NOT a
     *  person's (e.g. the app's own dependency withdrawal recorded meanwhile): nothing is recorded. */
    vetoed?(rows: AuditRow[]): boolean;
  },
  head: string | null,
  removal: { createdAt: string; actorLogin: string; reason: string },
): Promise<EvictionOutcome | typeof MANUAL_REMOVAL_VETOED | null> {
  return withEvictionLock(ports.lockKey, async () => {
    if (head === null || head === "") return null;
    // PR #2059 review: the read → decide → write runs while holding the process-wide queue, so the
    // insert can never join (and vanish with) another handler's suspended `serialTx` transaction.
    return serialSection(async () => {
    const group = `removal:${removal.createdAt}`;
    const rows = await ports.readRows();
    if (ports.vetoed?.(rows) === true) return MANUAL_REMOVAL_VETOED;
    const seen = evictionAlreadyRecorded(rows, group);
    if (seen !== null) return { decision: seen.decision, record: seen, fresh: false, failures: [] };
    const who = removal.actorLogin !== "" ? `removed by @${removal.actorLogin}` : "removed manually";
    const record: EvictionRecord = {
      group,
      head,
      checks: [],
      attribution: "unattributed",
      decision: "manual",
      excerpt: removal.reason !== "" ? `${who}, reason: ${removal.reason}` : who,
    };
    await ports.insert({ outcome: MERGE_GROUP_FAILED_OUTCOME, method: "queue", detail: JSON.stringify(record) });
    return { decision: "manual", record, fresh: true, failures: [] };
    });
  });
}

/** Pure: does the mergeable gate itself wait for (or remedy) this queue condition? Its `ready` verdict
 *  already rules out a draft and pending or failing required checks; it knows nothing of labels etc. */
function gateWatches(condition: string): boolean {
  return /^-?(?:draft$|#?check-)/.test(condition);
}

/** Record that the queue dropped the PR because `conditions` of its own are unmet (issue #2058):
 *  `condition-wait` when the mergeable gate waits for all of them, else `unmet-condition`. A second drop
 *  of the same head is always `unmet-condition`, so waiting can never re-queue it forever. Idempotent
 *  per removal event; `vetoed` as in {@link recordManualRemoval}. */
export function recordUnmetCondition(
  ports: Parameters<typeof recordManualRemoval>[0],
  head: string | null,
  removal: { createdAt: string },
  conditions: readonly string[],
): Promise<EvictionOutcome | typeof MANUAL_REMOVAL_VETOED | null> {
  return withEvictionLock(ports.lockKey, async () => {
    if (head === null || head === "") return null;
    return serialSection(async () => {
    const group = `removal:${removal.createdAt}`;
    const rows = await ports.readRows();
    if (ports.vetoed?.(rows) === true) return MANUAL_REMOVAL_VETOED;
    const seen = evictionAlreadyRecorded(rows, group);
    if (seen !== null) return { decision: seen.decision, record: seen, fresh: false, failures: [] };
    // The FULL same-head history, never just the unconsumed window: an intervening routed decision
    // (a fix round with no push) must not grant this head a second automatic re-queue (PR #2059 review).
    const repeated = rows.some((row) => {
      if (row.outcome !== MERGE_GROUP_FAILED_OUTCOME) return false;
      const rec = parseEvictionRecord(row.detail);
      return rec !== null && rec.decision === "condition-wait" && rec.head === head;
    });
    const decision = !repeated && conditions.length > 0 && conditions.every(gateWatches) ? "condition-wait" : "unmet-condition";
    const record: EvictionRecord = { group, head, checks: [...conditions], attribution: "unattributed", decision, excerpt: "" };
    await ports.insert({ outcome: MERGE_GROUP_FAILED_OUTCOME, method: "queue", detail: JSON.stringify(record) });
    return { decision, record, fresh: true, failures: [] };
    });
  });
}

/** {@link recordManualRemoval}'s answer when its in-lock veto fired: nothing was recorded. */
export const MANUAL_REMOVAL_VETOED: { readonly vetoed: true } = Object.freeze({ vetoed: true });
export function isManualRemovalVetoed(o: unknown): o is typeof MANUAL_REMOVAL_VETOED {
  return o === MANUAL_REMOVAL_VETOED;
}

/** Withdraw a PR from the landing queue and audit the withdrawal as ONE critical section under the
 *  per-PR eviction lock (PR #1925 review). Holding the lock only around the audit write leaves a
 *  window — GitHub has applied the dequeue but its response (and so our withdrawal row) is still in
 *  flight — in which a concurrent landed-probe classifier sees the absence with no withdrawal row and
 *  records the app's own dequeue as a person's `manual` removal. `record` runs only when `evict`
 *  reports the entry removed; the eviction outcome is returned either way. */
export function evictAndRecordUnderLock<E extends { kind: string }>(key: string, evict: () => Promise<E>, record: (eviction: E) => Promise<void>): Promise<E> {
  return withEvictionLock(key, async () => {
    const eviction = await evict();
    if (eviction.kind === "removed") await record(eviction);
    return eviction;
  });
}

/** Issue #1433 review: the group behind this drop is still running and its attribution is not final.
 *  Callers defer the re-arm (the PR stays put) so the next pass re-reads the SAME, finished group. */
export const MERGE_GROUP_PENDING: { readonly pending: true } = Object.freeze({ pending: true });
/** A recorder's result: a classified eviction, the deferred-pending sentinel, or null (nothing readable). */
export type EvictionResult = EvictionOutcome | typeof MERGE_GROUP_PENDING | null;
/** Type guard: the classification is the deferred-pending sentinel. */
export function isMergeGroupPending(o: unknown): o is typeof MERGE_GROUP_PENDING {
  return o === MERGE_GROUP_PENDING;
}

const evictionChains = new Map<string, Promise<unknown>>();
/** In-process keyed serializer (the poller and the landed-probe worker share this one Node process). */
function withEvictionLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = evictionChains.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  evictionChains.set(key, tail);
  void tail.then(() => {
    if (evictionChains.get(key) === tail) evictionChains.delete(key);
  });
  return run;
}

async function recordMergeGroupEvictionLocked(
  ports: EvictionPorts,
  st: { headRefOid: string | null; failingCheckNames: readonly string[]; failingChecks?: number },
  since: string | null,
  cap: number,
  removalGroup: string | null,
): Promise<EvictionResult> {
  const head = st.headRefOid;
  if (head === null || head === "") return null;
  const confirmed = removalGroup !== null && removalGroup !== "" ? removalGroup : null;
  // A CONFIRMED check-failure removal (`confirmed`, keyed by the timeline event) is recorded and
  // counted toward the retry cap even when no failed job is readable — including when the diagnostic
  // read REJECTS (API error / timeout) — otherwise an unreadable run would re-queue without limit
  // (issue #1465 review). Its identity is the removal event regardless of evidence availability, so a
  // later readable lookup of the same removal never counts it twice.
  let read: { failures: MergeGroupFailure[]; group: string; complete?: boolean } | null;
  try {
    read = await ports.fetchFailures(since);
  } catch (e) {
    if (confirmed === null) throw e;
    read = null;
  }
  const evidence = read !== null && read.failures.length > 0 ? read : null;
  if (evidence === null && confirmed === null) return null;
  const failures: readonly MergeGroupFailure[] = evidence?.failures ?? [{ name: EVIDENCE_FREE_CHECK, excerpt: "" }];
  const group = confirmed ?? evidence?.group ?? "";
  const ref = read !== null && read.group !== "" && read.group !== group ? read.group : undefined;
  const got = { failures, group };
  const rows = await ports.readRows();
  // Idempotent per enqueue: a retried pass over the same queue drop re-reports, never re-counts.
  // A merge-group ref only reconciles observations of the SAME enqueue: two distinct confirmed
  // removals (different timeline events) can share a ref, and each must count (issue #1465 review).
  const byRef = ref !== undefined ? evictionAlreadyRecorded(rows, ref) : null;
  const seen = evictionAlreadyRecorded(rows, group) ?? (byRef !== null && (confirmed === null || !hasConfirmedRemovalIdentity(rows, byRef)) ? byRef : null);
  if (seen !== null) {
    // Persist every identity of this removal learned now (e.g. the readable merge-group ref on a
    // replay of a removal first recorded without one), so a later read exposing ONLY that alias
    // still deduplicates instead of counting the same removal twice (issue #1465 review).
    const canonical = seen.group;
    if (canonical !== undefined) {
      const known = new Set([canonical, ...(seen.ref !== undefined ? [seen.ref] : [])]);
      for (const r of rows) {
        const a = r.outcome === MERGE_GROUP_ALIAS_OUTCOME ? parseAlias(r.detail) : null;
        if (a !== null && a.group === canonical) known.add(a.ref);
      }
      for (const id of [group, ref]) {
        if (id === undefined || id === "" || known.has(id)) continue;
        known.add(id);
        await ports.insert({ outcome: MERGE_GROUP_ALIAS_OUTCOME, method: "queue", detail: JSON.stringify({ group: canonical, ref: id }) });
      }
    }
    // A decision first made WITHOUT evidence (unreadable run) is re-evaluated once evidence is
    // readable: a now-attributable own failure is promoted (same removal identity, so it is never
    // counted twice), instead of a replay re-queueing it (issue #1465 review).
    if (evidence !== null && canPromote(seen, head)) {
      const promoted = await evaluateEviction(ports, st, head, rows, got.failures, cap);
      if (promoted.decision === "own-failure") {
        const record: EvictionRecord = { ...evictionRecord(head, got.failures, promoted.attribution, "own-failure", seen.group ?? group), ...(seen.ref !== undefined ? { ref: seen.ref } : ref !== undefined ? { ref } : {}) };
        await ports.insert({ outcome: MERGE_GROUP_FAILED_OUTCOME, method: "queue", detail: JSON.stringify(record) });
        return { decision: "own-failure", record, fresh: true, failures: got.failures };
      }
    }
    return { decision: seen.decision, record: seen, fresh: false, failures: got.failures };
  }
  const { decision, attribution } = await evaluateEviction(ports, st, head, rows, got.failures, cap);
  // Incomplete group (issue #1433 review): a still-running sibling may yet fail in this PR's files.
  // Only a `culprit` attribution or a confirmed `own-failure` decision is final now; anything else stays provisional — record nothing, so
  // a later pass re-reads the finished group (the ledger is keyed per group, so no double count).
  // Return the distinct PENDING sentinel (not null): callers must DEFER the re-arm, since a re-enqueue
  // moves the enqueue timestamp past this group and its eventual failure would go uncounted.
  if (evidence !== null && evidence.complete === false && attribution !== "culprit" && decision !== "own-failure") return MERGE_GROUP_PENDING;
  const record: EvictionRecord = { ...evictionRecord(head, got.failures, attribution, decision, got.group), ...(ref !== undefined ? { ref } : {}) };
  await ports.insert({ outcome: MERGE_GROUP_FAILED_OUTCOME, method: "queue", detail: JSON.stringify(record) });
  return { decision, record, fresh: true, failures: got.failures };
}

/** A confirmed removal's identity (keyed by its timeline event), as opposed to a merge-group ref. */
function isConfirmedRemovalId(id: string | undefined): boolean {
  return id?.startsWith("removal:") === true;
}

/** Does this record already carry a confirmed-removal identity — as its own group, or as a learned
 *  alias? A ref-only record (recorded before its timeline event) that has since learned removal X
 *  must never absorb a DISTINCT removal Y sharing the same merge-group ref (issue #1465 review). */
function hasConfirmedRemovalIdentity(rows: readonly AuditRow[], rec: EvictionRecord): boolean {
  if (isConfirmedRemovalId(rec.group)) return true;
  const ids = new Set([rec.group, rec.ref].filter((id): id is string => id !== undefined && id !== ""));
  for (const r of rows) {
    if (r.outcome !== MERGE_GROUP_ALIAS_OUTCOME) continue;
    const a = parseAlias(r.detail);
    if (a !== null && ids.has(a.group) && isConfirmedRemovalId(a.ref)) return true;
  }
  return false;
}

/** May a recorded non-final decision be re-evaluated against newly read evidence?
 *  Only against the SAME head it was recorded for (issue #1886): evidence recovered for head A never
 *  promotes against a later head B. No aggregate-evidence gate (PR #1925 review): a recovered per-job
 *  log, or a name-only failure matching the head's own failing checks, can each overturn a transient
 *  decision; the re-evaluation only ever promotes to `own-failure` (same removal identity, counted once). */
function canPromote(rec: EvictionRecord, head: string): boolean {
  if (rec.decision === "own-failure" || rec.decision === "manual") return false;
  return rec.head === head;
}

/** Attribute and decide one eviction (the ONE evaluation shared by a fresh record and a promotion). */
async function evaluateEviction(
  ports: EvictionPorts,
  st: { failingCheckNames: readonly string[]; failingChecks?: number },
  head: string,
  rows: readonly AuditRow[],
  failures: readonly MergeGroupFailure[],
  cap: number,
): Promise<{ decision: EvictionDecision; attribution: Attribution }> {
  // A failed attribution lookup (transport error, paging cap) is UNKNOWN attribution — it must never
  // abort recording a confirmed removal, or the retry budget is never spent (issue #1465 review).
  const prFiles = (await ports.prFiles().catch(() => null)) ?? [];
  const otherPrFiles = prFiles.length > 0 ? await ports.otherPrFiles().catch(() => []) : [];
  let attribution = attributeFailure({ failures, prFiles, otherPrFiles });
  // #1472: a trial merge of this PR alone with the base disambiguates an unattributed shared-group failure.
  const real = failures.filter((f) => f.name !== EVIDENCE_FREE_CHECK);
  if (ports.failedAlone === true && real.length > 0) {
    attribution = disambiguateByTrialMerge("unattributed", "suite-failed");
  } else if (attribution === "unattributed" && otherPrFiles.length > 0 && real.length > 0 && ports.trialMergeAlone !== undefined) {
    const trial = await ports.trialMergeAlone(
      real.map((f) => ({ name: f.name, workflowId: f.workflowId ?? null })),
      head,
    ).catch(() => null);
    attribution = disambiguateByTrialMerge(attribution, trial);
  }
  // The head's own check results: a transport that could not enumerate them (`failingChecks < 0`)
  // is asked directly; still unknown → not green (no skew) and no own-failure evidence.
  let ownFailing: readonly string[] = st.failingCheckNames;
  let headGreen = st.failingCheckNames.length === 0;
  if ((st.failingChecks ?? 0) < 0) {
    const read = ports.headFailingChecks === undefined ? null : await ports.headFailingChecks(head).catch(() => null);
    ownFailing = read ?? [];
    headGreen = read !== null && read.length === 0;
  }
  return { decision: decideEviction(rows, { head, headGreen, failures, attribution, ownFailing }, cap), attribution };
}
