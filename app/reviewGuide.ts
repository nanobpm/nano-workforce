// The per-repo review guide (issue #1948): ONE canonical source of review policy shared by Copilot
// and every nwf reviewer, plus the cap enforcement and round metrics built on it.
//
// The guide is `.github/copilot-instructions.md` in the reviewed repo — Copilot reads it natively, and
// the adversarial-review, closer-look-assess and review-round prompts load it instead of restating the
// policy (derivation over duplication; `app/reviewGuide.test.ts` checks the prompts point at it). The
// template other repos copy lives in docs/review-guide.md.
//
// Cap enforcement: the review-round agent declines a nit over the cap, or a re-raised point already
// resolved/declined, with an in-thread reply carrying `nano-review-guide: <one-line rationale>` and the
// closing disposition marker. Such a decline is the guide's own policy, not a contested finding, so it
// is NOT routed to a human as a dispute, it auto-resolves like a fixed thread, and it does not count as
// a churn finding — it never keeps convergence open.

import { markdownProseLines } from "./operatorFeedback.ts";
import type { ReviewFindingHistory } from "./roundChurn.ts";

/** The guide's path in every reviewed repo. */
export const REVIEW_GUIDE_PATH = ".github/copilot-instructions.md";

/** Maximum style/naming nits a review may raise (and only on the first review); the rest are declined. */
export const NIT_CAP = 5;

/** The marker that STARTS a line of the agent's reply declining a finding under the guide's caps. */
export const REVIEW_GUIDE_DECLINE_MARKER = "nano-review-guide:";

/** True iff `body` declines its thread under the guide: a rendered PROSE line that starts with
 * {@link REVIEW_GUIDE_DECLINE_MARKER} followed by a non-blank rationale. A marker in a quote, code block
 * or HTML comment is an illustration, not a decline (the canonical {@link markdownProseLines} filter). */
export function isReviewGuideDeclineBody(body: string | null | undefined): boolean {
  if (typeof body !== "string") return false;
  return markdownProseLines(body).some((l) => {
    const t = l.trimStart();
    return t.toLowerCase().startsWith(REVIEW_GUIDE_DECLINE_MARKER) && t.slice(REVIEW_GUIDE_DECLINE_MARKER.length).trim() !== "";
  });
}

/** True iff a review-comment body is a style/naming nit: its first prose line opens with `Nit:`,
 * `Nitpick:`, `[nit]` or `(nit)` (the guide tells reviewers to label nits this way). */
export function isNitBody(body: string | null | undefined): boolean {
  if (typeof body !== "string") return false;
  const first = markdownProseLines(body).find((l) => l.trim() !== "");
  if (first === undefined) return false;
  return /^\s*(?:[*_]{1,2})?(?:nit(?:pick)?\s*:|\[nit(?:pick)?\]|\(nit(?:pick)?\))/i.test(first);
}

/** Findings on one reviewed head, split nit vs. fix. */
export interface HeadFindingMetrics {
  readonly commit: string;
  readonly findings: number;
  readonly nits: number;
  readonly fixes: number;
}

/** Per-PR review metrics: findings per reviewed head (≈ per review round), the nit share, and the rounds
 * the PR took to converge (null while it has not converged). */
export interface ReviewMetrics {
  readonly heads: HeadFindingMetrics[];
  readonly findings: number;
  readonly nits: number;
  readonly fixes: number;
  /** nits / findings, 0 when there are no findings. */
  readonly nitShare: number;
  readonly roundsToConverge: number | null;
}

/** Rounds to converge for the PR's CURRENT convergence, derived from the AUTHORITATIVE convergence stamp
 * (`pull_requests.converged_at`), never from history insertion order or the row's live `process_key`
 * (an auto-merge handoff re-points that at the merge instance, issue #1948 review): null unless the PR
 * is converged now (a resubmission clears `converged_at`), else the `converged` round recorded at or
 * before that stamp with the latest `endedAt` — unless the row's committed `current_round` is given,
 * which is the identity and wins outright (no converged row for it → null) (finalize writes both from one clock read). A converged
 * row written AFTER the stamp (a delayed late write from an old instance) never counts; an earlier
 * run's converged round loses to the current run's later one. A legacy row with no `endedAt` is
 * eligible but ranks below any timed row (ties: later in the input wins). Pure. */
export function roundsToConverge(
  rounds: readonly { roundNo: number; status: string | null; endedAt?: string | null }[],
  current: { readonly convergedAt: string | null; readonly currentRound?: number | null },
): number | null {
  if (current.convergedAt == null) return null;
  // The committed identity (issue #1948 review): finalize writes `current_round` and `converged_at` in ONE
  // update, so the stamped round IS the convergence round. Timestamps cannot identify it: a finalize retry
  // re-stamps `converged_at` while a superseded run's converged row may have been inserted in between.
  if (current.currentRound != null) {
    return rounds.some((r) => r.status === "converged" && r.roundNo === current.currentRound) ? current.currentRound : null;
  }
  const stamp = Date.parse(current.convergedAt);
  let out: number | null = null;
  let best = Number.NEGATIVE_INFINITY;
  for (const r of rounds) {
    if (r.status !== "converged") continue;
    const at = r.endedAt == null ? Number.NaN : Date.parse(r.endedAt);
    if (!Number.isNaN(at) && !Number.isNaN(stamp) && at > stamp) continue;
    const rank = Number.isNaN(at) ? Number.NEGATIVE_INFINITY : at;
    if (out === null || rank >= best) {
      out = r.roundNo;
      best = rank;
    }
  }
  return out;
}

