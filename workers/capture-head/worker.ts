// pr.capture-head — captures the PR's head SHA at the START of a convergence round, BEFORE the
// `review-round` agent runs.
//
// Every entry into `review-round` (the first round from Start, a review-loop re-enter, a human-answer
// resume, and a husk auto-retry) now routes through this step first. It reads the head as it stands
// immediately before the agent acts and publishes it as the `roundEntryHead` process variable, which
// `pr.progress-check` (workers/progress-check/worker.ts) then reads as the round's baseline.
//
// WHY this exists (issue #786 / Copilot #789 — closing both sides of the no-baseline husk problem):
// progress-check classifies a no-advance `addressed` round by diffing the head against a baseline. It
// previously used the PREVIOUS round's recorded head (`last_round_head`), which is null on the FIRST
// addressed round (a fresh submission clears it), leaving two opposing failure modes:
//   • fail-open on no baseline → a first-round HUSK is waved through as progress (bypasses gw-husk);
//   • special-case husk on no baseline → a real commit an agent pushed just before dying non-terminal
//     is mis-routed into gw-husk.
// Capturing the entry head structurally eliminates the no-baseline case: a real push advances the head
// WITHIN the round (→ progress, never a false husk), and a husk that pushed nothing leaves the head at
// the captured entry (→ a genuine no-advance the agent-instance corroboration splits into husk vs.
// no-advance). The special no-baseline branch is gone.
//
// `roundEntryHead` is an INSTANCE-SCOPED process variable, not a persisted column, so a straggler from
// a superseded convergence instance can never contaminate a re-opened run's baseline. It is captured
// fresh on every round entry (including husk retries), so it never carries a stale prior-round value.
// The read fails OPEN to `null` (a transient GitHub hiccup must never fabricate a no-progress verdict);
// progress-check then falls back to the persisted `last_round_head`.
//
// Because this task is the single on-entry join before `review-round`, the model also uses it to RESET
// the round's OUTPUT variables on entry (issue #822): its `ioMapping` clears `status`, `summary`,
// `question` (→ null) and `escalated` (→ false) in convergence-loop.bpmn. A `review-round` that returns
// NO result (a misconfigured worker that exits 0 with empty output, no commits, no push) then can't
// inherit the PREVIOUS round's `status`/`question` and re-open a word-for-word duplicate of an
// already-answered escalation; instead it falls through `gw-status`'s addressed default into the
// no-progress (husk) path. These OUTPUT vars are reset on ENTRY (here) rather than on the review-round's
// own output — a same-task output-clear would clobber the agent's real verdict — mirroring the merge
// loop's `arm-merge`, which clears `status` on entry before its agent runs.
import type { AppJobHandler } from "@nanobpm/urban";
import { captureFrictionFromJob } from "../../app/friction.ts";
import { fetchBranchHead, fetchPrHead, fetchPrMeta } from "../../app/github.ts";
import { AGENT_TASK_NS, flattenAgentTaskEnvelope, repoEnvelopeVars } from "../../app/repoEnvelope.ts";
import { parsePr } from "../../app/service.ts";
import type { WorkerInputs, WorkerOutputs } from "../../nano-generated/worker-io.d.ts";
import { type HeadReader, makeDefaultReadHead } from "../progress-check/worker.ts";

// Input/output typed off the model data envelopes (`PrCaptureHeadIn` / `PrCaptureHeadOut` in
// convergence-loop.bpmn), the single source of truth for this worker's wire contract (ADR 0040).
type In = WorkerInputs["pr.capture-head"];
type Out = WorkerOutputs["pr.capture-head"];

const defaultReadHead: HeadReader = makeDefaultReadHead({ fetchPrHead, fetchBranchHead });

/** Resolves a PR's head + base branch names (null when unreadable). */
export type PrRefsReader = (repo: string, number: number) => Promise<{ headRef: string | null; baseRef: string | null } | null>;

