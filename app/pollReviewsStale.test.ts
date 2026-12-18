// Behavioral regression for the poller's stale-review branch (#799, FM2).
//
// `pollReviews` must only resume the convergence loop on a review of the CURRENT head. When the PR
// HEAD has advanced past the commit the newest review was submitted against, that review is STALE:
// its advisories describe code the head already moved past. Publishing `readiness-ready` on it would
// resume the loop on obsolete findings and re-escalate a human on an already-fixed advisory. The
// poller must instead treat a stale review like "no fresh review" — (re-)solicit and wait — WITHOUT
// advancing `last_review_id` or emitting the readiness signal.
//
// The pure `isReviewStale` predicate and the injected converge-gate already have coverage; this
// test locks the poller's own STATE TRANSITION (which those cannot), driving the real token-mode
// transport with a stubbed `fetch` so a differing branch-head SHA vs review `commit_id` is exercised
// end-to-end. A control with a CURRENT-head review asserts the loop still resumes.
import { reviewCasOpen } from "../test/reviewCas.ts";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { withTrackingViews } from "../test/trackingViews.ts";
import { READINESS_READY_MESSAGE } from "./readiness.ts";
import { isFreshReview, pollReviews } from "./service.ts";

function memTable(rows: any[], key: string) {
  return {
    get: (k: any) => Promise.resolve(rows.find((r) => r[key] === k) ?? null),
    all: () => Promise.resolve([...rows]),
    find: (q: any) =>
      Promise.resolve(rows.filter((r) => Object.entries(q).every(([f, v]) => r[f] === v))),
    findOne: (q: any) =>
      Promise.resolve(rows.find((r) => Object.entries(q).every(([f, v]) => r[f] === v)) ?? null),
    insert: (r: any) => {
      rows.push(r);
      return Promise.resolve(r);
    },
    update: (k: any, patch: any) => {
      const r = rows.find((x) => x[key] === k);
      if (r) Object.assign(r, patch);
      return Promise.resolve(r);
    },
    delete: (k: any) => {
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i][key] === k) rows.splice(i, 1);
      return Promise.resolve();
    },
  };
}

/** Emulates consumeReview's conditional UPDATE (params: id, ts, key, id, owner, since, status). */
function memExec(rows: any[]) {
  return {
    exec: (_sql: string, p: unknown[]) => {
      const r = rows.find((x) => x.pr_key === p[2]);
      const ok = r !== undefined && (r.last_review_id ?? 0) < Number(p[3]) && (r.process_key ?? null) === p[4] && (r.waiting_since ?? null) === p[5] && r.status === p[6];
      if (ok) Object.assign(r, { last_review_id: p[0], updated_at: p[1], status: r.status === "waiting_review" ? "converging" : r.status });
      return Promise.resolve({ changed: ok ? 1 : 0 });
    },
  };
}

const REPO = "owner/repo";
const NUMBER = 7;
const HEAD_REF = "feat/x";

/** Stub the token transport for exactly the endpoints the stale-review branch reads:
 *  - the paged reviews list (one short page → complete),
 *  - the PR object (for the head ref/repo),
 *  - the atomic branch ref (`git/ref/heads/<branch>`) the shared reader prefers, and
 *  - the requested-reviewers GET/POST the re-solicitation nudge uses.
 * `branchHead` drives staleness: when it differs from the review's `commit_id` the review is stale.
 * Every non-GET request is recorded in `posts` so a test can assert the nudge's reviewer-request POST
 * actually fired (a regression that dropped the stale branch's nudge would leave `posts` empty). */
