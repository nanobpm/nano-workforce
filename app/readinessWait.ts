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

/** The job that parked the wait `waitKey` of `prKey` (the inverse of {@link readinessWaitKeyFor}). */
export function parkingJobOf(prKey: string, waitKey: string): string | undefined {
  const prefix = readinessWaitKeyFor(prKey, "");
  return waitKey.startsWith(prefix) && waitKey.length > prefix.length ? waitKey.slice(prefix.length) : undefined;
}

interface ReadinessWaitRow {
  pr_key: string;
  wait_key: string;
  armed_at: string;
}

/** The transaction handle shape the fenced transitions hand to an {@link transitionWithReadinessWait}
 * / {@link endAssessmentWaitRow} `also` hook. */
export interface TxExec {
  exec(sql: string, params?: readonly unknown[]): Promise<{ changed: number }>;
  query(sql: string, params?: readonly unknown[]): Promise<object[]>;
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

/** Who a fenced transition must still find owning the PR row (#1593 review). `owner` is the run's
 * process-instance key. Lenient (default) mirrors the workers' ownership fence: it fails open when
 * either side is absent. `strict` requires an exact match (`null` = still ownerless). `status`, when
 * set, additionally requires the row to still be at that stage. */
export interface WaitTransitionFence {
  owner: string | null;
  strict?: boolean;
  status?: string;
  /** Delivery-generation fence (#1593 review): this delivery's own job key. Engine job keys grow
   * monotonically: the engine composes a key as `partition << 51 | local`, mints by incrementing
   * `local` only, and on restart/snapshot replay reseeds `local` to the MAX key already journalled
   * (`Event::advance_allocator`), so it never reissues or rewinds a key; a redelivered job keeps its
   * key. Every key compared here belongs to ONE convergence run (one process instance, so one
   * partition): a resubmitted run resets `last_progress_job_key` to NULL (`app/service.ts`), so no
   * cross-run or cross-partition comparison arises. The key itself IS the delivery's generation — bound to the job, never to
   * whatever stamp a (possibly delayed) delivery happened to read first. The write holds only while
   * the row's `last_progress_job_key` is unset or strictly OLDER than this job ({@link STAMP_FENCE_SQL}):
   * an older delivery resuming after a newer job parked is fenced out. A duplicate delivery of the
   * SAME job never writes: the caller replays that job's committed outcome instead, so it can neither
   * overwrite the committed park nor re-arm a wait the poller already released. */
  stamp?: { jobKey: string };
}

/** SQL fence (binds three params: `jobKey` ×3) holding only while `jobKey` is a strictly NEWER
 * generation than the row's stamp. An EQUAL generation (a duplicate delivery of the job that already
 * wrote) is always rejected (#1593 review): admitting it while its park was in force let a delayed
 * duplicate overwrite the committed park's head, review cutoff and saved outcome under the SAME armed
 * key. The rejected duplicate instead replays the committed outcome (both parking workers do so). Job
 * keys are decimal strings, so "newer" is compared by length, then lexically — numeric order without
 * overflowing SQLite's INTEGER for any key width. */
export const STAMP_FENCE_SQL = ` AND ("last_progress_job_key" IS NULL
    OR length("last_progress_job_key") < length(?)
    OR (length("last_progress_job_key") = length(?) AND "last_progress_job_key" < ?))`;

/** JS mirror of {@link STAMP_FENCE_SQL}'s generation order: is `jobKey` strictly newer than `stamp`? */
export function newerGeneration(jobKey: string, stamp: string | null): boolean {
  return stamp === null || stamp.length < jobKey.length || (stamp.length === jobKey.length && stamp < jobKey);
}

/** ONE atomic, owner-fenced transition of a PR row together with its readiness wait (#1593 review).
 * Checking ownership, then arming/clearing the key, then parking as separate writes let a stale job
 * (or the merge handoff) that passed its check before a cancel/resubmit overwrite or delete the
 * REPLACEMENT run's armed key, so publishers missed the replacement's subscription. Here the row
 * write is conditional on the fence and the key write happens in the SAME transaction only when the
 * fence held. `wait`: a key to arm, `""` to clear the PR's wait, `undefined` to leave it untouched.
 * Returns whether the fence held (i.e. anything was written). */
export async function transitionWithReadinessWait(
  data: DataLayer,
  prKey: string,
  fence: WaitTransitionFence,
  wait: string | undefined,
  row: Readonly<Record<string, string | number | null>>,
  /** Further writes that must commit ATOMICALLY with the transition (#1593 review), run inside the
   * SAME transaction only when the fence held — e.g. the closer-look record a park persists. */
  also?: (q: TxExec) => Promise<void>,
): Promise<boolean> {
  const cols = Object.keys(row);
  if (cols.length === 0) throw new Error("transitionWithReadinessWait: empty row update");
  for (const c of cols) if (!/^[a-z_][a-z0-9_]*$/.test(c)) throw new Error(`transitionWithReadinessWait: bad column ${c}`);
  const set = cols.map((c) => `"${c}" = ?`).join(", ");
  const ownerSql = fence.strict
    ? `(("process_key" IS NULL AND ? IS NULL) OR CAST("process_key" AS TEXT) = ?)`
    : `(? IS NULL OR "process_key" IS NULL OR CAST("process_key" AS TEXT) = ?)`;
  const statusSql = fence.status !== undefined ? ` AND "status" = ?` : "";
  const stampSql = fence.stamp !== undefined ? STAMP_FENCE_SQL : "";
  const params: (string | number | null)[] = [...cols.map((c) => row[c] ?? null), prKey, fence.owner, fence.owner];
  if (fence.status !== undefined) params.push(fence.status);
  if (fence.stamp !== undefined) {
    const jk = fence.stamp.jobKey;
    params.push(jk, jk, jk);
  }
  const armed_at = new Date().toISOString();
  return serialTx(data.open(), async (q) => {
    const res = await q.exec(`UPDATE "pull_requests" SET ${set} WHERE "pr_key" = ? AND ${ownerSql}${statusSql}${stampSql}`, params);
    if (res.changed === 0) return false;
    if (wait === "") await q.exec(`DELETE FROM "readiness_waits" WHERE "pr_key" = ?`, [prKey]);
    else if (wait !== undefined)
      await q.exec(
        `INSERT INTO "readiness_waits" ("pr_key", "wait_key", "armed_at") VALUES (?, ?, ?)
         ON CONFLICT("pr_key") DO UPDATE SET "wait_key" = excluded."wait_key", "armed_at" = excluded."armed_at"`,
        [prKey, wait, armed_at],
      );
    if (also) await also(q);
    return true;
  });
}

/** Take a PR row OFF an exiting assessment wait (issue #1176 / #1407), as ONE transaction (#1593
 * review): the `waiting_review` → `converging` change and the cleanup of the exiting wait's own key
 * are both conditional on the run's ownership (lenient: fails open on an absent side) AND on `stamp`
 * being a strictly NEWER generation than the row's park stamp. An older gate delivery entering after a
 * newer park can therefore neither demote the live wait nor delete its key — the check and the writes
 * are atomic, never a read-then-write a concurrent park could interleave with. `waitKey` undefined ⇒
 * none was armed, no key to clear; `stamp` undefined ⇒ unfenced by generation. */
export async function endAssessmentWaitRow(
  data: DataLayer,
  prKey: string,
  owner: string | null,
  waitKey: string | undefined,
  stamp?: { jobKey: string },
  /** Writes that commit ATOMICALLY with the exit, only while the fence holds (#1593 review) — the
   * closer-look record's demotion, so a stale delivery fenced out of the row can never still overwrite
   * a newer wait's record, and a rollback can never keep one half without the other. */
  also?: (q: TxExec) => Promise<void>,
): Promise<boolean> {
  const jk = stamp?.jobKey ?? null;
  const fence = `"pr_key" = ? AND (? IS NULL OR "process_key" IS NULL OR CAST("process_key" AS TEXT) = ?)
    AND (? IS NULL OR "last_progress_job_key" IS NULL OR length("last_progress_job_key") < length(?)
      OR (length("last_progress_job_key") = length(?) AND "last_progress_job_key" < ?))`;
  const fp = [prKey, owner, owner, jk, jk, jk, jk];
  const now = new Date().toISOString();
  return serialTx(data.open(), async (q) => {
    // Held when the fence matches the row — or there is no PR row at all (nothing to supersede us; the
    // ownership fence fails open on an absent side, mirroring `ownsRun`).
    const rows = await q.query(
      `SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM "pull_requests" WHERE "pr_key" = ?) THEN 1
         WHEN EXISTS (SELECT 1 FROM "pull_requests" WHERE ${fence}) THEN 1 ELSE 0 END AS held`,
      [prKey, ...fp],
    );
    if (Number(rows[0] ? Reflect.get(rows[0], "held") : 0) !== 1) return false;
    // The ENTRY exit never advances the generation (#1593 review): the same handler may still re-park
    // (an assessment-timer recheck on an unaccepted head), and stamping here would make STAMP_FENCE_SQL
    // fence out that re-park. A non-park outcome advances it at the END via {@link advanceGeneration}.
    await q.exec(`UPDATE "pull_requests" SET "status" = 'converging', "updated_at" = ? WHERE ${fence} AND "status" = 'waiting_review'`, [now, ...fp]);
    if (waitKey !== undefined) await q.exec(`DELETE FROM "readiness_waits" WHERE "pr_key" = ? AND "wait_key" = ?`, [prKey, waitKey]);
    if (also) await also(q);
    return true;
  });
}

/** Advance the shared generation to `jobKey` once a gate job has COMPLETED through a non-park outcome
 * (#1593 review), owner-fenced and only when strictly NEWER than the row's stamp. A concurrent duplicate
 * delivery of the same job that later tries to park then meets its own stamp with no park in force, so
 * the {@link STAMP_FENCE_SQL} equal-generation rejection fences it out. Run AFTER the outcome is known — never at the
 * entry exit, where the same handler may still legitimately re-park. Returns whether it stamped. */
export async function advanceGeneration(
  data: DataLayer,
  prKey: string,
  owner: string | null,
  jobKey: string,
  clearCloserLook = false,
  also?: (q: TxExec) => Promise<void>,
): Promise<boolean> {
  return serialTx(data.open(), async (q) => {
    const res = await q.exec(
      `UPDATE "pull_requests" SET "last_progress_job_key" = ?, "updated_at" = ?
       WHERE "pr_key" = ? AND (? IS NULL OR "process_key" IS NULL OR CAST("process_key" AS TEXT) = ?)
         AND ("last_progress_job_key" IS NULL OR length("last_progress_job_key") < length(?)
           OR (length("last_progress_job_key") = length(?) AND "last_progress_job_key" < ?))`,
      [jobKey, new Date().toISOString(), prKey, owner, owner, jobKey, jobKey, jobKey],
    );
    // A clean pass's closer-look clear commits WITH the successful finalisation (#1593 review): a
    // rejected one leaves a sibling delivery's committed park record intact for replay.
    if (res.changed > 0 && clearCloserLook) await q.exec("DELETE FROM closer_look_rounds WHERE pr_key = ?", [prKey]);
    // A pending escalation record commits in the SAME owner/generation-fenced transaction (#1593
    // review): an autocommitted write after this tx could join — and roll back with — another
    // handler's serialTx, leaving the generation advanced but the record lost.
    if (res.changed > 0 && also) await also(q);
    return res.changed > 0;
  });
}
