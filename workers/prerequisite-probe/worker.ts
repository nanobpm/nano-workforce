// pr.prerequisite-probe — issue #1384. The implement cell's parked follow-up re-reads its parent PR:
//   • merged    → resume: emit a `retryNudge` so the re-run builds on the base branch's latest state
//   • closed    → escalate ONCE: emit `status: "escalated"` + a `question` naming the closed parent
//   • open      → keep waiting (the cell's timer loops back here)
//   • timed_out → the last-attempt probe (cell boundary timer) found it still open: escalate
// The `feature_prerequisites` edge is recorded on every probe and settled on every terminal verdict,
// so `/status` shows it exactly while the wait instance is parked.
import type { AppJobHandler } from "@nanobpm/urban";
import { classifyParent, type ProbeVerdict, prerequisiteQuestion, recordPrerequisite, resumeNudge, settlePrerequisite } from "../../app/featurePrerequisite.ts";
import { fetchPrState } from "../../app/github.ts";
import { classifyGithubError } from "../../app/githubTransient.ts";
import { parsePr } from "../../app/prParse.ts";

interface In {
  prerequisitePr?: unknown;
  subjectKey?: unknown;
  lastAttempt?: unknown;
}

type PrReader = (repo: string, n: number) => Promise<{ merged: boolean; state: string } | null>;

export function makeHandler(read: PrReader): AppJobHandler<In, Record<string, unknown>> {
  return async (job, app) => {
    const parent = parsePr(job.variables.prerequisitePr);
    if (!parent) throw new Error("prerequisite-probe: prerequisitePr absent — the implement-cell park arm has regressed");
    const subjectKey = typeof job.variables.subjectKey === "string" && job.variables.subjectKey ? job.variables.subjectKey : parent.prKey;
    const st = await read(parent.repo, parent.number).catch((err: unknown) => unreadable(err, app.log));
    const verdict: ProbeVerdict = classifyParent(st, job.variables.lastAttempt === true);
    app.log.info("prerequisite-probe", { subjectKey, prerequisitePr: parent.prKey, verdict });
    // The edge is owned by the `prerequisite-wait` instance this probe runs in — the ONE place a run
    // parks (implement-cell for epic slices, feature.bpmn after releasing its repo lock). Upserting it
    // here keeps `/status` keyed on the instance that is actually waiting, whichever caller parked.
    const processKey = job.processInstanceKey != null ? String(job.processInstanceKey) : null;
    recordPrerequisite(app.data, { subjectKey, dependsOnKey: parent.prKey, processKey });
    if (verdict === "open") return { prerequisiteState: verdict };
    settlePrerequisite(app.data, { subjectKey, dependsOnKey: parent.prKey, processKey, state: verdict });
    if (verdict === "merged") return { prerequisiteState: verdict, retryNudge: resumeNudge(parent.prKey) };
    return { prerequisiteState: verdict, status: "escalated", question: prerequisiteQuestion(verdict, parent.prKey, subjectKey) };
  };
}

/** A failed parent read is classified through the ONE GitHub failure classifier (#1252) and logged;
 *  either way it reads as "unknown" (null) — the caller does not park on it (detect) or keeps waiting
 *  inside the bounded loop (probe), so a quota window never burns into an incident. */
function unreadable(err: unknown, log: { warn: (m: string, d?: Record<string, unknown>) => void }): null {
  const f = classifyGithubError(err);
  log.warn("prerequisite: parent PR read failed", { cause: f.cause, transient: f.transient });
  return null;
}

export default makeHandler((repo, n) => fetchPrState(repo, n, process.env.GITHUB_TOKEN ?? ""));
