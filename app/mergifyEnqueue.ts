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
const CONFIRMED_STATES = /^(queued|waiting.*|merged|running|checks.*|pending)$/i;
const REJECTED = /🛑|cancel+ed|\bfailed\b|not allowed|\berror\b|has been dequeued/i;
const CONFIRMED = /queue requested|\bqueued\b|waiting for|merged/i;

/** Pure: the verdict carried by ONE Mergify comment body, or `null` when it is not decisive. */
export function classifyMergifyReply(body: string): "confirmed" | "rejected" | null {
  const state = /"state"\s*:\s*"([^"]*)"/i.exec(body)?.[1];
  if (state !== undefined) {
    if (REJECTED_STATES.test(state)) return "rejected";
    if (CONFIRMED_STATES.test(state)) return "confirmed";
  }
  const headline =
    body
      .replace(/<!--[\s\S]*?-->/g, "\n")
      .split("\n")
      // A `>`-quoted line is Mergify echoing the command (e.g. "> `queue`"), never the result.
      .filter((l) => !/^\s*>/.test(l))
      .map((l) => l.replace(/^[#\s]+/, "").trim())
      .find((l) => l !== "") ?? "";
  if (REJECTED.test(headline)) return "rejected";
  if (CONFIRMED.test(headline)) return "confirmed";
  return null;
}

function excerpt(body: string): string {
  return body.replace(/<!--[\s\S]*?-->/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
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
  const replies = comments
    .filter((c) => isMergifyBot(c.login) && inWindow(c) && c.id > anchorId)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id);
  for (const c of replies) {
    const v = classifyMergifyReply(c.body);
    if (v !== null) return { kind: v, detail: excerpt(c.body) };
  }
  return { kind: "pending" };
}

export interface AwaitEnqueueDeps {
  readComments: () => Promise<IssueComment[] | null>;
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
    const expired = new Promise<"expired">((r) => {
      timer = setTimeout(() => r("expired"), remaining);
    });
    const comments = await Promise.race([deps.readComments().catch(() => null), expired]).finally(() =>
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
