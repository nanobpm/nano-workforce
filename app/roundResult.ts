// Review-round result validation (issue #1951, item 1).
//
// The review-round agent's `status` routes the convergence loop. Every status the `gw-status`
// gateway does not route elsewhere falls through its default flow into `pr.persist-round`, so a
// typo'd/off-vocabulary status (`done`, `completed`) or a partial escalation (`needs_input` with no
// `question`) used to be silently recorded as an `addressed` round. This is the ONE canonical check:
// it FAILS CLOSED (throws → job failure → incident naming the rule) instead of guessing.

/** The statuses `pr.persist-round` legitimately records (gw-status routes the rest elsewhere). */
// `review-stale` is process-generated, not agent-reported: convergence-loop.bpmn maps it when the
// converge gate rejects an obsolete review, routing the PR back to a fresh-review wait.
export const PERSISTABLE_ROUND_STATUSES = ["addressed", "waiting", "review-stale"] as const;
export type PersistableRoundStatus = (typeof PERSISTABLE_ROUND_STATUSES)[number];

/** The full review-round agent status vocabulary (resources/prompts review-round contract). */
export const ROUND_STATUSES = ["addressed", "waiting", "converged", "needs_input", "blocked"] as const;

export class InvalidRoundResultError extends Error {
  constructor(message: string) {
    super(
      `pr.persist-round: invalid review-round result — ${message}. Rule: a round result must carry a status from ` +
        `{${ROUND_STATUSES.join(", ")}} and an escalation (needs_input/blocked) must carry a non-blank question. ` +
        "Why: an unvalidated result used to be recorded as `addressed`, silently hiding a failed or partial round. " +
        "Fix: have the agent report a valid status (and a question when escalating), then retry the incident.",
    );
    this.name = "InvalidRoundResultError";
  }
}

/** Validate the round result reaching persist-round; returns the status to record or throws. */
export function validateRoundResult(vars: { status?: unknown; question?: unknown }): PersistableRoundStatus {
  const { status, question } = vars;
  // An ABSENT status is a husk (the agent completed with no result at all): it is recorded as an
  // `addressed` round so pr.progress-check's husk classifier (no commit + no terminal instance) can
  // auto-retry it under its cap. Failing it here would bypass that bounded retry. Anything PRESENT
  // must be valid.
  if (status === undefined || status === null || (typeof status === "string" && status.trim() === "")) return "addressed";
  if (typeof status !== "string") throw new InvalidRoundResultError("`status` is not a string");
  // Exact tokens only: the gw-status gateway and app/roundProgress.ts compare `status` without
  // trimming, so a padded token (" waiting ") would be recorded here but routed as something else.
  if (status !== status.trim()) throw new InvalidRoundResultError(`padded status \`${JSON.stringify(status)}\``);
  const s = status;
  if (s === "needs_input" || s === "blocked") {
    if (typeof question !== "string" || question.trim() === "") {
      throw new InvalidRoundResultError(`status \`${s}\` without a \`question\``);
    }
    throw new InvalidRoundResultError(`status \`${s}\` must route to escalation, not persist-round`);
  }
  const ok = PERSISTABLE_ROUND_STATUSES.find((p) => p === s);
  if (!ok) throw new InvalidRoundResultError(`unknown status \`${s}\``);
  return ok;
}
