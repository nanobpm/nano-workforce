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
import { fetchPrHead, fetchPrState } from "./github.ts";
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
  /** `true` only for a confirmed conflict (DIRTY); `false` for clean or UNKNOWN; `null` unreadable. */
  conflicted(repo: string, number: number): Promise<boolean | null>;
  head(repo: string, number: number): Promise<{ headSha: string | null; baseRef: string | null } | null>;
  /** The files conflicting with the base; `null` when they could not be computed. */
  files(repo: string, number: number, baseRef: string, headSha: string): Promise<string[] | null>;
}

export function defaultReviewConflictOps(token: string): ReviewConflictOps {
  return {
    conflicted: async (repo, n) => {
      const st = await fetchPrState(repo, n, token, { fresh: true });
      return st === null ? null : isConfirmedConflict(st.mergeStateStatus);
    },
    head: async (repo, n) => {
      const h = await fetchPrHead(repo, n, token, { timeoutMs: 60_000 });
      return h === null ? null : { headSha: h.headSha, baseRef: h.baseRef };
    },
    files: (repo, n, base, sha) => conflictingFilesAgainstBase(repo, n, base, sha, token),
  };
}

/** A confirmed conflict: GitHub's `DIRTY` merge state. `UNKNOWN` (still computing) is not one. */
export function isConfirmedConflict(mergeStateStatus: string | null | undefined): boolean {
  return /^dirty$/i.test(mergeStateStatus ?? "");
}

export interface ConflictRoundRow {
  round_head: string | null;
  rounds: number;
  escalated_head: string | null;
}

export type ConflictDecision = "none" | "round" | "escalate";

/** Pure: what to do about a confirmed conflict on `head`, given the PR's conflict-round record. */
export function decideConflictAction(row: ConflictRoundRow | null, head: string, cap: number = CONFLICT_ROUNDS_CAP): ConflictDecision {
  if (row?.escalated_head === head) return "none"; // this head was already handed to a human
  if (row?.round_head === head) return "escalate"; // its round ran and the head is still conflicted
  if ((row?.rounds ?? 0) >= cap) return "escalate";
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

function readRow(data: DataLayer, prKey: string): ConflictRoundRow | null {
  return (
    data.source().db.all<ConflictRoundRow>("SELECT round_head, rounds, escalated_head FROM review_conflict_rounds WHERE pr_key = ?", [prKey])[0] ?? null
  );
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
  if ((await ops.conflicted(repo, number).catch(() => null)) !== true) return "none";
  const h = await ops.head(repo, number).catch(() => null);
  const head = h?.headSha ?? null;
  if (!head) return "none";
  const row = readRow(data, prKey);
  const decision = decideConflictAction(row, head, opts.cap ?? CONFLICT_ROUNDS_CAP);
  if (decision === "none") return "none";
  const files = h?.baseRef ? await ops.files(repo, number, h.baseRef, head).catch(() => null) : null;
  if (opts.cancelled?.() === true) return "none";
  const owner = pr.process_key == null ? null : String(pr.process_key);
  const lastId = pr.last_review_id ?? 0;
  const ts = now();
  const rounds = decision === "round" ? (row?.rounds ?? 0) + 1 : 0;
  const released = await serialTx(data.open(), async (q) => {
    const r = await q.exec(
      `UPDATE pull_requests SET status = 'converging', updated_at = ? WHERE pr_key = ? AND status = 'waiting_review' AND COALESCE(last_review_id, 0) = ? AND ((? IS NULL AND process_key IS NULL) OR CAST(process_key AS TEXT) = ?) AND ${WAIT_KEY_HELD_SQL}`,
      [ts, prKey, lastId, owner, owner, waitKey, waitKey],
    );
    if (r.changed > 0) {
      await q.exec(
        `INSERT INTO review_conflict_rounds (pr_key, round_head, rounds, escalated_head, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(pr_key) DO UPDATE SET round_head = excluded.round_head, rounds = excluded.rounds, escalated_head = excluded.escalated_head, updated_at = excluded.updated_at`,
        decision === "round" ? [prKey, head, rounds, null, ts] : [prKey, null, 0, head, ts],
      );
    }
    return r.changed > 0;
  });
  if (!released) return "lost";
  const variables =
    decision === "round"
      ? { ready: true, detail: `merge conflict on ${head.slice(0, 7)} — conflict round ${rounds}`, baseConflictBrief: renderConflictBrief(head, files), conflictEscalation: null }
      : { ready: true, detail: `merge conflict on ${head.slice(0, 7)} unresolved — escalating`, baseConflictBrief: null, conflictEscalation: renderConflictEscalation(head, row?.rounds ?? 0, files) };
  await engine.publishMessage({ name: READINESS_READY_MESSAGE, correlationKey: waitKey, variables });
  await clearReadinessWait(data, prKey, waitKey);
  console.log(`[poller] ${prKey}: ${variables.detail}`);
  return decision === "round" ? "round" : "escalated";
}
