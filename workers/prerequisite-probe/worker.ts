// pr.prerequisite-probe — issue #1384. The implement cell's parked follow-up re-reads its parent PR:
//   • merged    → resume: emit a `retryNudge` so the re-run builds on the base branch's latest state
//   • closed    → escalate ONCE: emit `status: "escalated"` + a `question` naming the closed parent
//   • open      → keep waiting (the cell's timer loops back here)
//   • timed_out → the last-attempt probe (cell boundary timer) found it still open: escalate
// The `feature_prerequisites` edge is settled on every terminal verdict, so `/status` drops it.
import type { AppJobHandler } from "@nanobpm/urban";
import { classifyParent, type ProbeVerdict, prerequisiteQuestion, resumeNudge, settlePrerequisite } from "../../app/featurePrerequisite.ts";
import { fetchPrState } from "../../app/github.ts";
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
    const st = await read(parent.repo, parent.number).catch(() => null);
    const verdict: ProbeVerdict = classifyParent(st, job.variables.lastAttempt === true);
    app.log.info("prerequisite-probe", { subjectKey, prerequisitePr: parent.prKey, verdict });
    if (verdict === "open") return { prerequisiteState: verdict };
    settlePrerequisite(app.data, { subjectKey, dependsOnKey: parent.prKey, state: verdict });
    if (verdict === "merged") return { prerequisiteState: verdict, retryNudge: resumeNudge(parent.prKey) };
    return { prerequisiteState: verdict, status: "escalated", question: prerequisiteQuestion(verdict, parent.prKey, subjectKey) };
  };
}

export default makeHandler((repo, n) => fetchPrState(repo, n, process.env.GITHUB_TOKEN ?? ""));
