// The caller instance of a called shared cell (a `callActivity` child): its immediate parent. ONE
// implementation shared by every host worker that runs inside a shared delivery-graph cell and must act
// on behalf of the CALLING graph instance — the work-SLA check (issue #1814) and the connector cell
// (issue #1815) — so the parent lookup never forks.
import type { EngineClient } from "@nanobpm/urban";

/** The parent (caller) process instance of child `childKey`. Throws when the engine cannot name it, so
 * the job retries (and incidents once exhausted) instead of acting on the wrong instance on a guess. */
export async function callerInstanceKey(
  engine: Pick<EngineClient, "searchProcessInstances">,
  childKey: string,
  label = "agent-sla-check",
  cell = "agent-work-sla",
): Promise<string> {
  const [child] = childKey.length > 0 ? await engine.searchProcessInstances({ processInstanceKeys: [childKey] }) : [];
  const parent = child?.parentProcessInstanceKey;
  if (typeof parent !== "string" || parent.length === 0) {
    throw new Error(`${label}: could not resolve the caller instance of ${cell} child ${childKey || "<no instance>"}; retrying`);
  }
  return parent;
}
