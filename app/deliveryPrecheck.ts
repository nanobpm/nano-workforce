// Pre-dispatch delivery check for single-issue feature runs (issue #1254).
//
// An implement job is expensive (clone, build, investigation) and, when the issue's scope is ALREADY
// delivered, it ends as a `skipped` that the #1243 ownership guard escalates to a human. Before the
// implement cell is entered, `pr.delivery-precheck` (feature.bpmn) reads GitHub cheaply and stops the
// run when the issue:
//   • is already CLOSED                                         → `already-delivered`;
//   • is closed by / cross-referenced from a MERGED PR that closes it, or a closing PR from the run's own
//     deterministic branch (`feat/<task.id>`) was merged and then deleted — evidence merged before the
//     issue's latest reopen is ignored, so reopening re-triggers delivery (so the agent's `git ls-remote` would
//     wrongly read a first run)                                 → `already-delivered`;
//   • has become an EPIC with sub-issues                        → `superseded` (the sub-issues own it).
// The run completes with that verdict and an evidence comment on the issue — never an escalation.
//
// The same evidence reader backs {@link verifyDeliveredClaim}: when the implement agent itself reports
// `skipped` because "scope already delivered" and links a merged PR, record-feature verifies the link
// (the PR is merged after the issue's latest reopen AND carries a closing keyword for it — the same
// rule the precheck applies) and closes the issue with that evidence,
// escalating only when the claim cannot be verified.
//
// Every GitHub read goes through an injected {@link Rest} seam so the decision logic is tested against
// fake GitHub responses. Reads FAIL OPEN at pre-dispatch (an unreadable fact never blocks dispatch —
// the run proceeds exactly as before this check existed).

import { type DeferredSyncDb, noteDeferredClosed } from "./deferredFollowUp.ts";
import { restMergeView } from "./github.ts";
import { parseIssue } from "./issueParse.ts";
import { isConfirmedMerged } from "./mergedTruth.ts";
import { parsePr } from "./prParse.ts";

/** One REST call (`path` is relative to the API root). `null` when no transport is usable. */
export type Rest = (method: "GET" | "POST" | "PATCH", path: string, body?: unknown) => Promise<unknown>;

export type DeliveryVerdict = "none" | "already-delivered" | "superseded";

/** The `feature_runs.delivery_label` stamped on a run the precheck (or a verified claim) settled. */
export const ALREADY_DELIVERED_LABEL = "already delivered";
export const SUPERSEDED_LABEL = "superseded by epic";

/** Hidden marker the host stamps on its evidence comment (idempotency + attribution). */
export const DELIVERY_EVIDENCE_MARKER = "<!-- nano-workforce:delivery-evidence -->";

export interface MergedPrRef {
  /** `owner/repo#n` */
  prKey: string;
  url: string;
  /** Why it counts: it carries a closing keyword for the issue, or it is the run's own branch. */
  via: "closing-reference" | "head-branch";
}

export interface IssueDeliveryFacts {
  state: "open" | "closed" | null;
  /** Timestamp (ms) of the issue's latest reopen (`0` when never reopened / unknown). Keys the
   *  evidence-comment marker so retries of one settlement are recognised whatever the evidence text. */
  reopenedAt?: number;
  /** `owner/repo#n` of each sub-issue (empty when none / unreadable). */
  subIssues: string[];
  subIssueCount: number;
  mergedPrs: MergedPrRef[];
}

export interface DeliveryDecision {
  verdict: DeliveryVerdict;
  /** Human-readable evidence (rendered into the issue comment + run outcome). Empty for `none`. */
  evidence: string;
}

const rec = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : null;
const strOf = (v: unknown): string => (typeof v === "string" ? v : "");
const numOf = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);


/** Does `text` carry a GitHub closing keyword for `repo#n` (bare `#n` counts only for the same repo)?
 *  The WHOLE reference token after the keyword is parsed (issue #1254 review): a token is the
 *  whitespace-delimited word minus trailing sentence punctuation, and it must parse completely —
 *  bare `#<digits>` or the ONE `parseIssue` grammar — so a numeric prefix (`#5abc`, `o/r#5abc`,
 *  `#50`) is never evidence for issue #5. */
export function closesIssue(text: string, repo: string, n: number, prRepo: string): boolean {
  const re = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(\S+)/gi;
  const sameRepo = prRepo.toLowerCase() === repo.toLowerCase();
  for (const m of text.matchAll(re)) {
    const token = (m[1] ?? "").replace(/[.,;:!?)\]}'"]+$/, "");
    const digits = token.startsWith("#") ? token.slice(1) : "";
    if (digits !== "" && [...digits].every((c) => c >= "0" && c <= "9")) {
      if (sameRepo && Number(digits) === n) return true;
      continue;
    }
    const ref = parseIssue(token);
    if (ref && ref.number === n && ref.repo.toLowerCase() === repo.toLowerCase()) return true;
  }
  return false;
}

