// Mergify enqueue CONFIRMATION (issue #1165). On a `mergify-queue` repo (e.g. nanobpm/nano-bpm,
// auto-merge OFF, no rule auto-queues) the merge loop lands a PR by posting `@Mergifyio queue`. The
// old path reported `queued` the moment the comment POST succeeded and parked on `wait-landed` — so
// a command Mergify cancelled / rejected (or never answered) left the PR sitting CLEAN until the 1 h
// landing timeout. This module is the ONE classifier of Mergify's reply to an enqueue command, plus
// the bounded poll the merge worker runs right after posting: `confirmed` → park on the landing wait,
// `rejected` / `unconfirmed` → escalate now with that specific reason.
//
// Pure apart from the injected reader/clock/sleep, so the whole matrix is unit-testable.

import type { IssueComment } from "./issuePrLink.ts";

/** How long the merge worker waits for Mergify to acknowledge an enqueue command before escalating. */
export const MERGIFY_ENQUEUE_CONFIRM_TIMEOUT_MS = 3 * 60_000;
/** Poll cadence while waiting for the acknowledgement. */
export const MERGIFY_ENQUEUE_CONFIRM_POLL_MS = 15_000;

export type MergifyEnqueueVerdict =
  | { kind: "confirmed"; detail: string }
  | { kind: "rejected"; detail: string }
  | { kind: "pending" };

/** True for a comment authored by the Mergify app. */
export function isMergifyBot(login: string): boolean {
  return /^mergify(\[bot\])?$/i.test(login.trim());
}

// Mergify's reply to a `queue` command. Its status comments embed the queue conditions — check
// NAMES like `check-success = error handling` — so the WHOLE body must never be prose-matched (a
// successful enqueue would read as `rejected`). Classify from (1) the structured queue `"state"`
// when present, else (2) only the command-result headline (the first line of prose).
const REJECTED_STATES = /^(dequeued|cancel+ed|failed|error)$/i;
// `checking` (testing a batch) and `bisecting` (a split batch) are what Mergify reports for most of a
// PR's time in the queue (issue #2097).
const CONFIRMED_STATES = /^(queued|waiting.*|merged|running|check.*|bisecting|pending)$/i;
const REJECTED = /🛑|cancel+ed|\bfailed\b|not allowed|\berror\b|has been dequeued|left the queue/i;
const CONFIRMED = /queue requested|\bqueued\b|waiting for|merged|entered the queue/i;
// Headlines that mean "still in the queue" even though they contain a REJECTED word (issue #1216):
// a repeat command ignored because the first is "already running", and a bisected batch "waiting
// for the failed checks of #A" (other PRs' failures — this PR is still queued). Tested FIRST.
const STILL_QUEUED = /already running|waiting for the failed checks/i;

const PAYLOAD = /-\*- Mergify Payload -\*-\s*([\s\S]*?)\s*-\*- Mergify Payload End -\*-/;
const HTML_TAG = /<\/?[a-z][^>]*>/gi;

export function parseObject(text: string | undefined): Map<string, unknown> | null {
  if (text === undefined) return null;
  try {
    return asMap(JSON.parse(text));
  } catch {
    return null;
  }
}

export function asMap(v: unknown): Map<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? new Map(Object.entries(v)) : null;
}

/** Pure: the JSON payload Mergify embeds in its queue status comment, or null when absent or malformed. */
export function mergifyPayload(body: string): Map<string, unknown> | null {
  return parseObject(PAYLOAD.exec(body)?.[1]);
}

/** Pure (issue #2097): the payload says the PR entered the queue and has not left it. Holds whatever name
 *  Mergify gives the state, so a state added later still reads as queued. */
function inQueuePayload(body: string): boolean {
  const p = mergifyPayload(body);
  return typeof p?.get("queued_at") === "string" && (p.get("left_at") ?? null) === null && (p.get("dequeue_reason") ?? null) === null;
}

