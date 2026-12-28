// Issue #1043: approve → force-push → the merge stage must REQUEST a head-current review (once per
// head, review-only — never via merge-ready, so no landing gate is bypassed) instead of waiting forever in `wait-mergeable` for a
// review nothing ever asks for. Poller-level: drive `pollMerges` over a `waiting_merge` row whose
// latest Copilot review is on an OLD head while GitHub still reports the PR as not yet mergeable
// (the `waiting` verdict that used to `continue` silently every pass).
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { memHeldQuery } from "../test/memHeldQuery.ts";
import { memStatusCas } from "../test/memStatusCas.ts";
import { assessorAcceptComment } from "./closerLookAssessor.ts";
import { HUMAN_DECISION_TOKEN, reviewBodyHash, reviewBodyToken } from "./humanAssessment.ts";
import { copilotReviewInFlight } from "./github.ts";
import { reviewWaitReason } from "./reviewWait.ts";
import { headReviewConvergence } from "./prTermination.ts";
import { pollMerges, readNudgeMarker } from "./mergeStage.ts";
import { ensureHeadReviewRequested, POLLER_REVIEW_START_WINDOW_MS } from "./reviewStage.ts";

function memData(): { data: DataLayer; stores: Record<string, any[]> } {
  const stores: Record<string, any[]> = {};
  function tbl(name: string, pk = "id") {
    const rows = (stores[name] ??= [] as any[]);
    const match = (r: any, where: any) => Object.entries(where).every(([k, v]) => r[k] === v);
    return {
      async all() {
        return rows.slice();
      },
      async get(id: any) {
        return rows.find((r) => r[pk] === id);
      },
      async find(where: any = {}) {
        return rows.filter((r) => match(r, where));
      },
      async insert(row: any) {
        if (pk === "id" && row.id === undefined) row = { ...row, id: rows.length + 1 };
        rows.push({ ...row });
        return row[pk];
      },
      async update(id: any, patch: any) {
        const r = rows.find((row) => row[pk] === id);
        if (r) Object.assign(r, patch);
      },
      async delete(id: any) {
        for (let i = rows.length - 1; i >= 0; i--) if (rows[i][pk] === id) rows.splice(i, 1);
      },
    };
  }
  const data = {
    table: (n: string, pk?: string) => tbl(n, pk),
    // The finished assessor acceptances `loadStewardGrants` reads.
    source: () => ({ db: { all: () => stores["closer_look_assessments"] ?? [] } }),
    open: () => ({
      query: async (sql: string, params: any[] = []) => {
        const rows = memHeldQuery(stores, sql, params);
        // The repo-lock reads (issue #1316) find no lock rows here.
        if (!rows && /"repo_locks"|"feature_runs"|"pull_requests"|__tracking/.test(sql)) return [];
        if (!rows) throw new Error(`memData.open().query: unsupported statement: ${sql}`);
        return rows;
      },
      exec: async (sql: string, params: any[] = []) => {
        // The merge pass takes back a parked PR-run repo-lock hold before any merge work (issue #1316); no lock rows here.
        if (/"repo_locks"/.test(sql)) return { changed: 0 };
        // The fenced promotion marker (issue #2051).
        if (/SET "fresh_head_run_head" = \?.*"process_key" IS \? AND "status" = 'waiting_merge' AND "merge_requested" IS NOT 0/.test(sql)) {
          const hit = (stores["pull_requests"] ?? []).filter((r) => r.pr_key === params[2] && r.process_key === params[3] && r.status === "waiting_merge" && r.merge_requested !== 0);
          for (const r of hit) Object.assign(r, { fresh_head_run_head: params[0], updated_at: params[1] });
          return { changed: hit.length };
        }
        const cas = memStatusCas(stores, sql, params);
        if (cas) return cas;
        throw new Error(`memData.open().exec: unsupported statement: ${sql}`);
      },
    }),
  } as any as DataLayer;
  return { data, stores };
}

const OLD_HEAD = "8a65a9a5000000000000000000000000000000aa";
const NEW_HEAD = "39f5f15e000000000000000000000000000000bb";

