// pr.progress-check — the deterministic no-progress guard for the convergence loop.
//
// After a round is recorded (pr.persist-round), this step reads the PR's current head SHA and
// compares it to the head observed at the previous recorded round. An `addressed` round whose head
// did NOT advance pushed no commit, so requesting another Copilot review would loop on
// byte-identical code — the same comments, round after round, until the round cap escalates. It
// then classifies WHY (issue #786): a **husk** (no commit AND no terminal `review-round`
// agent-instance for the round — the producer harness died mid-run, jwulf/c8ctl-plugin-nano#230) is
// auto-re-run onto a healthy worker up to a bound before escalating; a **no-advance** (the agent DID
// run to a terminal instance but pushed nothing) escalates to a human straight away. The routing
// decision lives in app/roundProgress.ts, the single source of truth this worker, `gw-progress`, and
// `gw-husk` all mirror.
//
// Every other case returns `progressed:true` (continue): a `waiting` round (round 1, awaiting the
// first review) legitimately has no push; an advanced head means real work landed; and a head we
// could not read fails OPEN — the round cap and the review-wait timeout stay the safety nets so a
// transient GitHub hiccup can never fabricate a no-progress escalation.
import type { AgentInstanceSummary, AppApi, AppJobHandler } from "@nanobpm/urban";
import { closedPrIsGone } from "../../app/closeIntent.ts";
import { type HeadReader, makeDefaultReadHead } from "../../app/currentHead.ts";
import { designRulingFile, designRulingKind } from "../../app/designRuling.ts";
import { promoteUnlessKeptDraft } from "../../app/firstPushPromotion.ts";
import {
  classifyPrLiveness,
  compareCommits,
  type FirstPushDraftPromotion,
  fetchBranchHead,
  fetchLatestCopilotReview,
  fetchPrHead,
  fetchPrState,
  fetchReviewFindingHistory,
  fetchReviewThreads,
  type PrState,
  updateBranchRef,
} from "../../app/github.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { processInstanceActive } from "../../app/instanceLiveness.ts";
import { parsePr } from "../../app/prParse.ts";
import { abandonClosedPr } from "../../app/prTermination.ts";
import { readinessWaitKeyFor, transitionWithReadinessWait } from "../../app/readinessWait.ts";
import { CHURN_WINDOW, detectChurn, type ReviewFindingHistory } from "../../app/roundChurn.ts";
import {
  agentInstanceRan,
  CONVERGE_CI_FIX_MAX,
  convergedHeadRoute,
  decideProgress,
  isAddressedStatus,
  type ReviewedHeadView,
  redCiRoute,
  waitingOnReviewedHead,
  waitingRerunBrief,
  waitingRerunQuestion,
  waitingRerunRoute,
} from "../../app/roundProgress.ts";
import { serialSection } from "../../app/serialTx.ts";
import { WorldStore } from "../../app/world/index.ts";
import { attemptNoAdvanceSelfHeal, type SelfHealResult } from "../../app/world/selfHeal.ts";
import type { WorkerInputs, WorkerOutputs } from "../../nano-generated/worker-io.d.ts";

// Input/output typed off the model data envelopes (`PrProgressCheckIn` / `PrProgressCheckOut` in
// convergence-loop.bpmn), the single source of truth for this worker's wire contract (ADR 0040).
type In = WorkerInputs["pr.progress-check"];
type Out = WorkerOutputs["pr.progress-check"];

/** The outcome of an agent-work corroboration, optionally carrying the ATTEMPT WATERMARK it
 * consumed. `work` is the husk verdict decideProgress routes on (`true` no-advance / `false` husk /
 * `null` unknown). `consumedKey` — when present — is the greatest `review-round` instance key this
 * read has now ACCOUNTED FOR; the handler persists it (`last_progress_agent_watermark`) so the NEXT
 * round can tell a freshly-registered attempt from a historical one (see {@link agentWorkFromEngine}
 * and Copilot PR #789). A bare `boolean | null` return (the injected test readers) carries no
 * watermark and leaves the persisted one untouched. */
export interface AgentWorkObservation {
  readonly work: boolean | null;
  readonly consumedKey?: string | null;
}

// Corroborates whether a no-advance `addressed` round produced DURABLE agent work: `true` when the
// completing `review-round` element-instance ran to a terminal agent-instance (→ `no-advance`),
// `false` when the completing attempt husked — a non-terminal `review-round` instance is present, OR
// the completing attempt registered NO instance at all on a channel-present engine (→ `husk`),
// `null` when the read is UNAVAILABLE (the engine has no AgentInstance channel, or the read threw →
// `no-advance`, never an auto-retry). May return a bare verdict or an {@link AgentWorkObservation}
// that also carries the consumed attempt watermark. Injectable for tests; the default is
// availability- and attempt-aware over the engine's AgentInstance channel (see {@link
// agentWorkFromEngine}). `priorWatermark` is the greatest `review-round` instance key an earlier
// progress-check already accounted for, so a current pre-registration husk is not masked by a prior
// round's terminal instance. The `round` argument is retained for the reader contract but no longer
// participates in the decision — correlation is by the COMPLETING element-instance, not an aggregate
// round count (#786).
export type AgentWorkReader = (
  processInstanceKey: string | null | undefined,
  round: number,
  priorWatermark?: string | null,
) => Promise<boolean | null | AgentWorkObservation>;

/** Normalize a reader's return (a bare verdict, or a full {@link AgentWorkObservation}) to the
 * observation shape the handler threads: an injected `boolean | null` carries no watermark. */
function normalizeAgentWork(raw: boolean | null | AgentWorkObservation | undefined): AgentWorkObservation {
  if (raw === true || raw === false || raw === null || raw === undefined) {
    return { work: raw ?? null };
  }
  return raw;
}

/** Re-exported from {@link ../../app/currentHead.ts} (the single canonical implementation of the
 * branch-ref-over-stale-`head.sha` head reader, #786/#799) so existing importers of these symbols
 * from this worker keep resolving without a duplicated copy — the poller in `app/service.ts` binds
 * the same reader from `currentHead.ts` directly. */
export { type HeadReader, makeDefaultReadHead };

const defaultReadHead: HeadReader = makeDefaultReadHead({ fetchPrHead, fetchBranchHead });

/** Attempt the no-advance self-heal (#818): reconcile a recorded push-checkpoint against the PR head
 * and fast-forward the head onto it when safe. Injectable so tests never touch git/network; the
 * default binds the real `WorldStore` (over `app.data`) + GitHub transport with the env credential
 * (the same `process.env.GITHUB_TOKEN` default the head reader uses). See {@link
 * ../../app/world/selfHeal.ts}. */
export type SelfHealFn = (
  app: AppApi,
  repo: string,
  prNumber: number,
  prKey: string,
  currentHead: string,
  roundNo: number,
  processKey: string | null,
  stillOwns: () => Promise<boolean>,
) => Promise<SelfHealResult>;

