// pr.landed-probe — the merge-queue landing timer fired (issue #933). Before escalating "did not
// land", re-read ground truth: the queue may have landed the PR after the poller's last `queued`
// pass but before (or exactly as) the `landedWaitTimeout` timer won the `eg-landed` race — e.g. a
// slow Mergify batch that merges right around the timeout, or a poller pass that errored/stalled
// on this PR. Escalating a landed PR forces a pointless human "retry", so the timeout arm routes
// through this probe and `gw-landed-probe` instead of straight to `merge-esc-landed`:
//   • landed  → mark-merged (never escalate a landed PR)
//   • evicted → arm-merge (re-run the mergeable gate, same as a `merge-evicted` message)
//   • queued  → eg-landed again (issue #1216: Mergify reports the PR still in its queue — a serial
//               queue legitimately takes > 1 h, so the timeout EXTENDS instead of escalating)
//   • waiting → merge-esc-landed (genuinely never landed — the #556 backstop), with `landedDetail`
//               quoting Mergify's reason when it reports the PR left the queue
// The verdict is derived by the poller's own canonical classifier (`queuedVerdict`) so the probe
// and the poll pass can never drift. An unreadable PR reads as `waiting` (escalate — conservative).
import type { AppJobHandler } from "@nanobpm/urban";
import { fetchPrState } from "../../app/github.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { type IssueComment, listIssueComments } from "../../app/issuePrLink.ts";
import { isMergeGroupPending } from "../../app/mergeGroupSkew.ts";
import { classifyMergeGroupEviction, NO_ENTRY_EVICTED_OUTCOME, noEntryEvictionsExhausted, queuedVerdict, unexplainedQueueAbsence } from "../../app/mergeStage.ts";
import { mergifyQueueState } from "../../app/mergifyEnqueue.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["pr.landed-probe"];

interface Verdict {
  landedVerdict: Out["landedVerdict"];
  landedDetail: string;
}

interface Out extends Record<string, unknown> {
  landedVerdict: "landed" | "evicted" | "queued" | "waiting";
  /** Human-readable reason quoted by the `merge-esc-landed` question (never blank). */
  landedDetail: string;
  /** Consecutive `queued` extensions so far (reset to 0 on any other verdict). */
  landedExtensions: number;
}

type PrState = NonNullable<Awaited<ReturnType<typeof fetchPrState>>>;
/** Records a non-conflict queue drop into the merge-group eviction ledger (issue #1391). */
export type EvictionRecorder = (st: PrState) => Promise<unknown>;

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

type CommentsReader = (repo: string, prNumber: number, token: string) => Promise<IssueComment[] | null>;

/** Max consecutive "still queued" landing-timeout extensions before escalating anyway (the #556
 * backstop must always eventually fire, so a stale status comment can never park a PR forever). */
export const MAX_LANDED_EXTENSIONS = 6;

const NO_DETAIL = "no merge-queue status explains it";

