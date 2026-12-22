// pr.scope-rulings — rebuild the scope classifier's ruling view from LIVE adjudications (issue #1794
// review). Runs on the way to `classify-scope` (before its PR-liveness gate). The process-scoped `scopeRulings` ledger and the
// legacy `scopeAnswer` are caches the convergence loop carries between rounds; they cannot see a human
// revert (which tombstones the `pr_adjudications` row) and an auto-applied or crash-retried answer can
// re-fold an older decision into them. This task re-derives both from the durable store through the ONE
// canonical `rebuildScopeRulings` (app/adjudications.ts): each operator ruling carries its stored decided
// question, a newer operator correction supersedes in place, revoked rows are dropped, and agent /
// unattributed answers are handed over separately as `scopeAdvisories` (issue #1821). It declares no
// output mappings, so its results replace the process variables the classifier reads.
//
// `loadLiveScopeRulings` is the ONE loader: `pr.scope-rulings-check` re-runs it at the convergence
// commit to detect a ruling set that changed after classification (issue #1821).
import type { AppJobHandler, DataLayer } from "@nanobpm/urban";
import { advisoryRulingFingerprint, prAdjudications, rebuildScopeRulings, type ScopeRulingsView } from "../../app/adjudications.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { parseScopeRulings } from "../../app/scopeRuling.ts";
import { serialSection } from "../../app/serialTx.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["pr.scope-rulings"];

interface Out extends Record<string, unknown> {
  scopeRulings: string | null;
  scopeAdvisories: string | null;
  scopeAnswer: string | null;
  scopeAnsweredBy: string | null;
}

/** Read the live adjudication store for `prKey` and rebuild the classifier's ruling view. */
export async function loadLiveScopeRulings(
  data: DataLayer,
  input: { prKey: string; scopeRulings?: string | null; scopeAnswer?: string | null; scopeAnsweredBy?: string | null },
): Promise<ScopeRulingsView> {
  return readLiveScopeRulings(data, input, serialSection);
}

/** {@link loadLiveScopeRulings} for a caller that ALREADY holds the process-wide serial queue (inside a
 *  `serialTx`, e.g. the merge handoff's ownership fence — issue #1821 review): re-entering the queue
 *  there would deadlock, and holding it already gives the same committed-only view. */
export async function loadLiveScopeRulingsInQueue(
  data: DataLayer,
  input: { prKey: string; scopeRulings?: string | null; scopeAnswer?: string | null; scopeAnsweredBy?: string | null },
): Promise<ScopeRulingsView> {
  return readLiveScopeRulings(data, input, (fn) => fn());
}

async function readLiveScopeRulings(
  data: DataLayer,
  input: { prKey: string; scopeRulings?: string | null; scopeAnswer?: string | null; scopeAnsweredBy?: string | null },
  section: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<ScopeRulingsView> {
  const { prKey } = input;
  // Every read holds the process-wide serial queue, so none sees another handler's UNCOMMITTED
  // transaction (e.g. a `revertAgentCompletion` tombstone that may still roll back).
  const { rows, escs, revoked } = await section(async () => {
    const rows = await prAdjudications(data).find({ pr_key: prKey });
    // Escalation history is only a fallback for LEGACY operator rows recorded without their question.
    const needLegacy = rows.some((r) => r.adjudicated_kind === "human" && (typeof r.question !== "string" || r.question.trim() === ""));
    // Project only the question text in id order: never load every escalation's full transcript.
    const escs = needLegacy
      ? await data.open().query<{ question: unknown }>(`SELECT "question" FROM "escalations" WHERE "pr_key" = ? ORDER BY "id" ASC`, [prKey])
      : [];
    // An advisory is revoked when its source completion was reverted (or no longer exists).
    const sources = rows.filter((r) => advisoryRulingFingerprint(r.question_fingerprint) !== undefined && r.source_completion_id != null).map((r) => Number(r.source_completion_id));
    const revoked = new Set<number>();
    if (sources.length > 0) {
      const live = await data
        .open()
        .query<{ id: unknown }>(`SELECT "id" FROM "task_completions" WHERE "reverted" = 0 AND "id" IN (${sources.map(() => "?").join(",")})`, sources);
      const ok = new Set(live.map((r) => Number(r.id)));
      for (const id of sources) if (!ok.has(id)) revoked.add(id);
    }
    return { rows, escs, revoked };
  });
  // Both only supply decided QUESTION text for legacy rows; every answer comes from the live row.
  const questions = [
    ...parseScopeRulings(input.scopeRulings).map((e) => e.question),
    ...escs.map((e) => (typeof e.question === "string" ? e.question : "")),
  ];
  return rebuildScopeRulings(rows, questions, { scopeAnswer: input.scopeAnswer ?? null, scopeAnsweredBy: input.scopeAnsweredBy ?? null }, { revokedCompletions: revoked });
}

const handler: AppJobHandler<In, Out> = async (job, app) => {
  const { prKey, scopeRulings, scopeAnswer, scopeAnsweredBy } = job.variables;
  const view = await loadLiveScopeRulings(app.data, { prKey, scopeRulings, scopeAnswer, scopeAnsweredBy });
  return { ...view };
};

export default retryingGithubWorker(handler);
