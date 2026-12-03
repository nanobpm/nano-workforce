// Issue triage (issue #1157): the domain core of `resources/processes/issue-triage.bpmn`.
//
//   start (API / Triage page form) → pr.triage-fetch (issue text → `decisionState`) →
//     senior:triage-assess, a DECISION task (`io.nanobpm.agentTask.protocol=decide`, answered by a
//     `--protocol decide` worker over `prompts/triage-assess.json`; answers land in `decision`) →
//     gw-assess (FEEL on `decision.answers.<q>.choice/confidence`, threshold TRIAGE_CONFIDENCE):
//     every item a confident yes: video;
//     every answer confident, some no: pr.triage-request-info posts a DETERMINISTIC request built
//       from the failed questions (missingFromDecision);
//     otherwise (low confidence / refused): senior:triage, a coding agent, takes a careful look and
//       drafts the request (or finds the issue complete) → pr.triage-verdict → gw-complete.
//   After a request, the process races the author's reply (message `triage-author-reply`, correlated
//   by `pollTriageReplies` here, driven from the poller) against a `replyTimeout` timer on an
//   event-based gateway. A reply re-reads the issue and re-assesses; the timer ends the run `stale`.
//   Video: senior:triage-video (agents-vm: Playwright + Kokoro TTS + ffmpeg) records a narrated
//   "before" video → pr.triage-video → the `triage-review` user task → approve: pr.triage-post posts
//   the video to the issue; reject: back to the video agent with the reviewer's feedback.
//   Each agent/decision step has an SLA boundary that ends the run `failed`.
//
// One row per issue in `triage_runs` (db/migrations/161_triage_runs.sql), keyed `owner/repo#N`.
// Every GitHub write goes through the injectable {@link TriageGithub}, so tests stub it.
import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { AGENT_SLA_TIMEOUT } from "./agentSla.ts";
import { readEnv } from "./contracts.ts";
import { fetchDefaultBranch, runGh, useGh } from "./github.ts";
import { parseIssue } from "./issueParse.ts";
import { ISSUE_PR_LINK_IO_TIMEOUT_MS, type IssueComment, listIssueComments } from "./issuePrLink.ts";
import { isBotLogin } from "./operatorFeedback.ts";
import { repoEnvelopeVars } from "./repoEnvelope.ts";
import { isoDuration } from "./reviewWait.ts";

export const TRIAGE_PROCESS_ID = "issue-triage";
/** The human review user task's element id (and its `.form`). */
export const TRIAGE_REVIEW_ELEMENT = "triage-review";
export const TRIAGE_REVIEW_FORM = "triage-review";
/** The message the poller publishes when the issue author replies (correlated by `triageKey`). */
export const TRIAGE_REPLY_MESSAGE = "triage-author-reply";
/** The hidden marker on every comment the app posts, so the reply scan never mistakes its own
 *  comment for the author's reply (the app may post as the issue author's own account). */
export const TRIAGE_COMMENT_MARKER = "<!-- nano-triage -->";

/** Statuses a live run can be in; the rest (`posted`, `stale`, `failed`, `abandoned`) are terminal. */
export const TRIAGE_ACTIVE_STATUSES: readonly string[] = ["triaging", "awaiting_author", "recording", "awaiting_review"];

export const DEFAULT_TRIAGE_REPLY_TIMEOUT = "P7D";

/** The validated author-reply timeout seeded as `replyTimeout` (env `NANO_TRIAGE_REPLY_TIMEOUT`). */
export function triageReplyTimeout(raw: string | undefined = readEnv("NANO_TRIAGE_REPLY_TIMEOUT")): string {
  return isoDuration(raw, DEFAULT_TRIAGE_REPLY_TIMEOUT);
}

export interface TriageRunRow {
  triage_key: string;
  repo: string;
  issue_number: number;
  issue_url: string;
  title: string | null;
  status: string;
  process_key: string | null;
  missing: string | null;
  summary: string | null;
  issue_author: string | null;
  info_requested_at: string | null;
  request_url: string | null;
  reply_count: number;
  video_url: string | null;
  video_summary: string | null;
  video_attempts: number;
  review_feedback: string | null;
  posted_url: string | null;
  created_at: string;
  updated_at: string;
}

export const triageRuns = (data: DataLayer) => data.table<TriageRunRow>("triage_runs", "triage_key");