export async function probeLanded(
  repo: string,
  prNumber: number | string,
  token: string,
  fetch: typeof fetchPrState = fetchPrState,
  readComments: CommentsReader = listIssueComments,
  priorExtensions = 0,
  recordEviction: EvictionRecorder | null = null,
  budget: RecoveryBudget | null = null,
): Promise<Out> {
  const r = await verdict(repo, prNumber, token, fetch, readComments, recordEviction, budget);
  if (r.landedVerdict !== "queued") return { ...r, landedExtensions: 0 };
  const n = (Number.isFinite(priorExtensions) && priorExtensions > 0 ? Math.floor(priorExtensions) : 0) + 1;
  if (n > MAX_LANDED_EXTENSIONS) {
    return {
      landedVerdict: "waiting",
      landedDetail: `still reported queued after ${MAX_LANDED_EXTENSIONS} landing-timeout extensions (${r.landedDetail})`,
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
): Promise<Verdict> {
  const st = await fetch(repo, prNumber, token, { withMergeQueue: true }).catch(() => null);
  if (st === null) return { landedVerdict: "waiting", landedDetail: "the PR state could not be read" };
  // A PR closed WITHOUT merging can never land; re-arm so the merge poller abandons it.
  if (!st.merged && st.state === "closed") return { landedVerdict: "evicted", landedDetail: "PR closed unmerged" };
  const v = queuedVerdict(st);
  // A non-conflict queue drop may be a merge-GROUP failure: record it through the poller's canonical
  // classifier BEFORE re-arming, so a timer-won eviction still counts toward skew detection and the
  // cycle cap (issue #1391). Best-effort: a failure re-arms as before.
  if (v === "evicted" && st.mergeStateStatus !== "DIRTY") {
    const classification = recordEviction !== null ? await recordEviction(st).catch(() => null) : null;
    // Issue #1433 review: the failed group is still running — defer (keep waiting in the queue
    // window) rather than re-arm, so its eventual failure is counted against THIS enqueue.
    if (isMergeGroupPending(classification)) return { landedVerdict: "queued", landedDetail: "merge group still running; attribution pending" };
    // Issue #1474 review: an unexplained confirmed absence shares the poller's bounded recovery
    // budget — once spent, escalate instead of re-arming (and restarting the landing timer) again.
    // A redelivery replays the recovery this same job already charged (never re-checks exhaustion).
    // An unreadable history propagates (the job fails and is retried): treating it as "not charged"
    // would double-charge this job or escalate a redelivery that should replay.
    const replay = budget !== null && (await budget.chargedByThisJob());
    if (budget !== null && !replay && unexplainedQueueAbsence(st, classification)) {
      if (await budget.exhausted().catch(() => true)) {
        return { landedVerdict: "waiting", landedDetail: "absent from the merge queue with no failed merge group, and the recovery budget is exhausted" };
      }
      await budget.charge("no merge-queue entry (landing timeout)");
    }
  }
  // Issue #1474 review: a redelivery whose membership probe now reads indeterminate (null) replays the
  // recovery this same job already charged (the first delivery saw a confirmed absence) instead of
  // escalating. Terminal states were decided above (closed → evicted, merged → landed via queuedVerdict).
  if (v === "waiting" && st.mergeQueueEntry === null && !st.merged && budget !== null && (await budget.chargedByThisJob())) {
    return { landedVerdict: "evicted", landedDetail: "replaying this job's recorded recovery (queue membership now indeterminate)" };
  }
  if (v !== "waiting") return { landedVerdict: v, landedDetail: v };
  // Still open and not merged: ask Mergify's (edited-in-place) status comment whether the PR is
  // still in its queue (issue #1216). Unreadable → escalate as before (conservative).
  const comments = await readComments(repo, Number(prNumber), token).catch(() => null);
  const q = mergifyQueueState(comments ?? []);
  if (q.kind === "queued") return { landedVerdict: "queued", landedDetail: q.detail };
  // Mergify says merged but GitHub says open/unmerged: contradictory — escalate, never extend.
  if (q.kind === "merged") return { landedVerdict: "waiting", landedDetail: `Mergify reports merged but GitHub shows the PR unmerged: ${q.detail}` };
  if (q.kind === "left") return { landedVerdict: "waiting", landedDetail: `Mergify: ${q.detail}` };
  return { landedVerdict: "waiting", landedDetail: NO_DETAIL };
}

const handler: AppJobHandler<In, Out> = async (job, app) => {
  const { repo, prNumber, prKey, landedExtensions } = job.variables;
  const token = process.env.GITHUB_TOKEN ?? "";
  const record: EvictionRecorder = (st) => classifyMergeGroupEviction(app.data, { repo, number: prNumber, pr_key: prKey }, st, token);
  const budget = recoveryBudget(app.data.table("merges", "id"), prKey, String(job.jobKey));
  const out = await probeLanded(repo, prNumber, token, fetchPrState, listIssueComments, Number(landedExtensions ?? 0), record, budget);
  app.log.info("landed-probe: landing timeout fired — re-read PR state", { prKey, ...out });
  return out;
};

export default retryingGithubWorker(handler);
