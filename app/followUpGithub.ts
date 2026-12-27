// The production GitHub adapter for the follow-up harvest (issue #1259, app/followUps.ts), over the ONE
// REST/gh transport (`githubRestApi`, app/friction.ts). Kept out of app/followUps.ts so the pure
// pipeline stays importable from the user-task modules without pulling the transport in.

import { type DeferredObserverDb, type DeferredSyncDb, deferredClosedObserver, noteDeferredClosed } from "./deferredFollowUp.ts";
import { deliveredInto, issueReopenedAt } from "./deliveryPrecheck.ts";
import type { FollowUpGithub } from "./followUps.ts";
import { githubRestApi } from "./friction.ts";
import { isTrustedAuthor } from "./operatorFeedback.ts";
import { parsePr } from "./prParse.ts";
import type { IssueClosure } from "./splitParents.ts";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
const s = (v: unknown): string => (typeof v === "string" ? v : "");

type RestApi = (method: string, path: string, body?: Record<string, unknown>) => Promise<unknown>;

/** GitHub's "list commits on a pull request" endpoint returns at most this many commits. */
export const PR_COMMITS_ENDPOINT_CAP = 250;

/** Issue #2021: every commit message between `base` and `head` via the paged compare endpoint (not
 *  capped at 250); null when a page is unreadable. Stops at `total` or a short page. */
async function compareCommitMessages(api: RestApi, repo: string, base: string, head: string, total: number): Promise<string[] | null> {
  const out: string[] = [];
  try {
    for (let page = 1; out.length < total && page <= Math.ceil(total / 100) + 1; page++) {
      const res = await api("GET", `repos/${repo}/compare/${base}...${head}?per_page=100&page=${page}`);
      if (!isRecord(res) || !Array.isArray(res.commits)) return out.length > 0 ? out : null;
      for (const c of res.commits) if (isRecord(c) && isRecord(c.commit)) out.push(s(c.commit.message));
      if (res.commits.length < 100) break;
    }
  } catch {
    return out.length > 0 ? out : null;
  }
  return out;
}

