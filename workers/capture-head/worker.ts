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

import type { AppJobHandler, DataLayer } from "@nanobpm/urban";
import { designRulingHistory, designRulingsBrief } from "../../app/designRuling.ts";
import { classifyPrHead, forkRefusal, workspaceRepoFor } from "../../app/forkPr.ts";
import { captureFrictionFromJob } from "../../app/friction.ts";
import { fetchBranchHead, fetchPrHead } from "../../app/github.ts";
import { classifyGithubError, describeGithubFailure, isoSeconds, retryingGithubWorker, transientRetryDelaySeconds } from "../../app/githubTransient.ts";
import { parsePr } from "../../app/prParse.ts";
import { AGENT_TASK_NS, flattenAgentTaskEnvelope, repoEnvelopeVars } from "../../app/repoEnvelope.ts";
import type { WorkerInputs, WorkerOutputs } from "../../nano-generated/worker-io.d.ts";
import { type HeadReader, makeDefaultReadHead } from "../progress-check/worker.ts";

// Input/output typed off the model data envelopes (`PrCaptureHeadIn` / `PrCaptureHeadOut` in
// convergence-loop.bpmn), the single source of truth for this worker's wire contract (ADR 0040).
type In = WorkerInputs["pr.capture-head"];
type Out = WorkerOutputs["pr.capture-head"];

const defaultReadHead: HeadReader = makeDefaultReadHead({ fetchPrHead, fetchBranchHead });

/** Resolves a PR's head + base branch names and the repository the head branch lives in (null when
 * unreadable). `headRepo` is the FORK for a cross-repo PR (null when unresolvable, e.g. a deleted fork). */
export type PrRefsReader = (
  repo: string,
  number: number,
) => Promise<{ headRef: string | null; baseRef: string | null; headRepo: string | null; headDefaultBranch?: string | null; maintainerCanModify?: boolean } | null>;

const defaultReadRefs: PrRefsReader = async (repo, number) => {
  return projectPrRefs(await fetchPrHead(repo, number, process.env.GITHUB_TOKEN ?? ""));
};

/** Projects a `fetchPrHead` result onto the refs `classifyPrHead` needs. It MUST carry every field the
 * classifier reads — dropping `headDefaultBranch` turned every pushable fork into `fork-unresolvable`. */
export function projectPrRefs(pr: Awaited<ReturnType<typeof fetchPrHead>>): Awaited<ReturnType<PrRefsReader>> {
  return pr
    ? {
        headRef: pr.headRef,
        baseRef: pr.baseRef,
        headRepo: pr.headRepo,
        headDefaultBranch: pr.headDefaultBranch,
        maintainerCanModify: pr.maintainerCanModify === true,
      }
    : null;
}

/** Issue #1118: re-derive the agent-task repository envelope EVERY round, as FLAT dotted
 * `io.nanobpm.agentTask.*` result variables (the channel the harness deep-merges over the whole-object
 * seed — see `collectEnvelopeFrom` in app/repoEnvelope.ts). A run whose submit-time PR meta read failed
 * was seeded with NO envelope, so every `senior:pr-review` round got an empty workspace; resolving it
 * here, from the ONE canonical `repoEnvelopeVars` builder, heals such a run on its next round entry.
 * The `sha` pin is ALWAYS emitted as the empty string so it overrides (clears) any seed-carried
 * (checkpoint / merge-handoff) SHA the dotted-key deep-merge would otherwise preserve. It is never pinned
 * to the round-entry head: the adversarial and findings-retry passes re-dispatch the review agent WITHIN
 * the round without re-entering capture-head, so an entry-head pin would check out the pre-push commit
 * and leave the fixes unreviewed. The harness clones the head branch tip instead; `roundEntryHead`
 * remains the progress baseline. */
export function agentTaskEnvelopeVars(
  repo: string,
  headRef: string | null,
  baseRef: string | null,
  cloneRepo: string | null = null,
): Record<string, string> {
  const env = repoEnvelopeVars(repo, headRef, baseRef, null, headRef, cloneRepo)[AGENT_TASK_NS];
  if (env === null || typeof env !== "object" || Array.isArray(env)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(flattenAgentTaskEnvelope(Object.fromEntries(Object.entries(env))))) {
    out[`${AGENT_TASK_NS}.${k}`] = v;
  }
  if (Object.keys(out).length > 0 && out[`${AGENT_TASK_NS}.repository.sha`] === undefined) {
    out[`${AGENT_TASK_NS}.repository.sha`] = "";
  }
  return out;
}

