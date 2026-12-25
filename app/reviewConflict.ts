// nano-workforce — conflict-resolution rounds started from the review wait (issue #2014).
//
// Copilot does not review a PR that conflicts with its base, so a PR that turns conflicted while its
// convergence loop is parked on `waiting_review` would idle until the review-wait timeout. The review
// pass (`pollReviewWait`, `app/reviewStage.ts`) calls {@link maybeStartConflictRound} when no fresh
// review is waiting: on a CONFIRMED conflict (`mergeStateStatus` DIRTY — an unknown or still-computing
// state is not a conflict) it releases the wait into a review round whose prompt carries a conflict
// brief, so the round's agent resolves the conflict with the repo's conflict strategy (issue #1537) and
// pushes. The review is then requested as normal on the resolved head.
//
// At most one conflict round per head, and at most {@link CONFLICT_ROUNDS_CAP} rounds before a human is
// asked: a head that already had its round and is still conflicted, or a PR past the cap, is escalated
// once, naming the conflicted files.
//
// The release is the same fenced compare-and-set the review consume uses (status, owner, review cursor
// and wait key), so a review landing at the same moment wins or loses atomically — the review is never
// lost (its cursor is not advanced here) and only one round ever starts on the branch.

import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { makeDefaultReadHead } from "./currentHead.ts";
import { fetchBranchHead, fetchPrHead, fetchPrState } from "./github.ts";
import { conflictingFilesAgainstBase } from "./mergeTreeCheck.ts";
import type { PullRequest } from "./prSubmit.ts";
import { READINESS_READY_MESSAGE } from "./readiness.ts";
import { clearReadinessWait, WAIT_KEY_HELD_SQL } from "./readinessWait.ts";
import { serialTx } from "./serialTx.ts";
import { now } from "./serviceConfig.ts";

/** Conflict rounds started from the review wait before a human is asked. */
export const CONFLICT_ROUNDS_CAP = 3;

/** GitHub reads {@link maybeStartConflictRound} needs — injectable so tests never touch the network. */
export interface ReviewConflictOps {
  /** The merge-state read: `conflicted` is `true` only for a confirmed conflict (DIRTY), and `headSha`
   * is the head THAT verdict was computed for. `null` when unreadable. */
  conflicted(repo: string, number: number): Promise<{ conflicted: boolean; headSha: string | null } | null>;
  /** The canonical current head (the branch ref, atomic with a push — `app/currentHead.ts`) and base. */
  head(repo: string, number: number): Promise<{ headSha: string | null; baseRef: string | null } | null>;
  /** The files conflicting with the base; `null` when they could not be computed. */
  files(repo: string, number: number, baseRef: string, headSha: string): Promise<string[] | null>;
}

const readCanonicalHead = makeDefaultReadHead({ fetchPrHead, fetchBranchHead });

export function defaultReviewConflictOps(token: string): ReviewConflictOps {
  return {
    conflicted: async (repo, n) => {
      const st = await fetchPrState(repo, n, token, { fresh: true });
      return st === null ? null : { conflicted: isConfirmedConflict(st.mergeStateStatus), headSha: st.headRefOid ?? null };
    },
    head: async (repo, n) => {
      const h = await fetchPrHead(repo, n, token, { timeoutMs: 60_000 });
      if (h === null) return null;
      return { headSha: await readCanonicalHead(repo, n, token), baseRef: h.baseRef };
    },
    files: (repo, n, base, sha) => conflictingFilesAgainstBase(repo, n, base, sha, token),
  };
}

/** A confirmed conflict: GitHub's `DIRTY` merge state. `UNKNOWN` (still computing) is not one. */
export function isConfirmedConflict(mergeStateStatus: string | null | undefined): boolean {
  return /^dirty$/i.test(mergeStateStatus ?? "");
}

/** What was already done for one head: a conflict round ran on it, or it was escalated. */
export type HeadDisposition = "round" | "escalated" | null;

export type ConflictDecision = "none" | "round" | "escalate";