export function defaultFollowUpGithub(token: string, isMerged: (prKey: string) => Promise<boolean>, api: RestApi = githubRestApi(token)): FollowUpGithub {
  return {
    async prTexts(repo, number) {
      const pr = await api("GET", `repos/${repo}/pulls/${number}`);
      if (!isRecord(pr)) return null;
      // FAIL on a partial commit list: the caller finalizes the harvest, so a truncated list (an
      // unreadable page) would lose follow-ups forever. GitHub's pull-request commits endpoint caps
      // at 250 commits (issue #2021), so a larger PR is re-read through the paged compare endpoint;
      // only a list that STILL cannot be read in full is returned flagged `commitsIncomplete`.
      const commitMessages: string[] = [];
      for (let page = 1; page <= 10; page++) {
        const res = await api("GET", `repos/${repo}/pulls/${number}/commits?per_page=100&page=${page}`);
        if (!Array.isArray(res)) throw new Error("follow-up commit listing returned an unreadable response");
        for (const c of res) if (isRecord(c) && isRecord(c.commit)) commitMessages.push(s(c.commit.message));
        if (res.length < 100) break;
      }
      const total = typeof pr.commits === "number" ? pr.commits : null;
      let messages = commitMessages;
      let commitsIncomplete: { readable: number; total: number } | null = null;
      if (total !== null && total > PR_COMMITS_ENDPOINT_CAP && commitMessages.length === PR_COMMITS_ENDPOINT_CAP) {
        const baseSha = isRecord(pr.base) ? s(pr.base.sha) : "";
        const headSha = isRecord(pr.head) ? s(pr.head.sha) : "";
        const viaCompare = baseSha && headSha ? await compareCommitMessages(api, repo, baseSha, headSha, total) : null;
        if (viaCompare && viaCompare.length === total) messages = viaCompare;
        else commitsIncomplete = { readable: Math.max(commitMessages.length, viaCompare?.length ?? 0), total };
        if (commitsIncomplete && viaCompare && viaCompare.length > commitMessages.length) messages = viaCompare;
      } else if (total === null || total !== commitMessages.length) {
        throw new Error(`follow-up commit listing is incomplete (${commitMessages.length} of ${String(pr.commits)} commits readable)`);
      }
      return {
        title: s(pr.title),
        body: s(pr.body),
        baseRef: isRecord(pr.base) ? s(pr.base.ref) || null : null,
        headRef: isRecord(pr.head) ? s(pr.head.ref) || null : null,
        commitMessages: messages,
        mergedAt: s(pr.merged_at) || null,
        ...(commitsIncomplete ? { commitsIncomplete } : {}),
      };
    },
    async issuesWithProvenance(repo, prKey, headRef) {
      const terms = [`"pr=${prKey}"`, ...(headRef ? [`"branch=${headRef}"`] : [])].join(" OR ");
      const q = encodeURIComponent(`repo:${repo} is:issue in:body ${terms}`);
      // Drain every page and FAIL on a partial set: the caller marks the PR harvested, so a missed
      // page or an `incomplete_results` response would lose those follow-ups permanently. The search
      // API caps a query at 1000 results; a larger total cannot be fully read, so it fails too.
      const items: unknown[] = [];
      for (let page = 1; ; page++) {
        const res = await api("GET", `search/issues?q=${q}&per_page=100&page=${page}`);
        if (!isRecord(res) || !Array.isArray(res.items)) throw new Error("follow-up provenance search returned an unreadable response");
        if (res.incomplete_results === true) throw new Error("follow-up provenance search returned incomplete results");
        const total = typeof res.total_count === "number" ? res.total_count : 0;
        if (total > 1000) throw new Error(`follow-up provenance search matched ${total} issues (over the 1000-result search cap)`);
        items.push(...res.items);
        if (res.items.length < 100 || items.length >= total) break;
      }
      const out: Array<{ number: number; url: string; body: string; createdAt: string | null }> = [];
      for (const i of items) {
        if (!isRecord(i) || typeof i.number !== "number") continue;
        // Marker possession is not authorisation: only a trusted author's issue is picked up.
        const login = isRecord(i.user) ? s(i.user.login) : "";
        if (!isTrustedAuthor(s(i.author_association), login)) continue;
        out.push({ number: i.number, url: s(i.html_url), body: s(i.body), createdAt: s(i.created_at) || null });
      }
      return out;
    },
    async issueState(repo, number) {
      // A failed read (404 for a deleted/mistyped reference, any HTTP error) is "unreadable" (null),
      // never a throw: one bad reference must not abort the whole harvest for its valid siblings.
      let res: unknown;
      try {
        res = await api("GET", `repos/${repo}/issues/${number}`);
      } catch {
        return null;
      }
      // The issues endpoint also returns pull requests: a PR is never a follow-up issue (always skipped).
      if (isRecord(res) && res.pull_request != null) return "pull_request";
      const st = isRecord(res) ? s(res.state).toLowerCase() : "";
      return st === "open" || st === "closed" ? st : null;
    },
    async issueOrigin(repo, number) {
      let res: unknown;
      try {
        res = await api("GET", `repos/${repo}/issues/${number}`);
      } catch {
        return null;
      }
      if (!isRecord(res)) return null;
      const labels = Array.isArray(res.labels) ? res.labels.map((l) => (isRecord(l) ? s(l.name) : s(l))).filter((l) => l !== "") : [];
      // Marker possession is not authorisation (same gate as issuesWithProvenance): an untrusted author's
      // body is dropped so a copied `nwf:followup` marker cannot qualify it; the opt-in label (which only
      // a triager can apply) still counts on its own.
      const login = isRecord(res.user) ? s(res.user.login) : "";
      return { body: isTrustedAuthor(s(res.author_association), login) ? s(res.body) : "", labels };
    },
    async closeIssue(repo, number) {
      await api("PATCH", `repos/${repo}/issues/${number}`, { state: "closed", state_reason: "not_planned" });
    },
    async commentIssue(repo, number, body) {
      await api("POST", `repos/${repo}/issues/${number}/comments`, { body });
    },
    async hasComment(repo, number, marker) {
      try {
        // Read to the actual end: a page cap would leave a marker-less issue with many comments
        // undecidable forever, stranding close recovery (PR #1838 review).
        for (let page = 1; ; page++) {
          const res = await api("GET", `repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`);
          if (!Array.isArray(res)) return null;
          if (res.some((c) => isRecord(c) && s(c.body).includes(marker))) return true;
          if (res.length < 100) return false;
        }
      } catch {
        return null;
      }
    },
    isMerged,
  };
}

