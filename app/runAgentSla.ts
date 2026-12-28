// Durable per-run agent SLA (issue #1160) — the `run_agent_sla` row (migration 161) recording the
// EFFECTIVE `agentSlaTimeout` a run was seeded with and its source. Written once per start by the
// seeders (`startFeature`, `submitPr`); read by `startMerge` (the merge-loop re-seeds the same
// budget), by `submitPr` (a feature's PR inherits its run's budget), by the SLA escalation recorders
// (to name the source) and by the feature page (`feature_read_model.agent_sla`).

import type { DataLayer } from "@nanobpm/urban";
import type { AgentSlaSource, ResolvedAgentSla } from "./agentSla.ts";

interface RunAgentSlaRow {
  subject_key: string;
  timeout: string;
  source: string;
  /** Issue #1336: the implement (`senior:feature`) job's own budget, when the run seeds one (migration 175). */
  implement_timeout?: string | null;
  implement_source?: string | null;
  updated_at: string;
}

const table = (data: DataLayer) => data.table<RunAgentSlaRow>("run_agent_sla", "subject_key");

export const asSource = (s: string): AgentSlaSource =>
  s === "explicit" ? "explicit" : s.startsWith("label:") ? `label:${s.slice("label:".length)}` : "default";

/** Upsert the effective SLA for a run (keyed `owner/repo#N`). `implement` is the implement job's own
 * budget (issue #1336) — persisted beside, never instead of, the run's global budget, which the PR and
 * merge stages inherit via {@link getRunAgentSla}. */
export async function recordRunAgentSla(
  data: DataLayer,
  subjectKey: string,
  sla: ResolvedAgentSla,
  implement: ResolvedAgentSla | null = null,
): Promise<void> {
  const t = table(data);
  const row = {
    timeout: sla.timeout,
    source: sla.source,
    implement_timeout: implement?.timeout ?? null,
    implement_source: implement?.source ?? null,
    updated_at: new Date().toISOString(),
  };
  if (await t.get(subjectKey)) await t.update(subjectKey, row);
  else await t.insert({ subject_key: subjectKey, ...row });
}

/** The recorded effective SLA for a run, or `null` when none was recorded (a run started before #1160). */
export async function getRunAgentSla(
  data: DataLayer,
  subjectKey: string | null | undefined,
): Promise<ResolvedAgentSla | null> {
  if (!subjectKey) return null;
  const row = await table(data).get(subjectKey);
  return row ? { timeout: row.timeout, source: asSource(row.source) } : null;
}