const defaultSelfHeal: SelfHealFn = (app, repo, prNumber, prKey, currentHead, roundNo, processKey, stillOwns) => {
  const tok = process.env.GITHUB_TOKEN ?? "";
  const store = new WorldStore(app.data);
  return attemptNoAdvanceSelfHeal(
    {
      lastCheckpoint: (pk, run, rn) => store.lastCheckpointForRun(pk, run, rn),
      prHead: async (r, n) => {
        const h = await fetchPrHead(r, n, tok);
        return h ? { headRef: h.headRef, headRepo: h.headRepo } : null;
      },
      compare: (r, base, head) => compareCommits(r, base, head, tok),
      advanceHead: (r, branch, sha, expected) => updateBranchRef(r, branch, sha, tok, expected),
      stillOwns,
    },
    repo,
    prNumber,
    prKey,
    currentHead,
    roundNo,
    processKey,
  );
};

/** Parse a 64-bit engine key string to a `BigInt` for monotonic ordering; an absent/blank/malformed
 * key sorts oldest (`0n`). Engine keys are 64-bit, so a numeric `parseInt`/`Number` compare would
 * lose precision — `BigInt` compares them exactly. */
function engineKey(s: string | undefined | null): bigint {
  if (typeof s !== "string" || s.trim() === "") return 0n;
  try {
    return BigInt(s.trim());
  } catch {
    return 0n;
  }
}

/** The monotonic recency key that orders an AgentInstance by creation: the GREATEST of its occupancy
 * `elementInstanceKeys` (the `review-round` element-instance keys the engine mints per attempt),
 * falling back to its `agentInstanceKey`. Engine keys increase with creation, so the instance with
 * the greatest recency key is the most-recently-created — the COMPLETING attempt in the
 * single-threaded review-round loop. */
function recencyKey(s: AgentInstanceSummary): bigint {
  let max = engineKey(s.agentInstanceKey);
  for (const k of s.elementInstanceKeys ?? []) {
    const v = engineKey(k);
    if (v > max) max = v;
  }
  return max;
}

/** Default agent-work corroboration — AVAILABILITY-AWARE and correlated to the COMPLETING
 * `review-round` element-instance (issue #786, Option 1):
 *
 *  • AVAILABILITY PROBE (ADR 0056 fail-safe) — TWO-TIER, because an empty `review-round` search is
 *    AMBIGUOUS. `review-round` is an external-agent `serviceTask`: the engine creates an ORDINARY
 *    job and the WORKER registers its AgentInstance via `CreateAgentInstance` (nanobpmn engine-core
 *    `bpmn.rs`; a husked round is "a COMPLETED job that minted no AgentInstance", `event.rs`). So a
 *    completing review-round job that HUSKED *before the worker registered* mints NO instance — an
 *    empty scoped search is then a genuine husk, NOT proof of an absent channel. Distinguish the two
 *    with a process-instance-WIDE probe: (a) scoped `review-round` search non-empty → classify it
 *    (below); (b) scoped empty BUT the process instance has ANY agent instance at all (e.g.
 *    `classify-scope`, or an earlier round) → the channel is provably PRESENT, so a review-round
 *    that minted nothing is a genuine HUSK (`false`, auto-retry under the cap); (c) scoped empty AND
 *    the whole process instance has NO agent instance → the channel is UNKNOWN/ABSENT (the testkit
 *    WASM double, or a non-agentic engine) → `null` → `no-advance`, never an auto-retry, so a
 *    channel-absent engine can't loop. (The irreducible residual: the VERY FIRST agent task in a
 *    process husking before registering, with zero prior instances anywhere, is indistinguishable
 *    from an absent channel and fails safe to `no-advance` — a human resume, not a wedge.)
 *
 *  • CORRELATION to the COMPLETING attempt via an ATTEMPT WATERMARK (Copilot PR #789). Once the
 *    channel is known present, the newest `review-round` instance is NOT necessarily the completing
 *    attempt: because a pre-registration husk mints NOTHING, a current attempt that husks before
 *    registering leaves the newest instance pointing at an EARLIER, terminal attempt — which, read
 *    naively, would classify as `no-advance` and bypass the bounded husk retry. So the completing
 *    attempt is correlated against `priorWatermark`: the greatest `review-round` instance key an
 *    earlier progress-check already accounted for. (a) A `review-round` instance NEWER than the
 *    watermark exists ⇒ the current attempt DID register ⇒ classify that newest instance — terminal
 *    ⇒ `no-advance` (`true`), non-terminal ⇒ the completing attempt husked (`false`) — and consume
 *    it (advance the watermark to its key). (b) NO instance newer than the watermark ⇒ the current
 *    attempt registered nothing new ⇒ it husked pre-registration ⇒ `husk` (`false`, auto-retry),
 *    leaving the watermark where it is. Each attempt (initial, review-loop, answer-loop resume, husk
 *    retry) re-enters `review-round` as a FRESH element-instance with a strictly greater monotonic
 *    key (its `elementInstanceKeys`, else its `agentInstanceKey`; see {@link recencyKey}), so "newer
 *    than the watermark" is exactly "a not-yet-accounted-for attempt". A stale terminal instance
 *    from an earlier attempt can therefore neither fabricate nor mask a current husk. The watermark
 *    is maintained on EVERY addressed round with a readable head (including progressing rounds), so a
 *    progressing round's fresh instance is consumed and can't be mistaken for the next round's
 *    completing attempt.
 *
 * Any read FAILURE degrades to `null` (unknown → `no-advance`, never an auto-retry), so a transient
 * read outage can never duplicate genuinely-completed agent work. */
function agentWorkFromEngine(engine: AppApi["engine"]): AgentWorkReader {
  return async (processInstanceKey, _round, priorWatermark): Promise<AgentWorkObservation> => {
    if (!processInstanceKey) return { work: null };
    try {
      const instances = await engine.searchAgentInstances({
        processInstanceKey: String(processInstanceKey),
        elementId: "review-round",
      });
      if (instances.length === 0) {
        // Two-tier availability probe (Copilot #789): the scoped search is empty, which is
        // AMBIGUOUS for an external-agent task (a pre-registration husk mints no instance). Probe
        // the process instance WIDE: if it holds ANY agent instance the channel is provably PRESENT,
        // so a review-round that minted nothing genuinely HUSKED (`false`); if it holds NONE the
        // channel is UNKNOWN/ABSENT → `null` (no-advance, never an auto-retry).
        const anyInProcess = await engine.searchAgentInstances({
          processInstanceKey: String(processInstanceKey),
        });
        return { work: anyInProcess.length === 0 ? null : false };
      }
      // Find the newest `review-round` instance (greatest monotonic engine key).
      let newest = instances[0];
      let newestKey = recencyKey(newest);
      for (const inst of instances) {
        const k = recencyKey(inst);
        if (k > newestKey) {
          newest = inst;
          newestKey = k;
        }
      }
      // ATTEMPT-WATERMARK correlation (Copilot #789): only an instance NEWER than the watermark is
      // the current, not-yet-accounted-for attempt. If none is newer, the completing attempt
      // registered nothing new — it husked before registering — even though a stale terminal instance
      // from an earlier attempt is still present. That is a genuine husk (auto-retry), NOT a
      // no-advance; classifying `newest` naively here would wrongly escalate it.
      const prior = engineKey(priorWatermark);
      if (newestKey <= prior) {
        return { work: false, consumedKey: priorWatermark ?? null };
      }
      // A fresh attempt registered: classify it (ran — terminal or IDLE, #988 — ⇒ no-advance, in-flight ⇒ husk) and
      // consume it so the next round can distinguish the attempt AFTER it from this one.
      return { work: agentInstanceRan(newest), consumedKey: newestKey.toString() };
    } catch {
      return { work: null };
    }
  };
}