/** Pure decision over the gathered facts. Order: closed → epic → merged-PR evidence → none. */
export function classifyIssueDelivery(issueKey: string, facts: IssueDeliveryFacts): DeliveryDecision {
  // Unknown current state → no verdict (fail open to dispatch): never skip an issue we could not read.
  if (facts.state === null) return { verdict: "none", evidence: "" };
  const prs = facts.mergedPrs.map((p) => `- ${p.url} (${p.via === "head-branch" ? "merged from this run's branch" : "merged, closes this issue"})`);
  if (facts.state === "closed") {
    return {
      verdict: "already-delivered",
      evidence: [`${issueKey} is already closed.`, ...prs].join("\n"),
    };
  }
  if (facts.subIssueCount > 0) {
    const subs = facts.subIssues.map((s) => `- ${s}`);
    return {
      verdict: "superseded",
      evidence: [`${issueKey} has been split into an epic with ${facts.subIssueCount} sub-issue(s); they own the delivery:`, ...subs].join("\n"),
    };
  }
  if (facts.mergedPrs.length > 0) {
    return { verdict: "already-delivered", evidence: [`${issueKey} is delivered by merged pull request(s):`, ...prs].join("\n") };
  }
  return { verdict: "none", evidence: "" };
}

function prRefFromUrl(url: string): { repo: string; number: number } | null {
  const p = parsePr(url);
  return p && url.includes("/pull/") ? { repo: p.repo, number: p.number } : null;
}

/** Timestamp (ms) of the issue's latest `reopened` timeline event, `0` when never reopened. Evidence
 *  merged at or before a reopen is STALE: a human reopened the issue to ask for more work, so an old
 *  merged PR must not close it again. Throws when the timeline is unreadable (callers decide). */
function latestReopenedAt(timeline: unknown[]): number {
  let at = 0;
  for (const ev of timeline) {
    const e = rec(ev);
    if (e?.event !== "reopened") continue;
    const t = Date.parse(strOf(e.created_at));
    if (Number.isFinite(t) && t > at) at = t;
  }
  return at;
}

/** Was the PR merged strictly after the issue's latest reopen? */
const mergedAfter = (mergedAt: string, reopenedAt: number): boolean => {
  if (!mergedAt) return false;
  if (reopenedAt === 0) return true;
  const t = Date.parse(mergedAt);
  return Number.isFinite(t) && t > reopenedAt;
};

const TIMELINE_MAX_PAGES = 10;

/** The issue's WHOLE timeline (paged). Throws when ANY page is unreadable or the page cap is hit —
 *  a truncated timeline could hide the latest reopen, so incomplete history is never returned. */
async function readTimeline(rest: Rest, repo: string, n: number): Promise<unknown[]> {
  const all: unknown[] = [];
  for (let page = 1; page <= TIMELINE_MAX_PAGES; page++) {
    const arr = await rest("GET", `repos/${repo}/issues/${n}/timeline?per_page=100&page=${page}`);
    if (!Array.isArray(arr)) throw new Error(`timeline page ${page} for ${repo}#${n} is unreadable`);
    all.push(...arr);
    if (arr.length < 100) return all;
  }
  throw new Error(`timeline for ${repo}#${n} exceeds ${TIMELINE_MAX_PAGES * 100} events (incomplete)`);
}

/** The issue's latest reopen (ms, `0` = never) from its WHOLE timeline; throws when unreadable. The ONE
 *  reopen-epoch reader, shared with split-parent settlement (issue #1765). */
export async function issueReopenedAt(rest: Rest, repo: string, n: number): Promise<number> {
  return latestReopenedAt(await readTimeline(rest, repo, n));
}

/** The ONE delivery predicate for a full REST pull object (issue #1254): GitHub CONFIRMS the merge
 *  (the canonical {@link restMergeView} + {@link isConfirmedMerged} — a contradictory `merged:false` +
 *  `merged_at` response is rejected), it merged strictly after the issue's latest reopen, its
 *  DESTINATION repository is the issue's repository (a PR merged into a fork's `main` delivered nothing
 *  here), and — when the run has a base — it merged into that base branch. Fails closed on any missing
 *  field. */
