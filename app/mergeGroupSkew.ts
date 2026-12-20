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
//     passes — #1472): re-enqueue, not counted toward skew; {@link INNOCENT_CYCLE_CAP} innocent
//     evictions of one head still become `cap`, so a mis-attribution cannot park a PR forever.
//   • `transient` — first failure on this head, or a different failure than last time: re-enqueue.
//   • `skew`      — the same check failed on two consecutive counted evictions of an unchanged,
//     green head: route to a fix round (merge main + fix) or, out of budget, escalate.
//   • `cap`       — {@link EVICTION_CYCLE_CAP} counted evictions of one head without a head change:
//     route the same way, so the loop never re-enqueues indefinitely.
// The waiting_merge pass routes a pending `skew`/`cap` decision (one not yet followed by a
// {@link MERGE_GROUP_ROUTED_OUTCOME} row) to the existing `blocked` → fix-ci arm.

import type { TrialCheck, TrialMergeResult } from "./trialMerge.ts";

/** Audit outcome: a queued PR was evicted after its merge group failed. Detail is JSON {@link EvictionRecord}. */
export const MERGE_GROUP_FAILED_OUTCOME = "merge-group-failed";
/** Audit outcome: a skew/cap decision was routed to the fix arm (consumes the decision). */
export const MERGE_GROUP_ROUTED_OUTCOME = "merge-group-routed";
/** Counted evict→re-enqueue cycles of ONE head after which the loop stops re-enqueueing. */
export const EVICTION_CYCLE_CAP = 3;
/** Innocent evictions of ONE unchanged head after which the decision becomes `cap` anyway (#1472):
 *  a mis-attribution must never park a PR indefinitely. */
export const INNOCENT_CYCLE_CAP = 3;

export type Attribution = "culprit" | "innocent" | "unattributed";
export type EvictionDecision = "innocent" | "transient" | "skew" | "cap";

export interface MergeGroupFailure {
  /** Failing check / job name in the merge group run. */
  name: string;
  /** A short tail of its log (may be empty when the log was unreadable). */
  excerpt: string;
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
}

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
    if (typeof head !== "string" || !Array.isArray(checks)) return null;
    if (attribution !== "culprit" && attribution !== "innocent" && attribution !== "unattributed") return null;
    if (decision !== "innocent" && decision !== "transient" && decision !== "skew" && decision !== "cap") return null;
    return {
      head,
      checks: checks.filter((c): c is string => typeof c === "string"),
      attribution,
      decision,
      excerpt: typeof excerpt === "string" ? excerpt : "",
      ...(typeof group === "string" && group !== "" ? { group } : {}),
    };
  } catch {
    return null;
  }
}

function byIdDesc(rows: readonly AuditRow[]): AuditRow[] {
  return [...rows].sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0));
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
  current: { head: string; headGreen: boolean; failures: readonly MergeGroupFailure[]; attribution: Attribution },
): EvictionDecision {
  if (current.failures.length === 0) return "transient"; // not a check failure (conflict, manual dequeue, …)
  if (current.attribution === "innocent") {
    // Liveness backstop (#1472): repeated innocence of the same head ages out into the fix arm.
    let innocents = 0;
    for (const r of byIdDesc(rows)) {
      if (r.outcome === MERGE_GROUP_ROUTED_OUTCOME) break;
      if (r.outcome !== MERGE_GROUP_FAILED_OUTCOME) continue;
      const rec = parseEvictionRecord(r.detail);
      if (rec === null) continue;
      // Count only the CONSECUTIVE run on this head: any eviction of another head in between resets
      // it, so returning to an earlier SHA after a re-push starts afresh.
      if (rec.head !== current.head) break;
      if (rec.decision === "innocent") innocents++;
    }
    return innocents + 1 >= INNOCENT_CYCLE_CAP ? "cap" : "innocent";
  }
  // Prior COUNTED evictions of this PR, newest first, ACROSS retries and head changes (so re-pushing
  // cannot reset the budget and bypass the cap); only a routing marker (a fix round) starts afresh.
  const prior: EvictionRecord[] = [];
  for (const r of byIdDesc(rows)) {
    if (r.outcome === MERGE_GROUP_ROUTED_OUTCOME) break;
    if (r.outcome !== MERGE_GROUP_FAILED_OUTCOME) continue;
    const rec = parseEvictionRecord(r.detail);
    if (rec === null) continue;
    if (rec.decision === "innocent") continue;
    prior.push(rec);
  }
  if (prior.length + 1 >= EVICTION_CYCLE_CAP) return "cap";
  const last = prior[0];
  if (current.headGreen && last !== undefined && last.head === current.head && current.failures.some((f) => last.checks.includes(f.name))) return "skew";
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
  for (const r of byIdDesc(rows)) {
    if (r.outcome === MERGE_GROUP_ROUTED_OUTCOME) return null;
    if (r.outcome !== MERGE_GROUP_FAILED_OUTCOME) continue;
    const rec = parseEvictionRecord(r.detail);
    if (rec === null || rec.decision === "innocent") continue;
    if (rec.head !== head) return null; // head changed since: the skew no longer applies
    return rec.decision === "skew" || rec.decision === "cap" ? rec : null;
  }
  return null;
}

