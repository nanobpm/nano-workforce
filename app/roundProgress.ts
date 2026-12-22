// No-progress guard routing — the canonical, testable mirror of the convergence-loop
// `gw-progress` exclusive gateway (see resources/processes/convergence-loop.bpmn and the
// structural guard in roundProgress.test.ts).
//
// The convergence loop trusts the agent's self-reported `addressed` status to trigger the next
// Copilot review round. But an agent can return `addressed` (or fall back to the safe `addressed`
// default) WITHOUT actually pushing a commit — nothing landed on the PR head. Copilot then
// re-reviews byte-identical code, produces the same comments, and the loop burns rounds making no
// progress until the round cap escalates. That is the trap.
//
// So a deterministic step (`pr.progress-check`, workers/progress-check/worker.ts) reads the PR's
// head SHA and compares it to the head observed at the previous round. When an `addressed` round's
// head did NOT advance, the process must NOT request another review round — it escalates to the
// human `wait-answer` task instead. This module is the single source of truth for that decision so
// the worker and the BPMN gateway can never drift apart.

/** Where a recorded round routes after the progress check:
 *  • `continue`  — request another review round (the head advanced, or the round carried an
 *                  explicit non-addressed status — e.g. `waiting` — that claims no push, or the
 *                  head could not be read so we fail OPEN rather than fabricate a no-progress
 *                  escalation).
 *  • `escalate`  — an `addressed` round whose PR head did not move: no commit was really pushed,
 *                  so re-review would loop. Escalate to a human instead of looping. */
export type ProgressRouting = "continue" | "escalate";

// The statuses that route AWAY from gw-status's `addressed`/default arm (see the explicit
// conditions on f_converged/f_waiting/f_escalate in convergence-loop.bpmn). A round carrying one of
// these legitimately claims no push and must always continue past the no-progress guard.
//
// Everything else — an explicit `addressed`, a blank/unknown/empty status, or any unrecognized
// string — takes gw-status's `addressed`/default arm, and pr.persist-round records a missing status
// as `addressed` too. That safe-default `addressed` round is EXACTLY the no-progress trap this guard
// exists for, so blank/unknown status must be treated as `addressed` here (subject to the head
// comparison), never waved through. Matching is exact (no trim) to mirror gw-status's `=status =
// "waiting"` equality: a padded `" waiting "` matches no arm there, so it defaults to `addressed`
// here as well.
const NON_ADDRESSED_STATUSES: ReadonlySet<string> = new Set([
  "waiting",
  "converged",
  "needs_input",
  "blocked",
  // `review-stale` (issue #923 §4): the round re-entered persist-round via the converge gate's
  // stale/missing-review path (f_convergeStale) — no head-current reviewer verdict was ever
  // obtained, so the round claims no push and must always continue to the review wait (the poller
  // re-solicits a fresh review of the current head). Treating it as `addressed` would fabricate a
  // no-progress escalation on a round that never claimed progress.
  "review-stale",
]);

/** True when a round's status is `addressed` for no-progress purposes — i.e. NOT one of the
 * explicitly recognized non-addressed statuses. Blank/unknown/empty status is `addressed` here,
 * mirroring gw-status's default arm and pr.persist-round's missing-status default. The single
 * source of truth for both {@link routeProgress} and the pr.progress-check worker's early skip. */
export function isAddressedStatus(status: string | null | undefined): boolean {
  return !NON_ADDRESSED_STATUSES.has(status ?? "");
}

/** Decide whether a recorded round made real progress, exactly as `gw-progress` does.
 *
 * Only an `addressed` round claims the agent pushed changes, so only it can be a no-progress
 * round — and blank/unknown status counts as `addressed` (see {@link isAddressedStatus}): it is the
 * safe-default round this guard exists to catch. An explicitly recognized non-addressed status
 * (`waiting` on round 1, awaiting the first review, etc.) legitimately has no push and must always
 * continue. The check FAILS OPEN: when either head SHA is unknown — no GitHub transport, a transient
 * read error, or no baseline recorded yet (the first observed round) — we never fabricate a
 * no-progress escalation; we continue and let the round cap / review-wait timeout remain the safety
 * nets. */
