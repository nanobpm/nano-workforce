// nano-workforce — settle the landing-queue entry of a run whose loop has ended (issue #2099).
//
// A run cancelled or escalated while its PR sits in the merge queue keeps its repo lock, because the PR
// can still land. No loop is left to record how that ended, so the hold would never be released. This
// poller pass asks GitHub and records the answer: a merge as a durable verification, a close as a
// `dequeued` row. An open PR, or an unreadable one, keeps its entry (and its lock).
import type { DataLayer } from "@nanobpm/urban";
import { activeStatusesFor, trackingTargetFor } from "./instanceTracking.ts";
import { outstandingQueueEntry, recordDequeued } from "./mergeAudit.ts";
import { type PrLanding, recordMergeVerified } from "./mergedTruth.ts";
import { dueLeastRecentlyChecked } from "./pollThrottle.ts";
import { parsePr } from "./prParse.ts";
import { queuedPrKeys } from "./runLockLiveness.ts";
import { serialSection } from "./serialTx.ts";

/** Per-process throttle for {@link settleEndedQueueEntries}. */
const settleLastChecked = new Map<string, number>();

/** Settle ended runs' outstanding queue entries. PRs recorded `merged` are left to `healFalseMerges`,
 *  which verifies them. Each PR is read at most once per `recheckMs`, and at most `maxPerPass` per pass,
 *  least recently read first, so PRs that stay open never starve a later one.
 *  Every database step runs in its own `serialSection`, so it reads only committed rows (a rolled-back
 *  enqueue's id can be reused) and its writes never roll back with another handler's transaction.
 *  `readState` runs outside them and must be deadline-bounded: the poll loop awaits it. Returns the
 *  settled PR keys. */
export async function settleEndedQueueEntries(
  data: DataLayer,
  readState: (repo: string, number: number) => Promise<PrLanding>,
  opts: { lastChecked?: Map<string, number>; nowMs?: number; recheckMs?: number; maxPerPass?: number } = {},
): Promise<string[]> {
  const lastChecked = opts.lastChecked ?? settleLastChecked;
  const nowMs = opts.nowMs ?? Date.now();
  const recheckMs = opts.recheckMs ?? 10 * 60 * 1000;
  const maxPerPass = opts.maxPerPass ?? 10;
  const view = trackingTargetFor("pull_requests");
  const notEnded = [...activeStatusesFor("pull_requests"), "merged"];
  const outstanding = await serialSection(async () => {
    const ended = await data.open().query<{ pr_key: string }>(
      `SELECT p."pr_key" FROM "${view.view}" p WHERE p."${view.statusColumn}" NOT IN (${notEnded.map(() => "?").join(",")})
         AND EXISTS (SELECT 1 FROM "merges" m WHERE m."pr_key" = p."pr_key" AND m."outcome" IN ('queued','enqueue-posted'))
       ORDER BY p."pr_key"`,
      notEnded,
    );
    return queuedPrKeys(data, ended.map((r) => r.pr_key), nowMs);
  });
  const settled: string[] = [];
  let checked = 0;
  for (const prKey of dueLeastRecentlyChecked(outstanding, lastChecked, nowMs, recheckMs)) {
    if (checked >= maxPerPass) break;
    const pr = parsePr(prKey);
    if (!pr) continue;
    checked++;
    lastChecked.set(prKey, nowMs);
    // Read BEFORE GitHub, so a re-enqueue racing the read is never cleared (issue #1246).
    const rows = await serialSection(() => data.table("merges", "id").find({ pr_key: prKey }));
    const entry = outstandingQueueEntry(rows, nowMs, { reclaimExpired: false });
    if (entry === null) continue;
    const state = await readState(pr.repo, pr.number).catch(() => null);
    const at = new Date(nowMs).toISOString();
    if (state === "merged") await serialSection(() => recordMergeVerified(data, prKey, at));
    else if (state === "closed")
      await serialSection(() => recordDequeued(data, prKey, "PR closed unmerged after its run ended", at, entry.generation));
    else continue;
    lastChecked.delete(prKey);
    settled.push(prKey);
  }
  return settled;
}
