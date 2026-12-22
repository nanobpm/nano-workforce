// pr.scope-rulings — rebuild the scope classifier's ruling view from LIVE adjudications (issue #1794
// review). Runs on the way to `classify-scope` (before its PR-liveness gate). The process-scoped `scopeRulings` ledger and the
// legacy `scopeAnswer` are caches the convergence loop carries between rounds; they cannot see a human
// revert (which tombstones the `pr_adjudications` row) and an auto-applied or crash-retried answer can
// re-fold an older decision into them. This task re-derives both from the durable store through the ONE
// canonical `rebuildScopeRulings` (app/adjudications.ts): the newest live operator ruling per
// fingerprint wins and revoked rows are dropped. It declares no output mappings, so its results replace
// the process variables the classifier reads.
import type { AppJobHandler } from "@nanobpm/urban";
import { prAdjudications, rebuildScopeRulings } from "../../app/adjudications.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { parseScopeRulings } from "../../app/scopeRuling.ts";
import { serialSection } from "../../app/serialTx.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["pr.scope-rulings"];

interface Out extends Record<string, unknown> {
  scopeRulings: string | null;
  scopeAnswer: string | null;
  scopeAnsweredBy: string | null;
}

const handler: AppJobHandler<In, Out> = async (job, app) => {
  const { prKey, scopeRulings, scopeAnswer, scopeAnsweredBy } = job.variables;
  // Both reads hold the process-wide serial queue, so neither sees another handler's UNCOMMITTED
  // transaction (e.g. a `revertAgentCompletion` tombstone that may still roll back).
  const { rows, escs } = await serialSection(async () => {
    const rows = await prAdjudications(app.data).find({ pr_key: prKey });
    // Only a HUMAN adjudication can become a ruling, so with none the escalation history cannot
    // contribute an entry: skip that read (still rebuild below, which clears a stale cached answer).
    if (!rows.some((r) => r.adjudicated_kind === "human")) return { rows, escs: [] };
    // Project only the question text in id order: never load every escalation's full transcript.
    const escs = await app.data.open().query<{ question: unknown }>(`SELECT "question" FROM "escalations" WHERE "pr_key" = ? ORDER BY "id" ASC`, [prKey]);
    return { rows, escs };
  });
  // Both only supply decided QUESTION text (the store keeps a fingerprint, not the text); every answer
  // comes from the live adjudication row. Escalations go last, oldest to newest, so the newest wording wins.
  const questions = [
    ...parseScopeRulings(scopeRulings).map((e) => e.question),
    ...escs.map((e) => (typeof e.question === "string" ? e.question : "")),
  ];
  const view = rebuildScopeRulings(rows, questions, { scopeAnswer: scopeAnswer ?? null, scopeAnsweredBy: scopeAnsweredBy ?? null });
  return { ...view };
};

export default retryingGithubWorker(handler);