const defaultReadRefs: PrRefsReader = async (repo, number) => {
  const meta = await fetchPrMeta(repo, number, process.env.GITHUB_TOKEN ?? "");
  return meta ? { headRef: meta.headRef, baseRef: meta.baseRef } : null;
};

/** Issue #1118: re-derive the agent-task repository envelope EVERY round, as FLAT dotted
 * `io.nanobpm.agentTask.*` result variables (the channel the harness deep-merges over the whole-object
 * seed — see `collectEnvelopeFrom` in app/repoEnvelope.ts). A run whose submit-time PR meta read failed
 * was seeded with NO envelope, so every `senior:pr-review` round got an empty workspace; resolving it
 * here, from the ONE canonical `repoEnvelopeVars` builder, heals such a run on its next round entry.
 * The pinned `sha` is deliberately omitted (the head moves between rounds; the harness then clones the
 * head branch tip). Values are identical to a healthy seed's, so re-emitting them is a no-op there. */
export function agentTaskEnvelopeVars(repo: string, headRef: string | null, baseRef: string | null): Record<string, string> {
  const env = repoEnvelopeVars(repo, headRef, baseRef, null, headRef)[AGENT_TASK_NS];
  if (env === null || typeof env !== "object" || Array.isArray(env)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(flattenAgentTaskEnvelope(Object.fromEntries(Object.entries(env))))) {
    out[`${AGENT_TASK_NS}.${k}`] = v;
  }
  return out;
}

/** Injectable head reader so unit tests never touch git/network; the default binds the same
 * branch-ref-over-stale-`head.sha` reader progress-check uses (#786), keeping the entry-head and the
 * exit-head reads byte-for-byte comparable. The optional `readRefs` resolves the PR's
 * head/base branch names for the per-round agent-task envelope (#1118); it defaults to a GitHub meta read. */
export function makeHandler(deps: { readHead: HeadReader; readRefs?: PrRefsReader }): AppJobHandler<In, Out & Record<string, unknown>> {
  return async (job, app) => {
    // Issue #1101: capture the preceding agent's self-reported `friction` result notes (idempotent, best-effort).
    await captureFrictionFromJob(app.data, job);
    const { prKey, repo, prNumber } = job.variables;
    // Prefer the carried repo/prNumber; fall back to parsing the canonical `owner/repo#N` prKey so an
    // older in-flight instance still resolves a target. If neither yields one, publish a null baseline
    // — progress-check then falls back to `last_round_head` and, absent that, fails open.
    const parsed = parsePr(prKey);
    const ghRepo = repo ?? parsed?.repo;
    const ghNumber = typeof prNumber === "number" ? prNumber : parsed?.number;
    if (!ghRepo || typeof ghNumber !== "number") {
      return { roundEntryHead: "" };
    }
    // ALWAYS publish the variable so a husk retry / new round OVERWRITES any prior round's captured
    // head — it must never carry a stale entry SHA forward. An unreadable head yields the empty
    // string (the "unknown" sentinel), which progress-check treats as no round-entry baseline and
    // falls back to the persisted `last_round_head`; a non-empty string is the fresh entry baseline.
    const roundEntryHead = (await deps.readHead(ghRepo, ghNumber).catch(() => null)) ?? "";
    if (!deps.readRefs) return { roundEntryHead };
    const refs = await deps.readRefs(ghRepo, ghNumber).catch(() => null);
    const envelope = agentTaskEnvelopeVars(ghRepo, refs?.headRef ?? null, refs?.baseRef ?? null);
    if (Object.keys(envelope).length === 0) {
      // Fail LOUDLY (issue #1118): the round will dispatch with whatever envelope the seed carried —
      // possibly none, i.e. an empty workspace.
      console.warn(`[capture-head] ${ghRepo}#${ghNumber} head branch unresolved — agent workspace may not be provisioned this round`);
    }
    return { roundEntryHead, ...envelope };
  };
}

const handler = makeHandler({ readHead: defaultReadHead, readRefs: defaultReadRefs });
export default handler;
