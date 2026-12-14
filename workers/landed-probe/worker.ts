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
import { type IssueComment, listIssueComments } from "../../app/issuePrLink.ts";
import { mergifyQueueState } from "../../app/mergifyEnqueue.ts";
import { queuedVerdict } from "../../app/service.ts";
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
): Promise<Out> {
  const r = await verdict(repo, prNumber, token, fetch, readComments);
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
): Promise<Verdict> {
  const st = await fetch(repo, prNumber, token, { withMergeQueue: true }).catch(() => null);
  if (st === null) return { landedVerdict: "waiting", landedDetail: "the PR state could not be read" };
  // A PR closed WITHOUT merging can never land; re-arm so the merge poller abandons it.
  if (!st.merged && st.state === "closed") return { landedVerdict: "evicted", landedDetail: "PR closed unmerged" };
  const v = queuedVerdict(st);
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
  const out = await probeLanded(repo, prNumber, process.env.GITHUB_TOKEN ?? "", fetchPrState, listIssueComments, Number(landedExtensions ?? 0));
  app.log.info("landed-probe: landing timeout fired — re-read PR state", { prKey, ...out });
  return out;
};

export default handler;
