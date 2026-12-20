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
export type IssueClosure = { state: "open" } | { state: "closed"; reason: "completed" | "not_planned" | "duplicate" | null } | null;

export interface SplitParentRun {
  feature_key: string;
  repo: string;
  issue_number: number;
  pr_key: string;
  /** Follow-up issue refs collected from the PR (excluding PR references and the parent itself). */
  followUps: string[];
}

export type SplitParentDecision =
  | { kind: "none" }
  | { kind: "close"; comment: string }
  | { kind: "escalate"; reason: "no-followups" | "remainder-lost"; question: string; fingerprint: string };

/** Pure: what to do with one merged run's still-open (or closed) parent. */
export function decideSplitParent(run: SplitParentRun, parent: IssueClosure, followUps: ReadonlyMap<string, IssueClosure>): SplitParentDecision {
  const key = `${run.repo}#${run.issue_number}`;
  if (parent === null || parent.state === "closed") return { kind: "none" };
  if (run.followUps.length === 0) {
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
  const states = run.followUps.map((ref) => ({ ref, c: followUps.get(ref) ?? null }));
  // Fail closed on an unreadable follow-up: decide nothing on a guess, retry next pass.
  if (states.some((s) => s.c === null)) return { kind: "none" };
  const lost = states.filter((s) => s.c?.state === "closed" && (s.c.reason === "not_planned" || s.c.reason === "duplicate"));
  if (lost.length > 0) {
    const refs = lost.map((s) => s.ref).sort();
    return {
      kind: "escalate",
      reason: "remainder-lost",
      fingerprint: `${key}:remainder-lost:${refs.join(",")}`,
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
        `Closing: this issue was delivered in parts — PR ${run.pr_key} and its follow-ups, all now completed:\n\n${list}\n\n<!-- nano-agent -->`,
    };
  }
  return { kind: "none" };
}

/** Re-check cadence per run, and per-pass cap (each row costs GitHub reads). */
export const SPLIT_PARENT_RECHECK_MS = 60 * 60 * 1000;
export const SPLIT_PARENT_MAX_PER_PASS = 10;
const lastChecked = new Map<string, number>();

export interface SplitParentDeps {
  /** Merged feature runs whose PR's follow-up harvest completed, with their collected follow-ups. */
  listRuns: () => Promise<SplitParentRun[]>;
  issueClosure: (repo: string, n: number) => Promise<IssueClosure>;
  closeIssue: (repo: string, n: number) => Promise<void>;
  commentIssue: (repo: string, n: number, body: string) => Promise<void>;
  engine: Pick<EngineClient, "createInstance">;
  /** Durable dedupe of raised operator tasks (keyed on the decision fingerprint). */
  store: { has(fingerprint: string): Promise<boolean>; record(fingerprint: string, processInstanceKey: string, question: string): Promise<void> };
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
  const rows = [...(await deps.listRuns())].sort((a, b) => (checked.get(a.feature_key) ?? -Infinity) - (checked.get(b.feature_key) ?? -Infinity));
  for (const run of rows) {
    if (budget <= 0) break;
    if (!run.repo || !run.issue_number) continue;
    const at = checked.get(run.feature_key);
    if (at !== undefined && now - at < SPLIT_PARENT_RECHECK_MS) continue;
    budget--;
    checked.set(run.feature_key, now);
    try {
      const parent = await deps.issueClosure(run.repo, run.issue_number);
      if (parent === null || parent.state === "closed") continue;
      const fu = new Map<string, IssueClosure>();
      for (const ref of run.followUps) {
        const p = parseIssue(ref);
        fu.set(ref, p ? await deps.issueClosure(p.repo, p.number) : null);
      }
      const d = decideSplitParent(run, parent, fu);
      if (d.kind === "close") {
        // Close FIRST: a failed close never leaves a stray comment; a failed comment after a close is
        // not retried (the parent then reads closed) — the close itself is the settlement.
        await deps.closeIssue(run.repo, run.issue_number);
        await deps.commentIssue(run.repo, run.issue_number, d.comment).catch((e) => log(`split parents: comment on ${run.feature_key} failed: ${String(e)}`));
        out.closed.push(run.feature_key);
      } else if (d.kind === "escalate") {
        // Window-keyed dedupe (the orphan-PR sweep's pattern): a live task (raised this or the previous
        // SLA window) is not duplicated, but one whose SLA expired unanswered is re-armed.
        const keys = orphanWindowKeys(d.fingerprint, now, isoDurationToMs(deps.slaTimeout, "PT24H"));
        if ((await deps.store.has(keys.current)) || (await deps.store.has(keys.previous))) continue;
        const created = await deps.engine.createInstance({
          processDefinitionId: SPLIT_PARENT_PROCESS_ID,
          variables: { question: d.question, escalationAssignee: null, escalationSlaTimeout: deps.slaTimeout, resolution: null, answer: null },
        });
        await deps.store.record(keys.current, String(created.processInstanceKey), d.question);
        out.raised.push(run.feature_key);
      }
    } catch (err) {
      log(`split parents: ${run.feature_key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out;
}

/** The `feature_escalations.feature_key` under which raised fingerprints are recorded (as `job_key`). */
export const SPLIT_PARENT_LEDGER_KEY = "split-parent-settle";

/** The canonical durable store over the append-only `feature_escalations` log (same shape as the
 *  orphan-PR sweep's): a question row keyed on the instance (the Tasks inbox enrichment), plus a
 *  ledger row whose UNIQUE(feature_key, job_key) dedupes the fingerprint. */
export function splitParentStore(table: { findOne(where: Record<string, unknown>): Promise<unknown>; insert(row: Record<string, unknown>): Promise<unknown> }): SplitParentDeps["store"] {
  return {
    has: async (fp) => Boolean(await table.findOne({ feature_key: SPLIT_PARENT_LEDGER_KEY, job_key: fp })),
    record: async (fp, instanceKey, question) => {
      const created_at = new Date().toISOString();
      await table.insert({ feature_key: instanceKey, question, created_at, job_key: null });
      await table.insert({ feature_key: SPLIT_PARENT_LEDGER_KEY, question: instanceKey, created_at, job_key: fp });
    },
  };
}

/** Read the candidate runs: terminal `merged` single-issue runs whose PR's harvest completed. */
export function listMergedSplitRuns(db: { all<T>(sql: string, params?: unknown[]): T[] }): SplitParentRun[] {
  const runs = db.all<{ feature_key: string; repo: string; issue_number: number; pr_key: string }>(
    "SELECT f.feature_key, f.repo, f.issue_number, f.pr_key FROM feature_runs f JOIN followup_harvests h ON h.pr_key = f.pr_key AND h.skipped IS NULL " +
      "WHERE f.status = 'merged' AND f.pr_key IS NOT NULL AND f.pr_key <> '' AND f.issue_number IS NOT NULL",
  );
  return runs.map((r) => {
    const parent = `${r.repo}#${r.issue_number}`.toLowerCase();
    const refs = db
      .all<{ issue_ref: string; reason: string | null }>("SELECT issue_ref, reason FROM followups WHERE pr_key = ? ORDER BY issue_ref", [r.pr_key])
      .filter((f) => !(f.reason ?? "").startsWith("reference is a pull request") && f.issue_ref.toLowerCase() !== parent)
      .map((f) => f.issue_ref);
    return { ...r, followUps: refs };
  });
}