/** Reads a PR's live GitHub state (#988): its lifecycle (merged / closed mid-round) and its CI +
 * unresolved-thread picture (a clean review blocked only by red CI routes to fix-ci). Injectable so
 * tests never touch GitHub; a `null` (unreadable) state fails OPEN to the pre-#988 behaviour. */
export type PrStateReader = (repo: string, prNumber: number) => Promise<PrState | null>;

const defaultReadPrState: PrStateReader = (repo, prNumber) =>
  fetchPrState(repo, prNumber, process.env.GITHUB_TOKEN ?? "", { withReviewThreads: true });

/** The CLOSED confirmation re-read bypasses the snapshot cache (PR #1791 review), so it cannot reuse the
 * initial read's snapshot. An injected reader is used as-is. */
const confirmReadPrState: PrStateReader = (repo, prNumber) =>
  fetchPrState(repo, prNumber, process.env.GITHUB_TOKEN ?? "", { withReviewThreads: true, fresh: true });

/** One recorded round, projected to what the churn-reset watermark needs: its number and when it ended
 * (else started). The churn signal itself comes from GitHub review findings (#1869), not rounds. */
export interface ChurnRound {
  readonly roundNo: number;
  readonly at: string | null;
  /** True for a round of an EARLIER convergence run of this PR. Such rows never feed the watermark;
   * the latest of their times marks where THIS run begins (#1869 review: `started_at` is stamped when a
   * round is persisted, after the agent finishes, so this run's own earliest round is no stable start). */
  readonly priorRun?: boolean;
}

/** One escalation on the PR, projected to the times the churn cutoff needs. */
export interface ChurnEscalation {
  readonly askedAt: string | null;
  readonly answeredAt: string | null;
  /** The escalation question. Optional: used only to find earlier churn escalations' files (#1871). */
  readonly question?: string | null;
}

/** The files earlier ANSWERED churn escalations on this PR named (issue #1871). A new churn on one of
 * them is a repeat: the escalation then asks the changed question instead of offering a retry. Pure. */
export function answeredChurnFiles(escalations: readonly ChurnEscalation[]): Set<string> {
  const out = new Set<string>();
  for (const e of escalations) {
    if (!e.answeredAt || designRulingKind(e.question) !== "churn") continue;
    const f = designRulingFile(e.question);
    if (f !== undefined) out.add(f);
  }
  return out;
}

/** Reads a PR's escalations (any kind). Used to restart the churn window after a human answer. */
export type EscalationsReader = (prKey: string) => Promise<ChurnEscalation[]>;

/** Reads a PR's durable round history SCOPED to one convergence run. Used only to turn the run's
 * churn-reset watermark (`churn_escalated_round`) into a time. Injectable for tests. */
export type RoundsReader = (prKey: string, processInstanceKey: string | null | undefined) => Promise<ChurnRound[]>;

/** Reads the PR's inline review-finding history (#1869). `null` = unreadable → churn fails open. */
export type FindingsReader = (repo: string, prNumber: number) => Promise<ReviewFindingHistory | null>;

/** Reads the current head's review picture (issue #1880): the newest Copilot review's commit and the
 * PR's open review threads. `null` = unreadable → the waiting-on-reviewed-head check fails open. */
export type ReviewedHeadReader = (repo: string, prNumber: number) => Promise<ReviewedHeadView | null>;

const defaultReadReviewedHead: ReviewedHeadReader = async (repo, prNumber) => {
  const token = process.env.GITHUB_TOKEN ?? "";
  const review = await fetchLatestCopilotReview(repo, prNumber, token);
  if (review === null) return null;
  const threads = await fetchReviewThreads(repo, prNumber, token);
  if (threads === null) return null;
  return {
    reviewCommit: review.commitId,
    openThreads: threads.filter((t) => !t.isResolved).map((t) => ({ path: t.path, body: t.bodies[0] ?? "" })),
  };
};

const defaultReadFindings: FindingsReader = (repo, prNumber) =>
  fetchReviewFindingHistory(repo, prNumber, process.env.GITHUB_TOKEN ?? "");

/** Project raw `rounds` rows to {@link ChurnRound}, SCOPED to one convergence run. Pure and exported so
 * the run-scoping rule can be tested directly. When `processInstanceKey` is known, every row not stamped
 * with it (another run's, or a legacy NULL-key row) is flagged `priorRun` — it marks where this run begins
 * but never feeds the watermark; when absent the whole history counts as this run. */
export function projectRunScopedRounds(
  rows: ReadonlyArray<{
    round_no: number;
    started_at?: string | null;
    ended_at?: string | null;
    process_instance_key?: string | null;
  }>,
  processInstanceKey: string | null | undefined,
): ChurnRound[] {
  const key = processInstanceKey != null ? String(processInstanceKey) : null;
  return rows.map((r) => ({
    roundNo: r.round_no,
    at: r.ended_at ?? r.started_at ?? null,
    ...(key !== null && r.process_instance_key !== key ? { priorRun: true } : {}),
  }));
}

/** The churn window's lower bound: only findings created after it count (#1869). It is the latest of
 * (a) the start of this convergence run (the end of the latest earlier run's last round), so a resubmission never
 * counts findings from an earlier run, (b) the churn-reset watermark time, and (c) the latest human
 * answer to any escalation raised during this run, so an answered `needs_input`/`blocked` hold also
 * restarts the window. `null` when a watermark is set but its time cannot be found (fail OPEN). Pure. */