export function routeProgress(
  status: string | null | undefined,
  previousHead: string | null | undefined,
  currentHead: string | null | undefined,
): ProgressRouting {
  if (!isAddressedStatus(status)) return "continue";
  if (!previousHead || !currentHead) return "continue";
  return currentHead === previousHead ? "escalate" : "continue";
}

// ── Husk classification & bounded self-heal (issue #786) ─────────────────────
//
// A no-advance `addressed` round is not one failure mode but two, and they warrant different
// handling:
//
//  • `husk` — the agent job completed reporting `addressed`, but the COMPLETING attempt minted NO
//    durable work: no commit was pushed AND the round's completing `review-round` agent-instance did
//    not reach a terminal state — either it registered a non-terminal instance, or it husked before
//    registering any instance at all (the producer harness died mid-run, so the round is a phantom —
//    jwulf/c8ctl-plugin-nano#230/#229). The verdict is scoped to the completing attempt via the
//    attempt watermark (Copilot #789), so an EARLIER attempt's terminal instance neither masks nor
//    fabricates this one. This is a transient worker/harness defect, not a real design impasse, so it
//    is *resumable onto a healthy worker*: re-run the SAME round rather than parking a human. Bounded
//    by {@link MAX_HUSK_RETRIES} so a persistently-husking worker still escalates instead of looping
//    forever.
//
//  • `no-advance` — the agent DID run to a terminal agent-instance but pushed no commit (it genuinely
//    believes nothing was needed, or is wrong about the code). Re-running would loop on identical
//    reasoning, so this escalates to a human immediately, exactly as before.
//
// The head-diff (`routeProgress`) still TRIGGERS the no-progress path; the agent-instance
// corroboration only SPLITS it into husk vs. no-advance so the auto-heal and the escalation message
// are accurate.

/** Why a no-advance `addressed` round made no progress — see the block comment above. */
export type NoProgressReason = "husk" | "no-advance";

/** How many times a husked round is auto-re-run onto a (hopefully healthy) worker before the loop
 * gives up and escalates to a human. The bound is what keeps the self-heal from looping forever on a
 * persistently-husking worker. */
export const MAX_HUSK_RETRIES = 2;

/** The full decision for a recorded round: whether it progressed, the running husk-retry count to
 * carry forward, and — when it did NOT progress — whether to auto-retry the same round (`huskRetry`),
 * the classified `reason`, and (when escalating) the human-facing `question`. This is the single
 * source of truth the `pr.progress-check` worker returns and `gw-progress`/`gw-husk` route on. */
export interface ProgressDecision {
  readonly progressed: boolean;
  readonly huskRetries: number;
  readonly huskRetry?: boolean;
  readonly reason?: NoProgressReason;
  readonly question?: string;
}

/** Coerce an externally-supplied husk-retry counter (a process variable that is null/blank on the
 * first husk, and could be any shape after a variable regression) to a non-negative integer. */
