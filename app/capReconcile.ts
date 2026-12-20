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
  /** The head the OWNING loop instance last ran a round on (`pull_requests.last_round_head` while the
   *  row's `process_key` is the task's instance), `null` when unknown. The head-currency baseline when
   *  no submitted review carries a `commit_id`. Deliberately NOT the PR-wide `last_review_id` cursor:
   *  another loop on the same PR can advance that, which must never veto a newer review (r4993543977). */
  baselineHead: string | null;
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
  /** Some SUBMITTED review (not necessarily the latest arrival) targets `headSha`. A delayed review of
   *  an older head can land after the current head was reviewed; it must not mask that evidence. */
  currentHeadReviewed: boolean;
  /** The commit of the newest SUBMITTED **Copilot** review, `null` when none. Head currency is judged
   *  against this — never against `latestReview`, which includes human reviews: a human review of the
   *  baseline does not satisfy the convergence gate's Copilot-review requirement (r4995079155). */
  latestCopilotReviewCommit: string | null;
  /** A review is already requested or running (so a fresh request would be a duplicate). */
  reviewPending: boolean;
}

export type CapDecision =
  | { action: "unknown"; reason: string }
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

/** Pure: classify a cap escalation against live PR state. Live state must be KNOWN — an unreadable
 *  head, review list or pending-review status is rejected by `readLive` (which throws), so the caller
 *  defers the task to the next tick instead of inventing "no progress" context. `allowReviewRequest` is the run's policy gate for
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
  if (Number.isNaN(askedAt)) {
    return { action: "unknown", reason: `the cap escalation's raise time is unreadable (${JSON.stringify(snap.askedAt)}) — cannot tell what arrived after it` };
  }
  // Only a SUBMITTED review counts as an arrival (a pending one has no `submitted_at`). Arrival is
  // judged by submission time against the OWNING escalation's raise time — never by the PR-wide review
  // id cursor, which another loop can advance and which tracks creation, not submission (r4993543977).
  const submittedAt = review?.submittedAt != null ? Date.parse(review.submittedAt) : Number.NaN;
  // GitHub's `submitted_at` has SECOND precision while `asked_at` keeps milliseconds, so a review
  // submitted in the same second as the raise (e.g. 07:00:00.900 vs a cap at 07:00:00.100) parses
  // as 07:00:00.000 — "before" the cap. Compare at the coarser precision: a same-second review is
  // treated as an arrival (fail toward "superseded", which never acts, rather than publishing an
  // obsolete prompt as a genuine exhaustion) (r4995009883).
  const askedAtSecond = Math.floor(askedAt / 1000) * 1000;
  const newReview = review != null && !Number.isNaN(submittedAt) && submittedAt >= askedAtSecond;
  // Head currency applies to EVERY supersession: a new review can itself target a stale head. The
  // baseline is the latest review's commit, else the task-owned round head; with neither, head currency
  // cannot be established, so defer rather than publish an "unchanged head" claim (r4993543929).
  const liveHead = live.headSha;
  // Current-head review evidence wins over the latest arrival: a stale review submitted later must not
  // turn an already-reviewed, unchanged head into a false "head moved" (r4994377783).
  const reviewedHead = live.currentHeadReviewed ? liveHead : live.latestCopilotReviewCommit;
  const baseline = reviewedHead ?? snap.baselineHead;
  if (liveHead == null || baseline == null) {
    return { action: "unknown", reason: "head currency cannot be established (no reviewed commit and no task-owned round head)" };
  }
  // Movement from the task-owned baseline is detected INDEPENDENTLY of review currency: a branch reset
  // to an older, already-reviewed head is still movement past the head the cap was raised on
  // (r4994504691). Current-head evidence only suppresses a redundant review request.
  const movedFromBaseline = snap.baselineHead != null && snap.baselineHead !== liveHead;
  const headMoved = baseline !== liveHead || movedFromBaseline;
  const requestReview = headMoved && !live.currentHeadReviewed && opts.allowReviewRequest && !live.reviewPending;
  const pendingTail = live.reviewPending
    ? "a review is already pending on it"
    : live.currentHeadReviewed
      ? "the current head already has a review, so none is requested"
      : requestReview
        ? "a fresh review will be requested"
        : "no review is pending and policy does not permit requesting one";
  if (newReview) {
    return {
      action: "superseded",
      reason: `review ${review.id} arrived after the cap escalation was raised — the exhausted verdict is no longer the latest${
        headMoved && baseline !== liveHead
          ? `; the ${reviewedHead != null ? "last Copilot-reviewed commit" : "last round head"} ${baseline.slice(0, 12)} is not the current head ${liveHead.slice(0, 12)}; ${pendingTail}`
          : ""
      }`,
      requestReview,
    };
  }
  if (headMoved) {
    return {
      action: "superseded",
      reason: `head moved to ${liveHead.slice(0, 12)} past ${
        movedFromBaseline && snap.baselineHead != null
          ? `the last round head ${snap.baselineHead.slice(0, 12)}`
          : `${reviewedHead != null ? "the last reviewed commit" : "the last round head"} ${baseline.slice(0, 12)}`
      }; ${pendingTail}`,
      requestReview,
    };
  }
  if (live.reviewPending) {
    // Same head, but a fresh review is already running: its verdict may change the picture, so defer
    // until it lands rather than publish it as a genuine exhaustion (r4993854419).
    return { action: "unknown", reason: "a review is pending on the unchanged head — deferring until it lands" };
  }
  const n = snap.maxRounds != null ? `${snap.maxRounds}` : "the maximum";
  const head = liveHead.slice(0, 12);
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
  /** Scoped to the task's OWNING escalation + process instance, never the PR alone (several loop
   *  instances can share a PR). Throwing is treated as "unknown" (the task is left as-is). */
  readSnapshot: (prKey: string, userTaskKey: string, processKey: string | null) => Promise<CapEscalationSnapshot | null>;
  /** Live state for the PR + task. Any unknown part MUST throw (treated as "unknown": left as-is). */
  readLive: (prKey: string, userTaskKey: string, processKey: string | null) => Promise<CapLiveState>;
  /** Re-check, at the publish/claim boundary, whether the engine still holds the task open. Throwing
   *  is "unknown" (the claim is released, so the next tick retries). */
  isTaskOpen: (userTaskKey: string, processKey: string | null) => Promise<boolean>;
  /** Drop this steward's claim on a task that closed between reconcile and publish. Idempotent: a
   *  task already finalised/released by a concurrent completion is a no-op. */
  releaseClaim: (row: CapTaskRow, reason: string) => Promise<void>;
  /** Request a fresh review: `"requested"`, `"unavailable"` (Copilot cannot review this PR), or
   *  `null` on a transient failure (the task stays retryable — nothing is recorded). */
  requestReview: (prKey: string) => Promise<"requested" | "unavailable" | null>;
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
  outcomes: { userTaskKey: string; action: CapDecision["action"]; reason: string }[];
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
  // Successful review requests this pass, keyed by PR + sampled head: a second cap task on the same
  // PR reuses the outcome instead of racing GitHub's read-after-write (r4993854462).
  const requested = new Map<string, "requested" | "unavailable">();
  /** Re-check openness right before a side effect (r4993854487): closed → gone, unreadable → unknown. */
  const stillOpen = async (row: R): Promise<{ action: "gone" | "unknown"; reason: string } | null> => {
    try {
      return (await deps.isTaskOpen(row.user_task_key, row.process_key))
        ? null
        : { action: "gone", reason: "the cap task was completed concurrently during reconciliation — nothing to act on" };
    } catch (err) {
      return { action: "unknown", reason: `task openness unreadable: ${err instanceof Error ? err.message : String(err)}` };
    }
  };
  for (const row of rows) {
    if (!isCapEscalationQuestion(row.question) || row.subject_type !== "pr" || !row.subject_key) {
      publish.push(row);
      continue;
    }
    const prKey = row.subject_key;
    let decision: CapDecision;
    let liveHead: string | null = null;
    try {
      const snap = await deps.readSnapshot(prKey, row.user_task_key, row.process_key);
      if (snap == null) {
        // No recorded open cap escalation: the PR row already moved on (answered / resubmitted).
        decision = { action: "gone", reason: "no open cap escalation is recorded for this PR any more" };
      } else {
        const live = await deps.readLive(prKey, row.user_task_key, row.process_key);
        liveHead = live.headSha;
        decision = reconcileCapEscalation(snap, live, {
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
    if (decision.action === "unknown") {
      deps.log?.(`cap reconcile ${row.user_task_key}: ${decision.reason}`);
      outcomes.push({ userTaskKey: row.user_task_key, action: "unknown", reason: decision.reason });
      continue;
    }
    if (decision.action === "exhausted") {
      publish.push(row);
      exhausted.set(row.user_task_key, decision.context);
      outcomes.push({ userTaskKey: row.user_task_key, action: "exhausted", reason: decision.context.whatChanged });
      continue;
    }
    if (decision.action === "superseded") {
      let reason = decision.reason;
      const closed = await stillOpen(row);
      if (closed) {
        deps.log?.(`cap reconcile ${row.user_task_key}: ${closed.action} — ${closed.reason}`);
        outcomes.push({ userTaskKey: row.user_task_key, action: closed.action, reason: closed.reason });
        continue;
      }
      if (decision.requestReview) {
        const dedupeKey = `${prKey}@${liveHead ?? ""}`;
        const outcome =
          requested.get(dedupeKey) ??
          (await deps.requestReview(prKey).catch((err: unknown) => {
            deps.log?.(`cap reconcile ${row.user_task_key}: review request failed: ${err}`);
            return null;
          }));
        if (outcome != null) requested.set(dedupeKey, outcome);
        if (outcome == null) {
          // Transient: record nothing, so the next tick retries the request (a recorded abstention
          // would exclude this task for good).
          const why = "review request failed transiently — retrying next tick";
          deps.log?.(`cap reconcile ${row.user_task_key}: ${why}`);
          outcomes.push({ userTaskKey: row.user_task_key, action: "unknown", reason: why });
          continue;
        }
        reason = reason.replace(
          "a fresh review will be requested",
          outcome === "requested" ? "a fresh review was requested" : "a fresh review could not be requested (Copilot review unavailable for this PR)",
        );
      }
      // The request awaited GitHub: re-check before recording an abstention on a possibly-closed task.
      const closedAfter = await stillOpen(row);
      if (closedAfter) {
        deps.log?.(`cap reconcile ${row.user_task_key}: ${closedAfter.action} — ${closedAfter.reason}`);
        outcomes.push({ userTaskKey: row.user_task_key, action: closedAfter.action, reason: closedAfter.reason });
        continue;
      }
      await deps.recordSuperseded(row, reason);
      decision = { ...decision, reason };
    }
    deps.log?.(`cap reconcile ${row.user_task_key}: ${decision.action} — ${decision.reason}`);
    outcomes.push({ userTaskKey: row.user_task_key, action: decision.action, reason: decision.reason });
  }
  return { publish, exhausted, outcomes };
}

/** Re-validate every CLAIMED cap task right at the publish boundary (r4993543958, r4994117789):
 *  reconcile awaits GitHub for OTHER tasks, so between a task's classification and its publish the
 *  task can complete, a review can land, or the head can move. Each claimed cap task is therefore
 *  re-checked for openness AND re-classified against freshly read snapshot + live state; only a task
 *  that is still a genuine exhaustion is published, with the FRESH context (written into
 *  `exhausted`). A closed, superseded or unknown one has its claim released and is not published
 *  (supersession side effects stay with the next tick's {@link reconcileCapTasks}); a lost race on the
 *  release itself is idempotent. Non-cap rows pass through. */
export async function confirmCapPublish<R extends CapTaskRow>(
  deps: Pick<CapReconcileDeps, "isTaskOpen" | "releaseClaim" | "readSnapshot" | "readLive" | "log">,
  claimed: readonly R[],
  exhausted: Map<string, CapExhaustionContext>,
): Promise<R[]> {
  const keep: R[] = [];
  const why = (err: unknown) => (err instanceof Error ? err.message : String(err));
  for (const row of claimed) {
    if (!isCapEscalationQuestion(row.question) || row.subject_type !== "pr" || !row.subject_key) {
      keep.push(row);
      continue;
    }
    const prKey = row.subject_key;
    let reason: string;
    try {
      const open = await deps.isTaskOpen(row.user_task_key, row.process_key);
      if (!open) {
        reason = "completed concurrently before publish";
      } else {
        const snap = await deps.readSnapshot(prKey, row.user_task_key, row.process_key);
        if (snap == null) {
          reason = "no open cap escalation is recorded any more at publish";
        } else {
          const live = await deps.readLive(prKey, row.user_task_key, row.process_key);
          const decision = reconcileCapEscalation(snap, live, { allowReviewRequest: false });
          // readLive awaited GitHub: a human may have completed the task meanwhile (r4994926056).
          if (decision.action === "exhausted" && !(await deps.isTaskOpen(row.user_task_key, row.process_key))) {
            reason = "completed concurrently during the publish-time live read";
          } else if (decision.action === "exhausted") {
            exhausted.set(row.user_task_key, decision.context);
            keep.push(row);
            continue;
          } else {
            reason = `state changed before publish (${decision.action}): ${decision.reason} — retrying next tick`;
          }
        }
      }
    } catch (err) {
      reason = `state unreadable at publish (${why(err)}) — retrying next tick`;
    }
    exhausted.delete(row.user_task_key);
    try {
      await deps.releaseClaim(row, reason);
    } catch (err) {
      deps.log?.(`cap publish ${row.user_task_key}: claim release failed (left to the claim TTL): ${why(err)}`);
    }
    deps.log?.(`cap publish ${row.user_task_key}: not published — ${reason}`);
  }
  // Later rows' reads awaited GitHub: an earlier-kept task may have completed meanwhile, so re-check
  // openness of the whole retained batch right before handoff (r4995116236).
  const final: R[] = [];
  for (const row of keep) {
    if (!isCapEscalationQuestion(row.question) || row.subject_type !== "pr" || !row.subject_key) {
      final.push(row);
      continue;
    }
    let reason: string;
    try {
      if (await deps.isTaskOpen(row.user_task_key, row.process_key)) {
        final.push(row);
        continue;
      }
      reason = "completed concurrently before handoff";
    } catch (err) {
      reason = `task state unreadable before handoff (${why(err)}) — retrying next tick`;
    }
    exhausted.delete(row.user_task_key);
    try {
      await deps.releaseClaim(row, reason);
    } catch (err) {
      deps.log?.(`cap publish ${row.user_task_key}: claim release failed (left to the claim TTL): ${why(err)}`);
    }
    deps.log?.(`cap publish ${row.user_task_key}: not published — ${reason}`);
  }
  return final;
}
