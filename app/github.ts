// GitHub review fetch for the review-ready poller (SPEC §10).
//
// Two transports, selected by `NANO_PR_GITHUB_TRANSPORT` (auto | gh | token):
//   • gh    — shell out to the host `gh` CLI. It uses the user's own GitHub login, so the
//             poller reaches every repository the user can reach — including private repos
//             that no PAT is (or can be) issued for. This is the default on a workstation.
//   • token — HTTP `fetch` to api.github.com with `GITHUB_TOKEN`. Used in headless/CI where
//             no interactive `gh` login exists.
//   • auto  — prefer `gh` when the binary is present; otherwise fall back to `token`.
//
// The poller is app-side host glue (main.ts), so host-specific subprocess I/O is allowed here.
// Cross-runtime: runs under Node (`node:child_process`).

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { type AwaitedGate, mergeGateState, missingPostReadyChecks, splitAtReady } from "./draftUntilConverged.ts";
import type { EnqueuePostAttempt } from "./enqueueComment.ts";
import { githubHttpClientEnabled, sharedGithubHttpClient } from "./githubHttpClient.ts";
import { appCanMeetRequirement, GITHUB_PASSING_CONCLUSIONS, requiredGateConclusions } from "./githubRequiredChecks.ts";
import { classifyGithubError, GithubReadError, githubCancelSignal, githubDeadlineMs, githubFetch, githubHttpError, githubHttpErrorFrom, isReadOnlyGhCommand, recordGithubQuota, recordGithubQuotaFromRateLimit, retryAtFromHeaders, retryTransientGithub, scopedReadRetry, type TransientRetryOpts, throwOnGraphqlErrors } from "./githubTransient.ts";
import { attributedSite, ghCommandClass, ghCommandPool, graphqlCostOfText, isRateLimited, recordGithubCall, requireSite, withRateLimitCost } from "./githubUsage.ts";
import { isAmbiguousMergeSignal, isConfirmedMerged, isMergedOnGitHub } from "./mergedTruth.ts";

export { isConfirmedMerged };

// Type-only import (erased at runtime, so no runtime cycle with mergeProtocol.ts, which imports
// `fetchRepoFile` from here): `classifyMergeability` reads a repo's declared required checks to gate
// a merge independently of GitHub branch protection.
import type { FreshHeadRunAction, MergeProtocol } from "./mergeProtocol.ts";
import type { QueueRemovalEvent } from "./mergeQueueRemoval.ts";
import { isTrustedAuthor } from "./operatorFeedback.ts";
import { parsePr } from "./prParse.ts";
import { fetchPrSnapshot, type GraphqlPost, LAST_READY_FIELD, type PrRef, type PrSnapshot, PrSnapshotStore, parseLastReadyAt, type RefreshStats, refreshPrSnapshots } from "./prSnapshot.ts";
import { normalizePrTitle } from "./prTitle.ts";
import { assertRestoreEnded } from "./restoreSwitch.ts";
import { isNitBody, isReviewGuideDeclineBody } from "./reviewGuide.ts";
import { isScopeLimitBody, type ReviewFinding, type ReviewFindingHistory } from "./roundChurn.ts";
import { listingIncomplete, type PrRunJob, type PrWorkflowRun, runsForChecks, selectTrialRuns, type TrialCheck, type TrialMergeResult, trialMergeFromPrRuns } from "./trialMerge.ts";

/** A GitHub pull-request review, narrowed to the fields the poller needs. */
export interface GhReview {
  id: number;
  state: string;
  submitted_at?: string;
  /** The commit SHA the review was submitted against (GitHub's `commit_id`). Used to detect a
   * review that predates the PR's current HEAD — a STALE review whose advisories are about code the
   * head has since moved past (issue #799). Absent on data GitHub did not carry a `commit_id` for. */
  commit_id?: string | null;
  /** The review's author (GitHub's `user`), used to tell Copilot reviews from human ones. */
  user?: { login?: string } | null;
}

export type GithubTransport = "gh" | "token" | "auto";

/** Resolve the configured transport, defaulting to `auto`. */
export function githubTransport(): GithubTransport {
  const t = (process.env.NANO_PR_GITHUB_TRANSPORT ?? "auto").trim().toLowerCase();
  return t === "gh" || t === "token" ? t : "auto";
}

/** Run the host `gh` CLI with the given args (no shell — args are passed as a vector, so a
 * `repo`/`number` from the datastore cannot inject a command). Resolves stdout, rejects on a
 * non-zero exit with stderr as the message. Exported so sibling host-glue modules (e.g.
 * app/issuePrLink.ts) ride the ONE gh transport instead of re-deriving it. */
export async function runGh(args: string[], opts: GhCallOpts): Promise<string> {
  // A read-only gh verb is retried on a transient failure inside a worker's read-retry scope (#1633).
  // An explicit `timeoutMs` bounds the whole invocation (all attempts + backoff), not each attempt.
  return await scopedReadRetry(isReadOnlyGhCommand(args), (left) => runGhOnce(args, left === undefined ? opts : { ...opts, timeoutMs: left }), undefined, opts?.signal, opts?.timeoutMs);
}

async function runGhOnce(args: string[], opts: GhCallOpts): Promise<string> {
  const site = requireSite(opts?.site);
  const { execFile } = await import("node:child_process");
  const started = Date.now();
  return await new Promise<string>((resolve, reject) => {
    execFile(
      "gh",
      args,
      // `timeout` (0 = none) kills a hung `gh` so a bounded caller's deadline is actually enforced.
      // `signal` (issue #1246) kills the child when a bounded caller abandons the read.
      { maxBuffer: 16 * 1024 * 1024, timeout: githubDeadlineMs(opts.timeoutMs), signal: githubCancelSignal(opts.signal) },
      (err, stdout, stderr) => {
        recordGhCall(site, args, err ? 1 : 0, String(stdout ?? ""), String(stderr ?? ""), started);
        // A GithubReadError carries the timeout signal (issue #1183) so the shared classifier can
        // tell a killed/hung gh (transient) from a permanent failure.
        if (err) {
          const killed = "killed" in err && err.killed === true;
          reject(new GithubReadError(String(stderr || "").trim() || err.message, { timedOut: killed }));
        }
        else resolve(String(stdout));
      },
    );
  });
}

/** Options every `gh` transport call takes: the REQUIRED call-site label (issue #1345 — no default, so
 * a new reader cannot go unattributed) and an optional kill timeout. */
export interface GhCallOpts {
  readonly site: string;
  readonly timeoutMs?: number;
  /** Kills the child when a bounded caller abandons the read (issue #1246). */
  readonly signal?: AbortSignal;
}

/** Record one `gh` call for quota attribution (issue #1345). The cost comes from a GraphQL response's
 * `rateLimit { cost }` when nwf selected it; `gh` hides headers, so every other call is uncosted. */
function recordGhCall(site: string, args: readonly string[], exitCode: number, stdout: string, stderr: string, started: number): void {
  const command = ghCommandClass(args);
  const restPath = command === "api rest" ? args.slice(1).find((a) => !a.startsWith("-")) : undefined;
  recordGithubCall({
    ts: new Date(started).toISOString(),
    site: attributedSite(site),
    pool: ghCommandPool(command),
    transport: "gh",
    status: exitCode,
    rateLimited: exitCode !== 0 && isRateLimited(null, stderr),
    // `GET /rate_limit` is free.
    cost: restPath === "rate_limit" ? 0 : command === "api graphql" ? ghGraphqlCost(args, stdout) : null,
    durationMs: Date.now() - started,
  });
}

/** The GraphQL cost in a `gh api graphql` stdout. An `-i`/`--include` call prefixes the body with the
 * HTTP status line + headers, which are stripped first so the body's `rateLimit.cost` still parses. */
export function ghGraphqlCost(args: readonly string[], stdout: string): number | null {
  const included = args.some((a) => a === "-i" || a === "--include");
  return graphqlCostOfText(included ? parseGhIncludeOutput(stdout).body : stdout);
}

/** The fetch `signal` for a bounded read: a timeout, a caller's abort, both (`AbortSignal.any`), or none. */
function fetchSignal(timeoutMs: number, signal?: AbortSignal): { signal?: AbortSignal } {
  const parts = [...(timeoutMs > 0 ? [AbortSignal.timeout(timeoutMs)] : []), ...(signal ? [signal] : [])];
  if (parts.length === 0) return {};
  return { signal: parts.length === 1 ? parts[0] : AbortSignal.any(parts) };
}

/** Run gh keeping BOTH streams on failure (an `api -i` call prints the response headers to stdout). */
async function runGhIncluding(args: string[], opts: GhCallOpts): Promise<{ ok: boolean; stdout: string; stderr: string; timedOut: boolean }> {
  return await scopedReadRetry(
    isReadOnlyGhCommand(args),
    (left) => runGhIncludingOnce(args, left === undefined ? opts : { ...opts, timeoutMs: left }),
    (r) => (r.ok ? null : new GithubReadError(r.stderr, { timedOut: r.timedOut })),
    opts?.signal,
    opts?.timeoutMs,
  );
}

async function runGhIncludingOnce(args: string[], opts: GhCallOpts): Promise<{ ok: boolean; stdout: string; stderr: string; timedOut: boolean }> {
  const site = requireSite(opts?.site);
  const timeoutMs = githubDeadlineMs(opts.timeoutMs);
  const { execFile } = await import("node:child_process");
  const started = Date.now();
  return await new Promise((resolve) => {
    execFile("gh", args, { maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs, signal: githubCancelSignal(opts.signal) }, (err, stdout, stderr) => {
      recordGhCall(site, args, err ? 1 : 0, String(stdout ?? ""), String(stderr ?? ""), started);
      // Carry the kill signal (a deadline hit) so ghIncludeError classifies it as a transient timeout.
      const timedOut = err !== null && "killed" in err && err.killed === true;
      resolve({ ok: !err, stdout: String(stdout ?? ""), stderr: String(stderr || (err ? err.message : "")), timedOut });
    });
  });
}

/** Split `gh api -i` output into the HTTP status, response headers and body. */
export function parseGhIncludeOutput(out: string): { status: number | null; headers: Map<string, string>; body: string } {
  const headers = new Map<string, string>();
  const norm = out.replace(/\r\n/g, "\n");
  const m = /^HTTP\/[\d.]+\s+(\d{3})[^\n]*\n/.exec(norm);
  if (!m) return { status: null, headers, body: out };
  const rest = norm.slice(m[0].length);
  const end = rest.indexOf("\n\n");
  const head = end === -1 ? rest : rest.slice(0, end);
  for (const line of head.split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) headers.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim());
  }
  return { status: Number(m[1]), headers, body: end === -1 ? "" : rest.slice(end + 2) };
}

/** The structured error for a failed `gh api -i` call: status + Retry-After/rate-limit headers. */
export function ghIncludeError(stdout: string, stderr: string, now: Date = new Date(), timedOut = false): GithubReadError {
  const { status, headers } = parseGhIncludeOutput(stdout);
  const bag = { get: (k: string) => headers.get(k.toLowerCase()) ?? null };
  const remRaw = bag.get("x-ratelimit-remaining");
  const rem = remRaw === null || remRaw.trim() === "" ? null : Number(remRaw);
  return new GithubReadError(stderr.trim() || (status !== null ? `HTTP ${status}` : "gh api failed"), {
    status,
    retryAt: retryAtFromHeaders(bag, now),
    rateLimitRemaining: rem !== null && Number.isFinite(rem) ? rem : null,
    timedOut,
  });
}

/** The minimum host `gh` version nwf needs: `gh api --paginate --slurp` first shipped in 2.48 (issue
 * #1123). An older `gh` fails every paged read with `unknown flag: --slurp`. */
export const GH_MIN_VERSION = "2.48.0";

/** Parse the `gh version X.Y.Z` banner from `gh --version` into `[major, minor, patch]`, or `null`. */
export function parseGhVersion(out: string): [number, number, number] | null {
  const m = /gh version (\d+)\.(\d+)\.(\d+)/.exec(out);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Whether `v` is at least {@link GH_MIN_VERSION}. */
export function ghVersionSatisfies(v: [number, number, number]): boolean {
  const min = GH_MIN_VERSION.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (v[i] !== min[i]) return v[i] > (min[i] ?? 0);
  }
  return true;
}

/** Result of probing the host `gh`: usable, or why not (missing / too old / unparseable version). */
export interface GhProbe {
  usable: boolean;
  version: string | null;
  /** Operator-facing reason when present-but-unusable; `null` when usable or simply absent. */
  problem: string | null;
}

let ghProbe: Promise<GhProbe> | undefined;
/** Probe the host `gh` CLI once per process: present AND at least {@link GH_MIN_VERSION}. */
export function probeGh(): Promise<GhProbe> {
  if (!ghProbe) {
    ghProbe = runGh(["--version"], { site: "github.probe-gh" }).then(
      (out): GhProbe => {
        const v = parseGhVersion(out);
        if (v === null) {
          return { usable: false, version: null, problem: `could not parse the host gh version from \`gh --version\` (nwf needs gh >= ${GH_MIN_VERSION})` };
        }
        const version = v.join(".");
        if (!ghVersionSatisfies(v)) {
          return {
            usable: false,
            version,
            problem: `host gh ${version} is too old: nwf needs gh >= ${GH_MIN_VERSION} (for \`gh api --paginate --slurp\`). Upgrade gh (https://cli.github.com) or set GITHUB_TOKEN with NANO_PR_GITHUB_TRANSPORT=token.`,
          };
        }
        return { usable: true, version, problem: null };
      },
      (): GhProbe => ({ usable: false, version: null, problem: null }),
    );
  }
  return ghProbe;
}

/** Test seam: forget the memoized gh probe so a test can re-probe against a stubbed `gh`. */
export function resetGhProbeForTests(): void {
  ghProbe = undefined;
}

/** Whether the host `gh` CLI is present AND new enough (memoized). `auto` never selects a too-old gh. */
function isGhAvailable(): Promise<boolean> {
  return probeGh().then((p) => p.usable);
}

/** Startup check (issue #1123): report a present-but-unusable gh LOUDLY so an operator sees the real
 * cause, and which transport `auto` falls back to. Returns the error line logged, or `null` when fine. */
export async function checkGhTransportAtStartup(log: (msg: string) => void): Promise<string | null> {
  const msg = await describeGhTransportProblem();
  if (msg !== null) log(msg);
  return msg;
}

/** The ONE operator-facing description of a present-but-unusable gh (and what `auto` falls back
 * to), or `null` when the transport is fine. Shared by the startup log and the converge gate's
 * unverifiable-read escalation so a null (no-transport) read names the real cause (issue #1123). */
export async function describeGhTransportProblem(): Promise<string | null> {
  const mode = githubTransport();
  if (mode === "token") return null;
  const p = await probeGh();
  if (!p.problem) return null;
  const fallback =
    mode === "gh"
      ? "NANO_PR_GITHUB_TRANSPORT=gh forces it anyway — every paged GitHub read (and so every converge gate) will fail"
      : (process.env.GITHUB_TOKEN ?? "")
        ? "falling back to the token transport (GITHUB_TOKEN)"
        : "no GITHUB_TOKEN is set, so GitHub reads are DISABLED until gh is upgraded or a token is provided";
  return `GitHub transport problem: ${p.problem} — ${fallback}.`;
}

/** Fetch the reviews for one PR via the configured transport. Throws on transport failure so
 * the caller can log-and-continue; returns `null` when no transport is usable (idle). Pages the
 * FULL (oldest→newest) reviews list — the poller picks the newest fresh review by id, so reading
 * only the first `per_page=100` page would, on a >100-review convergence loop, surface the OLDEST
 * 100 and miss the genuinely newest review (repeatedly nudging while a current-head review sits on a
 * later page, or classifying an old review as stale). This mirrors {@link fetchLatestCopilotReview}'s
 * paging so both readers agree on which review is newest. */
export async function fetchPrReviews(
  repo: string,
  number: number | string,
  token: string,
): Promise<GhReview[] | null> {
  const mode = githubTransport();
  const useGh = mode === "gh" || (mode === "auto" && (await isGhAvailable()));
  const path = `repos/${repo}/pulls/${number}/reviews?per_page=100`;
  if (useGh) {
    // `--paginate --slurp` walks EVERY page of the (oldest→newest) reviews array, so a >100-review
    // convergence loop still surfaces the genuinely newest review rather than the oldest 100. Plain
    // `--paginate` concatenates one JSON array PER PAGE (multiple documents) which `JSON.parse`
    // cannot read; `--slurp` wraps the pages in an outer array we flatten one level (mirrors
    // {@link githubReleasesCommand}/{@link parseReleases}).
    const out = await runGh([
      "api", "--paginate", "--slurp", path, "-H", "Accept: application/vnd.github+json",
    ], { site: "github.fetch-pr-reviews" });
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    return (JSON.parse(out) as GhReview[][]).flat();
  }
  if (!token) return null; // token mode with no token → poller idles
  // Page the token transport the same way; 20×100 reviews is far past any real convergence loop, and
  // a genuinely deeper history we can't reach is unverifiable → fail CLOSED (throw) rather than
  // return a partial list the poller would treat as complete (selecting an older review, re-nudging).
  const reviews: GhReview[] = [];
  const MAX_PAGES = 20;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await githubFetch(`https://api.github.com/${path}&page=${page}`, { site: "github.fetch-pr-reviews",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    });
    if (!r.ok) throw await githubHttpErrorFrom(r);
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const batch = (await r.json()) as GhReview[];
    reviews.push(...batch);
    // A short final page means we've read every review — the list is complete.
    if (batch.length < 100) return reviews;
    // A full page on the last allowed page is only truncated if GitHub says there's more; trust the
    // `Link` header's `rel="next"` (mirrors {@link fetchPrFiles}) so an exact multiple of 100 isn't a
    // false positive, and throw when the cap genuinely truncates rather than under-reading history.
    if (page === MAX_PAGES && /<[^>]*>;\s*rel="next"/.test(r.headers.get("link") ?? "")) {
      throw new Error(
        `github pr reviews truncated: ${repo}#${number} exceeds ${MAX_PAGES * 100}-review paging cap`,
      );
    }
  }
  return reviews;
}

/** Read a PR's inline review-comment history for the churn detector (issue #1869): every review
 * comment (resolved and outdated threads included — the REST list returns them all) projected to
 * {@link ReviewFindingHistory}, plus the PR author. `null` when no transport is usable; THROWS on a
 * transport failure or a history past the paging cap. The caller fails OPEN on both. */
export async function fetchReviewFindingHistory(
  repo: string,
  number: number | string,
  token: string,
): Promise<ReviewFindingHistory | null> {
  const mode = githubTransport();
  const viaGh = mode === "gh" || (mode === "auto" && (await isGhAvailable()));
  const prPath = `repos/${repo}/pulls/${number}`;
  const path = `${prPath}/comments?per_page=100`;
  let author: unknown;
  let raw: unknown[] = [];
  if (viaGh) {
    const pr: unknown = JSON.parse(await runGh(["api", prPath], { site: "github.fetch-review-findings" }));
    author = isRecord(pr) && isRecord(pr.user) ? pr.user.login : null;
    const out = await runGh(["api", "--paginate", "--slurp", path], { site: "github.fetch-review-findings" });
    const pages: unknown = JSON.parse(out);
    if (!Array.isArray(pages)) throw new GithubReadError(`github review comments malformed: ${repo}#${number}`);
    for (const page of pages) if (Array.isArray(page)) raw.push(...page);
  } else {
    if (!token) return null;
    const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" };
    const pr = await githubFetch(`https://api.github.com/${prPath}`, { site: "github.fetch-review-findings", headers });
    if (!pr.ok) throw await githubHttpErrorFrom(pr);
    const prJson: unknown = await pr.json();
    author = isRecord(prJson) && isRecord(prJson.user) ? prJson.user.login : null;
    const MAX_PAGES = 20;
    raw = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const r = await githubFetch(`https://api.github.com/${path}&page=${page}`, { site: "github.fetch-review-findings", headers });
      if (!r.ok) throw await githubHttpErrorFrom(r);
      const batch: unknown = await r.json();
      if (!Array.isArray(batch)) throw new GithubReadError(`github review comments malformed: ${repo}#${number}`);
      raw.push(...batch);
      if (batch.length < 100) break;
      if (page === MAX_PAGES && /<[^>]*>;\s*rel="next"/.test(r.headers.get("link") ?? "")) {
        throw new Error(`github review comments truncated: ${repo}#${number} exceeds ${MAX_PAGES * 100}-comment paging cap`);
      }
    }
  }
  return { prAuthor: typeof author === "string" ? author : null, comments: raw.map(toReviewFinding) };
}

/** Project one REST pull-request review comment to a {@link ReviewFinding}. Pure. */
export function toReviewFinding(c: unknown): ReviewFinding {
  if (!isRecord(c)) return { path: null, commit: null, createdAt: null, author: null, isReply: false };
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
  return {
    path: str(c.path),
    commit: str(c.original_commit_id) ?? str(c.commit_id),
    createdAt: str(c.created_at),
    author: isRecord(c.user) ? str(c.user.login) : null,
    isReply: c.in_reply_to_id !== undefined && c.in_reply_to_id !== null,
    isAck: isAckBody(str(c.body) ?? ""),
    id: typeof c.id === "number" ? c.id : null,
    inReplyTo: typeof c.in_reply_to_id === "number" ? c.in_reply_to_id : null,
    // Only a trusted human account (the operator, under whose login the agent posts) can decline a
    // finding as out of scope — an arbitrary participant's marker must not suppress the churn guard.
    scopeLimit: isScopeLimitBody(str(c.body)) && isTrustedAuthor(str(c.author_association), isRecord(c.user) ? str(c.user.login) : null),
    // Issue #1948: a guide-cap decline is likewise only honoured from a trusted account.
    guideDecline: isReviewGuideDeclineBody(str(c.body)) && isTrustedAuthor(str(c.author_association), isRecord(c.user) ? str(c.user.login) : null),
    nit: isNitBody(str(c.body)),
  };
}

// ── Review-comment convergence gate (don't converge with unaddressed comments) ──────────────
//
// A PR must not be declared converged while Copilot still has unaddressed review comments. Two
// kinds must be gated:
//   • unresolved review THREADS — deterministic (GraphQL `isResolved`).
//   • SUPPRESSED / low-confidence advisories — Copilot folds these into the review BODY under a
//     "Suppressed comments (N)" block; they are NOT threads, cannot be resolved, and are re-listed
//     every round. To make "acknowledged" trackable, the review-round agent must post a RESOLVED
//     review thread carrying a `nano-ack:` marker for each advisory it applies or declines. The gate
//     then treats an advisory as addressed iff a resolved thread carries a matching ack marker.
//
// The ack key must be LINE-STABLE. Keying it on `path:line` (issue #787) livelocks a DECLINED
// advisory: Copilot re-emits a declined advisory every round, but any unrelated edit in the PR
// shifts its line, so Copilot re-anchors it to a new line. A prior-round `nano-ack: path:OLD` no
// longer matches the re-emitted `path:NEW`, the gate sees a freshly "unacknowledged" advisory, and
// escalates to a human every round. The fix keys acknowledgement on a line-independent identity —
// `<path>#<fingerprint>` of the advisory's PROSE — so a drifted line still matches. The resolved
// ack thread is itself the durable store: its marker text survives across rounds regardless of the
// line, so a decline stays acknowledged without the agent re-acking each round. The new marker is
// `nano-ack: <path> :: <verbatim advisory text>`. This line-stable prose key is the SOLE ack
// identity. A bare `nano-ack: <path>:<line>` form is NOT honoured: keyed only on `path:line`, it is
// blind to the advisory's prose, so a resolved legacy ack for advisory A at a line would silently
// acknowledge a genuinely NEW advisory B re-emitted at that same line — a false-OPEN this gate exists
// to prevent. (Issue #787 introduces the ack mechanism itself in this change, so there is no pre-#787
// legacy-ack corpus to protect by honouring the prose-blind form.)

/** One PR review thread, narrowed to what the convergence gate needs. */
export interface ReviewThread {
  /** The thread's GraphQL node id (issue #1629: needed to `resolveReviewThread`). Optional — absent on
   * fixtures/reads that don't carry it, which makes the thread un-resolvable by the app (left as-is). */
  id?: string;
  isResolved: boolean;
  path: string | null;
  bodies: string[];
  /** The ROOT comment's author login / `authorAssociation` (issue #985: a trusted human's thread is
   * operator feedback, routed to the round agent rather than straight to a human). Optional — absent
   * on reads/fixtures that don't carry it, which classifies the thread as non-operator (unchanged). */
  rootLogin?: string | null;
  rootAssociation?: string | null;
  /** The LAST comment's author login / `authorAssociation` (issue #1629: the app only auto-resolves a
   * thread whose closing reply came from a trusted author — the attribution marker alone is editable,
   * spoofable comment text). Optional — absent ⇒ untrusted (fail closed). */
  lastLogin?: string | null;
  lastAssociation?: string | null;
  /** Every comment's REST `databaseId` (issue #1018: links a review-summary finding's
   * `#discussion_r<id>` anchor to its live thread). Decimal STRINGS sourced from GraphQL
   * `fullDatabaseId` (a BigInt scalar) so ids above 2^31-1 — which the deprecated `Int` `databaseId`
   * cannot represent — still match. Optional — absent on fixtures that don't carry it. */
  commentIds?: string[];
  /** True when GitHub reported MORE comments than this read fetched (`comments.pageInfo.hasNextPage`)
   * — `bodies` is then incomplete, so any classification that needs every reply must fail closed. */
  commentsTruncated?: boolean;
}

/** A suppressed / low-confidence Copilot advisory parsed out of a review body. Its `key` is the
 * line-stable identity (survives a line drift); `label` is the human-facing locator shown in block
 * reasons.
 *
 * Two source formats populate this shape, so the per-field shapes below vary by variant:
 * - LEGACY "Suppressed comments" block (`parseLegacySuppressedBlock`): a `**path:line**` header
 *   with real `line` (> 0), `text` is the first non-empty prose line after the header, and `label`
 *   is `path:line`.
 * - `ccr-overview-v2` file-table findings (`parseOverviewV2TableFindings`, issue #835): `text` is a
 *   finding clause from the table's notes column (no header, no source line), so `line` is the
 *   sentinel `0` and `label` is `<path> (review overview)` rather than `path:line`.
 *
 * Consumers must therefore treat `line === 0` as "not line-addressable" (an overview finding), NOT
 * as a real line, and must not assume `label` is always `path:line`. */
export interface SuppressedAdvisory {
  path: string;
  /** Source line of the advisory. Real (> 0) for a legacy `**path:line**` header; the sentinel `0`
   * for a `ccr-overview-v2` table finding, which carries no source line and is not line-addressable. */
  line: number;
  /** The advisory prose: the first non-empty line after the header (legacy block) or a finding
   * clause from the overview table's notes column (`ccr-overview-v2`). Used for the stable fingerprint. */
  text: string;
  /** Line-stable identity: `<path>#<fingerprint>` of the normalized prose. Survives line drift. */
  key: string;
  /** Human-facing label for block-reason messages: `path:line` for a legacy advisory, or
   * `<path> (review overview)` for a line-less `ccr-overview-v2` table finding. */
  label: string;
}

/** Any `nano-ack:` marker — captures the rest of the marker's line (path + optional `:: text`). */
const ACK_MARKER = /nano-ack:\s*([^\n\r]+)/gi;
/** The ONLY honoured ack form: line-stable `<path> :: <advisory text>`. The delimiter is ` :: ` with
 * REQUIRED surrounding whitespace (matching the canonical marker the agent authors), so a bare `::`
 * inside a valid GitHub path (e.g. `src/a::b.ts`) is NOT mistaken for the separator — the path group
 * parses non-greedily up to the first *whitespace-delimited* ` :: `, so a path containing spaces
 * (e.g. `docs/my file.md`) is still honoured. A bare `<path>:<line>` marker is intentionally not
 * parsed: keyed only on `path:line`, it is blind to the advisory prose and would false-OPEN a new
 * advisory re-emitted at a previously-acked line. */
const NEW_ACK = /^(.+?)\s+::\s+(.+)$/s;

/** Normalize advisory prose to a line-/format-independent form before fingerprinting: strip a
 * leading markdown bullet, NFC-normalize, lowercase, and collapse runs of WHITESPACE to a single
 * space. Punctuation is PRESERVED, NOT collapsed: the prompt requires the agent to copy the
 * advisory's first line VERBATIM, so whitespace/case tolerance is all that is needed to absorb
 * trivial markdown/whitespace reflow. Collapsing every non-word run into a space (as an earlier
 * revision did) instead ALIASES genuinely-distinct advisories whose prose differs only by
 * punctuation-vs-space — e.g. `Use foo() here` vs `Use foo here`, or `foo/bar` vs `foo bar` — so a
 * resolved ack for advisory A would silently acknowledge a DIFFERENT advisory B that normalizes to
 * the same key: a false-OPEN this gate exists to prevent. Preserving punctuation errs toward a
 * stricter match, which is fail-CLOSED: a benign punctuation mismatch merely re-escalates to a
 * human, and never converges an unacknowledged advisory.
 *
 * NFC — canonical composition — is used deliberately in preference to NFKC. NFKC additionally folds
 * COMPATIBILITY variants (full-width `！` → ASCII `!`, ligatures, super/subscripts, …), which would
 * ALIAS genuinely-distinct advisories such as `Use foo！` and `Use foo!` to one key — the very
 * false-OPEN this fingerprint exists to prevent, and a contradiction with "punctuation is
 * preserved". NFC only unifies sequences that are canonically equivalent (visually and semantically
 * identical, e.g. a precomposed `é` vs `e`+combining-acute), so verbatim copies still match while
 * distinct compatibility forms stay distinct (fail-CLOSED). Unicode letters/digits are preserved
 * rather than stripped, so non-ASCII-only prose still yields a non-empty, distinct key.
 *
 * The leading-bullet strip keeps the ADVISORY side (Copilot renders suppressed prose as `* …`, which
 * `parseSuppressedAdvisories` also strips for display) and the ACK side SYMMETRIC: the prompt tells
 * the agent to copy the advisory's first line verbatim, so an ack marker legitimately carries the
 * `* ` bullet — without stripping it here the ack key would differ from the advisory key and the
 * gate would never converge (fail-CLOSED livelock). Applying it in this shared canonicaliser is the
 * SINGLE source of truth for both sides.
 *
 * The bullet marker REQUIRES trailing whitespace (`[-*]\s+`): a genuine markdown bullet is always
 * `- ` / `* ` followed by a space, so `-foo` / `*foo` (leading punctuation, no separator) is NOT a
 * bullet and its leading char is PRESERVED. A greedy `\s*` there would strip the `-`/`*` off such
 * prose too, collapsing distinct first lines like `-foo` and `foo` to one key — a false-ACK
 * (false-OPEN) where acking one silently satisfies the other. */
function normalizeAdvisoryText(text: string): string {
  return text
    .normalize("NFC")
    .replace(/^\s*[-*]\s+/u, "")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
}

/** COLLISION-RESISTANT fingerprint of a string → 32-hex-char (128-bit) digest, the leading half of
 * a SHA-256 hash. Deterministic and dependency-free (Node's built-in `node:crypto`, no npm dep).
 *
 * The gate treats an advisory whose key `<path>#<fingerprint>` matches a resolved ack as addressed,
 * so a *collision* would let a NEWER, unacknowledged advisory on the same path pass without its own
 * ack — a false-OPEN that violates the gate's no-false-open guarantee. The former 32-bit FNV-1a
 * digest was cheap to collide (birthday bound ~2^16); a 128-bit SHA-256 slice makes an accidental
 * collision (~2^-64 for realistic advisory counts) infeasible. The digest is INTERNAL to the key —
 * it never appears in a human-authored `nano-ack:` marker (those carry the verbatim prose, which is
 * re-fingerprinted at read time), so widening it neither lengthens any marker nor breaks a
 * previously-issued one: both the advisory side and the ack side recompute with this same function. */
function fingerprint(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex").slice(0, 32);
}

/** The line-stable acknowledgement key for an advisory: `<path>#<fingerprint(normalized prose)>`.
 * Exported so the review-round agent's contract and tests share one canonical implementation. */
export function advisoryStableKey(path: string, text: string): string {
  return `${path.trim()}#${fingerprint(normalizeAdvisoryText(text))}`;
}

/** The line-stable fingerprint of a convergence escalation QUESTION (issue #806): the SAME canonical
 * `normalizeAdvisoryText` + `fingerprint` digest advisory acks key on, applied to the escalation's
 * question text. Reuses the ONE normaliser/fingerprint pair (no second implementation) so a durable
 * wait-answer adjudication keyed by `(prKey, questionFingerprint)` is byte/semantic-stable the exact
 * disciplined way an advisory ack is — only a semantically-identical, already-answered question is
 * suppressed; a materially different question keys differently and still escalates. */
export function questionFingerprint(text: string): string {
  return fingerprint(normalizeAdvisoryText(text));
}

/** Parse Copilot's suppressed / low-confidence advisories out of a review body, supporting BOTH
 * formats Copilot emits:
 *
 * 1. The legacy `<summary>Suppressed comments (N)</summary>` block — each advisory is a bold
 *    `**path:line**` header followed by the advisory prose (`parseLegacySuppressedBlock`).
 * 2. The newer `ccr-overview-v2` review body (issue #835), which has NO "Suppressed comments"
 *    block — findings appear only as clauses in the "What changed" file table's notes column,
 *    each ending `(<severity>, N vote[s])` (`parseOverviewV2TableFindings`).
 *
 * Returns de-duplicated advisories from both formats (empty when neither is present). */
export function parseSuppressedAdvisories(reviewBody: string | null | undefined): SuppressedAdvisory[] {
  const body = reviewBody ?? "";
  const out: SuppressedAdvisory[] = [];
  const seen = new Set<string>();
  for (const a of [...parseLegacySuppressedBlock(body), ...parseOverviewV2TableFindings(body)]) {
    if (seen.has(a.key)) continue;
    seen.add(a.key);
    out.push(a);
  }
  return out;
}

/** ONE verdict-line shape shared by every verdict detector (heading marks, optional 🟡/🔵 emoji,
 * optional bold) so the open-finding gate and the excerpt can never disagree on a variant. */
const verdictLineRe = (verdict: string): RegExp =>
  new RegExp(`^[ \\t]*(?:#{1,6}[ \\t]*)?(?:(?:🟡|🔵)[ \\t]*)?(?:\\*\\*)?(?:${verdict})\\b`, "imu");
const CHANGES_RECOMMENDED_RE = verdictLineRe("changes recommended");
const NEEDS_CLOSER_LOOK_RE = verdictLineRe("needs a closer look");
const VERDICT_LINE_RE = verdictLineRe("changes recommended|needs a closer look");

/** The reviewer's overall VERDICT text (issue #1032), quoted verbatim so a convergence escalation can
 * show the human the concern a thread-only picture hides: the first "Changes recommended" / "Needs a
 * closer look" verdict line plus the paragraph that follows it, whitespace-collapsed and capped at
 * `max` chars. `""` when the body carries no such verdict. Pure; unit-tested. */
export function reviewVerdictExcerpt(reviewBody: string | null | undefined, max = 600): string {
  const lines = (reviewBody ?? "").split(/\r?\n/);
  const start = lines.findIndex((l) => VERDICT_LINE_RE.test(l));
  if (start < 0) return "";
  const parts = [lines[start]];
  let i = start + 1;
  while (i < lines.length && lines[i].trim() === "") i++;
  for (; i < lines.length && lines[i].trim() !== "" && !/^\s*(?:#{1,6}\s|<)/.test(lines[i]); i++) parts.push(lines[i]);
  const text = parts
    .join(" ")
    .replace(/^[\s#]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}


/** Read the reviewer VERDICT out of a Copilot review body (issue #923 §2): does the review's own
 * summary report OPEN, actionable findings? Convergence requires a head-current verdict that is
 * CLEAN — a review whose body says findings are still open must block the same way an unresolved
 * thread does, even when every inline thread happens to be resolved (a review can carry findings
 * with no unresolved threads at all: the nano-bpm#1443 review raised 7 findings as a summary-only
 * "Changes recommended").
 *
 * Recognised open-finding signals (each returns a short human label for the block reason):
 *   • "Changes recommended" — Copilot's 🟡 verdict line (vs. the ✅ clean verdict);
 *   • "N open issue(s)"    — the summary count Copilot emits when findings remain;
 *   • a ccr-overview-v2 `<summary>…Open (N)…</summary>` section (issue #835's format) with N ≥ 1.
 * A body carrying NONE of these reports no open findings (empty array) — including the empty body
 * of a comment-only review. Pure; unit-tested. */
export function parseReviewOpenFindings(reviewBody: string | null | undefined): string[] {
  const body = reviewBody ?? "";
  if (body.trim() === "") return [];
  const out: string[] = [];
  // Only VERDICT lines and dedicated finding-count <summary> sections count — never descriptive
  // prose (a clean review's file table may legitimately say `Recognizes "Changes recommended"`).
  // A verdict line STARTS with the verdict (`### 🟡 Changes recommended`, `🟡 Changes recommended`).
  if (CHANGES_RECOMMENDED_RE.test(body)) out.push("changes recommended");
  // 🔵 "Needs a closer look" (issue #1032): the reviewer could not clear the change and asks for a
  // human assessment IN THE SUMMARY (often alongside "No open issues" and zero threads). It is a
  // non-clean verdict — never converge on it silently.
  if (NEEDS_CLOSER_LOOK_RE.test(body)) out.push("needs a closer look");
  // Each <summary> match is bounded by its own closing tag ([^<]* cannot cross `</summary>`).
  for (const m of body.matchAll(/<summary>(?:<strong>)?\s*(\d+)\s+open\s+issues?\s*(?:<\/strong>)?\s*<\/summary>/gi)) {
    if (Number(m[1]) > 0) out.push(`${m[1]} open issue${m[1] === "1" ? "" : "s"}`);
  }
  for (const m of body.matchAll(/<summary>(?:<strong>)?\s*Open\s*\((\d+)\)\s*(?:<\/strong>)?\s*<\/summary>/gi)) {
    if (Number(m[1]) > 0) out.push(`${m[1]} open finding${m[1] === "1" ? "" : "s"}`);
  }
  return out;
}

/** Reconcile a head-current review's summary-level open findings (`parseReviewOpenFindings`) with
 * LIVE thread resolution (issue #1018). Copilot's summary is frozen at review time, so after the
 * agent reply-and-resolves every finding the unchanged body still says "Changes recommended" /
 * "N open issues". A count section is RECONCILED only when it lists exactly N items, EVERY item links
 * to an inline thread (`#discussion_r<id>`), and every linked thread is resolved. The verdict line
 * ("changes recommended") is dropped only when at least one count section exists and all count
 * sections reconciled. Anything else — a summary-only finding with no thread link, a count/list
 * mismatch, an unknown or unresolved thread, ANY unresolved live thread (even one the summary does
 * not link), a nested details/summary section inside a count section, a verdict with no itemised section — stays blocking
 * (fail-CLOSED, preserving the #923 summary-only-finding safeguard). Pure; unit-tested. */
export function reconcileReviewOpenFindings(
  reviewBody: string | null | undefined,
  threads: readonly ReviewThread[],
): string[] {
  const findings = parseReviewOpenFindings(reviewBody);
  if (findings.length === 0) return findings;
  // "Needs a closer look" (#1032) is a summary-level request for human assessment with no thread to
  // resolve — live thread resolution can never clear it.
  if (findings.includes("needs a closer look")) return findings;
  // FAIL CLOSED on ANY unresolved live thread (issue #1018 review): a thread opened AFTER the frozen
  // summary (absent from it) must never be masked by clearing the summary's own resolved links.
  if (threads.some((t) => !t.isResolved)) return findings;
  const body = reviewBody ?? "";
  const resolvedIds = new Set<string>();
  for (const t of threads) if (t.isResolved) for (const id of t.commentIds ?? []) resolvedIds.add(id);
  const sectionRe =
    /<summary>(?:<strong>)?\s*(?:(\d+)\s+open\s+issues?|Open\s*\((\d+)\))\s*(?:<\/strong>)?\s*<\/summary>([\s\S]*?)(?:<\/details>|$)/gi;
  let sections = 0;
  let allReconciled = true;
  for (const m of body.matchAll(sectionRe)) {
    const n = Number(m[1] ?? m[2]);
    if (!(n > 0)) continue;
    sections++;
    // A nested <details>/<summary> inside the section could hide further (unlinked) findings that the
    // lazy match swallowed up to the FIRST </details> — fail closed rather than reconcile it away.
    if (/<details\b|<summary\b/i.test(m[3])) {
      allReconciled = false;
      continue;
    }
    const items = m[3].split(/\r?\n/).filter((l) => /^\s*[-*]\s+\S/.test(l));
    const ok =
      items.length === n &&
      items.every((l) => {
        const ids = discussionLinkIds(l);
        return ids.length > 0 && ids.every((id) => resolvedIds.has(id));
      });
    if (!ok) allReconciled = false;
  }
  if (sections === 0 || !allReconciled) return findings;
  return [];
}

/** True iff a head-current review's open-finding summary is FULLY accounted for by known live
 * threads (issue #1701): no "needs a closer look", at least one count section, every section lists
 * exactly N items, and every item links only to threads that exist (resolved OR not). Such a summary
 * adds nothing beyond its threads, so the threads' own routing (routine remediation vs escalation)
 * decides — the open threads still block. A summary-only / unknown / mismatched finding → false
 * (fail closed, keeps the #923 safeguard). Pure; unit-tested. */
export function isSummaryThreadBacked(reviewBody: string | null | undefined, threads: readonly ReviewThread[]): boolean {
  const findings = parseReviewOpenFindings(reviewBody);
  if (findings.length === 0 || findings.includes("needs a closer look")) return false;
  const body = reviewBody ?? "";
  const knownIds = new Set<string>();
  for (const t of threads) for (const id of t.commentIds ?? []) knownIds.add(id);
  const sectionRe =
    /<summary>(?:<strong>)?\s*(?:(\d+)\s+open\s+issues?|Open\s*\((\d+)\))\s*(?:<\/strong>)?\s*<\/summary>([\s\S]*?)(?:<\/details>|$)/gi;
  let sections = 0;
  for (const m of body.matchAll(sectionRe)) {
    const n = Number(m[1] ?? m[2]);
    if (!(n > 0)) continue;
    sections++;
    if (/<details\b|<summary\b/i.test(m[3])) return false;
    const items = m[3].split(/\r?\n/).filter((l) => /^\s*[-*]\s+\S/.test(l));
    if (items.length !== n) return false;
    for (const l of items) {
      const ids = discussionLinkIds(l);
      if (ids.length === 0 || !ids.every((id) => knownIds.has(id))) return false;
    }
  }
  return sections > 0;
}

/** Thread comment ids linked from ONE summary item — taken ONLY from real markdown link
 * DESTINATIONS (`](…#discussion_r<id>)`), never from literal prose or code spans: a summary-only item
 * that merely MENTIONS `#discussion_r11` must not borrow thread 11's resolution (fail closed). Code
 * spans are stripped first so a backticked `[x](…#discussion_r11)` is literal text too. Ids are
 * normalised decimal strings (no leading zeros) to match `fullDatabaseId`. */
export function discussionLinkIds(item: string): string[] {
  const text = item.replace(/(`+)[\s\S]*?\1/g, "");
  return [...text.matchAll(/\]\(\s*<?[^()\s<>]*#discussion_r(\d+)>?(?:\s+"[^"]*")?\s*\)/g)].map((x) => normaliseCommentId(x[1]));
}

/** Canonical decimal-string form of a comment id (number, BigInt-as-string, or digits); `""` when
 * the value is not a non-negative integer id. */
export function normaliseCommentId(v: unknown): string {
  const s = typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? String(v) : typeof v === "string" ? v.trim() : "";
  if (!/^\d+$/.test(s)) return "";
  return s.replace(/^0+(?=\d)/, "");
}

/** A finding clause's trailing `(<severity>, N vote[s])` tag in the ccr-overview-v2 file table. */
const V2_FINDING_TAG = /\s*\(\s*[a-z]+\s*,\s*\d+\s+votes?\s*\)/gi;

/** Copilot's `ccr-overview-v2` review body (issue #835) has NO "Suppressed comments" block. Findings
 * that got an inline comment are threads (gated via `isResolved`), but others appear ONLY as clauses
 * in the "What changed" file table's notes column, each ending `(<severity>, N vote[s])`, e.g.
 * `Adds X; A is wrong (moderate, 1 vote), and B is missing (nit, 3 votes).` Each such clause is an
 * advisory keyed on `<path> :: <clause>` — the vote tag is EXCLUDED so a re-vote next round keeps the
 * key stable. The first clause keeps any leading row summary (`Adds X; A is wrong`): Copilot does not
 * always emit a summary (`Maven is declared…; requirements should model…` is ONE finding), so cutting
 * at `; ` would silently truncate a finding — keeping it is fail-CLOSED. Table findings carry
 * no line, so `line` is 0. Findings that duplicate an inline thread are still returned: fail-CLOSED
 * (an extra ack is cheap; a finding silently dropped is the false-OPEN this gate prevents). */
function parseOverviewV2TableFindings(body: string): SuppressedAdvisory[] {
  if (!/<!--\s*ccr-overview-v\d+\s*-->/i.test(body)) return [];
  const out: SuppressedAdvisory[] = [];
  const rowRe = /^\|\s*`([^`]+)`\s*\|(.*)\|\s*$/;
  for (const raw of body.split(/\r?\n/)) {
    const row = rowRe.exec(raw);
    if (!row) continue;
    const path = row[1].replace(/\u200b|\u200c|\u200d|\ufeff/g, "").trim();
    const notes = row[2].trim();
    let prev = 0;
    V2_FINDING_TAG.lastIndex = 0;
    let m: RegExpExecArray | null;
    // biome-ignore lint/suspicious/noAssignInExpressions: canonical regex-exec accumulation loop
    while ((m = V2_FINDING_TAG.exec(notes)) !== null) {
      const seg = notes.slice(prev, m.index);
      prev = m.index + m[0].length;
      const text = seg.replace(/^[\s,;.]*(?:and\s+)?/i, "").trim();
      if (!text) continue;
      out.push({ path, line: 0, text, key: advisoryStableKey(path, text), label: `${path} (review overview)` });
    }
  }
  return out;
}

/** The legacy "Suppressed comments (N)" block: `**path:line**` headers followed by advisory prose. */
function parseLegacySuppressedBlock(body: string): SuppressedAdvisory[] {
  const idx = body.search(/Suppressed comments\s*\(/i);
  if (idx < 0) return [];
  // Scan only from the "Suppressed comments" marker onward so a `**path:line**` elsewhere in the
  // overview prose can never be mistaken for an advisory.
  const region = body.slice(idx);
  const lines = region.split(/\r?\n/);
  const headerRe = /\*\*([^*]+?):(\d+)\*\*/;
  const out: SuppressedAdvisory[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const h = headerRe.exec(lines[i]);
    if (!h) continue;
    const path = h[1].trim();
    const line = Number(h[2]);
    const label = `${path}:${line}`;
    // The advisory prose is the first non-empty line after the header (up to the next header). A
    // single bullet is the common shape; strip a leading markdown bullet marker for the display
    // `text`. (Keying is bullet-insensitive regardless: `normalizeAdvisoryText` strips a leading
    // bullet too, so the ack side — which copies the bulleted first line verbatim — keys the same.)
    let text = "";
    for (let j = i + 1; j < lines.length; j++) {
      if (headerRe.test(lines[j])) break;
      const t = lines[j].replace(/^\s*[-*]\s+/, "").trim();
      if (t) {
        text = t;
        break;
      }
    }
    const key = advisoryStableKey(path, text);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ path, line, text, key, label });
  }
  return out;
}

/** The line-stable advisory keys carried by a SINGLE comment body's canonical `nano-ack: <path> ::
 * <text>` markers. This is the SOLE recognizer of an acknowledgement, shared by `isAckThread` and
 * `parseAckedAdvisories` so "is this an ack?" has ONE canonical implementation (derivation over
 * duplication — no drift between the two consumers). The bare `nano-ack: <path>:<line>` form yields
 * NOTHING here: `NEW_ACK` requires the ` :: <text>` prose (a bare `path:line` is prose-blind and
 * would false-OPEN a new advisory re-emitted at a previously-acked line). */
function canonicalAckKeys(body: string): string[] {
  const keys: string[] = [];
  ACK_MARKER.lastIndex = 0;
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: canonical regex-exec accumulation loop
  while ((m = ACK_MARKER.exec(body)) !== null) {
    const nw = NEW_ACK.exec(m[1].trim());
    if (nw) keys.push(advisoryStableKey(nw[1], nw[2]));
  }
  return keys;
}

/** True when a single comment body carries a canonical `nano-ack: <path> :: <text>` marker — the
 * per-comment form of {@link canonicalAckKeys}, used by the churn detector to drop ack roots. */
export function isAckBody(body: string): boolean {
  return canonicalAckKeys(body).length > 0;
}

/** True when a review thread is a DEDICATED `nano-ack:` acknowledgement thread — one whose ROOT
 * comment (`bodies[0]`, the thread-opening comment) carries a valid canonical `nano-ack: <path> ::
 * <text>` marker — rather than a substantive code-review thread. This is a CLASSIFICATION only: the
 * converge gate never DROPS an unresolved thread on the strength of this predicate. An unresolved ack
 * thread still BLOCKS convergence (it is a genuinely-open GitHub thread); the classification only
 * routes that block onto the recoverable ack-only path — a partially-completed acknowledgement the
 * bounded #796 auto-ack retry can finish (post-and-resolve) — instead of escalating a human. A
 * substantive unresolved thread escalates to a human.
 *
 * Because the gate BLOCKS either way, this predicate is FAIL-CLOSED even under a false positive:
 *   1. Only the canonical prose-keyed form counts (via `canonicalAckKeys`); the retired bare
 *      `nano-ack: <path>:<line>` form does NOT — matching `parseAckedAdvisories`.
 *   2. Only the ROOT comment is inspected — a reviewer's substantive finding is ALWAYS its thread's
 *      root and (canonical-form) never carries this marker, so a substantive thread that merely
 *      quotes or replies `nano-ack:` in a later comment is not mis-classified.
 *   3. Even if a root DID quote the canonical marker mid-prose and were mis-labelled an ack, the
 *      thread is NOT excluded — it still blocks (as ack-only), and the bounded auto-ack retry cannot
 *      ack a non-advisory, so it escalates to a human on exhaustion. Marker presence never finalizes
 *      the gate with an open thread (the fail-OPEN this design forecloses). */
export function isAckThread(thread: ReviewThread): boolean {
  const root = thread.bodies[0];
  return root !== undefined && canonicalAckKeys(root).length > 0;
}

/** Extract the acknowledged advisory keys from a set of review threads (only RESOLVED threads
 * count — an open ack thread is not yet an acknowledgement). Returns line-stable keys (`<path>#<fp>`)
 * parsed from the `nano-ack: <path> :: <text>` form ONLY (via the shared `canonicalAckKeys`). A bare
 * `nano-ack: <path>:<line>` marker is intentionally NOT honoured: its `path:line` key is blind to the
 * advisory prose and would false-OPEN a genuinely new advisory re-emitted at a previously-acked line.
 * The gate treats an advisory as acked iff its stable key appears here. */
export function parseAckedAdvisories(threads: ReviewThread[]): string[] {
  const acked = new Set<string>();
  for (const t of threads) {
    if (!t.isResolved) continue;
    for (const body of t.bodies) for (const k of canonicalAckKeys(body)) acked.add(k);
  }
  return [...acked];
}

/** Pick the newest Copilot review body from a reviews list (GitHub returns them oldest→newest).
 * `truncated = true` means we could NOT read every page — the genuinely-latest review may be unread,
 * so the result is UNVERIFIABLE and we fail CLOSED (`null`) rather than return a stale page's body;
 * a fail-OPEN on the advisory dimension (reading an old review and missing a newer suppressed
 * advisory) is the exact class this gate exists to prevent. A verified-complete read with no Copilot
 * review returns `""` (a verified "no advisories"). Pure; unit-tested. */
export function pickLatestCopilotReviewBody(
  reviews: { user?: { login?: string }; body?: string }[],
  truncated: boolean,
): string | null {
  const picked = pickLatestCopilotReview(reviews, truncated);
  return picked === null ? null : picked.body;
}

/** Pick the newest Copilot review — body AND the commit SHA it was submitted against — from a
 * reviews list (GitHub returns them oldest→newest). Semantics mirror {@link pickLatestCopilotReviewBody}
 * exactly: `truncated = true` fails CLOSED (`null`, unverifiable); a verified-complete read with no
 * Copilot review returns `{ body: "", commitId: null }` (a verified "no advisories"). The `commitId`
 * lets a caller detect a review that predates the PR's current HEAD — a STALE review whose advisories
 * are about code the head has since moved past (issue #799). Pure; unit-tested. */
export function pickLatestCopilotReview(
  reviews: { user?: { login?: string }; body?: string; commit_id?: string | null }[],
  truncated: boolean,
): { body: string; commitId: string | null } | null {
  if (truncated) return null;
  const copilot = reviews.filter((rv) => isCopilot(rv.user?.login));
  const latest = copilot[copilot.length - 1];
  return { body: latest?.body ?? "", commitId: latest?.commit_id ?? null };
}

/** Fetch the latest Copilot review body for a PR (the newest review authored by the automated
 * Copilot reviewer). Returns `null` ONLY when no transport is usable (unverifiable → the worker
 * fails closed); returns `""` when transport is usable but the PR has no Copilot review yet (a
 * verified "no suppressed advisories"). Throws on a genuine transport failure. This split keeps
 * `null` from conflating "unverifiable" with "empty" and fail-OPENing the advisory dimension.
 * Thin wrapper over {@link fetchLatestCopilotReview} (the single fetch implementation). */
export async function fetchLatestCopilotReviewBody(
  repo: string,
  number: number | string,
  token: string,
): Promise<string | null> {
  const picked = await fetchLatestCopilotReview(repo, number, token);
  return picked === null ? null : picked.body;
}

/** Fetch the latest Copilot review — body AND the commit SHA it was submitted against — for a PR.
 * Same null/`""`-vs-unverifiable semantics as {@link fetchLatestCopilotReviewBody} (which delegates
 * here): `null` ONLY when no transport is usable (unverifiable → fail closed); a verified read with
 * no Copilot review yet returns `{ body: "", commitId: null }`. The `commitId` lets the convergence
 * gate detect a review that predates the PR's current HEAD — a STALE review whose advisories are
 * about code the head has since moved past (issue #799) — and re-solicit a fresh review rather than
 * block/escalate against the obsolete body. Throws on a genuine transport failure. */
export async function fetchLatestCopilotReview(
  repo: string,
  number: number | string,
  token: string,
): Promise<{ body: string; commitId: string | null } | null> {
  const mode = githubTransport();
  const useGh = mode === "gh" || (mode === "auto" && (await isGhAvailable()));
  const basePath = `repos/${repo}/pulls/${number}/reviews?per_page=100`;
  interface Review {
    user?: { login?: string };
    body?: string;
    commit_id?: string | null;
  }
  if (useGh) {
    // `--paginate --slurp` walks EVERY page of the (oldest→newest) reviews array, so a >100-review
    // convergence loop still surfaces the genuinely newest Copilot review rather than the oldest
    // 100 — reading only the first page here would fail-OPEN the advisory dimension. Plain
    // `--paginate` concatenates one JSON array PER PAGE (multiple documents) which `JSON.parse`
    // cannot read; `--slurp` wraps the pages in an outer array we flatten one level.
    const out = await runGh([
      "api", "--paginate", "--slurp", basePath, "-H", "Accept: application/vnd.github+json",
    ], { site: "github.fetch-latest-copilot-review" });
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const reviews = (JSON.parse(out) as Review[][]).flat();
    return pickLatestCopilotReview(reviews, false);
  }
  if (!token) return null;
  // Page the token transport the same way; 20×100 reviews is far past any real convergence loop, and
  // a genuinely deeper history we can't reach is unverifiable → fail closed.
  const reviews: Review[] = [];
  const MAX_PAGES = 20;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await githubFetch(`https://api.github.com/${basePath}&page=${page}`, { site: "github.fetch-latest-copilot-review",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    });
    if (!r.ok) throw await githubHttpErrorFrom(r);
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const batch = (await r.json()) as Review[];
    reviews.push(...batch);
    // A short page means we've read every review — the list is complete.
    if (batch.length < 100) return pickLatestCopilotReview(reviews, false);
    // A full page on the last allowed page is only truncated if GitHub says there's more; trust the
    // `Link` header's `rel="next"` so an exact multiple of 100 isn't a false positive.
    if (page === MAX_PAGES && /<[^>]*>;\s*rel="next"/.test(r.headers.get("link") ?? "")) {
      return pickLatestCopilotReview(reviews, true);
    }
  }
  return pickLatestCopilotReview(reviews, false);
}

/** Raw GraphQL response shape for the review-threads query. */
export interface ReviewThreadsResponse {
  data?: {
    repository?: {
      pullRequest?: {
        reviewThreads?: {
          pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
          nodes?: {
            id?: string | null;
            isResolved?: boolean;
            path?: string | null;
            comments?: { pageInfo?: { hasNextPage?: boolean } | null; nodes?: { databaseId?: number | null; fullDatabaseId?: string | number | null; body?: string; authorAssociation?: string | null; author?: { login?: string | null } | null }[] };
          }[];
        };
      };
    };
  };
}

/** One page of a review-threads GraphQL response, plus the cursor to advance to the next page. */
export interface ReviewThreadsPage {
  threads: ReviewThread[];
  hasNextPage: boolean;
  endCursor: string | null;
}

/** Map ONE page of a review-threads GraphQL response, FAILING CLOSED (returns `null`) on an
 * UNVERIFIABLE read: a missing `reviewThreads` block (GraphQL errors, permission issues, a malformed
 * payload) OR a page whose completeness signal (`pageInfo.hasNextPage`) is not a readable boolean.
 * A readable page yields its mapped nodes plus `hasNextPage`/`endCursor` so the CALLER can page to
 * completeness (`fetchReviewThreads` follows `endCursor` up to a bounded cap). A `first:100` page
 * cannot see thread 101+, so a truncated read must be paged, not silently mapped to "no more
 * threads" and converged (a fail-OPEN, the exact class this gate exists to prevent). Exceeding the
 * caller's page cap while GitHub still reports more is the caller's fail-closed decision, not this
 * mapper's. Pure; unit-tested. */
export function parseReviewThreadsPage(payload: ReviewThreadsResponse): ReviewThreadsPage | null {
  const block = payload.data?.repository?.pullRequest?.reviewThreads;
  if (!block || typeof block.pageInfo?.hasNextPage !== "boolean") return null;
  const nodes = block.nodes ?? [];
  return {
    threads: nodes.map((t) => {
      const comments = t.comments?.nodes ?? [];
      const root = comments[0];
      const last = comments[comments.length - 1];
      return {
        ...(typeof t.id === "string" && t.id !== "" ? { id: t.id } : {}),
        isResolved: !!t.isResolved,
        path: t.path ?? null,
        bodies: comments.map((c) => c.body ?? ""),
        ...(() => {
          const ids = comments.flatMap((c) => {
            const id = normaliseCommentId(c.fullDatabaseId ?? c.databaseId);
            return id === "" ? [] : [id];
          });
          return ids.length > 0 ? { commentIds: ids } : {};
        })(),
        ...(root?.author?.login ? { rootLogin: root.author.login } : {}),
        ...(root?.authorAssociation ? { rootAssociation: root.authorAssociation } : {}),
        ...(last?.author?.login ? { lastLogin: last.author.login } : {}),
        ...(last?.authorAssociation ? { lastAssociation: last.authorAssociation } : {}),
        ...(t.comments?.pageInfo?.hasNextPage === true ? { commentsTruncated: true } : {}),
      };
    }),
    hasNextPage: block.pageInfo.hasNextPage,
    endCursor: block.pageInfo.endCursor ?? null,
  };
}

/** 20×100 review threads is far past any real convergence loop; a genuinely deeper set we can't
 * page to is unverifiable → fail closed. */
const MAX_THREAD_PAGES = 20;

/** Fetch ALL of a PR's review threads (resolution state + path + comment bodies) via GraphQL, paging
 * to completeness up to `MAX_THREAD_PAGES`. `null` when no transport is usable, a page is
 * unreadable, or the set is still truncated past the page cap (fail closed); throws on a genuine
 * transport failure. */
export async function fetchReviewThreads(
  repo: string,
  number: number | string,
  token: string,
): Promise<ReviewThread[] | null> {
  const [owner, name] = repo.split("/");
  const query = withRateLimitCost(
    "query($o:String!,$r:String!,$n:Int!,$after:String){repository(owner:$o,name:$r){pullRequest(number:$n){" +
      "reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor}nodes{id isResolved path comments(first:100){pageInfo{hasNextPage}nodes{fullDatabaseId databaseId body authorAssociation author{login}}}}}}}}",
  );
  const mode = githubTransport();
  const useGh = mode === "gh" || (mode === "auto" && (await isGhAvailable()));
  if (!useGh && !token) return null;

  const fetchPage = async (after: string | null): Promise<ReviewThreadsResponse> => {
    if (useGh) {
      const args = ["api", "graphql", "-f", `query=${query}`, "-f", `o=${owner}`, "-f", `r=${name}`, "-F", `n=${number}`];
      if (after !== null) args.push("-F", `after=${after}`);
      const out = await runGh(args, { site: "github.fetch-review-threads" });
      const payload: unknown = JSON.parse(out);
      throwOnGraphqlErrors(payload);
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      return payload as ReviewThreadsResponse;
    }
    const variables: Record<string, unknown> = { o: owner, r: name, n: Number(number) };
    if (after !== null) variables.after = after;
    const r = await githubFetch("https://api.github.com/graphql", { site: "github.fetch-review-threads",
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    if (!r.ok) throw await githubHttpErrorFrom(r);
    const payload: unknown = await r.json();
    throwOnGraphqlErrors(payload, r.headers);
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    return payload as ReviewThreadsResponse;
  };

  const all: ReviewThread[] = [];
  let after: string | null = null;
  for (let page = 1; page <= MAX_THREAD_PAGES; page++) {
    const parsed = parseReviewThreadsPage(await fetchPage(after));
    // An unreadable page is unverifiable — fail closed rather than converging on a partial read.
    if (parsed === null) return null;
    all.push(...parsed.threads);
    // A confirmed last page is the only complete read.
    if (!parsed.hasNextPage) return all;
    // More pages exist but no cursor to advance — unverifiable, fail closed.
    if (parsed.endCursor === null) return null;
    after = parsed.endCursor;
  }
  // Exceeded the page cap and GitHub still reports more — unverifiable, fail closed.
  return null;
}

/** Fetch ONE review thread by its GraphQL node id (issue #1629 review: the per-mutation revalidation
 * reads just the thread it is about to resolve, not the whole PR). `null` when no transport is usable
 * or the node is missing/not a review thread (fail closed); THROWS on a transport failure so a
 * transient error reaches the caller's retry handling instead of being mistaken for state. */
export async function fetchReviewThreadById(threadId: string, token: string): Promise<ReviewThread | null> {
  const query = withRateLimitCost(
    "query($id:ID!){node(id:$id){... on PullRequestReviewThread{id isResolved path comments(first:100){pageInfo{hasNextPage}nodes{fullDatabaseId databaseId body authorAssociation author{login}}}}}}",
  );
  const mode = githubTransport();
  const useGh = mode === "gh" || (mode === "auto" && (await isGhAvailable()));
  if (!useGh && !token) return null;
  let payload: unknown;
  if (useGh) {
    payload = JSON.parse(await runGh(["api", "graphql", "-f", `query=${query}`, "-f", `id=${threadId}`], { site: "github.fetch-review-thread" }));
    throwOnGraphqlErrors(payload);
  } else {
    const r = await githubFetch("https://api.github.com/graphql", { site: "github.fetch-review-thread",
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ query, variables: { id: threadId } }),
    });
    if (!r.ok) throw await githubHttpErrorFrom(r);
    payload = await r.json();
    throwOnGraphqlErrors(payload, r.headers);
  }
  return parseReviewThreadNode(payload);
}

/** Parse a `node(id:)` review-thread payload into a {@link ReviewThread}; `null` when absent. Pure. */
export function parseReviewThreadNode(payload: unknown): ReviewThread | null {
  if (!isRecord(payload) || !isRecord(payload.data) || !isRecord(payload.data.node)) return null;
  const node = payload.data.node;
  if (typeof node.id !== "string" || node.id === "" || typeof node.isResolved !== "boolean") return null;
  const parsed = parseReviewThreadsPage({
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [node as never] } } } },
  });
  return parsed?.threads[0] ?? null;
}

// ── Copilot re-request (review-wait liveness) ───────────────────────────────
// A PR parked in `waiting_review` blocks on a *fresh* Copilot review. Copilot won't
// spontaneously re-review a round with no new commit, and routinely dismisses a re-request, so
// the poller must actively solicit the next round's review. Reliable re-request is the REST
// reviewers endpoint with the exact `[bot]` login below — the bare `Copilot` login and the
// GraphQL `requestReviews` mutation both silently no-op (GraphQL resolves Users only).

/** The exact reviewer login GitHub's REST reviewers endpoint accepts for the automated Copilot
 * reviewer. NOT the bare `Copilot` display login (which no-ops) and NOT the `copilot-swe-agent`
 * coding bot. */
export const COPILOT_REVIEWER = "copilot-pull-request-reviewer[bot]";

/** The `requested_reviewers` GET surfaces the pending Copilot reviewer under its *display* login
 * `Copilot`, whereas the POST requires the `[bot]` login above — so a pending check must match
 * either spelling. */
export function isCopilot(login: string | undefined): boolean {
  return login === "Copilot" || login === COPILOT_REVIEWER;
}

/** Whether Copilot is currently a *pending* (requested-but-not-yet-submitted) reviewer on the PR.
 * The poller uses this to avoid re-requesting a review that is already in flight. `null` when no
 * transport is usable (poller idles); throws on a genuine transport failure. */
export async function hasPendingCopilotReviewer(
  repo: string,
  number: number | string,
  token: string,
  opts: { timeoutMs?: number } = {},
): Promise<boolean | null> {
  const path = `repos/${repo}/pulls/${number}/requested_reviewers`;
  const timeoutMs = opts.timeoutMs ?? 0;
  let users: { login?: string }[];
  if (await useGh()) {
    const out = await runGh(["api", path, "-H", "Accept: application/vnd.github+json"], { site: "github.has-pending-copilot-reviewer", timeoutMs });
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    users = (JSON.parse(out) as { users?: { login?: string }[] }).users ?? [];
  } else {
    if (!token) return null;
    const r = await githubFetch(`https://api.github.com/${path}`, { site: "github.has-pending-copilot-reviewer", ...fetchSignal(timeoutMs),
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    });
    if (!r.ok) throw await githubHttpErrorFrom(r);
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    users = ((await r.json()) as { users?: { login?: string }[] }).users ?? [];
  }
  return users.some((u) => isCopilot(u.login));
}

/** Request a fresh Copilot review on the PR (REST reviewers endpoint, exact `[bot]` login), so
 * the process's `readiness-ready` review wait-gate catch can eventually fire. Returns `"requested"` on success,
 * `"unavailable"` when Copilot is not an assignable reviewer on that repo (HTTP 422 — e.g.
 * Copilot review not enabled there), or `null` when no transport is usable. Never throws for the
 * 422 "not assignable" case; only a genuine transport failure propagates. */
export async function requestCopilotReview(
  repo: string,
  number: number | string,
  token: string,
  opts: { timeoutMs?: number } = {},
): Promise<"requested" | "unavailable" | null> {
  const path = `repos/${repo}/pulls/${number}/requested_reviewers`;
  // `opts.timeoutMs` (issue #1470 review) propagates a caller's deadline into the transport, so an
  // abandoned request kills the `gh` child / aborts the fetch instead of surviving as a late duplicate.
  const timeoutMs = opts.timeoutMs ?? 0;
  if (await useGh()) {
    try {
      // `gh pr edit --add-reviewer @copilot` (issue #951): the REST POST with the bot login can add a
      // `review_requested` event yet never start Copilot (`copilot_work_started` never appears); the
      // gh-native @copilot reviewer path is the one that reliably triggers the review.
      await runGh(["pr", "edit", String(number), "--repo", repo, "--add-reviewer", "@copilot"], { site: "github.request-copilot-review", timeoutMs });
      return "requested";
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // gh surfaces the 422 as its HTTP status and/or the "Unprocessable"/"not be requested"
      // body; treat any of those as "Copilot isn't assignable here" rather than a hard failure.
      if (/\b422\b|unprocessable|cannot be requested|not.*(assignable|be requested)/i.test(msg)) {
        return "unavailable";
      }
      throw err;
    }
  }
  if (!token) return null;
  const r = await githubFetch(`https://api.github.com/${path}`, { site: "github.request-copilot-review", ...fetchSignal(timeoutMs),
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
    },
    body: JSON.stringify({ reviewers: [COPILOT_REVIEWER] }),
  });
  if (r.ok) return "requested";
  if (r.status === 422) return "unavailable";
  throw await githubHttpErrorFrom(r);
}

/** Whether Copilot has STARTED working on a review request since `sinceIso` — a
 * `copilot_work_started` event on the PR's issue timeline (issue #951). A request that produced
 * `review_requested` but never `copilot_work_started` was silently dropped. `null` when no transport
 * is usable or the read failed (unknown — callers must not treat it as "dropped").
 *
 * `opts.timeoutMs` bounds the WHOLE read (issue #951 review): the verification caller has a fixed
 * deadline, so a stalled `gh` or REST read must not run past it and starve the BPMN review-wait
 * timer. The `gh` path passes it to `runGh`'s process `timeout`; the REST path creates ONE
 * `AbortSignal.timeout` before pagination and shares it across every page, so the whole walk —
 * not each page — is bounded by the budget. A timeout surfaces as `null` (unknown), never `false`. */
export async function hasCopilotWorkStarted(
  repo: string,
  number: number | string,
  token: string,
  sinceIso: string,
  opts: { timeoutMs?: number } = {},
): Promise<boolean | null> {
  const read = await readPrTimeline(repo, number, token, opts);
  if (read === null) return null;
  if (!read.complete) return copilotWorkStartedSince(read.events, sinceIso) ? true : null;
  return copilotWorkStartedSince(read.events, sinceIso);
}

/** Issue #1043 review: is a Copilot review RUNNING right now — the newest `copilot_work_started` on
 * the timeline is later than the newest Copilot `reviewed` event? GitHub empties
 * `requested_reviewers` once Copilot starts, so the pending-reviewer read alone cannot see an
 * in-flight review; asking again would duplicate it, and a later "never started since our ask"
 * check would withdraw it. `null` when the timeline is unreadable or incomplete (unknown). */
export async function isCopilotReviewInFlight(
  repo: string,
  number: number | string,
  token: string,
  opts: { timeoutMs?: number } = {},
): Promise<boolean | null> {
  const read = await readPrTimeline(repo, number, token, opts);
  if (read === null || !read.complete) return null;
  return copilotReviewInFlight(read.events, Date.now());
}

/** Pure half of {@link isCopilotReviewInFlight}. Issue #1914: when `nowMs` is given, a review that
 * started longer ago than {@link COPILOT_REVIEW_DEAD_AFTER_MS} with no `reviewed` event is DEAD, not
 * in flight (normal reviews take 3–5 minutes). */
export function copilotReviewInFlight(events: readonly TimelineEvent[], nowMs?: number): boolean {
  const s = classifyCopilotReview(events, nowMs ?? Number.NEGATIVE_INFINITY);
  return s.kind === "running" || (nowMs === undefined && s.kind === "dead");
}

/** Issue #1914: how long a Copilot review request may stay pending with no `copilot_work_started`
 * before it counts as stuck (e.g. made while the PR had conflicts, so Copilot never started). */
export const COPILOT_REVIEW_START_WINDOW_MS = 120_000;
/** Issue #1914: a review started longer ago than this with no `reviewed` event has died. */
export const COPILOT_REVIEW_DEAD_AFTER_MS = 20 * 60_000;

/** Issue #1914: the Copilot review lifecycle as read from the PR timeline.
 * - `idle` — no open request and nothing running (none ever, or the last one finished/was withdrawn);
 * - `pending` — requested, not started yet, still inside the start window;
 * - `stuck-pending` — requested longer than the start window ago and never started;
 * - `running` — started, no review yet, inside the dead-after limit;
 * - `dead` — started longer than the dead-after limit ago and never posted a review. */
export type CopilotReviewState =
  | { kind: "idle" }
  | { kind: "pending" | "stuck-pending" | "running" | "dead"; sinceMs: number };

/** Pure classifier behind {@link readCopilotReviewState} — the ONE reading of the timeline both the
 * convergence and the merge stages use to decide whether to withdraw and re-request (issue #1914). */
export function classifyCopilotReview(
  events: readonly TimelineEvent[],
  nowMs: number,
  opts: { startWindowMs?: number; deadAfterMs?: number } = {},
): CopilotReviewState {
  const startWindowMs = opts.startWindowMs ?? COPILOT_REVIEW_START_WINDOW_MS;
  const deadAfterMs = opts.deadAfterMs ?? COPILOT_REVIEW_DEAD_AFTER_MS;
  const ts = (e: TimelineEvent) => Date.parse(e.created_at ?? e.submitted_at ?? "") || 0;
  const forCopilot = (e: TimelineEvent) => isCopilot(e.requested_reviewer?.login) || /copilot/i.test(e.requested_reviewer?.login ?? "");
  // GitHub timestamps have whole-second precision, so a withdrawal and its re-request can share one.
  // Break ties by timeline order (the timeline is chronological): keep (ts, index) and compare both.
  type At = readonly [number, number];
  const zero: At = [0, -1];
  const later = (a: At, b: At): boolean => a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);
  let started = 0;
  let reviewed = 0;
  let requestedAt: At = zero;
  let removedAt: At = zero;
  events.forEach((e, i) => {
    const at: At = [ts(e), i];
    if (e.event === "copilot_work_started") started = Math.max(started, at[0]);
    else if (e.event === "reviewed" && /copilot/i.test(e.user?.login ?? "")) reviewed = Math.max(reviewed, at[0]);
    else if (e.event === "review_requested" && forCopilot(e)) requestedAt = later(at, requestedAt) ? at : requestedAt;
    else if (e.event === "review_request_removed" && forCopilot(e)) removedAt = later(at, removedAt) ? at : removedAt;
  });
  const requested = requestedAt[0];
  if (started > 0 && started > reviewed && started >= requested) {
    return { kind: nowMs - started >= deadAfterMs ? "dead" : "running", sinceMs: started };
  }
  if (requested > 0 && requested > reviewed && later(requestedAt, removedAt) && requested > started) {
    return { kind: nowMs - requested >= startWindowMs ? "stuck-pending" : "pending", sinceMs: requested };
  }
  return { kind: "idle" };
}

/** Issue #1914: read the PR timeline and classify the Copilot review lifecycle. `null` when the
 * timeline is unreadable or incomplete (unknown — callers must not act on it). */
export async function readCopilotReviewState(
  repo: string,
  number: number | string,
  token: string,
  nowMs: number,
  opts: { timeoutMs?: number } = {},
): Promise<CopilotReviewState | null> {
  const read = await readPrTimeline(repo, number, token, opts);
  if (read === null || !read.complete) return null;
  return classifyCopilotReview(read.events, nowMs);
}

export interface TimelineEvent {
  event?: string;
  created_at?: string;
  submitted_at?: string;
  user?: { login?: string };
  requested_reviewer?: { login?: string };
}

/** Reads the PR's whole issue timeline. `complete: false` when the REST page cap was hit with more
 * pages advertised; `null` when no transport is usable or any read failed. `opts.timeoutMs` bounds the
 * whole walk (one shared signal / the `gh` process timeout). */
async function readPrTimeline(
  repo: string,
  number: number | string,
  token: string,
  opts: { timeoutMs?: number } = {},
): Promise<{ events: TimelineEvent[]; complete: boolean } | null> {
  const path = `repos/${repo}/issues/${number}/timeline?per_page=100`;
  try {
    if (await useGh()) {
      const out = await runGh(
        ["api", path, "--paginate", "--slurp", "-H", "Accept: application/vnd.github+json"],{ site: "github.read-pr-timeline", ...(opts.timeoutMs === undefined ? undefined : { timeoutMs: opts.timeoutMs }) },
      );
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      return { events: (JSON.parse(out) as TimelineEvent[][]).flat(), complete: true };
    }
    if (!token) return null;
    // Walk EVERY page (mirrors the `gh --paginate` path): an event beyond the first 100 must not read
    // as absent. A non-OK page is unknown (`null`); the page cap still advertising `rel="next"` is
    // `complete: false`.
    const MAX_PAGES = 20;
    const signal = opts.timeoutMs === undefined ? undefined : AbortSignal.timeout(opts.timeoutMs);
    const events: TimelineEvent[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const r = await githubFetch(`https://api.github.com/${path}&page=${page}`, { site: "github.read-pr-timeline",
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
        ...(signal === undefined ? {} : { signal }),
      });
      if (!r.ok) return null;
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      const batch = (await r.json()) as TimelineEvent[];
      if (!Array.isArray(batch)) return null;
      events.push(...batch);
      const hasNext = /<[^>]*>;\s*rel="next"/.test(r.headers.get("link") ?? "");
      if (!hasNext) return { events, complete: true };
    }
    return { events, complete: false };
  } catch {
    return null;
  }
}

/** Pure: does the timeline carry a `copilot_work_started` at/after `sinceIso`? GitHub timeline
 * timestamps have WHOLE-SECOND precision, so the lower bound is floored to the second — otherwise a
 * start in the same second as a millisecond-precise request time would never count. */
export function copilotWorkStartedSince(events: { event?: string; created_at?: string }[], sinceIso: string): boolean {
  const parsed = Date.parse(sinceIso);
  const since = Number.isNaN(parsed) ? parsed : Math.floor(parsed / 1000) * 1000;
  return events.some(
    (e) => e.event === "copilot_work_started" && (Number.isNaN(since) || Date.parse(e.created_at ?? "") >= since),
  );
}

/** Withdraw a pending Copilot review request (REST reviewers DELETE). Used by the merge loop's
 * head-current review request (issue #939) when a prior request was silently ignored: Copilot stays
 * listed as pending but never reviews, and a second POST is a no-op — removing and re-adding it is
 * the equivalent that re-triggers the review. `null` when no transport is usable; throws on a
 * genuine transport failure. */
export async function removeCopilotReviewer(
  repo: string,
  number: number | string,
  token: string,
): Promise<"removed" | null> {
  const path = `repos/${repo}/pulls/${number}/requested_reviewers`;
  if (await useGh()) {
    await runGh(["api", path, "-X", "DELETE", "-f", `reviewers[]=${COPILOT_REVIEWER}`], { site: "github.remove-copilot-reviewer" });
    return "removed";
  }
  if (!token) return null;
  const r = await githubFetch(`https://api.github.com/${path}`, { site: "github.remove-copilot-reviewer",
    method: "DELETE",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
    },
    body: JSON.stringify({ reviewers: [COPILOT_REVIEWER] }),
  });
  if (r.ok) return "removed";
  throw await githubHttpErrorFrom(r);
}

// ── Merge stage (SPEC §11) ──────────────────────────────────────────────────
// The same two-transport model (gh | token) backs the merge stage: read a PR's merge state to
// decide when it is landable, and perform the merge (directly or via the repo's merge queue).

/** Whether to use the `gh` CLI for this pass, honouring `NANO_PR_GITHUB_TRANSPORT`. Exported so
 * sibling host-glue modules (e.g. app/issuePrLink.ts) resolve the SAME transport selection. */
export async function useGh(): Promise<boolean> {
  const mode = githubTransport();
  return mode === "gh" || (mode === "auto" && (await isGhAvailable()));
}

/** On the gh transport, read `apiPath` through the shared keep-alive client (issue #1858) instead of a
 * `gh` subprocess, so sequential reads reuse one connection and a dropped connect fails fast. Returns
 * `undefined` when the client is disabled or holds no token — the caller then falls back to `gh`. */
export async function readViaHttpClient(apiPath: string, opts: { site: string; timeoutMs?: number; signal?: AbortSignal }): Promise<unknown | undefined> {
  const r = await readViaHttpClientPage(apiPath, opts);
  return r === undefined ? undefined : r.json;
}

/** {@link readViaHttpClient} plus whether the response advertised a `Link: rel="next"` page, so a
 * capped pager can fail closed on truncation. Like `runGh`, the read honours the transport's default
 * deadline ({@link githubDeadlineMs}), the ambient cancellation scope ({@link githubCancelSignal}) and a
 * worker's in-job read retry ({@link scopedReadRetry}, whole-call budget). */
export async function readViaHttpClientPage(apiPath: string, opts: { site: string; timeoutMs?: number; signal?: AbortSignal }): Promise<{ json: unknown; hasNext: boolean } | undefined> {
  if (!githubHttpClientEnabled()) return undefined;
  const client = sharedGithubHttpClient();
  // The token lookup counts against the caller's deadline and cancellation (it can wait on `gh auth token`).
  const started = Date.now();
  const lookupSignal = githubCancelSignal(AbortSignal.any([AbortSignal.timeout(githubDeadlineMs(opts.timeoutMs)), ...(opts.signal ? [opts.signal] : [])]));
  if (!(await client.hasToken(lookupSignal))) return undefined;
  const timeoutMs = opts.timeoutMs !== undefined && opts.timeoutMs > 0 ? Math.max(1, opts.timeoutMs - (Date.now() - started)) : opts.timeoutMs;
  return await scopedReadRetry(
    true,
    async (left) => {
      const signal = githubCancelSignal(opts.signal);
      const r = await client.request({ path: apiPath, site: opts.site, timeoutMs: githubDeadlineMs(left ?? timeoutMs), ...(signal ? { signal } : {}) });
      if (r.status < 200 || r.status > 299) throw githubHttpError(r, r.body);
      let json: unknown;
      try {
        json = JSON.parse(r.body);
      } catch (err) {
        throw new GithubReadError(`github malformed JSON: ${err instanceof Error ? err.message : String(err)}`);
      }
      return { json, hasNext: /<[^>]*>;\s*rel="next"/.test(r.headers.get("link") ?? "") };
    },
    undefined,
    opts.signal,
    timeoutMs,
  );
}

/** Feed the quota tracker on the gh transport (issue #1183): `gh` hides response headers, so the
 * token transport's per-response `recordGithubQuota` never sees gh traffic. Sample `gh api
 * rate_limit` (free — it does not count against the quota) so poll pacing works in gh mode too.
 * Best-effort: a failure leaves the last observation in place. No-op on the token transport. */
export async function sampleGhQuota(): Promise<void> {
  if (!(await useGh())) return;
  try {
    recordGithubQuotaFromRateLimit(JSON.parse(await runGh(["api", "rate_limit"], { site: "github.sample-gh-quota", timeoutMs: 15_000 })));
  } catch {
    // best-effort
  }
}

/** Read `GET /rate_limit` (free — it does not count against any pool) on whichever transport is usable,
 * for the per-pool quota samples (issue #1345). `null` when no transport is usable or the read fails. */
export async function fetchRateLimit(token: string): Promise<unknown | null> {
  try {
    if (await useGh()) return JSON.parse(await runGh(["api", "rate_limit"], { site: "github.fetch-rate-limit", timeoutMs: 15_000 }));
    if (!token) return null;
    const r = await githubFetch("https://api.github.com/rate_limit", {
      site: "github.fetch-rate-limit",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(15_000),
    });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

/** PR metadata we read once at submit: the title (to label the row) and the body (to scan for a
 * `Depends-on:` line). `null` when no transport is usable. */
export interface PrMeta {
  title: string | null;
  body: string;
  /** The PR's head branch name (e.g. `feat/issue-12`). Drives the c8ctl harness's isolated
   * workspace checkout (`io.nanobpm.agentTask.repository.ref`) so the review agent lands on the
   * PR branch instead of the worker's launch directory. `null` when GitHub doesn't return it. */
  headRef: string | null;
  /** The PR's base branch name (e.g. `main`). Emitted in the repository envelope so the c8ctl
   * harness fetches the base tip alongside the single-branch head clone, keeping `git diff
   * origin/<base>...HEAD` (the review 3-dot diff) computable. `null` when GitHub doesn't return it. */
  baseRef: string | null;
  /** The PR's creation time (ISO) — the operator-feedback run-start fallback (issue #985). */
  createdAt?: string | null;
}

export async function fetchPrMeta(
  repo: string,
  number: number | string,
  token: string,
  timeoutMs?: number,
): Promise<PrMeta | null> {
  if (await useGh()) {
    const viaClient = await readViaHttpClient(`repos/${repo}/pulls/${number}`, { site: "github.fetch-pr-meta", ...(timeoutMs === undefined ? {} : { timeoutMs }) });
    if (viaClient !== undefined) {
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      const p = viaClient as { title?: string; body?: string | null; head?: { ref?: string | null }; base?: { ref?: string | null }; created_at?: string | null };
      return { title: p.title ?? null, body: p.body ?? "", headRef: p.head?.ref ?? null, baseRef: p.base?.ref ?? null, createdAt: p.created_at ?? null };
    }
    const out = await runGh(
      ["pr", "view", String(number), "--repo", repo, "--json", "title,body,headRefName,baseRefName,createdAt"],{ site: "github.fetch-pr-meta", ...(timeoutMs === undefined ? undefined : { timeoutMs }) },
    );
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const j = JSON.parse(out) as {
      title?: string;
      body?: string;
      headRefName?: string | null;
      baseRefName?: string | null;
      createdAt?: string | null;
    };
    return {
      title: j.title ?? null,
      body: j.body ?? "",
      headRef: j.headRefName ?? null,
      baseRef: j.baseRefName ?? null,
      createdAt: j.createdAt ?? null,
    };
  }
  if (!token) return null;
  const r = await githubFetch(`https://api.github.com/repos/${repo}/pulls/${number}`, { site: "github.fetch-pr-meta",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    ...(timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
  });
  if (!r.ok) throw await githubHttpErrorFrom(r);
  // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
  const j = (await r.json()) as {
    title?: string;
    body?: string;
    head?: { ref?: string | null };
    base?: { ref?: string | null };
    created_at?: string | null;
  };
  return {
    title: j.title ?? null,
    body: j.body ?? "",
    headRef: j.head?.ref ?? null,
    baseRef: j.base?.ref ?? null,
    createdAt: j.created_at ?? null,
  };
}

/** Fetch an issue's title via the configured transport, mirroring `fetchPrMeta` (both `gh` and
 * token transports). Best-effort and tolerant of failure: returns `null` when no transport is
 * usable OR when the fetch fails/returns no title, so a caller can label a row with the real issue
 * title on success and fall back to the `owner/repo#N` key otherwise — a title fetch must never
 * block an epic/feature start. Unlike the merge-stage reads it does NOT throw on a transport
 * failure; the identity it feeds is cosmetic, not a correctness gate. */
export async function fetchIssueTitle(
  repo: string,
  number: number | string,
  token: string,
  timeoutMs: number = ISSUE_BODY_TIMEOUT_MS,
): Promise<string | null> {
  // Bounded on BOTH transports (issue #1259 review): it is awaited by `startFeature`, which the
  // follow-up dispatch runs inside `pollOnce`, so a hung read must not stall the poll loop.
  try {
    if (await useGh()) {
      const out = await runGh(["issue", "view", String(number), "--repo", repo, "--json", "title"], { site: "github.fetch-issue-title", timeoutMs });
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      const j = JSON.parse(out) as { title?: string };
      return j.title ?? null;
    }
    if (!token) return null; // token mode with no token → no identity to fetch (caller falls back to the key)
    const r = await githubFetch(`https://api.github.com/repos/${repo}/issues/${number}`, { site: "github.fetch-issue-title",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return null;
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const j = (await r.json()) as { title?: string };
    return j.title ?? null;
  } catch {
    return null;
  }
}

/** Best-effort read of an issue's body (issue #1133: the auto-accept classifier reads the run's issue
 * for explicit `nano-scope-in:` lines). Null on any failure — the caller treats a missing body as "no
 * scope-in terms", and the classifier still fails closed on every other category. */
/** Deadline for {@link fetchIssueBody}: it is awaited inside `pollOnce` (auto-accept), so a hung read
 * must not stall the self-scheduling poll loop. Bounds BOTH transports — the `gh` child is killed, and
 * the REST signal aborts the request AND its body consumption. */
export const ISSUE_BODY_TIMEOUT_MS = 15_000;

export async function fetchIssueBody(
  repo: string,
  number: number | string,
  token: string,
  timeoutMs: number = ISSUE_BODY_TIMEOUT_MS,
): Promise<string | null> {
  try {
    if (await useGh()) {
      const out = await runGh(["issue", "view", String(number), "--repo", repo, "--json", "body"], { site: "github.fetch-issue-body", timeoutMs });
      const j: unknown = JSON.parse(out);
      return j !== null && typeof j === "object" && "body" in j && typeof j.body === "string" ? j.body : null;
    }
    if (!token) return null;
    const r = await githubFetch(`https://api.github.com/repos/${repo}/issues/${number}`, { site: "github.fetch-issue-body",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return null;
    const j: unknown = await r.json();
    return j !== null && typeof j === "object" && "body" in j && typeof j.body === "string" ? j.body : null;
  } catch {
    return null;
  }
}

/** Best-effort read of an issue's (or PR's — a PR is an issue to this endpoint) label names (issue
 * #1160: a `size:*` label requests a longer per-run agent SLA). Empty on any failure — a label read
 * must never block a start; the run then falls back to the global default SLA. Bounded like
 * {@link fetchIssueBody}. Requests `per_page=100` — GitHub caps an issue at 100 labels, so one page
 * is the complete set (the default 30 could hide a `size:*` label). */
export async function fetchIssueLabels(
  repo: string,
  number: number | string,
  token: string,
  timeoutMs: number = ISSUE_BODY_TIMEOUT_MS,
): Promise<string[]> {
  const namesOf = (j: unknown): string[] =>
    Array.isArray(j)
      ? j.flatMap((l: unknown) =>
          l !== null && typeof l === "object" && "name" in l && typeof l.name === "string" ? [l.name] : [],
        )
      : [];
  try {
    if (await useGh()) {
      const out = await runGh(["api", `repos/${repo}/issues/${number}/labels?per_page=100`], { site: "github.fetch-issue-labels", timeoutMs });
      return namesOf(JSON.parse(out));
    }
    if (!token) return [];
    const r = await githubFetch(`https://api.github.com/repos/${repo}/issues/${number}/labels?per_page=100`, { site: "github.fetch-issue-labels",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return [];
    return namesOf(await r.json());
  } catch {
    return [];
  }
}

/** Coalesce best-effort title candidates to a non-blank identity for the title-led grids (issue
 * #248). A candidate that is null/undefined OR blank/whitespace-only is treated as missing —
 * external data (`fetchIssueTitle`/`fetchPrMeta`) can legitimately return `""`, which `??` would
 * wrongly persist as a blank identity cell. Returns the first non-blank candidate, else the last
 * one (the caller's key fallback, which is always non-blank). Mirrors the 036 backfill's
 * `trim(title) = ''` test so write-time and backfill agree. */
export function coalesceTitle(...candidates: (string | null | undefined)[]): string {
  for (const c of candidates) {
    if (c != null && c.trim() !== "") return c;
  }
  return candidates[candidates.length - 1] ?? "";
}

/** A PR's merge state, narrowed to what the merge poller needs to classify landability.
 * `mergeStateStatus` uses GitHub's vocabulary (CLEAN | BLOCKED | BEHIND | DIRTY | UNSTABLE |
 * DRAFT | HAS_HOOKS | UNKNOWN). `failingChecks` is `-1` when the transport can't enumerate
 * checks (token mode) so the classifier stays conservative. `failingCheckNames` lists those
 * failing gates (empty in token mode) so the CI-fix agent knows what to make green. */
export interface PrState {
  merged: boolean;
  /** GitHub's high-level PR lifecycle state, normalised to `"open" | "closed" | "merged"`. A PR
   * closed *without* merging reports `"closed"` (GitHub also reports a merged PR as `"closed"` on
   * the REST list, but `merged` disambiguates it). Lets a caller gate on PR liveness — see
   * `classifyPrLiveness` — so neither loop escalates against a non-open PR (#342). */
  state: "open" | "closed" | "merged";
  mergeStateStatus: string;
  failingChecks: number;
  failingCheckNames: string[];
  /** Total head check runs of any state (pending/failed/passed). `0` = no run exists at all (the
   * frugal-CI stuck state the fresh-head-run remedy targets); `-1` when the transport can't
   * enumerate checks (token mode). */
  totalChecks: number;
  /** Names of every head check present in any state (pending/failed/passed). Empty in token mode
   * (the REST fallback can't enumerate checks). Lets the fresh-head-run remedy judge whether the
   * repo's *required* checks (per its merge protocol) are actually present on the head — an
   * unrelated always-on check (e.g. Mergify's "Merge Queue") must not read as "the required run
   * already happened". */
  presentCheckNames: string[];
  /** Names of every head check still in flight (queued/in progress, not yet concluded and not a hard
  * failure), derived over the newest run per check (`pendingCheckNames`). Empty in token mode (the
  * REST fallback can't enumerate checks). Lets `classifyMergeability` hold a merge when a
  * declared-required check has not yet concluded, without re-deriving conclusions by hand. */
  pendingCheckNames: string[];
  /** The terminal conclusion of EVERY retained gate of each head check (name → one uppercase
   * conclusion per non-superseded gate, e.g. `["SUCCESS"]` or `["FAILURE","SUCCESS"]` when
   * same-named runs from different events are different gates, #955), derived over
   * `latestRunPerCheck` so a `CANCELLED` run superseded by a newer green run on the same head
   * reports the green result (#348). A still-pending gate contributes `""` (it has no conclusion
   * yet — use `pendingCheckNames`). Empty in token mode. Keeping each gate's conclusion (rather than
   * one reduced value per name) lets `classifyMergeability` honour a required check's
   * `acceptedConclusions` precisely: EVERY retained gate must be accepted, and a settled rejection
   * routes to fix-ci even while a same-named sibling gate is still pending. */
  checkGateConclusions: Record<string, string[]>;
  /** Issue #901: the producing app per gate, index-aligned with `checkGateConclusions`
   * ({@link checkGateApps}). Optional: absent in token mode and on older snapshots. */
  checkGateApps?: Record<string, (number | null)[]>;
  /** Issue #2055: pending checks whose latest result is a cancellation a newer run is replacing. */
  awaitingRerunCheckNames?: string[];
  /** Issue #2055: checks with a red result the newest workflow run decided
   * ({@link decidedFailingCheckNames}). No same-named green run may answer for them. */
  decidedFailingCheckNames?: string[];
  /** Issue #2064: the PR's base branch (`null`/absent when unread). A cancelled check is only ever
   * ignored when it equals the branch whose policy was read ({@link MergeProtocol.knownRequiredChecksBranch}). */
  baseRefName?: string | null;
  /** Whether the PR is a draft (a fresh head run is produced by marking it ready, not reopen). */
  isDraft: boolean;
  /** Current head commit. Used to scope one-shot merge-protocol nudges to a landing attempt. */
  headRefOid: string | null;
  /** GROUND-TRUTH native-merge-queue membership, populated only when `fetchPrState` is called with
   * `{ withMergeQueue: true }` (the block-4 queued-PR reconciliation) — otherwise `null`. It lets the
   * poller OBSERVE a queue eviction instead of inferring "still queued" from `mergeStateStatus`
   * alone (which cannot see a CI-on-`merge_group` eviction — the head reverts to BLOCKED/UNSTABLE/
   * CLEAN, never DIRTY). Tri-state:
   *   • `true`  — the PR is currently enrolled in the repo's native GitHub merge queue.
   *   • `false` — the base branch HAS a native merge queue but the PR is NO LONGER in it (a genuine
   *     eviction: CI failed on the speculative `merge_group` commit, the base moved, or a manual
   *     dequeue). `queuedVerdict` turns this into `evicted` → `arm-merge` re-drives the mergeable gate.
   *   • `null`  — indeterminate: not probed, no usable transport, a transport error, OR the base
   *     branch has no native merge queue at all (a Mergify/plain-merge repo — see #556; on a Mergify
   *     repo `app/mergifyDeparture.ts` turns an observed eviction into `false`, #2006). A
   *     perpetually-null entry on such a repo must NOT read as an eviction, so the classifier stays
   *     conservative and leaves the `landedWaitTimeout` human backstop to cover a never-lands wedge. */
  mergeQueueEntry: boolean | null;
  /** Count of UNRESOLVED review threads on the PR (GraphQL `reviewThreads{isResolved}`). Tri-state
   * (PR #922 review):
   *   • `>= 0` — the probe was opted into (`withReviewThreads: true`, the merge-stage
   *     `waiting_merge` poll + the `merge-stall-probe` worker) and succeeded: the real count.
   *   • `-1`   — NOT probed: the caller did not opt in, so threads are not part of its verdict.
   *     This keeps {@link classifyMergeability} on exactly its pre-#921 behaviour for every
   *     non-merge-stage caller (e.g. the readiness `pr` probe).
   *   • `-2` ({@link THREAD_PROBE_FAILED}) — the probe WAS opted into but the read failed, so the
   *     count is UNKNOWN. A failed read must never be conflated with `-1` (unprobed): an opted-in
   *     merge-stage read that couldn't verify threads is not merge-ready.
   * This is the signal that classifies a `BLOCKED` merge state whose checks are all green: branch
   * protection's `required_conversation_resolution` blocks the merge while any review thread is
   * open, and those threads are REVIEW FINDINGS the convergence loop can act on — not a human
   * problem (issue #921). */
  unresolvedThreads: number;
  /** Issue #2051: the same check fields derived from the runs triggered since the PR was last marked ready,
   * plus the gates still awaiting such a run and the checks its own CI has reported on this head. Consumed only through `mergeGateState`, for a repo that
   * opted in to `draftUntilConverged`. Absent = the ready transition is unread (always so in token mode). */
  postReadyChecks?: HeadCheckFields & { awaitedGates: AwaitedGate[]; headRunNames: string[]; otherAppNames?: string[] };
}

/** The per-check fields {@link headCheckFields} derives from one rollup. */
export type HeadCheckFields = Pick<
  PrState,
  "failingChecks" | "failingCheckNames" | "totalChecks" | "presentCheckNames" | "pendingCheckNames" | "checkGateConclusions" | "checkGateApps" | "awaitingRerunCheckNames" | "decidedFailingCheckNames"
>;

/** Map GitHub's REST `mergeable_state` (lower-case) onto the GraphQL `mergeStateStatus`
 * vocabulary the classifier speaks, so both transports feed one code path. */
function normalizeMergeState(s: string): string {
  return (s || "unknown").toUpperCase();
}

interface RollupEntry {
  status?: string;
  conclusion?: string;
  state?: string;
  name?: string;
  context?: string;
  workflowName?: string;
  /** The GitHub event that triggered the run (e.g. `pull_request` / `push`), read from GraphQL
   * `CheckRun.checkSuite.workflowRun.event` (there is no `CheckRun.event` field; the `gh pr view
   * --json statusCheckRollup` exporter omits it, so `fetchPrState` enriches it — see
   * {@link enrichRollupEvents}). Two runs sharing a display name but triggered by different events
   * are DIFFERENT gates — a ruleset / branch-protection required context gates the `pull_request`
   * run, so a green `push` run must never collapse away a red `pull_request` run of the same name
   * (issue #955). Absent on legacy StatusContext entries and older payloads; runs without it keep
   * the name-only identity. */
  event?: string;
  /** CheckRun timestamps (GraphQL `statusCheckRollup`). A superseded run and the newer run that
   * replaced it carry the same check name but different times, so they order the runs of one check.
   * StatusContext carries `createdAt` instead. All are ISO-8601 or absent. */
  startedAt?: string;
  completedAt?: string;
  createdAt?: string;
  /** The CheckRun's details URL (`gh pr view --json statusCheckRollup` exports it, and GraphQL
   * `CheckRun.detailsUrl` returns it). It embeds the run/job id, so it is an IMMUTABLE identity
   * present in BOTH reads — the primary join key of {@link applyRollupEvents}. */
  detailsUrl?: string;
  /** The check run's IMMUTABLE GitHub identity (REST/GraphQL `databaseId`). Stamped by
   * {@link enrichRollupEvents} when it joins the event read onto the rollup, so the join is by
   * identity — never by array position, which can stamp one run's event onto another when the two
   * reads observe different runs (PR #957 review). Absent on legacy/un-enriched payloads. */
  databaseId?: number;
  /** Issue #901 (PR #1396): the GitHub App that produced the check run (GraphQL
   * `CheckRun.checkSuite.app.databaseId`), stamped by {@link applyRollupEvents}. A ruleset / branch
   * protection can pin a required check to one app, so another app's same-named run neither
   * satisfies nor blocks it. Absent on StatusContext entries and un-enriched payloads. */
  appId?: number;
  /** Issue #2051: when the run was triggered (`checkSuite.createdAt`), stamped with `event`. */
  suiteCreatedAt?: string;
  /** Issue #2055: the workflow run's own number and attempt (GraphQL `WorkflowRun.runNumber` /
   * `runAttempt`), the ONLY order between runs of one workflow; absent = unknown order. */
  runNumber?: number;
  runAttempt?: number;
  /** The workflow's own id (GraphQL `Workflow.databaseId`). Run numbers count per workflow, so two
   * workflows sharing a display name must never be ordered against each other. */
  workflowId?: number;
  /** The workflow run's status (GraphQL `CheckSuite.status`): a run between two dependent jobs is
   * still in progress although every job it has reported so far is completed. */
  runStatus?: string;
  /** Set by {@link decideByNewestRun} on the pending stand-in for a cancelled gate. */
  awaitingRerun?: true;
  /** Set by {@link decideByNewestRun} on every entry it keeps: this result is final for its gate. */
  decidedByRun?: true;
}

/** Derive every per-check {@link PrState} field from one rollup. */
function headCheckFields(rollup: RollupEntry[]): HeadCheckFields {
  const names = failingCheckNames(rollup);
  return {
    failingChecks: names.length,
    failingCheckNames: names,
    totalChecks: rollup.length,
    presentCheckNames: allCheckNames(rollup),
    pendingCheckNames: pendingCheckNames(rollup),
    checkGateConclusions: checkGateConclusions(rollup),
    checkGateApps: checkGateApps(rollup),
    awaitingRerunCheckNames: awaitingRerunCheckNames(rollup),
    decidedFailingCheckNames: decidedFailingCheckNames(rollup),
  };
}

/** Issue #2051: the check fields over the post-ready runs. Empty when the ready transition is unread. */
function postReadyFields(rollup: RollupEntry[], lastReadyAt: string | null | undefined): Pick<PrState, "postReadyChecks"> {
  if (lastReadyAt === undefined) return {};
  const { kept, awaited, headRunNames, otherAppNames } = splitAtReady(rollup, lastReadyAt, checkKey, pendingRuns);
  return { postReadyChecks: { ...headCheckFields(kept), awaitedGates: awaited, headRunNames, otherAppNames } };
}

/** The canonical identity of a check across its reruns: its name (CheckRun) or context
 * (StatusContext), falling back to its `workflowName` and finally the sentinel `"check"` when
 * neither is present. GitHub CI concurrency can leave several runs of the SAME check on one head
 * commit — a superseded run plus the newer run that replaced it — so this is what we group by. */
function checkKey(c: RollupEntry): string {
  return c.name || c.context || c.workflowName || "check";
}

/** The GATE identity a run is collapsed under (issue #955): the display identity ({@link checkKey})
 * plus, when known, the triggering event. Same name is NOT the same gate when the runs come from
 * different workflows or different triggering events — one workflow file with both `pull_request`
 * and `push` jobs named `build` puts two runs named `build` on the same head SHA, and the ruleset /
 * branch-protection required context gates the `pull_request` one. Grouping by name alone kept the
 * NEWER run, so a green `push` `build` collapsed away a red required `pull_request` `build` and the
 * merge loop never saw the failed required check (camunda/console-api-js#17). Runs whose event is
 * unknown (legacy StatusContext, older payloads) share one name-only gate, exactly as pre-#955, so
 * the #348 cancelled-rerun collapse is unchanged for them; a known event never merges with the
 * unknown-event bucket, so an eventful red run is never shadowed by an event-less green one.
 *
 * The key is an UNAMBIGUOUS tuple, not a bare concatenation: `${name.length}:${name}${event}`, with
 * the event LOWER-CASE-normalised and the empty event encoded as the SAME tuple (never a bare
 * name). Concatenating `name + event` lets two DIFFERENT identities collide — `name:"build",
 * event:"push"` and an event-less `context:"buildpush"` both produce `"buildpush"`. Encoding only
 * the known-event bucket leaves the same hole across buckets: `name:"build", event:"push"` yields
 * `5:buildpush` and an event-less `context:"5:buildpush"` ALSO yields `5:buildpush`, so a newer
 * green entry could still discard an unrelated red check (PR #957 review). Encoding EVERY entry —
 * event-less ones included — makes the name/event boundary explicit for all, so no `(name, event)`
 * pair can alias a different pair. */
function gateKey(c: RollupEntry): string {
  const event = (c.event || "").trim().toLowerCase();
  const name = checkKey(c);
  // Issue #901: the producing app is part of the gate identity, so a newer run of a same-named
  // check from a DIFFERENT app never collapses away the required app's run.
  const app = typeof c.appId === "number" ? String(c.appId) : "";
  return `${name.length}:${name}${event.length}:${event}${app}`;
}

/** A run's ordering timestamp (newest wins): its completion, else its start, else its creation.
 * `0` when none is present (the shape carries no time) so a timed run always outranks an untimed
 * one. */
function runOrder(c: RollupEntry): number {
  const t = c.completedAt || c.startedAt || c.createdAt;
  if (!t) return 0;
  const ms = Date.parse(t);
  return Number.isNaN(ms) ? 0 : ms;
}

/** True when a run's conclusion is `CANCELLED` — the state GitHub CI concurrency stamps on a run it
 * supersedes with a newer run on the identical head SHA (a stale/transient cancellation, not a code
 * defect). */
function isCancelled(c: RollupEntry): boolean {
  return (c.conclusion || c.state || "").toUpperCase() === "CANCELLED";
}

/** Collapse a head's rollup to the **newest run per gate**. GitHub's CI-concurrency cancellation
 * (issue #348) leaves BOTH a superseded run (stamped `CANCELLED`) and the newer run that replaced
 * it on the *same head SHA*, under the same check name. Counting the stale `CANCELLED` as a failure
 * escalates a self-healing PR whose head is actually green. The rollup is already scoped to the head
 * commit, so grouping by gate and keeping the newest run per gate yields one ground-truth
 * conclusion per `(headSha, gate)`. Ties (equal/absent timestamps) prefer a non-`CANCELLED`
 * run, so a superseded cancellation never shadows the real result even when GitHub omits times.
 *
 * The gate is the check's display identity PLUS its triggering event when known (issue #955): two
 * runs named `build` from `pull_request` and `push` are different gates, so a newer green push run
 * no longer collapses away a red required PR run. Within one `(name, event)` gate the #348
 * cancelled-rerun collapse is preserved verbatim. */
export function latestRunPerCheck(rollup: RollupEntry[]): RollupEntry[] {
  const newest = new Map<string, RollupEntry>();
  // Issue #2055: a gate the newest workflow run decides is final. It is retained as its own gate and
  // never enters the time-based collapse, so no other workflow's same-named check can erase it (or be
  // erased by it). Everything undecided reads as before.
  const decided = decideByNewestRun(rollup);
  const settled = [...decided.values()].filter((c) => c !== null);
  const entries = dropCancelledDuplicateRuns(rollup).filter((c) => !decided.has(c));
  // Issue #1985: drop provable cancelled duplicates BEFORE the collapse, so a newer cancelled
  // duplicate never shadows its gate's green run and then vanishes, leaving the gate absent.
  for (const c of entries) {
    const key = gateKey(c);
    const prev = newest.get(key);
    if (prev === undefined) {
      newest.set(key, c);
      continue;
    }
    const dt = runOrder(c) - runOrder(prev);
    if (dt > 0) {
      newest.set(key, c);
    } else if (dt === 0 && isCancelled(prev) && !isCancelled(c)) {
      // Same/unknown time: a CANCELLED run is the superseded one — the real result wins.
      newest.set(key, c);
    }
  }
  return [...settled, ...newest.values()];
}

/** The GitHub Actions workflow-run id a check run belongs to, parsed from its `detailsUrl`
 * (`…/actions/runs/<runId>/job/<jobId>`); `null` when unknown. */
function workflowRunId(c: RollupEntry): string | null {
  const m = /\/actions\/runs\/(\d+)(?:\/|$|\?)/.exec(c.detailsUrl || "");
  return m ? m[1] : null;
}

/** True when a check name still carries an unexpanded GitHub expression (e.g.
 * `test (${{ matrix.os }})`): the run was cancelled before its matrix expanded, so no later run can
 * ever report under that name. */
function isUnexpandedName(c: RollupEntry): boolean {
  return checkKey(c).includes("${{");
}

/** Issue #1985: a CANCELLED gate left by a duplicate run of a workflow — CI started twice on one
 * head and the concurrency group cancelled one — is not a failing check when a DIFFERENT run of the
 * same workflow (same workflow name, event and app) on the same head succeeded. Same-name supersession
 * is handled by the gate collapse; this covers the cancelled run whose gate name no later run reuses
 * (a matrix cancelled before expansion). A cancelled gate is dropped only when the duplicate is
 * provable: a DIFFERENT known run of the workflow (run id parsed from `detailsUrl`) succeeded as a
 * whole (every job passed), or, when a compared run id is unknown, its name is an unexpanded
 * expression. A cancelled run with no fully successful sibling run is kept, so it still reads as
 * failing. Whole-run success is judged on the ORIGINAL rollup, not the collapsed gates, so a failed
 * job superseded in the collapse by a newer run's job of the same name still marks its run red.
 * The green sibling must be newer or overlapping: a run that finished before the cancelled job
 * started cannot have superseded it, so it clears nothing (timeless shapes stay eligible). */
function dropCancelledDuplicateRuns(rollup: RollupEntry[]): RollupEntry[] {
  const workflowKey = (c: RollupEntry): string | null =>
    c.workflowName ? `${c.workflowName}\u0000${(c.event || "").trim().toLowerCase()}\u0000${typeof c.appId === "number" ? c.appId : ""}` : null;
  const passed = (c: RollupEntry): boolean => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes((c.conclusion || c.state || "").toUpperCase());
  // A workflow run is green only when EVERY one of its jobs passed: one job's SUCCESS proves nothing
  // about its run. Runs are grouped by (workflow, run id); checks with no run id share one group, in
  // which an unexpanded-name cancellation is the duplicate under test and so not counted against it.
  const groups = new Map<string, Map<string | null, boolean>>();
  // Latest completion per (workflow, run): a sibling that ended before the cancellation began is older.
  const runEnd = new Map<string, number>();
  const endKey = (k: string, run: string | null) => `${k}\u0000${run ?? ""}`;
  // Earliest job start per known run: the WORKFLOW run's start, since a delayed dependent/matrix
  // job starts long after its run began and would otherwise reject an overlapping sibling.
  const runStart = new Map<string, number>();
  // Gate names each run reported: an expanded cancelled gate is only replaced by the same gate.
  const runNames = new Map<string, Set<string>>();
  const startOf = (c: RollupEntry): number => {
    const t = c.startedAt || c.createdAt;
    const ms = t ? Date.parse(t) : Number.NaN;
    return Number.isNaN(ms) ? 0 : ms;
  };
  for (const c of rollup) {
    const k = workflowKey(c);
    if (k === null) continue;
    const byRun = groups.get(k) ?? new Map<string | null, boolean>();
    byRun.set(workflowRunId(c), false);
    groups.set(k, byRun);
    const ek = endKey(k, workflowRunId(c));
    runEnd.set(ek, Math.max(runEnd.get(ek) ?? 0, runOrder(c)));
    const st = startOf(c);
    if (st > 0) runStart.set(ek, Math.min(runStart.get(ek) ?? st, st));
    const names = runNames.get(ek) ?? new Set<string>();
    names.add(checkKey(c));
    runNames.set(ek, names);
  }
  // A group is green iff it has at least one counted job and all counted jobs passed.
  for (const [k, byRun] of groups) {
    for (const run of byRun.keys()) {
      const counted = rollup.filter((c) => workflowKey(c) === k && workflowRunId(c) === run && !(run === null && isCancelled(c) && isUnexpandedName(c)));
      byRun.set(run, counted.length > 0 && counted.every(passed));
    }
  }
  return rollup.filter((c) => {
    if (!isCancelled(c)) return true;
    const k = workflowKey(c);
    const groupRuns = k === null ? undefined : groups.get(k);
    if (!groupRuns || k === null) return true;
    const run = workflowRunId(c);
    const start = run === null ? startOf(c) : (runStart.get(endKey(k, run)) ?? startOf(c));
    // Only a sibling that was still running (or finished) at/after c started can be its duplicate.
    const byRun = new Map([...groupRuns].filter(([g]) => {
      const end = runEnd.get(endKey(k, g)) ?? 0;
      return start === 0 || end === 0 || end >= start;
    }));
    // A different KNOWN run of the workflow fully succeeded: c is the cancelled duplicate. An expanded
    // gate needs that run to report the SAME gate; only an unexpanded name has no possible replacement.
    const name = checkKey(c);
    const replaces = (g: string | null) => isUnexpandedName(c) || (runNames.get(endKey(k, g))?.has(name) ?? false);
    if (run !== null && [...byRun].some(([g, green]) => green && g !== null && g !== run && replaces(g))) return false;
    // Unexpanded-name fallback, only when a compared run id is unknown (known equal ids are one run).
    if (isUnexpandedName(c) && [...byRun].some(([g, green]) => green && (run === null || g === null))) return false;
    return true;
  });
}

/** Issue #2055: the ONE rule for several runs of a workflow (same workflow, event and app) on one
 * head. Runs are ordered only by GitHub's run number and attempt, never by job times.
 *
 * - Newest run queued or in progress: a gate CANCELLED in an older run reads as PENDING. A failure the
 *   newest run already reported stays visible, and so does an older run's real failure that is newer
 *   than the cancellation. No older result is promoted.
 * - Newest run settled: for every gate it reported, only its own results count, cancellations included.
 *   A gate it never reported is not decided here, so an older failure can't vanish into a pass.
 * - Workflow id, run number or attempt unknown for any entry of the workflow: nothing is decided.
 *
 * Returns the decided entries only: `null` drops the entry, otherwise the entry to read in its place. */
function decideByNewestRun(rollup: RollupEntry[]): Map<RollupEntry, RollupEntry | null> {
  const decided = new Map<RollupEntry, RollupEntry | null>();
  const groups = new Map<string, RollupEntry[]>();
  // By workflow NAME: an entry whose event/app could not be read may belong to any group of its workflow.
  const unordered = new Set<string>();
  for (const c of rollup) {
    if (!c.workflowName) continue;
    if (c.workflowId === undefined || c.runNumber === undefined || c.runAttempt === undefined) unordered.add(c.workflowName);
    const key = JSON.stringify([c.workflowId ?? null, c.workflowName, (c.event || "").trim().toLowerCase(), c.appId ?? null]);
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  const compareRuns = (a: RollupEntry, b: RollupEntry): number => (a.runNumber ?? 0) - (b.runNumber ?? 0) || (a.runAttempt ?? 0) - (b.runAttempt ?? 0);
  const newestOf = (entries: RollupEntry[]): RollupEntry[] => {
    const top = entries.reduce((a, b) => (compareRuns(b, a) > 0 ? b : a));
    return entries.filter((c) => compareRuns(c, top) === 0);
  };
  const running = (status?: string): boolean => !!status && status.toUpperCase() !== "COMPLETED";
  const failed = (c: RollupEntry): boolean => HARD_FAILURE_CONCLUSIONS.has((c.conclusion || c.state || "").toUpperCase());
  for (const group of groups.values()) {
    if (unordered.has(group[0].workflowName ?? "")) continue;
    const newestRun = new Set(newestOf(group));
    if (newestRun.size === group.length) continue;
    const inFlight = [...newestRun].some((c) => running(c.runStatus) || running(c.status));
    for (const key of new Set(group.map(gateKey))) {
      const gate = group.filter((c) => gateKey(c) === key);
      const own = gate.filter((c) => newestRun.has(c));
      const older = gate.filter((c) => !newestRun.has(c));
      /** Only `keep` is read for this gate. */
      const decide = (keep: RollupEntry[]): void => {
        for (const c of gate) decided.set(c, keep.includes(c) ? { ...c, decidedByRun: true } : null);
      };
      if (own.length > 0 && (!inFlight || own.some(failed))) {
        decide(own);
        continue;
      }
      const cancelled = older.find(isCancelled);
      if (!inFlight || cancelled === undefined) continue;
      const olderFailure = newestOf(older).filter((c) => failed(c) && !isCancelled(c));
      if (olderFailure.length > 0 && own.every((c) => running(c.status))) {
        decide(olderFailure);
        continue;
      }
      decide([]);
      decided.set(cancelled, { ...cancelled, status: "QUEUED", conclusion: "", state: "", awaitingRerun: true });
    }
  }
  return decided;
}

/** Names of the checks {@link decideByNewestRun} holds pending in place of a cancellation. */
export function awaitingRerunCheckNames(rollup: RollupEntry[]): string[] {
  return [...new Set(latestRunPerCheck(rollup).filter((c) => c.awaitingRerun).map(checkKey))];
}

/** Names of the checks with a settled, non-passing gate {@link decideByNewestRun} decided. The per-gate
 * conclusions alone can't tell such a gate from an undecided one, which a same-named green run may answer
 * for when the requirement's app is unknown ({@link githubRequiredChecksVerdict}). */
export function decidedFailingCheckNames(rollup: RollupEntry[]): string[] {
  const red = latestRunPerCheck(rollup).filter((c) => {
    const conclusion = (c.conclusion || c.state || "").toUpperCase();
    return c.decidedByRun && conclusion !== "" && !GITHUB_PASSING_CONCLUSIONS.has(conclusion);
  });
  return [...new Set(red.map(checkKey))];
}

/** Issue #2064: drop every settled-CANCELLED gate that is provably NOT required. Only when every
 * required-check policy was read for the PR's base ({@link MergeProtocol.knownRequiredChecks}; an
 * empty list means no check is required): a check name outside that set whose every failing gate is
 * `CANCELLED` neither blocks nor is listed, and its cancelled gates leave `checkGateConclusions` and
 * the index-aligned `checkGateApps` too, so no per-gate reader still sees them. Without that proof the
 * cancellation counts as failing, and a real (non-cancelled) failure is always kept. Idempotent. The
 * verdict functions apply it themselves; a caller that also PUBLISHES `failingChecks` / `failingCheckNames` normalises its state first. */
export function withoutNonRequiredCancelled<T extends CancelFilterFields & Pick<PrState, "baseRefName"> & Partial<Pick<PrState, "postReadyChecks">>>(
  s: T,
  protocol?: MergeProtocol | null,
): T {
  if (!protocol?.knownRequiredChecks) return s;
  const required = new Set(protocol.knownRequiredChecks);
  // The policy was read for ONE branch; it proves nothing about a PR targeting another (or unread) base.
  const policyBranch = protocol.knownRequiredChecksBranch;
  if (!policyBranch || s.baseRefName !== policyBranch) return s;
  const out = dropOptionalCancelled(s, required);
  // Issue #2063: `mergeGateState` judges an opted-in repo on the post-ready fields, so they follow the same rule.
  if (!out.postReadyChecks) return out;
  const postReadyChecks = dropOptionalCancelled(out.postReadyChecks, required);
  return postReadyChecks === out.postReadyChecks ? out : { ...out, postReadyChecks };
}

type CancelFilterFields = Pick<PrState, "failingChecks" | "failingCheckNames" | "checkGateConclusions" | "checkGateApps">;

/** The filter of {@link withoutNonRequiredCancelled} over one set of check fields; `s` itself when nothing is dropped. */
function dropOptionalCancelled<T extends CancelFilterFields>(s: T, required: ReadonlySet<string>): T {
  if (s.failingChecks <= 0) return s;
  const cancelled = (g: string): boolean => g.toUpperCase() === "CANCELLED";
  const ignored = new Set(
    s.failingCheckNames.filter((name) => {
      if (required.has(name)) return false;
      const bad = (s.checkGateConclusions[name] ?? []).filter((g) => HARD_FAILURE_CONCLUSIONS.has(g.toUpperCase()));
      return bad.length > 0 && bad.every(cancelled);
    }),
  );
  if (ignored.size === 0) return s;
  // Prototype-free like `checkGateConclusions()`: a check may be named `constructor` or `__proto__`.
  const gates: Record<string, string[]> = Object.create(null);
  const apps: Record<string, (number | null)[]> = Object.create(null);
  for (const [name, all] of Object.entries(s.checkGateConclusions)) {
    const keep = all.map((g) => !(ignored.has(name) && cancelled(g)));
    if (!keep.includes(true)) continue;
    gates[name] = all.filter((_, i) => keep[i]);
    const nameApps = s.checkGateApps?.[name];
    if (nameApps) apps[name] = nameApps.filter((_, i) => keep[i] ?? true);
  }
  const names = s.failingCheckNames.filter((name) => !ignored.has(name));
  return { ...s, failingChecks: names.length, failingCheckNames: names, checkGateConclusions: gates, ...(s.checkGateApps ? { checkGateApps: apps } : {}) };
}

/** Issue #901 (PR #1396): the producing app of every retained gate, keyed by check name and in the
 * SAME order as {@link checkGateConclusions} (both iterate `latestRunPerCheck`), so index `i` of one
 * names the app of index `i` of the other. `null` when the app is unknown (StatusContext /
 * un-enriched run). */
export function checkGateApps(rollup: RollupEntry[]): Record<string, (number | null)[]> {
  const out: Record<string, (number | null)[]> = Object.create(null);
  for (const c of latestRunPerCheck(rollup)) {
    const name = checkKey(c);
    const apps = out[name] ?? [];
    apps.push(typeof c.appId === "number" ? c.appId : null);
    out[name] = apps;
  }
  return out;
}

/** The ONE set of settled check conclusions counted as a hard failure (issue #1423), shared by
 * {@link failingCheckNames} and {@link checkConclusions} so a failure count can never omit a
 * conclusion that a blocking verdict rejects. Covers every settled non-passing CheckRun conclusion
 * and StatusContext state (`STALE` included): a red required check concluding STALE must route to
 * fix-ci, not escalate with `failingChecks: 0`. */
export const HARD_FAILURE_CONCLUSIONS: ReadonlySet<string> = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR", "STALE"]);

/** Names of the checks whose result is a hard failure (as opposed to pending/success). Covers
 * both the CheckRun shape (`conclusion` + `name`/`workflowName`) and the legacy StatusContext
 * shape (`state` + `context`). The names are what the CI-fix agent is handed so it knows which
 * gates to make green; `failingChecks` (the count) is derived from this list. Derivation is over the
 * **newest run per gate** (`latestRunPerCheck`) so a `CANCELLED` run superseded by a newer green
 * run on the identical head SHA is not counted as a failing gate (issue #348). A name is failed
 * when ANY non-superseded gate of that name is failed (issue #955): a green `push` run must not
 * satisfy a red `pull_request` run of the same name, so the names are deduped to the display name —
 * the required context (e.g. `build`) the fix-ci agent has to make green. `STALE` counts as failing
 * (PR #1396): `githubRequiredChecksVerdict` blocks on it, so omitting it here left `failingChecks` 0 and
 * escalated without spending the CI-fix budget. */
export function failingCheckNames(rollup: RollupEntry[]): string[] {
  const bad = HARD_FAILURE_CONCLUSIONS;
  const names: string[] = [];
  const seen = new Set<string>();
  for (const c of latestRunPerCheck(rollup)) {
    const v = (c.conclusion || c.state || "").toUpperCase();
    const name = checkKey(c);
    if (bad.has(v) && !seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

/** Names of checks that are still in flight — queued or in progress, i.e. NOT yet complete and not a
 * hard failure. Covers the CheckRun shape (`status` QUEUED/IN_PROGRESS/PENDING/WAITING/… anything but
 * COMPLETED) and the legacy StatusContext shape (`state` PENDING/EXPECTED). Derived over the newest
 * run per gate (`latestRunPerCheck`) like {@link failingCheckNames}, so a superseded run doesn't
 * linger as pending; deduped to the display name so same-named runs from different events (issue
 * #955) list the gate once. A `checks-green` gate MUST count these so it never reports green while a
 * run has not yet concluded (a pending run has no failing conclusion, so it would otherwise slip
 * through). */
export function pendingCheckNames(rollup: RollupEntry[]): string[] {
  return [...new Set(pendingRuns(rollup).map(checkKey))];
}

/** The newest run per gate that has not concluded; {@link pendingCheckNames} lists their names. */
function pendingRuns(rollup: RollupEntry[]): RollupEntry[] {
  return latestRunPerCheck(rollup).filter((c) => {
    const status = (c.status || "").toUpperCase();
    // CheckRun: anything other than COMPLETED is still running/queued.
    if (status !== "") return status !== "COMPLETED";
    // Legacy StatusContext: PENDING/EXPECTED are not-yet-concluded.
    const state = (c.state || "").toUpperCase();
    return state === "PENDING" || state === "EXPECTED";
  });
}

/** Names of every head check present, regardless of state. Covers both the CheckRun shape
 * (`name`/`workflowName`) and the legacy StatusContext shape (`context`). Used to test whether a
 * repo's *required* checks are present on the head — so an unrelated always-on check (e.g.
 * Mergify's "Merge Queue") doesn't masquerade as the required CI run having already happened.
 * Deduped to the newest run per gate so a superseded rerun doesn't list a check name twice, and
 * deduped to the display name so same-named runs from different events (issue #955) report the
 * required context once — presence is a per-name question. */
export function allCheckNames(rollup: RollupEntry[]): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const c of latestRunPerCheck(rollup)) {
    const name = c.name || c.context || c.workflowName;
    if (name && !seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

/** The ground-truth terminal conclusion of EVERY retained gate of a check, keyed by check name,
 * derived over the **newest run per gate** (`latestRunPerCheck`) so a `CANCELLED` run superseded by
 * a newer green run on the identical head SHA reports the green result, not the stale cancellation
 * (issue #348). Each value is that gate run's `conclusion` (CheckRun) or `state` (legacy
 * StatusContext), upper-cased; a still-in-flight gate maps to `""` (it has no conclusion —
 * `pendingCheckNames` tracks those). In-flight is normalised to `""` for BOTH shapes: a CheckRun
 * whose `status` is not `COMPLETED`, and a legacy StatusContext whose `state` is
 * `PENDING`/`EXPECTED`, so a caller never mistakes a pending status-context's `PENDING`/`EXPECTED`
 * `state` for a terminal conclusion.
 *
 * Every retained gate KEEPS its own conclusion (issue #955): when same-named runs come from
 * DIFFERENT triggering events they are different gates, so the name maps to ONE ENTRY PER GATE —
 * e.g. a red `pull_request` `build` and a green `push` `build` yield `build → ["FAILURE",
 * "SUCCESS"]`. No cross-gate reduction happens here: preserving each gate's terminal conclusion is
 * what lets `requiredChecksVerdict` (a) route a settled FAILURE to fix-ci even while a same-named
 * sibling gate is still pending, and (b) require EVERY retained gate of a required name to satisfy
 * `acceptedConclusions` — a `SUCCESS` gate must not let a same-named `NEUTRAL`/`SKIPPED` gate pass a
 * success-only protocol, and a pending gate must not delay a settled rejection's remediation. */
export function checkGateConclusions(rollup: RollupEntry[]): Record<string, string[]> {
  // A PROTOTYPE-FREE dictionary: a check can legitimately be named `constructor`, `toString`, or
  // `__proto__` (GitHub imposes no restriction), and on a plain `{}` those resolve to an INHERITED
  // property — `out[name] ?? []` would return a function/object, so `gates.push` throws and aborts
  // `fetchPrState` / readiness parsing for that PR (PR #957 review). `Object.create(null)` makes
  // every check name a safe own-key.
  const out: Record<string, string[]> = Object.create(null);
  for (const c of latestRunPerCheck(rollup)) {
    const status = (c.status || "").toUpperCase();
    const state = (c.state || "").toUpperCase();
    // A still-in-flight run has no terminal conclusion — normalise both shapes to "" (mirrors
    // `pendingCheckNames`): CheckRun status != COMPLETED, or legacy StatusContext state PENDING/EXPECTED.
    const inFlight = status !== "" ? status !== "COMPLETED" : state === "PENDING" || state === "EXPECTED";
    const conclusion = inFlight ? "" : (c.conclusion || c.state || "").toUpperCase();
    const name = checkKey(c);
    const gates = out[name] ?? [];
    gates.push(conclusion);
    out[name] = gates;
  }
  return out;
}

/** The ground-truth conclusion of each head check, keyed by check name — a SINGLE value per name,
 * reduced from {@link checkGateConclusions} failure-first: a hard failure
 * ({@link HARD_FAILURE_CONCLUSIONS}, `STALE` included) on ANY non-superseded gate wins over
 * another gate's green (a green `push` run must not satisfy a red required `pull_request` run of
 * the same name, issue #955), then a concluded result wins over a still-in-flight `""`, so a pending
 * gate never masks a settled one. This is the lossy single-conclusion projection kept for callers
 * that want one answer per name; the mergeability gate uses {@link checkGateConclusions} instead so
 * no retained gate's terminal conclusion is collapsed away before `acceptedConclusions` is honoured. */
export function checkConclusions(rollup: RollupEntry[]): Record<string, string> {
  const bad = HARD_FAILURE_CONCLUSIONS;
  const out: Record<string, string> = {};
  for (const [name, gates] of Object.entries(checkGateConclusions(rollup))) {
    let best = "";
    for (const g of gates) {
      // A hard failure wins across gates; otherwise a settled conclusion beats an in-flight "".
      if (bad.has(g)) {
        best = g;
        break;
      }
      if (best === "" && g !== "") best = g;
    }
    out[name] = best;
  }
  return out;
}

/** True when `err` is GitHub reporting that a ref which parsed as `owner/repo#N` is not a pull
 * request — either it's an issue (issues and PRs share GitHub's number space, so an issue number
 * is indistinguishable from a PR number by shape alone) or the number does not exist. Both
 * transports surface here: `gh` mode throws the GraphQL message "Could not resolve to a
 * PullRequest with the number of N", and token mode throws `github 404 …` from
 * `GET /repos/{repo}/pulls/{N}`. A ref that is not a pull request can never merge, so a caller
 * gating a merge queue on it (see `isDepMerged`) must treat it as non-blocking instead of wedging
 * forever. Transient failures (rate-limit, 5xx, network) deliberately return `false` so the caller
 * keeps waiting/retrying rather than silently clearing a real dependency. */
export function isNotAPullRequestError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /could not resolve to a pullrequest/i.test(msg) || /\bgithub 404\b/i.test(msg);
}

/** GraphQL response for the merge-queue membership probe. Both transports (`gh api graphql` and the
 * raw GraphQL endpoint) wrap the payload in a top-level `data`. */
interface MergeQueueMembershipResponse {
  data?: {
    repository?: {
      mergeQueue?: { id?: string } | null;
      pullRequest?: { mergeQueueEntry?: { id?: string } | null } | null;
    } | null;
  } | null;
  errors?: unknown[] | null;
}

/** Remove a PR from its base branch's native GitHub merge queue (GraphQL `dequeuePullRequest`), e.g.
 * when a queued PR's recorded dependency is still open (#1137 review): it must not land ahead of its
 * prerequisite. Bounded by `timeoutMs` (gh killed / fetch aborted). Resolves `true` when GitHub
 * accepted the dequeue, `false` on a refusal (e.g. not queued), `null` with no usable transport. */
export async function dequeuePr(
  repo: string,
  number: number | string,
  token: string,
  timeoutMs = 15_000,
): Promise<boolean | null> {
  return await withPrWrite(repo, number, () => dequeuePrUnfenced(repo, number, token, timeoutMs));
}

async function dequeuePrUnfenced(
  repo: string,
  number: number | string,
  token: string,
  timeoutMs = 15_000,
): Promise<boolean | null> {
  const [owner, name] = repo.split("/");
  const lookup = withRateLimitCost("query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){id}}}");
  const mutation = "mutation($id:ID!){dequeuePullRequest(input:{id:$id}){clientMutationId}}";
  const mode = githubTransport();
  const useGhHere = mode === "gh" || (mode === "auto" && (await isGhAvailable()));
  if (!useGhHere && !token) return null;
  const call = async (query: string, vars: Record<string, string | number>): Promise<unknown> => {
    if (useGhHere) {
      const args = ["api", "graphql", "-f", `query=${query}`];
      for (const [k, v] of Object.entries(vars)) args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
      return JSON.parse(await runGh(args, { site: "github.dequeue-pr", timeoutMs }));
    }
    const r = await githubFetch("https://api.github.com/graphql", { site: "github.dequeue-pr",
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ query, variables: vars }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) throw await githubHttpErrorFrom(r);
    return await r.json();
  };
  const looked = await call(lookup, { o: owner, r: name, n: Number(number) });
  const id =
    isRecord(looked) && isRecord(looked.data) && isRecord(looked.data.repository) && isRecord(looked.data.repository.pullRequest)
      ? looked.data.repository.pullRequest.id
      : undefined;
  if (typeof id !== "string") return false;
  try {
    const res = await call(mutation, { id });
    return isRecord(res) && !("errors" in res && Array.isArray(res.errors) && res.errors.length > 0);
  } catch {
    return false;
  }
}

/** Cancel a PR's pending GitHub AUTO-MERGE request (GraphQL `disablePullRequestAutoMerge`), PR #1314
 * review: `gh pr merge` can report `queued` by ENABLING auto-merge while required checks are pending,
 * before any native queue entry exists — so a dequeue that finds no queue entry is NOT a withdrawal
 * while auto-merge is still armed to land the PR later. Resolves `true` when no auto-merge request is
 * pending (none armed, or the disable was accepted and confirmed), `false` when the disable was
 * refused or the request is still present, `null` with no usable transport. */
export async function cancelPendingAutoMerge(
  repo: string,
  number: number | string,
  token: string,
  timeoutMs = 15_000,
): Promise<boolean | null> {
  const mutation = "mutation($id:ID!){disablePullRequestAutoMerge(input:{pullRequestId:$id}){clientMutationId}}";
  const call = await strictGraphql(token, timeoutMs);
  if (call === null) return null;
  const before = await readNativeMergeArm(call, repo, number);
  if (before === undefined) return false; // fail closed: never call an unreadable state "cancelled"
  if (!before.armed) return true;
  try {
    await call(mutation, { id: before.id });
  } catch {
    return false;
  }
  const after = await readNativeMergeArm(call, repo, number);
  return after !== undefined && !after.armed;
}

/** Resolve ONE review thread by its GraphQL node id (`resolveReviewThread`, issue #1629). `true` when
 * GitHub confirms the thread resolved, `false` on a refused/errored mutation, `null` with no usable
 * transport. A TRANSIENT failure (network, timeout, 5xx, rate limit — incl. an HTTP-200 GraphQL
 * `RATE_LIMITED`) is rethrown so the caller re-polls and re-validates the thread before retrying,
 * instead of treating it as a definitive refusal (issue #1661). Runs under the PR write fence (`withPrWrite`) so a snapshot cached before
 * the resolution is dropped and no merge poll reuses the stale unresolved-thread count. */
export async function resolveReviewThread(
  repo: string,
  number: number | string,
  threadId: string,
  token: string,
  timeoutMs = 15_000,
): Promise<boolean | null> {
  return await withPrWrite(repo, number, () => resolveReviewThreadUnfenced(threadId, token, timeoutMs));
}

async function resolveReviewThreadUnfenced(threadId: string, token: string, timeoutMs: number): Promise<boolean | null> {
  const call = await strictGraphql(token, timeoutMs);
  if (call === null) return null;
  try {
    // ONE attempt, no in-process retry: a retry here would skip the caller's fresh-thread read and
    // ownership guard. A transient failure is rethrown so the caller re-polls, and the next pass re-runs
    // the WHOLE guarded operation (re-read + disposition + ownership) before mutating again.
    const res = await call("mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}", { id: threadId });
    const thread =
      isRecord(res) && isRecord(res.data) && isRecord(res.data.resolveReviewThread) && isRecord(res.data.resolveReviewThread.thread)
        ? res.data.resolveReviewThread.thread
        : null;
    return thread !== null && thread.isResolved === true;
  } catch (err) {
    if (classifyGithubError(err).transient) throw err;
    return false;
  }
}

type StrictGraphql = (query: string, vars: Record<string, string | number>) => Promise<unknown>;

/** A GraphQL caller over the active transport that THROWS on any `errors` (PR #1314 review): a PARTIAL
 * response can carry data with a nulled `autoMergeRequest` (that field FAILED — not "none armed"), so a
 * response carrying errors is never interpreted. `null` with no usable transport. */
async function strictGraphql(token: string, timeoutMs: number): Promise<StrictGraphql | null> {
  const mode = githubTransport();
  const useGhHere = mode === "gh" || (mode === "auto" && (await isGhAvailable()));
  if (!useGhHere && !token) return null;
  const rawCall = async (rawQuery: string, vars: Record<string, string | number>): Promise<unknown> => {
    // Cost every read on this shared entry, before either transport branch (mutations pass through).
    const query = withRateLimitCost(rawQuery);
    if (useGhHere) {
      const args = ["api", "graphql", "-f", `query=${query}`];
      for (const [k, v] of Object.entries(vars)) args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
      return JSON.parse(await runGh(args, { timeoutMs, site: "github.strict-graphql" }));
    }
    const r = await githubFetch("https://api.github.com/graphql", { site: "github.strict-graphql",
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ query, variables: vars }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) throw await githubHttpErrorFrom(r);
    return await r.json();
  };
  return async (query, vars) => {
    const res = await rawCall(query, vars);
    // An HTTP-200 GraphQL RATE_LIMITED payload is a TRANSIENT failure: surface it as the classified
    // rate-limit error (not the generic one below) so callers re-poll rather than fail definitively.
    if (isRecord(res) && Array.isArray(res.errors) && res.errors.some((e) => isRecord(e) && e.type === "RATE_LIMITED")) {
      throwOnGraphqlErrors(res);
    }
    if (!isRecord(res) || ("errors" in res && res.errors != null && !(Array.isArray(res.errors) && res.errors.length === 0))) {
      throw new Error("GraphQL response carried errors");
    }
    return res;
  };
}

/** The ONE reader of a PR's native merge arm: its node id, whether a GitHub auto-merge request is armed,
 * and whether it sits in the native merge queue. `undefined` when unreadable (fail closed). */
async function readNativeMergeArm(
  call: StrictGraphql,
  repo: string,
  number: number | string,
  withQueue = false,
): Promise<{ id: string; armed: boolean; inQueue: boolean | null } | undefined> {
  const [owner, name] = repo.split("/");
  const lookup = `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){id autoMergeRequest{enabledAt}${withQueue ? " mergeQueueEntry{id}" : ""}}}}`;
  let looked: unknown;
  try {
    looked = await call(lookup, { o: owner, r: name, n: Number(number) });
  } catch {
    return undefined;
  }
  const pr =
    isRecord(looked) && isRecord(looked.data) && isRecord(looked.data.repository) && isRecord(looked.data.repository.pullRequest)
      ? looked.data.repository.pullRequest
      : undefined;
  if (!pr || typeof pr.id !== "string" || !("autoMergeRequest" in pr)) return undefined;
  // An OMITTED `mergeQueueEntry` is not a verified absence — only an explicit `null` is.
  const inQueue = "mergeQueueEntry" in pr ? pr.mergeQueueEntry != null : null;
  return { id: pr.id, armed: pr.autoMergeRequest != null, inQueue };
}

/** Whether GitHub will still land the PR on its own (issue #1140 operator decision): `true` when an
 * auto-merge request is armed OR the PR sits in the native merge queue, `false` when verifiably
 * neither, `null` when unknown (no transport / unreadable). Gates reclaiming an expired native merge
 * reservation: only a verified `false` lets it expire. */
export async function nativeMergeArmed(
  repo: string,
  number: number | string,
  token: string,
  timeoutMs = 15_000,
): Promise<boolean | null> {
  const call = await strictGraphql(token, timeoutMs);
  if (call === null) return null;
  const state = await readNativeMergeArm(call, repo, number, true);
  if (state === undefined) return null;
  return state.armed ? true : state.inQueue;
}

/** Read GROUND-TRUTH native-merge-queue membership for a PR the merge loop enqueued (parked at
 * `wait-landed`), so an eviction is OBSERVED rather than inferred from `mergeStateStatus` (which
 * cannot see a CI-on-`merge_group` eviction — the head reverts to BLOCKED/UNSTABLE/CLEAN, never
 * DIRTY). Returns:
 *   • `true`  — the PR is currently enrolled in the base branch's native GitHub merge queue.
 *   • `false` — the base branch HAS a native merge queue but the PR is NO LONGER in it (a genuine
 *     eviction: CI failed on the speculative `merge_group` commit, the base moved, or a manual
 *     dequeue).
 *   • `null`  — indeterminate: no usable transport / a transport error, OR the base branch has no
 *     native merge queue at all (a Mergify/plain-merge repo whose "queued" classification came from
 *     an ambiguous signal — #556). We gate on `repository.mergeQueue` existing first so a
 *     perpetually-null `mergeQueueEntry` on such a repo is never mistaken for an eviction; the
 *     `landedWaitTimeout` human backstop covers the genuinely-never-lands case there.
 * Never throws — any failure degrades to `null` so the poller keeps waiting rather than falsely
 * evicting a still-legitimately-queuing PR. */
export async function fetchMergeQueueMembership(
  repo: string,
  number: number | string,
  baseBranch: string,
  token: string,
): Promise<boolean | null> {
  if (!baseBranch) return null; // can't scope `mergeQueue(branch:)` without the base ref → stay conservative
  const [owner, name] = repo.split("/");
  const query = withRateLimitCost(
    "query($o:String!,$r:String!,$n:Int!,$b:String!){repository(owner:$o,name:$r){" +
      "mergeQueue(branch:$b){id}pullRequest(number:$n){mergeQueueEntry{id}}}}",
  );
  const mode = githubTransport();
  const useGhHere = mode === "gh" || (mode === "auto" && (await isGhAvailable()));
  if (!useGhHere && !token) return null;
  try {
    let payload: MergeQueueMembershipResponse;
    if (useGhHere) {
      const out = await runGh([
        "api",
        "graphql",
        "-f",
        `query=${query}`,
        "-f",
        `o=${owner}`,
        "-f",
        `r=${name}`,
        "-F",
        `n=${number}`,
        "-f",
        `b=${baseBranch}`,
      ], { site: "github.fetch-merge-queue-membership" });
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      payload = JSON.parse(out) as MergeQueueMembershipResponse;
    } else {
      const r = await githubFetch("https://api.github.com/graphql", { site: "github.fetch-merge-queue-membership",
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ query, variables: { o: owner, r: name, n: Number(number), b: baseBranch } }),
      });
      if (!r.ok) return null;
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      payload = (await r.json()) as MergeQueueMembershipResponse;
    }
    // ANY GraphQL error (even a partial one alongside readable data) makes absence unverifiable: a
    // field-level failure nulls `mergeQueueEntry` exactly like a genuine removal (PR #1314 review).
    if (Array.isArray(payload.errors) && payload.errors.length > 0) return null;
    const repository = payload.data?.repository;
    if (!repository) return null; // unreadable / GraphQL error → indeterminate
    // No native merge queue on this base branch → an eviction is unobservable here (Mergify/plain).
    if (!repository.mergeQueue) return null;
    // A missing `pullRequest` (partial GraphQL `data` alongside `errors`, or an unreadable PR) is
    // NOT an eviction — treat it as indeterminate so a transport hiccup can't thrash `arm-merge`.
    const pr = repository.pullRequest;
    if (pr == null) return null;
    // An OMITTED `mergeQueueEntry` field is not a verified absence — only an explicit `null` is.
    if (!Object.hasOwn(pr, "mergeQueueEntry")) return null;
    // Native queue exists and the PR is readable: enrolled iff it still carries a live queue entry.
    return pr.mergeQueueEntry != null;
  } catch {
    // A transport/parse failure must not falsely evict — stay conservative.
    return null;
  }
}

/** GraphQL response for the per-check triggering-event enrichment. Each `CheckRun` carries its
 * immutable `databaseId` plus its `checkSuite.workflowRun.event` (e.g. `pull_request` / `push`); a
 * `StatusContext` (or a CheckRun whose suite/run is unreadable) contributes no event. `pageInfo`
 * drives the pagination loop (`contexts(first:100)` is per-page, so >100 contexts need the cursor). */
interface CheckEventsResponse {
  data?: {
    repository?: {
      pullRequest?: {
        commits?: {
          nodes?: {
            commit?: {
              oid?: string;
              statusCheckRollup?: {
                contexts?: { nodes?: unknown[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null } | null;
              } | null;
            };
          }[];
        };
      } | null;
    } | null;
  } | null;
}

/** Stamp each rollup entry's `event` from the GraphQL `statusCheckRollup.contexts` nodes, joining by
 * the run's IMMUTABLE identity — never by array position (PR #957 review): the `gh pr view` read and
 * this GraphQL read are two SEPARATE GitHub calls that can observe different runs or heads, so index
 * `i` in one is not reliably run `i` in the other, and a positional join can stamp one run's event
 * onto another (the name guard cannot catch it for duplicate `build` names, re-creating the very
 * cross-event collapse #955 fixed). The join key is the CheckRun `databaseId` — but the CLI's
 * `statusCheckRollup` exporter omits the id, so the join is two-step: (1) bucket BOTH sides by
 * `(name, startedAt)` — a run's start instant plus its display name identifies one run within a
 * head — then (2) stamp the node's `event` (and `databaseId`, so a later reader can re-join) onto
 * every rollup entry in the matching bucket. A bucket whose sizes disagree between the two reads is
 * left event-less (the reads observed different run sets — stamping anything would risk a
 * cross-run stamp), as is any entry with no matching bucket. Mutates `rollup` in place. Exported for
 * the transport regression test. */
export function applyRollupEvents(rollup: RollupEntry[], nodes: unknown[]): void {
  /** The within-a-head identity of one run: its display name + start instant. Two reruns of one
   * check start at different instants; two different checks have different names — so the pair
   * singles out one run unless the two reads genuinely disagree (handled by the size check). */
  const bucketKey = (name: string, startedAt: string): string => `${name.length}:${name}${startedAt}`;
  type Stamp = Pick<RollupEntry, "event" | "databaseId" | "appId" | "workflowId" | "runNumber" | "runAttempt" | "runStatus" | "suiteCreatedAt">;
  const nodeBuckets = new Map<string, Stamp[]>();
  const byUrl = new Map<string, Stamp | null>(); // null = duplicate URL → ambiguous, never joined
  for (const node of nodes) {
    if (typeof node !== "object" || node === null) continue;
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const n = node as {
      __typename?: string;
      databaseId?: number | null;
      name?: string;
      startedAt?: string | null;
      detailsUrl?: string | null;
      checkSuite?: { createdAt?: string | null; status?: string | null; app?: { databaseId?: number | null } | null; workflowRun?: { event?: string | null; runNumber?: number | null; runAttempt?: number | null; workflow?: { databaseId?: number | null } | null } | null } | null;
    };
    if (n.__typename !== "CheckRun") continue; // a StatusContext carries no triggering event
    const run = n.checkSuite?.workflowRun;
    const rawEvent = run?.event;
    const event = typeof rawEvent === "string" && rawEvent.trim() !== "" ? rawEvent : undefined;
    const appId = n.checkSuite?.app?.databaseId;
    // A non-Actions app's run has no workflow event but still has its app identity (PR #1396).
    if (event === undefined && typeof appId !== "number") continue; // unreadable run — nothing to stamp
    const stamp: Stamp = {
      ...(event !== undefined ? { event } : {}),
      ...(typeof n.databaseId === "number" ? { databaseId: n.databaseId } : {}),
      ...(typeof appId === "number" ? { appId } : {}),
      ...(typeof n.checkSuite?.createdAt === "string" ? { suiteCreatedAt: n.checkSuite.createdAt } : {}),
      ...(typeof run?.workflow?.databaseId === "number" ? { workflowId: run.workflow.databaseId } : {}),
      ...(typeof run?.runNumber === "number" ? { runNumber: run.runNumber } : {}),
      ...(typeof run?.runAttempt === "number" ? { runAttempt: run.runAttempt } : {}),
      ...(typeof n.checkSuite?.status === "string" ? { runStatus: n.checkSuite.status } : {}),
    };
    if (typeof n.detailsUrl === "string" && n.detailsUrl !== "") {
      byUrl.set(n.detailsUrl, byUrl.has(n.detailsUrl) ? null : stamp);
    }
    const name = n.name ?? "";
    const startedAt = typeof n.startedAt === "string" ? n.startedAt : "";
    const bucket = nodeBuckets.get(bucketKey(name, startedAt)) ?? [];
    bucket.push(stamp);
    nodeBuckets.set(bucketKey(name, startedAt), bucket);
  }
  const stampEntry = (entry: RollupEntry, stamp: Stamp): void => {
    Object.assign(entry, stamp); // a stamp only carries the fields its node had
  };
  const rollupBuckets = new Map<string, RollupEntry[]>();
  for (const entry of rollup) {
    // (1) Immutable identity: the details URL embeds the run/job id and is present in BOTH reads.
    const url = entry.detailsUrl;
    if (typeof url === "string" && url !== "" && byUrl.has(url)) {
      const stamp = byUrl.get(url);
      if (stamp) {
        stampEntry(entry, stamp);
        continue; // joined by identity — never fall back to the heuristic bucket
      }
      // A SHARED url (e.g. an external app's one dashboard link for several checks) identifies
      // nothing: fall through to the `(name, startedAt)` bucket instead of dropping the app id.
    }
    const name = entry.name || entry.workflowName || "";
    const startedAt = entry.startedAt ?? "";
    const bucket = rollupBuckets.get(bucketKey(name, startedAt)) ?? [];
    bucket.push(entry);
    rollupBuckets.set(bucketKey(name, startedAt), bucket);
  }
  // (2) Fallback for entries without a joinable URL: a `(name, startedAt)` bucket. NEVER assign by
  // position within a multi-run bucket (PR #957 review) — stamp only when the bucket sizes agree AND
  // every node in it carries the SAME event, so the stamp is order-independent. A mixed-event
  // multi-run bucket stays event-less rather than risk swapping events across runs.
  for (const [key, entries] of rollupBuckets) {
    const nodeBucket = nodeBuckets.get(key);
    if (nodeBucket === undefined || nodeBucket.length !== entries.length) continue;
    if (nodeBucket.length === 1) {
      stampEntry(entries[0], nodeBucket[0]);
      continue;
    }
    const event = nodeBucket[0].event;
    if (event === undefined || !nodeBucket.every((st) => st.event === event)) continue;
    for (const entry of entries) entry.event = event; // databaseId / appId are ambiguous here — not stamped
  }
}

/** The ONE GraphQL page query reading each check-run's triggering event (PR #957). Shared by the
 * merge loop ({@link enrichRollupEvents}) and the readiness probe so the two can never drift; its
 * brace balance is pinned by a unit test (a malformed query is rejected by GitHub and silently
 * leaves the rollup event-less). */
export const CHECK_EVENTS_QUERY = withRateLimitCost(
  "query($o:String!,$r:String!,$n:Int!,$after:String){repository(owner:$o,name:$r){pullRequest(number:$n){" +
  `${LAST_READY_FIELD} ` +
  "commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:100,after:$after){nodes{" +
  "__typename ... on CheckRun{databaseId name startedAt detailsUrl checkSuite{createdAt status app{databaseId} workflowRun{event runNumber runAttempt workflow{databaseId}}}}}" +
  "pageInfo{hasNextPage endCursor}}}}}}}}}",
);

/** Populate each rollup entry's `event` from GraphQL, because the `gh pr view --json
 * statusCheckRollup` exporter omits it (cli/cli `api/export_pr.go`) — without it every run takes the
 * name-only gate fallback and a green `push` run collapses away a red required `pull_request` run of
 * the same name, leaving #955 unfixed on the real transport (PR #957 review). The event lives at
 * `CheckRun.checkSuite.workflowRun.event` (there is no `CheckRun.event` field). Pages the contexts
 * connection to exhaustion (`pageInfo.endCursor`) so >100 checks are all enriched, and verifies the
 * read observed the SAME head SHA as the rollup (`headSha`) before stamping — a head that moved
 * between the two reads aborts the stamp rather than joining across heads. Never throws and never
 * blocks the read: any transport/parse failure leaves the rollup event-less (pre-#955 behaviour)
 * rather than wedging the merge loop. Mutates `rollup` in place. Returns when the PR was last marked
 * ready (issue #2051): `null` = never, `undefined` = unread. */
export async function enrichRollupEvents(
  repo: string,
  number: number | string,
  rollup: RollupEntry[],
  headSha?: string,
): Promise<string | null | undefined> {
  if (rollup.length === 0) return undefined;
  let lastReadyAt: string | null | undefined;
  const [owner, name] = repo.split("/");
  const nodes: unknown[] = [];
  let after: string | null = null;
  try {
    // Page the contexts connection to exhaustion: `first:100` returns one page, and a PR with >100
    // contexts would leave every later page event-less (cross-event failures hidden there) and split
    // a same-event cancelled/rerun pair across the boundary into two gates (PR #957 review).
    for (;;) {
      const query = CHECK_EVENTS_QUERY;
      const args = ["api", "graphql", "-f", `query=${query}`, "-f", `o=${owner}`, "-f", `r=${name}`, "-F", `n=${number}`];
      if (after !== null) args.push("-f", `after=${after}`);
      const out = await runGh(args, { site: "github.enrich-rollup-events" });
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      const payload = JSON.parse(out) as CheckEventsResponse;
      const commit = payload.data?.repository?.pullRequest?.commits?.nodes?.[0]?.commit;
      lastReadyAt = parseLastReadyAt(payload.data?.repository?.pullRequest);
      // Head-pin: the rollup came from an earlier `gh pr view` read; if the head moved since, these
      // contexts belong to a DIFFERENT head — stamping them would join events across heads.
      if (typeof headSha === "string" && headSha !== "" && commit?.oid !== undefined && commit.oid !== headSha) return undefined;
      const contexts = commit?.statusCheckRollup?.contexts;
      nodes.push(...(contexts?.nodes ?? []));
      const pageInfo = contexts?.pageInfo;
      if (pageInfo?.hasNextPage !== true || typeof pageInfo.endCursor !== "string" || pageInfo.endCursor === "") break;
      after = pageInfo.endCursor;
    }
  } catch {
    return undefined; // a transport/parse hiccup leaves the rollup event-less (conservative name-only gates)
  }
  applyRollupEvents(rollup, nodes);
  return lastReadyAt;
}

// ── Tick-scoped PR snapshot (issue #1344) ─────────────────────────────────────────────────────
// The ONE process-wide snapshot cache. The poller refreshes it once per pass
// ({@link prefetchPrSnapshots}); every `fetchPrState` caller — poller stages and in-process workers
// alike — reads through it, so a second stage reading the same PR in one tick makes no network call.

/** The process-wide snapshot store (exported for tests / diagnostics). */
export const prSnapshots = new PrSnapshotStore();

/** Run a GitHub write to one PR under the snapshot write fence (#1344): the cached snapshot is
 * dropped before the write AND after it settles, and no read overlapping the write may cache its
 * (possibly pre-write) result. The ONE path every PR-mutating helper goes through, so it is also where
 * a restored app refuses them (issue #2041). */
export async function withPrWrite<T>(repo: string, number: number | string, write: () => Promise<T>): Promise<T> {
  assertRestoreEnded();
  const end = prSnapshots.beginWrite(repo, number);
  try {
    return await write();
  } finally {
    end();
  }
}

/** Marks the poller's pass (issue #1344): inside it, `fetchPrState` reuses any snapshot validated
 * since the pass started (the prefetch), however long the sequential stages take. In-process
 * workers run outside this scope and keep the store's short freshness bound. */
const pollPassScope = new AsyncLocalStorage<{ startedAt: number }>();
/** Longest a pass may keep reusing its snapshots (a pathologically slow pass still re-reads). */
export const POLL_PASS_SNAPSHOT_MAX_MS = 10 * 60_000;

/** Run one poller pass under the pass-scoped snapshot lifetime. */
export function runInPollPass<T>(fn: () => Promise<T>): Promise<T> {
  return pollPassScope.run({ startedAt: prSnapshots.now() }, fn);
}

/** The freshness bound for a cached-snapshot read in the current async context. */
function snapshotMaxAgeMs(): number {
  const pass = pollPassScope.getStore();
  if (!pass) return prSnapshots.maxAgeMs;
  const sincePass = prSnapshots.now() - pass.startedAt;
  return sincePass <= POLL_PASS_SNAPSHOT_MAX_MS ? Math.max(prSnapshots.maxAgeMs, sincePass) : prSnapshots.maxAgeMs;
}

/** The real GraphQL transport for snapshot reads, on the gh CLI (`gh api graphql -i`, so the
 * response headers feed the `graphql` quota pool even on gh) or the token transport. A payload
 * carrying `errors` is RETURNED (the batch reader decides what is fatal); a transport failure throws. */
export function snapshotGraphqlPost(token: string): GraphqlPost {
  return async (rawQuery, ctx) => {
    // Cost every snapshot read (fingerprint/full/single) before either transport branch (issue #1345).
    const query = withRateLimitCost(rawQuery);
    // `ctx.site` is the caller's call-site label for per-site quota instrumentation (issue #1345).
    const site = ctx?.site || "github.pr-snapshot";
    if (await useGh()) {
      const r = await runGhIncluding(["api", "graphql", "-i", "-f", `query=${query}`], { site });
      const parsed = parseGhIncludeOutput(r.stdout);
      const bag = { get: (k: string) => parsed.headers.get(k.toLowerCase()) ?? null };
      if (parsed.status !== null) recordGithubQuota(bag);
      // A non-2xx HTTP response (429/5xx/403 with a REST-style `message` body) is a transport failure:
      // throw it classified (status + Retry-After) rather than handing it on as an empty payload. A
      // HTTP-200 GraphQL error payload (gh exits non-zero for it too) IS returned for batch handling.
      if (parsed.status !== null ? parsed.status < 200 || parsed.status > 299 : !r.ok) throw ghIncludeError(r.stdout, r.stderr, new Date(), r.timedOut);
      let payload: unknown;
      try {
        payload = JSON.parse(parsed.body);
      } catch {
        throw r.ok ? new GithubReadError("gh api graphql: unparseable response") : ghIncludeError(r.stdout, r.stderr, new Date(), r.timedOut);
      }
      return { payload, headers: bag };
    }
    if (!token) throw new GithubReadError("no GitHub transport available for the PR snapshot");
    const res = await githubFetch("https://api.github.com/graphql", { site,
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ query }),
    });
    if (!res.ok) throw await githubHttpErrorFrom(res);
    return { payload: await res.json(), headers: res.headers };
  };
}

/** Build this pass's snapshot set for the tracked PRs (one fingerprint query per repo chunk, full
 * reads only for changed PRs). Runs on the gh transport only — the token transport keeps its REST
 * single-PR read. Never throws: a failed prefetch (e.g. RATE_LIMITED, classified transient by the
 * shared classifier) leaves stages on their single-PR reads. `post` is injectable for tests. */
export async function prefetchPrSnapshots(
  refs: PrRef[],
  token: string,
  opts: { post?: GraphqlPost; site?: string; retain?: boolean } = {},
): Promise<RefreshStats | null> {
  // `retain: false` (issue #1421 review-only sweep) refreshes a SUBSET without evicting the rest.
  if (opts.retain !== false) prSnapshots.retain(refs);
  if (!opts.post && !(await useGh())) return null;
  try {
    return await refreshPrSnapshots(prSnapshots, opts.post ?? snapshotGraphqlPost(token), refs, { site: opts.site ?? "poller" });
  } catch (err) {
    console.warn(`[poller] PR snapshot prefetch failed (stages fall back to single reads): ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** Derive the canonical {@link PrState} view from a snapshot. `null` = an ambiguous merge signal
 * (UNKNOWN, never a liveness verdict). Exported for the equivalence tests. */
export async function prStateFromSnapshot(
  snap: PrSnapshot,
  token: string,
  opts?: { withMergeQueue?: boolean; withReviewThreads?: boolean },
): Promise<PrState | null> {
  const rollup: RollupEntry[] = snap.rollup;
  if (isAmbiguousMergeSignal({ state: snap.state, mergedAt: snap.mergedAt })) return null;
  const merged = isConfirmedMerged({ state: snap.state, mergedAt: snap.mergedAt });
  let mergeQueueEntry: boolean | null = null;
  if (opts?.withMergeQueue) {
    if (snap.mergeQueueProbed) mergeQueueEntry = snap.mergeQueueEntry;
    else {
      const epoch = prSnapshots.epoch(snap.repo, snap.number);
      mergeQueueEntry = await fetchMergeQueueMembership(snap.repo, snap.number, snap.baseRefName ?? "", token);
      // Cache a definitive probe so later stages reuse it (indeterminate `null` is re-probed).
      if (mergeQueueEntry !== null) prSnapshots.recordMergeQueue(snap, mergeQueueEntry, epoch);
    }
  }
  const unresolvedThreads = !opts?.withReviewThreads
    ? -1
    : snap.unresolvedThreads !== null
      ? snap.unresolvedThreads
      : await countUnresolvedThreads(snap.repo, snap.number, token, opts); // > one capped page → full paged read
  return {
    merged,
    state: merged ? "merged" : (snap.state ?? "").toUpperCase() === "CLOSED" ? "closed" : "open",
    mergeStateStatus: snap.mergeStateStatus,
    ...headCheckFields(rollup),
    ...postReadyFields(rollup, snap.lastReadyAt),
    baseRefName: snap.baseRefName ?? null,
    isDraft: snap.isDraft,
    headRefOid: snap.headRefOid,
    mergeQueueEntry,
    unresolvedThreads,
  };
}

/**
 * Read a PR's live state. On the gh transport this is a thin VIEW over the tick-scoped
 * {@link prSnapshots} (issue #1344): a snapshot confirmed within the freshness bound is reused with
 * no network call; otherwise ONE single-PR read through the same fragment. `fresh: true` bypasses
 * the cache (a correctness-critical read, e.g. right before a merge). A head with more contexts
 * than one capped page falls back to the paged legacy read so no check is ever hidden.
 */
export async function fetchPrState(
  repo: string,
  number: number | string,
  token: string,
  opts?: { withMergeQueue?: boolean; withReviewThreads?: boolean; fresh?: boolean; post?: GraphqlPost },
): Promise<PrState | null> {
  if (opts?.post || (await useGh())) {
    const n = Number(number);
    let snap = opts?.fresh ? null : prSnapshots.get(repo, n, snapshotMaxAgeMs());
    if (snap === null) snap = await fetchPrSnapshot(prSnapshots, opts?.post ?? snapshotGraphqlPost(token), repo, n);
    if (snap?.rollupComplete) return prStateFromSnapshot(snap, token, opts);
    if (opts?.post) return null;
    return fetchPrStateGhPaged(repo, number, token, opts);
  }
  return fetchPrStateToken(repo, number, token, opts);
}

/** The paged gh read (`gh pr view` + paged event enrichment) — only for a head whose contexts
 * exceed one snapshot page. */
async function fetchPrStateGhPaged(
  repo: string,
  number: number | string,
  token: string,
  opts?: { withMergeQueue?: boolean; withReviewThreads?: boolean },
): Promise<PrState | null> {
  {
    const out = await runGh([
      "pr",
      "view",
      String(number),
      "--repo",
      repo,
      "--json",
      "state,mergedAt,mergeStateStatus,statusCheckRollup,isDraft,headRefOid,baseRefName",
    ], { site: "github.fetch-pr-state" });
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const j = JSON.parse(out) as {
      state?: string;
      mergedAt?: string | null;
      mergeStateStatus?: string;
      statusCheckRollup?: RollupEntry[];
      isDraft?: boolean;
      headRefOid?: string | null;
      baseRefName?: string | null;
    };
    const rollup = j.statusCheckRollup ?? [];
    // The `gh pr view --json statusCheckRollup` exporter does NOT emit a run's triggering `event`
    // (cli/cli `api/export_pr.go` projects only name/status/conclusion/timestamps/workflowName), so a
    // raw rollup would take the name-only fallback and a green `push` run would still hide a red
    // `pull_request` run of the same name — leaving #955 unfixed on the real transport. Enrich each
    // entry with its event (GraphQL `CheckRun.checkSuite.workflowRun.event`) before grouping.
    const lastReadyAt = await enrichRollupEvents(repo, number, rollup, j.headRefOid ?? undefined);
    // A partial/contradictory merge signal is an UNKNOWN read, never a closed/open liveness verdict.
    if (isAmbiguousMergeSignal({ state: j.state ?? null, mergedAt: j.mergedAt ?? null })) return null;
    // ONE canonical merge predicate (issue #1222): state MERGED AND a mergedAt.
    const merged = isConfirmedMerged({ state: j.state ?? null, mergedAt: j.mergedAt ?? null });
    // Probe native-queue membership only for the queued-PR reconciliation (block 4) — it is an extra
    // GraphQL round-trip, so every other caller leaves `mergeQueueEntry` null (unprobed).
    const mergeQueueEntry = opts?.withMergeQueue
      ? await fetchMergeQueueMembership(repo, number, j.baseRefName ?? "", token)
      : null;
    const unresolvedThreads = await countUnresolvedThreads(repo, number, token, opts);
    return {
      merged,
      state: merged ? "merged" : (j.state ?? "").toUpperCase() === "CLOSED" ? "closed" : "open",
      mergeStateStatus: (j.mergeStateStatus || "UNKNOWN").toUpperCase(),
      ...headCheckFields(rollup),
      ...postReadyFields(rollup, lastReadyAt),
      baseRefName: j.baseRefName ?? null,
      isDraft: !!j.isDraft,
      headRefOid: j.headRefOid ?? null,
      mergeQueueEntry,
      unresolvedThreads,
    };
  }
}

/** The token-transport (REST) single-PR read. */
async function fetchPrStateToken(
  repo: string,
  number: number | string,
  token: string,
  opts?: { withMergeQueue?: boolean; withReviewThreads?: boolean },
): Promise<PrState | null> {
  if (!token) return null;
  const r = await githubFetch(`https://api.github.com/repos/${repo}/pulls/${number}`, { site: "github.fetch-pr-state",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
  });
  if (!r.ok) throw await githubHttpErrorFrom(r);
  // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
  const j = (await r.json()) as {
    merged?: boolean;
    merged_at?: string | null;
    state?: string;
    mergeable_state?: string;
    draft?: boolean;
    head?: { sha?: string | null };
    base?: { ref?: string | null };
  };
  const restView = restMergeView(j);
  // REST `merged:true` on a non-closed PR, or a partial/contradictory signal → UNKNOWN (never abandon).
  if (restView === null) return null;
  const restMerged = isConfirmedMerged(restView);
  const mergeQueueEntry = opts?.withMergeQueue
    ? await fetchMergeQueueMembership(repo, number, j.base?.ref ?? "", token)
    : null;
  return {
    // The single-PR GET returns a `merged` boolean (unlike the list endpoint); normalised to the gh
    // shape and judged by the ONE canonical `isConfirmedMerged` (merged AND merged_at).
    merged: restMerged,
    // REST reports a merged PR as `state:"closed"` too, so `merged` disambiguates: a `closed` PR
    // here is genuinely closed WITHOUT merging (e.g. superseded) — the #342 abandon case.
    state: restMerged ? "merged" : (j.state ?? "").toLowerCase() === "closed" ? "closed" : "open",
    mergeStateStatus: normalizeMergeState(j.mergeable_state ?? "unknown"),
    failingChecks: -1, // REST here doesn't enumerate checks → classifier treats BLOCKED as "wait"
    failingCheckNames: [], // …and the CI-fix agent gets no per-check list in token mode
    totalChecks: -1, // …and the fresh-head-run remedy stays conservative (never reopens blind)
    presentCheckNames: [], // …can't enumerate checks in token mode → no required-check presence signal
    pendingCheckNames: [], // …no per-check pending signal either → classifier degrades to today's switch
    checkGateConclusions: {}, // …no per-gate conclusions → protocol-aware gate falls through in token mode
    isDraft: !!j.draft,
    headRefOid: j.head?.sha ?? null,
    mergeQueueEntry, // native-queue membership (GraphQL), probed only for block-4 reconciliation
    unresolvedThreads: await countUnresolvedThreads(repo, number, token, opts),
  };
}

/** Sentinel for an OPTED-IN review-threads probe that FAILED (PR #922 review). Distinct from the
 * `-1` "not probed" sentinel: `-1` means the caller never asked (threads are not part of its
 * verdict — the pre-#921 default); `THREAD_PROBE_FAILED` means the caller asked and the read
 * errored, so the unresolved-thread count is UNKNOWN. Both are not-merge-ready, but a failed
 * opted-in read must never be conflated with an unprobed one — a CLEAN PR whose probe errored
 * must NOT classify `ready` and merge over threads that were never verified resolved. */
export const THREAD_PROBE_FAILED = -2;

/** Count a PR's unresolved review threads for the BLOCKED-cause classification (issue #921), but
 * ONLY when the caller opted in (`withReviewThreads: true`) — it is an extra GraphQL round-trip, so
 * every other caller keeps `-1` ("not probed"), the conservative value that leaves
 * {@link classifyMergeability} on its pre-#921 behaviour.
 *
 * Failure semantics (PR #922 review): the two `-1`-producing cases are NOT interchangeable, so an
 * OPTED-IN read that fails does NOT collapse to the unprobed `-1` sentinel — it returns
 * {@link THREAD_PROBE_FAILED} (`-2`) instead. `-1` means "this caller never asked, so threads are
 * not part of its verdict" (the pre-#921 default); `-2` means "this caller asked and the read
 * failed, so the thread count is UNKNOWN". The classifier treats both as not-merge-ready, but a
 * failed opted-in read must never be mistaken for an unprobed one — otherwise a CLEAN PR whose
 * thread probe errored would classify `ready` and merge over threads that were never verified
 * resolved. */
async function countUnresolvedThreads(
  repo: string,
  number: number | string,
  token: string,
  opts?: { withReviewThreads?: boolean },
): Promise<number> {
  if (!opts?.withReviewThreads) return -1; // not probed — threads are not part of this caller's verdict
  const threads = await fetchReviewThreads(repo, number, token).catch(() => null);
  if (threads === null) return THREAD_PROBE_FAILED; // opted in but the read failed → UNKNOWN, not unprobed
  return threads.filter((t) => !t.isResolved).length;
}

/** Map a PR's live GitHub state to one **liveness** verdict shared by both durable loops (merge +
 * convergence), so neither can ever escalate against a non-open PR (#342):
 *
 *   • `open`     — proceed with the normal protocol.
 *   • `merged`   — already landed (out-of-band); complete the loop as merged.
 *   • `closed`   — closed on GitHub WITHOUT merging (e.g. superseded); the PR can never merge, so
 *                  the loop must **abandon** (terminate) it — NOT escalate a merge no human can
 *                  complete. This is terminal state, not a human decision.
 *   • `unknown`  — a transport hiccup left us without live state (`fetchPrState` returned null);
 *                  stay conservative and fall through to the normal path rather than abandoning a
 *                  PR we could not read.
 *
 * Deriving all three from one source keeps a single canonical liveness gate instead of each loop
 * re-implementing `pre?.merged`/closed checks against drifting field names. */
export function classifyPrLiveness(pre: PrState | null): "open" | "merged" | "closed" | "unknown" {
  if (!pre) return "unknown";
  if (isMergedOnGitHub(pre)) return "merged";
  if (pre.state === "closed") return "closed";
  return "open";
}

/** The failing check-run names of commit `sha` via REST (for the token transport, whose PR read
 *  cannot enumerate checks — issue #1465 eviction classification). Null when unreadable or when the
 *  list is truncated (more than 100 runs): an incomplete list is unknown, never "green". */
export async function fetchCommitFailingChecks(repo: string, sha: string, token: string, timeoutMs = 15_000): Promise<string[] | null> {
  if (!token || sha === "") return null;
  const r = await githubFetch(`https://api.github.com/repos/${repo}/commits/${sha}/check-runs?per_page=100`, {
    site: "github.fetch-commit-checks",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw await githubHttpErrorFrom(r);
  // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
  const j = (await r.json()) as { total_count?: number; check_runs?: { name?: string; conclusion?: string | null }[] };
  const runs = j.check_runs ?? [];
  if (typeof j.total_count === "number" && j.total_count > runs.length) return null;
  // One canonical failure set for both transports (STALE included).
  return [...new Set(runs.filter((c) => HARD_FAILURE_CONCLUSIONS.has((c.conclusion ?? "").toUpperCase()) && (c.name ?? "") !== "").map((c) => c.name ?? ""))];
}

/** The changed file paths of a PR (for the D2 conflict-scan, #58). `gh` returns them directly;
 * the token transport pages `/pulls/{n}/files` (100/page, capped). Returns `null` when no
 * transport is usable (idle), an empty array for a PR with no files. */
export async function fetchPrFiles(
  repo: string,
  number: number | string,
  token: string,
  timeoutMs?: number,
): Promise<string[] | null> {
  // `timeoutMs` (optional; absent = unbounded) bounds the whole read: the gh child is killed, and ONE
  // AbortSignal spans every token-mode page request and body read (#1137 review: the overlap pass
  // awaits this under the repo-wide overlap lock, so a stalled request must not hold it).
  const signal = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
  if (await useGh() && githubHttpClientEnabled() && (await sharedGithubHttpClient().hasToken(signal))) {
    const files: string[] = [];
    for (let page = 1; page <= 5; page++) {
      const r = await readViaHttpClientPage(`repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`, { site: "github.fetch-pr-files", ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(signal ? { signal } : {}) });
      // Fail CLOSED on an unavailable or malformed page: treating it as empty would silently return a
      // partial list (e.g. a 401-refresh that lost the token mid-pager) and miss an overlap.
      if (r === undefined) throw new Error(`github pr files unavailable: ${repo}#${number} page ${page} could not be read`);
      if (!Array.isArray(r.json)) throw new Error(`github pr files malformed: ${repo}#${number} page ${page} is not an array`);
      const batch: unknown[] = r.json;
      for (const f of batch) if (typeof f === "object" && f !== null && "filename" in f && typeof f.filename === "string" && f.filename !== "") files.push(f.filename);
      // Fail CLOSED on truncation, exactly like the token pager: the cap still advertising `rel="next"`
      // means files beyond 500 were not read, and an incomplete list could miss an overlap.
      if (page === 5 && r?.hasNext) throw new Error(`github pr files truncated: ${repo}#${number} exceeds 500-file paging cap`);
      if (batch.length < 100 || !r?.hasNext) break;
    }
    return files;
  }
  if (await useGh()) {
    const out = await runGh(["pr", "view", String(number), "--repo", repo, "--json", "files"], { site: "github.fetch-pr-files", ...(timeoutMs === undefined ? {} : { timeoutMs }) });
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const j = JSON.parse(out) as { files?: { path?: string }[] };
    return (j.files ?? []).map((f) => f.path ?? "").filter((p) => p !== "");
  }
  if (!token) return null;
  const paths: string[] = [];
  // Cap the paging so a freak huge PR can't spin the scan; 5×100 files is far past any real slice.
  const MAX_PAGES = 5;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await githubFetch(
      `https://api.github.com/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`,
      { site: "github.fetch-pr-files",
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
        ...(signal === undefined ? {} : { signal }),
      },
    );
    if (!r.ok) throw await githubHttpErrorFrom(r);
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const batch = (await r.json()) as { filename?: string }[];
    for (const f of batch) if (f.filename) paths.push(f.filename);
    // A short final page means we've read every file — the list is complete.
    if (batch.length < 100) return paths;
    // A full page on the last allowed page is only truncated if GitHub says there's more. Trust the
    // `Link` header's `rel="next"` rather than page size, so an exact multiple of 100 (e.g. exactly
    // 500 files, no next page) is returned as complete instead of throwing a false positive. When
    // the cap genuinely truncates, throw so the caller can log-and-skip rather than recording
    // exclusions from an incomplete (under-approximated) file set that could miss real overlaps.
    if (page === MAX_PAGES && /<[^>]*>;\s*rel="next"/.test(r.headers.get("link") ?? "")) {
      throw new Error(
        `github pr files truncated: ${repo}#${number} exceeds ${MAX_PAGES * 100}-file paging cap`,
      );
    }
  }
  return paths;
}

/** Replace a PR's body (issue #1134: the overlap section). `null` when no transport is usable. */
export async function updatePrBody(
  repo: string,
  number: number | string,
  body: string,
  token: string,
  timeoutMs?: number,
): Promise<"updated" | null> {
  const path = `repos/${repo}/pulls/${number}`;
  if (await useGh()) {
    await runGh(["api", path, "-X", "PATCH", "-f", `body=${body}`], { site: "github.update-pr-body", ...(timeoutMs === undefined ? {} : { timeoutMs }) });
    return "updated";
  }
  if (!token) return null;
  const r = await githubFetch(`https://api.github.com/${path}`, { site: "github.update-pr-body",
    method: "PATCH",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
    },
    body: JSON.stringify({ body }),
    ...(timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
  });
  if (r.ok) return "updated";
  throw await githubHttpErrorFrom(r);
}

/** Replace a PR's title (issue #363: the conventional-title heal). `null` when no transport is usable. */
export async function updatePrTitle(
  repo: string,
  number: number | string,
  title: string,
  token: string,
  timeoutMs?: number,
): Promise<"updated" | null> {
  const path = `repos/${repo}/pulls/${number}`;
  if (await useGh()) {
    await runGh(["api", path, "-X", "PATCH", "-f", `title=${title}`], { site: "github.update-pr-title", ...(timeoutMs === undefined ? {} : { timeoutMs }) });
    return "updated";
  }
  if (!token) return null;
  const r = await githubFetch(`https://api.github.com/${path}`, { site: "github.update-pr-title",
    method: "PATCH",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
    },
    body: JSON.stringify({ title }),
    ...(timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
  });
  if (r.ok) return "updated";
  throw await githubHttpErrorFrom(r);
}

/** Retarget a PR onto a new base branch (issue #899: the dead-end-base auto-retarget). `null` when no transport is usable. */
export async function updatePrBase(
  repo: string,
  number: number | string,
  base: string,
  token: string,
  timeoutMs?: number,
): Promise<"updated" | null> {
  // Under the PR write fence: a snapshot cached against the OLD base (its CLEAN/check state) must not
  // be reused by the waiting_merge poller after the retarget.
  return await withPrWrite(repo, number, () => updatePrBaseUnfenced(repo, number, base, token, timeoutMs));
}

async function updatePrBaseUnfenced(
  repo: string,
  number: number | string,
  base: string,
  token: string,
  timeoutMs?: number,
): Promise<"updated" | null> {
  const path = `repos/${repo}/pulls/${number}`;
  if (await useGh()) {
    await runGh(["api", path, "-X", "PATCH", "-f", `base=${base}`], { site: "github.update-pr-base", ...(timeoutMs === undefined ? {} : { timeoutMs }) });
    return "updated";
  }
  if (!token) return null;
  const r = await githubFetch(`https://api.github.com/${path}`, { site: "github.update-pr-base",
    method: "PATCH",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
    },
    body: JSON.stringify({ base }),
    ...(timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
  });
  if (r.ok) return "updated";
  throw await githubHttpErrorFrom(r);
}

/** The PR head ref/sha for D3's trial-merge gate. `null` when no transport is usable. `headRepo` is
 * the head branch's OWNING repository as `owner/repo` — the FORK for a cross-repo PR, else the base
 * repo — so a caller that resolves the head ref (e.g. the no-progress head reader, #786) queries the
 * repository the head branch actually lives in, not the base repo (where a same-named branch would
 * resolve to an unrelated SHA). `null` when the head repository cannot be resolved (e.g. a deleted
 * fork). */
export async function fetchPrHead(
  repo: string,
  number: number | string,
  token: string,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ headRef: string | null; headSha: string | null; baseRef: string | null; headRepo: string | null; headDefaultBranch: string | null; maintainerCanModify?: boolean } | null> {
  // `timeoutMs` (optional; 0/absent = unbounded, the historical behaviour) bounds BOTH transports —
  // the gh subprocess, and the token-mode request INCLUDING its body read (one AbortSignal) — so an
  // awaited caller on the poll loop (Adopt's fork preflight, #1223) can never stall on a hung read.
  const timeoutMs = opts.timeoutMs ?? 0;
  // Both transports read the SAME REST pull object, so the head repository's `default_branch` (which
  // `gh pr view --json` cannot surface) reaches the fork classifier on either path (issue #1441).
  type PullHead = { head?: { ref?: string | null; sha?: string | null; repo?: { full_name?: string | null; default_branch?: string | null } | null }; base?: { ref?: string | null }; maintainer_can_modify?: boolean | null };
  const parse = (j: PullHead) => ({
    headRef: j.head?.ref ?? null,
    headSha: j.head?.sha ?? null,
    baseRef: j.base?.ref ?? null,
    headRepo: j.head?.repo?.full_name ?? null,
    headDefaultBranch: j.head?.repo?.default_branch ?? null,
    maintainerCanModify: j.maintainer_can_modify === true,
  });
  if (await useGh()) {
    const viaClient = await readViaHttpClient(`repos/${repo}/pulls/${number}`, { site: "github.fetch-pr-head", timeoutMs, ...(opts.signal ? { signal: opts.signal } : {}) });
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    if (viaClient !== undefined) return parse(viaClient as PullHead);
    const out = await runGh(["api", `repos/${repo}/pulls/${number}`, "-H", "Accept: application/vnd.github+json"], { site: "github.fetch-pr-head", timeoutMs, ...(opts.signal ? { signal: opts.signal } : {}) });
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    return parse(JSON.parse(out) as PullHead);
  }
  if (!token) return null;
  const r = await githubFetch(`https://api.github.com/repos/${repo}/pulls/${number}`, { site: "github.fetch-pr-head",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    ...fetchSignal(timeoutMs, opts.signal),
  });
  if (!r.ok) throw await githubHttpErrorFrom(r);
  // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
  return parse((await r.json()) as PullHead);
}

/** The head commit SHA of `branch` on `repo`, read from the git-ref endpoint
 * (`git/ref/heads/<branch>`) — the ref that GitHub updates ATOMICALLY with the push, unlike a PR
 * object's `head.sha`, which is an asynchronously-denormalized projection that can briefly report a
 * stale-but-valid SHA after a push. The no-progress guard (#786) reads this in preference to the PR
 * head so a lagging PR denormalization can never fabricate a no-advance escalation. `null` when the
 * branch does not exist (a 404) or no transport is usable; throws only on a genuine transport
 * failure. */
export async function fetchBranchHead(
  repo: string,
  branch: string,
  token: string,
  opts: { signal?: AbortSignal } = {},
): Promise<string | null> {
  // Honor the documented no-transport contract at this public boundary, exactly like the sibling
  // readers `fetchPrHead`/`fetchPrBase`: with no `gh` CLI and no token there is no usable transport,
  // which is the idle "unknown" case → `null`, NOT an exception. The internal `branchHeadSha` still
  // throws in that case for `ensureBaseBranch`'s callers, which treat a missing transport as a hard
  // failure; this wrapper's `Promise<string | null>` contract promises `null` instead.
  if (!(await useGh()) && !token) return null;
  return branchHeadSha(repo, branch, token, undefined, opts.signal);
}

/** The branch head SHA, or `null` ONLY when a successful read found no such ref (404) — issue #1198's
 *  absence proof. Unlike `fetchBranchHead`, a missing transport THROWS rather than returning `null`, so
 *  an unknown can never be mistaken for a confirmed absence. */
export async function fetchBranchHeadStrict(
  repo: string,
  branch: string,
  token: string,
  opts: { timeoutMs?: number } = {},
): Promise<string | null> {
  return branchHeadSha(repo, branch, token, opts.timeoutMs);
}

/** The PR's current base branch ref — the branch this PR would land *into*. `null` when no
 * transport is usable (idle). Used by the dead-end-base guard (#60) so we never land a PR into a
 * base that has itself already merged to the default branch. */
export async function fetchPrBase(
  repo: string,
  number: number | string,
  token: string,
): Promise<string | null> {
  if (await useGh()) {
    const out = await runGh(["pr", "view", String(number), "--repo", repo, "--json", "baseRefName"], { site: "github.fetch-pr-base" });
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const j = JSON.parse(out) as { baseRefName?: string };
    return j.baseRefName ?? null;
  }
  if (!token) return null;
  const r = await githubFetch(`https://api.github.com/repos/${repo}/pulls/${number}`, { site: "github.fetch-pr-base",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
  });
  if (!r.ok) throw await githubHttpErrorFrom(r);
  // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
  const j = (await r.json()) as { base?: { ref?: string } };
  return j.base?.ref ?? null;
}

const defaultBranchCache = new Map<string, { at: number; name: string | null }>();
const DEFAULT_BRANCH_TTL_MS = 5 * 60_000;

/** The repo's default branch (e.g. `main`), memoized per repo for 5 min. A PR that targets the
 * default branch can never be a dead-end, so the guard short-circuits on it. `null` when no
 * transport is usable. `opts.timeoutMs` (issue #1423) bounds the WHOLE lookup — the `gh` process, or
 * the REST request AND its body read under one shared signal — so a poll-path caller cannot stall. */
export async function fetchDefaultBranch(repo: string, token: string, opts: { timeoutMs?: number } = {}): Promise<string | null> {
  const hit = defaultBranchCache.get(repo);
  if (hit && Date.now() - hit.at < DEFAULT_BRANCH_TTL_MS) return hit.name;
  let name: string | null = null;
  if (await useGh()) {
    const out = await runGh(["repo", "view", repo, "--json", "defaultBranchRef"], { site: "github.fetch-default-branch", timeoutMs: opts.timeoutMs });
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const j = JSON.parse(out) as { defaultBranchRef?: { name?: string } };
    name = j.defaultBranchRef?.name ?? null;
  } else if (token) {
    const r = await githubFetch(`https://api.github.com/repos/${repo}`, { site: "github.fetch-default-branch", ...fetchSignal(opts.timeoutMs ?? 0),
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    });
    if (!r.ok) throw await githubHttpErrorFrom(r);
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const j = (await r.json()) as { default_branch?: string };
    name = j.default_branch ?? null;
  } else {
    return null; // no transport → leave the cache untouched so a later call can resolve it
  }
  defaultBranchCache.set(repo, { at: Date.now(), name });
  return name;
}

/** Test-only: drop the memoized default-branch entries so a suite can't leak a warmed cache
 * (which ignores transport/token state on a hit) into a test that expects a cold lookup. */
export function resetDefaultBranchCache(): void {
  defaultBranchCache.clear();
}

/** One PR opened from a branch: its number, target branch and state. */
export interface BranchPr {
  number: number;
  base: string;
  merged: boolean;
  open: boolean;
}

/** Every PR (up to 20) opened from `branch`, or `null` when no transport is usable. */
export async function listBranchPrs(repo: string, branch: string, token: string): Promise<BranchPr[] | null> {
  if (await useGh()) {
    const out = await runGh([
      "pr",
      "list",
      "--repo",
      repo,
      "--head",
      branch,
      "--state",
      "all",
      "--json",
      "number,state,baseRefName",
      "--limit",
      "20",
    ], { site: "github.base-branch-landed" });
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const arr = JSON.parse(out) as { number?: number; state?: string; baseRefName?: string }[];
    return arr.map((p) => ({
      number: typeof p.number === "number" ? p.number : 0,
      merged: (p.state ?? "").toUpperCase() === "MERGED",
      open: (p.state ?? "").toUpperCase() === "OPEN",
      base: p.baseRefName ?? "",
    }));
  }
  if (!token) return null;
  const owner = repo.split("/")[0];
  const r = await githubFetch(
    `https://api.github.com/repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=20`,
    { site: "github.base-branch-landed", headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" } },
  );
  if (!r.ok) throw await githubHttpErrorFrom(r);
  // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
  const arr = (await r.json()) as { number?: number; state?: string; merged_at?: string | null; base?: { ref?: string } }[];
  return arr.map((p) => ({
    number: typeof p.number === "number" ? p.number : 0,
    merged: Boolean(p.merged_at) || (p.state ?? "").toUpperCase() === "MERGED",
    open: (p.state ?? "").toLowerCase() === "open",
    base: p.base?.ref ?? "",
  }));
}

/** The coarse landing verdict over a branch's PRs (see {@link baseBranchLanded}). Pure. */
export function landedVerdict(prs: readonly BranchPr[], into?: string): "landed" | "landed-elsewhere" | "open" | "unknown" {
  // An OPEN PR from the branch is a live base even when an earlier PR from a reused branch name
  // merged: the open one's commits have not landed, so it is never treated as landed.
  if (prs.some((p) => p.open)) return "open";
  const merged = prs.filter((p) => p.merged);
  if (merged.length > 0) return !into || merged.some((p) => p.base === into) ? "landed" : "landed-elsewhere";
  return "unknown";
}

/** Whether a branch has already *landed* — i.e. it is the head of a `MERGED` PR. Returns:
 *   • `landed`           — a merged PR exists from this branch into `into` (when given)
 *   • `landed-elsewhere` — it merged, but only into some other branch (e.g. a still-open parent)
 *   • `open`             — an open PR exists from it (still alive)
 *   • `unknown`          — no PR references it, or no transport (ambiguous → never a dead-end)
 * This is branch-NAME evidence only: a reused branch name can report an older revision's merge.
 * The dead-end recovery therefore re-binds it to the revision that contains the child's fork point
 * (`bindLandingEvidence` in baseGuard.ts, issue #1777) before acting on it. */
export async function baseBranchLanded(
  repo: string,
  branch: string,
  token: string,
  into?: string,
): Promise<"landed" | "landed-elsewhere" | "open" | "unknown"> {
  const prs = await listBranchPrs(repo, branch, token);
  return prs === null ? "unknown" : landedVerdict(prs, into);
}

/** The commit SHAs of a PR (its own commits, as of its merge for a merged PR), or `null` when no
 * transport is usable, the list may be truncated (GitHub lists at most 250), or the PR's head was
 * force-pushed (its final list can hide dropped commits; see {@link prHeadRewritten}) — the caller must
 * then fail closed. Issue #1777: binds dead-end landing evidence to the landed revision. */
export async function fetchPrCommitShas(repo: string, number: number, token: string): Promise<string[] | null> {
  const path = `repos/${repo}/pulls/${number}/commits?per_page=100`;
  let pages: unknown;
  if (await useGh()) {
    pages = JSON.parse(await runGh(["api", "--paginate", "--slurp", path, "-H", "Accept: application/vnd.github+json"], { site: "github.pr-commits" }));
  } else if (token) {
    const all: unknown[] = [];
    for (let page = 1; page <= 3; page++) {
      const r = await githubFetch(`https://api.github.com/${path}&page=${page}`, {
        site: "github.pr-commits",
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      });
      if (!r.ok) throw await githubHttpErrorFrom(r);
      const j: unknown = await r.json();
      if (!Array.isArray(j)) return null;
      all.push(j);
      if (j.length < 100) break;
    }
    pages = all;
  } else {
    return null;
  }
  if (!Array.isArray(pages)) return null;
  const shas: string[] = [];
  for (const page of pages) {
    if (!Array.isArray(page)) return null;
    for (const c of page) {
      const sha: unknown = c && typeof c === "object" && "sha" in c ? c.sha : undefined;
      if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) return null;
      shas.push(sha);
    }
  }
  // GitHub caps this listing at 250 commits: a full list may be truncated, so it cannot prove absence.
  if (shas.length >= 250) return null;
  // A PR whose head was force-pushed may have DROPPED commits a child forked on (M-A-B → M-A while
  // the child stays M-A-B-C): its final commit list no longer proves the child's parent boundary,
  // so it is no evidence at all (issue #1777). Unreadable history fails closed the same way.
  const rewritten = await prHeadRewritten(repo, number, token);
  return rewritten === false ? shas : null;
}

/** Whether a PR's head branch was ever force-pushed while the PR existed (a `head_ref_force_pushed`
 * timeline event), or `null` when the event history is unreadable/malformed. Issue #1777. */
export function prHeadRewritten(repo: string, number: number, token: string): Promise<boolean | null> {
  return prRefRewritten(repo, number, token, "head_ref_force_pushed");
}

/** Whether a PR's BASE branch was force-pushed while the PR existed (a GraphQL `BaseRefForcePushedEvent`
 * timeline item), or `null` when unreadable. A stacked child whose parent was rewritten (M-A-B → M-A) after the
 * child PR opened sits on dropped parent commits its reviewers never saw as its own (issue #1777). */
export function prBaseRewritten(repo: string, number: number, token: string): Promise<boolean | null> {
  return prRefRewritten(repo, number, token, "base_ref_force_pushed");
}

async function prRefRewritten(
  repo: string,
  number: number,
  token: string,
  event: "head_ref_force_pushed" | "base_ref_force_pushed",
): Promise<boolean | null> {
  // The REST issue-events API surfaces only HEAD force-pushes, never base ones, so a REST read would
  // answer `false` for a rewritten base and let dropped parent commits replay (issue #1777 review).
  // The GraphQL timeline carries BOTH event types; `filteredCount` (NOT `totalCount`, which ignores
  // `itemTypes` and counts every timeline item) over the filtered timeline needs no pagination, so absence is proven by a single read. Anything unreadable fails closed (`null`).
  const itemType = event === "head_ref_force_pushed" ? "HEAD_REF_FORCE_PUSHED_EVENT" : "BASE_REF_FORCE_PUSHED_EVENT";
  const [owner, name] = repo.split("/");
  if (!owner || !name) return null;
  const query = `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){timelineItems(itemTypes:[${itemType}]){filteredCount}}}}`;
  let payload: unknown;
  if (await useGh()) {
    payload = JSON.parse(
      await runGh(["api", "graphql", "-f", `query=${query}`, "-f", `o=${owner}`, "-f", `r=${name}`, "-F", `n=${number}`], { site: "github.pr-events" }),
    );
    throwOnGraphqlErrors(payload);
  } else if (token) {
    const r = await githubFetch("https://api.github.com/graphql", {
      site: "github.pr-events",
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ query, variables: { o: owner, r: name, n: Number(number) } }),
    });
    if (!r.ok) throw await githubHttpErrorFrom(r);
    payload = await r.json();
    throwOnGraphqlErrors(payload, r.headers);
  } else {
    return null;
  }
  const count = dig(payload, ["data", "repository", "pullRequest", "timelineItems", "filteredCount"]);
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return null;
  return count > 0;
}

function dig(v: unknown, path: string[]): unknown {
  let cur: unknown = v;
  for (const k of path) {
    if (!cur || typeof cur !== "object" || !(k in cur)) return undefined;
    cur = Reflect.get(cur, k);
  }
  return cur;
}

/** A settled landability verdict, or `waiting` when GitHub hasn't determined it yet (or is
 * still running checks / awaiting review). `draft` is a settled *not-landable* verdict: a draft PR
 * can never be merged (GitHub refuses it outright), regardless of its checks — so it outranks every
 * other signal and carries its own actionable remedy (mark it ready). `review-threads` (issue #921)
 * is likewise a settled *not-landable* verdict: the merge is `BLOCKED` with every check green, but
 * ≥1 review thread is still unresolved (branch protection `required_conversation_resolution`) —
 * those threads are review findings the loop acts on, not a "mergeability never settled" stall.
 * The poller only advances the process on a settled verdict; `waiting` means re-poll later. */
export type Mergeability = "ready" | "waiting" | "conflict" | "blocked" | "draft" | "review-threads";

/** WHY a `mergeStateStatus = BLOCKED` PR is blocked (issue #921). GitHub reports one flat `BLOCKED`
 * for several distinct causes, each with a different remedy — so the merge loop must classify the
 * cause instead of escalating the misleading "mergeability never settled":
 *   • `"checks"`         — a required check failed (the existing `blocked` verdict → fix-ci).
 *   • `"review-threads"` — checks are green but ≥1 review thread is unresolved (branch protection
 *                          `required_conversation_resolution`); the threads are review findings the
 *                          loop sends back into convergence, not a human escalation.
 *   • `"reviews"`        — checks green, threads probed and ALL resolved, yet still BLOCKED: the
 *                          remaining causes are a required human review approval (or a code-owner
 *                          review) — nothing an automated loop can produce → escalate with THAT
 *                          reason named.
 *   • `"unknown"`        — the cause could not be determined (checks unenumerable in token mode,
 *                          or the thread read was unverifiable) → stays on the conservative
 *                          `waiting` re-poll, exactly as before #921. */
export type BlockedCause = "checks" | "review-threads" | "reviews" | "unknown";

/** Classify why a `BLOCKED` PR is blocked. Pure; unit-tested. Only meaningful for a state read
 * that opted into the review-threads probe (`unresolvedThreads >= 0`); an unprobed read (`-1`) or a
 * FAILED probe (`THREAD_PROBE_FAILED`, `-2`) can never distinguish "no threads" from "couldn't read
 * threads", so it reports `"unknown"` and the caller keeps waiting — a failed read must never
 * fabricate a "reviews"-caused escalation. */
export function classifyBlockedCause(s: PrState): BlockedCause {
  if (s.failingChecks > 0) return "checks";
  // Checks unenumerable (token mode, `failingChecks === -1`): "green checks" can't be confirmed, so
  // no thread count can settle the cause — stay `unknown` (the caller keeps waiting), exactly as
  // before #921. This guard must precede the thread read or a token-mode BLOCKED with open threads
  // would fabricate a `review-threads` verdict off an unverifiable "checks green" premise.
  if (s.failingChecks < 0) return "unknown";
  // Zero FAILING checks does not mean checks are green: queued/running checks are tracked
  // separately in `pendingCheckNames`. While any check is still in flight the BLOCKED cause is
  // undetermined — the pending run may come back red (→ `checks`) — so stay `unknown` and let the
  // caller keep waiting rather than assign a thread/approval cause off a half-settled rollup
  // (PR #922 review). This guard must precede the thread read for the same reason the
  // unenumerable-checks guard does: "checks green" is the premise every later cause stands on.
  if (s.pendingCheckNames.length > 0) return "unknown";
  if (s.unresolvedThreads > 0) return "review-threads";
  if (s.unresolvedThreads === 0) return "reviews";
  return "unknown";
}

/** Intersect a repo's declared `requiredChecks` against the head's actual per-check conclusions —
 * an INDEPENDENT backstop that runs BEFORE the `mergeStateStatus` switch, so nwf never merges a red
 * required check even on a repo that has NOT wired that check as a GitHub-required status check
 * (issue #392). Returns:
 *   • `"blocked"` — a declared-required check is present, concluded, and its conclusion is NOT in that
 *      check's `acceptedConclusions` (a hard failure like `FAILURE`, or any other unaccepted terminal
 *      conclusion) → route to fix-ci, do not merge.
 *   • `"waiting"` — a declared-required check is still pending, or absent from the head entirely
 *      (not-yet-run counts as pending, NOT as pass): a declared-required check that has not
 *      concluded is never mergeable.
 *   • `"pass"` — every declared-required check is present and its conclusion accepted → fall through to
 *      today's `mergeStateStatus` logic (GitHub branch protection stays the primary gate).
 * Degrades safely: with no declared `requiredChecks`, or in token mode where checks can't be
 * enumerated (`failingChecks < 0`, so the per-check lists are empty), it returns `"pass"` and never
 * newly blocks or waits — repos keep exactly today's behaviour. */
export function requiredChecksVerdict(
  s: Pick<PrState, "failingChecks" | "presentCheckNames" | "pendingCheckNames" | "checkGateConclusions" | "checkGateApps" | "awaitingRerunCheckNames" | "decidedFailingCheckNames">,
  protocol?: MergeProtocol,
): "blocked" | "waiting" | "pass" {
  const required = protocol?.requiredChecks ?? [];
  if (required.length === 0) return githubRequiredChecksVerdict(s, protocol?.githubRequiredChecks ?? []);
  // Token mode: the transport can't enumerate checks (`failingChecks === -1`), so the per-check lists
  // are empty and absence is indistinguishable from not-yet-run. Do NOT newly block/wait — fall
  // through to today's `mergeStateStatus` behaviour. (A real gh-mode head with no checks yet reports
  // `failingChecks === 0`, so absence there is correctly treated as not-yet-run below.)
  if (s.failingChecks < 0) return "pass";
  const present = new Set(s.presentCheckNames);
  const pending = new Set(s.pendingCheckNames);
  let anyBlocked = false;
  let anyPending = false;
  for (const rc of required) {
    // Absent from the head entirely → not-yet-run → wait (never treat absence as pass).
    if (!present.has(rc.name)) {
      anyPending = true;
      continue;
    }
    const accepted = rc.acceptedConclusions.map((a) => a.toUpperCase());
    // Evaluate EVERY retained gate of this required name against `acceptedConclusions`, and a
    // SETTLED rejection BEFORE any pending sibling (issue #955). Same-named runs from different
    // events are different gates, so the name can carry several terminal conclusions. Two distinct
    // failure modes are guarded here:
    //   • a settled gate whose conclusion is NOT accepted (a hard failure like `FAILURE`, or any
    //     other unaccepted terminal conclusion — e.g. a `NEUTRAL`/`SKIPPED` gate under a
    //     success-only protocol) is a red required check → `blocked`, routed to fix-ci NOW. A
    //     same-named gate still pending must NOT read as `waiting` first and delay that remediation
    //     (a red PR `build` plus an in-progress push `build` is BLOCKED, not "wait").
    //   • a same-named gate that IS accepted (e.g. a `SUCCESS` run) must not satisfy the required
    //     check while a sibling gate settled unaccepted — every retained gate must be accepted.
    const gates = s.checkGateConclusions[rc.name] ?? [];
    let namePending = pending.has(rc.name);
    let nameBlocked = false;
    for (const g of gates) {
      const conclusion = g.toUpperCase();
      if (conclusion === "") {
        // This gate has not concluded — treat conservatively as not-yet-concluded, not a pass.
        namePending = true;
        continue;
      }
      if (!accepted.includes(conclusion)) nameBlocked = true; // settled, NOT accepted → red
    }
    if (nameBlocked) anyBlocked = true;
    else if (namePending) anyPending = true;
  }
  // A failing required check outranks a pending one: it needs fix-ci now, not more waiting.
  if (anyBlocked) return "blocked";
  if (anyPending) return "waiting";
  return "pass";
}

/** Issue #901: a check GitHub requires — its context name and, when the rule pins one, the GitHub
 * App id (`integration_id` in rulesets, `app_id` in classic protection) that must produce it. */
export interface GithubRequiredCheck {
  name: string;
  appId?: number;
  /** PR #1396: the policy source exposed only the context NAME, so whether it is app-pinned is
   * unknown (distinct from an explicitly unpinned requirement). Such a requirement blocks only when
   * no same-named run passes — a green run may be the pinned app's, and GitHub stays the gate — or when
   * the red result was decided by its workflow's newest run (issue #2055). */
  appUnknown?: boolean;
}

/** Issue #901: the backstop for a repo with NO declared merge protocol, over the checks GitHub
 * requires (rulesets / classic protection on the default branch, {@link fetchGithubRequiredChecks}).
 * It answers `blocked` (a GitHub-required check settled red on the head → fix-ci), `waiting` (its
 * cancelled result is being replaced by a newer run, issue #2055: red until then, never a pass) or
 * `pass`. Absence and pending stay GitHub's call (`mergeStateStatus`): a ruleset check that only
 * runs on `merge_group` is legitimately absent from the head, and waiting on it would wedge the
 * loop. Token mode (`failingChecks < 0`, checks unenumerable) keeps today's behaviour: `pass`. */
export function githubRequiredChecksVerdict(
  s: Pick<PrState, "failingChecks" | "checkGateConclusions" | "checkGateApps" | "awaitingRerunCheckNames" | "decidedFailingCheckNames">,
  githubRequired: readonly GithubRequiredCheck[],
): "blocked" | "waiting" | "pass" {
  if (githubRequired.length === 0 || s.failingChecks < 0) return "pass";
  let waiting = false;
  for (const req of githubRequired) {
    if (requiredGateConclusions(s, req).some((g) => !GITHUB_PASSING_CONCLUSIONS.has(g))) return "blocked";
    // A same-named green run doesn't answer for the gate whose cancelled run is being replaced.
    const apps = s.checkGateApps?.[req.name] ?? [];
    const pending = (s.checkGateConclusions[req.name] ?? []).some((g, i) => g === "" && appCanMeetRequirement(req, apps[i]));
    if (pending && s.awaitingRerunCheckNames?.includes(req.name)) waiting = true;
  }
  return waiting ? "waiting" : "pass";
}

/** The OUTSTANDING (absent or still-pending) declared-required check names on this head — the same
 * per-name evaluation as {@link requiredChecksVerdict}, so a missing required check counts as
 * outstanding and an optional pending check does not (PR #1219 review). When requirements are
 * unknown (no protocol / none declared) or the transport can't enumerate checks, falls back
 * conservatively to every pending check name. */
export function outstandingRequiredChecks(
  s: Pick<PrState, "failingChecks" | "presentCheckNames" | "pendingCheckNames" | "checkGateConclusions"> & Partial<Pick<PrState, "isDraft" | "postReadyChecks">>,
  protocol?: MergeProtocol,
): string[] {
  // Issue #2051: a required check whose only run predates the ready transition is still outstanding.
  const missing = missingPostReadyChecks(s, protocol);
  s = mergeGateState(s, protocol) ?? s;
  const required = protocol?.requiredChecks ?? [];
  if (required.length === 0 || s.failingChecks < 0) return [...new Set([...s.pendingCheckNames, ...missing])];
  const present = new Set(s.presentCheckNames);
  const pending = new Set(s.pendingCheckNames);
  const out: string[] = [];
  for (const rc of required) {
    if (!present.has(rc.name) || missing.includes(rc.name)) {
      out.push(rc.name);
      continue;
    }
    const gates = s.checkGateConclusions[rc.name] ?? [];
    if (pending.has(rc.name) || gates.some((g) => g === "")) out.push(rc.name);
  }
  return out;
}

/** True for Mergify's merge-queue check run (e.g. "Mergify Merge Queue" / "Mergify — Merge Queue"). */
export function isMergifyQueueCheck(name: string): boolean {
  return /mergify/i.test(name) && /queue/i.test(name);
}

const SETTLED_OK_CONCLUSIONS = new Set(["SUCCESS", "SKIPPED"]);

/** Issue #1997 (tier 1 of #129, shift-left): does this head carry a red REQUIRED check? Derived from
 *  the same verdicts `classifyMergeability` gates a merge on — a red declared/GitHub-required check
 *  (`requiredChecksVerdict` → `blocked`) or a GitHub `BLOCKED` whose cause is a failing check — but
 *  evaluated ahead of the draft verdict, because a wave's slice PRs are still first-push drafts when
 *  the trial runs. Such a head is a per-PR defect its own convergence loop fixes (`senior:fix-ci`),
 *  so it stays out of the D3 trial merge, which then only sees individually-green heads. */
export function headHasRedRequiredChecks(raw: PrState, protocol?: MergeProtocol): boolean {
  const state = withoutNonRequiredCancelled(raw, protocol);
  if (requiredChecksVerdict(state, protocol) === "blocked") return true;
  return state.mergeStateStatus === "BLOCKED" && classifyBlockedCause(state) === "checks";
}

/** Issue #951: is this BLOCKED PR merely waiting for the repo's declared `mergify-queue` land step?
 * True only when the protocol lands via `mergify-queue`, checks are enumerable and settled (none
 * failing, none pending), and every non-SUCCESS/SKIPPED check is a Mergify queue check at NEUTRAL —
 * with at least one such check present. Anything else keeps the conservative `waiting`. With
 * per-gate conclusions (#955) EVERY retained gate of a name must qualify: a same-named gate that
 * settled unaccepted (not SUCCESS/SKIPPED, not a Mergify-queue NEUTRAL) disqualifies the name even
 * when a sibling gate is green. */
export function awaitingMergifyEnqueue(s: PrState, protocol?: MergeProtocol): boolean {
  if (protocol?.land.method !== "mergify-queue") return false;
  if (s.failingChecks !== 0 || s.pendingCheckNames.length > 0) return false;
  let sawMergifyNeutral = false;
  for (const [name, gates] of Object.entries(s.checkGateConclusions)) {
    let nameHasMergifyNeutral = false;
    for (const conclusion of gates) {
      if (SETTLED_OK_CONCLUSIONS.has(conclusion)) continue;
      if (conclusion === "NEUTRAL" && isMergifyQueueCheck(name)) {
        nameHasMergifyNeutral = true;
        continue;
      }
      return false;
    }
    if (nameHasMergifyNeutral) sawMergifyNeutral = true;
  }
  return sawMergifyNeutral;
}

export function classifyMergeability(raw: PrState, protocol?: MergeProtocol): Mergeability {
  // Issue #2064: applied here so no caller can reach a verdict off an ignorable cancellation.
  let s = withoutNonRequiredCancelled(raw, protocol);
  // A draft PR is NEVER landable — GitHub refuses the merge outright, whatever its checks say — so
  // draft outranks every other signal (issue #454). Surface it as a first-class verdict rather than
  // letting a green draft read as `CLEAN` → `"ready"` → an attempted merge that GitHub blocks with an
  // opaque "the merge did not land (blocked)" escalation. The remedy is always the same: mark it
  // ready. The poller self-heals this (mark-ready) when the repo's protocol wants a fresh head run,
  // else escalates with an actionable message.
  if (s.isDraft) return "draft";
  // Issue #2051: in an opted-in repo only the runs triggered since the PR was marked ready count. A run from
  // the draft era (green by skip) reads as "not yet run", and unreadable run times wait. A conflict still
  // routes, because its rebase is what restarts CI.
  const gated = mergeGateState(s, protocol);
  if (gated === null) return s.mergeStateStatus === "DIRTY" ? "conflict" : "waiting";
  if (s.mergeStateStatus !== "DIRTY" && missingPostReadyChecks(s, protocol).length > 0 && requiredChecksVerdict(gated, protocol) !== "blocked") return "waiting";
  s = gated;
  // Protocol-aware backstop (issue #392): honour the repo's declared `requiredChecks`
  // against the actual head rollup, so an `UNSTABLE` PR with a red DECLARED-required
  // check is no longer blindly `ready`. This never weakens GitHub branch protection (the switch
  // below still gates) — it only tightens merges on repos that under-specify their required checks.
  // It ALSO outranks the thread gate (PR #922 review, thread 2): a declared-required check that is
  // red (`blocked`) or not-yet-satisfied (`waiting` — e.g. a NEUTRAL build a success-only protocol
  // rejects, or an absent required check) owns remediation/waiting, so a convergence round must not
  // start on top of it. Consulting the verdict here keeps the protocol's decisions ahead of the
  // settled-thread routing below.
  const gate = requiredChecksVerdict(s, protocol);
  if (gate === "blocked") return "blocked";
  // A GitHub-identified merge conflict (`mergeStateStatus: "DIRTY"`) is ground truth whose remedy is
  // a rebase, dispatched off the `conflict` verdict. It outranks the thread gate below (PR #922
  // review, thread 1): a FAILED thread probe (`THREAD_PROBE_FAILED`) returning `waiting` here would
  // park a KNOWN conflict forever (neither the poller nor the stall probe dispatches the rebase), and
  // an OPEN thread count returning `review-threads`/`waiting` would route a conflict into a review
  // round that cannot clear it. Surface the conflict first; the threads are re-triaged once the
  // rebased head is re-read. (A red declared-required check still outranks even this — see the
  // backstop above — so a conflicting PR with failing CI routes to fix-ci, not a doomed rebase.)
  //
  // DIRTY also outranks a `waiting` required-checks verdict (issue #929): GitHub does NOT run
  // `pull_request` workflows on a PR with merge conflicts, so a conflicting head reports its
  // declared-required checks as ABSENT (or skipped) — and `requiredChecksVerdict` maps absence to
  // `waiting`. Evaluated in the old order that deadlocked the merge loop: the checks can never
  // arrive until the conflict is resolved, and the conflict was never routed to the rebase arm
  // because the absent checks read as "not yet run". The absence is a CONSEQUENCE of the conflict,
  // and the conflict's remedy (a rebase) is exactly what re-triggers CI on the new head — so the
  // conflict owns the verdict. Only a RED declared-required check (`blocked`, handled above) may
  // still outrank DIRTY.
  if (s.mergeStateStatus === "DIRTY") return "conflict";
  if (gate === "waiting") return "waiting";
  // The merge-stage thread gate (issue #921, PR #922 review): a read that opted into the
  // review-threads probe and found ≥1 open thread (`unresolvedThreads > 0`) is NEVER merge-ready,
  // whatever `mergeStateStatus` says. A repo without branch-protection
  // `required_conversation_resolution` reports such a PR CLEAN/UNSTABLE — mergeable by GitHub's
  // rules — but issue #921's merge contract is zero unresolved threads: those threads are review
  // findings the loop converges with, so the PR routes back into convergence instead of landing
  // over them. An UNPROBED read (`-1`) keeps exactly its pre-#921 behaviour — every non-merge-stage
  // caller (e.g. the readiness `pr` probe, readiness.ts `matchPr`) never opted in and is untouched.
  // A FAILED opted-in probe (`THREAD_PROBE_FAILED`, `-2`) is likewise never merge-ready: the thread
  // count is UNKNOWN, so the read holds `waiting` rather than merging over threads it could not
  // verify (PR #922 review, thread 1).
  //
  // This gate runs BEFORE the `mergeStateStatus` switch's `ready` arms so a known open thread can
  // never fall through to a `ready` (PR #922 review, thread 2) — but AFTER the conflict and
  // required-check verdicts above, so it can only ever decide between `ready` and a thread verdict,
  // never suppress a known conflict or a declared-required-check remediation. The verdict splits on
  // whether the checks are KNOWN settled:
  //   • a failing check (`failingChecks > 0`) owns remediation → `blocked` (fix-ci), never a review
  //     round on top of the CI problem;
  //   • checks settled green (none failing, none pending, enumerable) → the threads OWN the
  //     verdict: `review-threads` routes the PR back into a convergence round;
  //   • otherwise (a pending check, or checks unenumerable in token mode, `failingChecks === -1`) →
  //     the threads still block the merge but the check state owns the verdict, so hold `waiting`
  //     and re-fire the gate on the next pass once the rollup settles.
  if (s.unresolvedThreads === THREAD_PROBE_FAILED) return "waiting";
  if (s.unresolvedThreads > 0) {
    if (s.failingChecks > 0) return "blocked";
    if (s.failingChecks === 0 && s.pendingCheckNames.length === 0) return "review-threads";
    return "waiting";
  }
  switch (s.mergeStateStatus) {
    case "CLEAN":
    case "HAS_HOOKS":
    case "UNSTABLE": // only non-required checks failing — still mergeable (no DECLARED-required red)
    case "BEHIND": // out of date; a queue rebases, a direct merge is still allowed
      return "ready";
    case "DIRTY":
      return "conflict";
    case "BLOCKED":
      // Classify WHY GitHub blocks the merge (issue #921): a failed required check routes to
      // fix-ci; unresolved review threads (checks green, branch protection
      // `required_conversation_resolution`) are a settled not-landable verdict of their own —
      // `review-threads` — so the loop routes them back into a review round instead of waiting
      // out the stall budget and escalating the misleading "mergeability never settled". A BLOCKED
      // whose cause can't be read (checks unenumerable in token mode, or the threads probe
      // unreadable) stays conservative: wait. A BLOCKED with green checks and zero unresolved
      // threads (a required human review) also keeps waiting here — the merge-stall escalation
      // names that specific cause once the re-poll budget is exhausted.
      switch (classifyBlockedCause(s)) {
        case "checks":
          return "blocked";
        case "review-threads":
          return "review-threads";
        case "reviews":
          // Issue #951: on a `mergify-queue` repo a green, thread-free PR whose ONLY non-success
          // check is Mergify's own queue check at NEUTRAL ("not queued yet") is waiting for the
          // declared land step (`@mergifyio queue`), not a human review — land it.
          return awaitingMergifyEnqueue(s, protocol) ? "ready" : "waiting";
        default:
          return "waiting";
      }
    default: // UNKNOWN / "" — GitHub is still computing mergeability
      return "waiting";
  }
}

export type MergeMethod = "squash" | "merge" | "rebase";
export interface MergeOptions {
  method: MergeMethod;
  admin: boolean;
  /** The head SHA the caller verified (issue #923 backstop). When set, GitHub refuses the merge if
   * the PR head moved since — gh `--match-head-commit`, REST `sha` — so a later, unreviewed head
   * can never be landed by a check-then-merge race. The refusal surfaces as a transient `retry`. */
  expectedHeadSha?: string;
  /** Transport deadline (issue #1246): the gh child is killed / the REST request aborted past it.
   * The merge worker calls this inside its dependency lock, so a hung call must never hold that lock.
   * An expired call answers an UNCERTAIN `blocked` (GitHub may have accepted it), so the caller
   * keeps its write-ahead reservation outstanding until the outcome is reconciled. Absent = unbounded. */
  timeoutMs?: number;
}
export interface MergeResult {
  outcome: "merged" | "queued" | "blocked" | "retry";
  detail: string;
  /** `true` when a `blocked` answer is NOT a confirmed GitHub refusal (an unrecognised gh error or a
   * 5xx): GitHub may still have armed auto-merge / enqueued the PR, so a caller holding a write-ahead
   * reservation must keep it outstanding until queue absence is confirmed (PR #1314 review). */
  uncertain?: boolean;
  /** `true` when a confirmed `blocked` refusal has a KNOWN non-CI cause (a merge conflict, a draft PR):
   * no CI fix can clear it, so the merge worker must never route it to fix-ci even when a check is
   * red (PR #1396 review). Absent = cause unknown / possibly a check gate. */
  nonCiRefusal?: boolean;
}

/** Known non-CI merge-refusal causes (gh's preflight and the REST endpoint's messages): a merge
 * conflict or a draft PR. Pure; the ONE classifier for both transports. */
export function isNonCiMergeRefusal(msg: string): boolean {
  return /cannot be cleanly created|merge conflict|\bconflict(s|ing)?\b|\bis in draft\b|\bdraft (mode|pull request)\b/i.test(msg);
}

/** GitHub-flagged *retryable* merge races: the base (or head) branch advanced between the
 * mergeability read and the merge mutation, so GitHub aborted the merge with a "… try the merge
 * again" message. These are transient — GitHub itself tells us to just retry — so the merge loop
 * must re-attempt on the settled base, NOT page a human. Matches GitHub's stable message across
 * both the GraphQL `mergePullRequest` error and its HTTP 405 REST variant. Kept narrow — the exact
 * "<Base|Head> branch was modified" phrase — so a genuine block (conflict, failing required check,
 * 403 perms, 422 not-mergeable) is never swallowed as transient.
 *
 * The same class covers the `--match-head-commit` / REST `sha` pin refusal (issue #923 review): the
 * PR head advanced past the verified head between the review backstop and the merge mutation, so
 * GitHub refused the pinned merge. That is a check-then-act race the loop is designed to absorb —
 * the bounded merge retry re-runs the review backstop on the new head — not a human-actionable
 * block. gh words it "Head commit of pull request #… does not match '--match-head-commit'"; the
 * REST `sha` mismatch surfaces as a 409 whose body carries the same "Head branch was modified"
 * phrase (matched by the first alternative) or a "SHA does not match" wording. */
export function isTransientMergeRace(detail: string): boolean {
  return (
    /\b(?:base|head) branch was modified\b/i.test(detail) ||
    /does not match ['"]--match-head-commit['"]/i.test(detail) ||
    /\bsha does not match\b/i.test(detail)
  );
}

/** The ONE REST single-PR merge normaliser (issue #1222 review): maps `{merged, merged_at, state}` to
 * the gh `{state, mergedAt}` shape, or `null` (UNKNOWN) when the read is inconsistent — REST
 * `merged:true` on a non-closed PR, or a partial/contradictory merge signal. Every REST merge read
 * (fetchPrState, confirmMergedOnGitHub) goes through it so no caller can confirm what another rejects. */
export function restMergeView(j: {
  merged?: boolean;
  merged_at?: string | null;
  state?: string;
}): { state: string; mergedAt: string | null } | null {
  if (j.merged === true && (j.state ?? "").toLowerCase() !== "closed") return null;
  const view = { state: j.merged === true ? "MERGED" : (j.state ?? ""), mergedAt: j.merged_at ?? null };
  return isAmbiguousMergeSignal(view) ? null : view;
}

/** Read whether GitHub confirms the PR merged (`gh pr view --json state,mergedAt`, or the REST pull
 * on the token transport). `true`/`false` from a successful read; `null` when the PR could not be
 * read (no transport, transport failure) — callers must not treat `null` as confirmation. */
export async function confirmMergedOnGitHub(
  repo: string,
  number: number | string,
  token: string,
  opts: { timeoutMs?: number } = {},
): Promise<boolean | null> {
  // `timeoutMs` (issue #1246 review) bounds the whole read — the gh child is killed / the fetch (and
  // its body read) aborted — so a hung confirmation can't pin the caller's write fence. Expired → null.
  const { timeoutMs } = opts;
  if (timeoutMs !== undefined && timeoutMs <= 0) return null;
  try {
    if (await useGh()) {
      const out = await runGh(["pr", "view", String(number), "--repo", repo, "--json", "state,mergedAt"], {
        site: "github.confirm-merged-on-git-hub",
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      const v = JSON.parse(out) as { state?: string; mergedAt?: string | null };
      const view = { state: v.state ?? null, mergedAt: v.mergedAt ?? null };
      // A partial/contradictory read is UNKNOWN, never a confirmation (same rule as fetchPrState).
      return isAmbiguousMergeSignal(view) ? null : isConfirmedMerged(view);
    }
    if (!token) return null;
    const r = await githubFetch(`https://api.github.com/repos/${repo}/pulls/${number}`, { site: "github.confirm-merged-on-git-hub",
      ...(timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    });
    if (!r.ok) return null;
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const j = (await r.json()) as { merged?: boolean; merged_at?: string | null; state?: string };
    const view = restMergeView(j);
    return view === null ? null : isConfirmedMerged(view);
  } catch {
    return null;
  }
}

/** After a merge call reported success, report `merged` ONLY when GitHub confirms it (issue #1221);
 * otherwise `queued`, so the merge loop parks on its bounded landed-or-timeout race (which re-probes
 * and escalates if the PR never lands) instead of recording a terminal success GitHub denies. */
async function verifiedMergeOutcome(
  repo: string,
  number: number | string,
  token: string,
  detail: string,
  deadlineAt?: number,
): Promise<MergeResult> {
  // The confirmation shares the merge call's ONE deadline (issue #1246 review): only the remaining
  // budget is spent, and an expired budget reads as unconfirmed → `queued` (reservation kept).
  const opts = deadlineAt === undefined ? {} : { timeoutMs: deadlineAt - Date.now() };
  if ((await confirmMergedOnGitHub(repo, number, token, opts)) === true) return { outcome: "merged", detail };
  return { outcome: "queued", detail: `${detail}; PR not confirmed merged on GitHub yet (awaiting landing)` };
}

/** Classify a non-queue, non-race `gh pr merge` failure. gh's own preflight refuses a PR it reads as
 * "not mergeable" BEFORE issuing any merge mutation, so that refusal is a definitive block (no
 * reservation need be held); every unrecognised failure stays `uncertain` (it may be a transport
 * error after GitHub accepted the request). Pure; unit-tested. */
export function classifyGhMergeFailure(msg: string): MergeResult {
  if (/\bis not mergeable\b/i.test(msg)) {
    return isNonCiMergeRefusal(msg) ? { outcome: "blocked", detail: msg, nonCiRefusal: true } : { outcome: "blocked", detail: msg };
  }
  return { outcome: "blocked", detail: msg, uncertain: true };
}

/** Attempt to land the PR. Returns `merged` (landed now), `queued` (added to the repo's merge
 * queue — the poller then watches for it to land), `retry` (a transient base/head-moved race —
 * GitHub says to re-attempt on the settled base, no human needed), or `blocked` (GitHub refused —
 * a human must resolve it, then reply to retry). `null` when no transport is usable. Never throws
 * for a refused merge; only a genuine transport failure propagates. */
export async function mergePr(
  repo: string,
  number: number | string,
  token: string,
  opts: MergeOptions,
): Promise<MergeResult | null> {
  return await withPrWrite(repo, number, () => mergePrUnfenced(repo, number, token, opts));
}

async function mergePrUnfenced(
  repo: string,
  number: number | string,
  token: string,
  opts: MergeOptions,
): Promise<MergeResult | null> {
  const methodFlag = `--${opts.method}`;
  // ONE absolute deadline for the whole call, including post-merge confirmation (issue #1246 review).
  const deadlineAt = opts.timeoutMs === undefined ? undefined : Date.now() + opts.timeoutMs;
  if (await useGh()) {
    const args = ["pr", "merge", String(number), "--repo", repo, methodFlag];
    if (opts.admin) args.push("--admin");
    if (opts.expectedHeadSha) args.push("--match-head-commit", opts.expectedHeadSha);
    try {
      const out = await runGh(args, { site: "github.merge-pr", ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }) });
      // gh prints "… will be added to the merge queue" when the branch requires one.
      if (/merge queue/i.test(out)) return { outcome: "queued", detail: out.trim() };
      // A zero exit is NOT proof the PR landed (issue #1221): gh exits 0 when it enables auto-merge or
      // hands the PR to an external queue without saying "merge queue", and the loop then recorded a
      // terminal `merged` for a PR GitHub still reports OPEN (orphaning it). Verify before terminal.
      return await verifiedMergeOutcome(repo, number, token, out.trim() || "merged", deadlineAt);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // A merge-queue-required branch surfaces as an error on older gh; treat as queued when the
      // message says so, otherwise it is a genuine block (conflict, failing gate, perms).
      if (/added to the merge queue|enqueued/i.test(msg)) return { outcome: "queued", detail: msg };
      // A base/head-moved race is transient (GitHub says to retry) — re-enter the merge loop
      // rather than escalate. Checked before the catch-all block so it is never swallowed as blocked.
      if (isTransientMergeRace(msg)) return { outcome: "retry", detail: msg };
      return classifyGhMergeFailure(msg);
    }
  }
  if (!token) return null;
  let r: Response;
  try {
  r = await githubFetch(`https://api.github.com/repos/${repo}/pulls/${number}/merge`, { site: "github.merge-pr",
    method: "PUT",
    ...(opts.timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(opts.timeoutMs) }),
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
    },
    body: JSON.stringify(
      opts.expectedHeadSha ? { merge_method: opts.method, sha: opts.expectedHeadSha } : { merge_method: opts.method },
    ),
  });
  } catch (err) {
    // An aborted (deadline) or failed transport is NOT a confirmed refusal: the PUT may have been
    // applied before the error, so the answer is uncertain (issue #1246).
    if (opts.timeoutMs === undefined) throw err;
    return { outcome: "blocked", detail: `merge request did not complete within ${opts.timeoutMs} ms: ${err instanceof Error ? err.message : String(err)}`, uncertain: true };
  }
  if (r.ok) {
    // A 2xx from the REST merge endpoint does not guarantee the PR has *landed*: the body's
    // `merged` flag is authoritative, and a merge-queue-required branch is enrolled (not merged)
    // in this pass. Trust `merged` when true; otherwise verify the PR's actual state and report
    // `queued` when it hasn't landed yet, so the merge-loop waits for `merge-landed` rather than
    // marking it merged prematurely.
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const body = (await r.json().catch(() => ({}))) as { merged?: boolean };
    // `merged: true` in the merge PUT's own response IS GitHub's confirmation that the merge commit
    // exists; anything else is verified against the live PR before a terminal `merged` (issue #1221).
    if (body.merged === true) return { outcome: "merged", detail: "merged" };
    return await verifiedMergeOutcome(repo, number, token, "merge accepted", deadlineAt);
  }
  // The response BODY read shares the request's abort signal: a deadline that expires after the
  // headers arrive rejects here, and must map to the same uncertain `blocked` as a transport abort.
  let text: string;
  try {
    text = await r.text();
  } catch (err) {
    if (opts.timeoutMs === undefined) throw err;
    return { outcome: "blocked", detail: `github ${r.status} ${r.statusText}: response body did not complete within ${opts.timeoutMs} ms: ${err instanceof Error ? err.message : String(err)}`, uncertain: true };
  }
  const detail = `github ${r.status} ${r.statusText}: ${text.slice(0, 300)}`.trim();
  // The REST merge endpoint returns 405 "Base branch was modified. Review and try the merge again."
  // for the same transient race — classify it as retry, not a human-actionable block.
  if (isTransientMergeRace(detail)) return { outcome: "retry", detail };
  // A 5xx is not a confirmed refusal: the request may have been applied before the error.
  if (r.status >= 500) return { outcome: "blocked", detail, uncertain: true };
  return isNonCiMergeRefusal(detail) ? { outcome: "blocked", detail, nonCiRefusal: true } : { outcome: "blocked", detail };
}

// ── Merge-protocol execution helpers (issue #43) ────────────────────────────
// Two capabilities the frugal-CI + on-demand-queue landing protocol needs, on top of the plain
// `gh pr merge` above: (a) read an arbitrary file from the target repo to discover its published
// merge protocol, and (b) produce a fresh head `pull_request` run + enqueue via a comment.

/** Read a text file from the *target* repo (default branch) via the configured transport, or
 * `null` when it doesn't exist / no transport is usable. Used to discover a repo's published
 * merge-protocol descriptor (see app/mergeProtocol.ts). Never throws on a 404 — a repo without
 * the file simply has no descriptor. */
export async function fetchRepoFile(
  repo: string,
  path: string,
  token: string,
): Promise<string | null> {
  const apiPath = `repos/${repo}/contents/${path}`;
  if (await useGh()) {
    try {
      return await runGh(["api", apiPath, "-H", "Accept: application/vnd.github.raw"], { site: "github.fetch-repo-file" });
    } catch {
      return null; // 404 / not found → no descriptor
    }
  }
  if (!token) return null;
  const r = await githubFetch(`https://api.github.com/${apiPath}`, { site: "github.fetch-repo-file",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github.raw" },
  });
  if (!r.ok) return null;
  return await r.text();
}

/** STRICT variant of {@link fetchRepoFile} for safety gates: `null` ONLY when the file is confirmed
 * absent (HTTP 404); any other failure — no usable transport, auth, rate limit, 5xx, network — THROWS,
 * so a caller can never mistake an unreadable authoritative descriptor for a missing one. */
export async function fetchRepoFileStrict(repo: string, path: string, token: string, opts: { signal?: AbortSignal } = {}): Promise<string | null> {
  const apiPath = `repos/${repo}/contents/${path}`;
  if (await useGh()) {
    try {
      return await runGh(["api", apiPath, "-H", "Accept: application/vnd.github.raw"], { site: "github.fetch-repo-file-strict", ...(opts.signal ? { signal: opts.signal } : {}) });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isNotFoundMessage(msg)) return null;
      throw new Error(`fetchRepoFileStrict ${repo}:${path}: ${msg}`);
    }
  }
  if (!token) throw new Error(`fetchRepoFileStrict ${repo}:${path}: no usable GitHub transport`);
  const r = await githubFetch(`https://api.github.com/${apiPath}`, { site: "github.fetch-repo-file-strict",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github.raw" },
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (r.status === 404) return null;
  if (!r.ok) {
    const e = await githubHttpErrorFrom(r);
    throw new GithubReadError(`fetchRepoFileStrict ${repo}:${path}: ${e.message}`, e);
  }
  return await r.text();
}

/** Pure: does a `gh api` error message report a confirmed 404 (and nothing else)? */
export function isNotFoundMessage(msg: string): boolean {
  return /\(HTTP 404\)/.test(msg);
}

/** Outcome of {@link ensureFreshHeadRun}: `true` applied, `false` nothing changed (refused / no
 * transport), `"stranded"` a draft toggle converted the PR to draft but could not mark it ready again,
 * `"held"` a draft toggle found the PR already draft (or could not prove its convert was its own), so it
 * left the draft alone — never mark ready / reopen a draft the app did not demonstrably create. */
/** `"unconfirmed"` (reopen only, PR #1673 review): an ambiguous close failure whose outcome could not be
 * read back — the close MAY have landed. The caller keeps its intent marker for reconciliation/escalation. */
export type FreshHeadRunResult = boolean | "stranded" | "held" | "closed" | "unconfirmed";

/** Bounds for {@link reopenPullRequestWithRetry} (issue #1257). */
export interface ReopenRetryOpts {
  /** Total reopen attempts (default 4). */
  attempts?: number;
  /** First backoff delay; doubles per attempt (default 2 s). */
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** The `gh` runner; tests inject it. Defaults to {@link runGh} with the fresh-head-run deadline. */
  gh?: (args: string[]) => Promise<string>;
  /** When known, the earliest time (ms, skew already applied) nwf's own close could have landed. The
   * last `closed` event must then be that close: at/after this time, with no `reopened` in between —
   * a same-account close+reopen+close cycle after it is a person's deliberate re-close (PR #1780 review). */
  closedSinceMs?: number;
  /** When known, the issue-event id of nwf's OWN close (PR #1780 review): the strongest evidence. The PR's
   * last `closed` event must then BE that event — timestamps alone cannot tell an earlier same-account
   * close/reopen inside the skew window from a later re-close cycle. */
  closedEventId?: number;
  /** PR #1780 review: re-proves the run still owns the PR AND is live, checked after every awaited
   * closer read and immediately before each `gh pr reopen`. `false` (or a throw) vetoes the reopen, so a
   * run cancelled/replaced while evidence was being read never resurrects its PR. */
  stillOwns?: () => Promise<boolean>;
}

/** Reopen a PR that nwf itself closed, retrying with exponential backoff (issue #1257). A failed
 * `gh pr reopen` may still have landed (lost response), so after each failure the PR's state is
 * re-read: OPEN counts as success. Returns `false` only when every attempt failed and the PR is not
 * confirmed open — the caller must then escalate, never treat the PR as abandoned. Never throws. */
export async function reopenPullRequestWithRetry(repo: string, number: number | string, opts: ReopenRetryOpts = {}): Promise<boolean> {
  // Fenced like every PR mutation: a cached CLOSED snapshot must not outlive a successful reopen.
  return await withPrWrite(repo, number, () => reopenPullRequestWithRetryUnfenced(repo, number, opts));
}

async function reopenPullRequestWithRetryUnfenced(repo: string, number: number | string, opts: ReopenRetryOpts): Promise<boolean> {
  const n = String(number);
  const gh = opts.gh ?? ((args: string[]) => runGh(args, { site: "github.ensure-fresh-head-run", timeoutMs: FRESH_HEAD_RUN_TIMEOUT_MS }));
  const attempts = Math.max(1, opts.attempts ?? 4);
  const base = opts.baseDelayMs ?? 2_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(base * 2 ** (i - 1));
    // Issue #1346: never reopen a PR a person closed. nwf's own close is made under the viewer's
    // account, so the PR's LAST `closed` event must be by the viewer; any other actor is a human
    // (or another tool) and the reopen is refused for good. An unreadable closer is retried, then
    // fails closed (false) so the caller escalates rather than resurrecting a deliberate close.
    const closer = await readLastCloser(gh, repo, n, opts.closedSinceMs, opts.closedEventId);
    if (closer.kind === "other") {
      console.warn(`[reopen] refusing to reopen ${repo}#${n}: last closed by ${closer.login}, not nwf (${closer.viewer})`);
      return false;
    }
    if (closer.kind === "unknown") continue;
    if (opts.stillOwns && !(await opts.stillOwns().catch(() => false))) {
      console.warn(`[reopen] refusing to reopen ${repo}#${n}: the run no longer owns it or is no longer live`);
      return false;
    }
    try {
      await gh(["pr", "reopen", n, "--repo", repo]);
      return true;
    } catch {
      try {
        const v: unknown = JSON.parse(await gh(["pr", "view", n, "--repo", repo, "--json", "state"]));
        if (v !== null && typeof v === "object" && Reflect.get(v, "state") === "OPEN") return true;
      } catch {
        // unreadable — retry the reopen
      }
    }
  }
  return false;
}

/** Who closed a PR last, relative to the account nwf acts as (issue #1346). */
export type LastCloser = { kind: "self" } | { kind: "other"; login: string; viewer: string } | { kind: "unknown" };

/** Pure: classify the actor of the LAST `closed` event in a PR's issue events (pages may be
 * `--slurp`-nested) against the viewer login. No `closed` event, or one without an actor, is unknown. */
export function classifyLastCloser(events: unknown, viewer: string, closedSinceMs?: number, closedEventId?: number): LastCloser {
  const flat: unknown[] = Array.isArray(events) ? events.flat() : [];
  for (let i = flat.length - 1; i >= 0; i--) {
    const e = flat[i];
    if (!isRecord(e) || e.event !== "closed") continue;
    const actor = isRecord(e.actor) && typeof e.actor.login === "string" ? e.actor.login : "";
    if (actor === "" || viewer === "") return { kind: "unknown" };
    if (!sameGithubLogin(actor, viewer)) return { kind: "other", login: actor, viewer };
    // PR #1780 review: the persisted id of nwf's own close event identifies it exactly — any other last
    // close (an older one, or a re-close after a reopen) is not nwf's.
    if (closedEventId !== undefined) return e.id === closedEventId ? { kind: "self" } : { kind: "other", login: `${actor} (not nwf's recorded close)`, viewer };
    if (closedSinceMs === undefined) return { kind: "self" };
    // Bound to nwf's own close (PR #1780 review): the same account (a personal token) can also be the
    // operator, so the latest close must be the one nwf just made — not older, and not a re-close after a reopen.
    const at = Date.parse(typeof e.created_at === "string" ? e.created_at : "");
    if (!Number.isFinite(at)) return { kind: "unknown" };
    if (at < closedSinceMs) return { kind: "other", login: `${actor} (not nwf's recorded close)`, viewer };
    // PR #1780 review: identify nwf's close in the ORDERED events — the first same-account close inside the
    // evidence window — and refuse only a reopen AFTER it. A reopen before nwf's close (even within the
    // skew allowance) is not a reopen/re-close cycle.
    const own = flat.findIndex((x) => isRecord(x) && x.event === "closed" && isRecord(x.actor) && typeof x.actor.login === "string" && sameGithubLogin(x.actor.login, viewer) && typeof x.created_at === "string" && Date.parse(x.created_at) >= closedSinceMs);
    const cycled = own < 0 || flat.slice(own + 1).some((x) => isRecord(x) && x.event === "reopened");
    return !cycled ? { kind: "self" } : { kind: "other", login: `${actor} (not nwf's recorded close)`, viewer };
  }
  return { kind: "unknown" };
}

/** The acting account's login via the injected runner: GraphQL `viewer` first — REST `/user` rejects a
 * GitHub App installation token (PR #1780 review, mirrors {@link fetchViewerLogin}) — then REST. */
async function readViewerLogin(gh: (args: string[]) => Promise<string>): Promise<string> {
  try {
    // PR #1780 review: cost-accounted like every other GraphQL read — keep the JSON stdout (no `--jq`)
    // so `ghGraphqlCost` can read `rateLimit.cost`, and extract the login locally.
    const res: unknown = JSON.parse(await gh(["api", "graphql", "-f", `query=${withRateLimitCost("query{viewer{login}}")}`]));
    const data = isRecord(res) ? res.data : undefined;
    const viewer = isRecord(data) ? data.viewer : undefined;
    const login = isRecord(viewer) && typeof viewer.login === "string" ? viewer.login.trim() : "";
    if (login !== "") return login;
  } catch {
    // fall through to REST
  }
  return (await gh(["api", "user", "--jq", ".login"])).trim();
}

async function readLastCloser(gh: (args: string[]) => Promise<string>, repo: string, n: string, closedSinceMs?: number, closedEventId?: number): Promise<LastCloser> {
  try {
    const viewer = await readViewerLogin(gh);
    const events: unknown = JSON.parse(await gh(["api", `repos/${repo}/issues/${n}/events?per_page=100`, "--paginate", "--slurp"]));
    return classifyLastCloser(events, viewer, closedSinceMs, closedEventId);
  } catch {
    return { kind: "unknown" };
  }
}

/** Pure (PR #1780 review): the id of nwf's OWN close event — the LAST `closed` event, when it is by the
 * viewer, has a numeric id and landed at/after `closedSinceMs`. Read right after the close lands, so it is
 * the event nwf just created; `undefined` when it cannot be identified (time-based evidence only). */
export function findOwnCloseEventId(events: unknown, viewer: string, closedSinceMs: number, preCloseCount?: number): number | undefined {
  const all: unknown[] = Array.isArray(events) ? events.flat() : [];
  if (viewer === "") return undefined;
  // PR #1780 review: `preCloseCount` is the event-timeline length read just BEFORE nwf's close — every
  // event at or past it happened after the close request, so an earlier same-account close/reopen cycle
  // inside the skew window is excluded instead of being mistaken for nwf's close.
  const boundary = preCloseCount !== undefined && Number.isSafeInteger(preCloseCount) && preCloseCount >= 0 ? preCloseCount : 0;
  const flat = all.slice(boundary);
  // PR #1780 review: the close nwf made is the FIRST close inside the evidence window, and it must still be
  // the last event of its kind — a reopen (or any other close) after it means someone cycled the PR before
  // the id was read, so a manual re-close is never pinned as nwf's own. Fail closed (undefined) instead.
  const first = flat.findIndex((x) => {
    if (!isRecord(x) || x.event !== "closed") return false;
    const at = Date.parse(typeof x.created_at === "string" ? x.created_at : "");
    return Number.isFinite(at) && at >= closedSinceMs;
  });
  if (first < 0) return undefined;
  const e = flat[first];
  if (!isRecord(e)) return undefined;
  const actor = isRecord(e.actor) && typeof e.actor.login === "string" ? e.actor.login : "";
  if (!sameGithubLogin(actor, viewer)) return undefined;
  if (flat.slice(first + 1).some((x) => isRecord(x) && (x.event === "reopened" || x.event === "closed"))) return undefined;
  return typeof e.id === "number" && Number.isSafeInteger(e.id) ? e.id : undefined;
}

/** The PR's event-timeline length right now (PR #1780 review): read before nwf's close as a boundary. */
async function readEventCount(gh: (args: string[]) => Promise<string>, repo: string, n: string): Promise<number | undefined> {
  try {
    const events: unknown = JSON.parse(await gh(["api", `repos/${repo}/issues/${n}/events?per_page=100`, "--paginate", "--slurp"]));
    return Array.isArray(events) ? events.flat().length : undefined;
  } catch {
    return undefined;
  }
}

async function readOwnCloseEventId(gh: (args: string[]) => Promise<string>, repo: string, n: string, closedSinceMs: number, preCloseCount?: number): Promise<number | undefined> {
  try {
    const viewer = await readViewerLogin(gh);
    const events: unknown = JSON.parse(await gh(["api", `repos/${repo}/issues/${n}/events?per_page=100`, "--paginate", "--slurp"]));
    return findOwnCloseEventId(events, viewer, closedSinceMs, preCloseCount);
  } catch {
    return undefined;
  }
}

/** Deadline for every `gh` write in {@link ensureFreshHeadRun} (PR #1480 review): the poll loop awaits
 * these, so an unbounded hung `gh` would block reconciliation for every PR. */
export const FRESH_HEAD_RUN_TIMEOUT_MS = 30_000;

/** Produce a fresh head `pull_request` run so branch protection has a run to count. `ready` marks
 * a draft ready (`gh pr ready`); `reopen` closes then reopens the PR (the `reopened` event fires a
 * fresh run). gh transport only — headless token mode can't reliably drive these, so it no-ops
 * (the poller then simply keeps waiting, i.e. today's behaviour). Best-effort: resolves even on
 * failure so a transient error never wedges the merge-loop. */
/** Clock-skew allowance when matching a PR's `closedAt` against the local close-request time. */
const CLOSE_EVIDENCE_SKEW_MS = 5_000;

/** `gh pr close` on an already-closed PR exits 0 with this diagnostic (PR #1673 review): a no-op close. */
export function isAlreadyClosedNoop(stderr: string, stdout = ""): boolean {
  return /^\s*!?\s*Pull request\b.*\bis already closed\s*$/im.test(`${stderr}\n${stdout}`);
}

/** Whether the PR is CLOSED with a `closedAt` at or after `sinceMs`; `null` when the state is UNREADABLE
 * (unknown outcome — never conflated with a disproven close, PR #1673 review). */
async function closedSince(n: string, repo: string, sinceMs: number): Promise<boolean | null> {
  let v: unknown;
  try {
    v = JSON.parse(await runGh(["pr", "view", n, "--repo", repo, "--json", "state,closedAt"], { site: "github.ensure-fresh-head-run", timeoutMs: FRESH_HEAD_RUN_TIMEOUT_MS }));
  } catch {
    return null;
  }
  if (v === null || typeof v !== "object") return null;
  const state = Reflect.get(v, "state");
  if (state !== "CLOSED" && state !== "MERGED" && state !== "OPEN") return null;
  const at = Date.parse(String(Reflect.get(v, "closedAt") ?? ""));
  return state === "CLOSED" && Number.isFinite(at) && at >= sinceMs;
}

/** Pure (PR #1673 review): whether a failed `gh pr close` is AMBIGUOUS (timeout, network, 5xx —
 * GitHub may have applied it) rather than a definite refusal (auth/permission/not-found), via the shared
 * GitHub failure classifier. Rate-limit refusals are definite (never applied). Only an ambiguous failure may be reconciled against the PR's state. */
export function isAmbiguousCloseFailure(stderr: string, timedOut: boolean): boolean {
  const f = classifyGithubError(new GithubReadError(stderr.trim() || "gh pr close failed", { timedOut }));
  // A rate-limit refusal is transient but DEFINITE: GitHub rejected the request, so the close never
  // landed and a recent human close must not be adopted as app-owned (PR #1673 review).
  return f.transient && f.cause !== "rate-limit" && f.cause !== "secondary-rate-limit";
}

export async function ensureFreshHeadRun(
  repo: string,
  number: number | string,
  action: FreshHeadRunAction,
  onConverted?: () => Promise<void>,
  verifyConverted?: () => Promise<boolean | null>,
  onClosing?: () => Promise<void>,
  reopenOpts?: ReopenRetryOpts,
  onClosed?: (closedSinceMs: number, closedEventId?: number, observedAt?: string) => Promise<void>,
  beforeMutate?: () => Promise<boolean>,
): Promise<FreshHeadRunResult> {
  return await withPrWrite(repo, number, () => ensureFreshHeadRunUnfenced(repo, number, action, onConverted, verifyConverted, onClosing, reopenOpts, onClosed, beforeMutate));
}

async function ensureFreshHeadRunUnfenced(
  repo: string,
  number: number | string,
  action: FreshHeadRunAction,
  onConverted?: () => Promise<void>,
  // Toggle only (PR #1480 review): proves, AFTER the convert, that the PR's draft is the app's own
  // convert (`gh pr ready --undo` exits 0 on an already-draft PR). `false` → leave the draft alone.
  // `null` = the proof is UNREADABLE right now (not disproven).
  verifyConverted?: () => Promise<boolean | null>,
  // Reopen only (issue #1257): persists the app's "I am closing this PR" marker BEFORE the close, so a
  // crash or a failed reopen leaves durable evidence the merge path reopens from. Throws → no close.
  onClosing?: () => Promise<void>,
  reopenOpts?: ReopenRetryOpts,
  // Reopen only: records that the close LANDED (vs. intent only), so an OPEN PR carrying the intent
  // marker is re-nudged rather than treated as a completed close+reopen.
  onClosed?: (closedSinceMs: number, closedEventId?: number, observedAt?: string) => Promise<void>,
  // Ready/toggle only (issue #2051): re-checked right before the FIRST mutation; `false` → nothing changed.
  // A reopen is vetoed by `onClosing` instead. Never re-checked after a convert, which must be undone.
  beforeMutate?: () => Promise<boolean>,
): Promise<FreshHeadRunResult> {
  if (!(await useGh())) return false;
  const n = String(number);
  const gh = (args: string[]) => runGh(args, { site: "github.ensure-fresh-head-run", timeoutMs: FRESH_HEAD_RUN_TIMEOUT_MS });
  try {
    if (action === "ready") {
      if (beforeMutate && !(await beforeMutate())) return false;
      await gh(["pr", "ready", n, "--repo", repo]);
    } else if (action === "toggle") {
      // Draft toggle (issue #1478): if the convert-to-draft is refused, nothing changed — report failure
      // so the caller can fall back. Once converted, the PR MUST come back ready (a dangling draft would
      // read as a human hold), so the mark-ready is retried once before reporting failure.
      // PR #1480 review: `--undo` succeeds on an ALREADY-draft PR, so a person's convert landing after the
      // caller's snapshot would be silently adopted and un-drafted. Re-read the draft state right before
      // converting (draft or unreadable → hands off), and after it require proof the convert was ours.
      // Closer-look fix: only `false` ("nothing changed") when the PR is PROVABLY unchanged. An unreadable
      // pre-read → "held" (no fallback); a failed `--undo` may still have converted (timeout after GitHub
      // applied it), so re-read and report `false` only on a confirmed still-non-draft PR.
      const readIsDraft = async (): Promise<unknown> => {
        try {
          const v: unknown = JSON.parse(await gh(["pr", "view", n, "--repo", repo, "--json", "isDraft"]));
          return v !== null && typeof v === "object" ? Reflect.get(v, "isDraft") : undefined;
        } catch {
          return undefined;
        }
      };
      if ((await readIsDraft()) !== false) return "held";
      if (beforeMutate && !(await beforeMutate())) return false;
      // PR #1480 review: operation-specific evidence. `gh pr ready --undo` on a PR that became draft
      // between the pre-read and the call exits 0 WITHOUT converting, reporting `is already "in draft"`
      // on stderr. That draft is someone else's (an aggregate transition count cannot tell the two
      // apart), so a no-op undo is "held" — never adopted, recorded as ours, or un-drafted.
      const undo = await runGhIncluding(["pr", "ready", n, "--repo", repo, "--undo"], {
        site: "github.ensure-fresh-head-run",
        timeoutMs: FRESH_HEAD_RUN_TIMEOUT_MS,
      });
      if (!undo.ok) return (await readIsDraft()) === false ? false : "held";
      // Match gh's specific no-op diagnostic only — the success message names the repo, which may
      // itself contain "already" (PR #1480 review).
      if (/is already\s+["\u201c]?in draft/i.test(`${undo.stdout}\n${undo.stderr}`)) return "held";
      const proof = verifyConverted ? await verifyConverted().catch(() => null) : true;
      if (proof === false) return "held";
      if (proof === null) {
        // The undo itself converted (exit 0, not the no-op diagnostic) but the count is unreadable: persist
        // the conversion evidence and leave the PR draft. The restore pass re-verifies the count later
        // (count === before + 1) before un-drafting, so an unverified hold is never removed.
        await onConverted?.().catch(() => undefined);
        return "stranded";
      }
      // Record that THIS convert happened (proof of app ownership for a later restore) before attempting
      // the mark-ready. Best-effort: a failed write leaves the intent-only marker, whose draft restore
      // fails closed into the hold-aware path.
      await onConverted?.().catch(() => undefined);
      // PR #1480 review: the awaited persistence is a window in which a person can mark ready and
      // re-draft; re-prove ownership right before the first mark-ready (as the retry does).
      if (verifyConverted && (await verifyConverted().catch(() => null)) !== true) return "stranded";
      try {
        await gh(["pr", "ready", n, "--repo", repo]);
      } catch {
        // The first request may have landed (lost response) and a person may have re-drafted since:
        // re-prove ownership before retrying, else leave it to the hold-aware restore pass.
        if (verifyConverted && (await verifyConverted().catch(() => null)) !== true) return "stranded";
        try {
          await gh(["pr", "ready", n, "--repo", repo]);
        } catch {
          // Converted but not restored (PR #1480 review): report it distinctly so the caller neither
          // falls back to reopen nor records success; its persisted restore intent heals a later pass.
          return "stranded";
        }
      }
    } else {
      // Issue #1257: once the close landed the PR MUST come back open — a swallowed reopen failure
      // silently abandoned finished work. Retry with backoff; if it still fails report "closed" so
      // the caller keeps its close intent (issue #1782) and the merge path reopens or escalates.
      // PR #1673 review: only a close THIS call performed may authorize recovery. `gh pr close` exits 0
      // on an already-closed PR (a person closed it after the caller's OPEN snapshot) with an
      // `is already closed` diagnostic, and a definite refusal (non-timeout failure) closed nothing —
      // neither is ours, so neither records the confirmed-close marker or reopens.
      const preCloseCount = await readEventCount(gh, repo, n);
      // PR #1780 review: the ownership/liveness guard runs AFTER the awaited event read, immediately
      // before the destructive close, so a cancel/replace during the read vetoes the write.
      if (onClosing) await onClosing();
      const closeStarted = Date.now();
      const close = await runGhIncluding(["pr", "close", n, "--repo", repo], { site: "github.ensure-fresh-head-run", timeoutMs: FRESH_HEAD_RUN_TIMEOUT_MS });
      if (close.ok && isAlreadyClosedNoop(close.stderr, close.stdout)) return false;
      if (!close.ok) {
        // PR #1673 review: a DEFINITE refusal (auth/permission/not-found) closed nothing — a CLOSED state read
        // afterwards is someone else's close, so never reconcile it as ours. Only an AMBIGUOUS failure
        // (timeout/network/5xx — GitHub may have applied it) is reconciled with evidence of THIS close:
        // CLOSED with a `closedAt` no earlier than the request (minus clock skew). An unreadable outcome is
        // "unconfirmed" (not disproven): the caller keeps its intent marker for escalation.
        if (!isAmbiguousCloseFailure(close.stderr, close.timedOut)) return false;
        const landed = await closedSince(n, repo, closeStarted - CLOSE_EVIDENCE_SKEW_MS);
        if (landed === false) return false;
        // PR #1780 review: a recent CLOSED state (or a same-account close event) cannot prove the close
        // was nwf's — a person on the same account may have closed it while the write was in flight. An
        // ambiguous write never authorizes a reopen: report "unconfirmed" so the caller escalates.
        return "unconfirmed";
      }
      const closedSinceMs = closeStarted - CLOSE_EVIDENCE_SKEW_MS;
      // PR #1780 review: pin the exact close event nwf just made, so recovery is bound to it (not a window).
      const closedEventId = await readOwnCloseEventId(gh, repo, n, closedSinceMs, preCloseCount);
      // Issue #1865: the confirming read's time, only when it actually found nwf's close event.
      const observedAt = closedEventId !== undefined ? new Date().toISOString() : undefined;
      if (onClosed) await onClosed(closedSinceMs, closedEventId, observedAt).catch(() => undefined);
      return (await reopenPullRequestWithRetryUnfenced(repo, n, { gh, ...reopenOpts, closedSinceMs, ...(closedEventId !== undefined ? { closedEventId } : {}) })) ? true : "closed";
    }
    return true;
  } catch {
    return false;
  }
}

/** Mark a DRAFT pull request ready for review (un-draft it). Dual-transport: gh shells out to
 * `gh pr ready`; headless token mode runs the GraphQL `markPullRequestReadyForReview` mutation
 * (resolving the PR's node id first). Used by the merge poller's promote-after-validation path
 * (issue #967, PR #968 review): a recovered PR is opened as a draft, but once it has converged and
 * its checks are green it is a validated draft that must be promoted so the merge can land without
 * a human. Returns whether the PR was actually marked ready — `false` on any transport failure,
 * missing token, or a GraphQL error, so the caller falls through to the actionable escalation
 * instead of looping on a promotion that can never succeed. Never throws. */
export async function markPullRequestReady(
  repo: string,
  number: number | string,
  token: string,
  timeoutMs?: number,
  beforeMutate?: () => Promise<boolean>,
): Promise<boolean> {
  return await withPrWrite(repo, number, () => markPullRequestReadyUnfenced(repo, number, token, timeoutMs, beforeMutate));
}

async function markPullRequestReadyUnfenced(
  repo: string,
  number: number | string,
  token: string,
  timeoutMs?: number,
  // Re-checked immediately before the un-draft mutation (after any awaited id lookup), so an
  // ownership verdict can never go stale across the lookup (issue #846 review). `false` → no mutation.
  beforeMutate?: () => Promise<boolean>,
): Promise<boolean> {
  const n = String(number);
  // Optional deadline (issue #846 review): bounds BOTH transports so a caller on a job's critical path
  // (pr.progress-check's draft promotion) can never hang on a stalled ready request.
  const signal = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
  if (await useGh()) {
    try {
      if (beforeMutate && !(await beforeMutate())) return false;
      await runGh(["pr", "ready", n, "--repo", repo], { site: "github.mark-pull-request-ready", timeoutMs });
      return true;
    } catch {
      return false;
    }
  }
  if (!token) return false;
  const [owner, name] = repo.split("/");
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "content-type": "application/json",
  };
  try {
    // Resolve the PR's node id (the mutation keys on it, not the number).
    const idQuery = withRateLimitCost("query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){id}}}");
    const idRes = await githubFetch("https://api.github.com/graphql", { site: "github.mark-pull-request-ready",
      method: "POST",
      headers,
      body: JSON.stringify({ query: idQuery, variables: { o: owner, r: name, n: Number(number) } }),
      signal,
    });
    if (!idRes.ok) return false;
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const idPayload = (await idRes.json()) as { data?: { repository?: { pullRequest?: { id?: string } | null } | null } | null };
    const nodeId = idPayload.data?.repository?.pullRequest?.id;
    if (!nodeId) return false;
    if (beforeMutate && !(await beforeMutate())) return false;
    const mutation =
      "mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{isDraft}}}";
    const mRes = await githubFetch("https://api.github.com/graphql", { site: "github.mark-pull-request-ready",
      method: "POST",
      headers,
      body: JSON.stringify({ query: mutation, variables: { id: nodeId } }),
      signal,
    });
    if (!mRes.ok) return false;
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const mPayload = (await mRes.json()) as {
      data?: { markPullRequestReadyForReview?: { pullRequest?: { isDraft?: boolean } | null } | null } | null;
      errors?: unknown;
    };
    const result = mPayload.data?.markPullRequestReadyForReview?.pullRequest;
    // Confirmed un-drafted (isDraft === false). A GraphQL error or an absent payload is not a success.
    return result?.isDraft === false;
  } catch {
    return false;
  }
}

/** Post a comment on the PR (e.g. `@mergifyio queue`) to enqueue it in the repo's merge queue.
 * gh transport shells out; token mode posts an issue comment via REST. Returns whether the
 * comment was accepted. */
export async function enqueueViaComment(
  repo: string,
  number: number | string,
  token: string,
  comment: string,
  timeoutMs?: number,
): Promise<EnqueuePostAttempt> {
  return await withPrWrite(repo, number, () => enqueueViaCommentUnfenced(repo, number, token, comment, timeoutMs));
}

async function enqueueViaCommentUnfenced(
  repo: string,
  number: number | string,
  token: string,
  comment: string,
  timeoutMs?: number,
): Promise<EnqueuePostAttempt> {
  // `timeoutMs` (issue #1246) bounds the post: the gh child is killed / the request aborted, so a
  // caller inside a lock section is never held by a hung post (the outcome is reconciled from the
  // posted comments, never assumed). Returns the posted comment's id (null when the transport answered without a readable one), or
  // the structured failure (issue #1239 — never swallowed, so the caller can classify/retry/report
  // it). The id anchors Mergify-reply classification to THIS command (#1165).
  const n = String(number);
  if (await useGh()) {
    // `-i` makes gh print the HTTP status line + headers (on failure too), so a secondary-limit
    // `Retry-After` reaches the classifier instead of being lost with stdout (review #1240).
    const r = await runGhIncluding(["api", "-i", `repos/${repo}/issues/${n}/comments`, "-f", `body=${comment}`], { site: "github.enqueue-via-comment", ...(timeoutMs === undefined ? {} : { timeoutMs }) });
    if (r.ok) {
      const parsed = parseGhIncludeOutput(r.stdout);
      let id = Number.NaN;
      try {
        const body: unknown = JSON.parse(parsed.body);
        id = body !== null && typeof body === "object" ? Number(Reflect.get(body, "id")) : Number.NaN;
      } catch {
        // An unreadable body still means GitHub accepted the post; only the id is unknown.
      }
      return { ok: true, id: Number.isSafeInteger(id) && id > 0 ? id : null };
    }
    // A killed (deadline) post is transient + uncertain: the caller reconciles it from the comments.
    if (r.timedOut) return { ok: false, error: new GithubReadError(`comment post exceeded ${timeoutMs} ms`, { timedOut: true }) };
    return { ok: false, error: ghIncludeError(r.stdout, r.stderr, new Date(), r.timedOut) };
  }
  if (!token) return { ok: false, error: new GithubReadError("no GitHub transport available (configure gh or GITHUB_TOKEN)") };
  let r: Response;
  try {
    r = await githubFetch(`https://api.github.com/repos/${repo}/issues/${n}/comments`, { site: "github.enqueue-via-comment",
    method: "POST",
    ...(timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
    },
    body: JSON.stringify({ body: comment }),
    });
  } catch (error) {
    return { ok: false, error };
  }
  if (!r.ok) return { ok: false, error: await githubHttpErrorFrom(r) };
  const j: unknown = await r.json().catch(() => null);
  const id = j !== null && typeof j === "object" && "id" in j ? Number(j.id) : Number.NaN;
  return { ok: true, id: Number.isSafeInteger(id) && id > 0 ? id : null };
}

// ── Epic base-branch admission (ADR 0003, rule 2) ───────────────────────────
// `ensureBaseBranch` is the create-if-missing primitive that guarantees an epic's integration
// branch exists BEFORE any task fans out, with an `epic/*` guard so a typo can't silently spawn a
// wrong-rooted branch. It is idempotent — an existing branch is a NO-OP (the ref is never reset,
// which would nuke in-flight task PRs stacked on it) — so it is safe to call repeatedly: at
// admission (fail fast), from the durable `ensure-base-branch` head task, and again on a re-plan.

/** Thrown when a base branch that does NOT match the `epic/*` convention is missing. A
 * non-`epic/*` base must already exist — a mistyped name is an operator error, not something to
 * auto-create off the default branch (that would silently produce a wrong-rooted branch). */
export class BaseBranchMustExistError extends Error {
  readonly branch: string;
  constructor(branch: string) {
    super(
      `base branch "${branch}" does not exist and is not an epic/* branch, so it will not be ` +
        `auto-created — create it first, or use the epic/* convention for an auto-created ` +
        `integration branch`,
    );
    this.name = "BaseBranchMustExistError";
    this.branch = branch;
  }
}

/** Whether `branch` matches the auto-creatable `epic/*` convention (migration 019). */
export function isEpicBranch(branch: string): boolean {
  return branch.startsWith("epic/");
}

/** Resolve the head commit SHA of `branch` on `repo`, or `null` when the branch does not exist
 * (a 404 from the git-ref endpoint). Throws on a transport failure OR a malformed 2xx body (no
 * `object.sha`) — only an explicit 404 proves absence. */
function branchHeadSha(repo: string, branch: string, token: string, timeoutMs?: number, signal?: AbortSignal): Promise<string | null> {
  return fetchRefSha(repo, `heads/${branch}`, token, timeoutMs, signal);
}

/** The SHA a git ref (without its `refs/` prefix) points at, or `null` on a confirmed 404. Throws on a
 * missing transport, a transport failure or a malformed body. */
export async function fetchRefSha(repo: string, ref: string, token: string, timeoutMs?: number, signal?: AbortSignal): Promise<string | null> {
  // Percent-encode each ref SEGMENT (git permits `#`, `?`, spaces, etc. in a branch name) while
  // preserving the `/` separators that git uses for hierarchical refs (`feat/x`). Interpolating the
  // raw name would, in the direct `fetch` URL, let a `#` start a fragment (and `?` a query) — the
  // path is truncated, the wrong ref (or a 404) is read, and the no-progress guard fails open. gh
  // api receives the same already-encoded path.
  const encodedRef = ref.split("/").map(encodeURIComponent).join("/");
  const apiPath = `repos/${repo}/git/ref/${encodedRef}`;
  if (await useGh()) {
    try {
      // A bounded caller's `timeoutMs` kills a hung gh child; a kill is a non-404 failure → throws.
      const out = await runGh(["api", apiPath], { site: "github.branch-head-sha", ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(signal ? { signal } : {}) });
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      const j = JSON.parse(out) as { object?: { sha?: string } };
      return requireRefSha(j, apiPath);
    } catch (err) {
      if (err instanceof MalformedRefError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (isNotFoundMessage(msg)) return null;
      throw err;
    }
  }
  if (!token) throw new Error(`no GitHub transport available to read ${apiPath}`);
  const r = await githubFetch(`https://api.github.com/${apiPath}`, { site: "github.branch-head-sha",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    ...fetchSignal(timeoutMs ?? 0, signal),
  });
  if (r.status === 404) return null;
  if (!r.ok) throw await githubHttpErrorFrom(r);
  // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
  const j = (await r.json()) as { object?: { sha?: string } };
  return requireRefSha(j, apiPath);
}

/** A successful git-ref read whose body carries no `object.sha` (e.g. a non-exact match's array, or a
 * truncated body). It is NOT proof of absence — only an explicit 404 is — so it throws instead of
 * resolving `null`, keeping every caller fail-closed (#1142 review). */
class MalformedRefError extends Error {}

function requireRefSha(j: { object?: { sha?: string } } | null, apiPath: string): string {
  const sha = j?.object?.sha;
  if (typeof sha !== "string" || sha === "") throw new MalformedRefError(`malformed git-ref response for ${apiPath}: no object.sha`);
  return sha;
}

/** The ancestry relationship between two commits on `repo`, from GitHub's compare endpoint
 * (`compare/<base>...<head>`). `status` is GitHub's verdict — `"ahead"` (head strictly descends
 * base — a fast-forward from base to head is possible), `"behind"`, `"identical"`, or `"diverged"` —
 * and `aheadBy`/`behindBy` are the commit counts either side of the merge-base. The no-advance
 * self-heal (#818) uses this to prove a recorded push-checkpoint SHA is a *strict fast-forward*
 * descendant of the PR head (`status === "ahead"`, `behindBy === 0`, `aheadBy > 0`) before it moves
 * the head — a diverged/behind checkpoint is NOT safe to fast-forward onto and must escalate instead.
 * `null` when no transport is usable (idle); throws only on a genuine transport failure. */
export interface CommitComparison {
  readonly status: "ahead" | "behind" | "identical" | "diverged";
  readonly aheadBy: number;
  readonly behindBy: number;
  /** The compared head commits' messages (GitHub returns up to 250), when the response lists them.
   *  Used to tie a recovered branch's commits to its issue (issue #1138). */
  readonly commitMessages?: readonly string[];
  /** The merge base of the two refs (`merge_base_commit.sha`), when the response carries a valid SHA.
   *  Used to pin a dead-end base's immutable replay cutoff (issue #899). */
  readonly mergeBase?: string;
}

export async function compareCommits(
  repo: string,
  base: string,
  head: string,
  token: string,
  opts: { signal?: AbortSignal } = {},
): Promise<CommitComparison | null> {
  // Encode each ref/SHA so a branch name containing git-legal-but-URL-significant characters
  // (`#`, `?`, spaces) can't truncate the path (same hazard branchHeadSha guards). The `...`
  // three-dot separator between the two encoded refs is the compare API's own syntax, not a ref char.
  const enc = (r: string) => r.split("/").map(encodeURIComponent).join("/");
  const apiPath = `repos/${repo}/compare/${enc(base)}...${enc(head)}`;
  const parse = (body: string): CommitComparison => {
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const j = JSON.parse(body) as { status?: unknown; ahead_by?: unknown; behind_by?: unknown; commits?: unknown; merge_base_commit?: unknown };
    const status = j.status === "ahead" || j.status === "behind" || j.status === "identical" || j.status === "diverged" ? j.status : "diverged";
    // Validate the commit counts at THIS transport boundary rather than lean on the downstream
    // `Number.isInteger` gate (Copilot review of #819). A bare `Number(j.ahead_by ?? 0)` silently
    // COERCES a malformed value into a spurious ancestry proof: `Number("1")`/`Number(true)` === `1`,
    // and `Number.isInteger(1e21)` is `true` for an unsafe magnitude — any of which would pass the
    // self-heal's `Number.isInteger`/`aheadBy > 0` fast-forward check and PATCH the ref WITHOUT a
    // genuine GitHub ancestry proof. A MISSING count is a legitimate zero (GitHub omits it), but a
    // PRESENT value must be a real, non-negative SAFE integer NUMBER; anything else (string, boolean,
    // float, unsafe magnitude) is a corrupt/tampered response we reject by throwing — `compareCommits`
    // fails, the self-heal's `catch` degrades to `{ healed: false }`, and the round escalates instead
    // of fast-forwarding on unproven data.
    const count = (v: unknown, field: string): number => {
      if (v === undefined || v === null) return 0;
      if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
        throw new Error(`github compare returned an invalid ${field}: ${JSON.stringify(v)}`);
      }
      return v;
    };
    const commitMessages = Array.isArray(j.commits)
      ? j.commits.flatMap((c: unknown) => {
          const m = c && typeof c === "object" && "commit" in c ? c.commit : undefined;
          const msg = m && typeof m === "object" && "message" in m ? m.message : undefined;
          return typeof msg === "string" ? [msg] : [];
        })
      : undefined;
    const mb = j.merge_base_commit && typeof j.merge_base_commit === "object" && "sha" in j.merge_base_commit ? j.merge_base_commit.sha : undefined;
    const mergeBase = typeof mb === "string" && /^[0-9a-f]{40}$/.test(mb) ? mb : undefined;
    const counts: CommitComparison = { status, aheadBy: count(j.ahead_by, "ahead_by"), behindBy: count(j.behind_by, "behind_by"), ...(mergeBase ? { mergeBase } : {}) };
    return commitMessages ? { ...counts, commitMessages } : counts;
  };
  if (await useGh()) {
    const out = await runGh(["api", apiPath, "-H", "Accept: application/vnd.github+json"], { site: "github.compare-commits", ...(opts.signal ? { signal: opts.signal } : {}) });
    return parse(out);
  }
  if (!token) return null;
  const r = await githubFetch(`https://api.github.com/${apiPath}`, { site: "github.compare-commits",
    ...(opts.signal ? { signal: opts.signal } : {}),
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
  });
  if (!r.ok) throw await githubHttpErrorFrom(r);
  return parse(await r.text());
}

/** Fast-forward `refs/heads/<branch>` on `repo` to `sha` (a NON-force ref update — GitHub itself
 * rejects a non-fast-forward with `422`, a hard backstop beneath the caller's own compare check).
 * Returns `true` when the ref now points at `sha`, `false` when GitHub refused the move as
 * non-fast-forward (`422`) — or, when `expectedSha` is given, when the ref no longer points at it
 * (the compare-and-swap below lost). The no-advance self-heal (#818) uses this to advance a PR head
 * onto a reachable push-checkpoint SHA that the harness pushed but left off the head. `force` is
 * never set: the whole point is to move the head ONLY when it is a safe fast-forward, never to
 * rewrite history.
 *
 * `expectedSha` (optional) makes the move a COMPARE-AND-SWAP on the ref's prior value: read the ref
 * immediately before the PATCH and refuse (`false`) unless it still equals `expectedSha`. The
 * self-heal passes the exact head SHA its fast-forward proof was computed against (`currentHead`), so
 * the mutation's precondition is BOUND TO the validated state instead of being trusted from a
 * separate, earlier ownership read (Copilot review on #819): if a concurrent run advanced/replaced
 * the head after the proof — a superseded straggler that raced past the late `stillOwns()` guard, or
 * any other writer — the ref no longer equals `expectedSha` and the straggler PATCHes nothing.
 * GitHub's ref API exposes no server-side expected-old-value precondition, so this read-verify is the
 * tightest fence the platform allows; combined with the non-force fast-forward invariant (the head
 * can only ever move FORWARD, never rewrite) the residual window is bounded and fail-safe. */
export async function updateBranchRef(
  repo: string,
  branch: string,
  sha: string,
  token: string,
  expectedSha?: string,
): Promise<boolean> {
  const encodedBranch = branch.split("/").map(encodeURIComponent).join("/");
  const apiPath = `repos/${repo}/git/refs/heads/${encodedBranch}`;
  const isNonFastForward = (msg: string) => /\b422\b|not a fast forward|fast[- ]forward/i.test(msg);
  // COMPARE-AND-SWAP precondition: refuse the move unless the ref still points at the SHA the caller
  // validated against. Read as late as possible (right before the PATCH) so the window between the
  // check and the mutation is minimal; a mismatch (or an unreadable/deleted ref → `null`) means the
  // validated base is gone, so the move is refused rather than applied against unproven state.
  if (expectedSha !== undefined) {
    const current = await branchHeadSha(repo, branch, token);
    if (current !== expectedSha) return false;
  }
  if (await useGh()) {
    try {
      await runGh(["api", apiPath, "-X", "PATCH", "-f", `sha=${sha}`, "-F", "force=false"], { site: "github.update-branch-ref" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isNonFastForward(msg)) return false;
      throw err;
    }
    return true;
  }
  if (!token) throw new Error(`no GitHub transport available to update ${apiPath}`);
  const r = await githubFetch(`https://api.github.com/${apiPath}`, { site: "github.update-branch-ref",
    method: "PATCH",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
    },
    body: JSON.stringify({ sha, force: false }),
  });
  if (r.ok) return true;
  if (r.status === 422) return false; // non-fast-forward — refused, as intended
  throw await githubHttpErrorFrom(r);
}

/** Create `refs/heads/<branch>` pointing at `sha`. Idempotent: a concurrent create / re-plan
 * that already made the ref (GitHub `422 Reference already exists`) is treated as a no-op.
 * Returns `true` when this call actually created the ref, `false` when it lost the race and the
 * ref already existed (the 422 case) — so the caller can report an honest exists/created outcome. */
async function createBranchRef(
  repo: string,
  branch: string,
  sha: string,
  token: string,
): Promise<boolean> {
  const ref = `refs/heads/${branch}`;
  if (await useGh()) {
    try {
      await runGh(["api", `repos/${repo}/git/refs`, "-X", "POST", "-f", `ref=${ref}`, "-f", `sha=${sha}`], { site: "github.create-branch-ref" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/\b422\b|already exists/i.test(msg)) return false; // idempotent — someone else created it
      throw err;
    }
    return true;
  }
  if (!token) throw new Error(`no GitHub transport available to create ${ref}`);
  const r = await githubFetch(`https://api.github.com/repos/${repo}/git/refs`, { site: "github.create-branch-ref",
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
    },
    body: JSON.stringify({ ref, sha }),
  });
  if (r.ok) return true;
  if (r.status === 422) return false; // reference already exists — idempotent
  throw await githubHttpErrorFrom(r);
}

/** The outcome of `ensureBaseBranch`: the branch was already present (`exists`, a no-op) or was
 * just created off the default branch HEAD (`created`). */
export type EnsureBaseBranchResult = "exists" | "created";

/** Guarantee the epic base `branch` exists on `repo` (ADR 0003 rule 2), idempotently:
 *   • already exists → `"exists"` — NO-OP; the ref is never moved/reset.
 *   • missing and matches `epic/*` → create `refs/heads/<branch>` off the default branch HEAD,
 *     return `"created"`.
 *   • missing and not `epic/*` → throw `BaseBranchMustExistError` (a non-`epic/*` base must
 *     pre-exist; a typo must fail fast, not silently spawn a wrong-rooted branch).
 * Safe to call repeatedly (at admission AND as the durable head task, and on a re-plan). */
export async function ensureBaseBranch(
  repo: string,
  branch: string,
  token: string,
  retry: TransientRetryOpts = {},
): Promise<EnsureBaseBranchResult> {
  // Every GitHub call here is idempotent, so a transient network blip (dial / i/o timeout, reset,
  // 5xx) is retried with backoff in-process instead of failing the durable job outright (#1628).
  const r = <T>(fn: () => Promise<T>): Promise<T> => retryTransientGithub(fn, retry);
  const existing = await r(() => branchHeadSha(repo, branch, token));
  if (existing !== null) return "exists"; // never reset an existing ref

  if (!isEpicBranch(branch)) throw new BaseBranchMustExistError(branch);

  const defaultBranch = await r(() => fetchDefaultBranch(repo, token));
  if (!defaultBranch) {
    throw new Error(`cannot resolve the default branch of ${repo} to create ${branch}`);
  }
  const defaultSha = await r(() => branchHeadSha(repo, defaultBranch, token));
  if (!defaultSha) {
    throw new Error(`cannot resolve HEAD of default branch ${defaultBranch} on ${repo} to create ${branch}`);
  }
  // A concurrent create / re-plan may have raced us to the ref (GitHub 422); in that case it
  // already exists and we did not create it, so report "exists" rather than misleading "created".
  // A retried POST whose first attempt actually landed then sees 422 → "exists", still correct.
  const created = await r(() => createBranchRef(repo, branch, defaultSha, token));
  return created ? "created" : "exists";
}

// ── Epic promotion PR (issue #299) ──────────────────────────────────────────
// Once an epic's slices have all merged into its `epic/*` integration branch, the poller opens a
// single `epic/* → <default>` promotion PR to deliver the epic. These helpers are the GitHub side
// of that: discover an already-open promotion PR (idempotency against a crash between create and
// the DB write) and, when none exists, create it.

/** A pull request discovered for a head branch — the subset the promotion idempotency check reads. */
export interface HeadPr {
  number: number;
  url: string;
  state: string;
  baseRef: string | null;
  /** True when the PR was MERGED (not merely closed) — gh `state: MERGED` / REST `merged_at` set. */
  merged?: boolean;
}

/** List the PRs (any state) whose HEAD branch is `headBranch` on `repo`. Used to reconcile the
 * promotion PR idempotently: an `epic/*` integration branch is only ever the HEAD of its promotion
 * PR (slices target it as their BASE), so any result is that promotion PR. Returns `null` when no
 * transport is usable (idle — the caller retries next pass). */
export async function listPrsForHead(
  repo: string,
  headBranch: string,
  token: string,
): Promise<HeadPr[] | null> {
  if (await useGh()) {
    const out = await runGh([
      "pr",
      "list",
      "--repo",
      repo,
      "--head",
      headBranch,
      "--state",
      "all",
      "--json",
      "number,url,state,baseRefName",
      "--limit",
      "20",
    ], { site: "github.list-prs-for-head" });
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const arr = JSON.parse(out) as { number?: number; url?: string; state?: string; baseRefName?: string | null }[];
    return arr.map((p) => ({
      number: Number(p.number),
      url: p.url ?? "",
      state: (p.state ?? "").toLowerCase(),
      baseRef: p.baseRefName ?? null,
      merged: (p.state ?? "").toUpperCase() === "MERGED",
    }));
  }
  if (!token) return null;
  const owner = repo.split("/")[0];
  const r = await githubFetch(
    `https://api.github.com/repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:${headBranch}`)}&per_page=20`,
    { site: "github.list-prs-for-head", headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" } },
  );
  if (!r.ok) throw await githubHttpErrorFrom(r);
  // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
  const arr = (await r.json()) as { number?: number; html_url?: string; state?: string; merged_at?: string | null; base?: { ref?: string | null } }[];
  return arr.map((p) => ({
    number: Number(p.number),
    url: p.html_url ?? "",
    state: (p.state ?? "").toLowerCase(),
    baseRef: p.base?.ref ?? null,
    merged: typeof p.merged_at === "string" && p.merged_at !== "",
  }));
}

/** The identity of a freshly-created (or reused) PR. */
export interface CreatedPr {
  number: number;
  url: string;
}

/** Open a pull request from `headBranch` into `baseBranch` on `repo`. Returns the new PR's
 * number + URL, or `null` when no transport is usable (idle — the caller retries next pass). Throws
 * on a genuine create failure so the caller logs and retries rather than silently losing the PR.
 * `opts.draft` (default `false`) opens the PR as a DRAFT — the feature-run blocked reconcile (issue
 * #967) uses it because a PR opened from a self-reported-`blocked` branch was never vouched
 * review-ready by the agent. */
export async function createPullRequest(
  repo: string,
  headBranch: string,
  baseBranch: string,
  title: string,
  body: string,
  token: string,
  opts?: { draft?: boolean },
): Promise<CreatedPr | null> {
  const draft = opts?.draft === true;
  // Enforce the Conventional-Commits title at birth (issue #363) — the ONE grammar in prTitle.ts.
  title = normalizePrTitle(title);
  if (await useGh()) {
    const args = [
      "pr",
      "create",
      "--repo",
      repo,
      "--base",
      baseBranch,
      "--head",
      headBranch,
      "--title",
      title,
      "--body",
      body,
    ];
    if (draft) args.push("--draft");
    const out = await runGh(args, { site: "github.create-pull-request" });
    // `gh pr create` prints the new PR's URL on stdout; parse its number from the canonical path.
    const url = out.trim().split(/\s+/).pop() ?? "";
    const pr = parsePr(url); // the ONE PR-shape grammar (#856)
    if (!pr) throw new Error(`could not parse a PR number from \`gh pr create\` output: ${out.trim()}`);
    return { number: pr.number, url };
  }
  if (!token) return null;
  const r = await githubFetch(`https://api.github.com/repos/${repo}/pulls`, { site: "github.create-pull-request",
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
    },
    body: JSON.stringify({ title, head: headBranch, base: baseBranch, body, ...(draft ? { draft: true } : {}) }),
  });
  if (!r.ok) throw await githubHttpErrorFrom(r);
  // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
  const j = (await r.json()) as { number?: number; html_url?: string };
  return { number: Number(j.number), url: j.html_url ?? "" };
}

/** The outcome of `ensurePromotionPr`: the promotion PR's number + URL and whether THIS call
 * created it (`created: false` ⇒ an existing one was reused, keeping the open idempotent). */
export interface EnsurePromotionPrResult extends CreatedPr {
  created: boolean;
}

/** Idempotently guarantee the `headBranch → baseBranch` promotion PR exists on `repo`. First
 * reconciles against GitHub — an `epic/*` integration branch is only ever the HEAD of its own
 * promotion PR, so ANY open/merged PR from it IS that promotion PR and is reused (this closes the
 * window where a crash between GitHub-create and the DB write would otherwise duplicate the PR).
 * Only when none exists is a new one created. Returns `null` when no transport is usable. */
export async function ensurePromotionPr(
  repo: string,
  headBranch: string,
  baseBranch: string,
  title: string,
  body: string,
  token: string,
): Promise<EnsurePromotionPrResult | null> {
  const existing = await listPrsForHead(repo, headBranch, token);
  if (existing === null) return null; // no transport → retry next pass
  // Prefer a PR that already targets the intended base; otherwise reuse any PR from this branch
  // (the head is unique to the promotion PR, so this can only be it).
  const reuse = existing.find((p) => p.baseRef === baseBranch) ?? existing[0];
  if (reuse && Number.isFinite(reuse.number) && reuse.number > 0) {
    return { number: reuse.number, url: reuse.url, created: false };
  }
  const created = await createPullRequest(repo, headBranch, baseBranch, title, body, token);
  if (!created) return null;
  return { ...created, created: true };
}

/** Bring a PR's head up to date with its base (GitHub's "Update branch" — `PUT
 * /pulls/{n}/update-branch`, the API behind `gh pr update-branch`). `expectedHeadSha` pins the head
 * the caller judged, so a concurrent push makes GitHub refuse (422) rather than merge base into a
 * head nobody inspected. Returns whether GitHub accepted the update; never throws (best-effort —
 * a refusal falls through to the caller's existing remediation). Issue #951. */
export async function updatePrBranch(
  repo: string,
  number: number | string,
  token: string,
  expectedHeadSha: string | null,
): Promise<boolean> {
  const apiPath = `repos/${repo}/pulls/${number}/update-branch`;
  try {
    if (await useGh()) {
      const args = ["api", "-X", "PUT", apiPath, "-H", "Accept: application/vnd.github+json"];
      if (expectedHeadSha) args.push("-f", `expected_head_sha=${expectedHeadSha}`);
      await runGh(args, { site: "github.update-pr-branch" });
      return true;
    }
    if (!token) return false;
    const r = await githubFetch(`https://api.github.com/${apiPath}`, { site: "github.update-pr-branch",
      method: "PUT",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
      },
      body: JSON.stringify(expectedHeadSha ? { expected_head_sha: expectedHeadSha } : {}),
    });
    return r.ok;
  } catch {
    return false;
  }
}

/** An OPEN pull request as the orphan-PR sweep reads it (issue #1221). */
export interface OpenPrSummary {
  number: number;
  url: string;
  headRef: string;
  body: string;
  createdAt: string;
  /** The PR's assignee logins (issue #1667): the orphan sweep skips a PR assigned only to other logins. */
  assignees: string[];
}

/** Pure: assignee logins from a gh (`{login}`) or REST (`{login}`) assignee array. */
function assigneeLogins(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((a: unknown) => (a !== null && typeof a === "object" && "login" in a && typeof a.login === "string" ? [a.login] : []));
}

/** List EVERY OPEN pull request of a repo (head ref + body, for nwf-marker detection) — issue #1221's
 * orphan sweep. Paginates through all open PRs on both transports (an old orphan beyond a fixed cap
 * would otherwise never be examined), bounded by ONE deadline (`timeoutMs`) shared across the gh call
 * / every REST page, so a stalled read throws into the sweep's incomplete-read guard instead of
 * wedging the self-scheduling poller. `null` when no transport is usable. Throws on a transport
 * failure or timeout so the caller logs and retries next sweep. */
export const LIST_OPEN_PRS_TIMEOUT_MS = 120_000;

export async function listOpenPrs(
  repo: string,
  token: string,
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<OpenPrSummary[] | null> {
  const timeoutMs = opts.timeoutMs ?? LIST_OPEN_PRS_TIMEOUT_MS;
  if (await useGh()) {
    const out = await runGh(
      [
      "pr",
      "list",
      "--repo",
      repo,
      "--state",
      "open",
      "--json",
        "number,url,headRefName,body,createdAt,assignees",
        "--limit",
        // gh paginates internally up to this; effectively "all open PRs".
        "100000",
      ],
      { site: "github.list-open-prs", timeoutMs },
    );
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const arr = JSON.parse(out) as { number?: number; url?: string; headRefName?: string; body?: string | null; createdAt?: string; assignees?: unknown }[];
    return arr.map((p) => ({
      number: Number(p.number),
      url: p.url ?? "",
      headRef: p.headRefName ?? "",
      body: p.body ?? "",
      createdAt: p.createdAt ?? "",
      assignees: assigneeLogins(p.assignees),
    }));
  }
  if (!token) return null;
  const out: OpenPrSummary[] = [];
  const signal = AbortSignal.timeout(timeoutMs);
  for (let page = 1; ; page++) {
    const r = await githubFetch(
      `https://api.github.com/repos/${repo}/pulls?state=open&per_page=100&page=${page}`,
      { site: "github.list-open-prs", headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" }, signal },
      opts.fetchImpl,
    );
    if (!r.ok) throw await githubHttpErrorFrom(r);
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const arr = (await r.json()) as { number?: number; html_url?: string; head?: { ref?: string }; body?: string | null; created_at?: string; assignees?: unknown }[];
    for (const p of arr) {
      out.push({
        number: Number(p.number),
        url: p.html_url ?? "",
        headRef: p.head?.ref ?? "",
        body: p.body ?? "",
        createdAt: p.created_at ?? "",
        assignees: assigneeLogins(p.assignees),
      });
    }
    if (arr.length < 100) break;
  }
  return out;
}

// ── Issue labelling (issue #896) ────────────────────────────────────────────────────────────────────
// Read open issues + a repo's label set, and add labels to an issue. Same two-transport rule as the
// rest of this module (gh when available/selected, else a token `fetch`). Reads return `null` when no
// transport is usable so the caller can no-op; the label WRITE throws on failure so the apply worker
// records the issue as failed rather than claiming a write that never happened.

/** An open GitHub issue, narrowed to the fields triage reads. Pull requests (which the issues API
 *  also returns) are filtered out by the reader. */
export interface GhIssue {
  number: number;
  title: string;
  body: string;
  url: string;
  labels: string[];
}

/** One JSON call against the GitHub REST API via the configured transport. `null` when no transport
 *  is usable (token mode without a token); throws on a transport/HTTP failure. The path is built by
 *  the caller from a validated `owner/repo` (see {@link isRepoSlug}) and integers only, and `gh` is
 *  invoked with an argument vector (no shell), so datastore values cannot inject a command. */
async function githubJson(
  site: string,
  method: "GET" | "POST" | "PATCH",
  path: string,
  token: string,
  body?: unknown,
  timeoutMs?: number,
): Promise<unknown | null> {
  if (await useGh()) {
    const args = ["api", "--method", method, path];
    if (body !== undefined) args.push("--input", "-");
    const opts = timeoutMs === undefined ? {} : { timeoutMs };
    const out = body === undefined ? await runGh(args, { site, ...(opts) }) : await runGhWithStdin(args, JSON.stringify(body), { site, ...(opts) });
    return out.trim() ? JSON.parse(out) : null;
  }
  if (!token) return null;
  const r = await githubFetch(`https://api.github.com/${path}`, { site,
    method,
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    // ONE signal covers the request AND the body read below (an aborted signal rejects `r.json()`).
    ...(timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
  });
  if (!r.ok) throw await githubHttpErrorFrom(r);
  return await r.json();
}

/** Per-call deadline of the {@link githubRest} seam: the poller awaits it, so a stalled call must not
 *  wedge the self-scheduling loop. Bounds the `gh` child and the fetch (incl. the body read). */
export const GITHUB_REST_TIMEOUT_MS = 30_000;

/** A REST seam bound to `token` (issue #1254, app/deliveryPrecheck.ts `Rest`), every call bounded by
 *  `timeoutMs`. */
export function githubRest(
  site: string,
  token: string,
  timeoutMs: number = GITHUB_REST_TIMEOUT_MS,
): (method: "GET" | "POST" | "PATCH", path: string, body?: unknown) => Promise<unknown> {
  return (method, path, body) => githubJson(site, method, path, token, body, timeoutMs);
}

/** `runGh` with a stdin payload (for `gh api --input -`). Same no-shell argument vector. */
async function runGhWithStdin(args: string[], stdin: string, opts: GhCallOpts): Promise<string> {
  const site = requireSite(opts?.site);
  const { execFile } = await import("node:child_process");
  const started = Date.now();
  return await new Promise<string>((resolve, reject) => {
    const child = execFile("gh", args, { maxBuffer: 16 * 1024 * 1024, timeout: githubDeadlineMs(opts.timeoutMs), signal: githubCancelSignal() }, (err, stdout, stderr) => {
      recordGhCall(site, args, err ? 1 : 0, String(stdout ?? ""), String(stderr ?? ""), started);
      if (err) reject(new Error(String(stderr || "").trim() || err.message));
      else resolve(String(stdout));
    });
    child.stdin?.end(stdin);
  });
}

/** True for a plain `owner/repo` slug — the only shape triage will put into an API path. */
export function isRepoSlug(repo: string): boolean {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) && !repo.includes("..");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** List up to `limit` open issues (oldest-updated first is NOT guaranteed — GitHub's default
 *  `created desc`), excluding pull requests. `null` when no transport is usable. */
export async function listOpenIssues(
  repo: string,
  limit: number,
  token: string,
  accept: (issue: GhIssue) => boolean = () => true,
): Promise<GhIssue[] | null> {
  if (!isRepoSlug(repo)) throw new Error(`invalid repo slug: ${repo}`);
  if (!Number.isInteger(limit) || limit < 0) throw new Error(`invalid issue limit: ${limit}`);
  const issues: GhIssue[] = [];
  if (limit === 0) return issues;
  // No fixed page cap: a cap counted in RAW pages starves older eligible issues behind a wall of
  // labelled/decided/PR entries forever (every tick rescans the same pages). Stop only on the
  // eligible-issue limit or API exhaustion.
  for (let page = 1; issues.length < limit; page++) {
    const res = await githubJson("github.list-open-issues", "GET", `repos/${repo}/issues?state=open&per_page=100&page=${page}`, token);
    if (res === null) return page === 1 ? null : issues;
    if (!Array.isArray(res) || res.length === 0) break;
    for (const raw of res) {
      if (!isRecord(raw)) continue;
      const r = raw;
      if (r.pull_request !== undefined || typeof r.number !== "number") continue;
      const labels = Array.isArray(r.labels)
        ? r.labels.map((l) => (typeof l === "string" ? l : isRecord(l) ? String(l.name ?? "") : "")).filter((n) => n !== "")
        : [];
      const issue: GhIssue = {
        number: r.number,
        title: typeof r.title === "string" ? r.title : "",
        body: typeof r.body === "string" ? r.body : "",
        url: typeof r.html_url === "string" ? r.html_url : `https://github.com/${repo}/issues/${r.number}`,
        labels,
      };
      if (accept(issue)) issues.push(issue);
      // Enforce the documented limit here (not via downstream slicing): stop at `limit`.
      if (issues.length >= limit) return issues;
    }
    if (res.length < 100) break;
  }
  return issues;
}

/** The repo's label names. `null` when no transport is usable. */
export async function listRepoLabels(repo: string, token: string): Promise<string[] | null> {
  if (!isRepoSlug(repo)) throw new Error(`invalid repo slug: ${repo}`);
  const names: string[] = [];
  for (let page = 1; page <= 10; page++) {
    const res = await githubJson("github.list-repo-labels", "GET", `repos/${repo}/labels?per_page=100&page=${page}`, token);
    if (res === null) return page === 1 ? null : names;
    if (!Array.isArray(res) || res.length === 0) break;
    for (const raw of res) {
      const name = isRecord(raw) ? raw.name : undefined;
      if (typeof name === "string" && name !== "") names.push(name);
    }
    if (res.length < 100) break;
  }
  return names;
}

/** Add (never replace) labels on an issue. Throws on failure or when no transport is usable — a
 *  write must never silently no-op. */
export async function addIssueLabels(repo: string, issue: number, labels: string[], token: string): Promise<void> {
  if (!isRepoSlug(repo)) throw new Error(`invalid repo slug: ${repo}`);
  if (!Number.isInteger(issue) || issue < 1) throw new Error(`invalid issue number: ${issue}`);
  if (labels.length === 0) return;
  const res = await githubJson("github.add-issue-labels", "POST", `repos/${repo}/issues/${issue}/labels`, token, { labels });
  if (res === null) throw new Error("no GitHub transport available (gh absent and no GITHUB_TOKEN)");
}

/** Open an issue in `repo` (issue #1498: the conflict hot-spot split issue). Returns its number and
 *  URL. Throws on failure or when no transport is usable — a write must never silently no-op. */
export async function createIssue(
  repo: string,
  title: string,
  body: string,
  token: string,
): Promise<{ number: number; url: string }> {
  if (!isRepoSlug(repo)) throw new Error(`invalid repo slug: ${repo}`);
  const res = await githubJson("github.create-issue", "POST", `repos/${repo}/issues`, token, { title, body }, GITHUB_REST_TIMEOUT_MS);
  if (res === null) throw new Error("no GitHub transport available (gh absent and no GITHUB_TOKEN)");
  const rec = typeof res === "object" && res !== null ? new Map(Object.entries(res)) : new Map<string, unknown>();
  const number = rec.get("number");
  const url = rec.get("html_url");
  if (typeof number !== "number" || typeof url !== "string") throw new Error("issue create returned no number/url");
  return { number, url };
}

/** Find EVERY issue (open or closed) in `repo` whose body contains the exact `marker` (issue #1498: the
 * hot-spot filer reconciles a stale claim against GitHub before it may create again), each with its
 * author login so the caller can reject a marker-bearing issue it did not file (the marker is a
 * deterministic hash anyone can compute — PR #1506 review). `[]` when the search answers with no match;
 * THROWS when the search could not run or was truncated, so the caller never mistakes an unknown for
 * "never filed". */
export async function findIssuesByMarker(
  repo: string,
  marker: string,
  token: string,
): Promise<Array<{ number: number; url: string; author: string | null }>> {
  if (!isRepoSlug(repo)) throw new Error(`invalid repo slug: ${repo}`);
  const q = encodeURIComponent(`repo:${repo} is:issue in:body "${marker.replace(/"/g, "")}"`);
  const res = await githubJson("github.search-issues", "GET", `search/issues?q=${q}&per_page=100`, token, undefined, GITHUB_REST_TIMEOUT_MS);
  if (res === null || !isRecord(res) || !Array.isArray(res.items)) throw new Error("issue search returned no result");
  // An incomplete or truncated search cannot prove absence: treat it as unknown (throw) so the caller
  // never deletes a claim and files a duplicate on a partial read.
  const total = typeof res.total_count === "number" ? res.total_count : Number.NaN;
  if (res.incomplete_results === true || !Number.isFinite(total) || total > res.items.length) {
    throw new Error("issue search incomplete; marker absence unknown");
  }
  const out: Array<{ number: number; url: string; author: string | null }> = [];
  for (const raw of res.items) {
    if (!isRecord(raw) || typeof raw.number !== "number" || typeof raw.html_url !== "string") continue;
    if (typeof raw.body !== "string" || !raw.body.includes(marker)) continue;
    const login = isRecord(raw.user) && typeof raw.user.login === "string" ? raw.user.login : null;
    out.push({ number: raw.number, url: raw.html_url, author: login });
  }
  return out;
}

/** The login of the account this app files issues as. THROWS when it cannot be read. GraphQL `viewer`
 * first: unlike REST `GET /user`, it answers for a GitHub App installation token too (PR #1506 review),
 * returning the App's bot login (without the REST `[bot]` suffix — compare via {@link sameGithubLogin}).
 * `GET /user` remains the fallback for user tokens when GraphQL is unavailable. */
export async function fetchViewerLogin(token: string): Promise<string> {
  try {
    const call = await strictGraphql(token, GITHUB_REST_TIMEOUT_MS);
    if (call !== null) {
      const res = await call("query{viewer{login}}", {});
      const data = isRecord(res) && isRecord(res.data) ? res.data : null;
      const viewer = data !== null && isRecord(data.viewer) ? data.viewer : null;
      if (viewer !== null && typeof viewer.login === "string" && viewer.login !== "") return viewer.login;
    }
  } catch {
    // fall through to REST
  }
  const res = await githubJson("github.viewer", "GET", "user", token, undefined, GITHUB_REST_TIMEOUT_MS);
  if (res === null || !isRecord(res) || typeof res.login !== "string" || res.login === "") throw new Error("viewer login unavailable");
  return res.login;
}

/** The issues a PR closes on merge (`closingIssuesReferences`, issue #1667) as `{repo, number}`, for the
 * convergence entry's claim check. `null` on ANY failure (the claim then evaluates as unknown for them).
 * Attributed to the `github.issue-claim-closing` quota site (issue #1345). */
export async function fetchClosingIssues(
  repo: string,
  prNumber: number,
  token: string,
  timeoutMs: number = ISSUE_BODY_TIMEOUT_MS,
): Promise<ClosingIssueRef[] | null> {
  const [owner, name] = repo.split("/");
  if (!owner || !name) return null;
  const query = withRateLimitCost(
    "query($o:String!,$n:String!,$num:Int!,$after:String){repository(owner:$o,name:$n){pullRequest(number:$num){closingIssuesReferences(first:50,after:$after){pageInfo{hasNextPage endCursor}nodes{number repository{nameWithOwner} assignees(first:100){pageInfo{hasNextPage} nodes{login}}}}}}}",
  );
  const site = "github.issue-claim-closing";
  return collectClosingIssues(async (after) => {
    let res: unknown;
    if (await useGh()) {
      res = JSON.parse(await runGh(["api", "graphql", "-f", `query=${query}`, "-f", `o=${owner}`, "-f", `n=${name}`, "-F", `num=${prNumber}`, ...(after === null ? [] : ["-f", `after=${after}`])], { site, timeoutMs }));
    } else {
      if (!token) return null;
      const r = await githubFetch("https://api.github.com/graphql", {
        site,
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ query, variables: { o: owner, n: name, num: prNumber, after } }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!r.ok) return null;
      res = await r.json();
    }
    return parseClosingIssuesPage(res);
  });
}

/** Max closing-issue pages followed (50 refs each) before failing closed — bounds a cursor loop. */
const CLOSING_ISSUES_MAX_PAGES = 20;

/** Follows `closingIssuesReferences` cursors until `hasNextPage` is false, so the claim check sees EVERY
 * closing issue, not just the first page. `null` (unknown) on any page failure, a non-advancing cursor,
 * or exceeding the page cap — never a silently truncated list. */
export async function collectClosingIssues(
  fetchPage: (after: string | null) => Promise<ClosingIssuesPage | null>,
): Promise<ClosingIssueRef[] | null> {
  const all: ClosingIssueRef[] = [];
  let after: string | null = null;
  try {
    for (let i = 0; i < CLOSING_ISSUES_MAX_PAGES; i++) {
      const page = await fetchPage(after);
      if (page === null) return null;
      all.push(...page.refs);
      if (!page.hasNextPage) return all;
      if (page.endCursor === null || page.endCursor === after) return null;
      after = page.endCursor;
    }
    return null;
  } catch {
    return null;
  }
}

/** A closing issue of a PR; `assignees` is present only when read alongside the reference (issue #1787). */
export type ClosingIssueRef = { repo: string; number: number; assignees?: string[] };

export type ClosingIssuesPage = { refs: ClosingIssueRef[]; hasNextPage: boolean; endCursor: string | null };

/** Pure: one `closingIssuesReferences` page with its `pageInfo`; `null` when malformed. A missing
 * `pageInfo` reads as the last page. */
export function parseClosingIssuesPage(res: unknown): ClosingIssuesPage | null {
  const refs = parseClosingIssues(res);
  if (refs === null) return null;
  const data = isRecord(res) && isRecord(res.data) ? res.data : null;
  const repository = data !== null && isRecord(data.repository) ? data.repository : null;
  const pr = repository !== null && isRecord(repository.pullRequest) ? repository.pullRequest : null;
  const conn = pr !== null && isRecord(pr.closingIssuesReferences) ? pr.closingIssuesReferences : null;
  const info = conn !== null && isRecord(conn.pageInfo) ? conn.pageInfo : null;
  if (info === null) return { refs, hasNextPage: false, endCursor: null };
  if (typeof info.hasNextPage !== "boolean") return null;
  return { refs, hasNextPage: info.hasNextPage, endCursor: typeof info.endCursor === "string" && info.endCursor !== "" ? info.endCursor : null };
}

/** Pure: the closing-issue refs from a `closingIssuesReferences` GraphQL response; `null` when malformed. */
export function parseClosingIssues(res: unknown): ClosingIssueRef[] | null {
  const data = isRecord(res) && isRecord(res.data) ? res.data : null;
  const repository = data !== null && isRecord(data.repository) ? data.repository : null;
  const pr = repository !== null && isRecord(repository.pullRequest) ? repository.pullRequest : null;
  const refs = pr !== null && isRecord(pr.closingIssuesReferences) ? pr.closingIssuesReferences : null;
  if (refs === null || !Array.isArray(refs.nodes)) return null;
  return refs.nodes.flatMap((n: unknown) =>
    isRecord(n) && typeof n.number === "number" && isRecord(n.repository) && typeof n.repository.nameWithOwner === "string"
      ? [withAssignees({ repo: n.repository.nameWithOwner, number: n.number }, n.assignees)]
      : [],
  );
}

/** Attaches a closing issue's assignee logins read IN the closingIssuesReferences query (issue #1787), so
 * the PR claim check needs no per-issue read. Omitted (the caller falls back to a per-issue read) when the
 * node carries no well-formed assignee list, or its `pageInfo` is missing/malformed or reports more pages
 * (completeness unknown fails closed to the fallback read). */
function withAssignees(ref: ClosingIssueRef, conn: unknown): ClosingIssueRef {
  if (!isRecord(conn) || !Array.isArray(conn.nodes)) return ref;
  if (!isRecord(conn.pageInfo) || conn.pageInfo.hasNextPage !== false) return ref;
  const logins: string[] = [];
  for (const a of conn.nodes) {
    if (!isRecord(a) || typeof a.login !== "string") return ref;
    logins.push(a.login);
  }
  return { ...ref, assignees: logins };
}

/** Pure (issue #1667): a claim target's settled state from the REST issues payload, which covers PRs too.
 * A PR counts as `closed` (keep the assignment as the delivery record) only once MERGED; a PR closed
 * unmerged is `open` (released), so cancel/abandon of an unmerged PR drops only nwf's own assignment. */
export function claimTargetState(j: unknown): "open" | "closed" | null {
  if (!isRecord(j) || typeof j.state !== "string") return null;
  const s = j.state.toLowerCase();
  if (s !== "open" && s !== "closed") return null;
  if (isRecord(j.pull_request)) return typeof j.pull_request.merged_at === "string" && j.pull_request.merged_at !== "" ? "closed" : "open";
  return s;
}

/** The issue-claim reconcile's target-state read (issue #1667): {@link claimTargetState} over
 * `GET /repos/{repo}/issues/{n}`, which answers for issues AND PRs. `null` on any failure. */
export async function fetchClaimTargetState(repo: string, number: number, token: string, timeoutMs: number = ISSUE_BODY_TIMEOUT_MS): Promise<"open" | "closed" | null> {
  const site = "github.issue-claim-target-state";
  try {
    if (await useGh()) return claimTargetState(JSON.parse(await runGh(["api", `repos/${repo}/issues/${number}`], { site, timeoutMs })));
    if (!token) return null;
    const r = await githubFetch(`https://api.github.com/repos/${repo}/issues/${number}`, {
      site,
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return null;
    return claimTargetState(await r.json());
  } catch {
    return null;
  }
}

/** Whether two GitHub logins name the same account: case-insensitive, and tolerant of the `[bot]`
 * suffix REST adds to an App's bot login that GraphQL `viewer` omits. */
export function sameGithubLogin(a: string, b: string): boolean {
  const norm = (s: string): string => s.toLowerCase().replace(/\[bot\]$/, "");
  return norm(a) === norm(b);
}

/** Best-effort read of an issue's lifecycle state (issue #1243: the skipped-run ownership guard and
 * the poller's terminal-but-open reconcile). `null` on ANY failure — the caller decides how to treat
 * an unknown state (the record-feature guard fails CLOSED to an operator escalation; the poller pass
 * simply retries next pass). Bounded like {@link fetchIssueBody} so a hung read can't stall `pollOnce`. */
export async function fetchIssueState(
  repo: string,
  number: number | string,
  token: string,
  timeoutMs: number = ISSUE_BODY_TIMEOUT_MS,
): Promise<"open" | "closed" | null> {
  const norm = (j: unknown): "open" | "closed" | null => {
    if (j === null || typeof j !== "object" || !("state" in j) || typeof j.state !== "string") return null;
    const s = j.state.toLowerCase();
    return s === "open" || s === "closed" ? s : null;
  };
  try {
    if (await useGh()) {
      const out = await runGh(["issue", "view", String(number), "--repo", repo, "--json", "state"], { site: "github.fetch-issue-state", timeoutMs });
      return norm(JSON.parse(out));
    }
    if (!token) return null;
    const r = await githubFetch(`https://api.github.com/repos/${repo}/issues/${number}`, { site: "github.fetch-issue-state",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return null;
    return norm(await r.json());
  } catch {
    return null;
  }
}

/** A draft-state timeline event as the draft-hold classifier reads it (issue #1140). */
export interface DraftTimelineEvent {
  /** `ConvertToDraftEvent` (someone converted an open PR to draft) or `ReadyForReviewEvent`. */
  type: string;
}

/** Provenance marker the implement reconcile stamps into the body of a recovered draft PR (issue #967 /
 * #1138). The draft-hold classifier exempts a BORN draft only when its body carries this marker (or the
 * pre-marker legacy recovered-body sentence): a human who OPENS a draft and enrols it is not exempt. */
export const RECOVERED_DRAFT_MARKER = "<!-- nwf:recovered-draft -->";
/** Legacy (pre-marker) bodies of BOTH nwf recovery builders (PR #1314 review): the implement-cell
 *  reconcile AND the feature-run blocked reconcile (`reconcilePrBody`, issue #967). */
const LEGACY_RECOVERED_DRAFT_TEXTS = [
  "so the implement-cell reconcile opened this PR from the",
  "reconciled with the remote and opened this PR from the pushed branch itself (issue #967)",
];

/** Provenance marker the implement agent (`resources/prompts/feature.md`) stamps into the body of the
 * PR it opens AS A DRAFT (issue #846). The PR stays a draft through the first-push local adversarial
 * pass, so a repo whose Copilot ruleset auto-reviews non-draft PRs on open cannot review the unhardened
 * head; `pr.progress-check` marks it ready when it first parks the PR on `waiting_review`
 * ({@link promoteFirstPushDraft}). Like {@link RECOVERED_DRAFT_MARKER}, it proves nwf opened the draft,
 * so a born draft carrying it is never a human merge hold. */
export const FIRST_PUSH_DRAFT_MARKER = "<!-- nwf:first-push-draft -->";

/** Pure: does this PR body prove nwf opened the PR as a draft (a recovered draft, or the implement
 * agent's first-push draft, issue #846)? */
export function isRecoveredDraftBody(body: string | null | undefined): boolean {
  return (
    typeof body === "string" &&
    (body.includes(RECOVERED_DRAFT_MARKER) || body.includes(FIRST_PUSH_DRAFT_MARKER) || LEGACY_RECOVERED_DRAFT_TEXTS.some((t) => body.includes(t)))
  );
}

/** Pure (issue #846): should the review-wait park promote this PR from draft to ready? Only a draft
 * whose body carries {@link FIRST_PUSH_DRAFT_MARKER} and that no person has pulled back to draft (no
 * trailing `ConvertToDraftEvent`; an unreadable timeline is `null` → never promoted). A recovered draft
 * (issue #967) stays a draft until the merge stage validates it; a human-opened draft is never touched. */
export function shouldPromoteFirstPushDraft(
  isDraft: boolean,
  body: string | null | undefined,
  events: readonly DraftTimelineEvent[] | null,
): boolean {
  if (!isDraft || typeof body !== "string" || !body.includes(FIRST_PUSH_DRAFT_MARKER)) return false;
  return classifyDraftHold(events, true) === false;
}

/** Outcome of {@link promoteFirstPushDraft}. */
export type FirstPushDraftPromotion = "promoted" | "not-applicable" | "failed";

/** Mark the implement agent's first-push draft ready for review (issue #846). Reads the PR's draft
 * flag, body and draft-state timeline; when {@link shouldPromoteFirstPushDraft} holds it un-drafts the
 * PR via {@link markPullRequestReady}. Best-effort and never throws: `failed` on any read/transport
 * failure (the poller's Copilot solicitation still runs, and the merge stage's validated-draft
 * promotion remains the backstop). `stillOwns` is re-checked immediately before the mutation, so a job
 * whose run was cancelled/replaced during the read never promotes the replacement run's draft (it
 * returns `not-applicable`). `timeoutMs` is ONE deadline shared by the read and the mutation. */
export async function promoteFirstPushDraft(
  repo: string,
  number: number | string,
  token: string,
  timeoutMs = 15_000,
  stillOwns: () => Promise<boolean> = async () => true,
): Promise<FirstPushDraftPromotion> {
  const deadline = Date.now() + timeoutMs;
  const [owner, name] = repo.split("/");
  const query = withRateLimitCost(
    "query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){isDraft body timelineItems(last:50,itemTypes:[CONVERT_TO_DRAFT_EVENT,READY_FOR_REVIEW_EVENT]){nodes{__typename}}}}}",
  );
  try {
    let raw: unknown;
    if (await useGh()) {
      raw = JSON.parse(
        await runGh(["api", "graphql", "-f", `query=${query}`, "-f", `o=${owner}`, "-f", `r=${name}`, "-F", `n=${Number(number)}`], { site: "github.promote-first-push-draft", timeoutMs }),
      );
    } else {
      if (!token) return "failed";
      const res = await githubFetch("https://api.github.com/graphql", { site: "github.promote-first-push-draft",
        method: "POST",
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
        body: JSON.stringify({ query, variables: { o: owner, r: name, n: Number(number) } }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return "failed";
      raw = await res.json();
    }
    if (raw === null || typeof raw !== "object") return "failed";
    const errors = Reflect.get(raw, "errors");
    if (Array.isArray(errors) && errors.length > 0) return "failed";
    const pull = Reflect.get(Reflect.get(Reflect.get(raw, "data") ?? {}, "repository") ?? {}, "pullRequest");
    if (pull === null || typeof pull !== "object") return "failed";
    const nodes = Reflect.get(Reflect.get(pull, "timelineItems") ?? {}, "nodes");
    const events = Array.isArray(nodes) ? parseDraftTimelineNodes(nodes) : null;
    const body = Reflect.get(pull, "body");
    if (!shouldPromoteFirstPushDraft(Reflect.get(pull, "isDraft") === true, typeof body === "string" ? body : null, events)) {
      return "not-applicable";
    }
    // Ownership is bounded by the SAME deadline (a stalled engine liveness read must never hold the
    // job past it) and fails closed; it is re-checked after the ready helper's id lookup too.
    let lostOwnership = false;
    let expired = false;
    const ownsInTime = async (): Promise<boolean> => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        expired = true;
        return false;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const verdict = await Promise.race([
        stillOwns().catch(() => false),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), remaining);
        }),
      ]).finally(() => clearTimeout(timer));
      if (verdict === "timeout") {
        expired = true;
        return false;
      }
      if (!verdict) lostOwnership = true;
      return verdict;
    };
    if (!(await ownsInTime())) return lostOwnership ? "not-applicable" : "failed";
    const remaining = deadline - Date.now();
    if (remaining <= 0) return "failed";
    const ok = await markPullRequestReady(repo, number, token, remaining, ownsInTime);
    if (ok) return "promoted";
    return lostOwnership && !expired ? "not-applicable" : "failed";
  } catch {
    return "failed";
  }
}

/** Pure: is this draft PR on a HUMAN merge hold? (issue #1140)
 *
 * The app only ever opens a PR AS a draft (a recovered PR, issue #967) — it never CONVERTS an open
 * PR to draft. So a `ConvertToDraftEvent` that is the latest draft-state transition on the timeline
 * means a person deliberately pulled the PR back to draft: that is a merge hold the poller must never
 * override. A draft with NO transition (born draft) is exempt ONLY when its provenance is verified
 * (`recovered` — the body carries the recovered-draft marker): a person can open a draft themselves and
 * enrol it, and that draft is a hold too. `null` (timeline unreadable) is returned as `null` — callers
 * fail CLOSED on it. A trailing `ReadyForReviewEvent` means the PR is no longer held. */
export function classifyDraftHold(events: readonly DraftTimelineEvent[] | null, recovered = false): boolean | null {
  if (events === null) return null;
  const last = events[events.length - 1];
  if (last === undefined) return !recovered;
  return last.type === "ConvertToDraftEvent";
}

/** Pure: map timeline nodes to draft transitions, or `null` (unreadable → callers fail CLOSED) when any
 * node is null or not a recognised draft transition (PR #1314 review: a null node must never read as
 * "no hold"). */
export function parseDraftTimelineNodes(nodes: readonly unknown[]): DraftTimelineEvent[] | null {
  const out: DraftTimelineEvent[] = [];
  for (const n of nodes) {
    const t = n !== null && typeof n === "object" ? Reflect.get(n, "__typename") : undefined;
    if (t !== "ConvertToDraftEvent" && t !== "ReadyForReviewEvent") return null;
    out.push({ type: t });
  }
  return out;
}

/** Read the PR's draft-state transitions (oldest → newest) and classify a human draft hold
 * (issue #1140, {@link classifyDraftHold}). Dual-transport GraphQL; `null` on any read failure so the
 * caller fails closed (treats the draft as held). Never throws. Bounded by `timeoutMs` on both transports
 * (gh killed / fetch aborted → `null`) so a stalled read can never wedge the poll loop (PR #1314 review). */
export async function fetchDraftHold(
  repo: string,
  number: number | string,
  token: string,
  timeoutMs = 15_000,
  /** Caller cancellation (issue #1430): a bounded caller that abandons the read kills it too. */
  signal?: AbortSignal,
): Promise<boolean | null> {
  const [owner, name] = repo.split("/");
  const query = withRateLimitCost(
    "query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){body timelineItems(last:50,itemTypes:[CONVERT_TO_DRAFT_EVENT,READY_FOR_REVIEW_EVENT]){nodes{__typename}}}}}",
  );
  const parse = (raw: unknown): boolean | null => {
    if (raw === null || typeof raw !== "object") return null;
    // A partial GraphQL response (errors present) is unreadable — fail closed (PR #1314 review).
    const errors = Reflect.get(raw, "errors");
    if (Array.isArray(errors) && errors.length > 0) return null;
    const pull = Reflect.get(Reflect.get(Reflect.get(raw, "data") ?? {}, "repository") ?? {}, "pullRequest") ?? {};
    const nodes = Reflect.get(Reflect.get(pull, "timelineItems") ?? {}, "nodes");
    if (!Array.isArray(nodes)) return null;
    const body = Reflect.get(pull, "body");
    return classifyDraftHold(parseDraftTimelineNodes(nodes), isRecoveredDraftBody(typeof body === "string" ? body : null));
  };
  try {
    if (await useGh()) {
      const out = await runGh(["api", "graphql", "-f", `query=${query}`, "-f", `o=${owner}`, "-f", `r=${name}`, "-F", `n=${Number(number)}`], { timeoutMs, site: "github.fetch-draft-hold", ...(signal ? { signal } : {}) });
      return parse(JSON.parse(out));
    }
    if (!token) return null;
    const res = await githubFetch("https://api.github.com/graphql", { site: "github.fetch-draft-hold",
      method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
      body: JSON.stringify({ query, variables: { o: owner, r: name, n: Number(number) } }),
      signal: signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return parse(await res.json());
  } catch {
    return null;
  }
}

/**
 * The PR's live draft flag ONLY (issue #1430): a single, uncached, cancellable read for a caller that
 * holds the dependency lock. Unlike {@link fetchPrState} (a cached snapshot plus paged enrichment with
 * no cancellation), BOTH transports honour `signal`, so a bounded caller that gives up kills the
 * request instead of leaving it running after the lock is released. Unreadable → `null` (fail closed).
 */
export async function fetchIsDraft(
  repo: string,
  number: number | string,
  token: string,
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<boolean | null> {
  try {
    return await fetchIsDraftOrThrow(repo, number, token, timeoutMs, signal);
  } catch {
    return null;
  }
}

/**
 * {@link fetchIsDraft}, but an unreadable draft flag THROWS an Error naming the cause (HTTP status,
 * GraphQL error, transport failure, abort, missing token) instead of collapsing to `null` (issue #1743):
 * a caller that retries and escalates on exhaustion must report WHY the read failed.
 */
export async function fetchIsDraftOrThrow(
  repo: string,
  number: number | string,
  token: string,
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) throw new Error("draft read aborted");
  const [owner, name] = repo.split("/");
  const query = withRateLimitCost("query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){isDraft}}}");
  const parse = (raw: unknown): boolean => {
    if (raw === null || typeof raw !== "object") throw new Error("draft read returned a non-object response");
    const errors = Reflect.get(raw, "errors");
    if (Array.isArray(errors) && errors.length > 0) {
      const first: unknown = errors[0];
      const msg = first !== null && typeof first === "object" ? Reflect.get(first, "message") : undefined;
      throw new Error(`draft read GraphQL error: ${typeof msg === "string" ? msg : "unknown"}`);
    }
    const pull = Reflect.get(Reflect.get(Reflect.get(raw, "data") ?? {}, "repository") ?? {}, "pullRequest") ?? {};
    const isDraft = Reflect.get(pull, "isDraft");
    if (typeof isDraft !== "boolean") throw new Error("draft read response carried no isDraft flag");
    return isDraft;
  };
  if (await useGh()) {
    const out = await runGh(["api", "graphql", "-f", `query=${query}`, "-f", `o=${owner}`, "-f", `r=${name}`, "-F", `n=${Number(number)}`], { timeoutMs, site: "github.fetch-is-draft", ...(signal ? { signal } : {}) });
    return parse(JSON.parse(out));
  }
  if (!token) throw new Error("draft read has no GitHub token");
  // Token transport: the single-PR REST GET (its `draft` flag), cancellable via the caller's signal.
  const res = await githubFetch(`https://api.github.com/repos/${repo}/pulls/${Number(number)}`, { site: "github.fetch-is-draft",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    ...fetchSignal(timeoutMs, signal),
  });
  if (!res.ok) throw new Error(`draft read failed: HTTP ${res.status}`);
  const j: unknown = await res.json();
  if (j === null || typeof j !== "object") throw new Error("draft read returned a non-object response");
  // Fail closed like the GraphQL branch (PR #1744 review): a missing/non-boolean flag is unreadable.
  const draft = Reflect.get(j, "draft");
  if (typeof draft !== "boolean") throw new Error("draft read response carried no draft flag");
  return draft;
}

/** Pure: the draft-transition count from a `fetchDraftTransitionCount` GraphQL response, `null` when
 * unreadable. Reads `filteredCount` — on a PR timeline `totalCount` IGNORES `itemTypes` and counts every
 * event (comments, reviews…), so it is not the draft-transition count (PR #1480 review). */
export function parseDraftTransitionCount(raw: unknown): number | null {
  if (raw === null || typeof raw !== "object") return null;
  const errors = Reflect.get(raw, "errors");
  if (Array.isArray(errors) && errors.length > 0) return null;
  const pull = Reflect.get(Reflect.get(Reflect.get(raw, "data") ?? {}, "repository") ?? {}, "pullRequest") ?? {};
  const count = Reflect.get(Reflect.get(pull, "timelineItems") ?? {}, "filteredCount");
  return typeof count === "number" && Number.isInteger(count) && count >= 0 ? count : null;
}

/** Total number of draft-state transitions (`ConvertToDraftEvent` + `ReadyForReviewEvent`) on a PR's
 * timeline, or `null` when unreadable (PR #1480 review). The app's draft toggle snapshots this BEFORE it
 * converts, so a later restore can prove the PR's current draft is exactly the app's own convert (count
 * + 1) and never override a person's LATER conversion. Dual-transport; bounded by `timeoutMs`; never throws. */
export async function fetchDraftTransitionCount(repo: string, number: number | string, token: string, timeoutMs = 15_000): Promise<number | null> {
  const [owner, name] = repo.split("/");
  const query = withRateLimitCost(
    "query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){timelineItems(itemTypes:[CONVERT_TO_DRAFT_EVENT,READY_FOR_REVIEW_EVENT]){filteredCount}}}}",
  );
  const parse = parseDraftTransitionCount;
  try {
    if (await useGh()) {
      const out = await runGh(["api", "graphql", "-f", `query=${query}`, "-f", `o=${owner}`, "-f", `r=${name}`, "-F", `n=${Number(number)}`], { timeoutMs, site: "github.fetch-draft-transition-count" });
      return parse(JSON.parse(out));
    }
    if (!token) return null;
    const res = await githubFetch("https://api.github.com/graphql", { site: "github.fetch-draft-transition-count",
      method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
      body: JSON.stringify({ query, variables: { o: owner, r: name, n: Number(number) } }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return parse(await res.json());
  } catch {
    return null;
  }
}

/** Read the PR's `RemovedFromMergeQueueEvent`s (issue #1465) so a queue drop is handled by its REASON
 * (failed checks / conflict / base change / a person). Null when unreadable — the caller then falls
 * back to the reason-agnostic eviction path (never a false "manual" escalation). */
export async function fetchMergeQueueRemovals(repo: string, number: number | string, token: string, timeoutMs = 15_000): Promise<QueueRemovalEvent[] | null> {
  const [owner, name] = repo.split("/");
  const query = withRateLimitCost(
    "query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){timelineItems(last:20,itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{__typename ... on RemovedFromMergeQueueEvent{createdAt reason actor{__typename login}}}}}}}",
  );
  const parse = (raw: unknown): QueueRemovalEvent[] | null => {
    if (raw === null || typeof raw !== "object") return null;
    const errors = Reflect.get(raw, "errors");
    if (Array.isArray(errors) && errors.length > 0) return null;
    const pull = Reflect.get(Reflect.get(Reflect.get(raw, "data") ?? {}, "repository") ?? {}, "pullRequest") ?? {};
    const nodes = Reflect.get(Reflect.get(pull, "timelineItems") ?? {}, "nodes");
    if (!Array.isArray(nodes)) return null;
    return parseQueueRemovalNodes(nodes);
  };
  try {
    if (await useGh()) {
      const out = await runGh(["api", "graphql", "-f", `query=${query}`, "-f", `o=${owner}`, "-f", `r=${name}`, "-F", `n=${Number(number)}`], { timeoutMs, site: "github.fetch-merge-queue-removals" });
      return parse(JSON.parse(out));
    }
    if (!token) return null;
    const res = await githubFetch("https://api.github.com/graphql", { site: "github.fetch-merge-queue-removals",
      method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
      body: JSON.stringify({ query, variables: { o: owner, r: name, n: Number(number) } }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return parse(await res.json());
  } catch {
    return null;
  }
}

/** Pure (issue #901): the required status-check contexts a `GET /repos/{o}/{r}/rules/branches/{b}`
 * response declares (every `required_status_checks` rule, from any active ruleset). Tolerates any
 * malformed shape by contributing nothing. */
export function rulesetRequiredCheckNames(rules: unknown): GithubRequiredCheck[] {
  if (!Array.isArray(rules)) return [];
  const out: GithubRequiredCheck[] = [];
  for (const rule of rules) {
    if (typeof rule !== "object" || rule === null || !("type" in rule) || rule.type !== "required_status_checks") continue;
    const params = "parameters" in rule ? rule.parameters : null;
    if (typeof params !== "object" || params === null || !("required_status_checks" in params)) continue;
    const checks = params.required_status_checks;
    if (!Array.isArray(checks)) continue;
    for (const c of checks) {
      if (typeof c === "object" && c !== null && "context" in c && typeof c.context === "string" && c.context !== "") {
        const appId = "integration_id" in c && typeof c.integration_id === "number" ? c.integration_id : undefined;
        out.push(appId !== undefined ? { name: c.context, appId } : { name: c.context });
      }
    }
  }
  return out;
}

/** Pure (issue #901): the classic branch-protection required contexts in a `GET
 * /repos/{o}/{r}/branches/{b}` response (`protection.required_status_checks` — readable without
 * admin rights, unlike the `/protection` endpoint). Both `contexts` and `checks[].context` count. */
export function classicProtectionRequiredCheckNames(branch: unknown): GithubRequiredCheck[] {
  if (typeof branch !== "object" || branch === null || !("protection" in branch)) return [];
  const prot = branch.protection;
  if (typeof prot !== "object" || prot === null || !("required_status_checks" in prot)) return [];
  const rsc = prot.required_status_checks;
  if (typeof rsc !== "object" || rsc === null) return [];
  const out: GithubRequiredCheck[] = [];
  // Structured `checks` first: GitHub mirrors each into `contexts` by name, so a name-only entry for
  // a name `checks` already covers would add an unpinned requirement that defeats app matching.
  const structured = new Set<string>();
  // Without a `checks` list the source carries no app identity at all: mark name-only contexts
  // app-unknown rather than explicitly unpinned (PR #1396).
  const appAware = "checks" in rsc && Array.isArray(rsc.checks);
  if ("checks" in rsc && Array.isArray(rsc.checks)) {
    for (const c of rsc.checks) {
      if (typeof c === "object" && c !== null && "context" in c && typeof c.context === "string" && c.context !== "") {
        const appId = "app_id" in c && typeof c.app_id === "number" ? c.app_id : undefined;
        out.push(appId !== undefined ? { name: c.context, appId } : { name: c.context });
        structured.add(c.context);
      }
    }
  }
  if ("contexts" in rsc && Array.isArray(rsc.contexts)) {
    for (const c of rsc.contexts) if (typeof c === "string" && c !== "" && !structured.has(c)) out.push(appAware ? { name: c } : { name: c, appUnknown: true });
  }
  return out;
}

/** One well-formed required-check entry: an object with a non-empty string `context`. */
function isCheckEntry(c: unknown): boolean {
  return typeof c === "object" && c !== null && "context" in c && typeof c.context === "string" && c.context !== "";
}

/** True when `v` is a readable classic `required_status_checks` policy: `contexts` is an array of
 * non-empty strings and any `checks` list holds only well-formed entries. ANY element the parser
 * would skip makes the whole policy unreadable, because a skipped element is an unknown requirement. */
export function isClassicChecksPolicy(v: unknown): v is { contexts: unknown[] } {
  if (typeof v !== "object" || v === null || !("contexts" in v) || !Array.isArray(v.contexts)) return false;
  if (!v.contexts.every((c) => typeof c === "string" && c !== "")) return false;
  if (!("checks" in v) || v.checks === undefined) return true;
  return Array.isArray(v.checks) && v.checks.every(isCheckEntry);
}

/** Ruleset rule types known to require no status check. Any other type (an unknown one, or
 * `workflows` / `code_scanning` / `required_deployments`, whose checks the rule does not name) may
 * require a check {@link rulesetRequiredCheckNames} can't see. */
const RULE_TYPES_WITHOUT_CHECKS: ReadonlySet<unknown> = new Set([
  "creation", "update", "deletion", "non_fast_forward", "required_linear_history", "required_signatures",
  "pull_request", "merge_queue", "copilot_code_review",
  "commit_message_pattern", "commit_author_email_pattern", "committer_email_pattern", "branch_name_pattern", "tag_name_pattern",
  "file_path_restriction", "max_file_path_length", "file_extension_restriction", "max_file_size",
]);

/** True when a `rules/branches/{b}` list is fully readable: every rule is of a recognized type, and
 * every `required_status_checks` rule has a `parameters.required_status_checks` array of
 * well-formed entries. A rule {@link rulesetRequiredCheckNames} would skip is an unknown requirement, so the read is not complete. */
export function isRulesetChecksReadable(rules: unknown): boolean {
  if (!Array.isArray(rules)) return false;
  return rules.every((rule) => {
    if (typeof rule !== "object" || rule === null || !("type" in rule)) return false;
    if (rule.type !== "required_status_checks") return RULE_TYPES_WITHOUT_CHECKS.has(rule.type);
    const params = "parameters" in rule ? rule.parameters : null;
    if (typeof params !== "object" || params === null || !("required_status_checks" in params)) return false;
    const checks = params.required_status_checks;
    return Array.isArray(checks) && checks.every(isCheckEntry);
  });
}

/** True when a `branches/{b}` response proves the classic required checks: its required-checks policy
 * is readable, or it carries none and says protection is disabled. A `protection: null`, or enabled
 * protection without a readable policy, is NOT evidence. */
export function isClassicBranchPolicy(v: unknown): boolean {
  if (typeof v !== "object" || v === null || !("protection" in v)) return false;
  const prot = v.protection;
  if (typeof prot !== "object" || prot === null) return false;
  if ("required_status_checks" in prot) return isClassicChecksPolicy(prot.required_status_checks);
  return "enabled" in prot && prot.enabled === false;
}

/** Deadline for one policy read (PR #1396): `pollMerges` awaits these, so an unbounded `gh`/fetch
 * would stall the self-scheduling poll loop. A timeout reads as `null` (unreadable). */
export const GITHUB_POLICY_READ_TIMEOUT_MS = 15_000;

/** GET a GitHub REST path as JSON via the configured transport; `null` when unreadable or when the
 * read (including the response body) exceeds `timeoutMs`. Exported for tests. */
export async function readGithubJson(apiPath: string, token: string, timeoutMs = GITHUB_POLICY_READ_TIMEOUT_MS): Promise<unknown> {
  if (await useGh()) {
    try {
      return JSON.parse(await runGh(["api", apiPath], { site: "github.read-json", timeoutMs }));
    } catch {
      return null;
    }
  }
  if (!token) return null;
  try {
    // One signal aborts both the request and the body read.
    const r = await githubFetch(`https://api.github.com/${apiPath}`, {
      site: "github.read-json",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

/** Pure: parse `RemovedFromMergeQueueEvent` timeline nodes (non-matching nodes are skipped). */
export function parseQueueRemovalNodes(nodes: readonly unknown[]): QueueRemovalEvent[] {
  const out: QueueRemovalEvent[] = [];
  for (const n of nodes) {
    if (n === null || typeof n !== "object" || Reflect.get(n, "__typename") !== "RemovedFromMergeQueueEvent") continue;
    const createdAt = Reflect.get(n, "createdAt");
    if (typeof createdAt !== "string") continue;
    const reason = Reflect.get(n, "reason");
    const actor = Reflect.get(n, "actor");
    const login = actor !== null && typeof actor === "object" ? Reflect.get(actor, "login") : null;
    const type = actor !== null && typeof actor === "object" ? Reflect.get(actor, "__typename") : null;
    out.push({
      createdAt,
      reason: typeof reason === "string" ? reason : "",
      actorLogin: typeof login === "string" ? login : "",
      actorType: typeof type === "string" ? type : "",
    });
  }
  return out;
}


/** Concatenate every page of a paginated GitHub array endpoint (`per_page=100`). Any unreadable or
 * non-array page makes the WHOLE read `null` — a partial rule list must never be mistaken for the
 * complete policy (PR #1396). Bounded by `maxPages` (also `null` when exceeded). Exported for tests. */
export async function collectGithubPages(
  readPage: (page: number) => Promise<unknown>,
  perPage = 100,
  maxPages = 20,
): Promise<unknown[] | null> {
  const all: unknown[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const body = await readPage(page);
    if (!Array.isArray(body)) return null;
    all.push(...body);
    if (body.length < perPage) return all;
  }
  return null;
}

const githubRequiredChecksCache = new Map<string, { at: number; names: GithubRequiredCheck[]; complete: boolean; branch: string }>();

/** The required checks read from GitHub, and whether every policy source answered
 * (only then is a check missing from `names` provably optional). */
export interface GithubRequiredChecksRead {
  names: GithubRequiredCheck[];
  complete: boolean;
  /** The branch whose policy was read (the default branch); `complete` covers only that branch. */
  branch?: string;
}

/** Issue #901: the checks GitHub itself requires on the repo's DEFAULT branch — the branch a PR
 * lands on — from rulesets (`rules/branches/{b}`) plus classic branch protection. Evaluated
 * against the default branch, not the PR's current base: a PR stacked on an unprotected branch
 * reports `UNSTABLE` even when the same checks are required where it will land. Each source that
 * cannot be read contributes nothing (never throws), so an unreadable repo keeps today's behaviour.
 * Deduplicated, order-preserving. */
export async function fetchGithubRequiredChecks(repo: string, token: string): Promise<GithubRequiredChecksRead> {
  const hit = githubRequiredChecksCache.get(repo);
  if (hit && Date.now() - hit.at < DEFAULT_BRANCH_TTL_MS) return { names: hit.names, complete: hit.complete, branch: hit.branch };
  // Bounded like every other policy read (issue #1423): `pollMerges` awaits this, so an unbounded
  // default-branch lookup would stall the self-scheduling poll loop.
  const branch = await fetchDefaultBranch(repo, token, { timeoutMs: GITHUB_POLICY_READ_TIMEOUT_MS }).catch(() => null);
  if (!branch) return { names: [], complete: false };
  const b = encodeURIComponent(branch);
  const [rules, protectionChecks, branchInfo] = await Promise.all([
    collectGithubPages((page) => readGithubJson(`repos/${repo}/rules/branches/${b}?per_page=100&page=${page}`, token)),
    // App-aware source (`checks[].app_id`); needs admin read, so fall back to the branch response,
    // whose name-only contexts are marked app-unknown (PR #1396).
    readGithubJson(`repos/${repo}/branches/${b}/protection/required_status_checks`, token),
    readGithubJson(`repos/${repo}/branches/${b}`, token),
  ]);
  const { names, complete } = requiredChecksFromPolicies(rules, protectionChecks, branchInfo);
  // A caller's cancelled read (the merge worker bounds its own) says nothing about the policy.
  if (!githubCancelSignal()?.aborted) githubRequiredChecksCache.set(repo, { at: Date.now(), names, complete, branch });
  return { names, complete, branch };
}

/** Pure: the required checks the three policy reads (ruleset rules, the admin-only classic endpoint,
 * the branch response; `null` = unreadable) declare. Two separate questions: `names` is every
 * requirement ANY element yields, so a malformed sibling never drops a readable one from gating;
 * `complete` is whether nothing could have been missed, so one unreadable element clears it. */
export function requiredChecksFromPolicies(rules: unknown, protectionChecks: unknown, branchInfo: unknown): Pick<GithubRequiredChecksRead, "names" | "complete"> {
  const admin = classicProtectionRequiredCheckNames({ protection: { required_status_checks: protectionChecks } });
  // The two classic reads are not atomic, so protection edited between them can make them disagree:
  // always keep both. A name the admin source already gave keeps that source's app identity.
  const adminNames = new Set(admin.map((c) => c.name));
  const classic = [...admin, ...classicProtectionRequiredCheckNames(branchInfo).filter((c) => !adminNames.has(c.name))];
  const seen = new Set<string>();
  const names: GithubRequiredCheck[] = [];
  for (const c of [...rulesetRequiredCheckNames(rules), ...classic]) {
    const key = `${c.name}\u0000${c.appId ?? ""}\u0000${c.appUnknown ? "?" : ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(c);
  }
  // Either classic read proves the classic policy when the other gave no answer at all; an answer that
  // can't be parsed is an unknown requirement, whatever the other one says.
  const classicRead =
    (protectionChecks !== null || branchInfo !== null) &&
    (protectionChecks === null || isClassicChecksPolicy(protectionChecks)) &&
    (branchInfo === null || isClassicBranchPolicy(branchInfo));
  const complete = isRulesetChecksReadable(rules) && classicRead;
  return { names, complete };
}

/** Max pages (100 runs each) of merge-group runs scanned since an enqueue. */
const MERGE_GROUP_RUN_MAX_PAGES = 10;
/** Bounded page budget for a failing job's check-run annotations (100 per page): a failure annotation
 * past the first page (behind warnings/notices) is still evidence (issue #1433 review). */
const MERGE_GROUP_ANNOTATION_MAX_PAGES = 5;

/** Pure: a run/job conclusion that evicts a merge group — `failure` or `timed_out` (issue #1391). */
export function isMergeGroupFailureConclusion(conclusion: string | null | undefined): boolean {
  return conclusion === "failure" || conclusion === "timed_out";
}

type QueueFailureReader = (path: string, raw?: boolean) => Promise<string | null>;

/** The ONE transport for merge-queue failure evidence (native merge groups and Mergify batches). */
function queueFailureReader(token: string): QueueFailureReader {
  return async (path, raw = false) => {
    if (await useGh()) {
      const opts = { site: "github.fetch-merge-group-failures", timeoutMs: 30_000 };
      try {
        return await runGh(["api", path], opts);
      } catch (err) {
        // Newer `gh` refuses to print a response holding ANSI escapes (every Actions job log) without
        // this flag, which older versions reject as unknown — so opt in only when gh asks for it.
        if (!(err instanceof Error) || !err.message.includes("--allow-escape-sequences")) throw err;
        return await runGh(["api", "--allow-escape-sequences", path], opts);
      }
    }
    if (!token) return null;
    const r = await githubFetch(`https://api.github.com/${path}`, { site: "github.fetch-merge-group-failures",
      headers: { authorization: `Bearer ${token}`, accept: raw ? "application/vnd.github.raw" : "application/vnd.github+json" },
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw await githubHttpErrorFrom(r);
    return await r.text();
  };
}

/** Mergify's queue check run on commit `sha` (issue #2097), found by the canonical {@link isMergifyQueueCheck}
 *  name match across every page. A run still in progress wins over a completed one. Null without a transport
 *  or when there is none; throws when the read fails or the list is too long to read whole. */
export async function fetchMergifyQueueCheck(repo: string, sha: string, token: string): Promise<{ status: string; title: string } | null> {
  const site = "github.fetch-mergify-queue-check";
  if (!(await useGh()) && !token) return null;
  const runs = await collectGithubPages(async (page) => {
    const path = `repos/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`;
    let body: string;
    if (await useGh()) body = await runGh(["api", path], { site, timeoutMs: 30_000 });
    else {
      const r = await githubFetch(`https://api.github.com/${path}`, {
        site,
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(30_000),
      });
      if (!r.ok) throw await githubHttpErrorFrom(r);
      body = await r.text();
    }
    const parsed: unknown = JSON.parse(body);
    return typeof parsed === "object" && parsed !== null && "check_runs" in parsed ? parsed.check_runs : null;
  });
  if (runs === null) throw new Error(`the check runs of ${repo}@${sha} could not be read whole`);
  // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
  const queue = (runs as { name?: string; status?: string; app?: { slug?: string } | null; output?: { title?: string | null } | null }[])
    .filter((c) => c.app?.slug === "mergify" && isMergifyQueueCheck(c.name ?? ""));
  const run = queue.find((c) => c.status !== "completed") ?? queue[0];
  return run?.status === undefined ? null : { status: run.status, title: run.output?.title ?? "" };
}

/** How many workflow runs are queued in the repo (issue #2052). Null without a transport; throws when the read fails. */
export async function fetchQueuedCiRuns(repo: string, token: string): Promise<number | null> {
  const path = `repos/${repo}/actions/runs?status=queued&per_page=1`;
  const site = "github.fetch-queued-ci-runs";
  let body: string;
  if (await useGh()) body = await runGh(["api", path], { site, timeoutMs: 30_000 });
  else {
    if (!token) return null;
    const r = await githubFetch(`https://api.github.com/${path}`, {
      site,
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw await githubHttpErrorFrom(r);
    body = await r.text();
  }
  const parsed: unknown = JSON.parse(body);
  const total = typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "total_count") : undefined;
  if (typeof total !== "number") throw new Error(`${repo}: the queued workflow runs response has no total_count`);
  return total;
}

/** One failed job's evidence: its failure annotations plus the error-bearing part of its log ("" when
 *  neither is readable). */
async function jobFailureEvidence(get: QueueFailureReader, repo: string, jobId: number | string | undefined): Promise<string> {
  // Evidence (issue #1433): the job's check-run annotations (readable as soon as THAT job
  // completes — a job id is its check-run id) plus its own log. An empty result is "evidence
  // unavailable", never "names nobody": attribution then stays `unattributed` (counted).
  const parts: string[] = [];
  // Per-page best-effort: a later page that fails or is malformed stops pagination but keeps
  // the evidence already read from earlier pages.
  const all: unknown[] = [];
  for (let page = 1; page <= MERGE_GROUP_ANNOTATION_MAX_PAGES; page++) {
    let batch: unknown;
    try {
      const text = await get(`repos/${repo}/check-runs/${jobId}/annotations?per_page=100&page=${page}`);
      if (text === null) break;
      batch = JSON.parse(text);
    } catch {
      break;
    }
    if (!Array.isArray(batch)) break;
    all.push(...batch);
    if (batch.length < 100) break;
  }
  // Attribution reads EVERY fetched failure annotation (no line cap): a culprit line past the
  // display limit must not be dropped (display clipping happens at the audit/prompt layer).
  const ann = annotationExcerpt(JSON.stringify(all), Number.POSITIVE_INFINITY);
  if (ann !== "") parts.push(ann);
  try {
    const log = logExcerpt((await get(`repos/${repo}/actions/jobs/${jobId}/logs`, true)) ?? "", Number.POSITIVE_INFINITY);
    if (log !== "") parts.push(log);
  } catch {
    // best-effort: the check name alone still drives the decision
  }
  return parts.join("\n");
}

/** Issue #2006: the evidence behind a MERGIFY eviction. The failing checks ran on Mergify's draft batch
 * PR, so they are read by the job links Mergify reports — never from this PR's head. A check without a
 * readable Actions job of THIS repo keeps its name with an empty excerpt: it still counts. */
export async function fetchLinkedCheckFailures(
  repo: string,
  checks: readonly { name: string; url?: string }[],
  token: string,
): Promise<{ name: string; excerpt: string; url?: string; workflowId?: string }[]> {
  const get = queueFailureReader(token);
  const workflows = new Map<string, string | null>();
  const workflowOf = async (runId: string): Promise<string | null> => {
    const known = workflows.get(runId);
    if (known !== undefined) return known;
    let id: string | null = null;
    try {
      const run: unknown = JSON.parse((await get(`repos/${repo}/actions/runs/${runId}`)) ?? "null");
      const wf = typeof run === "object" && run !== null ? Reflect.get(run, "workflow_id") : null;
      if (typeof wf === "number") id = String(wf);
    } catch {
      // best-effort: without it only the trial-merge refinement is unavailable
    }
    workflows.set(runId, id);
    return id;
  };
  const out: { name: string; excerpt: string; url?: string; workflowId?: string }[] = [];
  for (const { name, url } of checks) {
    const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)\/job\/(\d+)(?:[?#].*)?$/.exec(url ?? "");
    const own = m !== null && m[1].toLowerCase() === repo.toLowerCase() ? m : null;
    const excerpt = own === null ? "" : await jobFailureEvidence(get, repo, own[3]);
    const workflowId = own === null ? null : await workflowOf(own[2]);
    if (excerpt === "") console.warn(`[merge-group] ${repo} Mergify check ${name}: failure evidence unavailable`);
    out.push({ name, excerpt, ...(url !== undefined ? { url } : {}), ...(workflowId !== null ? { workflowId } : {}) });
  }
  return out;
}

/** The failing checks of the newest failed merge group run since `since` that is THIS PR's own
 * group (`gh-readonly-queue/<base>/pr-<N>-…`, issue #1391). A failure that cannot be associated with
 * this PR's enqueue answers `null` (unknown) — never a repository-wide fallback: an unrelated group's
 * logs must not attribute or count against this PR. `group` is the merge-group ref, the identifier
 * the eviction ledger deduplicates on. Log excerpts are best-effort (empty on error). */
export async function fetchMergeGroupFailures(
  repo: string,
  prNumber: number | string,
  since: string | null,
  token: string,
): Promise<{ failures: { name: string; excerpt: string; url?: string; workflowId?: string }[]; group: string; complete: boolean } | null> {
  const get = queueFailureReader(token);
  // Page through EVERY merge-group run since the enqueue (a fixed repository-wide page could hide
  // this PR's group behind newer unrelated failures), keeping the failed ones — `failure` AND
  // `timed_out`: a group whose required check keeps timing out is an eviction too — AND the still
  // active ones (issue #1433): a run whose failing job already completed while a sibling job still
  // runs carries that job's evidence now; its failing jobs are picked per job below.
  const sinceMs = since === null ? Number.NEGATIVE_INFINITY : Date.parse(since);
  const createdQ = since !== null && Number.isFinite(sinceMs) ? `&created=${encodeURIComponent(`>=${new Date(sinceMs).toISOString()}`)}` : "";
  const runs: { id?: number; workflow_id?: number; head_branch?: string; created_at?: string; status?: string | null; conclusion?: string | null }[] = [];
  for (let page = 1; page <= MERGE_GROUP_RUN_MAX_PAGES; page++) {
    const runsText = await get(`repos/${repo}/actions/runs?event=merge_group&per_page=100&page=${page}${createdQ}`);
    if (runsText === null) return null;
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const batch = (JSON.parse(runsText) as { workflow_runs?: { id?: number; workflow_id?: number; head_branch?: string; created_at?: string; status?: string | null; conclusion?: string | null }[] }).workflow_runs ?? [];
    runs.push(...batch);
    if (batch.length < 100) break;
  }
  const recent = runs.filter(
    (r) =>
      typeof r.id === "number" &&
      (r.head_branch ?? "").startsWith("gh-readonly-queue/") &&
      (isMergeGroupFailureConclusion(r.conclusion) || (r.status !== "completed" && r.status !== undefined && r.status !== null)) &&
      !(Date.parse(r.created_at ?? "") < sinceMs),
  );
  if (recent.length === 0) return null;
  const own = recent.filter((r) => /\/pr-(\d+)-/.exec(r.head_branch ?? "")?.[1] === String(prNumber));
  if (own.length === 0) return null; // no failed group of OUR enqueue: unknown, not "someone else's"
  const chosen = own;
  const group = chosen[0].head_branch ?? "";
  // Every failed workflow run of that ONE merge-group commit (several workflows may run per group).
  const failures: { name: string; excerpt: string; url?: string; workflowId?: string }[] = [];
  // `complete` is false while ANY run (or job) of the group is still active: a sibling may yet fail
  // in this PR's own files, so the consumer must not finalize an innocence decision on it.
  let complete = true;
  for (const run of chosen.filter((r) => r.head_branch === group)) {
    if (run.status !== "completed") complete = false;
    const jobsText = await get(`repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`);
    if (jobsText === null) {
      complete = false;
      continue;
    }
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const jobs = (JSON.parse(jobsText) as { jobs?: { id?: number; name?: string; conclusion?: string | null; html_url?: string }[] }).jobs ?? [];
    for (const job of jobs) {
      if (job.conclusion === null || job.conclusion === undefined) complete = false;
      if (!isMergeGroupFailureConclusion(job.conclusion) || !job.name) continue;
      const excerpt = await jobFailureEvidence(get, repo, job.id);
      if (excerpt === "") console.warn(`[merge-group] ${repo} ${group} job ${job.name}: failure evidence unavailable (no annotations, empty log)`);
      failures.push({
        name: job.name,
        excerpt,
        ...(typeof run.workflow_id === "number" ? { workflowId: String(run.workflow_id) } : {}),
        ...(typeof job.html_url === "string" && job.html_url !== "" ? { url: job.html_url } : {}),
      });
    }
  }
  // Only active runs and none with a completed failing job yet: no failure evidence of OUR group.
  if (failures.length === 0 && !chosen.some((r) => r.head_branch === group && isMergeGroupFailureConclusion(r.conclusion))) return null;
  return { failures, group, complete };
}

/** Issue #1474: the live trial-merge runner behind `EvictionPorts.trialMergeAlone` — reads this PR's
 * own `pull_request` CI (GitHub's test merge of head ⊕ base) and decides via the pure
 * {@link trialMergeFromPrRuns} whether `checks` pass on the head merged with the CURRENT base alone.
 * Null when unreadable, when the PR head is no longer `expectedHead` (the head the eviction is
 * recorded against — CI of a later push is no evidence about it), or when no run fresher than the
 * base tip exists (no verdict). */
export async function fetchTrialMergeAlone(
  repo: string,
  prNumber: number | string,
  checks: readonly TrialCheck[],
  expectedHead: string,
  token: string,
): Promise<TrialMergeResult | null> {
  const get = async (path: string): Promise<unknown> => {
    let text: string | null;
    if (await useGh()) text = await runGh(["api", path], { site: "github.trial-merge-alone", timeoutMs: 30_000 });
    else {
      if (!token) return null;
      const r = await githubFetch(`https://api.github.com/${path}`, {
        site: "github.trial-merge-alone",
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(30_000),
      });
      if (!r.ok) throw await githubHttpErrorFrom(r);
      text = await r.text();
    }
    return text === null ? null : JSON.parse(text);
  };
  const rec = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? Object.fromEntries(Object.entries(v)) : {});
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
  const pr = rec(await get(`repos/${repo}/pulls/${prNumber}`));
  const headSha = str(rec(pr.head).sha);
  const baseRef = str(rec(pr.base).ref);
  if (headSha === null || baseRef === null || headSha !== expectedHead) return null;
  const mergeable = typeof pr.mergeable === "boolean" ? pr.mergeable : null;
  // A conflict GitHub confirmed for the eviction's head is decisive on its own: attribute it before any
  // CI read, so an unreadable/truncated CI listing can never leave a confirmed conflict unattributed.
  if (mergeable === false) return "merge-conflict";
  const baseSha = str(rec(pr.base).sha);
  const tip = rec(await get(`repos/${repo}/commits/${encodeURIComponent(baseRef)}`));
  const baseTipAt = str(rec(rec(tip.commit).committer).date);
  // The PR's recorded base sha must still be the base branch tip, or no run can be current evidence.
  const currentBase = baseSha !== null && str(tip.sha) === baseSha ? baseSha : null;
  const runsBody = rec(await get(`repos/${repo}/actions/runs?event=pull_request&head_sha=${headSha}&per_page=100`));
  // A truncated listing could omit a workflow's failing latest run: no verdict rather than a false clean.
  if (listingIncomplete(runsBody, "workflow_runs")) return null;
  const runs: PrWorkflowRun[] = (Array.isArray(runsBody.workflow_runs) ? runsBody.workflow_runs.map(rec) : []).map((r) => ({
    id: String(r.id),
    workflowId: String(r.workflow_id),
    createdAt: str(r.created_at) ?? "",
    status: str(r.status),
    pullRequests: (Array.isArray(r.pull_requests) ? r.pull_requests.map(rec) : []).map((p) => ({
      number: typeof p.number === "number" ? p.number : Number.NaN,
      headSha: str(rec(p.head).sha),
      baseSha: str(rec(p.base).sha),
    })),
  }));
  const jobs: PrRunJob[] = [];
  // Only the named checks' workflows are evidence: an unrelated unfinished run never withholds the verdict.
  const selected = runsForChecks(selectTrialRuns(runs, Number(prNumber), headSha, currentBase), checks);
  // A queued/unfinished latest run may list no jobs yet; its gates are undecided, not absent.
  const incompleteRuns = selected.filter((r) => r.status !== "completed").length;
  // Any unfinished run already withholds the verdict: don't spend per-run jobs reads (quota + up to
  // 30s each on the self-scheduling poller) on an answer that cannot change.
  if (incompleteRuns > 0) return null;
  for (const run of selected) {
    const body = rec(await get(`repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`));
    // Same class: a job past the first page could be a failing same-named gate.
    if (listingIncomplete(body, "jobs")) return null;
    for (const j of Array.isArray(body.jobs) ? body.jobs.map(rec) : []) {
      const name = str(j.name);
      if (name !== null) jobs.push({ name, workflowId: run.workflowId, status: str(j.status), conclusion: str(j.conclusion), runCreatedAt: run.createdAt });
    }
  }
  return trialMergeFromPrRuns({ checks, mergeable, baseTipAt, jobs, incompleteRuns });
}

/** Pure (issue #1433): check-run annotations JSON → `path:line: message` lines, FAILURE level only
 * (a warning/notice establishes nothing about who broke the group, so it never feeds attribution).
 * A multiline message keeps its continuation lines (e.g. a migration-check header followed by the
 * colliding filenames), within the `max`-line budget. */
export function annotationExcerpt(json: string, max = 25): string {
  if (json.trim() === "") return "";
  let arr: unknown;
  try {
    arr = JSON.parse(json);
  } catch {
    return "";
  }
  if (!Array.isArray(arr)) return "";
  const lines: string[] = [];
  for (const a of arr) {
    if (typeof a !== "object" || a === null) continue;
    const o = new Map(Object.entries(a));
    const level = o.get("annotation_level");
    if (level !== "failure") continue;
    const path = o.get("path");
    const line = o.get("start_line");
    const msg = o.get("message");
    const where = typeof path === "string" && path !== "" && path !== ".github" ? `${path}${typeof line === "number" ? `:${line}` : ""}: ` : "";
    const msgLines = (typeof msg === "string" ? msg.split(/\r?\n/) : []).filter((l) => l.trim() !== "");
    const text = `${where}${msgLines[0] ?? ""}`.trim();
    if (text !== "") lines.push(text, ...msgLines.slice(1).map((l) => l.trimEnd()));
  }
  return lines.slice(0, max).join("\n");
}

/** A test/report row that records SUCCESS (issue #1433 review): the unit runner's per-file `ok`
 * row and its "slowest" timing report (`scripts/run-unit-tests.ts`), a TAP `ok N` assertion, and a
 * TAP `# pass`/`# fail 0` summary. Such rows name files that PASSED, so they are never failure
 * evidence — neither as a trigger (a filename containing "fail") nor as trailing context. */
function isSuccessRow(line: string): boolean {
  const l = line.trim();
  return (
    /^ok\s+[\d.]+s\s+\S/.test(l) ||
    /^[\d.]+s\s+\S+$/.test(l) ||
    /^ok\s+\d+\b/.test(l) ||
    /^(#|ℹ)\s*(pass\b|fail\s+0$|todo\b|skipped\b|cancelled\s+0$)/i.test(l) ||
    // node:test spec reporter (issue #1734): a passing `✔` row, a skipped `﹣` row, a todo `⚠` row.
    /^(✔|﹣)\s/.test(l) ||
    /^⚠\s.*\s#\s*TODO\b/i.test(l) ||
    // A TAP todo test that failed is, by spec, not a failure.
    /^not ok\s+\d+\b.*\s#\s*TODO\b/i.test(l)
  );
}

/** A TAP/spec TODO or SKIP directive (`# TODO`/`# SKIP`, whitespace-preceded so an escaped `\#` in
 * a test title is text, not a directive). */
const TODO_SKIP_DIRECTIVE = /\s#\s*(TODO|SKIP)\b/i;

/** Issue #1734: drop the whole SUBTREE of a TODO/SKIP test — at ANY nesting depth. A TODO/SKIP
 * test failing is, by spec, not a failure, and neither is anything nested inside it: its children
 * (which may themselves report `not ok`/`✖` with locations naming its file), its YAML diagnostic
 * block, and its heading. Covers a TAP `# Subtest: x` … `not ok N - x # TODO` subtree (and a
 * nameless `not ok N # TODO` row + YAML), a spec reporter `▶ x` … `⚠ x (…) # TODO` / `﹣ x # SKIP`
 * suite, and a spec `test at <loc>` + `⚠ … # TODO` summary block. */
function dropTodoEntries(lines: string[]): string[] {
  const drop = new Set<number>();
  const indentOf = (l: string): number => /^\s*/.exec(l)?.[0].length ?? 0;
  const dropBlock = (from: number, indent: number): void => {
    for (let j = from; j < lines.length && indentOf(lines[j]) > indent; j++) drop.add(j);
  };
  const dropRange = (from: number, to: number): void => {
    for (let j = from; j <= to; j++) drop.add(j);
  };
  // The still-OPEN heading this result row closes: scan back, but stop at a same-indent result row
  // (a sibling already closed — any older same-named heading belongs to IT) or an enclosing-scope
  // boundary (a non-blank line indented less). Never reuse a closed heading: dropRange would then
  // delete genuine failures in between (PR #1807 review). -1 when there is no open heading.
  const SAME_INDENT_RESULT = /^(\s*)(?:(?:not )?ok \d+\b|(?:✔|✖|⚠|﹣) .+ \([\d.]+m?s\))/;
  const openHeadingAbove = (i: number, indent: string, heading: string): number => {
    for (let k = i - 1; k >= 0; k--) {
      const l = lines[k];
      if (l === heading) return k;
      if (l.trim() === "") continue;
      if (indentOf(l) < indent.length) return -1;
      const r = SAME_INDENT_RESULT.exec(l);
      if (r !== null && r[1] === indent) return -1;
    }
    return -1;
  };
  lines.forEach((l, i) => {
    const tap = /^(\s*)(?:not )?ok \d+(?: - (.+?))?(\s+#.*)$/i.exec(l);
    if (tap !== null && TODO_SKIP_DIRECTIVE.test(tap[3])) {
      const [, indent, name] = tap;
      drop.add(i);
      dropBlock(i + 1, indent.length);
      if (name === undefined) return;
      const k = openHeadingAbove(i, indent, `${indent}# Subtest: ${name}`);
      if (k >= 0) dropRange(k, i);
      return;
    }
    const spec = /^(\s*)(⚠|﹣) (.+?) \([\d.]+m?s\)(\s+#.*)$/.exec(l);
    if (spec !== null && TODO_SKIP_DIRECTIVE.test(spec[4])) {
      const [, indent, , name] = spec;
      const k = openHeadingAbove(i, indent, `${indent}▶ ${name}`);
      if (k >= 0) dropRange(k, i);
      return;
    }
    const next = lines[i + 1] ?? "";
    if (/^\s*test at \S/.test(l) && /^\s*(⚠|﹣)\s/.test(next) && TODO_SKIP_DIRECTIVE.test(next)) {
      drop.add(i);
      drop.add(i + 1);
      dropBlock(i + 2, indentOf(next));
    }
  });
  return lines.filter((_, i) => !drop.has(i));
}

/** A TAP `# Subtest: <name>` (or spec-reporter `▶ <name>`) heading only names a file; whether it failed is decided by its result
 * row (`ok N - <name>` / `not ok N - <name>`). Drop a heading whose matching result is `ok`, so a
 * passing file named e.g. `failover.test.ts` is never failure evidence (issue #1433 review). A
 * heading with no result row (truncated log) is kept: absence of a pass is not a pass. */
function dropPassingSubtestHeadings(lines: string[]): string[] {
  const drop = new Set<number>();
  lines.forEach((l, i) => {
    const tap = /^(\s*)# Subtest: (.+?)\s*$/.exec(l);
    if (tap !== null) {
      const [, indent, name] = tap;
      for (let j = i + 1; j < lines.length; j++) {
        const r = /^(\s*)(not )?ok \d+ - (.+?)\s*(#.*)?$/.exec(lines[j]);
        if (r === null || r[1] !== indent || r[3] !== name) continue;
        if (r[2] === undefined) drop.add(i);
        return;
      }
      return;
    }
    // node:test spec reporter suite: `▶ <name>` closes with a same-indent `✔|﹣|✖ <name> (…)` row.
    const spec = /^(\s*)▶ (.+?)\s*$/.exec(l);
    if (spec === null) return;
    const [, indent, name] = spec;
    for (let j = i + 1; j < lines.length; j++) {
      const r = /^(\s*)(✔|﹣|✖) (.+?) \([\d.]+m?s\)(\s+#.*)?$/.exec(lines[j]);
      if (r === null || r[1] !== indent || r[3] !== name) continue;
      if (r[2] !== "✖") drop.add(i);
      return;
    }
  });
  return lines.filter((_, i) => !drop.has(i));
}

/** Pure: the error-bearing tail of a job log (timestamps stripped), at most `max` lines. Each
 * error-bearing line keeps `context` following lines, so a multiline diagnostic (e.g.
 * check-migrations' header line followed by `prefix … is used by …: <files>`) keeps its evidence. */
export function logExcerpt(log: string, max = 25, context = 3): string {
  // ANSI colours would split the file names attribution matches on.
  const raw = stripVTControlCharacters(log)
    .split(/\r?\n/)
    .map((l) => l.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/, ""))
    .filter((l) => l.trim() !== "" && !l.startsWith("##[group]") && !l.startsWith("##[endgroup]"));
  const lines = dropPassingSubtestHeadings(dropTodoEntries(raw)).filter((l) => !isSuccessRow(l));
  const keep = new Set<number>();
  lines.forEach((l, i) => {
    if (!/error|fail|duplicate|✖|not ok/i.test(l)) return;
    for (let j = i; j <= Math.min(lines.length - 1, i + context); j++) keep.add(j);
  });
  const picked = keep.size > 0 ? lines.filter((_, i) => keep.has(i)) : lines;
  return picked.slice(-max).join("\n");
}

/** The GraphQL transport for the batched `blockedOn` dependency-state read (issue #1509): the ONE
 * snapshot transport (gh or token, quota-recorded), returning the payload — a partial payload's
 * missing nodes simply read as "unknown" to the batcher. */
export function dependencyGraphqlPost(token: string): (query: string) => Promise<unknown> {
  const post = snapshotGraphqlPost(token);
  return async (query) => (await post(query, { site: "readiness.blocked-on" })).payload;
}

/** Workflow runs on `repo` for `headSha` that are parked awaiting maintainer approval (issue #1441) —
 * the `action_required` state GitHub puts a first-time contributor's fork-PR runs in. Returns their
 * run ids; `null` when no transport is usable. */
export async function listActionRequiredRuns(
  repo: string,
  headSha: string,
  token: string,
  opts: { timeoutMs?: number } = {},
): Promise<number[] | null> {
  const path = `repos/${repo}/actions/runs?head_sha=${encodeURIComponent(headSha)}&status=action_required&per_page=100`;
  const timeoutMs = opts.timeoutMs ?? 0;
  let runs: { id?: number; status?: string | null; conclusion?: string | null }[];
  if (await useGh()) {
    const out = await runGh(["api", path, "-H", "Accept: application/vnd.github+json"], { site: "github.list-action-required-runs", timeoutMs });
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    runs = (JSON.parse(out) as { workflow_runs?: typeof runs }).workflow_runs ?? [];
  } else {
    if (!token) return null;
    const r = await githubFetch(`https://api.github.com/${path}`, { site: "github.list-action-required-runs", ...fetchSignal(timeoutMs),
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    });
    if (!r.ok) throw await githubHttpErrorFrom(r);
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    runs = ((await r.json()) as { workflow_runs?: typeof runs }).workflow_runs ?? [];
  }
  return runs
    .filter((w) => typeof w.id === "number" && (w.status === "action_required" || w.conclusion === "action_required"))
    .map((w) => Number(w.id));
}

/** Approve one fork-PR workflow run parked in `action_required` (issue #1441):
 * `POST /repos/{owner}/{repo}/actions/runs/{id}/approve`. `false` when no transport is usable. */
export async function approveWorkflowRun(repo: string, runId: number, token: string, opts: { timeoutMs?: number } = {}): Promise<boolean> {
  const path = `repos/${repo}/actions/runs/${runId}/approve`;
  const timeoutMs = opts.timeoutMs ?? 0;
  if (await useGh()) {
    await runGh(["api", "-X", "POST", path, "-H", "Accept: application/vnd.github+json"], { site: "github.approve-workflow-run", timeoutMs });
    return true;
  }
  if (!token) return false;
  const r = await githubFetch(`https://api.github.com/${path}`, { site: "github.approve-workflow-run", ...fetchSignal(timeoutMs),
    method: "POST",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
  });
  if (!r.ok) throw await githubHttpErrorFrom(r);
  return true;
}

/** Does the base branch require a linear history (issue #1537)? Reads the branch's ACTIVE rules
 * (`GET /repos/{repo}/rules/branches/{branch}` — rulesets, readable without admin) and, failing a hit
 * there, the classic branch protection (`required_linear_history.enabled`, which needs admin and so
 * may 403/404). `true` as soon as either source shows the rule (a hit is kept even if a later rules
 * page fails); `false` only when BOTH sources were read and neither has it; `null` otherwise (no
 * transport, or a read failed with no hit — incomplete negative evidence is unknown, not merge) — the caller then falls back to its default. Never throws. */
export async function fetchBaseRequiresLinearHistory(
  repo: string,
  branch: string,
  token: string,
  opts: { timeoutMs?: number } = {},
): Promise<boolean | null> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const branchPath = encodeURIComponent(branch);
  const read = async (apiPath: string, site: string): Promise<unknown | undefined> => {
    try {
      if (await useGh()) {
        const viaClient = await readViaHttpClient(apiPath, { site, timeoutMs });
        return viaClient !== undefined ? viaClient : JSON.parse(await runGh(["api", apiPath], { site, timeoutMs }));
      }
      if (!token) return undefined;
      const r = await githubFetch(`https://api.github.com/${apiPath}`, {
        site,
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
        ...fetchSignal(timeoutMs),
      });
      if (!r.ok) return undefined;
      return await r.json();
    } catch {
      return undefined;
    }
  };
  // The rules endpoint is PAGINATED (30/page by default): read EVERY page, so a
  // `required_linear_history` rule past page 1 is never missed. An unreadable page → undefined.
  const isLinearRule = (x: unknown): boolean =>
    typeof x === "object" && x !== null && "type" in x && x.type === "required_linear_history";
  const readAllRules = async (): Promise<unknown[] | undefined> => {
    const path = `repos/${repo}/rules/branches/${branchPath}?per_page=100`;
    // Page one request at a time on BOTH transports: a gh `--paginate --slurp` rejects whole on any
    // failing page, discarding a hit already seen on an earlier page.
    const all: unknown[] = [];
    for (let page = 1; page <= 20; page++) {
      const batch = await read(`${path}&page=${page}`, "github.fetch-branch-rules");
      if (!Array.isArray(batch)) return all.some(isLinearRule) ? all : undefined; // keep an observed hit
      all.push(...batch);
      if (batch.some(isLinearRule)) return all; // a positive rule is conclusive: stop paging
      if (batch.length < 100) return all;
    }
    return undefined; // over the page cap: unverifiable, not "no rule"
  };
  const rules = await readAllRules();
  if (Array.isArray(rules) && rules.some(isLinearRule)) {
    return true;
  }
  const protection = await read(`repos/${repo}/branches/${branchPath}/protection`, "github.fetch-branch-protection");
  if (typeof protection === "object" && protection !== null && "required_linear_history" in protection) {
    const rlh = protection.required_linear_history;
    if (typeof rlh === "object" && rlh !== null && "enabled" in rlh && rlh.enabled === true) return true;
  }
  // A negative answer needs COMPLETE evidence: both the rules AND classic protection read. Either
  // one unreadable leaves "no rule" unproven, so answer null (unknown) rather than false (merge).
  if (Array.isArray(rules) && typeof protection === "object" && protection !== null) return false;
  return null;
}

/** One issue's start-time metadata — title, body and label names — read in ONE GitHub call (issue
 * #1723). A feature start used to read the same issue three times (body for declared dependencies,
 * labels for the SLA, title for the grid), two of them while holding the per-repo lock. Best-effort and
 * bounded like {@link fetchIssueBody}: null on any failure, so a caller falls back to its defaults. */
export interface IssueMeta {
  title: string | null;
  body: string | null;
  labels: string[];
}

export function parseIssueMeta(j: unknown): IssueMeta | null {
  if (j === null || typeof j !== "object") return null;
  const title = "title" in j && typeof j.title === "string" ? j.title : null;
  const body = "body" in j && typeof j.body === "string" ? j.body : null;
  const raw: unknown = "labels" in j ? j.labels : [];
  const labels = Array.isArray(raw)
    ? raw.flatMap((l: unknown) => (l !== null && typeof l === "object" && "name" in l && typeof l.name === "string" ? [l.name] : []))
    : [];
  return { title, body, labels };
}

export async function fetchIssueMeta(
  repo: string,
  number: number | string,
  token: string,
  timeoutMs: number = ISSUE_BODY_TIMEOUT_MS,
): Promise<IssueMeta | null> {
  try {
    if (await useGh()) {
      const out = await runGh(["issue", "view", String(number), "--repo", repo, "--json", "title,body,labels"], { site: "github.fetch-issue-meta", timeoutMs });
      return parseIssueMeta(JSON.parse(out));
    }
    if (!token) return null;
    const r = await githubFetch(`https://api.github.com/repos/${repo}/issues/${number}`, { site: "github.fetch-issue-meta",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return null;
    return parseIssueMeta(await r.json());
  } catch {
    return null;
  }
}