function normalizeRetries(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

/** Build the human-facing escalation question for a no-progress round, tuned to its {@link
 * NoProgressReason} so the human sees "the agent produced no durable work (a husk)" rather than the
 * generic "no commit was pushed" when that is what actually happened. */
export function noProgressQuestion(
  round: number,
  reason: NoProgressReason,
  huskRetriesExhausted: boolean,
): string {
  if (reason === "husk") {
    const tail = huskRetriesExhausted
      ? ` and re-running the round ${MAX_HUSK_RETRIES} time(s) did not help (the worker keeps husking)`
      : "";
    return (
      `Round ${round} reported the review comments were addressed, but the agent produced no ` +
      `durable work — no commit was pushed and the COMPLETING review attempt recorded no terminal ` +
      `agent-instance (a husked round; the worker likely died mid-run)${tail}. A human must decide ` +
      `how to proceed (reply to resume the loop).`
    );
  }
  return (
    `Round ${round} reported the review comments were addressed, but the PR head did not advance ` +
    `(no commit was pushed), so another review round would loop on identical code. A human must ` +
    `decide how to proceed (reply to resume the loop).`
  );
}

/** The canonical no-progress decision, mirroring {@link routeProgress} for the head-diff trigger and
 * then splitting a no-advance round into a bounded husk auto-retry vs. an immediate escalation.
 *
 *  • A round that progressed (head advanced, or a legitimately non-addressed status, or an
 *    unreadable head that fails OPEN, or a no-baseline addressed round) returns `{ progressed: true,
 *    huskRetries: 0 }` — real progress RESETS the husk counter so a later, unrelated husk starts
 *    fresh. A first-addressed-round husk is no longer a special case here: `pr.capture-head` records
 *    the round's entry head into `roundEntryHead` BEFORE `review-round` runs, so within-round there
 *    is always a baseline and a husk that pushed nothing takes the no-advance/husk split below.
 *  • A husked round under the retry cap returns `{ progressed: false, huskRetry: true,
 *    huskRetries: n+1 }` — `gw-husk` re-enters `review-round` (the SAME round) to try a healthy
 *    worker.
 *  • A husked round at the cap, or any `no-advance` round, returns `{ progressed: false,
 *    huskRetry: false, huskRetries: 0, question }` — `gw-husk` routes to the human escalation. The
 *    counter resets so a human-answered resume gets fresh retries.
 *
 * `agentWorkObserved` is the agent-instance corroboration for the COMPLETING `review-round`
 * element-instance (see {@link decideProgress}'s reader in workers/progress-check): `true` when the
 * newest correlated `review-round` instance is TERMINAL (→ `no-advance`); `false` — a SUCCESSFUL,
 * positively-corroborated read whose newest correlated instance is NON-terminal (the completing
 * attempt husked) → `husk`; and `null`/`undefined` — an UNKNOWN read (the engine channel was
 * unavailable/absent — e.g. an empty instance list on the read-as-absence testkit — or the read
 * threw) → `no-advance`, never an auto-retry, so a transient or absent AgentInstance read can never
 * duplicate genuinely-completed agent work. Only a positively-corroborated non-terminal completing
 * instance is a husk; an absent/empty read is UNKNOWN, not a husk. */
export function decideProgress(
  status: string | null | undefined,
  previousHead: string | null | undefined,
  currentHead: string | null | undefined,
  round: number,
  agentWorkObserved: boolean | null | undefined,
  currentHuskRetries: number | null | undefined,
  maxHuskRetries: number = MAX_HUSK_RETRIES,
): ProgressDecision {
  if (routeProgress(status, previousHead, currentHead) === "continue") {
    // Fail-open: the head advanced (real progress → RESET the husk counter), a legitimately
    // non-addressed status, an unreadable current head, OR a no-baseline addressed round. The
    // no-baseline case is now handled structurally UPSTREAM: `pr.capture-head` records the round's
    // entry head into `roundEntryHead` BEFORE `review-round` runs, so the baseline is always present
    // within the round — a first-addressed-round husk leaves `currentHead === roundEntryHead` and
    // takes the `escalate` path below (split into husk vs. no-advance), while a real push advances
    // the head and legitimately continues. The old no-baseline husk special-case (which had to guess
    // from `agentWorkObserved` alone, with the opposing risk of mis-escalating a straggler push) is
    // therefore gone: with a within-round baseline there is no no-baseline case left to special-case.
    return { progressed: true, huskRetries: 0 };
  }
  // Only a POSITIVELY-corroborated husk (`false` — a successful AgentInstance search whose NEWEST
  // correlated `review-round` instance is NON-terminal, i.e. the completing attempt died mid-run) is
  // one we may auto-retry. `true` (that newest correlated instance is TERMINAL) is a real no-advance;
  // and an UNKNOWN read (`null`/`undefined` — an empty/absent instance list or a thrown read, i.e.
  // the engine channel was unavailable) must NOT auto-retry, since re-running could duplicate agent
  // work that actually did run. So an unknown read fails safe to `no-advance` (escalate to a human),
  // exactly as the pre-#786 loop did — only a corroborated non-terminal completing instance is husk.
  const reason: NoProgressReason = agentWorkObserved === false ? "husk" : "no-advance";
  const retries = normalizeRetries(currentHuskRetries);
  if (reason === "husk" && retries < maxHuskRetries) {
    return { progressed: false, huskRetry: true, huskRetries: retries + 1, reason };
  }
  return {
    progressed: false,
    huskRetry: false,
    huskRetries: 0,
    reason,
    question: noProgressQuestion(round, reason, reason === "husk" && retries >= maxHuskRetries),
  };
}

// ── Agent-instance "ran" vocabulary (issue #988) ──────────────────────────────────────────────────
// The husk split asks one question of the COMPLETING `review-round` agent-instance: did the agent
// actually run to the end of its turn? The answer depends on the agent-instance lifecycle the WORKER
// plugin (c8ctl-plugin-nano) drives, which changed under us: since jwulf/c8ctl-plugin-nano#318 a
// finished job leaves its instance in `IDLE` ("engine completes on process end") instead of sending
// `COMPLETED`. Reading only terminal statuses therefore classified EVERY no-commit round as a husk.
// This is the ONE canonical vocabulary; `agentInstanceRanStatuses.test.ts` pins it against what the
// plugin emits so the next lifecycle change fails CI instead of escalating in production.

/** Statuses meaning the agent run SETTLED — terminal states, plus `IDLE` (plugin #318: the agent
 * finished its turn and is parked until the engine completes it on process end). */
export const AGENT_INSTANCE_SETTLED_STATUSES: readonly string[] = [
  "COMPLETED",
  "COMPLETE",
  "DONE",
  "FINISHED",
  "FAILED",
  "TERMINATED",
  "IDLE",
];

/** Statuses meaning the agent is still mid-run. A husked instance is stuck in one of these with null
 * dates (jwulf/c8ctl-plugin-nano#230) — they never count as "the agent ran". */
export const AGENT_INSTANCE_IN_FLIGHT_STATUSES: readonly string[] = ["INITIALIZING", "THINKING", "TOOL_CALLING"];

/** The projection of an AgentInstance the classifier reads (structurally a subset of urban's
 * `AgentInstanceSummary`). */
export interface AgentInstanceRunView {
  readonly status?: string | null;
  readonly completionDate?: string | null;
  readonly metrics?: { readonly modelCalls?: number } | null;
}

/** Whether the COMPLETING attempt's agent-instance shows the agent RAN (→ `no-advance`, a human
 * question) rather than husked (→ bounded auto-retry). True when it carries a `completionDate`, or
 * a settled status. `IDLE` is only "ran" when the instance did real work: when the engine reports
 * metrics it must show at least one model call (an IDLE instance that never called the model never
 * took a turn — still a husk); absent metrics, the settled job that triggered this check is the
 * corroboration. */
export function agentInstanceRan(s: AgentInstanceRunView): boolean {
  if (typeof s.completionDate === "string" && s.completionDate.trim() !== "") return true;
  const status = (s.status ?? "").trim().toUpperCase();
  if (!AGENT_INSTANCE_SETTLED_STATUSES.includes(status)) return false;
  if (status === "IDLE") {
    const calls = s.metrics?.modelCalls;
    if (typeof calls === "number" && calls <= 0) return false;
  }
  return true;
}

// ── Red CI on a clean review (issue #988) ─────────────────────────────────────────────────────────
/** How many times a convergence loop auto-routes a clean-review/red-CI round to `senior:fix-ci`
 * before falling back to the human escalation. */
export const CONVERGE_CI_FIX_MAX = 2;

/** The CI picture {@link redCiRoute} reads (a structural subset of `PrState`). */
export interface CiView {
  readonly failingChecks: number;
  readonly failingCheckNames: readonly string[];
  readonly unresolvedThreads: number;
}

/** Whether a NO-ADVANCE round should route to `senior:fix-ci` instead of escalating: the review has
 * nothing left to address (zero unresolved threads, positively read) but at least one CI check is
 * failing, and the fix budget is not spent. `failingChecksList` is the `\n`-joined names (message /
 * envelope payloads are scalar-only) appended to the fix-ci prompt. An unreadable state, an unknown
 * thread count, or an unknown check count never routes — the human escalation stays the fallback. */
export function redCiRoute(
  state: CiView | null,
  ciFixRound: number | null | undefined,
  max: number = CONVERGE_CI_FIX_MAX,
): { route: boolean; failingChecksList: string } {
  const used = typeof ciFixRound === "number" && Number.isFinite(ciFixRound) && ciFixRound > 0 ? Math.floor(ciFixRound) : 0;
  if (!state || used >= max) return { route: false, failingChecksList: "" };
  if (state.unresolvedThreads !== 0) return { route: false, failingChecksList: "" };
  if (!(state.failingChecks > 0)) return { route: false, failingChecksList: "" };
  return { route: true, failingChecksList: state.failingCheckNames.join("\n") };
}

// ── Converged head on a no-advance round (issue #1018) ──────────────────────────────────────────
/** Whether a NO-ADVANCE `addressed` round is actually a CONVERGED PR and must route to the canonical
 * converge gate (→ scope → approval → persist-converged/merge, honouring autoMerge) instead of the
 * human no-progress escalation. "Addressed with no new commit" is legitimate when the reviewer's
 * remaining comments were answered/resolved by reply: zero unresolved threads (positively read) and
 * no failing check on the current head. Pending/absent checks (frugal CI) do not block here — the
 * merge stage owns required-check readiness and the `freshHeadRun` finalizer. An unreadable state, an
 * unknown thread count, any open thread, or any red check never routes (→ fix-ci or escalation). */
export function convergedHeadRoute(state: CiView | null): boolean {
  if (!state) return false;
  return state.unresolvedThreads === 0 && state.failingChecks === 0;
}

// ── `waiting` on an already-reviewed head (issue #1880) ─────────────────────────────────────────
/** One open review thread, projected to what the re-run brief lists. */
export interface OpenThread {
  readonly path: string | null;
  readonly body: string;
}

/** The current head's review picture: the commit the newest Copilot review was submitted against
 * (`null` = none / unknown) and the PR's unresolved review threads. */
export interface ReviewedHeadView {
  readonly reviewCommit: string | null;
  readonly openThreads: readonly OpenThread[];
}

/** Pure: did a `waiting` round wait for a review the current head ALREADY has? True only when the
 * round pushed nothing (head equals the round-entry head), the newest Copilot review was submitted
 * against that head, and at least one review thread is still open. Waiting for another review there
 * loops forever: the reviewer has nothing new to look at. Any unknown input fails OPEN (false). */
export function waitingOnReviewedHead(
  status: string | null | undefined,
  entryHead: string | null | undefined,
  currentHead: string | null | undefined,
  view: ReviewedHeadView | null,
): boolean {
  if (status !== "waiting" || !view) return false;
  const head = (currentHead ?? "").trim();
  const entry = (entryHead ?? "").trim();
  const reviewed = (view.reviewCommit ?? "").trim();
  if (head === "" || entry === "" || reviewed === "") return false;
  return head === entry && reviewed === head && view.openThreads.length > 0;
}

/** Where a `waiting` round on an already-reviewed head routes: re-run ONCE per head (the head the
 * previous re-run was for is `rerunHead`), then escalate. A new head starts afresh. */
export function waitingRerunRoute(rerunHead: string | null | undefined, currentHead: string): "rerun" | "escalate" {
  return (rerunHead ?? "").trim() === currentHead.trim() ? "escalate" : "rerun";
}

const THREAD_BODY_CAP = 600;

/** Pure: the prompt section handed to the re-run round — the open threads on the reviewed head. */
export function waitingRerunBrief(head: string, threads: readonly OpenThread[]): string {
  const items = threads.map((t, i) => {
    const body = t.body.trim().replace(/\s+/g, " ");
    const clipped = body.length > THREAD_BODY_CAP ? `${body.slice(0, THREAD_BODY_CAP)}…` : body;
    return `${i + 1}. ${t.path ? `\`${t.path}\`: ` : ""}${clipped}`;
  });
  return (
    "\n\n---\n\n## Open review threads on the current head\n\n" +
    `Your last round returned \`waiting\`, but head \`${head.slice(0, 12)}\` already has a Copilot review ` +
    `and these ${threads.length} review thread(s) are still open. Do NOT wait for another review: ` +
    "address each thread now (fix and push, or reply with a reason), then return `addressed`.\n\n" +
    items.join("\n") +
    "\n"
  );
}

/** Pure: the human question when the re-run also returned `waiting`. */
export function waitingRerunQuestion(head: string, openThreads: number): string {
  return (
    `The review round returned \`waiting\` twice on head \`${head.slice(0, 12)}\`, which Copilot has already ` +
    `reviewed, with ${openThreads} review thread(s) still open. The agent did not act on them. ` +
    "Answer with guidance for the next round, or resolve the threads yourself."
  );
}
