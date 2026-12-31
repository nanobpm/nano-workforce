// pr.landed-probe — the merge-queue landing timer fired (issue #933). Before escalating "did not
// land", re-read ground truth: the queue may have landed the PR after the poller's last `queued`
// pass but before (or exactly as) the `landedWaitTimeout` timer won the `eg-landed` race — e.g. a
// slow Mergify batch that merges right around the timeout, or a poller pass that errored/stalled
// on this PR. Escalating a landed PR forces a pointless human "retry", so the timeout arm routes
// through this probe and `gw-landed-probe` instead of straight to `merge-esc-landed`:
//   • landed  → mark-merged (never escalate a landed PR)
//   • evicted → arm-merge (re-run the mergeable gate, same as a `merge-evicted` message)
//   • queued  → eg-landed again (issue #1216: Mergify's comment or check run, or GitHub's native queue,
//               shows the PR still queued — a serial queue legitimately takes > 1 h, so the timeout
//               EXTENDS instead of escalating)
//   • waiting → merge-esc-landed (genuinely never landed — the #556 backstop), with `landedDetail`
//               quoting what Mergify last said, and `landedQueueSeen` telling the question whether
//               the PR was ever seen in a queue (issue #2097)
// The verdict is derived by the poller's own canonical classifier (`queuedVerdict`) so the probe
// and the poll pass can never drift. An unreadable PR reads as `waiting` (escalate — conservative).
import type { AppJobHandler } from "@nanobpm/urban";
import { fetchMergifyQueueCheck, fetchPrState } from "../../app/github.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { type IssueComment, listIssueComments } from "../../app/issuePrLink.ts";
import { unpublishedDependencyWithdrawal } from "../../app/mergeAudit.ts";
import { isMergeGroupPending, type MERGE_GROUP_PENDING } from "../../app/mergeGroupSkew.ts";
import { loadMergeProtocolChecked } from "../../app/mergeProtocol.ts";
import { dequeuedMergeStatus } from "../../app/mergeQueueRemoval.ts";
import { applyEvictionEffects, classifyMergeGroupEviction, isWithdrawalReplay, NO_ENTRY_EVICTED_OUTCOME, noEntryEvictionsExhausted, queuedVerdict, RemovalReasonUnreadableError, unexplainedQueueAbsence, type WITHDRAWAL_REPLAY } from "../../app/mergeStage.ts";
import { type MergifyDeparture, observeMergifyDeparture } from "../../app/mergifyDeparture.ts";
import { isQueuedCheck, type MergifyQueueCheck, mergifyCheckSighting, mergifyCommentSighting, mergifyQueueState } from "../../app/mergifyEnqueue.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["pr.landed-probe"];

interface Verdict {
  landedVerdict: Out["landedVerdict"];
  landedDetail: string;
  /** Mergify or GitHub showed the PR in a merge queue (issue #2097); implied by a `queued` verdict. */
  landedQueueSeen?: boolean;
  /** The truthful `dequeued:<reason>` status of an evicted PR (issue #1465). */
  mergeStatus?: string;
}

interface Out extends Record<string, unknown> {
  landedVerdict: "landed" | "evicted" | "queued" | "waiting";
  /** Human-readable reason quoted by the `merge-esc-landed` question (never blank). */
  landedDetail: string;
  /** False when nothing shows the PR ever entered a merge queue, so the question may say so (issue #2097). */
  landedQueueSeen: boolean;
  /** Consecutive `queued` extensions so far (reset to 0 on any other verdict). */
  landedExtensions: number;
  /** `dequeued:<reason>` on an eviction, so the PR never keeps reporting `queued` (issue #1465). */
  mergeStatus?: string;
}

type PrState = NonNullable<Awaited<ReturnType<typeof fetchPrState>>>;
/** A recorded departure: its classification (null: nothing classified) and the `dequeued:<reason>` status. */
export interface RecordedEviction {
  classification: unknown;
  mergeStatus: string | null;
}
/** Records a queue drop into the merge-group eviction ledger (issue #1391) and applies the poller's
 *  shared eviction effects (issue #1465); the pending sentinel defers a still-running group (#1433). */
export type EvictionRecorder = (st: PrState) => Promise<RecordedEviction | typeof MERGE_GROUP_PENDING | typeof WITHDRAWAL_REPLAY | null>;

/** The shared missing-entry recovery budget (issue #1474): `exhausted` reads it, `charge` spends one. */
export interface RecoveryBudget {
  /** True when THIS job already recorded its charge (a redelivery after a failed completion). */
  chargedByThisJob: () => Promise<boolean>;
  exhausted: () => Promise<boolean>;
  charge: (detail: string) => Promise<void>;
}