export function deliveredInto(pr: Record<string, unknown> | null, repo: string, reopenedAt: number, base: string | undefined): boolean {
  if (!pr) return false;
  const view = restMergeView({
    merged: typeof pr.merged === "boolean" ? pr.merged : undefined,
    merged_at: typeof pr.merged_at === "string" ? pr.merged_at : null,
    state: typeof pr.state === "string" ? pr.state : undefined,
  });
  // A list response (`pulls?state=closed`) carries no `merged` flag: `state: closed` + `merged_at` is
  // GitHub's merged shape there, so read it as MERGED only when state is closed.
  const listMerged = pr.merged === undefined && strOf(pr.state).toLowerCase() === "closed" && strOf(pr.merged_at) !== "";
  const mergedAt = isConfirmedMerged(view) ? strOf(view?.mergedAt) : listMerged ? strOf(pr.merged_at) : "";
  if (!mergedAt || !mergedAfter(mergedAt, reopenedAt)) return false;
  const dest = rec(pr.base);
  if (strOf(rec(dest?.repo)?.full_name).toLowerCase() !== repo.toLowerCase()) return false;
  return !base || strOf(dest?.ref) === base;
}

/** Merged PRs that cross-reference the issue AND carry a closing keyword for it, merged after the
 *  issue's latest reopen. A `Part of #N` / `Refs #N` merged PR is deliberately NOT evidence — a split
 *  slice never closes. */
async function mergedClosingCrossRefs(
  rest: Rest,
  timeline: unknown[],
  repo: string,
  n: number,
  reopenedAt: number,
  base: string | undefined,
): Promise<MergedPrRef[]> {
  const out: MergedPrRef[] = [];
  for (const ev of timeline) {
    const e = rec(ev);
    if (e?.event !== "cross-referenced") continue;
    const src = rec(rec(e.source)?.issue);
    const pr = rec(src?.pull_request);
    if (!src || !pr || !strOf(pr.merged_at)) continue;
    const url = strOf(src.html_url);
    const ref = prRefFromUrl(url);
    if (!ref) continue;
    const text = `${strOf(src.title)}\n${strOf(src.body)}`;
    if (!closesIssue(text, repo, n, ref.repo)) continue;
    const prKey = `${ref.repo}#${ref.number}`;
    if (out.some((p) => p.prKey === prKey)) continue;
    // The timeline's issue projection carries no merge flag, destination repo or base: read the full PR
    // and hold it to the ONE delivery predicate (confirmed merge, after reopen, this repo, run base).
    let full: Record<string, unknown> | null = null;
    try {
      full = rec(await rest("GET", `repos/${ref.repo}/pulls/${ref.number}`));
    } catch {
      continue;
    }
    if (!deliveredInto(full, repo, reopenedAt, base)) continue;
    out.push({ prKey, url, via: "closing-reference" });
  }
  return out;
}

/** A merged PR whose head was the run's deterministic branch (survives the branch's deletion). Held to
 *  the SAME rule as a cross-reference: it must carry a closing keyword for the issue (a `Part of #N`
 *  partial from the branch is not delivery) and be merged after the latest reopen. */
async function mergedHeadPr(
  rest: Rest,
  repo: string,
  n: number,
  branch: string,
  reopenedAt: number,
  base: string | undefined,
): Promise<MergedPrRef | null> {
  const owner = repo.split("/")[0];
  const arr = await rest("GET", `repos/${repo}/pulls?state=closed&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=30`);
  if (!Array.isArray(arr)) return null;
  for (const p of arr) {
    const pr = rec(p);
    if (!pr || !deliveredInto(pr, repo, reopenedAt, base)) continue;
    if (!closesIssue(`${strOf(pr.title)}\n${strOf(pr.body)}`, repo, n, repo)) continue;
    return { prKey: `${repo}#${numOf(pr.number)}`, url: strOf(pr.html_url), via: "head-branch" };
  }
  return null;
}

