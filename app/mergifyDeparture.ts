// Mergify queue DEPARTURES (issue #2006). A `mergify-queue` repo has no native GitHub merge queue, so
// GitHub cannot say that a queued PR was dropped. Mergify can: its status comment (edited in place)
// embeds a JSON payload with the queue state, when the PR left and why. This module turns that payload
// into the same removal event the native queue's timeline yields, so ONE eviction path classifies,
// attributes and caps both queues. Anything missing or malformed is `null` — indeterminate, never an
// eviction.

import type { DataLayer } from "@nanobpm/urban";
import type { PrState } from "./github.ts";
import type { IssueComment } from "./issuePrLink.ts";
import { outstandingQueueEntry } from "./mergeAudit.ts";
import type { MergeProtocol } from "./mergeProtocol.ts";
import { classifyQueueRemoval, type QueueRemovalEvent } from "./mergeQueueRemoval.ts";
import { activeMergifyReports } from "./mergifyEnqueue.ts";

/** Audit outcome: the loop posted Mergify's dequeue command. Mergify reports that departure as a manual
 *  dequeue by the operator account, so only this row tells it from a person's. */
export const DEQUEUE_POSTED_OUTCOME = "dequeue-posted";

/** A PR's departure from Mergify's queue. */
export interface MergifyDeparture {
  event: QueueRemovalEvent;
  /** Failing checks of Mergify's draft batch PR, with their job links when Mergify reports them. */
  checks: { name: string; url?: string }[];
  /** Mergify re-tested this PR alone on the base branch and it failed: no batch-mate is at fault. */
  failedAlone: boolean;
  /** The loop itself asked Mergify to dequeue the PR. */
  ownDequeue: boolean;
}

type AuditRows = readonly { id?: unknown; outcome?: unknown; at?: unknown; detail?: unknown }[];

const MERGIFY_APP_LOGIN = "mergify[bot]";
const PAYLOAD = /-\*- Mergify Payload -\*-\s*([\s\S]*?)\s*-\*- Mergify Payload End -\*-/;
const REPORT = /<!--\s*mergify:report\s+(\{[\s\S]*?\})\s*-->/;

function parseObject(text: string | undefined): Map<string, unknown> | null {
  if (text === undefined) return null;
  try {
    return asMap(JSON.parse(text));
  } catch {
    return null;
  }
}

function asMap(v: unknown): Map<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? new Map(Object.entries(v)) : null;
}

/** Pure: the failing checks, linked through the report where it names the same check. */
function failingChecks(names: unknown, report: Map<string, unknown> | null): { name: string; url?: string }[] {
  const urls = new Map<string, string>();
  const reported = report?.get("failing_checks");
  for (const c of Array.isArray(reported) ? reported : []) {
    const name = asMap(c)?.get("name");
    const url = asMap(c)?.get("url");
    if (typeof name === "string" && typeof url === "string") urls.set(name, url);
  }
  const listed = Array.isArray(names) ? names.filter((n): n is string => typeof n === "string" && n !== "") : [];
  return [...new Set(listed)].map((name) => {
    const url = urls.get(name);
    return url === undefined ? { name } : { name, url };
  });
}

/** Pure: the departure Mergify's CURRENT status comment reports, when it is newer than `enqueuedAt`
 *  (this loop's own enqueue) — else null. */