// ── GitHub ───────────────────────────────────────────────────────────────────────────────────────

export interface TriageIssue {
  author: string | null;
  title: string | null;
  body: string | null;
}

/** The GitHub surface the triage process uses. Injectable so tests stub every call. */
export interface TriageGithub {
  /** The issue's author login, title and body (null fields when unreadable). */
  issue(repo: string, issueNumber: number): Promise<TriageIssue>;
  /** Post a comment; resolves the comment URL. Throws on failure. */
  comment(repo: string, issueNumber: number, body: string): Promise<string>;
  /** Every comment on the issue, or null when no transport is usable. Throws on a read failure. */
  listComments(repo: string, issueNumber: number): Promise<IssueComment[] | null>;
  /** The repository's default branch (the agents' checkout), or null when unresolvable. */
  defaultBranch(repo: string): Promise<string | null>;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

/** The production {@link TriageGithub}: the host `gh` CLI, or REST with `token` (same transport rule
 *  as the rest of the app, `useGh`). */
export function triageGithub(token: string): TriageGithub {
  const rest = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    if (!token) throw new Error("no GitHub transport: gh is unavailable and GITHUB_TOKEN is unset");
    const r = await fetch(`https://api.github.com/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(ISSUE_PR_LINK_IO_TIMEOUT_MS),
    });
    if (!r.ok) throw new Error(`GitHub ${method} ${path} → ${r.status}`);
    return await r.json();
  };
  return {
    async issue(repo, issueNumber) {
      try {
        const j: unknown = (await useGh())
          ? JSON.parse(await runGh(["api", `repos/${repo}/issues/${issueNumber}`], { timeoutMs: ISSUE_PR_LINK_IO_TIMEOUT_MS }))
          : await rest("GET", `repos/${repo}/issues/${issueNumber}`);
        if (j === null || typeof j !== "object") return { author: null, title: null, body: null };
        const user = "user" in j && j.user !== null && typeof j.user === "object" && "login" in j.user ? str(j.user.login) : null;
        const title = "title" in j ? str(j.title) : null;
        const body = "body" in j ? str(j.body) : null;
        return { author: user, title, body };
      } catch {
        return { author: null, title: null, body: null };
      }
    },
    async comment(repo, issueNumber, body) {
      if (await useGh()) {
        const out = await runGh(["issue", "comment", String(issueNumber), "--repo", repo, "--body", body], { timeoutMs: ISSUE_PR_LINK_IO_TIMEOUT_MS });
        return out.trim() || `https://github.com/${repo}/issues/${issueNumber}`;
      }
      const j = await rest("POST", `repos/${repo}/issues/${issueNumber}/comments`, { body });
      const url = j !== null && typeof j === "object" && "html_url" in j ? str(j.html_url) : null;
      return url ?? `https://github.com/${repo}/issues/${issueNumber}`;
    },
    listComments(repo, issueNumber) {
      return listIssueComments(repo, issueNumber, token);
    },
    defaultBranch(repo) {
      return fetchDefaultBranch(repo, token);
    },
  };
}

/** The process-wide {@link TriageGithub} factory the workers and the poller use. Swappable so the
 *  testkit flow tests drive the REAL workers against a stubbed GitHub (no network). */
let githubFactory: (token: string) => TriageGithub = triageGithub;
export function currentTriageGithub(token: string = process.env.GITHUB_TOKEN ?? ""): TriageGithub {
  return githubFactory(token);
}
/** Test seam: replace the GitHub factory; returns a restore function. */
export function setTriageGithubFactory(f: (token: string) => TriageGithub): () => void {
  const prev = githubFactory;
  githubFactory = f;
  return () => {
    githubFactory = prev;
  };
}

// ── Start ────────────────────────────────────────────────────────────────────────────────────────

export class TriageInputError extends Error {}
export class TriageAlreadyRunningError extends Error {
  readonly triageKey: string;
  constructor(triageKey: string) {
    super(`a triage run for ${triageKey} is already in progress`);
    this.triageKey = triageKey;
  }
}

/** The brief appended to the triage agent's prompt (its job context). */
export function triageBrief(triageKey: string, repo: string, issueNumber: number, issueUrl: string): string {
  return `\n\n---\n\nIssue to triage: ${triageKey} (${issueUrl}). Repository: ${repo}. Read it with \`gh issue view ${issueNumber} -R ${repo} --comments\`.`;
}