/** Gather the facts for `repo#n`. Each read is independent and fails open to "no evidence". */
export async function gatherIssueDeliveryFacts(
  rest: Rest,
  repo: string,
  n: number,
  branch: string | undefined,
  base?: string,
): Promise<IssueDeliveryFacts> {
  const safe = async <T>(f: () => Promise<T>, dflt: T): Promise<T> => {
    try {
      return await f();
    } catch {
      return dflt;
    }
  };
  const issue = await safe(async () => rec(await rest("GET", `repos/${repo}/issues/${n}`)), null);
  const st = strOf(issue?.state).toLowerCase();
  const state = st === "open" || st === "closed" ? st : null;
  const subIssueCount = numOf(rec(issue?.sub_issues_summary)?.total);
  const subIssues =
    subIssueCount > 0
      ? await safe(async () => {
          const arr = await rest("GET", `repos/${repo}/issues/${n}/sub_issues?per_page=100`);
          if (!Array.isArray(arr)) return [];
          return arr.flatMap((s) => {
            const u = strOf(rec(s)?.html_url);
            const iss = u.includes("/issues/") ? parseIssue(u) : null;
            return iss ? [iss.planKey] : [];
          });
        }, [])
      : [];
  // An unreadable timeline means the reopen history is unknown, so NO merged-PR evidence is trusted
  // (fail open to dispatch) — neither cross-references nor the head-branch PR.
  const timeline = await safe(() => readTimeline(rest, repo, n), null);
  const reopenedAt = timeline ? latestReopenedAt(timeline) : 0;
  const mergedPrs = timeline ? await safe(() => mergedClosingCrossRefs(rest, timeline, repo, n, reopenedAt, base), []) : [];
  if (branch && timeline) {
    const head = await safe(() => mergedHeadPr(rest, repo, n, branch, reopenedAt, base), null);
    if (head && !mergedPrs.some((p) => p.prKey === head.prKey)) mergedPrs.push(head);
  }
  return { state, reopenedAt, subIssues, subIssueCount, mergedPrs };
}

/** The issue's CURRENT sub-issues as `owner/repo#n` keys, or `null` when unreadable (fail closed:
 *  the caller changes nothing and retries). Used to revalidate a superseded exemption (issue #1254). */
export async function fetchSubIssueKeys(rest: Rest, repo: string, n: number): Promise<string[] | null> {
  try {
    const arr = await rest("GET", `repos/${repo}/issues/${n}/sub_issues?per_page=100`);
    if (!Array.isArray(arr)) return null;
    return arr.flatMap((s) => {
      const u = strOf(rec(s)?.html_url);
      const iss = u.includes("/issues/") ? parseIssue(u) : null;
      return iss && strOf(rec(s)?.state).toLowerCase() !== "closed" ? [iss.planKey] : [];
    });
  } catch {
    return null;
  }
}

/** The ONE evidence comment body the host posts when it settles a run without dispatching. */
export function evidenceCommentBody(verdict: Exclude<DeliveryVerdict, "none">, evidence: string, closing: boolean, reopenedAt = 0): string {
  const head =
    verdict === "superseded"
      ? "🤖 Not dispatching an implementation run: this issue is **superseded** by its sub-issues."
      : `🤖 Not dispatching an implementation run: this issue is **already delivered**.${closing ? " Closing it with the evidence below." : ""}`;
  return `${head}\n\n${evidence}\n\n${evidenceMarker(verdict, reopenedAt)}\n${DELIVERY_EVIDENCE_MARKER}\n<!-- nano-agent -->`;
}

/** Settlement-identity marker: verdict + the issue's latest-reopen epoch. It deliberately does NOT
 *  hash the evidence TEXT — a retry after a successful close re-reads the issue as "already closed",
 *  changing the evidence, and must still recognise its own earlier comment. A later reopen moves the
 *  epoch, so a genuinely new delivery cycle posts a fresh comment. */
export function evidenceMarker(verdict: Exclude<DeliveryVerdict, "none">, reopenedAt = 0): string {
  return `<!-- nano-workforce:delivery-evidence:${verdict}:${Math.max(0, Math.trunc(reopenedAt))} -->`;
}

/** Has this exact evidence comment already been posted? Unreadable comments → `false` (post). */
async function evidenceAlreadyPosted(rest: Rest, repo: string, n: number, marker: string): Promise<boolean> {
  try {
    for (let page = 1; page <= 10; page++) {
      const arr = await rest("GET", `repos/${repo}/issues/${n}/comments?per_page=100&page=${page}`);
      if (!Array.isArray(arr)) return false;
      if (arr.some((c) => strOf(rec(c)?.body).includes(marker))) return true;
      if (arr.length < 100) return false;
    }
  } catch {
    return false;
  }
  return false;
}