/** Compute review metrics from the canonical review-finding history (the same read the churn guard
 * uses — no parallel store). Findings are thread-opening reviewer comments (not replies, acks or the PR
 * author's own), grouped by the head they were made on, oldest first. Pure. */
export function reviewMetrics(history: ReviewFindingHistory | null | undefined, converged: number | null = null): ReviewMetrics {
  const author = (history?.prAuthor ?? "").toLowerCase();
  const byCommit = new Map<string, { firstAt: number; nits: number; fixes: number }>();
  for (const c of history?.comments ?? []) {
    if (c.isReply || c.isAck === true) continue;
    if (author !== "" && (c.author ?? "").toLowerCase() === author) continue;
    const commit = typeof c.commit === "string" ? c.commit.trim() : "";
    if (commit === "") continue;
    const at = Date.parse(c.createdAt ?? "");
    const head = byCommit.get(commit) ?? { firstAt: Number.POSITIVE_INFINITY, nits: 0, fixes: 0 };
    if (!Number.isNaN(at)) head.firstAt = Math.min(head.firstAt, at);
    if (c.nit === true) head.nits++;
    else head.fixes++;
    byCommit.set(commit, head);
  }
  const heads = [...byCommit.entries()]
    .sort((a, b) => a[1].firstAt - b[1].firstAt || a[0].localeCompare(b[0]))
    .map(([commit, h]) => ({ commit, findings: h.nits + h.fixes, nits: h.nits, fixes: h.fixes }));
  const nits = heads.reduce((n, h) => n + h.nits, 0);
  const fixes = heads.reduce((n, h) => n + h.fixes, 0);
  const findings = nits + fixes;
  return { heads, findings, nits, fixes, nitShare: findings === 0 ? 0 : nits / findings, roundsToConverge: converged };
}

/** The ONE prompt block every nwf reviewer prompt carries (between {@link REVIEW_GUIDE_BLOCK_BEGIN} and
 * {@link REVIEW_GUIDE_BLOCK_END}) so they load the repo's guide instead of restating its policy.
 * `app/reviewGuide.test.ts` fails when a reviewer prompt's block drifts from this text. */
export const REVIEW_GUIDE_BLOCK_BEGIN = "<!-- review-guide:begin -->";
export const REVIEW_GUIDE_BLOCK_END = "<!-- review-guide:end -->";
export const REVIEW_GUIDE_PROMPT_BLOCK = `${REVIEW_GUIDE_BLOCK_BEGIN}
## The repo's review guide is the review policy

Before you judge any finding, read the repo's review guide, \`${REVIEW_GUIDE_PATH}\`, in your
workspace (or \`gh api repos/<repo>/contents/${REVIEW_GUIDE_PATH} --jq .content | base64 -d\`).
Copilot reviews with the same file, so it is the ONE policy for every reviewer: what counts as a
failure in this repo (always Important), the evidence a finding needs (\`file:line\` plus a concrete
failing input or scenario, and the pattern when it is one), what to skip (the CI gates and linters it
lists, generated files, lockfiles), the nit cap (at most ${NIT_CAP} per review, first review only) and
delta-only re-review (never re-raise a point already resolved or declined with a rationale). Apply it
as written. When the repo has no guide, use those defaults. The rest of this prompt is only the
nano-workforce protocol around that policy.
${REVIEW_GUIDE_BLOCK_END}`;

/** The reviewer prompts that must carry {@link REVIEW_GUIDE_PROMPT_BLOCK} (resources/-relative ids). */
export const REVIEWER_PROMPTS = ["prompts/adversarial-review.md", "prompts/closer-look-assess.md", "prompts/review-round.md"] as const;

/** Refresh the guide block in place in a reviewer prompt (`scripts/sync-prompt-fragments.ts`), so the
 * prompts are materialised from {@link REVIEW_GUIDE_PROMPT_BLOCK}, never hand-edited. Idempotent; a file
 * without the markers (or not a reviewer prompt) is returned unchanged — the drift test requires the
 * markers in every reviewer prompt. `name` is the prompt's file name. */
export function applyReviewGuideBlock(name: string, md: string): string {
  if (!REVIEWER_PROMPTS.some((id) => id === `prompts/${name}`)) return md;
  const b = md.indexOf(REVIEW_GUIDE_BLOCK_BEGIN);
  const e = md.indexOf(REVIEW_GUIDE_BLOCK_END);
  if (b < 0 || e < b) return md;
  return md.slice(0, b) + REVIEW_GUIDE_PROMPT_BLOCK + md.slice(e + REVIEW_GUIDE_BLOCK_END.length);
}
