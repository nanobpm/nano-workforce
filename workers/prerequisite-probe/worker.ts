// pr.prerequisite-probe — issue #1384. The implement cell's parked follow-up re-reads its parent PR:
//   • merged    → resume: emit a `retryNudge` so the re-run builds on the base branch's latest state
//   • closed    → escalate ONCE: emit `status: "escalated"` + a `question` naming the closed parent
//   • open      → keep waiting (the cell's timer loops back here)
//   • timed_out → the last-attempt probe (cell boundary timer) found it still open: escalate
// The `feature_prerequisites` edge is recorded on every probe and settled on every terminal verdict,
// so `/status` shows it exactly while the wait instance is parked.

import type { AppJobHandler } from "@nanobpm/urban";
import { classifyParent, type ProbeVerdict, prerequisiteQuestion, readSettledReason, recordPrerequisite, resumeNudge, settlePrerequisite } from "../../app/featurePrerequisite.ts";
import { fetchPrState } from "../../app/github.ts";
import { classifyGithubError, retryingGithubWorker } from "../../app/githubTransient.ts";
import { parsePr } from "../../app/prParse.ts";
import { wakeKeyOfHandle } from "../../app/readinessWake.ts";

interface In {
  prerequisitePr?: unknown;
  subjectKey?: unknown;
  lastAttempt?: unknown;
}

/** `fresh` bypasses the gh snapshot cache — set on the last-attempt probe, where a stale `open`
 *  snapshot of an already-merged parent would mis-settle the wait as `timed_out` and escalate. */
type PrReader = (repo: string, n: number, fresh: boolean) => Promise<{ merged: boolean; state: string } | null>;

export function makeHandler(read: PrReader): AppJobHandler<In, Record<string, unknown>> {
  return async (job, app) => {
    const parent = parsePr(job.variables.prerequisitePr);
    if (!parent) throw new Error("prerequisite-probe: prerequisitePr absent — the implement-cell park arm has regressed");
    const subjectKey = typeof job.variables.subjectKey === "string" && job.variables.subjectKey ? job.variables.subjectKey : parent.prKey;
    const lastAttempt = job.variables.lastAttempt === true;
    const st = await read(parent.repo, parent.number, lastAttempt).catch((err: unknown) => unreadable(err, app.log));
    const observed: ProbeVerdict = classifyParent(st, lastAttempt);
    // The edge is owned by the `prerequisite-wait` instance this probe runs in — the ONE place a run
    // parks (implement-cell for epic slices, feature.bpmn after releasing its repo lock). Upserting it
    // here keeps `/status` keyed on the instance that is actually waiting, whichever caller parked.
    const processKey = job.processInstanceKey != null ? String(job.processInstanceKey) : null;
    const runKey = await resolveRunKey(app.engine, processKey, app.log);
    const stored = recordPrerequisite(app.data, { subjectKey, dependsOnKey: parent.prKey, processKey, runKey });
    // A settled edge is terminal: a redelivered probe (its first completion was lost) REPLAYS the
    // persisted verdict and its outputs instead of routing on the latest read — e.g. a parent that
    // was closed and has since reopened must still escalate as `closed`, not resume polling unseen.
    const replayed = stored !== "parked";
    const verdict: ProbeVerdict = replayed ? stored : observed;
    app.log.info("prerequisite-probe", { subjectKey, prerequisitePr: parent.prKey, verdict, replayed });
    // Issue #1808: the park loop races its poll timer against `readiness-wake` on this key, so the
    // app's merge of the parent PR resumes the run at once.
    if (verdict === "open") return { prerequisiteState: verdict, wakeKey: wakeKeyOfHandle(parent.repo, parent.number) };
    const edge = { subjectKey, dependsOnKey: parent.prKey, processKey };
    if (verdict === "merged") {
      if (!replayed) settlePrerequisite(app.data, { ...edge, state: verdict });
      return { prerequisiteState: verdict, retryNudge: resumeNudge(parent.prKey) };
    }
    // The escalation question is persisted WITH the verdict, so a redelivery replays the original
    // evidence (e.g. "state UNKNOWN") rather than re-deriving a claim from a later, different read.
    let question = replayed ? readSettledReason(app.data, edge) : null;
    if (question === null) {
      // A legacy settled row with no persisted question must not assert "has not merged": its
      // original evidence is lost, so it is reported as unknown.
      question = prerequisiteQuestion(verdict, parent.prKey, subjectKey, replayed ? verdict === "timed_out" : st === null);
      if (!replayed) settlePrerequisite(app.data, { ...edge, state: verdict, reason: question });
    }
    return { prerequisiteState: verdict, status: "escalated", question };
  };
}

type RootReader = { searchProcessInstances?: (f: { processInstanceKeys: string[] }) => Promise<readonly { rootProcessInstanceKey?: string }[]> };

/** The owning run (root instance) of the wait helper, so `/status` reports the key that actually
 *  cancels the parked run — cancelling the helper alone leaves its parent stuck. Best-effort: an engine
 *  that omits the root (or a failed read) yields null, and the stored root is kept. */
export async function resolveRunKey(
  engine: RootReader | undefined,
  processKey: string | null,
  log: { warn: (m: string, d?: Record<string, unknown>) => void },
): Promise<string | null> {
  if (!processKey || !engine?.searchProcessInstances) return null;
  try {
    const [inst] = await engine.searchProcessInstances({ processInstanceKeys: [processKey] });
    const root = inst?.rootProcessInstanceKey;
    return typeof root === "string" && root !== "" ? root : null;
  } catch (err: unknown) {
    log.warn("prerequisite-probe: owning run key unresolved", { processKey, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/** A failed parent read is classified through the ONE GitHub failure classifier (#1252) and logged;
 *  either way it reads as "unknown" (null) — the caller does not park on it (detect) or keeps waiting
 *  inside the bounded loop (probe), so a quota window never burns into an incident. */
function unreadable(err: unknown, log: { warn: (m: string, d?: Record<string, unknown>) => void }): null {
  const f = classifyGithubError(err);
  log.warn("prerequisite: parent PR read failed", { cause: f.cause, transient: f.transient });
  return null;
}

export default retryingGithubWorker(makeHandler((repo, n, fresh) => fetchPrState(repo, n, process.env.GITHUB_TOKEN ?? "", { fresh })));