/** Token-transport stub: PR view (`blocked` → `waiting` in token mode), Copilot reviews list. */
function githubFetch(fx: {
  reviewCommit: string | null;
  head: string;
  reviewsStatus?: number;
  pendingCopilot?: boolean;
  posts?: string[];
  postStatus?: number;
  deletes?: string[];
  timeline?: { event: string; created_at: string; user?: { login: string } }[];
  /** PR #1502: PR-side patch per sha (compare main...sha) — enables the rebase-carry decision. */
  patches?: Record<string, string>;
  comments?: string[];
  commentPostStatus?: number;
  /** Issue #2051: serve the PR as an nwf first-push draft and the repo with this merge protocol. */
  draft?: { protocol: Record<string, unknown> | null; ready: number; onReady?: () => void; onRead?: () => void };
  reviewBody?: string;
}) {
  return (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    const json = (obj: unknown, status = 200) =>
      Promise.resolve(new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } }));
    if (fx.draft && u.pathname.endsWith("/contents/.github/merge-protocol.json")) return fx.draft.protocol === null ? json({}, 502) : json(fx.draft.protocol);
    if (fx.draft && u.pathname.endsWith("/contents/AGENTS.md")) return json({}, 404);
    if (fx.draft && u.pathname === "/graphql") {
      const q = String(init?.body);
      if (q.includes("markPullRequestReadyForReview")) {
        fx.draft.ready++;
        fx.draft.onReady?.();
        return json({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
      }
      if (!q.includes("reviewThreads")) fx.draft.onRead?.();
      if (!q.includes("reviewThreads")) return json({ data: { repository: { pullRequest: { id: "PR_1", body: "x\n<!-- nwf:first-push-draft -->", timelineItems: { nodes: [] } } } } });
    }
    if (u.pathname === "/graphql") {
      return json({
        data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } },
      });
    }
    if (/\/pulls\/\d+\/requested_reviewers$/.test(u.pathname)) {
      if (init?.method === "POST") {
        fx.posts?.push(u.pathname);
        return json({}, fx.postStatus ?? 200);
      }
      if (init?.method === "DELETE") {
        fx.deletes?.push(u.pathname);
        return json({});
      }
      return json({ users: fx.pendingCopilot ? [{ login: "Copilot" }] : [] });
    }
    if (/\/issues\/\d+\/timeline$/.test(u.pathname)) return json(fx.timeline ?? []);
    const cmp = /\/compare\/([^/.]+)\.\.\.([^/]+)$/.exec(u.pathname);
    if (cmp && fx.patches) {
      if (cmp[1] !== "main") return json({ status: "diverged", commits: [] });
      const patch = fx.patches[cmp[2]];
      return patch === undefined
        ? json({}, 404)
        : json({ merge_base_commit: { sha: "c".repeat(40) }, files: [{ filename: "a.ts", status: "modified", patch }] });
    }
    if (/\/git\/trees\//.test(u.pathname) && fx.patches) return json({ truncated: false, tree: [{ path: "a.ts", mode: "100644" }] });
    if (/\/issues\/\d+\/comments$/.test(u.pathname) && fx.comments) {
      if (init?.method === "POST") {
        if (fx.commentPostStatus) return json({}, fx.commentPostStatus);
        fx.comments.push(String(JSON.parse(String(init.body)).body));
        return json({ id: fx.comments.length }, 201);
      }
      return json(fx.comments.map((body, i) => ({ id: i + 1, body, user: { login: "x" }, author_association: "OWNER", created_at: "2026-11-23T16:00:00Z" })));
    }
    if (/\/pulls\/\d+\/reviews$/.test(u.pathname)) {
      if (fx.reviewsStatus) return json({}, fx.reviewsStatus);
      return json(
        fx.reviewCommit === null
          ? []
          : [{ id: 1, user: { login: "copilot-pull-request-reviewer[bot]" }, body: fx.reviewBody ?? "Approval recommended", commit_id: fx.reviewCommit, state: "COMMENTED" }],
      );
    }
    if (/\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(u.pathname)) {
      return json({ merged: false, merged_at: null, state: "open", mergeable_state: "blocked", draft: fx.draft !== undefined && fx.draft.ready === 0, head: { sha: fx.head }, base: { ref: "main" } });
    }
    return Promise.resolve(new Response(`unexpected ${u.pathname}`, { status: 500 }));
  };
}

