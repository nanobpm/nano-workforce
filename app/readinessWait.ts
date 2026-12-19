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
import { serialTx } from "./serialTx.ts";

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

/** Persist `waitKey` as the PR's current readiness wait (replaces any earlier one). ONE atomic upsert:
 * a read-then-update/insert raced a concurrent release deleting the row between the read and the
 * write, so the `update` matched no row and the armed key was silently lost (#1593 review). */
export async function armReadinessWait(data: DataLayer, prKey: string, waitKey: string): Promise<void> {
  const armed_at = new Date().toISOString();
  await serialTx(data.open(), (q) =>
    q.exec(
      `INSERT INTO "readiness_waits" ("pr_key", "wait_key", "armed_at") VALUES (?, ?, ?)
       ON CONFLICT("pr_key") DO UPDATE SET "wait_key" = excluded."wait_key", "armed_at" = excluded."armed_at"`,
      [prKey, waitKey, armed_at],
    ),
  );
}

/** Forget the PR's armed wait once it is released, so the next publish falls back to the legacy
 * `prKey` correlation until the next park arms a new key — mirroring the process, which clears its
 * `readinessWaitKey` when the wait's catch fires. With `onlyKey`, only that wait is forgotten: a
 * NEWER wait armed meanwhile is left intact — matched in ONE conditional `DELETE`, never a
 * read-then-delete a concurrent arm could interleave with (#1593 review). */
export async function clearReadinessWait(data: DataLayer, prKey: string, onlyKey?: string): Promise<void> {
  if (onlyKey === undefined) {
    await waits(data).delete(prKey); // unconditional: a single statement, nothing to interleave with
    return;
  }
  await serialTx(data.open(), (q) => q.exec(`DELETE FROM "readiness_waits" WHERE "pr_key" = ? AND "wait_key" = ?`, [prKey, onlyKey]));
}

/** The correlation key a `readiness-ready` publish for `prKey` must use: the armed per-wait key, or
 * `prKey` when none is armed (an instance whose wait predates #1407 subscribes on `prKey`). */
export async function readinessCorrelationKey(data: DataLayer, prKey: string): Promise<string> {
  const key = (await waits(data).get(prKey))?.wait_key;
  return typeof key === "string" && key !== "" ? key : prKey;
}

/** SQL predicate (for an `UPDATE pull_requests … WHERE`) that holds only while `waitKey` — the key a
 * release SAMPLED with its wait snapshot — is still the PR's armed wait. Binds two params: `waitKey`
 * twice. A sampled `prKey` (legacy: none armed) holds only while still none is armed. Folding it into
 * the release's own conditional write makes "is this still the wait I sampled?" atomic with the
 * release, so a re-park arming K2 after the sample can never be released by a trigger meant for K1
 * (#1593 review). */
export const WAIT_KEY_HELD_SQL = `((? = "pull_requests"."pr_key" AND NOT EXISTS (SELECT 1 FROM "readiness_waits" w WHERE w."pr_key" = "pull_requests"."pr_key"))
  OR EXISTS (SELECT 1 FROM "readiness_waits" w WHERE w."pr_key" = "pull_requests"."pr_key" AND w."wait_key" = ?))`;