export function parseMergifyDeparture(comments: readonly IssueComment[], enqueuedAt: string): Omit<MergifyDeparture, "ownDequeue"> | null {
  const enqueuedMs = Date.parse(enqueuedAt);
  if (!Number.isFinite(enqueuedMs)) return null;
  // Each queue cycle has its own status comment, so the newest comment holds the current one: an older
  // report's later edit (Mergify links it to its replacement) must not outrank it.
  const current = activeMergifyReports(comments)
    .filter((c) => c.login.toLowerCase() === MERGIFY_APP_LOGIN && c.body.includes("-*- Mergify Payload -*-"))
    .sort((a, b) => b.id - a.id)[0];
  if (current === undefined) return null;
  const payload = parseObject(PAYLOAD.exec(current.body)?.[1]);
  const reason = asMap(payload?.get("dequeue_reason"));
  const leftAt = payload?.get("left_at");
  const code = reason?.get("code");
  if (payload?.get("state") !== "dequeued" || typeof leftAt !== "string" || typeof code !== "string") return null;
  const leftMs = Date.parse(leftAt);
  if (!Number.isFinite(leftMs) || leftMs <= enqueuedMs) return null;
  const message = reason?.get("message");
  const report = parseObject(REPORT.exec(current.body)?.[1]);
  const text = typeof message === "string" ? message : "";
  // `PR_DEQUEUED` is a dequeue command: a person's removal unless the loop posted it (see `ownDequeue`).
  const manual = code === "PR_DEQUEUED" || /\bdequeue command\b|\bmanually\b/i.test(text);
  const event: QueueRemovalEvent = manual
    ? { reason: "manual", actorLogin: /\bby @([\w-]+(?:\[bot\])?)/.exec(text)?.[1] ?? "", actorType: "", createdAt: leftAt }
    : { reason: code, actorLogin: MERGIFY_APP_LOGIN, actorType: "Bot", createdAt: leftAt };
  return {
    event,
    checks: failingChecks(reason?.get("checks"), report),
    failedAlone: /\bfailed (?:tested )?alone on top of\b/i.test(JSON.stringify(report?.get("notes") ?? "")),
  };
}

/** Pure: when this loop last enqueued the PR. The outstanding entry's time, or — when its withdrawal was
 *  recorded but the wake-up never published — the newest attempt's. */
function lastEnqueuedAt(rows: AuditRows): string | null {
  const outstanding = outstandingQueueEntry(rows)?.since;
  if (outstanding !== undefined) return outstanding;
  let best: string | null = null;
  for (const r of rows) {
    if ((r.outcome !== "queued" && r.outcome !== "enqueue-posted") || typeof r.at !== "string") continue;
    const t = Date.parse(r.at);
    if (Number.isFinite(t) && (best === null || t > Date.parse(best))) best = r.at;
  }
  return best;
}

/** Observe whether Mergify dropped an open PR this loop queued. Null when the repo does not land through
 *  Mergify, native membership is already known, or anything needed is unreadable. */
export async function observeMergifyDeparture(
  ports: {
    loadProtocol(): Promise<MergeProtocol | null>;
    readComments(): Promise<IssueComment[] | null>;
    readRows(): Promise<AuditRows>;
  },
  st: Pick<PrState, "merged" | "state" | "mergeQueueEntry">,
): Promise<MergifyDeparture | null> {
  if (st.merged || st.state !== "open" || st.mergeQueueEntry !== null) return null;
  try {
    if ((await ports.loadProtocol())?.land.method !== "mergify-queue") return null;
    // Ledger BEFORE comments: a re-enqueue in between can only make the comment newer than the row.
    const rows = await ports.readRows();
    const enqueuedAt = lastEnqueuedAt(rows);
    if (enqueuedAt === null) return null;
    const comments = await ports.readComments();
    const departure = comments === null ? null : parseMergifyDeparture(comments, enqueuedAt);
    if (departure === null) return null;
    const ownDequeue =
      classifyQueueRemoval(departure.event) === "manual" &&
      rows.some((r) => r.outcome === DEQUEUE_POSTED_OUTCOME && typeof r.at === "string" && Date.parse(r.at) >= Date.parse(enqueuedAt));
    if (!ownDequeue) return { ...departure, ownDequeue };
    // Not a person's removal: re-arm it as an unexplained departure, never escalate our own command.
    return { ...departure, event: { ...departure.event, reason: "withdrawn", actorLogin: MERGIFY_APP_LOGIN, actorType: "Bot" }, ownDequeue };
  } catch (err) {
    console.warn(`[merge] Mergify queue status unreadable (treated as indeterminate): ${err}`);
    return null;
  }
}

/** Post the loop's Mergify dequeue command, audited WRITE-AHEAD (and withdrawn when the post fails), so
 *  {@link observeMergifyDeparture} never mistakes the resulting departure for a person's. */
export async function postLoopDequeue(data: DataLayer, prKey: string, post: () => Promise<boolean>): Promise<boolean> {
  const merges = data.table("merges", "id");
  const id = await merges.insert({ pr_key: prKey, outcome: DEQUEUE_POSTED_OUTCOME, method: "queue-comment", detail: "posting the Mergify dequeue command", at: new Date().toISOString() });
  let ok = false;
  try {
    ok = await post();
    return ok;
  } finally {
    if (!ok) await merges.delete(id);
  }
}