interface MergesTable {
  find: (where: { pr_key: string }) => Promise<readonly Record<string, unknown>[]>;
  insert: (row: Record<string, unknown>) => Promise<unknown>;
}

const chargeTag = (jobKey: string): string => `[job ${jobKey}] `;

/** The job-keyed recovery budget (issue #1474 review): each charge is tagged with the probe's
 *  `jobKey`, so a redelivered job replays its own recorded recovery instead of counting its own
 *  charge as exhaustion and escalating. */
export function recoveryBudget(merges: MergesTable, prKey: string, jobKey: string): RecoveryBudget {
  const tag = chargeTag(jobKey);
  return {
    chargedByThisJob: async () =>
      (await merges.find({ pr_key: prKey })).some((r) => r.outcome === NO_ENTRY_EVICTED_OUTCOME && typeof r.detail === "string" && r.detail.startsWith(tag)),
    exhausted: async () => noEntryEvictionsExhausted(await merges.find({ pr_key: prKey })),
    charge: async (detail) => {
      await merges.insert({ pr_key: prKey, outcome: NO_ENTRY_EVICTED_OUTCOME, method: "queue", detail: `${tag}${detail}`, at: new Date().toISOString() });
    },
  };
}

/** Is the queue absence the app's own unpublished dependency withdrawal (issue #1886)? */
export type OwnWithdrawalCheck = () => Promise<boolean>;

const WITHDRAWAL_REPLAY_VERDICT: Verdict = { landedVerdict: "evicted", landedDetail: "replaying the app's own dependency withdrawal" };

/** Reads Mergify's queue check run on a head commit (issue #2097). */
type QueueCheckReader = (repo: string, sha: string, token: string) => Promise<MergifyQueueCheck | null>;
type CommentsReader = (repo: string, prNumber: number, token: string) => Promise<IssueComment[] | null>;

/** Max consecutive "still queued" landing-timeout extensions before escalating anyway (the #556
 * backstop must always eventually fire, so a stale status comment can never park a PR forever). */
export const MAX_LANDED_EXTENSIONS = 6;

const NO_DETAIL = "neither GitHub nor Mergify reports a merge-queue status for it";

export async function probeLanded(
  repo: string,
  prNumber: number | string,
  token: string,
  fetch: typeof fetchPrState = fetchPrState,
  readComments: CommentsReader = listIssueComments,
  priorExtensions = 0,
  recordEviction: EvictionRecorder | null = null,
  budget: RecoveryBudget | null = null,
  ownWithdrawal: OwnWithdrawalCheck | null = null,
  readQueueCheck: QueueCheckReader | null = null,
): Promise<Out> {
  const v = await verdict(repo, prNumber, token, fetch, readComments, recordEviction, budget, ownWithdrawal, readQueueCheck);
  const prior = Number.isFinite(priorExtensions) && priorExtensions > 0 ? Math.floor(priorExtensions) : 0;
  // An earlier extension of this attempt (`arm-merge` resets the count) already saw the PR queued, so
  // no later reading, a failed one included, can take that back.
  const r = { ...v, landedQueueSeen: v.landedVerdict === "queued" || v.landedQueueSeen === true || prior > 0 };
  if (r.landedVerdict !== "queued") return { ...r, landedExtensions: 0 };
  const n = prior + 1;
  if (n > MAX_LANDED_EXTENSIONS) {
    return {
      landedVerdict: "waiting",
      landedDetail: `still reported queued after ${MAX_LANDED_EXTENSIONS} landing-timeout extensions (${r.landedDetail})`,
      landedQueueSeen: true,
      landedExtensions: 0,
    };
  }
  return { ...r, landedExtensions: n };
}

