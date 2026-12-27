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
//   Video: senior:triage-video (the video worker host: Playwright + Kokoro TTS + ffmpeg) records a narrated
//   "before" video → pr.triage-video → the `triage-review` user task → approve: pr.triage-post posts
//   the video to the issue; reject: back to the video agent with the reviewer's feedback.
//   Each agent/decision step has an SLA boundary that ends the run `failed`.
//
// One row per issue in `triage_runs` (db/migrations/162_triage_runs.sql), keyed `owner/repo#N`.
// Every GitHub write goes through the injectable {@link TriageGithub}, so tests stub it.

import { randomUUID } from "node:crypto";
import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { AGENT_SLA_TIMEOUT } from "./agentSla.ts";
import { readEnv } from "./contracts.ts";
import { fetchDefaultBranch, runGh, useGh } from "./github.ts";
import { githubFetch } from "./githubTransient.ts";
import { derivedTrackingTable } from "./instanceTracking.ts";
import { parseIssue } from "./issueParse.ts";
import { ISSUE_PR_LINK_IO_TIMEOUT_MS, type IssueComment, listIssueComments } from "./issuePrLink.ts";
import { isBotLogin, issueReadCommand } from "./operatorFeedback.ts";
import { repoEnvelopeVars } from "./repoEnvelope.ts";
import { isoDuration } from "./reviewWait.ts";
import { effectiveTerminalStatus, RUN_TERMINAL_STATUS, readRunCancellation } from "./runTerminal.ts";

export const TRIAGE_PROCESS_ID = "issue-triage";
/** The human review user task's element id (and its `.form`). */
export const TRIAGE_REVIEW_ELEMENT = "triage-review";
export const TRIAGE_REVIEW_FORM = "triage-review";
/** The message the poller publishes when the issue author replies (correlated by the per-run id: `triageRunId` / `row.run_id`). */
export const TRIAGE_REPLY_MESSAGE = "triage-author-reply";
/** The hidden marker on every comment the app posts, so the reply scan never mistakes its own
 *  comment for the author's reply (the app may post as the issue author's own account). */
export const TRIAGE_COMMENT_MARKER = "<!-- nano-triage -->";

/** Statuses a live run can be in; the rest (`posted`, `stale`, `failed`, `abandoned`) are terminal. */
export const TRIAGE_ACTIVE_STATUSES: readonly string[] = ["triaging", "awaiting_author", "recording", "awaiting_review", "held"];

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
  /** The run-ownership fence token (see {@link fencedTriageUpdate}). */
  run_id: string | null;
  missing: string | null;
  summary: string | null;
  issue_author: string | null;
  info_requested_at: string | null;
  request_url: string | null;
  request_comment_id: number | null;
  reply_count: number;
  video_url: string | null;
  video_summary: string | null;
  video_attempts: number;
  review_feedback: string | null;
  posted_url: string | null;
  created_at: string;
  updated_at: string;
}

/** The base table — every WRITE goes here. */
export const triageRuns = (data: DataLayer) => data.table<TriageRunRow>("triage_runs", "triage_key");

/** A row read through the instance-tracking VIEW: `derived_status` folds an out-of-band cancel /
 *  termination (`abandoned`) over the worker-owned base `status` (ADR 0065). */
export type TriageTrackedRow = TriageRunRow & { derived_status: string };

/** The derived read model (`triage_runs__tracking`) — every READ that classifies on status
 *  (admission, the reply scan, the API, the page grid) goes here, so a cancelled run never looks live. */
export const triageTracking = (data: DataLayer) => derivedTrackingTable<TriageTrackedRow>(data, "triage_runs", "triage_key");

/** Pure: the GitHub comment id an issue-comment URL ends in (`…#issuecomment-123`), or null. */
export function commentIdFromUrl(url: string | null): number | null {
  const m = url ? /#issuecomment-(\d+)$/.exec(url.trim()) : null;
  return m ? Number(m[1]) : null;
}

/** Pure: the hidden per-step marker a posted comment carries, so a retry finds the comment an earlier
 *  attempt already posted (response lost / DB write failed) instead of posting a duplicate. Keyed by
 *  the posting JOB's key (stable across that job's retries, fresh for every later request loop or
 *  run), falling back to the row's process key + ordinal when called outside a job. */