/** Pure: what to do about a confirmed conflict on a head, given that head's own disposition and the
 * PR's conflict-round count since its last escalation. */
export function decideConflictAction(handled: HeadDisposition, rounds: number, cap: number = CONFLICT_ROUNDS_CAP): ConflictDecision {
  if (handled === "escalated") return "none"; // this head was already handed to a human
  if (handled === "round") return "escalate"; // its round ran and the head is still conflicted
  if (rounds >= cap) return "escalate";
  return "round";
}

/** The prompt brief a conflict round carries (prepended to the review round's `appendPrompt`). */
export function renderConflictBrief(head: string, files: readonly string[] | null): string {
  const list = files && files.length > 0 ? `\n\nConflicted files:\n${files.map((f) => `- \`${f}\``).join("\n")}` : "";
  return (
    "\n\n---\n\n## This PR conflicts with its base branch\n\n" +
    `GitHub reports the PR head \`${head.slice(0, 7)}\` as conflicting with its base, so no review can run on it. ` +
    "This round's first job is to resolve that conflict, using the conflict strategy section of this prompt, " +
    "then address any open review feedback, and push everything in ONE push. The review is requested again on the resolved head." +
    list +
    "\n"
  );
}

/** The escalation question for a conflict the automated rounds did not resolve. */
export function renderConflictEscalation(head: string, rounds: number, files: readonly string[] | null): string {
  const named = files === null ? " The conflicted files could not be computed." : files.length === 0 ? "" : ` Conflicted files: ${files.join(", ")}.`;
  return (
    `This PR still conflicts with its base branch at head ${head.slice(0, 7)} after ${rounds} automated conflict-resolution round(s).` +
    named +
    " Resolve the conflict on the branch (merge or rebase the base, per the repository's conflict strategy, and push), then reply to resume the loop."
  );
}

function readRounds(data: DataLayer, prKey: string): number {
  return data.source().db.all<{ rounds: number }>("SELECT rounds FROM review_conflict_rounds WHERE pr_key = ?", [prKey])[0]?.rounds ?? 0;
}

function readDisposition(data: DataLayer, prKey: string, head: string): HeadDisposition {
  const d = data.source().db.all<{ disposition: string }>("SELECT disposition FROM review_conflict_heads WHERE pr_key = ? AND head_sha = ?", [prKey, head])[0]?.disposition;
  return d === "round" || d === "escalated" ? d : null;
}

export type ConflictRoundResult = "none" | "round" | "escalated" | "lost";

/** Start a conflict round (or escalate) for a waiting PR that is confirmed conflicted. Returns `"none"`
 * when nothing applies (no confirmed conflict, unreadable state, head already handled) — the caller
 * then carries on with its ordinary review nudge. `"lost"` = the wait was released by someone else. */