export function churnCutoffMs(
  rounds: readonly ChurnRound[],
  watermarkRound: number,
  escalations: readonly ChurnEscalation[],
): number | null {
  const reset = churnResetAfterMs(rounds, watermarkRound);
  if (reset === null) return null;
  // This run begins where the latest earlier run's last round ended; with no earlier run every finding
  // on the PR belongs to this run (including those reviewed before its first round was persisted).
  let runStart: number | null = null;
  for (const r of rounds) {
    if (!r.priorRun) continue;
    const t = Date.parse(r.at ?? "");
    if (!Number.isNaN(t) && (runStart === null || t > runStart)) runStart = t;
  }
  let cutoff = Math.max(reset, runStart ?? 0);
  for (const e of escalations) {
    const asked = Date.parse(e.askedAt ?? "");
    const answered = Date.parse(e.answeredAt ?? "");
    if (Number.isNaN(answered)) continue;
    // Only an escalation raised in THIS run; with an unknown run start every answer counts.
    if (runStart !== null && (Number.isNaN(asked) || asked < runStart)) continue;
    if (answered > cutoff) cutoff = answered;
  }
  return cutoff;
}

function defaultReadEscalations(app: AppApi): EscalationsReader {
  return async (prKey) => {
    const tbl = app.data.table<{ pr_key: string; asked_at?: string | null; answered_at?: string | null; question?: string | null }>(
      "escalations",
      "id",
    );
    const rows = await tbl.find({ pr_key: prKey });
    return rows.map((r) => ({ askedAt: r.asked_at ?? null, answeredAt: r.answered_at ?? null, question: r.question ?? null }));
  };
}

/** The churn-reset time: the latest recorded time of any round at or before the watermark round (the
 * round the answered churn escalation fired on). 0 when there is no watermark. `null` when a watermark
 * exists but no matching round time can be found — the caller then fails OPEN (no churn). Pure. */
export function churnResetAfterMs(rounds: readonly ChurnRound[], watermarkRound: number): number | null {
  if (watermarkRound <= 0) return 0;
  let max: number | null = null;
  for (const r of rounds) {
    if (r.priorRun || r.roundNo > watermarkRound) continue;
    const t = Date.parse(r.at ?? "");
    if (!Number.isNaN(t) && (max === null || t > max)) max = t;
  }
  return max;
}

/** Default round-history reader over the canonical `rounds` table, scoped via {@link projectRunScopedRounds}. */
function defaultReadRounds(app: AppApi): RoundsReader {
  return async (prKey, processInstanceKey) => {
    const tbl = app.data.table<{
      pr_key: string;
      round_no: number;
      started_at?: string | null;
      ended_at?: string | null;
      process_instance_key?: string | null;
    }>("rounds", "id");
    const rows = await tbl.find({ pr_key: prKey });
    return projectRunScopedRounds(rows, processInstanceKey);
  };
}

/** Promotes the implement agent's first-push draft PR to ready for review (issue #846) when the round
 * parks on `waiting_review` — i.e. AFTER the first-push local adversarial pass, so a repo whose Copilot
 * ruleset auto-reviews non-draft PRs on open only sees the hardened head. A no-op for any PR that is not
 * an nwf first-push draft. Injectable so tests never touch GitHub. */
export type DraftPromoter = (
  repo: string,
  prNumber: number,
  stillOwns: () => Promise<boolean>,
) => Promise<FirstPushDraftPromotion>;

const defaultPromoteDraft: DraftPromoter = (repo, prNumber, stillOwns) => promoteUnlessKeptDraft(repo, prNumber, stillOwns);

/** Build the handler with injectable readers (see {@link HeadReader} / {@link AgentWorkReader}). The
 * default export binds the real GitHub reader; the agent-work reader defaults to the engine's
 * AgentInstance channel when not injected. Tests inject stubs. */