async function withGithub<T>(fx: Parameters<typeof githubFetch>[0], fn: () => Promise<T>): Promise<T> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = githubFetch(fx) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
}

function setup() {
  const { data, stores } = memData();
  const messages: any[] = [];
  const engine = { async publishMessage(m: any) { messages.push(m); } } as any as EngineClient;
  const ts = "2026-11-23T16:00:00Z";
  stores["pull_requests"] = [{
    pr_key: "o/r#1856", repo: "o/r", number: 1856, url: "https://github.com/o/r/pull/1856", title: "t",
    status: "waiting_merge", current_round: 0, process_key: "merge-live-1", waiting_since: null,
    last_review_id: null, outcome: null, created_at: ts, updated_at: ts, converged_at: null, merged_at: null,
    fresh_head_run_head: null,
  }];
  return { data, stores, engine, messages };
}

test("#1043: approve then force-push → exactly one review request per head, review-only (no merge-ready, no status flip)", async () => {
  const { data, stores, engine, messages } = setup();
  const posts: string[] = [];
  await withGithub({ reviewCommit: OLD_HEAD, head: NEW_HEAD, posts }, async () => {
    await pollMerges(data, engine, "tok");
    await pollMerges(data, engine, "tok"); // second pass: deduped by the per-head audit marker
  });
  assertEquals(posts.length, 1, "exactly one review request for the stale head");
  // Never bypasses the landing gates: no merge-ready, row stays waiting_merge.
  assertEquals(messages.filter((m) => m.name === "merge-ready").length, 0);
  assertEquals(stores["pull_requests"][0].status, "waiting_merge");
  const audit = stores["merges"].filter((r) => r.outcome === "review-requested");
  assertEquals(audit.length, 1);
  assertEquals(audit[0].detail.includes(NEW_HEAD), true);
});

test("#1043: an unreadable review list never closes an open review wait", async () => {
  const { data, stores, engine } = setup();
  await withGithub({ reviewCommit: OLD_HEAD, head: NEW_HEAD, posts: [] }, () => pollMerges(data, engine, "tok"));
  await withGithub({ reviewCommit: NEW_HEAD, head: NEW_HEAD, reviewsStatus: 502 }, () => pollMerges(data, engine, "tok"));
  assertEquals(reviewWaitReason(stores["merges"]), "waiting_review");
});

test("#1043: a successful POST that never starts a review is withdrawn and re-requested ONCE after the verify window", async () => {
  const { data, stores } = setup();
  const posts: string[] = [];
  const deletes: string[] = [];
  const t0 = Date.parse("2026-11-23T16:00:00Z");
  const fx = { reviewCommit: OLD_HEAD, head: NEW_HEAD, posts, deletes, timeline: [] };
  await withGithub(fx, async () => {
    assertEquals(await ensureHeadReviewRequested(data, "o/r#1856", "o/r", 1856, "tok", t0), "requested");
    // Within the verify window: no retry yet.
    assertEquals(await ensureHeadReviewRequested(data, "o/r#1856", "o/r", 1856, "tok", t0 + 1000), "skipped");
    // Past the window with no copilot_work_started: withdraw + re-add once.
    const late = t0 + POLLER_REVIEW_START_WINDOW_MS + 1000;
    assertEquals(await ensureHeadReviewRequested(data, "o/r#1856", "o/r", 1856, "tok", late), "retried");
    // Bounded: no further asks for this head.
    const later = late + POLLER_REVIEW_START_WINDOW_MS + 1000;
    assertEquals(await ensureHeadReviewRequested(data, "o/r#1856", "o/r", 1856, "tok", later), "skipped");
  });
  assertEquals(posts.length, 2);
  assertEquals(deletes.length, 1);
  assertEquals(stores["merges"].filter((r) => r.outcome === "review-requested").length, 2);
});