function reviewFetch(opts: { reviewCommitId: string; branchHead: string; posts: string[]; submittedAt?: string; reviewId?: number }) {
  return (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = typeof url === "string" ? url : url.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    const json = (body: unknown, status = 200) =>
      Promise.resolve(
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
      );
    if (u.includes(`/pulls/${NUMBER}/requested_reviewers`)) {
      if (method !== "GET") {
        opts.posts.push(`${method} ${u}`);
        return json({}, 201); // reviewer requested
      }
      return json({ users: [] }); // none pending → the nudge proceeds to the POST
    }
    if (u.includes(`/pulls/${NUMBER}/reviews`)) {
      return json([
        { id: opts.reviewId ?? 5, state: "COMMENTED", submitted_at: opts.submittedAt ?? "2026-09-16T00:45:33Z", commit_id: opts.reviewCommitId },
      ]);
    }
    if (u.includes(`/git/ref/heads/${HEAD_REF}`)) {
      return json({ object: { sha: opts.branchHead } });
    }
    if (u.endsWith(`/pulls/${NUMBER}`)) {
      return json({ head: { ref: HEAD_REF, sha: opts.branchHead, repo: { full_name: REPO } }, base: { ref: "main" } });
    }
    throw new Error(`unexpected fetch: ${method} ${u}`);
  };
}

function makeEngine() {
  const published: Array<{ name: string; correlationKey: string }> = [];
  const engine = {
    publishMessage: (m: { name: string; correlationKey: string }) => {
      published.push({ name: m.name, correlationKey: m.correlationKey });
      return Promise.resolve();
    },
  } as any;
  return { engine, published };
}

function withTokenTransport<T>(run: () => Promise<T>): Promise<T> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevTok = process.env["GITHUB_TOKEN"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  process.env["GITHUB_TOKEN"] = "test-token";
  return run().finally(() => {
    if (prevMode !== undefined) process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
    else delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    if (prevTok !== undefined) process.env["GITHUB_TOKEN"] = prevTok;
    else delete process.env["GITHUB_TOKEN"];
  });
}

function prRow() {
  return {
    pr_key: `${REPO}#${NUMBER}`,
    repo: REPO,
    number: NUMBER,
    status: "waiting_review",
    last_review_id: 0,
    waiting_since: "2026-09-16T00:00:00Z",
    // An EXPIRED nudge timestamp so `maybeRerequestReview` does NOT short-circuit at its cooldown —
    // the stale branch must actually re-solicit a fresh review, and the test asserts that POST fired
    // (a recent nudge would mask a regression that dropped the nudge entirely, #799 review).
    last_nudge_at: "2000-01-01T00:00:00Z",
    updated_at: "t0",
  };
}

