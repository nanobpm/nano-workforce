// The durable record of agent budgets that ran out (issue #891, migration 296).
import type { DataLayer } from "@nanobpm/urban";
import type { AgentLimit } from "./agentBudgets.ts";

export interface AgentBudgetAlert {
  /** `queue:<job type>` for a grouped queue alert, else `<job key>:<limit>`. */
  id: string;
  limit_kind: string;
  job_type: string;
  job_key: string | null;
  process_instance_key: string | null;
  question: string;
  checkpoint_ref: string | null;
  /** The human-escalation instance the watchdog raised; NULL when the job's own process escalates. */
  escalation_instance_key: string | null;
  raised_at: string;
  resolved_at: string | null;
}

export const agentBudgetAlerts = (data: DataLayer) => data.table<AgentBudgetAlert>("agent_budget_alerts", "id");

/** Every unresolved alert. Raw SQL: the table gateway's equality filter cannot match NULL. */
export const openAgentBudgetAlerts = (data: DataLayer): Promise<AgentBudgetAlert[]> =>
  data.open().query<AgentBudgetAlert>("SELECT * FROM agent_budget_alerts WHERE resolved_at IS NULL");

/** Insert an alert, or replace a resolved one with the same id. */
export async function saveAgentBudgetAlert(data: DataLayer, alert: AgentBudgetAlert): Promise<void> {
  const table = agentBudgetAlerts(data);
  if (await table.get(alert.id)) {
    const { id, ...patch } = alert;
    await table.update(id, patch);
  } else {
    await table.insert(alert);
  }
}

/** Record the verdict of a job's own `pr.agent-sla-check`, for the step that escalates it. */
export async function recordAgentBudgetVerdict(
  data: DataLayer,
  v: {
    limit: Exclude<AgentLimit, "queue">;
    jobType: string;
    jobKey: string;
    processInstanceKey: string;
    question: string;
    checkpointRef: string | null;
    now: string;
  },
): Promise<void> {
  await saveAgentBudgetAlert(data, {
    id: `${v.jobKey}:${v.limit}`,
    limit_kind: v.limit,
    job_type: v.jobType,
    job_key: v.jobKey,
    process_instance_key: v.processInstanceKey,
    question: v.question,
    checkpoint_ref: v.checkpointRef,
    escalation_instance_key: null,
    raised_at: v.now,
    resolved_at: null,
  });
}