/** Post the evidence comment and (when asked and the issue is open) close the issue as completed. */
export async function settleIssueWithEvidence(
  rest: Rest,
  repo: string,
  n: number,
  verdict: Exclude<DeliveryVerdict, "none">,
  evidence: string,
  close: boolean,
  reopenedAt = 0,
  deferredDb?: DeferredSyncDb,
): Promise<void> {
  // A `null` reply means no usable transport (token mode without a token): the write did NOT happen,
  // so fail loudly rather than let a caller treat an unposted comment / still-open issue as settled.
  const marker = evidenceMarker(verdict, reopenedAt);
  if (!(await evidenceAlreadyPosted(rest, repo, n, marker))) {
    const posted = await rest("POST", `repos/${repo}/issues/${n}/comments`, { body: evidenceCommentBody(verdict, evidence, close, reopenedAt) });
    if (posted === null || posted === undefined) throw new Error(`evidence comment on ${repo}#${n} was not posted (no GitHub transport)`);
  }
  if (close) {
    const closed = await rest("PATCH", `repos/${repo}/issues/${n}`, { state: "closed", state_reason: "completed" });
    if (closed === null || closed === undefined) throw new Error(`closing ${repo}#${n} did not happen (no GitHub transport)`);
    // Issue #2028: nwf closed it, so its Deferred row (if any) closes now, not on the next refresh.
    if (deferredDb) await noteDeferredClosed(deferredDb, repo, n);
  }
}

/** Pre-dispatch decision for a single-issue run (`branch` = `feat/<task.id>`). */
export async function precheckIssueDelivery(
  rest: Rest,
  repo: string,
  n: number,
  branch: string | undefined,
  base?: string,
): Promise<DeliveryDecision & { close: boolean; observedClosed: boolean; reopenedAt: number }> {
  const facts = await gatherIssueDeliveryFacts(rest, repo, n, branch, base);
  const d = classifyIssueDelivery(`${repo}#${n}`, facts);
  // Close only an OPEN issue with merged-PR evidence; an epic stays open as its sub-issues' tracker.
  return { ...d, close: d.verdict === "already-delivered" && facts.state === "open", observedClosed: facts.state === "closed", reopenedAt: facts.reopenedAt ?? 0 };
}

/** Extract PR references from an agent summary: PR URLs, `owner/repo#n`, or bare `#n` (same repo). */
export function extractPrRefs(text: string, repo: string): Array<{ repo: string; number: number }> {
  const out: Array<{ repo: string; number: number }> = [];
  const push = (r: string, num: number) => {
    if (!out.some((o) => o.repo.toLowerCase() === r.toLowerCase() && o.number === num)) out.push({ repo: r, number: num });
  };
  // Tokenise and hand each token to the ONE canonical PR grammar (app/prParse.ts) — no local regex.
  for (const raw of text.split(/[\s,;()[\]<>"'`]+/)) {
    const tok = raw.replace(/[.:!?]+$/, "");
    if (!tok) continue;
    if (/^https?:\/\//i.test(tok) || /^(?:www\.)?github\.com\//i.test(tok)) {
      const p = tok.includes("/pull/") ? parsePr(tok) : null;
      if (p) push(p.repo, p.number);
      continue;
    }
    const p = parsePr(tok.startsWith("#") ? `${repo}${tok}` : tok);
    if (p) push(p.repo, p.number);
  }
  return out;
}

/** Verify an agent's "scope already delivered" claim with the SAME evidence rule as the precheck: some
 *  PR it links is MERGED after the issue's latest reopen AND carries a closing keyword for the issue
 *  (a `Part of #N` slice does not verify). `null` when unverifiable — including an unreadable timeline
 *  (fail closed: this path closes the issue, so unknown reopen history must escalate instead). */
export async function verifyDeliveredClaim(
  rest: Rest,
  repo: string,
  n: number,
  summary: string,
  base?: string,
): Promise<{ evidence: string; reopenedAt: number } | null> {
  const verified: string[] = [];
  let reopenedAt: number;
  try {
    reopenedAt = latestReopenedAt(await readTimeline(rest, repo, n));
  } catch {
    return null;
  }
  for (const ref of extractPrRefs(summary, repo)) {
    if (ref.repo.toLowerCase() === repo.toLowerCase() && ref.number === n) continue; // the issue itself
    let pr: Record<string, unknown> | null = null;
    try {
      pr = rec(await rest("GET", `repos/${ref.repo}/pulls/${ref.number}`));
    } catch {
      continue;
    }
    if (!pr || !deliveredInto(pr, repo, reopenedAt, base)) continue;
    if (!closesIssue(`${strOf(pr.title)}\n${strOf(pr.body)}`, repo, n, ref.repo)) continue;
    verified.push(`- ${strOf(pr.html_url) || `${ref.repo}#${ref.number}`} (merged)`);
  }
  // The reopen epoch rides with the evidence so the settlement marker is per delivery cycle.
  return verified.length > 0 ? { evidence: [`${repo}#${n} is delivered by merged pull request(s):`, ...verified].join("\n"), reopenedAt } : null;
}
