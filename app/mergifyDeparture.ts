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
import { classifyQueueRemoval, type QueueRemovalEvent, UNMET_CONDITION_REASON, UNREADABLE_REASON } from "./mergeQueueRemoval.ts";
import { activeMergifyReports, classifyMergifyReply, echoedCommand, isCommandRefusal, isMergifyBot } from "./mergifyEnqueue.ts";
import { MERGIFY_DEQUEUE_COMMAND } from "./queueEviction.ts";
import { serialSection } from "./serialTx.ts";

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
  /** The queue conditions Mergify reports as unmet, when that is why the PR left (issue #2058). */
  unmet?: string[];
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

const CONDITIONS_UNMET = /\bconditions? (?:are|is) not satisfied\b/i;

/** Pure: the unmet conditions quoted under the "conditions are not satisfied" line, e.g. `-conflict`.
 *  A satisfied (`[x]`) entry is skipped with everything nested below it. */
function unmetIn(lines: readonly string[]): string[] {
  const start = lines.findIndex((l) => CONDITIONS_UNMET.test(l));
  if (start < 0) return [];
  const out: string[] = [];
  let satisfiedDepth = Number.POSITIVE_INFINITY;
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") continue;
    const quoted = /^\s*>(.*)$/.exec(line)?.[1];
    if (quoted === undefined) break;
    const item = /^(\s*)[-*]\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(quoted);
    if (item === null) continue;
    const depth = item[1]?.length ?? 0;
    if (depth > satisfiedDepth) continue;
    satisfiedDepth = /x/i.test(item[2] ?? "") ? depth : Number.POSITIVE_INFINITY;
    const condition = /`([^`]+)`/.exec(item[3] ?? "")?.[1]?.trim();
    if (satisfiedDepth === Number.POSITIVE_INFINITY && condition !== undefined && condition !== "") out.push(condition);
  }
  return [...new Set(out)];
}

/** Pure: the unmet queue conditions, from Mergify's report or else from the comment's visible text. */
function unmetConditions(body: string, report: Map<string, unknown> | null): string[] {
  const notes = report?.get("notes");
  for (const note of Array.isArray(notes) ? notes : []) {
    const lines = asMap(note)?.get("lines");
    const found = unmetIn(Array.isArray(lines) ? lines.filter((l): l is string => typeof l === "string") : []);
    if (found.length > 0) return found;
  }
  return unmetIn(body.replace(/<!--[\s\S]*?-->/g, "").split("\n"));
}

/** Pure: Mergify's dequeue code as a removal event (issue #2058). `PR_DEQUEUED` is generic: only a
 *  message naming a dequeue command makes it a person's; unmet conditions make it the queue's own. */
function removalEvent(code: string, text: string, by: unknown, unmet: readonly string[], leftAt: string): QueueRemovalEvent {
  const byQueue = { actorLogin: MERGIFY_APP_LOGIN, actorType: "Bot", createdAt: leftAt };
  // A person's removal unless the loop posted the command (see `ownDequeue`).
  if (code === "PR_MANUALLY_DEQUEUED" || /\bdequeue`? command\b|\bmanually\b/i.test(text)) {
    const named = typeof by === "string" ? by : (/\bby @([\w-]+(?:\[bot\])?)/.exec(text)?.[1] ?? "");
    return { reason: "manual", actorLogin: named, actorType: "", createdAt: leftAt };
  }
  if (code !== "PR_DEQUEUED") return { reason: code, ...byQueue };
  if (unmet.includes("-conflict")) return { reason: "conflict", ...byQueue };
  return { reason: unmet.length > 0 || CONDITIONS_UNMET.test(text) ? UNMET_CONDITION_REASON : UNREADABLE_REASON, ...byQueue };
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
  const unmet = code === "PR_DEQUEUED" ? unmetConditions(current.body, report) : [];
  return {
    event: removalEvent(code, text, reason?.get("by"), unmet, leftAt),
    ...(unmet.length > 0 ? { unmet } : {}),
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

/** How long after its write-ahead audit row the loop's own dequeue comment can appear. */
const OWN_POST_WINDOW_MS = 120_000;

function touched(c: IssueComment): number {
  const created = Date.parse(c.createdAt);
  const updated = Date.parse(c.updatedAt ?? "");
  return Number.isFinite(updated) && (!Number.isFinite(created) || updated > created) ? updated : created;
}

/** Pure: the dequeue command that caused a departure at `leftAt` is the loop's own. That is the NEWEST
 *  dequeue command posted since `enqueuedAt` and before `leftAt`; it is the loop's when it appeared within
 *  {@link OWN_POST_WINDOW_MS} after a `dequeue-posted` audit row (an uncertain post that never landed has no
 *  comment, a person's later command is outside the window), and Mergify did not refuse it. */
export function loopOwnsDequeue(comments: readonly IssueComment[], rows: AuditRows, enqueuedAt: string, leftAt: string): boolean {
  const from = Date.parse(enqueuedAt);
  const to = Date.parse(leftAt);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return false;
  const command = comments
    .filter((c) => !isMergifyBot(c.login) && c.body.trim() === MERGIFY_DEQUEUE_COMMAND)
    .filter((c) => Date.parse(c.createdAt) >= from && Date.parse(c.createdAt) <= to)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id)[0];
  if (command === undefined) return false;
  const postedAt = Date.parse(command.createdAt);
  // GitHub comment timestamps are second-granular while the audit row has milliseconds: floor the row.
  const floorFrom = Math.floor(from / 1000) * 1000;
  const sinceEnqueue = rows.filter((r) => {
    if (r.outcome !== DEQUEUE_POSTED_OUTCOME || typeof r.at !== "string") return false;
    const at = Math.floor(Date.parse(r.at) / 1000) * 1000;
    return at >= floorFrom && at <= postedAt;
  });
  // Identity first: an accepted post records its comment id, so that exact comment is ours however long
  // the post waited behind serialSection — the proximity window never applies to a confirmed id.
  const confirmed = new Map<string, number>();
  for (const r of sinceEnqueue) {
    const id = postedCommentId(r.detail);
    if (id !== null) confirmed.set(String(r.at), id);
  }
  if ([...confirmed.values()].includes(command.id)) return !refusedSince(comments, postedAt, to);
  // Time proximity credits a command only for an attempt whose post never confirmed an id.
  const ours = sinceEnqueue.some((r) => {
    if (postedCommentId(r.detail) !== null || confirmed.has(String(r.at))) return false;
    const at = Math.floor(Date.parse(String(r.at)) / 1000) * 1000;
    return postedAt - at <= OWN_POST_WINDOW_MS;
  });
  if (!ours) return false;
  return !refusedSince(comments, postedAt, to);
}