/** Issue #1765: an issue's state WITH its close reason (split-parent settlement); `null` = unreadable,
 *  `pull_request` = the reference is a CONFIRMED PR (not a follow-up issue). */
export function defaultIssueClosure(token: string, api: RestApi = githubRestApi(token), deferredDb?: DeferredObserverDb): (repo: string, number: number) => Promise<IssueClosure> {
  return async (repo, number) => {
    const observedClosed = await deferredClosedObserver(deferredDb);
    let res: unknown;
    try {
      res = await api("GET", `repos/${repo}/issues/${number}`);
    } catch {
      return null;
    }
    if (!isRecord(res)) return null;
    if (res.pull_request != null) return { state: "pull_request" };
    const st = s(res.state).toLowerCase();
    if (st === "open") return { state: "open" };
    if (st !== "closed") return null;
    // Issue #2028: observed closed (e.g. a retry after a close whose response was lost), so its Deferred
    // row (if any) closes now — no extra GitHub call.
    await observedClosed(repo, number);
    const r = s(res.state_reason).toLowerCase();
    const reason = r === "completed" || r === "not_planned" || r === "duplicate" ? r : null;
    const closedAt = Date.parse(s(res.closed_at));
    return Number.isFinite(closedAt) ? { state: "closed", reason, closedAt } : { state: "closed", reason };
  };
}

/** Close an issue as completed (split-parent settlement, #1765). */
export function defaultCloseCompleted(token: string, api: RestApi = githubRestApi(token), deferredDb?: DeferredSyncDb): (repo: string, number: number) => Promise<void> {
  return async (repo, number) => {
    await api("PATCH", `repos/${repo}/issues/${number}`, { state: "closed", state_reason: "completed" });
    // Issue #2028: nwf closed it, so its Deferred row (if any) closes now, not on the next refresh.
    if (deferredDb) await noteDeferredClosed(deferredDb, repo, number);
  };
}

/** The parent's latest reopen (ms, `0` = never); `null` when the timeline is unreadable (#1765). */
export function defaultIssueReopenedAt(token: string, api: RestApi = githubRestApi(token)): (repo: string, number: number) => Promise<number | null> {
  return async (repo, number) => {
    try {
      return await issueReopenedAt((m, path, body) => api(m, path, isRecord(body) ? body : undefined), repo, number);
    } catch {
      return null;
    }
  };
}

/** A PR's confirmed merge time (ms); `null` ONLY for a confirmed `merged: false`. An unreadable PR
 *  (bad key, failed GET, malformed response or merge timestamp) THROWS, so a caller can never mistake
 *  "unknown" for "not merged" and settle on it (#1765 review). */
export function defaultPrMergedAt(token: string, api: RestApi = githubRestApi(token)): (prKey: string, dest?: { repo: string; base?: string }) => Promise<number | null> {
  return async (prKey, dest) => {
    const pr = parsePr(prKey);
    if (!pr) throw new Error(`unreadable PR key ${prKey}`);
    const res = await api("GET", `repos/${pr.repo}/pulls/${pr.number}`);
    if (!isRecord(res) || typeof res.merged !== "boolean") throw new Error(`unreadable PR ${prKey}`);
    if (res.merged === false) return null;
    // Merged, but into another repository (a fork) or branch: nothing was delivered to `dest`.
    if (dest && !deliveredInto(res, dest.repo, 0, dest.base)) return null;
    const t = Date.parse(s(res.merged_at));
    if (!Number.isFinite(t)) throw new Error(`unreadable merge time for ${prKey}`);
    return t;
  };
}
