// nano-workforce — "no provisioned workspace" review rounds are an INFRASTRUCTURE fault (issue #1548).
//
// A PR-based review round runs in the checkout the worker host provisions from the
// `io.nanobpm.agentTask.repository` envelope. When the host starts the job without it (a clone that hit
// the harness timeout, an envelope that never reached the job), the agent has no workspace. The prompt
// tells it to fail fast (app/workspaceContract.ts), but an agent that still reports `blocked` /
// `needs_input` used to count as a review round and open a generic retry question — 18 such rounds on 4
// hosts stalled one epic for 15 hours. This module is the ONE classifier and escalation builder:
//
//   • `WORKSPACE_FAULT_PATTERN` is the single regex. convergence-loop.bpmn's `gw-status` routes a
//     matching round on it (FEEL `matches`), and `workspaceFaultFeelCondition()` is the derived FEEL
//     condition; a drift test asserts the model carries exactly that condition.
//   • `pr.workspace-fault` (workers/workspace-fault/worker.ts) counts consecutive faults WITHOUT
//     recording a review round, retries the round, and after `WORKSPACE_FAULT_ESCALATE_AFTER` in a row
//     escalates with the distinct `infrastructure` kind via `pr.persist-escalation`.

/** Escalate after this many CONSECUTIVE no-workspace rounds. */
export const WORKSPACE_FAULT_ESCALATE_AFTER = 2;

/** The escalation kind recorded for an infrastructure (workspace-not-provisioned) escalation. */
export const WORKSPACE_FAULT_KIND = "infrastructure";

/** Lower-case regex (XML-Schema/FEEL- and JS-compatible: alternation, `?`, `[^…]` only) matching the
 * agent's report of a missing workspace. */
export const WORKSPACE_FAULT_PATTERN =
  "no provisioned workspaces?|workspaces? (is |was |are |were )?not provisioned|(agent_workspace|agent_repo_url|agent_repo_branch)[^a-z0-9]*(is |was |are |were )?(unset|not set|empty|missing)";

/** Is this round's reported text a "no provisioned workspace" fault? */
export function isWorkspaceFaultText(...texts: unknown[]): boolean {
  const re = new RegExp(WORKSPACE_FAULT_PATTERN);
  return texts.some((t) => typeof t === "string" && re.test(t.toLowerCase()));
}

/** The FEEL condition on `gw-status`'s workspace-fault arm, derived from the one pattern. */
export function workspaceFaultFeelCondition(): string {
  const text = '(if summary = null then "" else summary) + " " + (if question = null then "" else question)';
  return `=(status = "blocked" or status = "needs_input") and matches(lower case(${text}), "${WORKSPACE_FAULT_PATTERN}")`;
}

/** Pull the most informative clone/provisioning error line out of the agent's report, if any. */
export function cloneErrorOf(...texts: unknown[]): string | null {
  for (const t of texts) {
    if (typeof t !== "string") continue;
    for (const line of t.split("\n")) {
      const l = line.trim();
      if (!/clone|timed? ?out|provision|fatal:|error/i.test(l)) continue;
      // A line that is ONLY the missing-workspace report carries no diagnostic; one that also names
      // a cause ("…not provisioned (clone timed out)") does, so keep it.
      if (isWorkspaceFaultText(l) && !/clone|timed? ?out|fatal:|error/i.test(l.replace(new RegExp(WORKSPACE_FAULT_PATTERN, "gi"), ""))) continue;
      return l.slice(0, 500);
    }
  }
  return null;
}

/** Merge a host into the newline-joined distinct host list carried across consecutive faults. */
export function addHost(hosts: unknown, host: string | null | undefined): string {
  const list = typeof hosts === "string" ? hosts.split("\n").filter((h) => h.trim() !== "") : [];
  if (host && host.trim() !== "" && !list.includes(host.trim())) list.push(host.trim());
  return list.join("\n");
}

/** The fixed lead-in of every {@link workspaceFaultQuestion}. */
export const WORKSPACE_FAULT_QUESTION_PREFIX = "Infrastructure: workspace not provisioned.";

/** Is this escalation question an infrastructure (workspace-not-provisioned) escalation? Such a
 * question is per-occurrence: its "retry" answer must never be recorded as a durable adjudication or
 * replayed onto a LATER fault streak, or an unresolved provisioning failure would retry forever without
 * reaching an operator again. */
export function isWorkspaceFaultQuestion(question: unknown): boolean {
  return typeof question === "string" && question.trim().startsWith(WORKSPACE_FAULT_QUESTION_PREFIX);
}

/** The infrastructure escalation question, naming the host(s) and the clone error when known. */
export function workspaceFaultQuestion(input: { prKey: string; count: number; hosts: string; cloneError: string | null }): string {
  const hosts = input.hosts.split("\n").filter((h) => h !== "");
  return [
    `${WORKSPACE_FAULT_QUESTION_PREFIX} ${input.count} consecutive review rounds on ${input.prKey} started without a provisioned workspace (AGENT_WORKSPACE / AGENT_REPO_URL / AGENT_REPO_BRANCH unset), so no review could run. These rounds were not counted as review rounds.`,
    `Host(s): ${hosts.length > 0 ? hosts.join(", ") : "unknown"}.`,
    `Clone error: ${input.cloneError ?? "not reported"}.`,
    "This is a worker-host fault, not a review decision: check the host's clone/provisioning (timeout, credentials, disk) and the job's repository envelope, then reply to retry the round.",
  ].join("\n");
}