test("#1043: a request Copilot DID start is not retried", async () => {
  const { data } = setup();
  const posts: string[] = [];
  const t0 = Date.parse("2026-11-23T16:00:00Z");
  const timeline: { event: string; created_at: string }[] = [];
  await withGithub({ reviewCommit: OLD_HEAD, head: NEW_HEAD, posts, deletes: [], timeline }, async () => {
    assertEquals(await ensureHeadReviewRequested(data, "o/r#1856", "o/r", 1856, "tok", t0), "requested");
    timeline.push({ event: "copilot_work_started", created_at: "2026-11-23T16:00:30Z" });
    const late = t0 + POLLER_REVIEW_START_WINDOW_MS + 1000;
    assertEquals(await ensureHeadReviewRequested(data, "o/r#1856", "o/r", 1856, "tok", late), "skipped");
  });
  assertEquals(posts.length, 1);
});

test("#1043: an ADOPTED in-flight request (Copilot started before adoption) is never withdrawn or re-requested", async () => {
  const { data } = setup();
  const posts: string[] = [];
  const deletes: string[] = [];
  const t0 = Date.parse("2026-11-23T16:00:00Z");
  const timeline = [{ event: "copilot_work_started", created_at: "2026-11-23T15:59:00Z" }];
  await withGithub({ reviewCommit: OLD_HEAD, head: NEW_HEAD, posts, deletes, timeline, pendingCopilot: true }, async () => {
    assertEquals(await ensureHeadReviewRequested(data, "o/r#1856", "o/r", 1856, "tok", t0), "adopted");
    const late = t0 + POLLER_REVIEW_START_WINDOW_MS + 1000;
    assertEquals(await ensureHeadReviewRequested(data, "o/r#1856", "o/r", 1856, "tok", late), "skipped");
  });
  assertEquals(posts.length, 0);
  assertEquals(deletes.length, 0);
});

test("#1043: a review landing between passes cannot land the PR — next pass keeps the waiting verdict", async () => {
  const { data, stores, engine, messages } = setup();
  await withGithub({ reviewCommit: OLD_HEAD, head: NEW_HEAD, posts: [] }, () => pollMerges(data, engine, "tok"));
  assertEquals(reviewWaitReason(stores["merges"]), "waiting_review");
  await withGithub({ reviewCommit: NEW_HEAD, head: NEW_HEAD }, () => pollMerges(data, engine, "tok"));
  assertEquals(messages.filter((m) => m.name === "merge-ready").length, 0);
  assertEquals(stores["pull_requests"][0].status, "waiting_merge");
  // The verified head-current review closes the wait so /status stops reporting waiting_review.
  assertEquals(reviewWaitReason(stores["merges"]), null);
  // Idempotent: a further pass does not append another row.
  const n = stores["merges"].length;
  await withGithub({ reviewCommit: NEW_HEAD, head: NEW_HEAD }, () => pollMerges(data, engine, "tok"));
  assertEquals(stores["merges"].length, n);
});

test("#1043: an in-flight Copilot request for the head is adopted, not duplicated", async () => {
  const { data, stores, engine } = setup();
  const posts: string[] = [];
  await withGithub({ reviewCommit: OLD_HEAD, head: NEW_HEAD, pendingCopilot: true, posts }, async () => {
    await pollMerges(data, engine, "tok");
    await pollMerges(data, engine, "tok");
  });
  assertEquals(posts.length, 0, "no new request while one is in flight");
  const audit = stores["merges"].filter((r) => r.outcome === "review-requested");
  assertEquals(audit.length, 1);
  assertEquals(audit[0].detail.includes("adopted"), true);
});

test("#1043: recovery works after the mergeability timeout (timer-only re-poll; no subscription needed)", async () => {
  const { data, stores, engine, messages } = setup();
  stores["pull_requests"][0].waiting_since = "2026-01-01T00:00:00Z"; // long past mergeableWaitTimeout
  const posts: string[] = [];
  await withGithub({ reviewCommit: OLD_HEAD, head: NEW_HEAD, posts }, () => pollMerges(data, engine, "tok"));
  assertEquals(posts.length, 1);
  assertEquals(messages.filter((m) => m.name === "merge-ready").length, 0);
  assertEquals(stores["pull_requests"][0].status, "waiting_merge");
});