/** Pure: has the eviction of merge group `group` already been recorded (a retried classification of
 *  the same queue drop must not append a second counted eviction)? */
export function evictionAlreadyRecorded(rows: readonly AuditRow[], group: string): EvictionRecord | null {
  if (group === "") return null;
  for (const r of rows) {
    if (r.outcome !== MERGE_GROUP_FAILED_OUTCOME) continue;
    const rec = parseEvictionRecord(r.detail);
    if (rec?.group === group) return rec;
  }
  return null;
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
  return { outcome: MERGE_GROUP_ROUTED_OUTCOME, method: "queue", detail: `${job}[head ${head}] ${route.decision}: ${route.checks.join(", ")}` };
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
  const tag = routedJobTag(jobKey);
  const mine = rows.find((r) => r.outcome === MERGE_GROUP_ROUTED_OUTCOME && typeof r.detail === "string" && r.detail.startsWith(`${tag} `));
  if (mine === undefined) {
    const o = skewRouteOverride(rows, head, base);
    return o === null ? null : { ...o, alreadyRouted: false };
  }
  const before = rows.filter((r) => Number(r.id ?? 0) < Number(mine.id ?? 0));
  const o = skewRouteOverride(before, head, base);
  return o === null ? null : { ...o, alreadyRouted: true };
}

/** The `failingChecksList` handed to the fix-ci agent (and quoted by the escalation question). */
export function skewFixBrief(rec: EvictionRecord, base: string): string {
  const why =
    rec.decision === "skew"
      ? "failed on the merge queue's merge_group commit on two consecutive enqueues while this PR's own head is green — a skew against the base branch"
      : `evicted from the merge queue ${EVICTION_CYCLE_CAP} times without a head change`;
  const lines = [
    `${rec.checks.join(", ") || "merge group"} — ${why}.`,
    `Merge or rebase the latest \`${base}\` into this branch, reproduce the failure on the merged tree, and fix it (e.g. renumber a migration whose prefix \`${base}\` now also uses).`,
  ];
  if (rec.excerpt !== "") lines.push(`Merge-group log excerpt:\n${rec.excerpt}`);
  return lines.join("\n");
}