test("pollReviews: a STALE review (branch head past the review's commit) nudges but does NOT resume the loop", async () => {
  const row = prRow();
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    pull_requests: { rows: [row], key: "pr_key" },
  };
  const data = {
    table: withTrackingViews((name: string, key: string) =>
      memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key),
    ),
    open: reviewCasOpen(stores.pull_requests.rows as never),
  } as any;
  const { engine, published } = makeEngine();
  const posts: string[] = [];
  const prevFetch = globalThis.fetch;
  await withTokenTransport(async () => {
    // review was submitted against SHA_OLD, but the branch head has advanced to SHA_NEW → stale.
    globalThis.fetch = reviewFetch({ reviewCommitId: "SHA_OLD", branchHead: "SHA_NEW", posts }) as typeof fetch;
    try {
      await pollReviews(data, engine, "test-token");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
  assertEquals(published.length, 0, "no readiness-ready signal is published for a stale review");
  assertEquals(row.last_review_id, 0, "last_review_id is NOT advanced past the stale review");
  assertEquals(row.status, "waiting_review", "the PR stays parked awaiting a fresh review");
  assertEquals(posts.length, 1, "the stale branch re-solicits a fresh Copilot review (one nudge POST)");
  assertEquals(
    posts[0],
    `POST https://api.github.com/repos/${REPO}/pulls/${NUMBER}/requested_reviewers`,
    "the nudge POSTs the requested-reviewers endpoint",
  );
});

test("pollReviews: a CURRENT-head review (control) resumes the loop and publishes the readiness signal", async () => {
  const row = prRow();
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    pull_requests: { rows: [row], key: "pr_key" },
  };
  const data = {
    table: withTrackingViews((name: string, key: string) =>
      memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key),
    ),
    open: reviewCasOpen(stores.pull_requests.rows as never),
  } as any;
  const { engine, published } = makeEngine();
  const posts: string[] = [];
  const prevFetch = globalThis.fetch;
  await withTokenTransport(async () => {
    // review's commit_id equals the current branch head → NOT stale.
    globalThis.fetch = reviewFetch({ reviewCommitId: "SHA_NEW", branchHead: "SHA_NEW", posts }) as typeof fetch;
    try {
      await pollReviews(data, engine, "test-token");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
  assertEquals(published.length, 1, "the readiness-ready signal is published for a fresh review");
  assertEquals(published[0]?.name, READINESS_READY_MESSAGE);
  assertEquals(published[0]?.correlationKey, `${REPO}#${NUMBER}`);
  assertEquals(row.last_review_id, 5, "last_review_id advances to the fresh review");
  assertEquals(row.status, "converging", "the loop resumes (status flips to converging)");
  assertEquals(posts.length, 0, "a current-head review resumes directly — no re-solicitation nudge");
});

test("pollReviews #1176 review: a new verdict does not release an assessment wait a gate re-entry ended mid-pass", async () => {
  // The wait is owned by the PR row's current run (issue #1176: every read checks the owner).
  const row = { ...prRow(), process_key: "RUN1" };
  const stores: Record<string, { rows: unknown[]; key: string }> = {
    pull_requests: { rows: [row], key: "pr_key" },
  };
  let phase = "awaiting";
  const db = {
    all: () => [{ phase, head_sha: "SHA_NEW", job_key: "P1", result: "{}", process_key: "RUN1" }],
    run: () => undefined,
  };
  const data = {
    table: withTrackingViews((name: string, key: string) =>
      memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key),
    ),
    source: () => ({ db }),
  } as any;
  const { engine, published } = makeEngine();
  const posts: string[] = [];
  const base = reviewFetch({ reviewCommitId: "SHA_NEW", branchHead: "SHA_NEW", posts });
  const prevFetch = globalThis.fetch;
  await withTokenTransport(async () => {
    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url.toString();
      if (u.includes(`/issues/${NUMBER}/comments`)) return Promise.resolve(new Response("[]", { status: 200 }));
      if (u.includes(`/pulls/${NUMBER}/reviews`)) {
        // The re-check timer re-enters the gate while the reviews read is in flight: it demotes the
        // record and finalizes the row.
        phase = "escalated";
        row.status = "converged";
      }
      return base(url, init);
    }) as typeof fetch;
    try {
      await pollReviews(data, engine, "test-token");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
  assertEquals(published.length, 0, "no readiness-ready is published to the exited wait");
  assertEquals(row.status, "converged", "the finalized row is not overwritten with converging");
  assertEquals(row.last_review_id, 0);
});

// Issue #920: freshness must not be time-bounded by `waiting_since` (stamped AFTER the round).
async function runPoll(row: any, fetchOpts: { reviewCommitId: string; branchHead: string; submittedAt?: string; reviewId?: number }) {
  const stores: Record<string, { rows: unknown[]; key: string }> = { pull_requests: { rows: [row], key: "pr_key" } };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: reviewCasOpen(stores.pull_requests.rows as never),
  } as any;
  const { engine, published } = makeEngine();
  const posts: string[] = [];
  const prevFetch = globalThis.fetch;
  await withTokenTransport(async () => {
    globalThis.fetch = reviewFetch({ ...fetchOpts, posts }) as typeof fetch;
    try {
      await pollReviews(data, engine, "test-token");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
  return { published, posts };
}

test("pollReviews #920: a current-head review submitted DURING the round (before waiting_since) resumes the loop", async () => {
  const row = { ...prRow(), waiting_since: "2026-11-03T23:26:43Z" };
  const { published } = await runPoll(row, { reviewCommitId: "SHA_NEW", branchHead: "SHA_NEW", submittedAt: "2026-11-03T23:24:06Z" });
  assertEquals(published.length, 1, "readiness-ready is published without waiting for the timeout");
  assertEquals(published[0]?.name, READINESS_READY_MESSAGE);
  assertEquals(row.last_review_id, 5);
  assertEquals(row.status, "converging");
});

test("pollReviews #920: a current-head review predating startConvergenceLoop resumes the loop", async () => {
  const row = { ...prRow(), waiting_since: "2026-11-04T21:38:11Z" };
  const { published } = await runPoll(row, { reviewCommitId: "SHA_NEW", branchHead: "SHA_NEW", submittedAt: "2026-11-04T20:59:06Z" });
  assertEquals(published.length, 1, "a pre-existing head-current review satisfies the wait");
  assertEquals(row.status, "converging");
});

test("pollReviews #920: an already-consumed review (id <= last_review_id) is NOT re-correlated", async () => {
  const row = { ...prRow(), last_review_id: 5 };
  const { published } = await runPoll(row, { reviewCommitId: "SHA_NEW", branchHead: "SHA_NEW", submittedAt: "2026-09-15T00:00:00Z" });
  assertEquals(published.length, 0);
  assertEquals(row.status, "waiting_review");
});

test("pollReviews #920: a pre-waiting_since review of a SUPERSEDED head is still NOT correlated", async () => {
  const row = prRow();
  const { published } = await runPoll(row, { reviewCommitId: "SHA_OLD", branchHead: "SHA_NEW", submittedAt: "2026-09-15T00:00:00Z" });
  assertEquals(published.length, 0);
  assertEquals(row.last_review_id, 0);
});

test("pollReviews #920/#1176: an owned ASSESSMENT wait does NOT re-accept the unchanged verdict the gate already read", async () => {
  const row = { ...prRow(), process_key: "RUN1", waiting_since: "2026-11-04T21:38:11Z" };
  const stores: Record<string, { rows: unknown[]; key: string }> = { pull_requests: { rows: [row], key: "pr_key" } };
  const db = {
    all: () => [{ phase: "awaiting", head_sha: "SHA_NEW", job_key: "P1", result: "{}", process_key: "RUN1" }],
    run: () => undefined,
  };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: reviewCasOpen(stores.pull_requests.rows as never),
    source: () => ({ db }),
  } as any;
  const { engine, published } = makeEngine();
  const posts: string[] = [];
  const base = reviewFetch({ reviewCommitId: "SHA_NEW", branchHead: "SHA_NEW", submittedAt: "2026-11-04T20:59:06Z", posts });
  const prevFetch = globalThis.fetch;
  await withTokenTransport(async () => {
    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url.toString();
      if (u.includes(`/issues/${NUMBER}/comments`)) return Promise.resolve(new Response("[]", { status: 200 }));
      return base(url, init);
    }) as typeof fetch;
    try {
      await pollReviews(data, engine, "test-token");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
  assertEquals(published.length, 0, "the pre-park verdict does not re-enter the assessment gate");
  assertEquals(row.status, "waiting_review");
  assertEquals(row.last_review_id, 0);
});

test("isFreshReview #920: notBefore compares instants, not strings (ms-precision park vs whole-second submitted_at)", () => {
  // Same second, submitted BEFORE the park: lexically "…11Z" > "…11.500Z" — must still be NOT fresh.
  assertEquals(isFreshReview({ id: 2, submitted_at: "2026-11-04T21:38:11Z" }, 1, "2026-11-04T21:38:11.500Z"), false);
  assertEquals(isFreshReview({ id: 2, submitted_at: "2026-11-04T21:38:12Z" }, 1, "2026-11-04T21:38:11.500Z"), true);
  assertEquals(isFreshReview({ id: 2, submitted_at: "not-a-date" }, 1, "2026-11-04T21:38:11.500Z"), false);
  assertEquals(isFreshReview({ id: 2, submitted_at: "2026-11-04T21:38:11Z" }, 1, null), true);
});

test("#1390 pollReviews: a hung GitHub read is bounded per PR, cancelled at the deadline, and never pins the pass guard", async () => {
  const row = prRow();
  const data = { table: withTrackingViews((_n: string, key: string) => memTable([row], key)) } as any;
  const { engine } = makeEngine();
  let calls = 0;
  let aborted = 0;
  const prevFetch = globalThis.fetch;
  await withTokenTransport(async () => {
    globalThis.fetch = ((_u: unknown, init?: RequestInit) => {
      calls++;
      // Hang until aborted: only the poller's deadline cancellation can settle it.
      return new Promise<Response>((_res, rej) => {
        const done = () => {
          aborted++;
          rej(new Error("aborted"));
        };
        if (init?.signal?.aborted) done();
        else init?.signal?.addEventListener("abort", done);
      });
    }) as typeof fetch;
    try {
      await pollReviews(data, engine, "test-token", { perPrDeadlineMs: 30, log: () => {} });
      assertEquals(calls > 0, true, "the first pass issued a read");
      assertEquals(aborted, calls, "the deadline cancelled every hung read");
      // The cancelled attempt released its slot: the next pass re-attempts the PR.
      const first = calls;
      await pollReviews(data, engine, "test-token", { perPrDeadlineMs: 30, log: () => {} });
      assertEquals(calls > first, true, "the PR is polled again once its cancelled attempt settled");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

test("#1390 pollReviews: outstanding reads never exceed the cap, and a saturated timeout does not block a later healthy PR", async () => {
  const rows = Array.from({ length: 4 }, (_, i) => ({ ...prRow(), pr_key: `${REPO}#${100 + i}`, number: 100 + i }));
  const data = { table: withTrackingViews((_n: string, key: string) => memTable(rows, key)) } as any;
  const { engine } = makeEngine();
  let outstanding = 0;
  let peak = 0;
  const touched = new Set<string>();
  const prevFetch = globalThis.fetch;
  await withTokenTransport(async () => {
    globalThis.fetch = ((u: unknown, init?: RequestInit) => {
      const m = /pulls\/(\d+)/.exec(String(u));
      if (m) touched.add(m[1]);
      outstanding++;
      peak = Math.max(peak, outstanding);
      return new Promise<Response>((_res, rej) => {
        const done = () => {
          outstanding--;
          rej(new Error("aborted"));
        };
        if (init?.signal?.aborted) done();
        else init?.signal?.addEventListener("abort", done);
      });
    }) as typeof fetch;
    try {
      // Saturate: every PR's read hangs past its deadline.
      await pollReviews(data, engine, "test-token", { concurrency: 2, perPrDeadlineMs: 20, log: () => {} });
      assertEquals(peak <= 2, true, `outstanding reads ${peak} exceed the cap of 2`);
      assertEquals(outstanding, 0, "timed-out reads were cancelled, not leaked");
      // A healthy PR added later is still visited (the slots were released, no restart needed).
      rows.length = 0;
      rows.push({ ...prRow(), pr_key: `${REPO}#200`, number: 200 });
      touched.clear();
      await pollReviews(data, engine, "test-token", { concurrency: 2, perPrDeadlineMs: 20, log: () => {} });
      assertEquals(touched.has("200"), true, "the later healthy PR was polled");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

test("#1390 pollReviews: a head read cancelled at the deadline never consumes or publishes the (stale) review", async () => {
  const row = prRow();
  const data = { table: withTrackingViews((_n: string, key: string) => memTable([row], key)), open: () => memExec([row]) } as any;
  const { engine, published } = makeEngine();
  const posts: string[] = [];
  const base = reviewFetch({ reviewCommitId: "SHA_OLD", branchHead: "SHA_NEW", posts });
  const prevFetch = globalThis.fetch;
  await withTokenTransport(async () => {
    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url.toString();
      // The terminal-state + review reads answer; only the atomic branch-ref head read hangs.
      if (!u.includes(`/git/ref/heads/`)) return base(url, init);
      // The head read hangs until the deadline aborts it.
      return new Promise<Response>((_res, rej) => {
        if (init?.signal?.aborted) rej(new Error("aborted"));
        else init?.signal?.addEventListener("abort", () => rej(new Error("aborted")));
      });
    }) as typeof fetch;
    try {
      await pollReviews(data, engine, "test-token", { perPrDeadlineMs: 30, log: () => {} });
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
  assertEquals(published.length, 0, "a cancelled attempt publishes nothing");
  assertEquals(row.last_review_id ?? 0, 0, "a cancelled attempt does not consume the review");
  assertEquals(row.status, "waiting_review");
  assertEquals(posts.length, 0, "a cancelled attempt does not nudge");
});