/** The brief appended to the video agent's prompt. */
export function videoBrief(triageKey: string, repo: string, issueNumber: number, issueUrl: string): string {
  return `\n\n---\n\nIssue to reproduce on video: ${triageKey} (${issueUrl}). Repository: ${repo} (checked out in your workspace). Read it with \`gh issue view ${issueNumber} -R ${repo} --comments\`. Publish the MP4 as \`issue-${issueNumber}-before.mp4\` on the \`triage-videos\` prerelease of ${repo}.`;
}

export interface StartTriageDeps {
  data: DataLayer;
  engine: EngineClient;
  github: TriageGithub;
  now?: () => Date;
}

export type StartedTriage = {
  triageKey: string;
  processInstanceKey: string;
  status: string;
}

/** Start (or re-start, once the previous run ended) the triage of one issue. Throws
 *  {@link TriageInputError} on an unparseable reference and {@link TriageAlreadyRunningError} when a
 *  run for the issue is still live (never double-started). */
export interface StartTriageOptions {
  /** Per-run override of the author-reply timeout (ISO-8601; validated, falls back to the env default). */
  replyTimeout?: string;
  /** Per-run override of the agent SLA (ISO-8601; validated, falls back to the app-wide SLA). */
  agentSlaTimeout?: string;
}

export async function startTriage(deps: StartTriageDeps, issueRef: string, opts: StartTriageOptions = {}): Promise<StartedTriage> {
  const parsed = parseIssue(issueRef);
  if (!parsed) throw new TriageInputError("could not parse issue (use owner/repo#123 or an issue URL)");
  const triageKey = parsed.planKey;
  const table = triageRuns(deps.data);
  const existing = await table.get(triageKey);
  if (existing && TRIAGE_ACTIVE_STATUSES.includes(existing.status)) throw new TriageAlreadyRunningError(triageKey);
  const at = (deps.now ?? (() => new Date()))().toISOString();
  const { title } = await deps.github.issue(parsed.repo, parsed.number);
  const fresh = {
    repo: parsed.repo,
    issue_number: parsed.number,
    issue_url: parsed.url,
    title: title ?? existing?.title ?? null,
    status: "triaging",
    process_key: null,
    missing: null,
    summary: null,
    issue_author: null,
    info_requested_at: null,
    request_url: null,
    reply_count: 0,
    video_url: null,
    video_summary: null,
    video_attempts: 0,
    review_feedback: null,
    posted_url: null,
    updated_at: at,
  };
  if (existing) await table.update(triageKey, fresh);
  else await table.insert({ triage_key: triageKey, ...fresh, created_at: at });
  let base: string | null = null;
  try {
    base = await deps.github.defaultBranch(parsed.repo);
  } catch {
    base = null;
  }
  const { processInstanceKey } = await deps.engine.createInstance({
    processDefinitionId: TRIAGE_PROCESS_ID,
    variables: {
    triageKey,
    repo: parsed.repo,
    issueNumber: parsed.number,
    issueUrl: parsed.url,
    agentSlaTimeout: isoDuration(opts.agentSlaTimeout, AGENT_SLA_TIMEOUT),
    replyTimeout: opts.replyTimeout ? isoDuration(opts.replyTimeout, triageReplyTimeout()) : triageReplyTimeout(),
    triageBrief: triageBrief(triageKey, parsed.repo, parsed.number, parsed.url),
    videoBrief: videoBrief(triageKey, parsed.repo, parsed.number, parsed.url),
    // The agents work in an isolated clone of the issue's repository (the video agent runs the app).
    ...repoEnvelopeVars(parsed.repo, base ?? "main"),
    },
  });
  await table.update(triageKey, { process_key: String(processInstanceKey) });
  return { triageKey, processInstanceKey: String(processInstanceKey), status: "triaging" };
}

// ── Worker steps ─────────────────────────────────────────────────────────────────────────────────

/** The completeness questions of the `assess` decision task, keyed by the question names in
 *  `resources/prompts/triage-assess.json` (the decision prompt is the source of the questions; a test
 *  pins these keys to it), each with the deterministic line the request-for-information comment
 *  carries when that item is missing. */
export const TRIAGE_QUESTIONS: Readonly<Record<string, string>> = {
  has_repro_steps: "- **Steps to reproduce:** the exact steps (or a minimal snippet) that trigger the problem.",
  has_expected_vs_actual: "- **Expected vs actual behaviour:** what you expected to happen, and what happens instead.",
  has_version_env: "- **Version and environment:** the version you are on, and your OS / browser / runtime.",
};

