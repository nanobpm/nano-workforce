// Per-wait identity for the convergence loop's `readiness-ready` waits (issue #1407).
//
// `gw-review-wait` and `gw-assessment-wait` both park on `readiness-ready`. Correlating on `prKey`
// alone let a delayed publish (buffered by the engine past the wait it was meant for) release a
// LATER wait on the same PR without a new review. The worker that parks the PR row now ARMS a key
// unique to that park, persists it in `readiness_waits`, and returns it as the `readinessWaitKey`
// process variable the message subscription correlates on. Every publisher correlates on the key
// read back from the same table, so a stale publish addresses a wait that no longer exists and can
// never release a newer one. This module is the ONE implementation of the key's shape, storage and
// lookup — the parkers and the poller never build it themselves.
import type { DataLayer } from "@nanobpm/urban";

/** The process variable the `readiness-ready` subscription in `convergence-loop.bpmn` correlates on. */
export const READINESS_WAIT_KEY_VAR = "readinessWaitKey";

/** The per-wait correlation key: deterministic in the parking job, so a redelivered or replayed park
 * re-arms the SAME key, while any later park (a different job) gets a different one. */
export function readinessWaitKeyFor(prKey: string, jobKey: string | number): string {
  return `${prKey}@wait:${String(jobKey)}`;
}

interface ReadinessWaitRow {
  pr_key: string;
  wait_key: string;
  armed_at: string;
}

const waits = (data: DataLayer) => data.table<ReadinessWaitRow>("readiness_waits", "pr_key");

/** Persist `waitKey` as the PR's current readiness wait (replaces any earlier one). */
export async function armReadinessWait(data: DataLayer, prKey: string, waitKey: string): Promise<void> {
  const armed_at = new Date().toISOString();
  const t = waits(data);
  if (await t.get(prKey)) await t.update(prKey, { wait_key: waitKey, armed_at });
  else await t.insert({ pr_key: prKey, wait_key: waitKey, armed_at });
}

/** Forget the PR's armed wait once it is released, so the next publish falls back to the legacy
 * `prKey` correlation until the next park arms a new key — mirroring the process, which clears its
 * `readinessWaitKey` when the wait's catch fires. With `onlyKey`, only that wait is forgotten: a
 * NEWER wait armed meanwhile is left intact. */
export async function clearReadinessWait(data: DataLayer, prKey: string, onlyKey?: string): Promise<void> {
  const t = waits(data);
  if (onlyKey !== undefined && (await t.get(prKey))?.wait_key !== onlyKey) return;
  await t.delete(prKey);
}

/** The correlation key a `readiness-ready` publish for `prKey` must use: the armed per-wait key, or
 * `prKey` when none is armed (an instance whose wait predates #1407 subscribes on `prKey`). */
export async function readinessCorrelationKey(data: DataLayer, prKey: string): Promise<string> {
  const key = (await waits(data).get(prKey))?.wait_key;
  return typeof key === "string" && key !== "" ? key : prKey;
}