/** Injectable head reader so unit tests never touch git/network; the default binds the same
 * branch-ref-over-stale-`head.sha` reader progress-check uses (#786), keeping the entry-head and the
 * exit-head reads byte-for-byte comparable. The optional `readRefs` resolves the PR's
 * head/base branch names for the per-round agent-task envelope (#1118); it defaults to a GitHub meta read. */
/** Consecutive transient-failure waits (each up to the advertised reset / a bounded backoff of up to
 * 1h) before a transient refs-read failure escalates (issue #1252). Overridable per run via the
 * `captureRetryMax` process variable. */
export const CAPTURE_RETRY_MAX = 3;

/** The reset values every NON-transient result carries, so a recovered round clears the counter. */
const NO_RETRY = { captureTransient: false, captureEscalate: false, captureRetryRound: 0 } as const;

/** Reads the PR's binding design-rulings brief (issue #1870); production derives it from the durable rows. */
export type RulingsBriefReader = (data: DataLayer, prKey: string) => Promise<string>;
const readRulingsBrief: RulingsBriefReader = async (data, prKey) => designRulingsBrief(await designRulingHistory(data, prKey));

export function makeHandler(deps: { readHead: HeadReader; readRefs?: PrRefsReader; readRulingsBrief?: RulingsBriefReader }): AppJobHandler<In, Out & Record<string, unknown>> {
  const capture = captureHandler(deps);
  const rulings = deps.readRulingsBrief;
  if (rulings === undefined) return capture;
  // Issue #1870: every round starts here, so re-derive the PR's binding design-rulings brief from the
  // durable rows each round — a fresh run on a PR with earlier rulings still binds its first round.
  return async (job, app) => {
    const out = await capture(job, app);
    return { ...out, designRulingsBrief: await rulings(app.data, job.variables.prKey) };
  };
}