/** The confidence a decision answer needs before the process acts on it without an agent. Mirrors
 *  the `gw-assess` FEEL conditions in issue-triage.bpmn (a test pins the BPMN to this value). */
export const TRIAGE_CONFIDENCE = 0.7;

function rec(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : null;
}

/** Pure: when EVERY decision answer is a confident yes/no and at least one is "no", the
 *  deterministic list of missing items (same input → same text); otherwise null (complete, or a
 *  low-confidence / refused / absent answer — the `draft` agent handles those). */
export function missingFromDecision(decision: unknown): string | null {
  const answers = rec(rec(decision)?.answers);
  if (!answers) return null;
  const missing: string[] = [];
  for (const [name, line] of Object.entries(TRIAGE_QUESTIONS)) {
    const a = rec(answers[name]);
    const choice = a?.choice;
    const confidence = a?.confidence;
    if (typeof confidence !== "number" || confidence < TRIAGE_CONFIDENCE) return null;
    if (choice === "no") missing.push(line);
    else if (choice !== "yes") return null;
  }
  return missing.length > 0 ? missing.join("\n") : null;
}

/** Cap on the decision state (the decision worker caps at 768 KiB; stay well under). */
const DECISION_STATE_MAX_CHARS = 200_000;

/** Pure: the decision state — the issue as plain text (title, body and every human comment except
 *  the app's own), which the `assess` decision questions are answered on. */
export function triageDecisionState(issue: TriageIssue, comments: readonly IssueComment[]): string {
  const parts = [`# ${issue.title ?? "(untitled issue)"}`, `Reported by: ${issue.author ?? "unknown"}`, "", issue.body ?? "(no description)"];
  for (const c of comments) {
    if (isBotLogin(c.login) || c.body.includes(TRIAGE_COMMENT_MARKER)) continue;
    parts.push("", `## Comment by ${c.login} (${c.createdAt})`, "", c.body);
  }
  const text = parts.join("\n");
  return text.length > DECISION_STATE_MAX_CHARS ? `${text.slice(0, DECISION_STATE_MAX_CHARS)}\n\n[truncated]` : text;
}

/** pr.triage-fetch: read the issue and its comments into the decision state; marks the run
 *  `triaging` (also on a re-triage after the author replied). */
export async function fetchTriageState(data: DataLayer, github: TriageGithub, triageKey: string, at: Date = new Date()): Promise<string> {
  const row = await triageRuns(data).get(triageKey);
  if (!row) throw new Error(`no triage run ${triageKey}`);
  const issue = await github.issue(row.repo, row.issue_number);
  const comments = (await github.listComments(row.repo, row.issue_number)) ?? [];
  await triageRuns(data).update(triageKey, {
    status: "triaging",
    title: issue.title ?? row.title,
    issue_author: issue.author ?? row.issue_author,
    updated_at: at.toISOString(),
  });
  return triageDecisionState(issue, comments);
}

/** Pure: the agent's `complete` verdict, strictly. Anything but boolean `true` (or the string "true")
 *  is incomplete — an unreadable verdict must ask the author rather than record a video of nothing. */
export function isComplete(v: unknown): boolean {
  return v === true || (typeof v === "string" && v.trim().toLowerCase() === "true");
}

/** pr.triage-verdict: persist the triage agent's verdict; returns the routing boolean. */
export async function recordVerdict(
  data: DataLayer,
  triageKey: string,
  verdict: { complete: unknown; missing: unknown; summary: unknown },
  at: Date = new Date(),
): Promise<boolean> {
  const complete = isComplete(verdict.complete);
  if (await triageRuns(data).get(triageKey)) {
    await triageRuns(data).update(triageKey, {
      status: complete ? "recording" : "triaging",
      missing: complete ? null : str(verdict.missing),
      summary: str(verdict.summary),
      updated_at: at.toISOString(),
    });
  }
  return complete;
}

/** Pure: the request-for-information comment body. */
export function requestInfoComment(author: string | null, missing: string | null): string {
  const who = author ? `@${author} ` : "";
  const asks = missing?.trim() || "- Steps to reproduce\n- Expected vs actual behaviour\n- Version and environment";
  return `${TRIAGE_COMMENT_MARKER}\n${who}Thanks for the report! To reproduce this we need a little more information:\n\n${asks}\n\nPlease reply on this issue — triage resumes automatically when you do.`;
}