test("#1043: a head-current review while waiting → keeps waiting (no request)", async () => {
  const { data, stores, engine, messages } = setup();
  const posts: string[] = [];
  await withGithub({ reviewCommit: NEW_HEAD, head: NEW_HEAD, posts }, () => pollMerges(data, engine, "tok"));
  assertEquals(posts.length, 0);
  assertEquals(messages.filter((m) => m.name === "merge-ready").length, 0);
  assertEquals(stores["pull_requests"][0].status, "waiting_merge");
});

test("#1043: an unreadable review list fails safe (no request)", async () => {
  const { data, stores, engine, messages } = setup();
  const posts: string[] = [];
  await withGithub({ reviewCommit: OLD_HEAD, head: NEW_HEAD, reviewsStatus: 502, posts }, () => pollMerges(data, engine, "tok"));
  assertEquals(posts.length, 0);
  assertEquals(messages.filter((m) => m.name === "merge-ready").length, 0);
  assertEquals(stores["pull_requests"][0].status, "waiting_merge");
});

test("#1043: an 'unavailable' ask (Copilot not assignable) never opens a waiting_review wait and is not re-asked", async () => {
  const { data, stores } = setup();
  const posts: string[] = [];
  const t0 = Date.parse("2026-11-23T16:00:00Z");
  await withGithub({ reviewCommit: OLD_HEAD, head: NEW_HEAD, posts, postStatus: 422, deletes: [], timeline: [] }, async () => {
    assertEquals(await ensureHeadReviewRequested(data, "o/r#1856", "o/r", 1856, "tok", t0), "unavailable");
    const late = t0 + POLLER_REVIEW_START_WINDOW_MS + 1000;
    assertEquals(await ensureHeadReviewRequested(data, "o/r#1856", "o/r", 1856, "tok", late), "skipped");
  });
  assertEquals(posts.length, 1);
  assertEquals(reviewWaitReason(stores["merges"]), null);
  assertEquals(stores["merges"].filter((r) => r.outcome === "review-requested").length, 0);
});

test("#1043 review: a RUNNING Copilot review (requested_reviewers already emptied) is adopted — never duplicated nor withdrawn", async () => {
  const { data } = setup();
  const posts: string[] = [];
  const deletes: string[] = [];
  const t0 = Date.parse("2026-11-23T16:00:00Z");
  // The convergence stage asked just before CI went green: Copilot started at 15:59 (after its
  // previous review at 15:00), so GitHub no longer lists it as a pending reviewer.
  const timeline = [
    { event: "reviewed", created_at: "2026-11-23T15:00:00Z", user: { login: "copilot-pull-request-reviewer[bot]" } },
    { event: "copilot_work_started", created_at: "2026-11-23T15:59:00Z" },
  ];
  await withGithub({ reviewCommit: OLD_HEAD, head: NEW_HEAD, posts, deletes, timeline, pendingCopilot: false }, async () => {
    assertEquals(await ensureHeadReviewRequested(data, "o/r#1856", "o/r", 1856, "tok", t0), "adopted");
    const late = t0 + POLLER_REVIEW_START_WINDOW_MS + 1000;
    assertEquals(await ensureHeadReviewRequested(data, "o/r#1856", "o/r", 1856, "tok", late), "skipped");
  });
  assertEquals(posts.length, 0, "no duplicate request for a running review");
  assertEquals(deletes.length, 0, "a running review is never withdrawn");
});

test("#1043 review: copilotReviewInFlight — started after the last Copilot review is in flight; a finished one is not", () => {
  const bot = { login: "copilot-pull-request-reviewer[bot]" };
  assertEquals(copilotReviewInFlight([]), false);
  assertEquals(copilotReviewInFlight([{ event: "copilot_work_started", created_at: "2026-11-23T15:00:00Z" }]), true);
  assertEquals(
    copilotReviewInFlight([
      { event: "copilot_work_started", created_at: "2026-11-23T15:00:00Z" },
      { event: "reviewed", submitted_at: "2026-11-23T15:04:00Z", user: bot },
    ]),
    false,
  );
  assertEquals(
    copilotReviewInFlight([
      { event: "copilot_work_started", created_at: "2026-11-23T15:00:00Z" },
      { event: "reviewed", submitted_at: "2026-11-23T15:04:00Z", user: { login: "jwulf" } },
    ]),
    true,
    "a human review does not end Copilot's",
  );
});