function captureHandler(deps: { readHead: HeadReader; readRefs?: PrRefsReader }): AppJobHandler<In, Out & Record<string, unknown>> {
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
      return { roundEntryHead: "", ...NO_RETRY };
    }
    // ALWAYS publish the variable so a husk retry / new round OVERWRITES any prior round's captured
    // head — it must never carry a stale entry SHA forward. An unreadable head yields the empty
    // string (the "unknown" sentinel), which progress-check treats as no round-entry baseline and
    // falls back to the persisted `last_round_head`; a non-empty string is the fresh entry baseline.
    const roundEntryHead = (await deps.readHead(ghRepo, ghNumber).catch(() => null)) ?? "";
    if (!deps.readRefs) return { roundEntryHead, ...NO_RETRY };
    let refsError: unknown = null;
    const refs = await deps.readRefs(ghRepo, ghNumber).catch((e: unknown) => {
      refsError = e;
      return null;
    });
    // Fork PRs (issue #1441): the head branch lives in the contributor's repository, so the workspace
    // clones THAT repository on the head branch and the round's fixes push back to it. A fork whose
    // author disallowed maintainer edits can't take our pushes — escalate; a vanished fork throws.
    const cls = classifyPrHead(ghRepo, refs);
    const refusal = forkRefusal(ghRepo, ghNumber, cls, "converged");
    if (refusal !== null) {
      if ((cls.kind === "fork-readonly" || cls.kind === "fork-same-branch") && job.variables.captureRetryCapable === true) {
        return {
          roundEntryHead,
          captureTransient: false,
          captureEscalate: true,
          captureRetryRound: 0,
          captureEscalateReason:
            cls.kind === "fork-readonly"
              ? `Convergence paused: ${refusal}. Reply once the author has enabled maintainer edits to resume the loop.`
              : `Convergence paused: ${refusal}. Resuming cannot fix a branch name and re-raises this escalation — once the author reopens the change from a topic branch on their fork, start a new run for that PR.`,
        };
      }
      throw new Error(`[capture-head] ${refusal}`);
    }
    // ONE workspace-repo derivation feeds BOTH envelope channels (dotted keys and the whole object /
    // mapped `roundAgentTask`), so a fork's clone URL can never drift back to the base repo on one.
    const workspaceRepo = workspaceRepoFor(ghRepo, cls);
    const envelope = agentTaskEnvelopeVars(ghRepo, refs?.headRef ?? null, refs?.baseRef ?? null, workspaceRepo);
    if (Object.keys(envelope).length === 0 && refsError !== null) {
      // TRANSIENT READ FAILURE (issue #1252): a rate-limit window lasts up to an hour, but the job's
      // immediate-retry budget burns in seconds — throwing parked every loop on an incident. Within the
      // budget, park on the process's FEEL-driven retry timer (`wait-capture-retry`) and re-enter this
      // task; an exhausted budget escalates to a human. Only a definition carrying that arm seeds the
      // `captureRetryCapable` marker — an older in-flight one falls through to the throw below.
      const failure = classifyGithubError(refsError);
      const v = job.variables;
      if (v.captureRetryCapable === true && failure.transient) {
        const attempt = typeof v.captureRetryRound === "number" ? v.captureRetryRound : 0;
        const max = typeof v.captureRetryMax === "number" ? v.captureRetryMax : CAPTURE_RETRY_MAX;
        if (attempt < max) {
          return {
            roundEntryHead,
            captureTransient: true,
            captureEscalate: false,
            captureRetryDelay: isoSeconds(transientRetryDelaySeconds(failure, attempt)),
            captureRetryRound: attempt + 1,
          };
        }
        return {
          roundEntryHead,
          captureTransient: false,
          captureEscalate: true,
          captureRetryRound: 0,
          captureEscalateReason: `Convergence paused: could not resolve ${ghRepo}#${ghNumber}'s head branch for the review workspace. Cause: ${describeGithubFailure(failure)} Retried ${attempt} time(s) with backoff before escalating. Underlying GitHub read error: ${failure.detail} (reply to resume the loop).`,
        };
      }
    }
    if (Object.keys(envelope).length === 0) {
      // Fail the task (issue #1118): never dispatch an envelope-less review round with no workspace.
      // A thrown error retries the job, so a transient GitHub hiccup self-heals.
      throw new Error(
        `[capture-head] ${ghRepo}#${ghNumber} head branch unresolved — refusing to dispatch a review without a workspace${
          refsError === null ? "" : ` (refs read failed: ${refsError instanceof Error ? refsError.message : String(refsError)})`
        }`,
      );
    }
    // Issue #1548: ALSO re-emit the WHOLE-object envelope, rebuilt from the one canonical builder, so a
    // loop started before an upgrade (whose stored seed lacks e.g. `cloneTimeoutMs` / `baseRef`) has its
    // stale seed REPLACED on the next round — whichever channel (whole object or dotted keys) the harness
    // reads. The dotted keys still carry the cleared `sha` pin, which deep-merges over the whole object.
    const whole = repoEnvelopeVars(ghRepo, refs?.headRef ?? null, refs?.baseRef ?? null, null, refs?.headRef ?? null, workspaceRepo);
    // Issue #1548: capture-head declares `<zeebe:output>` mappings, so under Zeebe output scope (#1045)
    // its unmapped results — the whole/dotted envelope keys above — stay LOCAL and never reach the next
    // job. The merged envelope therefore also rides the mapped, scalar `roundAgentTask` (JSON), which the
    // output-mapping-free `pr.liveness-check` right before each agent dispatch re-publishes under the
    // reserved names (see `agentTaskVarsFromJson`).
    const wholeEnv = whole[AGENT_TASK_NS];
    const roundAgentTask = JSON.stringify(
      wholeEnv !== null && typeof wholeEnv === "object" && !Array.isArray(wholeEnv) && "repository" in wholeEnv
        ? { ...wholeEnv, repository: { ...Object(wholeEnv.repository), sha: "" } }
        : {},
    );
    return { roundEntryHead, ...NO_RETRY, ...whole, ...envelope, roundAgentTask };
  };
}

const handler = makeHandler({ readHead: defaultReadHead, readRefs: defaultReadRefs, readRulingsBrief });
export default retryingGithubWorker(handler);