function refusedSince(comments: readonly IssueComment[], postedAt: number, to: number): boolean {
  return comments.some(
    (c) =>
      isMergifyBot(c.login) &&
      isCommandRefusal(c.body) &&
      classifyMergifyReply(c.body) === "rejected" &&
      touched(c) >= postedAt &&
      touched(c) <= to &&
      (echoedCommand(c.body) === "" || /\bdequeue\b/i.test(echoedCommand(c.body))),
  );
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
    // Comments BEFORE the ledger: a `dequeue-posted` row written in between is then in `rows`, and a
    // re-enqueue in between only makes the row newer than the departure (indeterminate, never a misread).
    const comments = await ports.readComments();
    if (comments === null) return null;
    const rows = await ports.readRows();
    const enqueuedAt = lastEnqueuedAt(rows);
    if (enqueuedAt === null) return null;
    const departure = parseMergifyDeparture(comments, enqueuedAt);
    if (departure === null) return null;
    const kind = classifyQueueRemoval(departure.event);
    const ownDequeue = (kind === "manual" || kind === "unreadable") && loopOwnsDequeue(comments, rows, enqueuedAt, departure.event.createdAt);
    if (!ownDequeue) return { ...departure, ownDequeue };
    // Not a person's removal: re-arm it as an unexplained departure, never escalate our own command.
    return { ...departure, event: { ...departure.event, reason: "withdrawn", actorLogin: MERGIFY_APP_LOGIN, actorType: "Bot" }, ownDequeue };
  } catch (err) {
    console.warn(`[merge] Mergify queue status unreadable (treated as indeterminate): ${err}`);
    return null;
  }
}

/** Post the loop's Mergify dequeue command, audited WRITE-AHEAD, so {@link observeMergifyDeparture} never
 *  mistakes the resulting departure for a person's. The row is KEPT even when the post reports failure: a
 *  transport error can hide an accepted comment, and {@link loopOwnsDequeue} only credits a row whose
 *  command actually appeared. */
export async function postLoopDequeue(data: DataLayer, prKey: string, post: () => Promise<{ ok: boolean; id?: number | null }>): Promise<boolean> {
  const merges = data.table("merges", "id");
  const at = new Date().toISOString();
  // Each audit write runs in serialSection so it never joins (and rolls back with) another handler's open
  // serialTx after Mergify accepted the dequeue (issue #1139); the network post stays outside it.
  await serialSection(() => merges.insert({ pr_key: prKey, outcome: DEQUEUE_POSTED_OUTCOME, method: "queue-comment", detail: "posting the Mergify dequeue command", at }));
  const res = await post();
  // Record the accepted comment's id (same `at` as its write-ahead row) so ownership is by identity.
  if (res.ok && typeof res.id === "number" && res.id > 0) {
    await serialSection(() => merges.insert({ pr_key: prKey, outcome: DEQUEUE_POSTED_OUTCOME, method: "queue-comment", detail: `${POSTED_ID_PREFIX}${res.id}`, at }));
  }
  return res.ok;
}

const POSTED_ID_PREFIX = "posted comment id ";

function postedCommentId(detail: unknown): number | null {
  if (typeof detail !== "string" || !detail.startsWith(POSTED_ID_PREFIX)) return null;
  const id = Number(detail.slice(POSTED_ID_PREFIX.length));
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}