export function triageStepMarker(step: "request" | "video", stepKey: string): string {
  return `<!-- nano-triage:${step}:${stepKey.replace(/[^A-Za-z0-9:._-]/g, "_")} -->`;
}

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
    const r = await githubFetch(`https://api.github.com/${path}`, {
      site: "triage.triage-github",
      method,
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(ISSUE_PR_LINK_IO_TIMEOUT_MS),
    });
    if (!r.ok) throw new Error(`GitHub ${method} ${path} → ${r.status}`);
    return await r.json();
  };
  return {
    // A transport failure THROWS (never an empty issue): an "empty" issue would be assessed as missing
    // every detail and trigger a public request for information the issue already has.
    async issue(repo, issueNumber) {
        const j: unknown = (await useGh())
          ? JSON.parse(await runGh(["api", `repos/${repo}/issues/${issueNumber}`], { site: "triage.triage-github", timeoutMs: ISSUE_PR_LINK_IO_TIMEOUT_MS }))
          : await rest("GET", `repos/${repo}/issues/${issueNumber}`);
        if (j === null || typeof j !== "object") return { author: null, title: null, body: null };
        const user = "user" in j && j.user !== null && typeof j.user === "object" && "login" in j.user ? str(j.user.login) : null;
        const title = "title" in j ? str(j.title) : null;
        const body = "body" in j ? str(j.body) : null;
        return { author: user, title, body };
    },
    async comment(repo, issueNumber, body) {
      if (await useGh()) {
        const out = await runGh(["issue", "comment", String(issueNumber), "--repo", repo, "--body", body], { site: "triage.triage-github", timeoutMs: ISSUE_PR_LINK_IO_TIMEOUT_MS });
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
  return `\n\n---\n\nIssue to triage: ${triageKey} (${issueUrl}). Repository: ${repo}. Read it with \`${issueReadCommand(issueNumber, repo)}\`.`;
}

/** The brief appended to the video agent's prompt. */
/** The run-unique, immutable asset name of a run's before-video. A restarted triage never overwrites
 *  the asset an earlier run's approved comment links to. */
export function videoAssetName(issueNumber: number, runStartedAt: string): string {
  return `issue-${issueNumber}-before-${runStartedAt.replace(/[^0-9]/g, "").slice(0, 17)}.mp4`;
}

export function videoBrief(triageKey: string, repo: string, issueNumber: number, issueUrl: string, assetName: string = `issue-${issueNumber}-before.mp4`): string {
  return `\n\n---\n\nIssue to reproduce on video: ${triageKey} (${issueUrl}). Repository: ${repo} (checked out in your workspace). Read it with \`${issueReadCommand(issueNumber, repo)}\`. Publish the MP4 as \`${assetName}\` (this run's own asset name — never reuse another run's) on the \`triage-videos\` prerelease of ${repo}.`;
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

/** The ONE canonical triage-issue parser (admission AND lookup): GitHub repository names are
 *  case-insensitive, so the repo is lower-cased and the URL rebuilt — `Acme/W#1` and `acme/w#1` share
 *  one triage key. Returns null when unparseable. */
export function parseTriageIssue(issueRef: string): { repo: string; number: number; url: string; triageKey: string } | null {
  const parsed = parseIssue(issueRef);
  if (!parsed) return null;
  const repo = parsed.repo.toLowerCase();
  return { repo, number: parsed.number, url: `https://github.com/${repo}/issues/${parsed.number}`, triageKey: `${repo}#${parsed.number}` };
}

export async function startTriage(deps: StartTriageDeps, issueRef: string, opts: StartTriageOptions = {}): Promise<StartedTriage> {
  const parsed = parseTriageIssue(issueRef);
  if (!parsed) throw new TriageInputError("could not parse issue (use owner/repo#123 or an issue URL)");
  const triageKey = parsed.triageKey;
  const existing = await triageTracking(deps.data).get(triageKey);
  // Admission reads the DERIVED status: a run cancelled out-of-band keeps its transient base status
  // but derives `abandoned`, and must be restartable.
  if (existing && TRIAGE_ACTIVE_STATUSES.includes(existing.derived_status)) throw new TriageAlreadyRunningError(triageKey);
  const at = (deps.now ?? (() => new Date()))().toISOString();
  // The title is cosmetic at start: a transient read failure must not block admission.
  const title = await deps.github.issue(parsed.repo, parsed.number).then((i) => i.title, () => null);
  // The run-ownership token, written by the claim statement itself below, so ownership hands over
  // atomically: no window in which a superseded job's late write could land (fencedTriageUpdate).
  const runId = randomUUID();
  const fresh = {
    repo: parsed.repo,
    issue_number: parsed.number,
    issue_url: parsed.url,
    title: title ?? existing?.title ?? null,
    status: "triaging",
    process_key: null,
    run_id: runId,
    missing: null,
    summary: null,
    issue_author: null,
    info_requested_at: null,
    request_url: null,
    request_comment_id: null,
    reply_count: 0,
    video_url: null,
    video_summary: null,
    video_attempts: 0,
    review_feedback: null,
    posted_url: null,
    updated_at: at,
  };
  // Claim the row ATOMICALLY before starting an instance: two concurrent starts both pass the read
  // above, but only one wins this compare-and-set (keyed on the exact row version it read), so a
  // finished issue is never re-started twice.
  const db = deps.data.open();
  if (existing) {
    const claimed = await db.exec(
      "UPDATE triage_runs SET status = 'triaging', process_key = NULL, run_id = ?, updated_at = ? WHERE triage_key = ? AND status = ? AND updated_at = ? AND process_key IS ?",
      [runId, at, triageKey, existing.status, existing.updated_at, existing.process_key],
    );
    if (claimed.changed === 0) throw new TriageAlreadyRunningError(triageKey);
    // Every write after the claim is fenced on this start's run id: a start superseded by a re-claim
    // (cancel + restart) while it awaited GitHub/the engine must never touch the new run's row.
    if (!(await fencedTriageUpdate(deps.data, triageKey, runId, fresh))) throw new TriageAlreadyRunningError(triageKey);
  } else {
    const claimed = await db.exec(
      "INSERT OR IGNORE INTO triage_runs (triage_key, repo, issue_number, issue_url, status, run_id, created_at, updated_at) VALUES (?, ?, ?, ?, 'triaging', ?, ?, ?)",
      [triageKey, parsed.repo, parsed.number, parsed.url, runId, at, at],
    );
    if (claimed.changed === 0) throw new TriageAlreadyRunningError(triageKey);
    // Every write after the claim is fenced on this start's run id: a start superseded by a re-claim
    // (cancel + restart) while it awaited GitHub/the engine must never touch the new run's row.
    if (!(await fencedTriageUpdate(deps.data, triageKey, runId, fresh))) throw new TriageAlreadyRunningError(triageKey);
  }
  let base: string | null = null;
  try {
    base = await deps.github.defaultBranch(parsed.repo);
  } catch {
    base = null;
  }
  let created: Awaited<ReturnType<EngineClient["createInstance"]>>;
  try {
    created = await deps.engine.createInstance({
    processDefinitionId: TRIAGE_PROCESS_ID,
    variables: {
    triageKey,
    triageRunId: runId,
    repo: parsed.repo,
    issueNumber: parsed.number,
    issueUrl: parsed.url,
    agentSlaTimeout: isoDuration(opts.agentSlaTimeout, AGENT_SLA_TIMEOUT),
    replyTimeout: opts.replyTimeout ? isoDuration(opts.replyTimeout, triageReplyTimeout()) : triageReplyTimeout(),
    triageBrief: triageBrief(triageKey, parsed.repo, parsed.number, parsed.url),
    videoBrief: videoBrief(triageKey, parsed.repo, parsed.number, parsed.url, videoAssetName(parsed.number, at)),
    // The agents work in an isolated clone of the issue's repository (the video agent runs the app).
    ...repoEnvelopeVars(parsed.repo, base ?? "main"),
    },
    });
  } catch (err) {
    // Release the claim: a `triaging` row with no instance would 409 every later start and no
    // tracker could ever terminate it. `failed` is terminal, so the issue can simply be re-started.
    await fencedTriageUpdate(deps.data, triageKey, runId, { status: "failed", summary: `could not start the triage process: ${err instanceof Error ? err.message : String(err)}`, updated_at: at });
    throw err;
  }
  const processInstanceKey = created.processInstanceKey;
  await fencedTriageUpdate(deps.data, triageKey, runId, { process_key: String(processInstanceKey) });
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
  if (text.length <= DECISION_STATE_MAX_CHARS) return text;
  // Keep the head (title/body) AND the tail (the latest replies): trimming only the tail would drop
  // every new author reply once the discussion is long, so re-triage would see unchanged input.
  const marker = "\n\n[… earlier discussion truncated …]\n\n";
  const half = Math.floor((DECISION_STATE_MAX_CHARS - marker.length) / 2);
  return `${text.slice(0, half)}${marker}${text.slice(text.length - half)}`;
}

/** The run-ownership fence (issue #1157 review): every job-driven write names the run that issued it
 *  (`owner` = the `triageRunId` process variable) and lands only while that run still owns the row.
 *  The token is minted and stored by the SAME statement that claims the row in {@link startTriage},
 *  so ownership hands over atomically: there is no unowned window, and a run cancelled and replaced
 *  while its job awaited GitHub can never overwrite the replacement's status, reply cutoff or posted
 *  URL. `owner` undefined = an unfenced (test/admin) write. Returns whether the write landed. */
export async function fencedTriageUpdate(data: DataLayer, triageKey: string, owner: string | undefined, patch: Partial<TriageRunRow>): Promise<boolean> {
  if (owner === undefined) {
    if (!(await triageRuns(data).get(triageKey))) return false;
    await triageRuns(data).update(triageKey, patch);
    return true;
  }
  const entries = Object.entries(patch);
  const res = await data.open().exec(
    `UPDATE triage_runs SET ${entries.map(([c]) => `${c} = ?`).join(", ")} WHERE triage_key = ? AND run_id = ?`,
    [...entries.map(([, v]) => v ?? null), triageKey, owner],
  );
  return res.changed > 0;
}

/** True when `owner` (if given) still owns the run — checked before an irreversible GitHub post. */
function ownsRun(row: TriageRunRow, owner: string | undefined): boolean {
  return owner === undefined || row.run_id === owner;
}

/** The pre-post fence (issue #1157 review): a public GitHub comment is an external side effect no DB
 *  fence can roll back, so it is re-checked IMMEDIATELY before the post — after every awaited GitHub
 *  read — against the DERIVED row: the job must still own the run AND the run must not have been
 *  cancelled/terminated out-of-band (`abandoned`). This shrinks the check→post window to the single
 *  comment call; the residue (a cancel landing during that one call) is inherent to a non-transactional
 *  remote and is covered by the per-step marker (a retry adopts, never duplicates). */
export async function mayPostFor(data: DataLayer, triageKey: string, owner: string | undefined): Promise<boolean> {
  const row = await triageTracking(data).get(triageKey);
  return row !== null && row !== undefined && ownsRun(row, owner) && row.derived_status !== "abandoned";
}

/** The fence owner of a triage job: its `triageRunId` variable. Fails closed — a job with no run id
 *  cannot prove ownership, so it fails (incident) rather than writing unfenced. */
export function triageJobOwner(variables: Record<string, unknown>): string {
  const id = variables.triageRunId;
  if (typeof id !== "string" || id === "") throw new Error("triage job has no triageRunId: cannot fence its writes");
  return id;
}

/** pr.triage-fetch: read the issue and its comments into the decision state; marks the run
 *  `triaging` (also on a re-triage after the author replied). */
export async function fetchTriageState(data: DataLayer, github: TriageGithub, triageKey: string, at: Date = new Date(), owner?: string): Promise<string> {
  const row = await triageRuns(data).get(triageKey);
  if (!row) throw new Error(`no triage run ${triageKey}`);
  const issue = await github.issue(row.repo, row.issue_number);
  const comments = await github.listComments(row.repo, row.issue_number);
  // Fail the job (engine retry) rather than assess an issue whose comments could not be read.
  if (comments === null) throw new Error(`could not read the comments of ${triageKey}`);
  // Re-entry after an answered request: count the reply and retire that request, so the next request
  // in this run carries a fresh step marker (never adopting the answered one).
  const answered = row.info_requested_at !== null || row.request_comment_id !== null;
  await fencedTriageUpdate(data, triageKey, owner, {
    status: "triaging",
    ...(answered ? { reply_count: (row.reply_count ?? 0) + 1, info_requested_at: null, request_url: null, request_comment_id: null } : {}),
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
  owner?: string,
): Promise<boolean> {
  const complete = isComplete(verdict.complete);
  await fencedTriageUpdate(data, triageKey, owner, {
    status: complete ? "recording" : "triaging",
    missing: complete ? null : str(verdict.missing),
    summary: str(verdict.summary),
    updated_at: at.toISOString(),
  });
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
 *  The posted comment's id is the reply cutoff (only later author comments count), never a timestamp.
 *  Idempotent per retry: the comment carries a per-run/per-request {@link triageStepMarker}, so a
 *  retry whose earlier attempt already posted (response lost, DB write failed) adopts that comment —
 *  its id and its original timestamp — instead of posting a duplicate and moving the cutoff. */
export async function requestInfo(
  data: DataLayer,
  github: TriageGithub,
  triageKey: string,
  missing: unknown,
  decision: unknown = null,
  at: Date = new Date(),
  stepKey?: string,
  owner?: string,
): Promise<void> {
  const row = await triageRuns(data).get(triageKey);
  if (!row) throw new Error(`no triage run ${triageKey}`);
  if (!ownsRun(row, owner)) return; // superseded run: never post on the replacement's behalf
  const marker = triageStepMarker("request", stepKey ?? `${row.process_key ?? "none"}:${row.reply_count ?? 0}`);
  const prior = ((await github.listComments(row.repo, row.issue_number)) ?? []).find((c) => c.body.includes(marker));
  if (prior) {
    await fencedTriageUpdate(data, triageKey, owner, {
      status: "awaiting_author",
      info_requested_at: prior.createdAt,
      request_comment_id: prior.id,
      request_url: row.request_url ?? `https://github.com/${row.repo}/issues/${row.issue_number}#issuecomment-${prior.id}`,
      updated_at: at.toISOString(),
    });
    return;
  }
  const { author } = await github.issue(row.repo, row.issue_number);
  const asks = missingFromDecision(decision) ?? str(missing) ?? row.missing;
  if (!(await mayPostFor(data, triageKey, owner))) return; // superseded/cancelled while we read GitHub
  const url = await github.comment(row.repo, row.issue_number, `${marker}\n${requestInfoComment(author, asks)}`);
  const requestedAt = at.toISOString();
  await fencedTriageUpdate(data, triageKey, owner, {
    status: "awaiting_author",
    issue_author: author ?? row.issue_author,
    info_requested_at: requestedAt,
    request_url: url,
    request_comment_id: commentIdFromUrl(url),
    missing: asks,
    updated_at: requestedAt,
  });
}

/** pr.triage-status: set a status (`recording`, or a terminal `stale` / `failed`). Entering
 *  `recording` (first recording, or a re-record after a REJECTED review) retires the previous video:
 *  a rejected recording must never linger on the row, where a later post or review could reuse it. */
export async function setTriageStatus(data: DataLayer, triageKey: string, status: string, at: Date = new Date(), owner?: string): Promise<void> {
  const patch: Partial<TriageRunRow> = { status, updated_at: at.toISOString() };
  if (status === "recording") {
    patch.video_url = null;
    patch.video_summary = null;
  }
  await fencedTriageUpdate(data, triageKey, owner, patch);
}

/** pr.triage-video: persist the video agent's result and park on the human review. Also records the
 *  previous review's rejection feedback (if any) as context on the row. */
export async function recordVideo(
  data: DataLayer,
  triageKey: string,
  result: { videoUrl: unknown; videoSummary: unknown; feedback?: unknown },
  at: Date = new Date(),
  owner?: string,
): Promise<void> {
  const row = await triageRuns(data).get(triageKey);
  if (!row) return;
  const videoUrl = str(result.videoUrl);
  // A retried job (response lost after the write) re-delivers the same result while the row is
  // still parked on its review: don't count it as a new attempt.
  const replay = row.status === "awaiting_review" && row.video_url === videoUrl && (row.video_attempts ?? 0) > 0;
  await fencedTriageUpdate(data, triageKey, owner, {
    status: "awaiting_review",
    video_url: videoUrl,
    video_summary: str(result.videoSummary),
    video_attempts: (row.video_attempts ?? 0) + (replay ? 0 : 1),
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
export async function postVideo(data: DataLayer, github: TriageGithub, triageKey: string, at: Date = new Date(), stepKey?: string, owner?: string): Promise<string | null> {
  const row = await triageRuns(data).get(triageKey);
  if (!row) throw new Error(`no triage run ${triageKey}`);
  if (!ownsRun(row, owner)) return null; // superseded run: never post on the replacement's behalf
  if (row.posted_url) return row.posted_url;
  // Same per-step marker as the info request: a retry after a lost response adopts the comment.
  const marker = triageStepMarker("video", stepKey ?? `${row.process_key ?? "none"}:${row.video_attempts ?? 0}`);
  const prior = ((await github.listComments(row.repo, row.issue_number)) ?? []).find((c) => c.body.includes(marker));
  if (!prior && !(await mayPostFor(data, triageKey, owner))) return null; // superseded/cancelled while we read GitHub
  const url = prior
    ? `https://github.com/${row.repo}/issues/${row.issue_number}#issuecomment-${prior.id}`
    : await github.comment(row.repo, row.issue_number, `${marker}\n${postVideoComment(row.video_url, row.video_summary)}`);
  await fencedTriageUpdate(data, triageKey, owner, { status: "posted", posted_url: url, updated_at: at.toISOString() });
  return url;
}

// ── Poller: correlate the author's reply ─────────────────────────────────────────────────────────

/** Pure: the author's first reply AFTER the request, or null. Only the issue author's comments count
 *  (never a bot, never the app's own marked comment). With no recorded author, any non-bot human
 *  comment counts. "After" is by comment id when the request's id is known (ids are monotonic; GitHub
 *  timestamps have only second precision), else by timestamp floored to the second. */
export function findAuthorReply(comments: readonly IssueComment[], author: string | null, sinceIso: string, sinceCommentId: number | null = null): IssueComment | null {
  const sinceMs = Date.parse(sinceIso);
  const since = Number.isFinite(sinceMs) ? Math.floor(sinceMs / 1000) * 1000 : Number.NaN;
  for (const c of comments) {
    if (!c.login || isBotLogin(c.login)) continue;
    if (c.body.includes(TRIAGE_COMMENT_MARKER)) continue;
    if (author && c.login.toLowerCase() !== author.toLowerCase()) continue;
    if (sinceCommentId !== null) {
      if (c.id <= sinceCommentId) continue;
    } else {
      const t = Date.parse(c.createdAt);
      if (!Number.isFinite(t) || (Number.isFinite(since) && t < since)) continue;
    }
    return c;
  }
  return null;
}

/** Whether the run's instance is parked on the author-reply catch RIGHT NOW (its message
 *  subscription open). The reply scan only publishes then: a reply that lands before the BPMN
 *  reaches the wait is kept (the row stays `awaiting_author`) and published on a later pass, and a
 *  reply already correlated (instance moved on) is never re-published. */
async function awaitingReply(engine: EngineClient, processKey: string, runId: string): Promise<boolean> {
  const waits = await engine.searchElementInstanceWaitStates({ processInstanceKey: processKey, waitStateType: "MESSAGE" });
  if (waits.some((w) => w.waitStateType === "MESSAGE" && w.messageName === TRIAGE_REPLY_MESSAGE && (w.correlationKey === undefined || w.correlationKey === runId))) {
    return true;
  }
  // Issue #1247: from engine-wasm 0.22 (Zeebe parity) the token waits ON the event-based gateway,
  // which holds the reply subscription — the `wait-reply` catch is not activated until the message
  // fires, so a wait-state read joined to active elements can miss the park. An active `gw-reply`
  // (0.22+) or `wait-reply` (0.21) element is the same open wait on either engine.
  const active = await engine.searchElementInstances({ processInstanceKey: processKey, state: "ACTIVE" });
  return active.some((e) => TRIAGE_REPLY_WAIT_ELEMENTS.has(e.elementId));
}

/** The element ids that denote "parked on the author-reply wait" across engine versions (#1247):
 *  the event-based gateway (0.22+, Zeebe parity) or its message catch (0.21). */
export const TRIAGE_REPLY_WAIT_ELEMENTS: ReadonlySet<string> = new Set(["gw-reply", "wait-reply"]);

/** The poller pass (issue #1157): for every run parked on the author-reply wait, read the issue's
 *  comments and, when the author replied, publish `triage-author-reply` (correlated by the run's key)
 *  carrying the reply, then flip the row back to `triaging`. Delivery is guarded by ENGINE truth, not
 *  a pre-publish status flip: the pass publishes only while the instance's reply subscription is open
 *  ({@link awaitingReply}), and flips the row only AFTER the publish. So a crash/failure before the
 *  publish leaves the row scannable (retried next pass), a reply posted before the subscription opens
 *  is retained until it does, and a crash between publish and flip never re-publishes (the instance
 *  has left the wait; `fetch` sets `triaging` itself). Reads the DERIVED status, so a cancelled run
 *  is never polled. A failure on one run never stops the pass. The timeout arm is the engine's timer. */
export async function pollTriageReplies(data: DataLayer, engine: EngineClient, github: TriageGithub, at: Date = new Date()): Promise<number> {
  let published = 0;
  for (const row of await triageTracking(data).find({ derived_status: "awaiting_author" })) {
    // Correlate by the per-run id, never the shared issue key: after a cancel + restart a stale
    // subscription of the superseded instance must never receive the new run's reply.
    if (!row.info_requested_at || !row.process_key || !row.run_id) continue;
    try {
      const comments = await github.listComments(row.repo, row.issue_number);
      if (!comments) continue;
      const reply = findAuthorReply(comments, row.issue_author, row.info_requested_at, row.request_comment_id ?? null);
      if (!reply) continue;
      if (!(await awaitingReply(engine, row.process_key, row.run_id))) continue;
      await engine.publishMessage({ name: TRIAGE_REPLY_MESSAGE, correlationKey: row.run_id, variables: { authorReply: reply.body } });
      await data
        .open()
        .exec(
          // Cosmetic flip only (`fetch` sets `triaging` and bumps the reply count itself), guarded on the
          // exact request it answered so it never clobbers a NEWER request the process already posted.
          "UPDATE triage_runs SET status = 'triaging', updated_at = ? WHERE triage_key = ? AND status = 'awaiting_author' AND info_requested_at = ? AND request_comment_id IS ?",
          [at.toISOString(), row.triage_key, row.info_requested_at, row.request_comment_id ?? null],
        );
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

/** The API projection with the run's EFFECTIVE status: an out-of-band terminate (`abandoned`) is
 *  promoted to `cancelled` when an operator cancel was committed for its instance — the one shared
 *  rule (`effectiveTerminalStatus`), so a deliberate cancel never reports as `abandoned`. */
export async function toEffectiveTriageView(data: DataLayer, r: TriageTrackedRow): Promise<TriageView> {
  const view = toTriageView(r);
  if (view.status !== RUN_TERMINAL_STATUS.outOfBandTerminate || !r.process_key) return view;
  const cx = await readRunCancellation(data, r.process_key).catch(() => undefined);
  return { ...view, status: effectiveTerminalStatus(view.status, cx?.cancelled_at, cx?.committed === 1) };
}

/** Pure: the API projection of one triage row. */
export function toTriageView(r: TriageRunRow & { derived_status?: string }): TriageView {
  return {
    triageKey: r.triage_key,
    repo: r.repo,
    issueNumber: r.issue_number,
    issueUrl: r.issue_url,
    title: r.title,
    status: r.derived_status ?? r.status,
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