/** The command-result headline: the first non-quoted prose line (comments and markup stripped). */
function headlineOf(body: string): string {
  return (
    body
      .replace(/<!--[\s\S]*?-->/g, "\n")
      .replace(HTML_TAG, "")
      .split("\n")
      // A `>`-quoted line is Mergify echoing the command (e.g. "> `queue`"), never the result.
      .filter((l) => !/^\s*>/.test(l))
      .map((l) => l.replace(/^[#\s]+/, "").trim())
      .find((l) => l !== "") ?? ""
  );
}

/** Pure: the verdict carried by ONE Mergify comment body, or `null` when it is not decisive. */
export function classifyMergifyReply(body: string): "confirmed" | "rejected" | null {
  const state = /"state"\s*:\s*"([^"]*)"/i.exec(body)?.[1];
  if (state !== undefined) {
    if (REJECTED_STATES.test(state)) return "rejected";
    if (CONFIRMED_STATES.test(state) || inQueuePayload(body)) return "confirmed";
  }
  const headline = headlineOf(body);
  if (STILL_QUEUED.test(headline)) return "confirmed";
  if (REJECTED.test(headline)) return "rejected";
  if (CONFIRMED.test(headline)) return "confirmed";
  return null;
}

/** Pure: the headline of a Mergify comment says the PR was MERGED (e.g. "✅ Merged into main"). */
export function isMergedReply(body: string): boolean {
  if (classifyMergifyReply(body) !== "confirmed") return false;
  const state = /"state"\s*:\s*"([^"]*)"/i.exec(body)?.[1];
  if (state !== undefined) return /^merged$/i.test(state);
  const headline = headlineOf(body);
  return /\bmerged\b/i.test(headline) && !STILL_QUEUED.test(headline);
}

/** The latest time a comment's body was set: `updatedAt` when Mergify edited it in place. */
function lastTouched(c: IssueComment): number {
  const created = Date.parse(c.createdAt);
  const updated = Date.parse(c.updatedAt ?? "");
  if (Number.isFinite(updated) && (!Number.isFinite(created) || updated > created)) return updated;
  return created;
}

/** Pure (review #1220): drop Mergify reports SUPERSEDED by a newer one. Mergify edits an old
 * `dequeued` report to link its replacement (`#issuecomment-<id>`), which bumps its `updatedAt`
 * above the live report; a report linking a newer Mergify comment is never the active one. */
export function activeMergifyReports(comments: readonly IssueComment[]): IssueComment[] {
  const mine = comments.filter((c) => isMergifyBot(c.login));
  const ids = new Set(mine.map((c) => c.id));
  return mine.filter((c) => {
    for (const m of c.body.matchAll(/issuecomment-(\d+)/g)) {
      const id = Number(m[1]);
      if (id > c.id && ids.has(id)) return false;
    }
    return true;
  });
}

/** A comment's `updatedAt` only when it is a real edit (strictly after creation). */
function editedAt(c: IssueComment): number {
  const created = Date.parse(c.createdAt);
  const updated = Date.parse(c.updatedAt ?? "");
  return Number.isFinite(updated) && Number.isFinite(created) && updated > created ? updated : Number.NaN;
}

export type MergifyQueueState =
  | { kind: "queued"; detail: string }
  | { kind: "merged"; detail: string }
  | { kind: "left"; detail: string }
  | { kind: "unknown" };

// A command-result headline that REJECTS the command itself (PR #1137 review) — distinct from a queue
// status reporting the PR left the queue. Only consulted when no structured queue `"state"` exists.
const COMMAND_REFUSED = /not allowed|\berror\b|forbidden|not permitted|insufficient permission/i;

/** Pure: a rejected Mergify reply that refuses a COMMAND rather than reporting a queue departure. */
export function isCommandRefusal(body: string): boolean {
  if (/"state"\s*:\s*"[^"]*"/i.test(body)) return false;
  const headline = headlineOf(body);
  return COMMAND_REFUSED.test(headline) && !/left the queue|has been dequeued/i.test(headline);
}

/** Pure: the command a Mergify reply echoes (its `>`-quoted lines, e.g. "> dequeue"), or "" when it
 * echoes none. */
