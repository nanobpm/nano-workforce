// The production GitHub adapter for the follow-up harvest (issue #1259, app/followUps.ts), over the ONE
// REST/gh transport (`githubRestApi`, app/friction.ts). Kept out of app/followUps.ts so the pure
// pipeline stays importable from the user-task modules without pulling the transport in.

import type { FollowUpGithub } from "./followUps.ts";
import { githubRestApi } from "./friction.ts";
import { isTrustedAuthor } from "./operatorFeedback.ts";
import type { IssueClosure } from "./splitParents.ts";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
const s = (v: unknown): string => (typeof v === "string" ? v : "");

type RestApi = (method: string, path: string, body?: Record<string, unknown>) => Promise<unknown>;

export function defaultFollowUpGithub(token: string, isMerged: (prKey: string) => Promise<boolean>, api: RestApi = githubRestApi(token)): FollowUpGithub {
  return {
    async prTexts(repo, number) {
      const pr = await api("GET", `repos/${repo}/pulls/${number}`);
      if (!isRecord(pr)) return null;
      // FAIL on a partial commit list: the caller finalizes the harvest, so a truncated list (an
      // unreadable page, or GitHub's 250-commit cap on this endpoint) would lose follow-ups forever.
      const commitMessages: string[] = [];
      for (let page = 1; page <= 10; page++) {
        const res = await api("GET", `repos/${repo}/pulls/${number}/commits?per_page=100&page=${page}`);
        if (!Array.isArray(res)) throw new Error("follow-up commit listing returned an unreadable response");
        for (const c of res) if (isRecord(c) && isRecord(c.commit)) commitMessages.push(s(c.commit.message));
        if (res.length < 100) break;
      }
      if (typeof pr.commits !== "number" || pr.commits !== commitMessages.length) {
        throw new Error(`follow-up commit listing is incomplete (${commitMessages.length} of ${String(pr.commits)} commits readable)`);
      }
      return { title: s(pr.title), body: s(pr.body), baseRef: isRecord(pr.base) ? s(pr.base.ref) || null : null, headRef: isRecord(pr.head) ? s(pr.head.ref) || null : null, commitMessages, mergedAt: s(pr.merged_at) || null };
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
    async closeIssue(repo, number) {
      await api("PATCH", `repos/${repo}/issues/${number}`, { state: "closed", state_reason: "not_planned" });
    },
    async commentIssue(repo, number, body) {
      await api("POST", `repos/${repo}/issues/${number}/comments`, { body });
    },
    isMerged,
  };
}

/** Issue #1765: an issue's state WITH its close reason (split-parent settlement); `null` = unreadable or a PR. */
export function defaultIssueClosure(token: string, api: RestApi = githubRestApi(token)): (repo: string, number: number) => Promise<IssueClosure> {
  return async (repo, number) => {
    let res: unknown;
    try {
      res = await api("GET", `repos/${repo}/issues/${number}`);
    } catch {
      return null;
    }
    if (!isRecord(res) || res.pull_request != null) return null;
    const st = s(res.state).toLowerCase();
    if (st === "open") return { state: "open" };
    if (st !== "closed") return null;
    const r = s(res.state_reason).toLowerCase();
    return { state: "closed", reason: r === "completed" || r === "not_planned" || r === "duplicate" ? r : null };
  };
}

/** Close an issue as completed (split-parent settlement, #1765). */
export function defaultCloseCompleted(token: string, api: RestApi = githubRestApi(token)): (repo: string, number: number) => Promise<void> {
  return async (repo, number) => {
    await api("PATCH", `repos/${repo}/issues/${number}`, { state: "closed", state_reason: "completed" });
  };
}
