// pr.detect-prerequisite — issue #1384. Runs on the implement cell's non-clean arm (before reconcile):
// is this attempt blocked on an UNMERGED parent PR? If so, emit `prerequisitePr` so the run parks on the
// `prerequisite-wait` process (whose probe records the `feature_prerequisites` edge) instead of escalating
// "wait or stack?". A PR inferred only from escalation TEXT must read back as a real PR on GitHub — a
// mis-detected issue number falls through to the normal reconcile/escalation path. The structured
// `blockedOnPr` channel is trusted (an unreadable PR is retried by the bounded probe loop).
import type { AppJobHandler } from "@nanobpm/urban";
import { detectPrerequisite } from "../../app/featurePrerequisite.ts";
import { fetchPrState } from "../../app/github.ts";
import { classifyGithubError, retryingGithubWorker } from "../../app/githubTransient.ts";
import { parsePr } from "../../app/prParse.ts";

interface In {
  status?: unknown;
  blockedOnPr?: unknown;
  question?: unknown;
  summary?: unknown;
  repo?: unknown;
  pr?: unknown;
  subjectKey?: unknown;
  noPark?: unknown;
}

interface Out extends Record<string, unknown> {
  prerequisitePr: string | null;
  status?: string;
  question?: string;
}

/** Review #1392: an epic slice (`noPark`) never parks, so its prerequisite reaches the generic
 *  escalation path — whose builder never sees `blockedOnPr`. Synthesise a prerequisite-specific,
 *  answerable question naming the parent so the human knows exactly what the slice waits on. */
export function prerequisiteQuestion(prerequisitePr: string, summary: unknown): string {
  const s = typeof summary === "string" && summary.trim().length > 0 ? ` Agent summary: ${summary.trim()}` : "";
  return `This slice is blocked on the unmerged parent PR ${prerequisitePr}, and epic slices do not park while the plan holds the repo lock. Merge ${prerequisitePr} and answer to retry the slice, or answer with how to proceed (e.g. stack on it, or abandon the slice).${s}`;
}

type PrReader = (repo: string, n: number) => Promise<{ merged: boolean; state: string } | null>;

export function makeHandler(read: PrReader): AppJobHandler<In, Out> {
  return async (job, app) => {
    const v = job.variables;
    const found = detectPrerequisite(v);
    if (!found) return { prerequisitePr: null };
    const explicit = parsePr(typeof v.blockedOnPr === "string" ? v.blockedOnPr : "")?.prKey === found;
    if (!explicit) {
      const p = parsePr(found);
      const st = p ? await read(p.repo, p.number).catch((err: unknown) => unreadable(err, app.log)) : null;
      if (st === null) {
        app.log.info("detect-prerequisite: named PR unreadable — not parking", { prerequisitePr: found });
        return { prerequisitePr: null };
      }
    }
    if (v.noPark === true) {
      const own = typeof v.question === "string" && v.question.trim().length > 0;
      if (own) return { prerequisitePr: found };
      return { prerequisitePr: found, status: "escalated", question: prerequisiteQuestion(found, v.summary) };
    }
    app.log.info("detect-prerequisite: parking behind unmerged parent", { subjectKey: v.subjectKey, prerequisitePr: found, explicit });
    return { prerequisitePr: found };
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

export default retryingGithubWorker(makeHandler((repo, n) => fetchPrState(repo, n, process.env.GITHUB_TOKEN ?? "")));
