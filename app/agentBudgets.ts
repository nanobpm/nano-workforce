// Agent-job budgets (issue #891): the ONE policy deciding when an agent job has used up its time.
// Three separate limits replace the single wall-clock timer:
//
//   • queue    — created but unclaimed for too long: a CAPACITY problem; nothing is ever cancelled.
//   • progress — claimed, but no transcript activity or new WIP checkpoint, or only repeating the same
//                tool calls with the same results. A renewed lease is NOT progress.
//   • ceiling  — the absolute per-job-type backstop since activation (`app/agentSla.ts` resolves it).
//
// Pure except for the typed env reads. Both enforcers route through `judgeAgentJob`: the in-process
// `pr.agent-sla-check` cells and the app-side watchdog (`app/agentWatchdog.ts`).
import { readEnv } from "./contracts.ts";
import { isoDuration, isoDurationToMs } from "./reviewWait.ts";

export const DEFAULT_AGENT_QUEUE_LIMIT = "PT1H";
export const DEFAULT_AGENT_PROGRESS_LIMIT = "PT30M";

/** Consecutive tool calls that only repeat recent call+result pairs before the agent counts as looping. */
export const LOOP_REPEAT_THRESHOLD = 20;

const positive = (raw: string | undefined, def: string): string => {
  const parsed = isoDuration(raw, def);
  return isoDurationToMs(parsed, "PT0S") > 0 ? parsed : def;
};

export const agentQueueLimit = (raw = readEnv("NANO_PR_AGENT_QUEUE_LIMIT")): string => positive(raw, DEFAULT_AGENT_QUEUE_LIMIT);
export const agentProgressLimit = (raw = readEnv("NANO_PR_AGENT_PROGRESS_LIMIT")): string =>
  positive(raw, DEFAULT_AGENT_PROGRESS_LIMIT);

export type AgentLimit = "queue" | "progress" | "ceiling";

export interface AgentBudgets {
  readonly queue: string;
  readonly progress: string;
  readonly ceiling: string;
}

export interface AgentJobFacts {
  /** ISO ts the job was first observed. */
  readonly firstSeenAt: string | null;
  /** ISO ts a worker claimed this attempt; `null` ⇒ still queued. */
  readonly activatedAt: string | null;
  /** ISO ts of the last observed progress. `null` ⇒ progress is not observable for this job (no relay,
   * or its worker is not connected), so only the ceiling bounds it. */
  readonly progressAt: string | null;
}

/** Which budget the job has exhausted at `now`, or `null`. The ceiling outranks progress. */
export function judgeAgentJob(facts: AgentJobFacts, budgets: AgentBudgets, now: string): AgentLimit | null {
  const at = Date.parse(now);
  const elapsed = (since: string | null, limit: string): boolean => {
    const from = since === null ? Number.NaN : Date.parse(since);
    const ms = isoDurationToMs(limit, "PT0S");
    return Number.isFinite(from) && ms > 0 && at - from >= ms;
  };
  if (facts.activatedAt === null) return elapsed(facts.firstSeenAt, budgets.queue) ? "queue" : null;
  if (elapsed(facts.activatedAt, budgets.ceiling)) return "ceiling";
  // Activation is itself progress: an earlier attempt's silence never counts against this one.
  if (facts.progressAt === null || Date.parse(facts.progressAt) < Date.parse(facts.activatedAt)) {
    return facts.progressAt === null ? null : elapsed(facts.activatedAt, budgets.progress) ? "progress" : null;
  }
  return elapsed(facts.progressAt, budgets.progress) ? "progress" : null;
}