async function verdict(
  repo: string,
  prNumber: number | string,
  token: string,
  fetch: typeof fetchPrState,
  readComments: CommentsReader,
  recordEviction: EvictionRecorder | null,
  budget: RecoveryBudget | null,
  ownWithdrawal: OwnWithdrawalCheck | null,
  readQueueCheck: QueueCheckReader | null,
): Promise<Verdict> {
  const st = await fetch(repo, prNumber, token, { withMergeQueue: true }).catch(() => null);
  if (st === null) return { landedVerdict: "waiting", landedDetail: "the PR state could not be read" };
  // A PR closed WITHOUT merging can never land; re-arm so the merge poller abandons it.
  if (!st.merged && st.state === "closed") return { landedVerdict: "evicted", landedDetail: "PR closed unmerged" };
  const v = queuedVerdict(st);
  // A non-conflict queue drop may be a merge-GROUP failure: record it through the poller's canonical
  // classifier BEFORE re-arming, so a timer-won eviction still counts toward skew detection and the
  // cycle cap (issue #1391). Best-effort: a failure re-arms as before.
  // Every confirmed departure is classified (a person may dequeue a conflicting PR too; issue #1465).
  // Issue #1886: the absence is the app's OWN dependency withdrawal whose `merge-evicted` publish
  // failed — replay its wake-up (re-arm; the mergeable gate waits on the dependency) instead of
  // classifying our dequeue as a person's removal or charging the recovery budget for it. Shares the
  // poller's canonical, generation-aware `unpublishedDependencyWithdrawal` check.
  if (v === "evicted" && ownWithdrawal !== null && (await ownWithdrawal())) {
    return WITHDRAWAL_REPLAY_VERDICT;
  }
  if (v === "evicted" && recordEviction !== null) {
    let recorded: RecordedEviction | typeof MERGE_GROUP_PENDING | typeof WITHDRAWAL_REPLAY | null = null;
    try {
      recorded = await recordEviction(st);
    } catch (err) {
      // Unknown removal reason: a person may have dequeued it — escalate, never re-arm (issue #1465).
      if (err instanceof RemovalReasonUnreadableError) return { landedVerdict: "waiting", landedDetail: err.message, mergeStatus: dequeuedMergeStatus("unknown") };
    }
    // Issue #1433 review: the failed group is still running — defer (keep waiting in the queue
    // window) rather than re-arm, so its eventual failure is counted against THIS enqueue.
    if (isMergeGroupPending(recorded)) return { landedVerdict: "queued", landedDetail: "merge group still running; attribution pending" };
    // Issue #1886 (PR #1925 review): our own withdrawal recorded after the pre-check — replay, never charge.
    if (isWithdrawalReplay(recorded)) return WITHDRAWAL_REPLAY_VERDICT;
    // Issue #1474 review: an unexplained confirmed absence shares the poller's bounded recovery
    // budget — once spent, escalate instead of re-arming (and restarting the landing timer) again.
    // A redelivery replays the recovery this same job already charged (never re-checks exhaustion).
    // An unreadable history propagates (the job fails and is retried): treating it as "not charged"
    // would double-charge this job or escalate a redelivery that should replay.
    const replay = budget !== null && (await budget.chargedByThisJob());
    if (budget !== null && !replay && unexplainedQueueAbsence(st, recorded?.classification ?? null)) {
      if (await budget.exhausted().catch(() => true)) {
        return { landedVerdict: "waiting", landedDetail: "absent from the merge queue with no failed merge group, and the recovery budget is exhausted", mergeStatus: recorded?.mergeStatus ?? dequeuedMergeStatus("unknown") };
      }
      await budget.charge("no merge-queue entry (landing timeout)");
    }
    if (recorded !== null && recorded.mergeStatus !== null) return { landedVerdict: v, landedDetail: v, mergeStatus: recorded.mergeStatus };
  }
  // Issue #1474 review: a redelivery whose membership probe now reads indeterminate (null) replays the
  // recovery this same job already charged (the first delivery saw a confirmed absence) instead of
  // escalating. Terminal states were decided above (closed → evicted, merged → landed via queuedVerdict).
  if (v === "waiting" && st.mergeQueueEntry === null && !st.merged && budget !== null && (await budget.chargedByThisJob())) {
    return { landedVerdict: "evicted", landedDetail: "replaying this job's recorded recovery (queue membership now indeterminate)" };
  }
  if (v !== "waiting") return { landedVerdict: v, landedDetail: v };
  // GitHub itself lists the PR in the native merge queue: extend, exactly as for Mergify's (issue #2097).
  if (st.mergeQueueEntry === true) return { landedVerdict: "queued", landedDetail: "still in GitHub's native merge queue" };
  // Still open and not merged: ask Mergify's (edited-in-place) status comment whether the PR is
  // still in its queue (issue #1216), then its queue check run when no comment settles it (issue #2097).
  // Both unreadable → escalate as before (conservative).
  const comments = await readComments(repo, Number(prNumber), token).catch(() => null);
  const q = mergifyQueueState(comments ?? []);
  if (q.kind === "queued") return { landedVerdict: "queued", landedDetail: q.detail };
  // Mergify says merged but GitHub says open/unmerged: contradictory — escalate, never extend.
  if (q.kind === "merged") return { landedVerdict: "waiting", landedDetail: `Mergify reports merged but GitHub shows the PR unmerged: ${q.detail}`, landedQueueSeen: true };
  if (q.kind === "left") return { landedVerdict: "waiting", landedDetail: `Mergify: ${q.detail}`, landedQueueSeen: true };
  let check: MergifyQueueCheck | null = null;
  let checkUnreadable = false;
  if (readQueueCheck !== null && st.headRefOid !== null) {
    check = await readQueueCheck(repo, st.headRefOid, token).catch(() => {
      checkUnreadable = true;
      return null;
    });
  }
  const seen = [mergifyCommentSighting(comments ?? []), check === null ? null : mergifyCheckSighting(check)].filter((s) => s !== null);
  if (check !== null && isQueuedCheck(check)) return { landedVerdict: "queued", landedDetail: mergifyCheckSighting(check).detail };
  const details = [
    ...seen.map((s) => s.detail),
    ...(comments === null ? ["the PR's comments could not be read"] : []),
    ...(checkUnreadable ? ["Mergify's merge-queue check could not be read"] : []),
  ];
  return { landedVerdict: "waiting", landedDetail: details.length > 0 ? details.join("; ") : NO_DETAIL, landedQueueSeen: seen.some((s) => s.queueSeen) };
}

