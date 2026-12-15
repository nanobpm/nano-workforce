// Pre-dispatch delivery check for single-issue feature runs (issue #1254).
//
// An implement job is expensive (clone, build, investigation) and, when the issue's scope is ALREADY
// delivered, it ends as a `skipped` that the #1243 ownership guard escalates to a human. Before the
// implement cell is entered, `pr.delivery-precheck` (feature.bpmn) reads GitHub cheaply and stops the
// run when the issue:
//   • is already CLOSED                                         → `already-delivered`;
//   • is closed by / cross-referenced from a MERGED PR that closes it, or the run's own deterministic
//     branch (`feat/<task.id>`) was merged and then deleted (so the agent's `git ls-remote` would
//     wrongly read a first run)                                 → `already-delivered`;
//   • has become an EPIC with sub-issues                        → `superseded` (the sub-issues own it).
// The run completes with that verdict and an evidence comment on the issue — never an escalation.
//
// The same evidence reader backs {@link verifyDeliveredClaim}: when the implement agent itself reports
// `skipped` because "scope already delivered" and links a merged PR, record-feature verifies the link
// (the PR is merged AND it closes/references this issue) and closes the issue with that evidence,
// escalating only when the claim cannot be verified.
//
// Every GitHub read goes through an injected {@link Rest} seam so the decision logic is tested against
// fake GitHub responses. Reads FAIL OPEN at pre-dispatch (an unreadable fact never blocks dispatch —
// the run proceeds exactly as before this check existed).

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

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Does `text` carry a GitHub closing keyword for `repo#n` (bare `#n` counts only for the same repo)? */
export function closesIssue(text: string, repo: string, n: number, prRepo: string): boolean {
  const kw = "(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)";
  const full = `(?:${escapeRe(repo)}#|https://github\\.com/${escapeRe(repo)}/issues/)${n}`;
  const bare = prRepo.toLowerCase() === repo.toLowerCase() ? `|#${n}` : "";
  return new RegExp(`\\b${kw}:?\\s+(?:${full}${bare})(?!\\d)`, "i").test(text);
}

/** Pure decision over the gathered facts. Order: closed → epic → merged-PR evidence → none. */
export function classifyIssueDelivery(issueKey: string, facts: IssueDeliveryFacts): DeliveryDecision {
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
  const m = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url);
  return m ? { repo: m[1], number: Number(m[2]) } : null;
}

/** Merged PRs that cross-reference the issue AND carry a closing keyword for it (timeline read). A
 *  `Part of #N` / `Refs #N` merged PR is deliberately NOT evidence — a split slice never closes. */
async function mergedClosingCrossRefs(rest: Rest, repo: string, n: number): Promise<MergedPrRef[]> {
  const out: MergedPrRef[] = [];
  for (let page = 1; page <= 10; page++) {
    const arr = await rest("GET", `repos/${repo}/issues/${n}/timeline?per_page=100&page=${page}`);
    if (!Array.isArray(arr)) break;
    for (const ev of arr) {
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
      if (!out.some((p) => p.prKey === prKey)) out.push({ prKey, url, via: "closing-reference" });
    }
    if (arr.length < 100) break;
  }
  return out;
}

/** A merged PR whose head was the run's deterministic branch (survives the branch's deletion). */
async function mergedHeadPr(rest: Rest, repo: string, branch: string): Promise<MergedPrRef | null> {
  const owner = repo.split("/")[0];
  const arr = await rest("GET", `repos/${repo}/pulls?state=closed&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=30`);
  if (!Array.isArray(arr)) return null;
  for (const p of arr) {
    const pr = rec(p);
    if (!pr || !strOf(pr.merged_at)) continue;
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
            const m = /github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/.exec(u);
            return m ? [`${m[1]}#${m[2]}`] : [];
          });
        }, [])
      : [];
  const mergedPrs = await safe(() => mergedClosingCrossRefs(rest, repo, n), []);
  if (branch) {
    const head = await safe(() => mergedHeadPr(rest, repo, branch), null);
    if (head && !mergedPrs.some((p) => p.prKey === head.prKey)) mergedPrs.push(head);
  }
  return { state, subIssues, subIssueCount, mergedPrs };
}

