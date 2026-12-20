// Max-round ("cap") escalation reconciliation (issue #1702).
//
// A PR convergence loop that exhausts its hard round budget parks on the `wait-answer` user task with
// the question "Not converged after N rounds…" (convergence-loop.bpmn `persist-escalation-maxrounds`).
// That task can legitimately close or change meaning BEFORE an operator (or the escalation steward)
// acts on it — and acting on a stale picture is what produced cap tasks that "disappeared before
// claim" and operator `task-not-found` errors. The transitions that close or obsolete a cap task are:
//
//   • an answer / steward completion / assessment resume completes it (concurrent completion — the
//     task is GONE from the engine; the read-model row lingers until the next poll);
//   • a resubmit, cancel or the poller's self-heal retires it (also GONE);
//   • a fresh review lands after the escalation was raised (the prompt is OBSOLETE: the exhausted
//     verdict it summarises is no longer the latest);
//   • the head moves past the last reviewed commit (OBSOLETE: the operator would be deciding about
//     code that has since changed; the review it needs may simply be missing).
//
// Only the remaining case — same head, no newer review — is a GENUINE exhaustion. This module is the
// ONE pure classifier for those cases; the steward collect step applies it before it publishes a cap
// task to the steward agent. It never completes the task: the hard round budget is preserved (the
// engine still holds the token at `wait-answer`), nothing is auto-approved, and no exhausted loop is
// restarted — superseding only declines to act on an obsolete prompt, with a recorded reason, and
// leaves the decision to a human.

/** The fixed question prefix `persist-escalation-maxrounds` writes (convergence-loop.bpmn). */
export const CAP_QUESTION_PREFIX = "Not converged after ";

/** Is this escalation question the max-round cap escalation? */
export function isCapEscalationQuestion(question: string | null | undefined): boolean {
  return typeof question === "string" && question.trimStart().startsWith(CAP_QUESTION_PREFIX);
}

/** The cap escalation as recorded when it was raised. */
export interface CapEscalationSnapshot {
  /** ISO time the escalation was raised (`escalations.asked_at`). */
  askedAt: string;
  /** The last GitHub review id the loop reacted to (`pull_requests.last_review_id`). */
  lastReviewId: number | null;
  /** Round summaries, oldest → newest (`rounds.summary`), used to show what repeated. */
  roundSummaries: readonly (string | null)[];
  maxRounds: number | null;
}

/** The live PR state read just before publishing/claiming. */
export interface CapLiveState {
  /** Whether the engine still holds the user task open. `false` ⇒ a concurrent completion/retire. */
  taskOpen: boolean;
  /** Current head SHA, `null` when unreadable. */
  headSha: string | null;
  /** The newest review on the PR, `null` when there is none / unreadable. */
  latestReview: { id: number; submittedAt: string | null; commitId: string | null } | null;
  /** A review is already requested or running (so a fresh request would be a duplicate). */
  reviewPending: boolean;
}

export type CapDecision =
  | { action: "gone"; reason: string }
  | { action: "superseded"; reason: string; requestReview: boolean }
  | { action: "exhausted"; context: CapExhaustionContext };

/** What a human needs to decide a genuine exhaustion. */
export interface CapExhaustionContext {
  whatChanged: string;
  whatRepeated: string[];
  decisionNeeded: string;
}