export function echoedCommand(body: string): string {
  return body
    .split("\n")
    .filter((l) => /^\s*>/.test(l))
    .map((l) => l.replace(/^\s*>\s*/, "").replace(/`/g, "").trim())
    .join(" ")
    .trim();
}

/** Pure (issue #1216): the PR's CURRENT Mergify queue state, read from the body of Mergify's most
 * recently created-or-edited decisive comment. Mergify edits its queue status comment in place
 * ("Entered the queue" → "✅ Merged into main" / "Left the queue · X failed"), so the newest
 * `updatedAt` wins regardless of when the comment was created. */
export function mergifyQueueState(comments: readonly IssueComment[], since?: string): MergifyQueueState {
  // Scope to the CURRENT enqueue when its time is known: a status comment last touched before it is
  // a stale leftover from an earlier cycle and says nothing about the queue now (1 s skew allowed).
  const sinceMs = since === undefined ? Number.NEGATIVE_INFINITY : Date.parse(since) - 1000;
  if (since !== undefined && !Number.isFinite(sinceMs)) return { kind: "unknown" };
  const mine = activeMergifyReports(comments)
    .filter((c) => Number.isFinite(lastTouched(c)) && lastTouched(c) >= sinceMs)
    // An "already running" notice only answers a duplicate COMMAND; it is not a queue status.
    .filter((c) => !/already running/i.test(headlineOf(c.body)))
    .sort((a, b) => lastTouched(b) - lastTouched(a) || b.id - a.id);
  for (const c of mine) {
    const v = classifyMergifyReply(c.body);
    if (v === null) continue;
    const detail = excerpt(c.body);
    // A REFUSED command (e.g. "Command not allowed") says nothing about queue membership — and may
    // answer ANY command, e.g. a contributor's `@mergifyio rebase` (PR #1137 review) — so it never
    // masks the newest real queue status: skip it.
    if (v === "rejected" && isCommandRefusal(c.body)) continue;
    if (v === "rejected") return { kind: "left", detail };
    return isMergedReply(c.body) ? { kind: "merged", detail } : { kind: "queued", detail };
  }
  return { kind: "unknown" };
}

function excerpt(body: string): string {
  return body.replace(/<!--[\s\S]*?-->/g, " ").replace(HTML_TAG, "").replace(/\s+/g, " ").trim().slice(0, 200);
}

/** What Mergify was last seen saying about a PR whose queue state could not be classified. */
export interface MergifySighting {
  detail: string;
  /** It shows that the PR was put in the queue (a refused command or a queue offer does not). */
  queueSeen: boolean;
}

/** Pure (issue #2097): Mergify's most telling comment when {@link mergifyQueueState} is `unknown`: the
 *  newest one about the PR's place in the queue, else its newest comment of any kind. */
export function mergifyCommentSighting(comments: readonly IssueComment[]): MergifySighting | null {
  const seen = activeMergifyReports(comments)
    .sort((a, b) => lastTouched(b) - lastTouched(a) || b.id - a.id)
    .map((c): MergifySighting => {
      const state = mergifyPayload(c.body)?.get("state");
      const queueSeen = typeof state === "string" || (classifyMergifyReply(c.body) !== null && !isCommandRefusal(c.body));
      return { detail: `Mergify's comment ${typeof state === "string" ? `(state \`${state}\`) ` : ""}reads: ${excerpt(c.body)}`, queueSeen };
    });
  return seen.find((s) => s.queueSeen) ?? seen[0] ?? null;
}

/** Mergify's own queue check run on a PR head. */
export interface MergifyQueueCheck {
  status: string;
  title: string;
}

/** Pure (issue #2097): Mergify keeps its queue check run in progress for as long as the PR is queued. */
export function isQueuedCheck(check: MergifyQueueCheck): boolean {
  return check.status !== "completed";
}

/** Pure: what the queue check run says. A completed run that only states the queue conditions (met or
 *  not) belongs to a PR nobody has queued. */
export function mergifyCheckSighting(check: MergifyQueueCheck): MergifySighting {
  return {
    detail: `Mergify's merge-queue check is \`${check.status}\`: ${check.title === "" ? "(no title)" : check.title}`,
    queueSeen: isQueuedCheck(check) || (check.title !== "" && !/queue is ready|queue conditions/i.test(check.title)),
  };
}

/** Pure: Mergify's verdict on an enqueue command posted at `postedAt` (ISO). Only Mergify comments
 * created at/after the post are considered (GitHub timestamps are second-granular, so allow 1 s of
 * skew); the NEWEST decisive reply wins. */