test("PR #1502 review: the poller RECORDS a scoped rebase decision before asking for the review (shared recorder)", async () => {
  const { data, stores } = setup();
  const posts: string[] = [];
  const comments: string[] = [];
  const patches = { [OLD_HEAD]: "@@ -1 +1 @@\n-x\n+y", [NEW_HEAD]: "@@ -1 +1 @@\n-x\n+z" };
  const t0 = Date.parse("2026-11-23T16:00:00Z");
  await withGithub({ reviewCommit: OLD_HEAD, head: NEW_HEAD, posts, deletes: [], timeline: [], patches, comments }, async () => {
    assertEquals(await ensureHeadReviewRequested(data, "o/r#1856", "o/r", 1856, "tok", t0), "requested");
  });
  assertEquals(stores["merges"].filter((r) => r.outcome === "review-scoped").length, 1);
  assertEquals(comments.length, 1);
  assertEquals(comments[0].startsWith("nano-review: scoped 39f5f15 from 8a65a9a"), true);
  assertEquals(posts.length, 1);
});

test("PR #1502 review: an UNRECORDED scoped decision (comment POST fails) defers the review ask to the next pass", async () => {
  const { data, stores } = setup();
  const posts: string[] = [];
  const patches = { [OLD_HEAD]: "@@ -1 +1 @@\n-x\n+y", [NEW_HEAD]: "@@ -1 +1 @@\n-x\n+z" };
  const t0 = Date.parse("2026-11-23T16:00:00Z");
  await withGithub({ reviewCommit: OLD_HEAD, head: NEW_HEAD, posts, deletes: [], timeline: [], patches, comments: [], commentPostStatus: 422 }, async () => {
    assertEquals(await ensureHeadReviewRequested(data, "o/r#1856", "o/r", 1856, "tok", t0), "skipped");
  });
  assertEquals((stores["merges"] ?? []).some((r) => r.outcome === "review-scoped"), false);
  assertEquals(posts.length, 0);
});

/** Issue #2063: does the row's marker hold the CI nudge off for NEW_HEAD while the promotion's run registers? */
const marker = (value: string | null) => (readNudgeMarker(value, NEW_HEAD, Date.now()).holdOff ? "holding" : value);

test("#2051: the merge poller asks for a current review on a kept draft, then promotes it exactly once", async () => {
  const { data, stores, engine, messages } = setup();
  Object.assign(stores["pull_requests"][0], { pr_key: "o/kept#1856", repo: "o/kept" });
  const draft = { protocol: { draftUntilConverged: true, freshHeadRun: "ready", requiredChecks: ["build"] }, ready: 0, onReady: () => assertEquals(marker(stores["pull_requests"][0].fresh_head_run_head), "holding", "recorded before the mutation") };
  const posts: string[] = [];
  await withGithub({ reviewCommit: OLD_HEAD, head: NEW_HEAD, posts, draft }, () => pollMerges(data, engine, "tok"));
  assertEquals([posts.length, draft.ready], [1, 0]);
  await withGithub({ reviewCommit: NEW_HEAD, head: NEW_HEAD, posts, draft }, async () => {
    await pollMerges(data, engine, "tok");
    assertEquals(marker(stores["pull_requests"][0].fresh_head_run_head), "holding");
    await pollMerges(data, engine, "tok"); // ready now: waits for the run, no second transition
  });
  assertEquals([posts.length, draft.ready], [1, 1]);
  assertEquals(messages.length, 0);
  assertEquals(stores["pull_requests"][0].status, "waiting_merge");
});

test("#2051: an unreadable policy leaves the draft alone", async () => {
  const { data, stores, engine, messages } = setup();
  Object.assign(stores["pull_requests"][0], { pr_key: "o/unread#1856", repo: "o/unread" });
  const draft = { protocol: null, ready: 0 };
  await withGithub({ reviewCommit: NEW_HEAD, head: NEW_HEAD, draft }, () => pollMerges(data, engine, "tok"));
  assertEquals([draft.ready, messages.length], [0, 0]);
  assertEquals(stores["pull_requests"][0].status, "waiting_merge");
});