export async function maybeStartConflictRound(
  data: DataLayer,
  engine: EngineClient,
  pr: PullRequest,
  waitKey: string,
  ops: ReviewConflictOps,
  opts: { cap?: number; cancelled?: () => boolean } = {},
): Promise<ConflictRoundResult> {
  const { repo, number, pr_key: prKey } = pr;
  const verdict = await ops.conflicted(repo, number).catch(() => null);
  if (verdict?.conflicted !== true || !verdict.headSha) return "none";
  const h = await ops.head(repo, number).catch(() => null);
  const head = h?.headSha ?? null;
  // The DIRTY verdict must be for the canonical current head: a push that replaced the conflicted head
  // between the reads (or a lagging PR projection) must never record or escalate the new head.
  if (!head || head !== verdict.headSha) return "none";
  const prior = readRounds(data, prKey);
  const priorDisposition = readDisposition(data, prKey, head);
  const decision = decideConflictAction(priorDisposition, prior, opts.cap ?? CONFLICT_ROUNDS_CAP);
  if (decision === "none") return "none";
  const files = h?.baseRef ? await ops.files(repo, number, h.baseRef, head).catch(() => null) : null;
  // A positively clean merge (no conflicted file) contradicts the DIRTY verdict: act on nothing.
  if (files !== null && files.length === 0) return "none";
  if (opts.cancelled?.() === true) return "none";
  const owner = pr.process_key == null ? null : String(pr.process_key);
  const lastId = pr.last_review_id ?? 0;
  const ts = now();
  const rounds = decision === "round" ? prior + 1 : 0;
  const disposition = decision === "round" ? "round" : "escalated";
  const released = await serialTx(data.open(), async (q) => {
    const r = await q.exec(
      `UPDATE pull_requests SET status = 'converging', updated_at = ? WHERE pr_key = ? AND status = 'waiting_review' AND COALESCE(last_review_id, 0) = ? AND ((? IS NULL AND process_key IS NULL) OR CAST(process_key AS TEXT) = ?) AND ${WAIT_KEY_HELD_SQL}`,
      [ts, prKey, lastId, owner, owner, waitKey, waitKey],
    );
    if (r.changed > 0) await writeRecord(q, prKey, rounds, head, disposition, ts);
    return r.changed > 0;
  });
  if (!released) return "lost";
  const variables =
    decision === "round"
      ? { ready: true, detail: `merge conflict on ${head.slice(0, 7)} — conflict round ${rounds}`, baseConflictBrief: renderConflictBrief(head, files), conflictEscalation: null }
      : { ready: true, detail: `merge conflict on ${head.slice(0, 7)} unresolved — escalating`, baseConflictBrief: null, conflictEscalation: renderConflictEscalation(head, prior, files) };
  try {
    await engine.publishMessage({ name: READINESS_READY_MESSAGE, correlationKey: waitKey, variables });
  } catch (err) {
    // The outcome was not delivered: undo the release (only if nothing moved the row since) so the
    // PR stays on review polling and the next pass re-detects the conflict and publishes again.
    await serialTx(data.open(), async (q) => {
      const r = await q.exec(
        `UPDATE pull_requests SET status = 'waiting_review', updated_at = ? WHERE pr_key = ? AND status = 'converging' AND updated_at = ? AND ((? IS NULL AND process_key IS NULL) OR CAST(process_key AS TEXT) = ?) AND ${WAIT_KEY_HELD_SQL}`,
        [now(), prKey, ts, owner, owner, waitKey, waitKey],
      );
      if (r.changed > 0) {
        // Restore the head's earlier disposition (e.g. a completed `round` the escalation overwrote);
        // only a record this pass newly inserted is deleted.
        if (priorDisposition === null) await q.exec("DELETE FROM review_conflict_heads WHERE pr_key = ? AND head_sha = ? AND updated_at = ?", [prKey, head, ts]);
        else await q.exec("UPDATE review_conflict_heads SET disposition = ? WHERE pr_key = ? AND head_sha = ? AND updated_at = ?", [priorDisposition, prKey, head, ts]);
        await q.exec("UPDATE review_conflict_rounds SET rounds = ? WHERE pr_key = ? AND updated_at = ?", [prior, prKey, ts]);
      }
    });
    throw err;
  }
  await clearReadinessWait(data, prKey, waitKey);
  console.log(`[poller] ${prKey}: ${variables.detail}`);
  return decision === "round" ? "round" : "escalated";
}

type Exec = { exec(sql: string, params?: unknown[]): Promise<{ changed: number }> };

async function writeRecord(q: Exec, prKey: string, rounds: number, head: string, disposition: string, ts: string): Promise<void> {
  await q.exec(
    `INSERT INTO review_conflict_rounds (pr_key, rounds, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(pr_key) DO UPDATE SET rounds = excluded.rounds, updated_at = excluded.updated_at`,
    [prKey, rounds, ts],
  );
  await q.exec(
    `INSERT INTO review_conflict_heads (pr_key, head_sha, disposition, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(pr_key, head_sha) DO UPDATE SET disposition = excluded.disposition, updated_at = excluded.updated_at`,
    [prKey, head, disposition, ts],
  );
}