/** The GitHub reads/effects the composed probe performs — injectable so an integration test can race
 *  the real composition against the poller's withdrawal on a booted app's ledger (issue #1932). */
export interface LandedProbePorts {
  fetch: typeof fetchPrState;
  readComments: CommentsReader;
  readQueueCheck?: QueueCheckReader;
  readRemovals?: Parameters<typeof classifyMergeGroupEviction>[4];
  applyEffects: typeof applyEvictionEffects;
  /** The repo's landing policy: only a `mergify-queue` repo reads Mergify's departure (issue #2006). */
  loadProtocol?: typeof loadMergeProtocolChecked;
}

const GITHUB_PORTS: LandedProbePorts = { fetch: fetchPrState, readComments: listIssueComments, readQueueCheck: fetchMergifyQueueCheck, applyEffects: applyEvictionEffects, loadProtocol: loadMergeProtocolChecked };

/** The worker's full composition over a `merges` ledger: classifier, recovery budget and own-withdrawal
 *  check, exactly as the job handler wires them (the handler only adds the GitHub ports). */
export async function runLandedProbe(
  data: Parameters<typeof classifyMergeGroupEviction>[0],
  job: { repo: string; prNumber: number | string; prKey: string; landedExtensions?: unknown; jobKey: string },
  token: string,
  ports: LandedProbePorts = GITHUB_PORTS,
): Promise<Out> {
  const { repo, prNumber, prKey } = job;
  const merges = data.table("merges", "id");
  // Issue #2006: the poller's own Mergify observation, so a timer-won eviction takes the same path.
  let departure: MergifyDeparture | null = null;
  const fetchObserved: typeof fetchPrState = async (...args) => {
    const st = await ports.fetch(...args);
    if (st === null || ports.loadProtocol === undefined) return st;
    const { loadProtocol } = ports;
    departure = await observeMergifyDeparture(
      {
        loadProtocol: () => loadProtocol(repo, token),
        readComments: () => ports.readComments(repo, Number(prNumber), token),
        readRows: () => merges.find({ pr_key: prKey }),
      },
      st,
    );
    return departure === null ? st : { ...st, mergeQueueEntry: false };
  };
  const record: EvictionRecorder = async (st) => {
    const skew = await classifyMergeGroupEviction(data, { repo, number: prNumber, pr_key: prKey }, st, token, ports.readRemovals, departure).catch((err) => {
      if (err instanceof RemovalReasonUnreadableError) throw err;
      return null;
    });
    if (isMergeGroupPending(skew) || isWithdrawalReplay(skew)) return skew;
    return { classification: skew, mergeStatus: dequeuedMergeStatus((await ports.applyEffects(repo, prNumber, token, st, skew)).dequeuedAs) };
  };
  const budget = recoveryBudget(merges, prKey, job.jobKey);
  const ownWithdrawal: OwnWithdrawalCheck = async () => unpublishedDependencyWithdrawal(await merges.find({ pr_key: prKey }));
  return probeLanded(repo, prNumber, token, fetchObserved, ports.readComments, Number(job.landedExtensions ?? 0), record, budget, ownWithdrawal, ports.readQueueCheck ?? null);
}

const handler: AppJobHandler<In, Out> = async (job, app) => {
  const { repo, prNumber, prKey, landedExtensions } = job.variables;
  const token = process.env.GITHUB_TOKEN ?? "";
  const out = await runLandedProbe(app.data, { repo, prNumber, prKey, landedExtensions, jobKey: String(job.jobKey) }, token);
  app.log.info("landed-probe: landing timeout fired — re-read PR state", { prKey, ...out });
  return out;
};

export default retryingGithubWorker(handler);