function normalise(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

/** Pure: round summaries that recur (≥ 2 times), in first-seen order — the loop's repeated work. */
export function repeatedSummaries(summaries: readonly (string | null)[]): string[] {
  const counts = new Map<string, { text: string; n: number }>();
  for (const s of summaries) {
    if (s == null || s.trim() === "") continue;
    const k = normalise(s);
    const e = counts.get(k);
    if (e) e.n += 1;
    else counts.set(k, { text: s.trim(), n: 1 });
  }
  return [...counts.values()].filter((e) => e.n >= 2).map((e) => `${e.text} (×${e.n})`);
}

/** Pure: classify a cap escalation against live PR state. Conservative on unknowns: an unreadable
 *  head or review never fabricates a supersession — it falls through to a genuine exhaustion, which
 *  only ever leaves the decision with a human. `allowReviewRequest` is the run's policy gate for
 *  re-soliciting a missing review. */
export function reconcileCapEscalation(
  snap: CapEscalationSnapshot,
  live: CapLiveState,
  opts: { allowReviewRequest: boolean },
): CapDecision {
  if (!live.taskOpen) {
    return { action: "gone", reason: "the cap task was already completed or retired (concurrent completion) — nothing to act on" };
  }
  const review = live.latestReview;
  const askedAt = Date.parse(snap.askedAt);
  const newReview =
    review != null &&
    (snap.lastReviewId == null || review.id > snap.lastReviewId) &&
    (review.submittedAt == null || Number.isNaN(askedAt) || Date.parse(review.submittedAt) >= askedAt);
  if (newReview) {
    return {
      action: "superseded",
      reason: `review ${review.id} arrived after the cap escalation was raised — the exhausted verdict is no longer the latest`,
      requestReview: false,
    };
  }
  const liveHead = live.headSha;
  const reviewedHead = review?.commitId ?? null;
  if (liveHead != null && reviewedHead != null && reviewedHead !== liveHead) {
    const requestReview = opts.allowReviewRequest && !live.reviewPending;
    const tail = live.reviewPending
      ? "a review is already pending on it"
      : requestReview
        ? "a fresh review was requested"
        : "no review is pending and policy does not permit requesting one";
    return {
      action: "superseded",
      reason: `head moved to ${liveHead.slice(0, 12)} past the last reviewed commit ${reviewedHead.slice(0, 12)}; ${tail}`,
      requestReview,
    };
  }
  const n = snap.maxRounds != null ? `${snap.maxRounds}` : "the maximum";
  const head = live.headSha != null ? live.headSha.slice(0, 12) : "unknown";
  return {
    action: "exhausted",
    context: {
      whatChanged:
        review != null
          ? `No progress since the escalation: head ${head} is unchanged and review ${review.id} is still the latest.`
          : `No progress since the escalation: head ${head} is unchanged and no review has arrived.`,
      whatRepeated: repeatedSummaries(snap.roundSummaries),
      decisionNeeded: `The loop exhausted its hard budget of ${n} rounds. Decide whether to grant more rounds, take the PR over by hand, or abandon it — the loop will not restart on its own.`,
    },
  };
}

// ── Applying the classifier at the steward's publish/claim seam ───────────────────────────────────

/** Injected I/O for {@link reconcileCapTasks}, so tests never touch GitHub or the engine. */
export interface CapReconcileDeps<R extends CapTaskRow = CapTaskRow> {
  /** The recorded cap snapshot for a PR, `null` when no open cap escalation is recorded. */
  readSnapshot: (prKey: string) => Promise<CapEscalationSnapshot | null>;
  /** Live state for the PR + task. Throwing is treated as "unknown" (the task is left as-is). */
  readLive: (prKey: string, userTaskKey: string, processKey: string | null) => Promise<CapLiveState>;
  /** Request a fresh review (only called when the decision asks for one). */
  requestReview: (prKey: string) => Promise<void>;
  /** Durably record a supersession (claim + abstained record carrying the reason). Idempotent. */
  recordSuperseded: (row: R, reason: string) => Promise<void>;
  log?: (msg: string) => void;
}

export interface CapTaskRow {
  user_task_key: string;
  subject_type: string | null;
  subject_key: string | null;
  process_key: string | null;
  question: string | null;
  element_id: string;
}

export interface CapReconcileResult<R extends CapTaskRow> {
  /** Rows to publish/claim (non-cap rows untouched, cap rows only when genuinely exhausted). */
  publish: R[];
  /** Exhaustion context per published cap task key. */
  exhausted: Map<string, CapExhaustionContext>;
  /** Per-task outcome, for logging/tests. */
  outcomes: { userTaskKey: string; action: CapDecision["action"] | "unknown"; reason: string }[];
}

/** Reconcile every cap task in `rows` with live progress before it is published to the steward.
 *  Non-cap rows pass through unchanged. A gone task is dropped silently (idempotent with the
 *  concurrent completion); a superseded one is dropped with a recorded reason (and a deduplicated
 *  review request where policy permits); a genuinely exhausted one is published with its context. */
export async function reconcileCapTasks<R extends CapTaskRow>(
  deps: CapReconcileDeps<R>,
  rows: readonly R[],
  opts: { allowReviewRequest: (row: R) => boolean },
): Promise<CapReconcileResult<R>> {
  const publish: R[] = [];
  const exhausted = new Map<string, CapExhaustionContext>();
  const outcomes: CapReconcileResult<R>["outcomes"] = [];
  for (const row of rows) {
    if (!isCapEscalationQuestion(row.question) || row.subject_type !== "pr" || !row.subject_key) {
      publish.push(row);
      continue;
    }
    const prKey = row.subject_key;
    let decision: CapDecision;
    try {
      const snap = await deps.readSnapshot(prKey);
      if (snap == null) {
        // No recorded open cap escalation: the PR row already moved on (answered / resubmitted).
        decision = { action: "gone", reason: "no open cap escalation is recorded for this PR any more" };
      } else {
        decision = reconcileCapEscalation(snap, await deps.readLive(prKey, row.user_task_key, row.process_key), {
          allowReviewRequest: opts.allowReviewRequest(row),
        });
      }
    } catch (err) {
      // Unknown live state: leave the task for the next tick rather than act on a guess.
      const reason = `live state unreadable: ${err instanceof Error ? err.message : String(err)}`;
      deps.log?.(`cap reconcile ${row.user_task_key}: ${reason}`);
      outcomes.push({ userTaskKey: row.user_task_key, action: "unknown", reason });
      continue;
    }
    if (decision.action === "exhausted") {
      publish.push(row);
      exhausted.set(row.user_task_key, decision.context);
      outcomes.push({ userTaskKey: row.user_task_key, action: "exhausted", reason: decision.context.whatChanged });
      continue;
    }
    if (decision.action === "superseded") {
      if (decision.requestReview) {
        try {
          await deps.requestReview(prKey);
        } catch (err) {
          deps.log?.(`cap reconcile ${row.user_task_key}: review request failed: ${err}`);
        }
      }
      await deps.recordSuperseded(row, decision.reason);
    }
    deps.log?.(`cap reconcile ${row.user_task_key}: ${decision.action} — ${decision.reason}`);
    outcomes.push({ userTaskKey: row.user_task_key, action: decision.action, reason: decision.reason });
  }
  return { publish, exhausted, outcomes };
}