/** pr.triage-request-info: ask the author for the missing info and park the run on the reply wait.
 *  On the confident decision path the missing items come deterministically from the decision
 *  answers ({@link missingFromDecision}); on the draft-agent path from the agent's `missing`.
 *  `info_requested_at` is stamped BEFORE the comment is posted, so a reply the author posts within
 *  the same second is never missed by the scan. Idempotent per retry: a retry whose earlier attempt
 *  already recorded the request URL (still awaiting the author) posts nothing. */
export async function requestInfo(
  data: DataLayer,
  github: TriageGithub,
  triageKey: string,
  missing: unknown,
  decision: unknown = null,
  at: Date = new Date(),
): Promise<void> {
  const row = await triageRuns(data).get(triageKey);
  if (!row) throw new Error(`no triage run ${triageKey}`);
  // A retried job whose earlier attempt already posted this request (URL recorded, still parked on
  // the reply) must not post a second comment. `request_url` is cleared when a reply is correlated,
  // so a later reply→re-assess loop posts its own fresh request.
  if (row.status === "awaiting_author" && row.request_url) return;
  const { author } = await github.issue(row.repo, row.issue_number);
  const requestedAt = at.toISOString();
  const asks = missingFromDecision(decision) ?? str(missing) ?? row.missing;
  await triageRuns(data).update(triageKey, {
    status: "awaiting_author",
    issue_author: author ?? row.issue_author,
    info_requested_at: requestedAt,
    missing: asks,
    updated_at: requestedAt,
  });
  const url = await github.comment(row.repo, row.issue_number, requestInfoComment(author, asks));
  await triageRuns(data).update(triageKey, { request_url: url });
}

/** pr.triage-status: set a terminal status (`stale` / `failed`). */
export async function setTriageStatus(data: DataLayer, triageKey: string, status: string, at: Date = new Date()): Promise<void> {
  if (await triageRuns(data).get(triageKey)) await triageRuns(data).update(triageKey, { status, updated_at: at.toISOString() });
}

/** pr.triage-video: persist the video agent's result and park on the human review. Also records the
 *  previous review's rejection feedback (if any) as context on the row. */
export async function recordVideo(
  data: DataLayer,
  triageKey: string,
  result: { videoUrl: unknown; videoSummary: unknown; feedback?: unknown },
  at: Date = new Date(),
): Promise<void> {
  const row = await triageRuns(data).get(triageKey);
  if (!row) return;
  await triageRuns(data).update(triageKey, {
    status: "awaiting_review",
    video_url: str(result.videoUrl),
    video_summary: str(result.videoSummary),
    video_attempts: (row.video_attempts ?? 0) + 1,
    review_feedback: str(result.feedback) ?? row.review_feedback,
    updated_at: at.toISOString(),
  });
}

/** Pure: the comment that posts the approved video. */
export function postVideoComment(videoUrl: string | null, summary: string | null): string {
  const video = videoUrl ? `▶️ **Before video:** ${videoUrl}` : "▶️ The before video has no URL recorded.";
  return `${TRIAGE_COMMENT_MARKER}\n${video}${summary ? `\n\n${summary}` : ""}\n\n_Recorded by the nano-workforce issue-triage process and approved by a reviewer._`;
}

/** pr.triage-post: post the approved video to the issue. Idempotent: a retried job whose first
 *  attempt already posted (URL recorded) does not post twice. */
export async function postVideo(data: DataLayer, github: TriageGithub, triageKey: string, at: Date = new Date()): Promise<string | null> {
  const row = await triageRuns(data).get(triageKey);
  if (!row) throw new Error(`no triage run ${triageKey}`);
  if (row.posted_url) return row.posted_url;
  const url = await github.comment(row.repo, row.issue_number, postVideoComment(row.video_url, row.video_summary));
  await triageRuns(data).update(triageKey, { status: "posted", posted_url: url, updated_at: at.toISOString() });
  return url;
}

// ── Poller: correlate the author's reply ─────────────────────────────────────────────────────────

/** Pure: the author's first reply posted at/after the request, or null. Only the issue author's
 *  comments count (never a bot, never the app's own marked comment). With no recorded author, any
 *  non-bot human comment counts. */
