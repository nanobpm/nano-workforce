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
//   • `innocent`  — the failure is attributed to a batch-mate (its changed files are named in the
//     log, or the failing group belongs to another PR and nothing names ours): re-enqueue, never
//     counted, never escalated.
//   • `transient` — first failure on this head, or a different failure than last time: re-enqueue.
//   • `skew`      — the same check failed on two consecutive counted evictions of an unchanged,
//     green head: route to a fix round (merge main + fix) or, out of budget, escalate.
//   • `cap`       — {@link EVICTION_CYCLE_CAP} counted evictions of one head without a head change:
//     route the same way, so the loop never re-enqueues indefinitely.
// The waiting_merge pass routes a pending `skew`/`cap` decision (one not yet followed by a
// {@link MERGE_GROUP_ROUTED_OUTCOME} row) to the existing `blocked` → fix-ci arm.

/** Audit outcome: a queued PR was evicted after its merge group failed. Detail is JSON {@link EvictionRecord}. */
export const MERGE_GROUP_FAILED_OUTCOME = "merge-group-failed";
/** Audit outcome: a skew/cap decision was routed to the fix arm (consumes the decision). */
export const MERGE_GROUP_ROUTED_OUTCOME = "merge-group-routed";
/** Counted evict→re-enqueue cycles of ONE head after which the loop stops re-enqueueing. */
export const EVICTION_CYCLE_CAP = 3;

export type Attribution = "culprit" | "innocent" | "unattributed";
export type EvictionDecision = "innocent" | "transient" | "skew" | "cap";

export interface MergeGroupFailure {
  /** Failing check / job name in the merge group run. */
  name: string;
  /** A short tail of its log (may be empty when the log was unreadable). */
  excerpt: string;
}

export interface EvictionRecord {
  head: string;
  checks: string[];
  attribution: Attribution;
  decision: EvictionDecision;
  excerpt: string;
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
    if (typeof head !== "string" || !Array.isArray(checks)) return null;
    if (attribution !== "culprit" && attribution !== "innocent" && attribution !== "unattributed") return null;
    if (decision !== "innocent" && decision !== "transient" && decision !== "skew" && decision !== "cap") return null;
    return {
      head,
      checks: checks.filter((c): c is string => typeof c === "string"),
      attribution,
      decision,
      excerpt: typeof excerpt === "string" ? excerpt : "",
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
 *  `culprit` when the logs name one of this PR's changed files; `innocent` when they name a
 *  batch-mate's files instead, or the failing group belongs to another PR and nothing names ours;
 *  else `unattributed` (counted against this PR). */
export function attributeFailure(input: {
  failures: readonly MergeGroupFailure[];
  prFiles: readonly string[];
  otherPrFiles: readonly (readonly string[])[];
  groupOwnedByThisPr: boolean | null;
}): Attribution {
  const text = input.failures.map((f) => `${f.name}\n${f.excerpt}`).join("\n");
  if (namesAnyFile(text, input.prFiles)) return "culprit";
  if (input.otherPrFiles.some((files) => namesAnyFile(text, files))) return "innocent";
  if (input.groupOwnedByThisPr === false) return "innocent";
  return "unattributed";
}

/** Pure: the decision for a NEW eviction given the PR's prior audit rows (any order). */
export function decideEviction(
  rows: readonly AuditRow[],
  current: { head: string; headGreen: boolean; failures: readonly MergeGroupFailure[]; attribution: Attribution },
): EvictionDecision {
  if (current.failures.length === 0) return "transient"; // not a check failure (conflict, manual dequeue, …)
  if (current.attribution === "innocent") return "innocent";
  // Prior COUNTED evictions of this same head, newest first; stop at a routing marker (a fresh budget
  // after a fix round that did not change the head) or a record of a different head.
  const prior: EvictionRecord[] = [];
  for (const r of byIdDesc(rows)) {
    if (r.outcome === MERGE_GROUP_ROUTED_OUTCOME) break;
    if (r.outcome !== MERGE_GROUP_FAILED_OUTCOME) continue;
    const rec = parseEvictionRecord(r.detail);
    if (rec === null) continue;
    if (rec.head !== current.head) break;
    if (rec.decision === "innocent") continue;
    prior.push(rec);
  }
  if (prior.length + 1 >= EVICTION_CYCLE_CAP) return "cap";
  const last = prior[0];
  if (current.headGreen && last !== undefined && current.failures.some((f) => last.checks.includes(f.name))) return "skew";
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
): EvictionRecord {
  return {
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
  /** The PR's `merges` audit rows. */
  readRows(): Promise<AuditRow[]>;
  /** The failing merge-group checks since `since` (null: unreadable / none found). */
  fetchFailures(since: string | null): Promise<{ failures: MergeGroupFailure[]; groupOwnedByThisPr: boolean | null } | null>;
  /** This PR's changed files (null: unreadable). */
  prFiles(): Promise<string[] | null>;
  /** Changed files of the other in-flight PRs of the repo (possible batch-mates). */
  otherPrFiles(): Promise<string[][]>;
  /** Append an audit row. */
  insert(row: { outcome: string; method: string; detail: string }): Promise<void>;
}

/** Classify and record ONE merge-queue eviction of a non-conflicting PR. Returns the decision, or
 *  null when no merge-group failure could be read (nothing recorded: the eviction re-arms as before). */
export async function recordMergeGroupEviction(
  ports: EvictionPorts,
  st: { headRefOid: string | null; failingCheckNames: readonly string[] },
  since: string | null,
): Promise<{ decision: EvictionDecision; record: EvictionRecord } | null> {
  const head = st.headRefOid;
  if (head === null || head === "") return null;
  const got = await ports.fetchFailures(since);
  if (got === null || got.failures.length === 0) return null;
  const prFiles = (await ports.prFiles()) ?? [];
  const attribution = attributeFailure({
    failures: got.failures,
    prFiles,
    otherPrFiles: prFiles.length > 0 ? await ports.otherPrFiles() : [],
    groupOwnedByThisPr: got.groupOwnedByThisPr,
  });
  const rows = await ports.readRows();
  const headGreen = st.failingCheckNames.length === 0;
  const decision = decideEviction(rows, { head, headGreen, failures: got.failures, attribution });
  const record = evictionRecord(head, got.failures, attribution, decision);
  await ports.insert({ outcome: MERGE_GROUP_FAILED_OUTCOME, method: "queue", detail: JSON.stringify(record) });
  return { decision, record };
}
