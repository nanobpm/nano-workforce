// pr.detect-prerequisite — issue #1384. Runs on the implement cell's non-clean arm (before reconcile):
// is this attempt blocked on an UNMERGED parent PR? If so, emit `prerequisitePr` so the run parks on the
// `prerequisite-wait` process (whose probe records the `feature_prerequisites` edge) instead of escalating
// "wait or stack?". A PR inferred only from escalation TEXT must read back as a real PR on GitHub — a
// mis-detected issue number falls through to the normal reconcile/escalation path. The structured
// `blockedOnPr` channel is trusted (an unreadable PR is retried by the bounded probe loop).
import type { AppJobHandler } from "@nanobpm/urban";
import { detectPrerequisite, findSameWaveSibling, REPLAN_STATUS, type SiblingCandidate } from "../../app/featurePrerequisite.ts";
import { fetchPrHead, fetchPrState } from "../../app/github.ts";
import { classifyGithubError, retryingGithubWorker } from "../../app/githubTransient.ts";
import { planTasks } from "../../app/plan.ts";
import { parsePr } from "../../app/prParse.ts";
import { sliceBranchCreate } from "../../app/repoEnvelope.ts";

interface In {
  status?: unknown;
  blockedOnPr?: unknown;
  question?: unknown;
  summary?: unknown;
  repo?: unknown;
  pr?: unknown;
  subjectKey?: unknown;
  noPark?: unknown;
  task?: unknown;
}

interface Out extends Record<string, unknown> {
  prerequisitePr: string | null;
  status?: string;
  question?: string;
  summary?: string;
  replanAfterTask?: string;
}

/** Review #1392: an epic slice (`noPark`) never parks, so its prerequisite reaches the generic
 *  escalation path — whose builder never sees `blockedOnPr`. Synthesise a prerequisite-specific,
 *  answerable question naming the parent so the human knows exactly what the slice waits on. */
export function prerequisiteQuestion(prerequisitePr: string, summary: unknown): string {
  const s = typeof summary === "string" && summary.trim().length > 0 ? ` Agent summary: ${summary.trim()}` : "";
  return `This slice is blocked on the unmerged parent PR ${prerequisitePr}, and epic slices do not park while the plan holds the repo lock. Merge ${prerequisitePr} and answer to retry the slice, or answer with how to proceed (e.g. stack on it, or abandon the slice).${s}`;
}

type PrReader = (repo: string, n: number) => Promise<{ merged: boolean; state: string } | null>;
type HeadReader = (repo: string, n: number) => Promise<{ headRef: string | null; headRepo: string | null } | null>;
type PlanTaskLoader = (planKey: string) => Promise<SiblingCandidate[]>;

/** Issue #1419 — the plan-fanout replan summary recorded on a slice serialized behind its sibling. */
export function replanSummary(prerequisitePr: string, sibling: string): string {
  return `Blocked on ${prerequisitePr}, owned by same-wave sibling slice ${sibling}: serialized to run after it in a later wave.`;
}

export function makeHandler(
  read: PrReader,
  readHead: HeadReader = async () => null,
  loadPlanTasks?: PlanTaskLoader,
): AppJobHandler<In, Out> {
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
      // Issue #1419: a parent PR owned by a SIBLING slice of the same wave can never merge while this
      // slice holds the wave open — route to replanning (serialize the two) instead of a human.
      const sibling = await sameWaveSibling(v, found, readHead, loadPlanTasks ?? ((k) => planTasks(app.data).find({ plan_key: k })), app.log);
      if (sibling !== null) {
        app.log.info("detect-prerequisite: parent owned by a same-wave sibling — replanning", { subjectKey: v.subjectKey, prerequisitePr: found, sibling });
        return { prerequisitePr: found, status: REPLAN_STATUS, replanAfterTask: sibling, summary: replanSummary(found, sibling) };
      }
      const own = typeof v.question === "string" && v.question.trim().length > 0;
      if (own) return { prerequisitePr: found };
      return { prerequisitePr: found, status: "escalated", question: prerequisiteQuestion(found, v.summary) };
    }
    app.log.info("detect-prerequisite: parking behind unmerged parent", { subjectKey: v.subjectKey, prerequisitePr: found, explicit });
    return { prerequisitePr: found };
  };
}

async function sameWaveSibling(
  v: In,
  found: string,
  readHead: HeadReader,
  load: PlanTaskLoader,
  log: { warn: (m: string, d?: Record<string, unknown>) => void },
): Promise<string | null> {
  const planKey = typeof v.subjectKey === "string" ? v.subjectKey : "";
  const t = v.task;
  const ownId = t !== null && typeof t === "object" && "id" in t && typeof t.id === "string" ? t.id : "";
  const p = parsePr(found);
  if (planKey === "" || ownId === "" || !p) return null;
  const rows = await load(planKey);
  if (rows.length === 0) return null;
  const byKey = findSameWaveSibling(rows, ownId, p.prKey, null, sliceBranchCreate);
  if (byKey !== null) return byKey;
  // The head-branch fallback only identifies a sibling when the prerequisite PR lives in the slice's
  // repository AND its head branch does too — a `feat/<id>` branch in an unrelated repo or a fork is
  // not this plan's slice branch (review #1753).
  const sliceRepo = typeof v.repo === "string" && v.repo.trim() !== "" ? v.repo.trim() : (parsePr(planKey)?.repo ?? "");
  if (sliceRepo === "" || !sameRepo(p.repo, sliceRepo)) return null;
  const head = await readHead(p.repo, p.number).catch((err: unknown) => unreadable(err, { warn: log.warn }));
  if (!head?.headRepo || !sameRepo(head.headRepo, sliceRepo)) return null;
  return findSameWaveSibling(rows, ownId, p.prKey, head.headRef, sliceBranchCreate);
}

const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** A failed parent read is classified through the ONE GitHub failure classifier (#1252) and logged.
 *  A TRANSIENT failure (rate limit, 5xx, network) is RETHROWN so `retryingGithubWorker` retries the
 *  detection — swallowing it would misread "can't tell yet" as "no prerequisite / no sibling" and send
 *  the slice to a human (review #1753). Only a permanent failure reads as "unknown" (null). */
function unreadable(err: unknown, log: { warn: (m: string, d?: Record<string, unknown>) => void }): null {
  const f = classifyGithubError(err);
  log.warn("prerequisite: parent PR read failed", { cause: f.cause, transient: f.transient });
  if (f.transient) throw err;
  return null;
}

export default retryingGithubWorker(makeHandler(
  (repo, n) => fetchPrState(repo, n, process.env.GITHUB_TOKEN ?? ""),
  async (repo, n) => {
    const h = await fetchPrHead(repo, n, process.env.GITHUB_TOKEN ?? "");
    return h ? { headRef: h.headRef ?? null, headRepo: h.headRepo ?? null } : null;
  },
));