export function makeHandler(deps: {
  readHead: HeadReader;
  readAgentWork?: AgentWorkReader;
  selfHeal?: SelfHealFn;
  readRounds?: RoundsReader;
  readFindings?: FindingsReader;
  readEscalations?: EscalationsReader;
  readPrState?: PrStateReader;
  promoteDraft?: DraftPromoter;
  readReviewedHead?: ReviewedHeadReader;
}): AppJobHandler<In, Out> {
  return async (job, app) => {
    const { prKey, status, repo, prNumber, round, huskRetries, roundEntryHead, reviewWaitCutoff, ciFixRound, waitingRerunHead } =
      job.variables;
    const jobKey = job.jobKey;

    const prs = app.data.table<{
      pr_key: string;
      process_key: string | null;
      last_round_head: string | null;
      status: string | null;
      updated_at: string | null;
      last_progress_job_key: string | null;
      last_progress_result: string | null;
      last_progress_agent_watermark: string | null;
      churn_escalated_round: number | null;
    }>("pull_requests", "pr_key");
    // Read through the process-wide write queue (#1593 review): a plain read on the shared connection
    // could observe another handler's UNCOMMITTED park (its idempotency stamp) and replay a wait key
    // that a rollback then never arms. Inside `serialSection` no `serialTx` is open, so this sees
    // only committed state.
    const row = await serialSection(() => prs.get(prKey));

    // REDELIVERY REPLAY GUARD (Copilot #789 / engine at-least-once delivery). A job whose
    // side-effects landed but whose completion-ack was lost is redelivered with the SAME job key.
    // Replaying the recorded outcome — instead of re-deriving against the now-advanced
    // `last_round_head` baseline — stops a redelivered PROGRESSED round from reading its own
    // just-written head as "no advance" and mis-escalating an already-progressed round. A husk
    // auto-retry re-enters `review-round` as a NEW job key, so it is never mistaken for a redelivery.
    // The stamp and the baseline advance are written in ONE atomic row update (see `commit` below),
    // so this guard can never disagree with the baseline it replays against.
    if (jobKey && row?.last_progress_job_key === jobKey && typeof row.last_progress_result === "string") {
      app.log.info("progress-check decision replayed for a redelivered job", { prKey, jobKey, result: row.last_progress_result });
      // biome-ignore lint/plugin: replay a worker outcome persisted as JSON in the idempotency stamp.
      return JSON.parse(row.last_progress_result) as Out;
    }

    // The SINGLE atomic terminal write for this delivery. It advances the head baseline (when a head
    // was read), applies the resting status effect, and stamps the idempotency key + serialized
    // outcome. Folding all three into one row update is what makes the observation and the decision
    // atomic (Copilot #789): a redelivery either sees the whole record (→ replay above) or none of
    // it (→ recompute from the un-advanced baseline → same decision), never a half-state. It is also
    // the single writer of the review-wait park (#786) — persist-round no longer sets
    // `waiting_review`, so the row rests on its running `converging` status until exactly one write
    // here resolves it, and the poller never sees a transient `waiting_review` for a husk-retry round.
    // PROCESS-INSTANCE FENCE (Copilot #789). A straggler progress-check from a SUPERSEDED
    // convergence instance can slip past the replay guard (its idempotency stamp was cleared when
    // `submitPr` re-opened the PR) and reach here AFTER `submitPr` has reset the per-run fields and
    // started a NEW convergence instance. Its stale baseline / status / watermark / result must not
    // clobber the fresh run (which could be parked on `waiting_review` or replay stale output) — nor
    // may it mutate GitHub with the old run's checkpoint (see the self-heal fence below).
    // Re-read the row's CURRENT owner and report whether this job's own `processInstanceKey` no
    // longer owns the row — the straggler's token lives in a terminated instance. Fail open (not
    // superseded) when either key is absent (an older instance, or a row whose `process_key` is not
    // yet seeded) so normal single-run behaviour is untouched. Compare as strings — `process_key` is
    // persisted via `String(processInstanceKey)`, and a job key can arrive numeric.
    // Read-outcome diagnostics surfaced by the decision log in `commit` (#1032).
    const diag: { prStateRead: "ok" | "failed" | "not-read"; headRead: "ok" | "failed" | "not-read" } = {
      prStateRead: "not-read",
      headRead: "not-read",
    };
    const isSuperseded = async (): Promise<boolean> => {
      const currentOwner = (await prs.get(prKey))?.process_key ?? null;
      const jobOwner = job.processInstanceKey ?? null;
      return currentOwner !== null && jobOwner !== null && String(currentOwner) !== String(jobOwner);
    };
    const commit = async (
      rawOut: Out,
      opts: {
        head?: string | null;
        status?: "waiting_review" | "converging" | "merged";
        agentWatermark?: string | null;
        churnEscalatedRound?: number;
        /** The review-wait start to stamp instead of "now" (issue #923 review): the converge-gate
         * emits `reviewWaitCutoff` (the time of ITS review read) when it signals `reviewStale`, so
         * a head-current review that lands in the window between that read and this park still
         * satisfies `pollReviews`' `submitted_at >= waiting_since` filter instead of being
         * discarded — closing the arrival-window race that otherwise re-solicits and times out
         * despite a valid verdict already sitting unconsumed on the PR. */
        waitingSince?: string;
      },
    ): Promise<Out> => {
      // Always emit the #988 route flags so a prior round's `ciRed`/`prGone` can never linger in
      // process scope and mis-route this round at `gw-progress`/`gw-husk`.
      // Issue #1407: a park arms a per-wait `readiness-ready` correlation key, deterministic in this
      // job so a redelivery (or a replay of this recorded result) re-arms the same one. The wait's
      // release clears it again (`consumeReview` / the assessment release, and the catch events).
      const waitKey = opts.status === "waiting_review" && jobKey ? readinessWaitKeyFor(prKey, jobKey) : "";
      const out: Out = { ciRed: false, convergedHead: false, prGone: "", ...rawOut, ...(waitKey !== "" ? { readinessWaitKey: waitKey } : {}) };
      const ts = new Date().toISOString();
      // Re-check ownership immediately before the write and drop it when this job no longer owns the
      // row — acking without persisting is correct (the straggler's token is in a terminated instance).
      const superseded = await isSuperseded();
      // ONE decision log per delivery (#1032): the routing outcome gw-progress/gw-husk will read, the
      // reason, and whether the PR state read succeeded — so a surprising route (e.g. an escalation on
      // a converged head) can be diagnosed from logs instead of from post-hoc process variables.
      app.log.info("progress-check decision", {
        prKey,
        round,
        jobKey,
        processInstanceKey: job.processInstanceKey ?? null,
        progressed: out.progressed,
        // The converged-head / red-CI routes return without `noProgressReason`, but both are only
        // reached on a `no-advance` decision — recover it so the log never says `reason: null`.
        reason: out.noProgressReason ?? (out.convergedHead || out.ciRed ? "no-advance" : null),
        huskRetry: out.huskRetry ?? null,
        convergedHead: out.convergedHead,
        ciRed: out.ciRed,
        prGone: out.prGone,
        prStateRead: diag.prStateRead,
        headRead: diag.headRead,
        superseded,
      });
      if (superseded) {
        return out;
      }
      // Park the row AND arm its wait in ONE owner-fenced transaction (#1593 review): a cancel/resubmit
      // that replaced the owner after the check above must never have its armed key overwritten by
      // this stale job — the fence re-checks ownership atomically with both writes.
      const parked = await transitionWithReadinessWait(app.data, prKey, {
        owner: job.processInstanceKey != null ? String(job.processInstanceKey) : null,
        ...(jobKey ? { stamp: { jobKey: String(jobKey) } } : {}),
      }, waitKey !== "" ? waitKey : undefined, {
        // Only overwrite the baseline when we actually read a head, so a null (unreadable) head
        // never clobbers a good `last_round_head`.
        ...(opts.head ? { last_round_head: opts.head } : {}),
        ...(opts.status === "waiting_review"
          ? { status: "waiting_review", waiting_since: opts.waitingSince ?? ts }
          : {}),
        ...(opts.status === "converging" ? { status: "converging" } : {}),
        ...(opts.status === "merged" ? { status: "merged" } : {}),
        // Advance the attempt watermark ONLY when an agent-work read consumed a `review-round`
        // instance (Copilot #789); `undefined` leaves the persisted watermark untouched (an
        // unreadable head, a non-addressed round, or an injected bare-verdict reader), so the next
        // round still correlates against the last real attempt.
        ...(opts.agentWatermark !== undefined ? { last_progress_agent_watermark: opts.agentWatermark } : {}),
        // Stamp the run-scoped churn-reset watermark when a churn escalation is raised (#870), so the
        // human-answer resume — which re-enters the SAME numeric round and writes no `blocked` row —
        // restarts the churn clock instead of re-raising the identical question on the resumed round.
        ...(opts.churnEscalatedRound !== undefined ? { churn_escalated_round: opts.churnEscalatedRound } : {}),
        ...(jobKey ? { last_progress_job_key: jobKey, last_progress_result: JSON.stringify(out) } : {}),
        updated_at: ts,
      });
      if (!parked) {
        // A concurrent delivery of the SAME job may have committed a different outcome first, and the
        // generation fence then rejected this one (#1593 review). Returning our own un-persisted
        // outcome could hand the engine a `readinessWaitKey` that was never armed while the row rests
        // elsewhere — so replay the committed result of this job when there is one.
        const committed = jobKey ? await serialSection(() => prs.get(prKey)) : null;
        if (jobKey && committed?.last_progress_job_key === jobKey && typeof committed.last_progress_result === "string") {
          app.log.info("progress-check decision replayed after a concurrent delivery won the park", { prKey, jobKey });
          // biome-ignore lint/plugin: replay a worker outcome persisted as JSON in the idempotency stamp.
          return JSON.parse(committed.last_progress_result) as Out;
        }
        return out;
      }
      // Issue #846: the park is the point where the first-push adversarial pass is done (clean or out
      // of passes) and the poller starts soliciting Copilot — un-draft the implement agent's
      // first-push draft now. Best-effort: a failure never blocks the park.
      if (opts.status === "waiting_review") {
        const target = parsePr(prKey);
        const pRepo = repo ?? target?.repo;
        const pNumber = typeof prNumber === "number" ? prNumber : target?.number;
        if (pRepo && typeof pNumber === "number") {
          const promoted = await (deps.promoteDraft ?? defaultPromoteDraft)(pRepo, pNumber, async () => !(await isSuperseded()) && (await processInstanceActive(app.engine, job.processInstanceKey))).catch((): FirstPushDraftPromotion => "failed");
          if (promoted !== "not-applicable") app.log.info("progress-check first-push draft promotion", { prKey, promoted });
        }
      }
      return out;
    };

    // Prefer the carried repo/prNumber; fall back to parsing the canonical `owner/repo#N` prKey so
    // an older in-flight instance (or a process-variable regression) still resolves a target. If
    // neither yields one, fail open rather than guess — but still park for review, since the loop
    // proceeds to wait-review and the poller must watch this PR.
    const parsed = parsePr(prKey);
    const ghRepo = repo ?? parsed?.repo;
    const ghNumber = typeof prNumber === "number" ? prNumber : parsed?.number;
    // The review-wait start to stamp on a park. When the converge-gate signalled `reviewStale` it
    // emitted `reviewWaitCutoff` (the time of ITS review read); parking with `waiting_since` at that
    // cutoff — rather than "now" — lets a head-current review that landed in the read→park window
    // satisfy the wait (issue #923 review). Only a non-empty string is honoured; anything else
    // (absent on a normal round, or a malformed value) falls back to the park time.
    const waitCutoff =
      typeof reviewWaitCutoff === "string" && reviewWaitCutoff !== "" ? reviewWaitCutoff : undefined;
    if (!ghRepo || typeof ghNumber !== "number") {
      return commit(
        { progressed: true, huskRetries: 0 },
        { status: "waiting_review", ...(waitCutoff ? { waitingSince: waitCutoff } : {}) },
      );
    }

    // Read the head and record the baseline on EVERY round — including a non-addressed `waiting`
    // round — BEFORE the addressed-only escalation logic. The within-round baseline is now
    // `roundEntryHead` (captured by `pr.capture-head` before `review-round`); persisting each round's
    // exit head into `last_round_head` still matters as the FALLBACK baseline for an older in-flight
    // instance whose fixed flow predates capture-head, or when a capture read failed open to null.
    const currentHead = await deps.readHead(ghRepo, ghNumber).catch(() => null);
    // PR LIVENESS (#988). A human can merge or close the PR while a round is running; the loop must
    // then END (merged → converged/merged, closed → abandoned), never husk-retry or escalate against
    // a non-open PR. Re-read the live state every round; an unreadable state fails OPEN (null → open).
    const prState = await (deps.readPrState ?? defaultReadPrState)(ghRepo, ghNumber).catch(() => null);
    diag.headRead = currentHead ? "ok" : "failed";
    diag.prStateRead = prState ? "ok" : "failed";
    const readLiveness = classifyPrLiveness(prState);
    // PR #1791 review: a CLOSED read is terminal only through the ONE close-intent gate — nwf's own
    // close+reopen nudge (an intent present), or a PR reopened since the read, must not end the run and
    // block its recovery. An intent-read failure propagates (job retried), never abandons.
    // The confirming re-read's verdict is KEPT (PR #1864 review): CLOSED refreshed to MERGED ends as merged.
    // An unreadable re-read fails OPEN like the first read (PR #2101 review), never failing the job.
    let refreshed: ReturnType<typeof classifyPrLiveness> | null = null;
    const closedGone =
      readLiveness === "closed" &&
      (await closedPrIsGone(app.data, prKey, async () => {
        refreshed = classifyPrLiveness(await (deps.readPrState ?? confirmReadPrState)(ghRepo, ghNumber).catch(() => null));
        return refreshed === "closed";
      }, String(job.processInstanceKey)));
    const liveness = readLiveness !== "closed" || closedGone ? readLiveness : refreshed === "merged" ? "merged" : "open";
    if (liveness === "merged" || liveness === "closed") {
      app.log.info(`PR ${liveness} mid-round — ending the convergence loop without escalating (#988)`, {
        prKey,
        round,
      });
      if (liveness === "closed" && !(await isSuperseded())) {
        // OWNER-bound (PR #1791 review): a resubmission landing after `isSuperseded` must not be abandoned.
        await abandonClosedPr(
          app.data,
          prKey,
          "PR closed without merging during a convergence round",
          job.processInstanceKey != null ? { expectedOwner: String(job.processInstanceKey) } : {},
        ).catch(() => {});
      }
      return commit(
        { progressed: true, huskRetries: 0, prGone: liveness },
        { head: currentHead, ...(liveness === "merged" ? { status: "merged" as const } : {}) },
      );
    }

    // Baseline = the head captured by `pr.capture-head` at THIS round's entry, BEFORE `review-round`
    // ran (the `roundEntryHead` process variable). It is a within-round baseline, so it structurally
    // closes the no-baseline gap: a real push advances `currentHead` past it (→ progress, never a
    // false husk), and a husk that pushed nothing leaves `currentHead === roundEntryHead` (→ a
    // genuine no-advance, split into husk vs. no-advance by the agent-instance corroboration).
    // capture-head publishes the EMPTY string when it could not read the entry head (its "unknown"
    // sentinel) — treat that as no round-entry baseline and fall back to the persisted prior-round
    // head (an OLDER in-flight instance whose fixed flow lacks capture-head resolves the var to
    // undefined and lands here too). Absent both, the no-advance path fails open (see decideProgress).
    const previousHead =
      typeof roundEntryHead === "string" && roundEntryHead !== ""
        ? roundEntryHead
        : (row?.last_round_head ?? null);

    // Round numbers are 1-based; coerce a missing/invalid `round` to a positive 1. The round no
    // longer gates the agent-work corroboration (correlation is by the completing element-instance,
    // not an aggregate round count — #786); it only tunes the human-facing escalation question.
    const roundNo = typeof round === "number" && round > 0 ? Math.floor(round) : 1;
    // Corroborate durable agent work on EVERY round — the addressed rounds AND the non-addressed
    // `waiting` round, AND even a round whose head could not be read. The husk verdict itself is only
    // consulted when the head did not advance past the round-entry baseline, but the read must ALSO
    // run to MAINTAIN THE ATTEMPT WATERMARK (Copilot
    // #789): every round runs `review-round` BEFORE this progress-check
    // (`…→review-round→gw-status→…→check-progress`), registering a fresh `review-round` instance that
    // must be CONSUMED into the watermark, else the NEXT round's pre-registration husk would see that
    // stale terminal instance as "newer than the watermark" and mis-escalate as no-advance. This
    // includes the `waiting` round (Copilot #789 worker.ts:329): a `waiting` round's own review runs
    // and can leave a terminal instance, so if its progress-check returned early WITHOUT consuming it,
    // the first addressed round's pre-registration husk would inherit that unconsumed terminal
    // instance and bypass the bounded husk retry. It ALSO includes a round whose CURRENT HEAD could
    // not be read (Copilot #789): the head-diff fails open regardless, but if that GitHub outage
    // coincided with a round whose review DID register a terminal instance, skipping the agent read
    // would leave that instance UNCONSUMED — a later pre-registration husk would then see it as newer
    // than the stale watermark and mis-classify itself as no-advance. So read the channel here too and
    // let a successful read advance the watermark even when the head is unreadable.
    const readAgentWork = deps.readAgentWork ?? agentWorkFromEngine(app.engine);
    const priorWatermark = row?.last_progress_agent_watermark ?? null;
    const observation = normalizeAgentWork(
      await readAgentWork(job.processInstanceKey, roundNo, priorWatermark).catch(() => null),
    );
    const agentWorkObserved = observation.work;
    // The watermark to persist: the key this read consumed (a fresh attempt), else undefined so the
    // stored one is left untouched (an unreadable head or an injected bare-verdict reader).
    const agentWatermark = observation.consumedKey;

    // Only an `addressed` round claims a push, so only it can be a no-progress round — and a
    // blank/unknown status counts as `addressed` here (gw-status defaults it down the addressed arm
    // and pr.persist-round records a missing status as `addressed`), so it is the safe-default trap
    // this guard exists for. An explicitly recognized non-addressed status (`waiting`, etc.)
    // legitimately has no push and always continues to the review wait — after the baseline write.
    // Park it for review (persist-round no longer does), but still advance the attempt watermark so a
    // following addressed husk isn't masked by this round's own review instance (Copilot #789).
    if (!isAddressedStatus(status)) {
      // WAITING ON AN ALREADY-REVIEWED HEAD (issue #1880). A `waiting` round that pushed nothing while
      // the current head already has a Copilot review with open threads is waiting for a review that
      // already landed: parking for another one loops until the round cap. Re-run the round once with
      // the open threads in its prompt (no review request — the row stays `converging`), then escalate.
      // LEGACY-DEFINITION GUARD: only a definition with the `f_waitingRerun` arm seeds
      // `waitingRerunCapable`; an older in-flight instance keeps the normal review wait.
      if (status === "waiting" && currentHead && job.variables.waitingRerunCapable === true) {
        const view = await (deps.readReviewedHead ?? defaultReadReviewedHead)(ghRepo, ghNumber).catch(() => null);
        if (waitingOnReviewedHead(status, previousHead, currentHead, view) && view) {
          // The re-run is keyed by head: a head already re-run once escalates; a new head starts afresh.
          if (waitingRerunRoute(waitingRerunHead, currentHead) === "rerun") {
            app.log.info("waiting round on an already-reviewed head — re-running with its open threads (#1880)", {
              prKey,
              round: roundNo,
              openThreads: view.openThreads.length,
            });
            return commit(
              {
                progressed: false,
                huskRetries: 0,
                huskRetry: false,
                waitingRerun: true,
                waitingRerunHead: currentHead,
                waitingRerunBrief: waitingRerunBrief(currentHead, view.openThreads),
              },
              { head: currentHead, status: "converging", agentWatermark },
            );
          }
          return commit(
            {
              progressed: false,
              huskRetries: 0,
              huskRetry: false,
              noProgressReason: "waiting-reviewed-head",
              noProgressQuestion: waitingRerunQuestion(currentHead, view.openThreads.length),
            },
            { head: currentHead, agentWatermark },
          );
        }
      }
      return commit(
        { progressed: true, huskRetries: 0 },
        {
          head: currentHead,
          status: "waiting_review",
          agentWatermark,
          ...(waitCutoff ? { waitingSince: waitCutoff } : {}),
        },
      );
    }

    const decision = decideProgress(
      status,
      previousHead,
      currentHead,
      roundNo,
      agentWorkObserved,
      typeof huskRetries === "number" ? huskRetries : null,
    );

    const out: Out = {
      progressed: decision.progressed,
      huskRetries: decision.huskRetries,
      ...(decision.huskRetry !== undefined ? { huskRetry: decision.huskRetry } : {}),
      ...(decision.reason !== undefined ? { noProgressReason: decision.reason } : {}),
      ...(decision.question !== undefined ? { noProgressQuestion: decision.question } : {}),
    };

    // Resolve the row's resting status with the single atomic `commit`, now that the husk decision
    // is known — closing the persist-round→progress-check race (#786).
    if (decision.huskRetry === true) {
      // Husk auto-retry re-enters `review-round` immediately (it does NOT wait for a new review), so
      // keep the PR on the running `converging` aggregate: the poller must see an in-flight round,
      // not a `waiting_review` it would solicit a spurious Copilot review for (and pollJobActivation
      // treats only `converging` as live).
      return commit(out, { head: currentHead, status: "converging", agentWatermark });
    }
    if (decision.progressed) {
      // NON-CONVERGING CHURN guard (#870). The head DID advance (real commit), so the no-progress
      // guard correctly continues — but a contested surface whose findings never end keeps the loop
      // "progressing" every round without ever reaching a fixed point (e.g. a fail-closed analyzer
      // whose bypass forms are unbounded). Before parking for the next review, check the durable round
      // history: when the trailing run of consecutive `addressed` rounds keeps landing findings in the
      // SAME file over a window, escalate for a human SCOPE decision instead of looping to maxRounds.
      // Only on an addressed round with a readable head (a GitHub outage fails OPEN like everywhere
      // else — never fabricate a churn escalation); the round-history read fails open to no-churn too.
      if (currentHead && isAddressedStatus(status)) {
        // The signal is the PR's review findings per reviewed head (#1869); the round history is read
        // only to time the post-answer reset. Every read fails OPEN to no-churn.
        const watermark = row?.churn_escalated_round ?? 0;
        // A failed metadata read is NOT an empty result: it would drop the run / answered-hold boundary
        // and admit stale findings, so either failure skips churn detection (fails OPEN, #1869 review).
        const rounds = await (deps.readRounds ?? defaultReadRounds(app))(prKey, job.processInstanceKey).catch(() => null);
        const escalations = await (deps.readEscalations ?? defaultReadEscalations(app))(prKey).catch(() => null);
        const resetAfterMs = rounds === null || escalations === null ? null : churnCutoffMs(rounds, watermark, escalations);
        const history =
          resetAfterMs === null ? null : await (deps.readFindings ?? defaultReadFindings)(ghRepo, ghNumber).catch(() => null);
        const churn = detectChurn(history, CHURN_WINDOW, resetAfterMs ?? 0, answeredChurnFiles(escalations ?? []));
        if (churn.churning && churn.question) {
          app.log.info("non-converging churn detected — escalating for a human scope decision (#870)", {
            prKey,
            round: roundNo,
            file: churn.file,
            heads: churn.heads,
            findings: churn.findings,
            repeat: churn.repeat === true,
          });
          // Route to the SAME human escalation path the no-advance guard uses (gw-husk → default →
          // persist-escalation-noprogress, which renders `noProgressQuestion`): progressed:false with
          // huskRetry:false escapes the husk auto-retry straight to the human. Leave the status unset
          // (the escalation worker owns it) and advance the baseline + watermark, exactly as the
          // no-advance escalation `commit` below does. Also stamp the run-scoped churn-reset watermark
          // at THIS round so the human-answer resume restarts the churn clock (see detectChurn).
          return commit(
            {
              progressed: false,
              huskRetries: 0,
              huskRetry: false,
              noProgressReason: "churn",
              noProgressQuestion: churn.question,
            },
            { head: currentHead, agentWatermark, churnEscalatedRound: roundNo },
          );
        }
      }
      // Genuine progress → the loop parks at wait-review. THIS is the review-wait park, written only
      // once the husk retry has been ruled out, so a husk-retry round never transits `waiting_review`.
      return commit(out, {
        head: currentHead,
        status: "waiting_review",
        agentWatermark,
        ...(waitCutoff ? { waitingSince: waitCutoff } : {}),
      });
    }

    // NO-ADVANCE SELF-HEAL (#818, Layer 2). Before escalating to a human, reconcile the round's work
    // against the remote: a producer harness that provisioned the review shape wrong pushed the fix
    // to a throwaway fallback branch, so it IS reachable on the remote (recorded as a durable
    // push-checkpoint via the harness's `worldMarker`) but left the PR head un-advanced. If that
    // checkpoint SHA STRICTLY fast-forward-descends the current head, advance the head onto it and
    // continue the loop as real progress instead of parking a human — auto-recovering the exact
    // divergence that stranded nanobpm/nano-coder#26/#28. `currentHead` is non-null here (a null head
    // fails OPEN upstream via decideProgress and never reaches this escalation). Every non-heal
    // outcome (no checkpoint, not a fast-forward, a fork head, an unreadable/refused move) degrades
    // to escalation exactly as before — the self-heal is purely additive.
    if (currentHead) {
      // FENCE THE REF MUTATION (Copilot review on #818 / #819). The self-heal PATCHes the PR head on
      // GitHub — an irreversible side effect the atomic `commit` fence below can only guard for the
      // DB write, NOT for a mutation already made. A straggler from a SUPERSEDED instance (its stale
      // checkpoint would resurrect old work on a PR `submitPr` has since reopened under a new
      // `process_key`) must not move the head. Two layers guard this: (1) the run-scoped checkpoint
      // lookup — the self-heal reads `lastCheckpointForRun(prKey, jobProcessKey, roundNo)`, so a fresh
      // run never even sees the prior run's checkpoint; and (2) a cheap early-out here PLUS a LATE
      // ownership re-check threaded INTO the heal (`isSuperseded` inverted → `stillOwns`), evaluated
      // immediately before the ref PATCH, closing the check-to-mutation TOCTOU where a concurrent
      // `submitPr` supersedes this run DURING the heal's awaits. A skipped/abandoned heal falls
      // through to the escalation `commit`, which the same fence turns into a harmless ack-without-write.
      const jobProcessKey = job.processInstanceKey != null ? String(job.processInstanceKey) : null;
      if (!(await isSuperseded())) {
        const heal = await (deps.selfHeal ?? defaultSelfHeal)(
          app,
          ghRepo,
          ghNumber,
          prKey,
          currentHead,
          roundNo,
          jobProcessKey,
          async () => !(await isSuperseded()),
        ).catch((): SelfHealResult => ({ healed: false }));
        if (heal.healed && heal.sha) {
          app.log.info("no-advance self-heal advanced PR head to a reachable push-checkpoint", {
            prKey,
            round: roundNo,
            from: currentHead,
            to: heal.sha,
          });
          // Advance the baseline to the newly-pushed head and park at wait-review as genuine progress
          // (husk counter reset), so the poller solicits the next Copilot review against the healed head.
          return commit(
            { progressed: true, huskRetries: 0 },
            {
              head: heal.sha,
              status: "waiting_review",
              agentWatermark,
              ...(waitCutoff ? { waitingSince: waitCutoff } : {}),
            },
          );
        }
      }
    }

    // CONVERGED HEAD (#1018). "Addressed" with no new commit is legitimate when the remaining review
    // comments were answered/resolved by reply. Re-evaluate the convergence picture on the CURRENT
    // head before escalating: zero unresolved threads and no failing check → route to the canonical
    // converge gate (scope → approval → merge, honouring autoMerge) instead of parking a human. An
    // open thread or a red check never takes this path. Only a real no-advance (never a husk).
    if (decision.reason === "no-advance" && convergedHeadRoute(prState)) {
      app.log.info("no-advance round on a converged head — routing to the converge gate instead of escalating (#1018)", {
        prKey,
        round: roundNo,
      });
      return commit(
        { progressed: false, huskRetries: 0, huskRetry: false, convergedHead: true },
        { head: currentHead, agentWatermark },
      );
    }

    // RED CI, CLEAN REVIEW (#988). A no-op review round can't fix a failing required check: when the
    // review has nothing left (no unresolved threads) but CI is red, route to `senior:fix-ci` (bounded
    // by CONVERGE_CI_FIX_MAX) instead of escalating a no-progress round. A husk keeps its own path.
    if (decision.reason === "no-advance") {
      const ci = redCiRoute(prState, typeof ciFixRound === "number" ? ciFixRound : null, CONVERGE_CI_FIX_MAX);
      if (ci.route) {
        app.log.info("clean review blocked by red CI — routing to fix-ci instead of escalating (#988)", {
          prKey,
          round: roundNo,
          failing: ci.failingChecksList,
        });
        return commit(
          { progressed: false, huskRetries: 0, huskRetry: false, ciRed: true, failingChecksList: ci.failingChecksList },
          { head: currentHead, status: "waiting_review", agentWatermark, ...(waitCutoff ? { waitingSince: waitCutoff } : {}) },
        );
      }
    }

    // The remaining outcome (progressed:false, huskRetry:false, no self-heal) escalates to a human;
    // the persist-escalation-noprogress worker owns the status, so leave it unset — but still advance
    // the baseline and stamp the idempotency record so a redelivered escalation replays instead of
    // recomputing.
    return commit(out, { head: currentHead, agentWatermark });
  };
}

const handler = makeHandler({ readHead: defaultReadHead });
export default retryingGithubWorker(handler);