/** Pure: the /status wait reason for a queued / re-arming PR from its merge audit rows. */
export function mergeGroupWaitReason(rows: readonly AuditRow[], head: string | null = null): string | null {
  for (const r of byIdDesc(rows)) {
    if (r.outcome === MERGE_GROUP_ROUTED_OUTCOME) return null;
    if (r.outcome !== MERGE_GROUP_FAILED_OUTCOME) continue;
    const rec = parseEvictionRecord(r.detail);
    if (rec === null) continue;
    if (head !== null && rec.head !== head) return null;
    const checks = rec.checks.join(",") || "?";
    if (rec.decision === "skew") return `merge_group_skew(${checks})`;
    if (rec.decision === "cap") return `merge_group_evicted_cap(${checks})`;
    if (rec.decision === "innocent") return `merge_group_batchmate_failed(${checks})`;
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
  /** Changed files of the other in-flight PRs of the repo (possible batch-mates). */
  otherPrFiles(): Promise<string[][]>;
  /** Optional (#1472): run `checks` on this PR's head merged with the current base ALONE (the
   *  trial-merge result vocabulary of `app/trialMerge.ts`); null when it could not be run. Consulted
   *  only for an `unattributed` failure in a group that had batch-mates. Each check carries the
   *  failing workflow (matching evidence must come from it); `head` is the head the eviction is
   *  recorded against — a runner seeing a different PR head must answer null (no verdict). */
  trialMergeAlone?(checks: readonly TrialCheck[], head: string): Promise<TrialMergeResult | null>;
  /** Append an audit row. */
  insert(row: { outcome: string; method: string; detail: string }): Promise<void>;
}

/** Classify and record ONE merge-queue eviction of a non-conflicting PR. Returns the decision, or
 *  null when no merge-group failure could be read (nothing recorded: the eviction re-arms as before). */
export function recordMergeGroupEviction(
  ports: EvictionPorts,
  st: { headRefOid: string | null; failingCheckNames: readonly string[] },
  since: string | null,
): Promise<EvictionOutcome> {
  return withEvictionLock(ports.lockKey, () => recordMergeGroupEvictionLocked(ports, st, since));
}

/** Issue #1433 review: the group behind this drop is still running and its attribution is not final.
 *  Callers defer the re-arm (the PR stays put) so the next pass re-reads the SAME, finished group. */
export const MERGE_GROUP_PENDING: { readonly pending: true } = Object.freeze({ pending: true });
export type EvictionOutcome = { decision: EvictionDecision; record: EvictionRecord } | typeof MERGE_GROUP_PENDING | null;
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
  st: { headRefOid: string | null; failingCheckNames: readonly string[] },
  since: string | null,
): Promise<EvictionOutcome> {
  const head = st.headRefOid;
  if (head === null || head === "") return null;
  const got = await ports.fetchFailures(since);
  if (got === null || got.failures.length === 0) return null;
  const rows = await ports.readRows();
  // Idempotent per enqueue: a retried pass over the same queue drop re-reports, never re-counts.
  const seen = evictionAlreadyRecorded(rows, got.group);
  if (seen !== null) return { decision: seen.decision, record: seen };
  const prFiles = (await ports.prFiles()) ?? [];
  const otherPrFiles = prFiles.length > 0 ? await ports.otherPrFiles() : [];
  let attribution = attributeFailure({ failures: got.failures, prFiles, otherPrFiles });
  if (attribution === "unattributed" && otherPrFiles.length > 0 && ports.trialMergeAlone !== undefined) {
    const trial = await ports.trialMergeAlone(
      got.failures.map((f) => ({ name: f.name, workflowId: f.workflowId ?? null })),
      head,
    ).catch(() => null);
    attribution = disambiguateByTrialMerge(attribution, trial);
  }
  // Incomplete group (issue #1433 review): a still-running sibling may yet fail in this PR's files.
  // Only a `culprit` attribution is final now; anything else stays provisional — record nothing, so
  // a later pass re-reads the finished group (the ledger is keyed per group, so no double count).
  // Return the distinct PENDING sentinel (not null): callers must DEFER the re-arm, since a re-enqueue
  // moves the enqueue timestamp past this group and its eventual failure would go uncounted.
  if (got.complete === false && attribution !== "culprit") return MERGE_GROUP_PENDING;
  const headGreen = st.failingCheckNames.length === 0;
  const decision = decideEviction(rows, { head, headGreen, failures: got.failures, attribution });
  const record = evictionRecord(head, got.failures, attribution, decision, got.group);
  await ports.insert({ outcome: MERGE_GROUP_FAILED_OUTCOME, method: "queue", detail: JSON.stringify(record) });
  return { decision, record };
}
