// Engine-truth liveness of an owning process instance (issue #846 review).
//
// A row's ownership key (`process_key`) is NOT a liveness signal: an in-app cancel keeps the key and
// records the termination separately, and a status outside the binding's `activeStatuses` (e.g. a
// feature run's `opened`) is never folded to `abandoned` by the tracking view. Any side effect that
// must only fire for a still-running run (e.g. un-drafting the first-push draft) asks the ENGINE.

import type { EngineClient } from "@nanobpm/urban";

/** Is `processKey` an ACTIVE engine process instance? Fails CLOSED: a blank key, an engine without a
 * search seam, a read that throws, or an instance the engine does not report (or reports in any other
 * state) is `false`. */
export async function processInstanceActive(
  engine: Partial<Pick<EngineClient, "searchProcessInstances">> | null | undefined,
  processKey: string | number | null | undefined,
): Promise<boolean> {
  if (processKey === null || processKey === undefined || String(processKey) === "") return false;
  const key = String(processKey);
  if (!engine || typeof engine.searchProcessInstances !== "function") return false;
  try {
    const found = await engine.searchProcessInstances({ processInstanceKeys: [key] });
    return found.some((i) => String(i.processInstanceKey) === key && i.state === "ACTIVE");
  } catch {
    return false;
  }
}