export function findAuthorReply(comments: readonly IssueComment[], author: string | null, sinceIso: string): IssueComment | null {
  const since = Date.parse(sinceIso);
  for (const c of comments) {
    if (!c.login || isBotLogin(c.login)) continue;
    if (c.body.includes(TRIAGE_COMMENT_MARKER)) continue;
    if (author && c.login.toLowerCase() !== author.toLowerCase()) continue;
    const t = Date.parse(c.createdAt);
    if (!Number.isFinite(t) || (Number.isFinite(since) && t < since)) continue;
    return c;
  }
  return null;
}

/** The poller pass (issue #1157): for every run parked on the author-reply wait, read the issue's
 *  comments and, when the author replied, publish `triage-author-reply` (correlated by the run's key)
 *  carrying the reply, and flip the row back to `triaging`. The status flip is a compare-and-set on
 *  `awaiting_author`, so a pass that overlaps another never publishes twice for one reply. A read
 *  failure on one run never stops the pass. The timeout arm is the engine's timer — no poller-side
 *  timeout. */
export async function pollTriageReplies(data: DataLayer, engine: EngineClient, github: TriageGithub, at: Date = new Date()): Promise<number> {
  let published = 0;
  for (const row of await triageRuns(data).find({ status: "awaiting_author" })) {
    if (!row.info_requested_at) continue;
    try {
      const comments = await github.listComments(row.repo, row.issue_number);
      if (!comments) continue;
      const reply = findAuthorReply(comments, row.issue_author, row.info_requested_at);
      if (!reply) continue;
      const res = data
        .source()
        .db.run("UPDATE triage_runs SET status = 'triaging', reply_count = reply_count + 1, request_url = NULL, updated_at = ? WHERE triage_key = ? AND status = 'awaiting_author'", [
          at.toISOString(),
          row.triage_key,
        ]);
      if (!res || res.changes === 0) continue;
      try {
        await engine.publishMessage({ name: TRIAGE_REPLY_MESSAGE, correlationKey: row.triage_key, variables: { authorReply: reply.body } });
      } catch (err) {
        // Roll the CAS back so the next pass re-publishes — otherwise the row sits on `triaging`,
        // which no pass scans, and the reply is lost until the engine's timeout marks it stale.
        data
          .source()
          .db.run(
            "UPDATE triage_runs SET status = 'awaiting_author', reply_count = reply_count - 1, request_url = ? WHERE triage_key = ? AND status = 'triaging'",
            [row.request_url ?? null, row.triage_key],
          );
        throw err;
      }
      published += 1;
    } catch (err) {
      console.error(`[poller] triage reply (${row.triage_key}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return published;
}

// ── Read surfaces ────────────────────────────────────────────────────────────────────────────────

/** Pure: the decision context the `triage-review` task shows in the Tasks inbox. */
export function triageReviewQuestion(row: Pick<TriageRunRow, "triage_key" | "video_url" | "video_summary" | "video_attempts" | "review_feedback">): string {
  const lines = [`Review the before-video for ${row.triage_key} (attempt ${row.video_attempts || 1}).`];
  lines.push(row.video_url ? `Video: ${row.video_url}` : "The video agent reported no video URL.");
  if (row.video_summary) lines.push(row.video_summary);
  if (row.review_feedback) lines.push(`Previous rejection feedback: ${row.review_feedback}`);
  return lines.join("\n\n");
}

export type TriageView = {
  triageKey: string;
  repo: string;
  issueNumber: number;
  issueUrl: string;
  title: string | null;
  status: string;
  processInstanceKey: string | null;
  missing: string | null;
  summary: string | null;
  infoRequestedAt: string | null;
  replyCount: number;
  videoUrl: string | null;
  videoSummary: string | null;
  videoAttempts: number;
  postedUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Pure: the API projection of one triage row. */
export function toTriageView(r: TriageRunRow): TriageView {
  return {
    triageKey: r.triage_key,
    repo: r.repo,
    issueNumber: r.issue_number,
    issueUrl: r.issue_url,
    title: r.title,
    status: r.status,
    processInstanceKey: r.process_key,
    missing: r.missing,
    summary: r.summary,
    infoRequestedAt: r.info_requested_at,
    replyCount: r.reply_count ?? 0,
    videoUrl: r.video_url,
    videoSummary: r.video_summary,
    videoAttempts: r.video_attempts ?? 0,
    postedUrl: r.posted_url,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}