/** The ONE evidence comment body the host posts when it settles a run without dispatching. */
export function evidenceCommentBody(verdict: Exclude<DeliveryVerdict, "none">, evidence: string, closing: boolean): string {
  const head =
    verdict === "superseded"
      ? "🤖 Not dispatching an implementation run: this issue is **superseded** by its sub-issues."
      : `🤖 Not dispatching an implementation run: this issue is **already delivered**.${closing ? " Closing it with the evidence below." : ""}`;
  return `${head}\n\n${evidence}\n\n${DELIVERY_EVIDENCE_MARKER}\n<!-- nano-agent -->`;
}

/** Post the evidence comment and (when asked and the issue is open) close the issue as completed. */
export async function settleIssueWithEvidence(
  rest: Rest,
  repo: string,
  n: number,
  verdict: Exclude<DeliveryVerdict, "none">,
  evidence: string,
  close: boolean,
): Promise<void> {
  await rest("POST", `repos/${repo}/issues/${n}/comments`, { body: evidenceCommentBody(verdict, evidence, close) });
  if (close) await rest("PATCH", `repos/${repo}/issues/${n}`, { state: "closed", state_reason: "completed" });
}

/** Pre-dispatch decision for a single-issue run (`branch` = `feat/<task.id>`). */
export async function precheckIssueDelivery(
  rest: Rest,
  repo: string,
  n: number,
  branch: string | undefined,
): Promise<DeliveryDecision & { close: boolean }> {
  const facts = await gatherIssueDeliveryFacts(rest, repo, n, branch);
  const d = classifyIssueDelivery(`${repo}#${n}`, facts);
  // Close only an OPEN issue with merged-PR evidence; an epic stays open as its sub-issues' tracker.
  return { ...d, close: d.verdict === "already-delivered" && facts.state === "open" };
}

/** Extract PR references from an agent summary: PR URLs, `owner/repo#n`, or bare `#n` (same repo). */
export function extractPrRefs(text: string, repo: string): Array<{ repo: string; number: number }> {
  const out: Array<{ repo: string; number: number }> = [];
  const push = (r: string, num: number) => {
    if (!out.some((o) => o.repo.toLowerCase() === r.toLowerCase() && o.number === num)) out.push({ repo: r, number: num });
  };
  for (const m of text.matchAll(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g)) push(m[1], Number(m[2]));
  const stripped = text.replace(/https?:\/\/\S+/g, " ");
  for (const m of stripped.matchAll(/(?:^|[\s(])([\w.-]+\/[\w.-]+)?#(\d+)\b/g)) push(m[1] ?? repo, Number(m[2]));
  return out;
}

/** Verify an agent's "scope already delivered" claim: some PR it links is MERGED and touches the
 *  issue (closes it, or cross-references it from its title/body). `null` when unverifiable. */
export async function verifyDeliveredClaim(rest: Rest, repo: string, n: number, summary: string): Promise<string | null> {
  const verified: string[] = [];
  for (const ref of extractPrRefs(summary, repo)) {
    if (ref.repo.toLowerCase() === repo.toLowerCase() && ref.number === n) continue; // the issue itself
    let pr: Record<string, unknown> | null = null;
    try {
      pr = rec(await rest("GET", `repos/${ref.repo}/pulls/${ref.number}`));
    } catch {
      continue;
    }
    if (!pr || !strOf(pr.merged_at)) continue;
    const text = `${strOf(pr.title)}\n${strOf(pr.body)}`;
    const sameRepo = ref.repo.toLowerCase() === repo.toLowerCase();
    const mentions =
      closesIssue(text, repo, n, ref.repo) ||
      new RegExp(`(?:${escapeRe(repo)}#|/${escapeRe(repo)}/issues/${sameRepo ? "|#" : ""})${n}(?!\\d)`, "i").test(text);
    if (!mentions) continue;
    verified.push(`- ${strOf(pr.html_url) || `${ref.repo}#${ref.number}`} (merged)`);
  }
  return verified.length > 0 ? [`${repo}#${n} is delivered by merged pull request(s):`, ...verified].join("\n") : null;
}