test("#2051: a head-current review converges only without open findings or with an acceptance for this head", async () => {
  const { data, stores } = setup();
  const read = (reviewBody: string, over = {}) =>
    withGithub({ reviewCommit: NEW_HEAD, head: NEW_HEAD, reviewBody, comments: [], ...over }, () => headReviewConvergence(data, "o/r#1856", "o/r", 1856, "tok", NEW_HEAD));
  const LOOK = "### \u{1F535} Needs a closer look";
  assertEquals(await read("Approval recommended"), "converged");
  assertEquals(await read("### \u{1F7E1} Changes recommended"), "findings");
  assertEquals(await read("Approval recommended", { reviewCommit: OLD_HEAD }), "stale");
  assertEquals(await read("Approval recommended", { reviewsStatus: 502 }), "unknown");
  assertEquals(await read("Approval recommended", { head: OLD_HEAD, reviewCommit: OLD_HEAD }), "unknown", "a clean review of another head proves nothing here");
  assertEquals(await read(LOOK), "findings");
  const row = (method: string, head: string) => ({ id: 1, pr_key: "o/r#1856", outcome: "assessment-accepted", method, detail: `accepted [head ${head}]` });
  stores["merges"] = [row("human-assessment", OLD_HEAD)];
  assertEquals(await read(LOOK), "findings");
  stores["merges"] = [row("steward-assessment", NEW_HEAD)];
  assertEquals(await read(LOOK), "findings", "a steward's grant is re-read, not cached");
  stores["merges"] = [row("human-assessment", NEW_HEAD)];
  assertEquals(await read(LOOK), "findings", "an unstamped row may cache an auto-accept (#2045)");
  stores["merges"] = [{ ...row("human-assessment", NEW_HEAD), detail: `accepted [head ${NEW_HEAD}] ${HUMAN_DECISION_TOKEN}` }];
  assertEquals(await read(LOOK), "converged");
});

test("#2051: an assessor acceptance clears only the review body it assessed, and carries over a clean rebase", async () => {
  const LOOK = "### \u{1F535} Needs a closer look\n\nThe retry may double-write.";
  const NEWER = "### \u{1F535} Needs a closer look\n\nThe cache is never invalidated.";
  const KEY = "o/r#1856";
  const read = (data: DataLayer, reviewBody: string, over = {}) =>
    withGithub({ reviewCommit: NEW_HEAD, head: NEW_HEAD, reviewBody, comments: [], ...over }, () => headReviewConvergence(data, KEY, "o/r", 1856, "tok", NEW_HEAD));
  const audit = setup();
  audit.stores["merges"] = [{ id: 1, pr_key: KEY, outcome: "assessment-accepted", method: "closer-look-assessor", detail: `accepted [head ${NEW_HEAD}] ${reviewBodyToken(reviewBodyHash(LOOK))}` }];
  assertEquals(await read(audit.data, LOOK), "converged");
  assertEquals(await read(audit.data, NEWER), "findings", "a newer review on the same commit is a new verdict");

  const accept = (head: string) => assessorAcceptComment({ prKey: KEY, head, reason: "Bounded cost.", followUpUrl: "https://github.com/o/r/issues/1" });
  const exact = setup();
  exact.stores["closer_look_assessments"] = [{ head_sha: NEW_HEAD, review_hash: reviewBodyHash(LOOK) }];
  assertEquals(await read(exact.data, LOOK, { comments: [accept(NEW_HEAD)] }), "converged");
  assertEquals(await read(exact.data, NEWER, { comments: [accept(NEW_HEAD)] }), "findings");

  const carried = setup();
  carried.stores["closer_look_assessments"] = [{ head_sha: OLD_HEAD, review_hash: reviewBodyHash(LOOK) }];
  const same = "@@ -1 +1 @@\n-x\n+y";
  const from = OLD_HEAD.slice(0, 7); // the acceptance line names the short sha
  assertEquals(await read(carried.data, LOOK, { comments: [accept(OLD_HEAD)], patches: { [from]: same, [NEW_HEAD]: same } }), "converged");
  assertEquals(await read(carried.data, NEWER, { comments: [accept(OLD_HEAD)], patches: { [from]: same, [NEW_HEAD]: same } }), "findings", "a carry is bound to the assessed review too (#2045)");
  assertEquals(await read(carried.data, LOOK, { comments: [accept(OLD_HEAD)], patches: { [from]: same, [NEW_HEAD]: `${same}2` } }), "findings");
});

