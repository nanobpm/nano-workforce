// pr.liveness-check — the convergence loop's PRE-DISPATCH PR-liveness gate (issue #1023).
//
// A convergence loop kept dispatching agent jobs (`senior:pr-review`, `senior:adversarial-review`)
// after its PR had been merged and its head branch deleted: the job could not provision (`git clone
// … Remote branch feat/… not found`), burned its retries and parked the instance on an incident. The
// only liveness read (#988) lived in `pr.progress-check`, AFTER the round's agent work — so every
// agent dispatch point (round entry from Start, a review-loop re-enter, a human-answer resume, a husk
// / ack retry, a revise, and the adversarial pass) could still fire against a finished PR.
//
// This task runs immediately BEFORE each agent dispatch and re-reads the PR's live state through the
// canonical `classifyPrLiveness`. A merged / closed PR publishes `prGone` = "merged" / "closed", which
// the gateway right after it routes to `EndPrGone` (the same terminal #988 uses) so the loop ends
// WITHOUT dispatching an agent for a branch that may no longer exist. The durable record mirrors the
// outcome exactly as progress-check does: merged → `status = merged`, closed → the canonical
// `abandonClosedPr` audit. An unreadable state publishes `prGone = "unknown"`: a transport hiccup must
// never end a live loop, so the pre-dispatch gates treat it as open (their default arm). The gate that
// confirms an agent's merged report tells it apart from a confirmed open PR (`""`) and parks on the
// bounded review wait, where the poller reconciles the PR (issue #2096).
//
// The merge loop runs the same gate before its `senior:fix-ci` / `senior:rebase` cells (issue #2089).
import type { AppApi, AppJobHandler } from "@nanobpm/urban";
import { closedPrIsGone } from "../../app/closeIntent.ts";
import { captureFrictionFromJob } from "../../app/friction.ts";
import { classifyPrLiveness, fetchPrState, type PrState } from "../../app/github.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { parsePr } from "../../app/prParse.ts";
import { abandonClosedPr, releasePrRunLockBestEffort } from "../../app/prTermination.ts";
import { agentTaskVarsFromJson } from "../../app/repoEnvelope.ts";
import { maybeStartRetro } from "../../app/retro.ts";
import type { WorkerInputs, WorkerOutputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["pr.liveness-check"];
type Out = WorkerOutputs["pr.liveness-check"];

export type PrStateReader = (repo: string, prNumber: number) => Promise<PrState | null>;

/** Every read bypasses the snapshot cache: the poller that routed a red PR here may have cached it OPEN just
 * before it merged (issue #2089), and the CLOSED confirmation must not reuse the first read's snapshot. */
const freshReadPrState: PrStateReader = (repo, prNumber) =>
  fetchPrState(repo, prNumber, process.env.GITHUB_TOKEN ?? "", { fresh: true });

/** Mirror a terminal liveness verdict onto the PR row — fenced on instance ownership so a straggler
 * from a superseded run never clobbers a re-opened run's record. */
async function persistGone(
  app: AppApi,
  prKey: string,
  processInstanceKey: string | number | null | undefined,
  liveness: "merged" | "closed",
): Promise<void> {
  const prs = app.data.table<{
    pr_key: string;
    process_key: string | null;
    status: string | null;
    merged_at: string | null;
    updated_at: string | null;
  }>(
    "pull_requests",
    "pr_key",
  );
  const row = await prs.get(prKey);
  const owner = row?.process_key ?? null;
  const jobOwner = processInstanceKey ?? null;
  if (owner !== null && jobOwner !== null && String(owner) !== String(jobOwner)) return;
  if (liveness === "merged") {
    if (!row) return;
    // Same merged-completion side effects as `pr.mark-merged` / `retireTerminalReviewWait`: stamp
    // `merged_at` and start the plan retrospective if this was its last PR (best-effort, never throws).
    const ts = new Date().toISOString();
    await prs.update(prKey, { status: "merged", merged_at: ts, updated_at: ts });
    await maybeStartRetro(app.data, app.engine, prKey, app.log);
    // ...and the lock-release `pr.mark-merged` would run (issue #1316 review).
    await releasePrRunLockBestEffort(app.data, app.engine, prKey, "liveness-check");
    return;
  }
  // OWNER-bound (PR #1791 review): abandon only while THIS job's run still owns the row — the same owner
  // the terminal claim was bound to. Never derive the expectation from the sampled row: a resubmission
  // that cleared `process_key` would sample null and disable the fence. No job owner → an explicit
  // null expectation (still fenced and serialised), never an unfenced `{}`.
  const expectedOwner = jobOwner !== null ? String(jobOwner) : null;
  await abandonClosedPr(app.data, prKey, "PR closed without merging before an agent dispatch", { expectedOwner });
}

export function makeHandler(deps: { readPrState?: PrStateReader } = {}): AppJobHandler<In, Out & Record<string, unknown>> {
  return async (job, app) => {
    // Issue #1101: capture the preceding agent's self-reported `friction` result notes (idempotent, best-effort).
    await captureFrictionFromJob(app.data, job);
    const { prKey, repo, prNumber } = job.variables;
    const parsed = parsePr(prKey);
    const ghRepo = repo ?? parsed?.repo;
    const ghNumber = typeof prNumber === "number" ? prNumber : parsed?.number;
    // Issue #1548: this task runs right before every agent dispatch and declares NO output mappings, so
    // its results reach the process scope — re-publish the per-round envelope capture-head rebuilt.
    const envelope = agentTaskVarsFromJson(job.variables.roundAgentTask);
    if (!ghRepo || typeof ghNumber !== "number") return { prGone: "", ...envelope };
    // The ONE read both the first look and the confirmation use: a failed read is `unknown`, never a throw
    // (PR #2101 review), so an unreadable GitHub cannot fail the job past the bounded review wait.
    const readLiveness = async () =>
      classifyPrLiveness(await (deps.readPrState ?? freshReadPrState)(ghRepo, ghNumber).catch(() => null));
    let liveness = await readLiveness();
    if (liveness === "unknown") return { prGone: "unknown", ...envelope };
    if (liveness === "open") return { prGone: "", ...envelope };
    // The confirming re-read's verdict is KEPT (PR #1864 review): a CLOSED snapshot refreshed to MERGED
    // takes the merged exit, never the nonterminal fall-through.
    let refreshed: ReturnType<typeof classifyPrLiveness> | null = null;
    // PR #1791 review: a CLOSED PR carrying an nwf close intent was closed BY nwf (a close+reopen nudge,
    // possibly for a replacement run that started before the reopen landed). It is not gone: ending the
    // loop here would abandon the run the poller is about to reopen the PR for. Fail open; the poller's
    // intent reconciliation reopens (or escalates) it.
    // Only a SUCCESSFUL empty intent read plus a fresh CLOSED re-read authorises ending the loop: an intent
    // lookup error propagates (job retried), an unreadable re-read is `unknown`, and a PR reopened since the first read is not gone.
    // The gate's verdict is AUTHORITATIVE (PR #1864 review): a false result ends nothing even when the
    // confirming read itself was CLOSED (e.g. a close intent recorded during that read).
    let closedGone = false;
    if (liveness === "closed") {
      closedGone = await closedPrIsGone(app.data, prKey, async () => {
        refreshed = await readLiveness();
        return refreshed === "closed";
      }, String(job.processInstanceKey));
      if (!closedGone && refreshed === "merged") liveness = "merged";
    }
    if (liveness === "closed" && !closedGone) {
      app.log.info("closed PR has an nwf close intent or is no longer closed — not ending the loop (#1782)", { prKey });
      return { prGone: refreshed === "unknown" ? "unknown" : "", ...envelope };
    }
    app.log.info(`PR ${liveness} before agent dispatch — ending the loop (#1023)`, { prKey });
    // A persistence failure PROPAGATES (job fails → retried / incident) rather than ending the loop
    // with a stale `converging` row no later pass would repair. Fail-open applies only to an
    // unreadable GitHub state above.
    await persistGone(app, prKey, job.processInstanceKey, liveness);
    return { prGone: liveness };
  };
}

const handler = makeHandler();
export default retryingGithubWorker(handler);