export function classifyMergifyEnqueue(
  comments: readonly IssueComment[],
  postedAt: string,
  command?: string,
  commandId?: number | null,
): MergifyEnqueueVerdict {
  const since = Date.parse(postedAt) - 1000;
  const inWindow = (c: IssueComment) => Number.isFinite(Date.parse(c.createdAt)) && Date.parse(c.createdAt) >= since;
  // Anchor on OUR command comment's id when visible (GitHub comment ids are monotonic): the 1 s skew
  // window alone would let a PRIOR command's reply posted in the same second confirm/reject this one.
  // The exact id of OUR posted command (returned by the POST) is authoritative: a LATER identical
  // command (e.g. a maintainer re-posting it) must never become the anchor and hide our reply. The
  // text match is only a fallback for an attempt recorded without its id.
  const anchorId = typeof commandId === "number" && commandId > 0
    ? commandId
    : command
    ? Math.max(
        -1,
        ...comments
          .filter((c) => !isMergifyBot(c.login) && c.body.trim() === command.trim() && inWindow(c))
          .map((c) => c.id),
      )
    : -1;
  // Fail closed: a command was supplied but neither its saved id nor a matching posted comment is
  // visible (e.g. a crash between the write-ahead reservation and the POST). Without an anchor, an
  // OLDER command's acknowledgement inside the skew window could falsely confirm an unposted one.
  if (command && anchorId === -1) return { kind: "pending" };
  // A Mergify status comment EDITED after the command (issue #1216: it is created once and updated
  // in place) carries the current state even when it was created earlier, e.g. by a prior command.
  // GitHub timestamps are second-granular: compare a REAL edit (updatedAt > createdAt) against the
  // post time floored to the second, so an edit in the same second as the command still counts.
  const postedFloor = Math.floor(Date.parse(postedAt) / 1000) * 1000;
  const editedSince = (c: IssueComment) => Number.isFinite(editedAt(c)) && editedAt(c) >= postedFloor;
  const replies = activeMergifyReports(comments)
    .filter((c) => ((inWindow(c) && c.id > anchorId) || editedSince(c)))
    .sort((a, b) => lastTouched(b) - lastTouched(a) || b.id - a.id);
  for (const c of replies) {
    const v = classifyMergifyReply(c.body);
    if (v !== null) return { kind: v, detail: excerpt(c.body) };
  }
  return { kind: "pending" };
}

export interface AwaitEnqueueDeps {
  /** The comment read; `signal` is aborted when the read overruns the remaining bound (issue #1430),
   *  so an abandoned read never keeps running behind the caller's lock release. */
  readComments: (signal?: AbortSignal) => Promise<IssueComment[] | null>;
  postedAt: string;
  /** The posted command text; anchors replies to comments newer than it. */
  command?: string;
  /** The posted command comment's id (authoritative anchor when known). */
  commandId?: number | null;
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Poll Mergify's reply until it is decisive or the bound elapses. Returns `unconfirmed` (never
 * `pending`) on timeout; an unreadable comment list just counts as "no reply yet". */
export async function awaitMergifyEnqueue(
  deps: AwaitEnqueueDeps,
): Promise<{ kind: "confirmed" | "rejected" | "unconfirmed"; detail: string }> {
  const timeoutMs = deps.timeoutMs ?? MERGIFY_ENQUEUE_CONFIRM_TIMEOUT_MS;
  const pollMs = deps.pollMs ?? MERGIFY_ENQUEUE_CONFIRM_POLL_MS;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = now() + timeoutMs;
  // The deadline bounds the WHOLE wait, including each (possibly paginated, slow) comment read: a
  // read is only started while budget remains, and is raced against the remaining budget so a slow
  // transport can never stretch the escalation past the advertised bound.
  while (now() < deadline) {
    const remaining = deadline - now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ctl = new AbortController();
    const expired = new Promise<"expired">((r) => {
      timer = setTimeout(() => {
        ctl.abort();
        r("expired");
      }, remaining);
    });
    const comments = await Promise.race([deps.readComments(ctl.signal).catch(() => null), expired]).finally(() =>
      clearTimeout(timer),
    );
    if (comments === "expired") break;
    const v = comments === null ? { kind: "pending" as const } : classifyMergifyEnqueue(comments, deps.postedAt, deps.command, deps.commandId);
    if (v.kind !== "pending") return v;
    if (now() >= deadline) break;
    await sleep(Math.max(0, Math.min(pollMs, deadline - now())));
  }
  return {
    kind: "unconfirmed",
    detail: `Mergify did not acknowledge the enqueue command within ${Math.round(timeoutMs / 1000)}s`,
  };
}