test("#2051: summary-only findings on a kept draft go back to convergence, never to promotion", async () => {
  const { data, stores, engine } = setup();
  Object.assign(stores["pull_requests"][0], { pr_key: "o/kept2#1856", repo: "o/kept2" });
  const draft = { protocol: { draftUntilConverged: true, freshHeadRun: "ready", requiredChecks: ["build"] }, ready: 0 };
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    await withGithub({ reviewCommit: NEW_HEAD, head: NEW_HEAD, draft, reviewBody: "### \u{1F7E1} Changes recommended" }, () => pollMerges(data, engine, "tok"));
  } finally {
    console.log = log;
  }
  assertEquals(draft.ready, 0);
  assertEquals(lines.some((l) => l.includes("draft until converged -> review-findings")), true);
});

test("#2051: a pass superseded, or whose head moved, during its reads neither records nor promotes", async () => {
  const variants: [string, (row: any, fx: any) => void][] = [
    ["resubmitted", (row) => void (row.process_key = "merge-live-2")],
    ["cancelled", (row) => void (row.status = "abandoned")],
    ["intent withdrawn", (row) => void (row.merge_requested = 0)],
    ["head moved", (_row, fx) => void Object.assign(fx, { head: OLD_HEAD, reviewCommit: OLD_HEAD })],
  ];
  // Read 1 is the hold; read 2 is the ready mutation's own lookup, after the marker was written.
  for (const at of [1, 2]) {
    for (const [i, [name, change]] of variants.entries()) {
      const { data, stores, engine } = setup();
      const repo = `o/fence${at}${i}`;
      const row = stores["pull_requests"][0];
      Object.assign(row, { pr_key: `${repo}#1856`, repo });
      let reads = 0;
      const draft = { protocol: { draftUntilConverged: true, freshHeadRun: "ready", requiredChecks: ["build"] }, ready: 0, onRead: () => void (++reads === at && change(row, fx)) };
      const fx = { reviewCommit: NEW_HEAD, head: NEW_HEAD, posts: [], draft };
      await withGithub(fx, () => pollMerges(data, engine, "tok"));
      assertEquals(reads >= at, true, `${name}@${at}: the change happened`);
      assertEquals(draft.ready, 0, `${name}@${at}`);
      if (at === 1) assertEquals(row.fresh_head_run_head, null, `${name}@${at}`);
    }
  }
});

test("issue #2063: the promotion marker is written for a reopen repo too, and waits for another handler's open transaction", async () => {
  const { serialTx } = await import("./serialTx.ts");
  const { data, stores, engine } = setup();
  const row = stores["pull_requests"][0];
  Object.assign(row, { pr_key: "o/kept3#1856", repo: "o/kept3" });
  let release = (): void => {};
  const gate = new Promise<void>((r) => (release = r));
  let open = false;
  let tx: Promise<unknown> = Promise.resolve();
  let readyWhileOpen: boolean | null = null;
  const draft = {
    protocol: { draftUntilConverged: true, freshHeadRun: "reopen", requiredChecks: ["build"] },
    ready: 0,
    onReady: () => {
      readyWhileOpen = open;
      assertEquals(marker(row.fresh_head_run_head), "holding");
    },
    // The first draft read happens before the marker write: another handler opens a transaction there.
    onRead: () => {
      if (open || draft.ready > 0 || readyWhileOpen !== null || released) return;
      open = true;
      tx = serialTx({ tx: async <T>(fn: (h: null) => Promise<T>) => fn(null) }, async () => {
        await gate;
        open = false;
      });
      setTimeout(() => {
        assertEquals([row.fresh_head_run_head, draft.ready], [null, 0], "nothing written into the open transaction");
        released = true;
        release();
      }, 100);
    },
  };
  let released = false;
  await withGithub({ reviewCommit: NEW_HEAD, head: NEW_HEAD, draft }, () => pollMerges(data, engine, "tok"));
  await tx;
  assertEquals([released, readyWhileOpen, draft.ready], [true, false, 1]);
});
